import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../adapters/storage/layout.js';
import { createRoom } from '../domain/session/rooms.js';
import { attachGateway, type GatewayHandle } from './socket.js';
import { registerModuleRoutes } from './http/modules.js';
import { registerRoomRoutes } from './http/rooms.js';
import { registerPcRoutes } from './http/pcs.js';
import { registerMonsterRoutes } from './http/monsters.js';

/**
 * KP 战斗回合（M18）网关链路。
 *
 * 只测网关层才有的东西：谁能触发、行动者怎么选、Host 改选、以及
 * 「决策 → 移动/攻击 → 掷骰 → 扣血」这条链路真的接通了。
 * 决策本身的打分逻辑在 domain/combat 的纯函数测试里。
 */

const MODULE_ID = 'combat-mini';
const SETTINGS = {
  provider: 'openai-compat',
  model: 'deepseek-chat',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
  contextWindowTokens: 32_768,
  outputReserveTokens: 2_048,
};

const KP_CARD = {
  spec: 'chara_card_v3',
  data: {
    name: '守秘人',
    description: '只叙述，不宣告判定。',
    scenario: '小径',
    first_mes: '',
    mes_example: '',
    extensions: { aidle: { rulebook: 'dnd5e' } },
  },
};

let dir: string;
let layout: DataLayout;
let app: FastifyInstance;
let gateway: GatewayHandle;
let port: number;

async function writeModule(): Promise<void> {
  const moduleDir = path.join(layout.modulesDir, MODULE_ID);
  await mkdir(moduleDir, { recursive: true });
  await writeFile(
    path.join(moduleDir, 'manifest.json'),
    JSON.stringify({
      id: MODULE_ID,
      name: '战斗测试模组',
      version: '1.0.0',
      rulebook: 'dnd5e',
      apiVersion: '1',
      entry: { kpCard: 'kp-card.json', worldBook: 'worldbook.json', initState: 'init-state.json' },
    }),
    'utf8',
  );
  await writeFile(path.join(moduleDir, 'kp-card.json'), JSON.stringify(KP_CARD), 'utf8');
  await writeFile(path.join(moduleDir, 'worldbook.json'), JSON.stringify({ entries: [] }), 'utf8');
  await writeFile(
    path.join(moduleDir, 'init-state.json'),
    JSON.stringify({
      scene: { name: '小径', time: '午后', publicDesc: '林线很低。' },
      facts: ['押着货车'],
      opening: '从弯道开始。',
    }),
    'utf8',
  );
  await writeFile(
    path.join(moduleDir, 'battlemaps.json'),
    JSON.stringify({
      version: 1,
      maps: [{ id: 'road', name: '小径', asset: 'maps/road.webp', cols: 16, rows: 10 }],
    }),
    'utf8',
  );
}

function connect(): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = io(`http://127.0.0.1:${port}`, {
      auth: { protocol: PROTOCOL_VERSION },
      transports: ['websocket'],
    });
    const timer = setTimeout(() => reject(new Error('socket 超时')), 8000);
    sock.on('connect', () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.on('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

interface AckShape<T> {
  ok?: boolean;
  message?: string;
  plan?: T;
}

function ackOf<T>(sock: Socket, event: string, payload: unknown): Promise<AckShape<T>> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, message: 'ack 超时' }), 8000);
    (
      sock as unknown as { emit: (e: string, p: unknown, cb: (r: AckShape<T>) => void) => void }
    ).emit(event, payload, (resp: AckShape<T>) => {
      clearTimeout(timer);
      resolve(resp ?? {});
    });
  });
}

/**
 * 把仓库里的法术数据拷进测试用的临时 data 目录（M24）。
 *
 * 只拷这次用得到的两个文件：`mechanics.json`（法术机制库）与 `spell-slots.json`（法术位表）。
 * 不拷整个 examples/ 是为了让这个测试保持快——它只需要「护盾术存在且能被结算」。
 */
async function seedDnd2024(): Promise<void> {
  const src = path.join(process.cwd(), 'examples', 'dnd2024');
  const dst = path.join(dir, 'dnd2024');
  await mkdir(path.join(dst, 'spells'), { recursive: true });
  await copyFile(
    path.join(src, 'spells', 'mechanics.json'),
    path.join(dst, 'spells', 'mechanics.json'),
  );
  await copyFile(path.join(src, 'spell-slots.json'), path.join(dst, 'spell-slots.json'));
  // 职业数据（施法属性解析要用）：整个 classes 目录一起拷
  await mkdir(path.join(dst, 'classes'), { recursive: true });
  for (const f of await readdir(path.join(src, 'classes'))) {
    if (f.endsWith('.json')) {
      await copyFile(path.join(src, 'classes', f), path.join(dst, 'classes', f));
    }
  }
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'bv-combat-'));
  layout = createDataLayout(dir);
  await writeModule();
  // 法术数据（M24）：反应法术用例需要 mechanics.json 与 spell-slots.json，
  // 否则 combat:cast 会因「法术数据未装载」失败，测不到真正要测的东西。
  await seedDnd2024();
  app = Fastify({ logger: false });
  registerModuleRoutes(app, { layout, adminToken: undefined });
  registerRoomRoutes(app, { layout, adminToken: undefined });
  registerPcRoutes(app, { layout, adminToken: undefined });
  registerMonsterRoutes(app, { layout });
  gateway = attachGateway(app, { layout, initialSeqs: new Map() });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await gateway.close();
  await app.close();
  await rm(dir, { recursive: true, force: true });
});

interface Ctx {
  roomId: string;
  inviteCode: string;
  sock: Socket;
  memberId: string;
  monsterTokenId: string;
}

/** 开房 → 声明 PC（低 AC，便于稳定命中）→ 开团 → 建图 → 放一只地精到 PC 身边 */
async function setupCombat(name: string, opts: { adjacent?: boolean } = {}): Promise<Ctx> {
  const room = await createRoom(layout, { name, memberLimit: 4, hostName: 'Host' } as never);
  const sock = await connect();
  const syncP = new Promise<{ members: Array<{ id: string; name: string }> }>((r) =>
    sock.once('room:sync', r as never),
  );
  sock.emit('room:join', {
    inviteCode: room.inviteCode,
    name: 'Host',
    hostToken: room.hostToken,
  } as never);
  const sync = await syncP;
  const memberId = sync.members.find((m) => m.name === 'Host')!.id;

  await app.inject({
    method: 'PUT',
    url: `/rooms/${room.id}/pcs/${memberId}`,
    payload: {
      sheet: {
        rulebook: 'dnd5e',
        playerName: '阿尔德里克',
        occupation: '战士',
        abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
        proficiencyBonus: 2,
        ac: 8,
        hp: { max: 40, current: 40 },
        proficientSkills: [],
        proficientSaves: [],
        classId: 'fighter',
        level: 3,
      },
    },
  });
  await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
  await new Promise((r) => setTimeout(r, 600));
  await ackOf(sock, 'map:create', { presetId: 'road' });
  await new Promise((r) => setTimeout(r, 400));

  // 建一张地精卡并放到桌上
  const card = await app.inject({
    method: 'POST',
    url: '/monster-cards',
    payload: {
      name: '地精',
      cr: '1/4',
      ac: 15,
      hpExpr: '7',
      attackBonus: 4,
      damageExpr: '1d6+2',
    },
  });
  const cardId = (card.json() as { id: string }).id;
  await app.inject({
    method: 'POST',
    url: `/rooms/${room.id}/monsters`,
    payload: { cardId, count: 1 },
  });
  await new Promise((r) => setTimeout(r, 500));

  // 把地精挪到 PC 身边（相邻），或留在远处
  const state = (await app.inject({ method: 'GET', url: `/rooms/${room.id}/state` })).json() as {
    stateBoard: { map: { tokens: Array<{ id: string; cell: { col: number; row: number } }> } };
  };
  const pcToken = state.stateBoard.map.tokens.find((t) => t.id.startsWith('pc:'))!;
  const monToken = state.stateBoard.map.tokens.find((t) => t.id.startsWith('mon:'))!;
  // 远处要放到移动力（6 格）之外，否则它会直接冲锋
  const target =
    opts.adjacent === false
      ? { col: Math.min(15, pcToken.cell.col + 14), row: pcToken.cell.row }
      : { col: pcToken.cell.col + 1, row: pcToken.cell.row };
  await ackOf(sock, 'map:move', { tokenId: monToken.id, to: target, force: true });
  await new Promise((r) => setTimeout(r, 400));

  return {
    roomId: room.id,
    inviteCode: room.inviteCode,
    sock,
    memberId,
    monsterTokenId: monToken.id,
  };
}

interface PlanShape {
  actorTokenId: string;
  option: { id: string; kind: string; label: string; rationale: string; score: number };
  options: Array<{ id: string; kind: string; label: string; score: number }>;
}

describe('combat:kp-turn（KP 战斗回合）', () => {
  it('相邻时选近战攻击，并掷出攻击骰、扣掉 PC 血', async () => {
    const ctx = await setupCombat('战斗房1');
    const dice: Array<{ expr: string; total: number }> = [];
    const notices: string[] = [];
    ctx.sock.on(
      'msg:broadcast',
      (p: {
        msg?: { type?: string; content?: string; roll?: { expr: string; total: number } };
      }) => {
        const msg = p.msg;
        if (msg?.type === 'dice' && msg.roll) dice.push(msg.roll);
        if (typeof msg?.content === 'string' && msg.content.includes('：'))
          notices.push(msg.content);
      },
    );

    const before = (
      await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })
    ).json() as {
      stateBoard: { pcs: Record<string, { sheet: { hp: { current: number } } }> };
    };
    const hpBefore = before.stateBoard.pcs[ctx.memberId]!.sheet.hp.current;

    const res = await ackOf<PlanShape>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
    });
    expect(res.ok).toBe(true);
    const plan = res.plan!;
    expect(plan.actorTokenId).toBe(ctx.monsterTokenId);
    expect(plan.option.kind).toBe('attack-melee');
    expect(plan.option.rationale.length).toBeGreaterThan(0);
    expect(plan.options.length).toBeGreaterThan(0);

    await new Promise((r) => setTimeout(r, 600));
    // 攻击骰一定掷出（命中与否另说）
    expect(dice.length).toBeGreaterThanOrEqual(1);
    expect(dice[0]?.expr).toMatch(/^1d20/);

    const after = (
      await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })
    ).json() as {
      stateBoard: { pcs: Record<string, { sheet: { hp: { current: number } } }> };
    };
    const hpAfter = after.stateBoard.pcs[ctx.memberId]!.sheet.hp.current;
    // 命中则掉血；未命中则不变。两者都不能出现「掉血但没掷伤害」
    if (hpAfter < hpBefore) {
      expect(dice.length).toBeGreaterThanOrEqual(2);
    }
    expect(notices.some((n) => n.includes('地精'))).toBe(true);
    ctx.sock.close();
  });

  it('Host 可以改选候选（这里指定攻击候选）', async () => {
    const ctx = await setupCombat('战斗房2');
    const optionId = 'attack-pc:' + ctx.memberId;
    const res = await ackOf<PlanShape>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
      optionId,
    });
    if (res.ok !== true) throw new Error('kp-turn 失败：' + String(res.message));
    expect(res.plan?.option.id).toBe(optionId);
    ctx.sock.close();
  });

  it('不存在的候选被拒', async () => {
    const ctx = await setupCombat('战斗房3');
    const res = await ackOf<PlanShape>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
      optionId: 'nope',
    });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('候选');
    ctx.sock.close();
  });

  it('远处的地精会选择接近或疾走，不发起攻击', async () => {
    const ctx = await setupCombat('战斗房4', { adjacent: false });
    const res = await ackOf<PlanShape>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
    });
    if (res.ok !== true) throw new Error('kp-turn 失败：' + String(res.message));
    const kinds = res.plan!.options.map((o) => o.kind);
    expect(kinds.some((k) => k === 'approach' || k === 'dash')).toBe(true);
    expect(res.plan!.option.kind).not.toBe('attack-melee');
    ctx.sock.close();
  });

  it('没有地图时给出可读错误', async () => {
    const room = await createRoom(layout, {
      name: '战斗房5',
      memberLimit: 4,
      hostName: 'Host',
    } as never);
    const sock = await connect();
    const syncP = new Promise<{ members: Array<{ id: string; name: string }> }>((r) =>
      sock.once('room:sync', r as never),
    );
    sock.emit('room:join', {
      inviteCode: room.inviteCode,
      name: 'Host',
      hostToken: room.hostToken,
    } as never);
    await syncP;
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await new Promise((r) => setTimeout(r, 600));
    const res = await ackOf<PlanShape>(sock, 'combat:kp-turn', {});
    expect(res.ok).toBe(false);
    expect(res.message).toContain('地图');
    sock.close();
  });
});

describe('combat:death-save（死亡豁免）', () => {
  it('0 血时掷死亡豁免 → 计数落板 + 掷骰入流', async () => {
    const ctx = await setupCombat('死亡房1');
    const dice: Array<{ expr: string; total: number }> = [];
    ctx.sock.on(
      'msg:broadcast',
      (p: { msg?: { type?: string; roll?: { expr: string; total: number } } }) => {
        if (p.msg?.type === 'dice' && p.msg.roll) dice.push(p.msg.roll);
      },
    );

    // 把 PC 打到 0 血
    const before = (
      await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })
    ).json() as {
      stateBoard: { version: number; pcs: Record<string, { sheet: Record<string, unknown> }> };
    };
    const pc = before.stateBoard.pcs[ctx.memberId]!;
    ctx.sock.emit('state:update', {
      patch: {
        pcs: {
          [ctx.memberId]: {
            ...pc,
            sheet: { ...pc.sheet, hp: { max: 40, current: 0 } },
          },
        },
      },
      expectedVersion: before.stateBoard.version,
    });
    await new Promise((r) => setTimeout(r, 700));

    const res = await ackOf<unknown>(ctx.sock, 'combat:death-save', {});
    expect(res.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 500));
    expect(dice.some((d) => d.expr.startsWith('1d20'))).toBe(true);

    const after = (
      await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })
    ).json() as {
      stateBoard: {
        pcs: Record<string, { sheet: { deathSaves?: { successes: number; failures: number } } }>;
      };
    };
    const ds = after.stateBoard.pcs[ctx.memberId]?.sheet.deathSaves;
    expect(ds).toBeDefined();
    // 一次死亡豁免必须真的记账（旧缺陷 Number("1d20")=NaN 时判定全失效）。
    // 随机骰可能是 nat1（记 2 次失败）或 nat20（清零回血），按服务端返回的 outcome
    // 精确校验以避免 1/20 概率的偶发红；普通结果一定是「恰好 1 个」。
    const sum = (ds?.successes ?? 0) + (ds?.failures ?? 0);
    // ack 顶层字段是 outcome（AckShape 只声明了 plan，故这里显式窄化）
    const outcome = (res as unknown as { outcome?: { kind: string; note: string } }).outcome;
    expect(outcome).toBeDefined();
    if (outcome?.kind === 'revive') {
      expect(sum).toBe(0); // nat20：计数清零、HP 回 1
    } else if (outcome?.note.includes('两次')) {
      expect(sum).toBe(2); // nat1：记两次失败
    } else {
      expect(sum).toBe(1); // 普通成功/失败恰好记 1 个
    }
    ctx.sock.close();
  });

  it('生命值大于 0 时拒绝', async () => {
    const ctx = await setupCombat('死亡房2');
    const res = await ackOf<{ ok?: boolean; message?: string }>(ctx.sock, 'combat:death-save', {});
    expect(res.ok).toBe(false);
    expect(res.message).toContain('生命值');
    ctx.sock.close();
  });
});

describe('combat:action（行动经济接线）', () => {
  async function slotsOfPc(roomId: string, memberId: string) {
    const state = (await app.inject({ method: 'GET', url: `/rooms/${roomId}/state` })).json() as {
      stateBoard: {
        map: {
          tokens: Array<{
            id: string;
            slots?: {
              actionUsed: boolean;
              dashBonusFt: number;
              disengaged: boolean;
              dodging: boolean;
            };
          }>;
        };
      };
    };
    return state.stateBoard.map.tokens.find((t) => t.id === `pc:${memberId}`)?.slots;
  }

  it('疾走 → actionUsed=true 且 dashBonusFt=速度，第二次动作被拒', async () => {
    const ctx = await setupCombat('动作房1');
    const res = await ackOf<{ ok?: boolean; message?: string }>(ctx.sock, 'combat:action', {
      action: 'dash',
    });
    expect(res.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 400));
    const slots = await slotsOfPc(ctx.roomId, ctx.memberId);
    expect(slots?.actionUsed).toBe(true);
    expect(slots?.dashBonusFt).toBe(30);

    const second = await ackOf<{ ok?: boolean; message?: string }>(ctx.sock, 'combat:action', {
      action: 'attack',
    });
    expect(second.ok).toBe(false);
    expect(second.message).toContain('动作已经用过');
    ctx.sock.close();
  });

  it('撤离置 disengaged、回避置 dodging', async () => {
    const ctx = await setupCombat('动作房2');
    const r1 = await ackOf(ctx.sock, 'combat:action', { action: 'disengage' });
    expect(r1.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 400));
    const s1 = await slotsOfPc(ctx.roomId, ctx.memberId);
    expect(s1?.disengaged).toBe(true);

    const ctx2 = await setupCombat('动作房3');
    await ackOf(ctx2.sock, 'combat:action', { action: 'dodge' });
    await new Promise((r) => setTimeout(r, 400));
    const s2 = await slotsOfPc(ctx2.roomId, ctx2.memberId);
    expect(s2?.dodging).toBe(true);
    ctx.sock.close();
    ctx2.sock.close();
  });

  it('未知动作被拒', async () => {
    const ctx = await setupCombat('动作房4');
    const res = await ackOf<{ ok?: boolean; message?: string }>(ctx.sock, 'combat:action', {
      action: 'moonwalk',
    });
    expect(res.ok).toBe(false);
    ctx.sock.close();
  });
});

describe('combat:stabilize（协助急救）', () => {
  it('0 血角色可被急救；掷 1d20 医药检定，成功则标记稳定', async () => {
    const ctx = await setupCombat('急救房1');
    const dice: Array<{ expr: string; total: number }> = [];
    ctx.sock.on(
      'msg:broadcast',
      (p: { msg?: { type?: string; roll?: { expr: string; total: number } } }) => {
        if (p.msg?.type === 'dice' && p.msg.roll) dice.push(p.msg.roll);
      },
    );
    // 先把 PC 打到 0 血
    const before = (
      await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })
    ).json() as {
      stateBoard: { version: number; pcs: Record<string, { sheet: Record<string, unknown> }> };
    };
    const pc = before.stateBoard.pcs[ctx.memberId]!;
    ctx.sock.emit('state:update', {
      patch: {
        pcs: {
          [ctx.memberId]: { ...pc, sheet: { ...pc.sheet, hp: { max: 40, current: 0 } } },
        },
      },
      expectedVersion: before.stateBoard.version,
    });
    await new Promise((r) => setTimeout(r, 700));

    const res = await ackOf<{ ok?: boolean; message?: string }>(ctx.sock, 'combat:stabilize', {
      tokenId: `pc:${ctx.memberId}`,
    });
    await new Promise((r) => setTimeout(r, 500));
    expect(dice.some((d) => d.expr.startsWith('1d20'))).toBe(true);
    // ok 取决于随机骰；但 ack 必须给出可读 message
    expect(typeof res.message).toBe('string');

    if (res.ok === true) {
      const after = (
        await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })
      ).json() as {
        stateBoard: { pcs: Record<string, { sheet: { deathSaves?: { stable: boolean } } }> };
      };
      expect(after.stateBoard.pcs[ctx.memberId]?.sheet.deathSaves?.stable).toBe(true);
    }
    ctx.sock.close();
  });

  it('目标满血时拒绝', async () => {
    const ctx = await setupCombat('急救房2');
    const res = await ackOf<{ ok?: boolean; message?: string }>(ctx.sock, 'combat:stabilize', {
      tokenId: `pc:${ctx.memberId}`,
    });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('生命值');
    ctx.sock.close();
  });
});

describe('多动作（multiattack）', () => {
  it('attacksPerTurn=2 的怪物一回合掷两次攻击骰', async () => {
    const ctx = await setupCombat('多打房1');
    // 通过 Host 状态板把怪物改成每回合两次攻击
    const before = (
      await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })
    ).json() as {
      stateBoard: {
        version: number;
        monsters: Record<string, Record<string, unknown>>;
      };
    };
    const monId = Object.keys(before.stateBoard.monsters)[0]!;
    const mon = before.stateBoard.monsters[monId]!;
    ctx.sock.emit('state:update', {
      patch: { monsters: { [monId]: { ...mon, attacksPerTurn: 2 } } },
      expectedVersion: before.stateBoard.version,
    });
    await new Promise((r) => setTimeout(r, 700));

    const dice: Array<{ expr: string }> = [];
    ctx.sock.on('msg:broadcast', (p: { msg?: { type?: string; roll?: { expr: string } } }) => {
      if (p.msg?.type === 'dice' && p.msg.roll) dice.push(p.msg.roll);
    });

    const res = await ackOf<PlanShape>(ctx.sock, 'combat:kp-turn', { tokenId: ctx.monsterTokenId });
    expect(res.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 900));
    // PC 有 40 血，两下打不死；应看到两次攻击骰
    const attackRolls = dice.filter((d) => d.expr.startsWith('1d20'));
    expect(attackRolls.length).toBeGreaterThanOrEqual(2);
    ctx.sock.close();
  });
});

/**
 * 玩家侧攻击走引擎（M20 / T-M20-04）。
 *
 * 这是「叙事交给 LLM，规则交给代码」的正面证据：以前玩家攻击只能靠 KP 发指令、
 * AC 由 LLM 给；现在客户端只声明打谁，其余（攻击加值、AC、状态、距离、伤害类型）
 * 全由服务端现取，掷骰与落血也在服务端。
 */
describe('combat:attack（玩家侧攻击走引擎）', () => {
  interface AttackOutcome {
    hit: boolean;
    critical: boolean;
    effectiveAc: number;
    damage: number;
    steps: string[];
  }
  interface AttackAck {
    ok?: boolean;
    message?: string;
    result?: AttackOutcome;
  }

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  function attackAck(sock: Socket, payload: unknown): Promise<AttackAck> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: 'ack 超时' }), 8000);
      (
        sock as unknown as { emit: (e: string, p: unknown, cb: (r: AttackAck) => void) => void }
      ).emit('combat:attack', payload, (resp: AttackAck) => {
        clearTimeout(timer);
        resolve(resp ?? {});
      });
    });
  }

  async function monsterHp(roomId: string): Promise<number> {
    const s = (await app.inject({ method: 'GET', url: `/rooms/${roomId}/state` })).json() as {
      stateBoard: { monsters: Record<string, { hp: { current: number } }> };
    };
    const first = Object.values(s.stateBoard.monsters)[0];
    return first === undefined ? -1 : first.hp.current;
  }

  async function pcSlots(roomId: string, memberId: string) {
    const s = (await app.inject({ method: 'GET', url: `/rooms/${roomId}/state` })).json() as {
      stateBoard: { map: { tokens: Array<{ id: string; slots?: { actionUsed: boolean } }> } };
    };
    return s.stateBoard.map.tokens.find((t) => t.id === `pc:${memberId}`)?.slots;
  }

  /** 以普通玩家身份加入已有房间（不带 hostToken） */
  async function connectPlayer(inviteCode: string, name: string): Promise<Socket> {
    const sock = await connect();
    const syncP = new Promise((r) => sock.once('room:sync', r as never));
    sock.emit('room:join', { inviteCode, name } as never);
    await syncP;
    return sock;
  }

  it('结构正确、掷攻击骰、消耗动作；命中则掉血、未命中则不掉', async () => {
    const ctx = await setupCombat('攻击房1');
    const dice: Array<{ expr: string }> = [];
    ctx.sock.on('msg:broadcast', (p: { msg?: { type?: string; roll?: { expr: string } } }) => {
      if (p.msg?.type === 'dice' && p.msg.roll) dice.push(p.msg.roll);
    });

    const hpBefore = await monsterHp(ctx.roomId);
    const res = await attackAck(ctx.sock, { targetTokenId: ctx.monsterTokenId });

    expect(res.ok).toBe(true);
    expect(res.result?.effectiveAc).toBe(15);
    expect(typeof res.result?.hit).toBe('boolean');
    expect(res.result?.steps.length ?? 0).toBeGreaterThan(0);

    await sleep(500);
    expect(dice.some((d) => d.expr.startsWith('1d20'))).toBe(true);
    // 攻击是标准动作：无论中不中都应扣掉动作槽
    expect((await pcSlots(ctx.roomId, ctx.memberId))?.actionUsed).toBe(true);

    const hpAfter = await monsterHp(ctx.roomId);
    if (res.result?.hit === true) {
      expect(hpAfter).toBeLessThanOrEqual(hpBefore);
      expect(res.result.damage).toBeGreaterThanOrEqual(0);
    } else {
      expect(hpAfter).toBe(hpBefore);
      expect(res.result?.damage).toBe(0);
    }
    ctx.sock.close();
  });

  it('同一回合第二次攻击被拒（动作已经用过）', async () => {
    const ctx = await setupCombat('攻击房2');
    const first = await attackAck(ctx.sock, { targetTokenId: ctx.monsterTokenId });
    expect(first.ok).toBe(true);
    const second = await attackAck(ctx.sock, { targetTokenId: ctx.monsterTokenId });
    expect(second.ok).toBe(false);
    expect(second.message).toContain('动作已经用过');
    ctx.sock.close();
  });

  it('不能攻击自己', async () => {
    const ctx = await setupCombat('攻击房3');
    const res = await attackAck(ctx.sock, { targetTokenId: `pc:${ctx.memberId}` });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('不能攻击自己');
    ctx.sock.close();
  });

  it('目标不在场时被拒', async () => {
    const ctx = await setupCombat('攻击房4');
    const res = await attackAck(ctx.sock, { targetTokenId: 'mon:nobody' });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('地图上没有这个棋子');
    ctx.sock.close();
  });

  it('非 Host 不能用别人的棋子攻击（权限闸）', async () => {
    const ctx = await setupCombat('攻击房5');
    const intruder = await connectPlayer(ctx.inviteCode, '路人');
    const res = await attackAck(intruder, {
      targetTokenId: ctx.monsterTokenId,
      attackerTokenId: `pc:${ctx.memberId}`,
    });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('只能用自己的棋子攻击');
    intruder.close();
    ctx.sock.close();
  });
});

/**
 * KP 怪物回合的动作槽 + 状态权威源（M20 / T-M20-05）。
 *
 * 锁住两个洞：Host 连点「怪物回合」不能让同一只怪一回合攻击多次；
 * 攻击用的双方状态与「目标回避」必须取自权威源（状态板 / 地图令牌），不再恒空。
 */
describe('KP 怪物回合的动作槽与状态（T-M20-05）', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  type DiceMsg = { msg?: { type?: string; roll?: { expr: string; total: number } } };

  function collectDice(sock: Socket): Array<{ expr: string; total: number }> {
    const rolls: Array<{ expr: string; total: number }> = [];
    sock.on('msg:broadcast', (p: DiceMsg) => {
      if (p.msg?.type === 'dice' && p.msg.roll) rolls.push(p.msg.roll);
    });
    return rolls;
  }

  it('同一只怪连点两次：第二次因动作已用过被拒', async () => {
    const ctx = await setupCombat('动作槽房1');
    const optionId = `attack-pc:${ctx.memberId}`;
    const first = await ackOf<PlanShape>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
      optionId,
    });
    expect(first.ok).toBe(true);
    await sleep(300);
    const second = await ackOf<PlanShape>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
      optionId,
    });
    expect(second.ok).toBe(false);
    expect(String(second.message)).toContain('动作已经用过');
    ctx.sock.close();
  });

  it('怪物被施加 unconscious → 不掷攻击骰（只 hold 或直接拒）', async () => {
    const ctx = await setupCombat('动作槽房2');
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: {
        version: number;
        map: { tokens: Array<{ id: string; [k: string]: unknown }>; [k: string]: unknown };
      };
    };
    const map = st.stateBoard.map;
    const tokens = map.tokens.map((t) =>
      t.id === ctx.monsterTokenId
        ? { ...t, conditions: [{ id: 'unconscious', label: '昏迷' }] }
        : t,
    );
    ctx.sock.emit('state:update', {
      patch: { map: { ...map, tokens } },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(700);

    const dice = collectDice(ctx.sock);
    const res = await ackOf<PlanShape>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
    });
    await sleep(400);
    // 失能 ⇒ 不掷任何攻击骰
    expect(dice.filter((d) => /^2?d20/.test(d.expr))).toHaveLength(0);
    if (res.ok === true) expect(res.plan?.option.kind).toBe('hold');
    ctx.sock.close();
  });

  it('目标回避（令牌 slots.dodging）→ 攻击骰带劣势（2d20kl1）', async () => {
    const ctx = await setupCombat('动作槽房3');
    const dodge = await ackOf<{ ok?: boolean; message?: string }>(ctx.sock, 'combat:action', {
      action: 'dodge',
    });
    expect(dodge.ok).toBe(true);
    await sleep(400);

    const dice = collectDice(ctx.sock);
    const res = await ackOf<PlanShape>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
      optionId: `attack-pc:${ctx.memberId}`,
    });
    expect(res.ok).toBe(true);
    await sleep(500);
    const attackRolls = dice.filter((d) => /^2?d20/.test(d.expr));
    expect(attackRolls.length).toBeGreaterThanOrEqual(1);
    // 劣势在骰式里展开成 2d20kl1（canonicalize 后不再带 " dis" 文本）
    expect(attackRolls[0]!.expr).toContain('kl1');
    ctx.sock.close();
  });

  it('回归钉：无状态、无回避时仍掷攻击骰并（命中则）扣血', async () => {
    const ctx = await setupCombat('动作槽房4');
    const before = (
      await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })
    ).json() as {
      stateBoard: { pcs: Record<string, { sheet: { hp: { current: number } } }> };
    };
    const hpBefore = before.stateBoard.pcs[ctx.memberId]!.sheet.hp.current;

    const dice = collectDice(ctx.sock);
    const res = await ackOf<PlanShape>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
      optionId: `attack-pc:${ctx.memberId}`,
    });
    expect(res.ok).toBe(true);
    await sleep(500);
    expect(dice.some((d) => /^1d20/.test(d.expr))).toBe(true);

    const after = (
      await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })
    ).json() as {
      stateBoard: { pcs: Record<string, { sheet: { hp: { current: number } } }> };
    };
    const hpAfter = after.stateBoard.pcs[ctx.memberId]!.sheet.hp.current;
    expect(hpAfter).toBeLessThanOrEqual(hpBefore);
    ctx.sock.close();
  });
});

/**
 * 撤离（Disengage）真正免借机（M20 / T-M20-07）。
 *
 * 免借机只认令牌上的 slots.disengaged（花过撤离动作）；客户端传的 data.disengage
 * 仅 Host 可当临场豁免用——普通玩家伪造它不能白嫖。
 */
describe('撤离免借机（T-M20-07）', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  type DiceMsg = { msg?: { type?: string; roll?: { expr: string; total: number } } };
  type SimpleAck = { ok?: boolean; message?: string };

  function collectDice(sock: Socket): Array<{ expr: string; total: number }> {
    const rolls: Array<{ expr: string; total: number }> = [];
    sock.on('msg:broadcast', (p: DiceMsg) => {
      if (p.msg?.type === 'dice' && p.msg.roll) rolls.push(p.msg.roll);
    });
    return rolls;
  }

  interface JoinResult {
    sock: Socket;
    memberId: string;
  }

  async function joinPlayer(inviteCode: string, name: string): Promise<JoinResult> {
    const sock = await connect();
    const syncP = new Promise<{ members: Array<{ id: string; name: string }> }>((r) =>
      sock.once('room:sync', r as never),
    );
    sock.emit('room:join', { inviteCode, name } as never);
    const sync = await syncP;
    return { sock, memberId: sync.members.find((m) => m.name === name)!.id };
  }

  async function addPcToBoard(
    hostSock: Socket,
    roomId: string,
    memberId: string,
    playerName: string,
  ): Promise<void> {
    // 已开团的会话里新加 PC：declarePc 只写 roster，不进已开团的状态板，
    // 这里用 Host 的 state:update 直接补一条 PC（地图令牌会在下一次同步时补位）。
    const st = (await app.inject({ method: 'GET', url: `/rooms/${roomId}/state` })).json() as {
      stateBoard: { version: number };
    };
    hostSock.emit('state:update', {
      patch: {
        pcs: {
          [memberId]: {
            sheet: {
              rulebook: 'dnd5e',
              playerName,
              occupation: '战士',
              abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
              proficiencyBonus: 2,
              ac: 8,
              hp: { max: 40, current: 40 },
              proficientSkills: [],
              proficientSaves: [],
              classId: 'fighter',
              level: 3,
            },
            conditions: [],
            resources: [],
          },
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
  }

  it('花动作撤离后再移动离开相邻格 → 不触发借机（无攻击骰）', async () => {
    const ctx = await setupCombat('撤离房1');
    const act = await ackOf<SimpleAck>(ctx.sock, 'combat:action', { action: 'disengage' });
    expect(act.ok).toBe(true);
    await sleep(300);

    const dice = collectDice(ctx.sock);
    const mv = await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: `pc:${ctx.memberId}`,
      to: { col: 0, row: 3 },
    });
    expect(mv.ok).toBe(true);
    await sleep(400);
    // 撤离动作写入 slots.disengaged，移动不再引发借机
    expect(dice.filter((d) => /^1d20/.test(d.expr))).toHaveLength(0);
    ctx.sock.close();
  });

  it('回归钉：没花撤离动作就移动离开 → 触发借机（有攻击骰）', async () => {
    const ctx = await setupCombat('撤离房2');
    const dice = collectDice(ctx.sock);
    const mv = await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: `pc:${ctx.memberId}`,
      to: { col: 0, row: 3 },
    });
    expect(mv.ok).toBe(true);
    await sleep(400);
    expect(dice.filter((d) => /^1d20/.test(d.expr)).length).toBeGreaterThanOrEqual(1);
    ctx.sock.close();
  });

  it('普通玩家伪造 data.disengage:true（没花动作）→ 仍然触发借机', async () => {
    const ctx = await setupCombat('撤离房3');
    // 先把 Host 的棋子挪远，保证只有地精威胁玩家。
    // 这里显式带 disengage（Host 临场豁免），否则地精会在摆位阶段先消耗掉借机反应。
    await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: `pc:${ctx.memberId}`,
      to: { col: 10, row: 9 },
      force: true,
      disengage: true,
    });
    await sleep(300);
    // 地精挪到 (1,1)：玩家棋子稍后 sync 到 (0,0)，与地精相邻
    await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: ctx.monsterTokenId,
      to: { col: 1, row: 1 },
      force: true,
    });
    await sleep(300);

    const player = await joinPlayer(ctx.inviteCode, '玩家甲');
    await addPcToBoard(ctx.sock, ctx.roomId, player.memberId, '玩家甲角色');

    const dice = collectDice(ctx.sock);
    const mv = await ackOf<SimpleAck>(player.sock, 'map:move', {
      tokenId: `pc:${player.memberId}`,
      to: { col: 0, row: 6 },
      disengage: true,
    } as never);
    expect(mv.ok).toBe(true);
    await sleep(400);
    // 普通玩家不能凭客户端字段白嫖：仍应吃借机
    expect(dice.filter((d) => /^1d20/.test(d.expr)).length).toBeGreaterThanOrEqual(1);
    player.sock.close();
    ctx.sock.close();
  });

  it('Host 带 data.disengage:true → 免借机（Host 临场豁免）', async () => {
    const ctx = await setupCombat('撤离房4');
    const dice = collectDice(ctx.sock);
    const mv = await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: `pc:${ctx.memberId}`,
      to: { col: 0, row: 3 },
      disengage: true,
    });
    expect(mv.ok).toBe(true);
    await sleep(400);
    expect(dice.filter((d) => /^1d20/.test(d.expr))).toHaveLength(0);
    ctx.sock.close();
  });
});

/**
 * 借机攻击消耗反应（M20 / T-M20-09）。
 *
 * 规则书「反应」：反应在你自己的回合之外使用，用过后直到你下个回合开始前都不能再用。
 * 借机攻击就是反应的一种——同一只怪同一轮只能借机一次，但每只生物各自有一个反应。
 */
describe('借机攻击消耗反应（T-M20-09）', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  type DiceMsg = { msg?: { type?: string; roll?: { expr: string; total: number } } };
  type NoticeMsg = { msg?: { type?: string; content?: string } };
  type SimpleAck = { ok?: boolean; message?: string };

  function collectDice(sock: Socket): Array<{ expr: string; total: number }> {
    const rolls: Array<{ expr: string; total: number }> = [];
    sock.on('msg:broadcast', (p: DiceMsg) => {
      if (p.msg?.type === 'dice' && p.msg.roll) rolls.push(p.msg.roll);
    });
    return rolls;
  }

  function collectNotices(sock: Socket): string[] {
    const out: string[] = [];
    sock.on('msg:broadcast', (p: NoticeMsg) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string') out.push(p.msg.content);
    });
    return out;
  }

  const PC_SHEET = {
    rulebook: 'dnd5e',
    playerName: '二号角色',
    occupation: '战士',
    abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
    proficiencyBonus: 2,
    ac: 8,
    hp: { max: 40, current: 40 },
    proficientSkills: [],
    proficientSaves: [],
    classId: 'fighter',
    level: 3,
  };

  /** 已开团会话里补一个 PC（declarePc 只写 roster，不进已开团的状态板） */
  async function addPcKey(hostSock: Socket, roomId: string, key: string): Promise<void> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${roomId}/state` })).json() as {
      stateBoard: { version: number };
    };
    hostSock.emit('state:update', {
      patch: { pcs: { [key]: { sheet: PC_SHEET, conditions: [], resources: [] } } },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
  }

  it('同一只怪同一轮两次借机机会 → 只掷第一次骰，第二次记「反应」', async () => {
    const ctx = await setupCombat('反应房1');
    // 补一个 PC（先只进状态板；地图令牌会在下一次移动同步时补位）
    await addPcKey(ctx.sock, ctx.roomId, 'second-pc');

    const dice = collectDice(ctx.sock);
    const notices = collectNotices(ctx.sock);

    // ① Host 自己的 PC 从地精身边走开 → 地精的第一次借机（消耗反应）
    const mv1 = await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: `pc:${ctx.memberId}`,
      to: { col: 0, row: 3 },
    });
    expect(mv1.ok).toBe(true);
    await sleep(400);

    // 把补位的第二个 PC 摆到地精旁边（Host 摆位，不触发额外借机）
    const mid = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: {
        version: number;
        map: {
          tokens: Array<{ id: string; cell: { col: number; row: number } }>;
          [k: string]: unknown;
        };
      };
    };
    const goblinCell = mid.stateBoard.map.tokens.find((tk) => tk.id === ctx.monsterTokenId)!.cell;
    const spot = { col: goblinCell.col, row: goblinCell.row + 1 };
    ctx.sock.emit('state:update', {
      patch: {
        map: {
          ...mid.stateBoard.map,
          tokens: mid.stateBoard.map.tokens.map((tk) =>
            tk.id === 'pc:second-pc' ? { ...tk, cell: spot } : tk,
          ),
        },
      },
      expectedVersion: mid.stateBoard.version,
    } as never);
    await sleep(400);

    // ② 第二个 PC 也从同一只地精身边走开 → 反应已用完，不再掷骰
    const mv2 = await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: 'pc:second-pc',
      to: { col: spot.col, row: spot.row + 5 },
    });
    expect(mv2.ok).toBe(true);
    await sleep(400);

    // 整轮只掷了 1 次攻击骰
    expect(dice.filter((d) => /^1d20/.test(d.expr))).toHaveLength(1);
    expect(notices.join('\n')).toContain('反应已用完');
    ctx.sock.close();
  });

  it('换一只怪 → 反应各算各的，两只怪都能借机', async () => {
    const ctx = await setupCombat('反应房2');
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: {
        version: number;
        monsters: Record<string, unknown>;
        map: { tokens: Array<Record<string, unknown> & { id: string }>; [k: string]: unknown };
      };
    };
    // 在 (0,1) 放第二只地精（与 Host 的 PC 相邻）
    ctx.sock.emit('state:update', {
      patch: {
        monsters: {
          ...st.stateBoard.monsters,
          'goblin-2': {
            id: 'goblin-2',
            name: '地精二号',
            ac: 15,
            hp: { max: 7, current: 7 },
            attackBonus: 4,
            damageExpr: '1d6+2',
          },
        },
        map: {
          ...st.stateBoard.map,
          tokens: [
            ...st.stateBoard.map.tokens,
            { id: 'mon:goblin-2', cell: { col: 0, row: 1 }, size: 1, speedFt: 30, movedFt: 0 },
          ],
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(500);

    const dice = collectDice(ctx.sock);
    const mv = await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: `pc:${ctx.memberId}`,
      to: { col: 0, row: 3 },
    });
    expect(mv.ok).toBe(true);
    await sleep(400);
    // 两只怪各自有一个反应 → 两次借机攻击骰
    expect(dice.filter((d) => /^1d20/.test(d.expr))).toHaveLength(2);
    ctx.sock.close();
  });

  it('回归钉：单次借机与改造前一致（掷骰 + note 文案）', async () => {
    const ctx = await setupCombat('反应房3');
    const dice = collectDice(ctx.sock);
    const notices = collectNotices(ctx.sock);
    const mv = await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: `pc:${ctx.memberId}`,
      to: { col: 0, row: 3 },
    });
    expect(mv.ok).toBe(true);
    await sleep(400);
    expect(dice.filter((d) => /^1d20/.test(d.expr))).toHaveLength(1);
    expect(notices.some((n) => n.includes('借机攻击：') && n.includes('地精'))).toBe(true);
    ctx.sock.close();
  });
});

/**
 * 陷阱豁免走 resolveSave（M21 / T-M21-06）。
 *
 * 陷阱豁免是「豁免」不是「攻击」：要吃到力竭惩罚、要按「麻痹/震慑/石化/昏迷自动失败
 * 力量与敏捷豁免」结算。统一走 resolveSave 后，这些口径与 planAttack 那条线一致。
 */
describe('陷阱豁免走 resolveSave（T-M21-06）', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  type DiceMsg = { msg?: { type?: string; roll?: { expr: string; total: number } } };
  type NoticeMsg = { msg?: { type?: string; content?: string } };
  type SimpleAck = { ok?: boolean; message?: string };
  type ConditionRow = { id: string; label: string; level?: number };

  /** 陷阱格子：PC 出生点旁（PC 在 (1,0)，地精在 (2,0)，这里仍在触及内 → 不引发借机） */
  const TRAP_CELL = { col: 2, row: 1 };

  function collectDice(sock: Socket): Array<{ expr: string; total: number }> {
    const rolls: Array<{ expr: string; total: number }> = [];
    sock.on('msg:broadcast', (p: DiceMsg) => {
      if (p.msg?.type === 'dice' && p.msg.roll) rolls.push(p.msg.roll);
    });
    return rolls;
  }

  function collectNotices(sock: Socket): string[] {
    const out: string[] = [];
    sock.on('msg:broadcast', (p: NoticeMsg) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string') out.push(p.msg.content);
    });
    return out;
  }

  async function addTrap(ctx: Ctx): Promise<void> {
    const res = await ackOf<SimpleAck>(ctx.sock, 'map:add-mark', {
      kind: 'hazard',
      name: '绊网',
      cell: TRAP_CELL,
      dc: 12,
      saveAbility: 'dex',
      damageExpr: '1d6',
    });
    expect(res.ok).toBe(true);
    await sleep(400);
  }

  async function setPcConditions(ctx: Ctx, conditions: ConditionRow[]): Promise<void> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: { version: number; pcs: Record<string, Record<string, unknown>> };
    };
    const pc = st.stateBoard.pcs[ctx.memberId]!;
    ctx.sock.emit('state:update', {
      patch: { pcs: { [ctx.memberId]: { ...pc, conditions } } },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
  }

  /** 陷阱豁免骰（DC12 的那颗；攻击骰目标是 AC，不会撞 >=12） */
  function trapSaveRolls(rolls: Array<{ expr: string; total: number }>) {
    return rolls.filter((d) => d.expr.includes('>=12'));
  }

  it('普通 PC 踩陷阱 → 掷 1d20+1>=12 豁免（回归钉）', async () => {
    const ctx = await setupCombat('陷阱房1');
    await addTrap(ctx);
    const dice = collectDice(ctx.sock);
    const mv = await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: `pc:${ctx.memberId}`,
      to: TRAP_CELL,
    });
    expect(mv.ok).toBe(true);
    await sleep(400);
    const saves = trapSaveRolls(dice);
    expect(saves).toHaveLength(1);
    // dex 12 → 调整值 +1，无熟练、无力竭、无掩体
    expect(saves[0]!.expr).toBe('1d20+1>=12');
    ctx.sock.close();
  });

  it('PC 麻痹（paralyzed）→ 不掷骰，按自动失败全额结算，notice 含「自动失败」', async () => {
    const ctx = await setupCombat('陷阱房2');
    await addTrap(ctx);
    await setPcConditions(ctx, [{ id: 'paralyzed', label: '麻痹' }]);
    const dice = collectDice(ctx.sock);
    const notices = collectNotices(ctx.sock);
    const mv = await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: `pc:${ctx.memberId}`,
      to: TRAP_CELL,
    });
    expect(mv.ok).toBe(true);
    await sleep(400);
    // 自动失败不掷豁免骰
    expect(trapSaveRolls(dice)).toHaveLength(0);
    expect(notices.join('\n')).toContain('自动失败');
    ctx.sock.close();
  });

  it('力竭 2 级 → 豁免修正比正常小 4（1d20-3>=12）', async () => {
    const ctx = await setupCombat('陷阱房3');
    await addTrap(ctx);
    await setPcConditions(ctx, [{ id: 'exhaustion', label: '力竭', level: 2 }]);
    const dice = collectDice(ctx.sock);
    const mv = await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: `pc:${ctx.memberId}`,
      to: TRAP_CELL,
    });
    expect(mv.ok).toBe(true);
    await sleep(400);
    const saves = trapSaveRolls(dice);
    expect(saves).toHaveLength(1);
    // base +1，力竭 2 级 -4 → -3
    expect(saves[0]!.expr).toBe('1d20-3>=12');
    ctx.sock.close();
  });
});

/**
 * 掩体来源（M20 / T-M20-12）。
 *
 * 掩体档位挂在令牌上（Host 在界面设），攻击时按目标令牌读取：半掩体 AC +2、
 * 四分之三 +5、全掩体不可瞄准。缺字段 = 无掩体，老行为不变。
 */
describe('掩体来源（T-M20-12）', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  type DiceMsg = { msg?: { type?: string; roll?: { expr: string; total: number } } };
  type CoverKind4 = 'none' | 'half' | 'three-quarters' | 'total';

  interface AttackResult {
    hit: boolean;
    critical: boolean;
    effectiveAc: number;
    damage: number;
    steps: string[];
  }
  interface AttackAck {
    ok?: boolean;
    message?: string;
    result?: AttackResult;
  }

  function attackAck(sock: Socket, payload: unknown): Promise<AttackAck> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: 'ack 超时' }), 8000);
      (
        sock as unknown as {
          emit: (e: string, p: unknown, cb: (r: AttackAck) => void) => void;
        }
      ).emit('combat:attack', payload, (resp: AttackAck) => {
        clearTimeout(timer);
        resolve(resp ?? {});
      });
    });
  }

  function collectDice(sock: Socket): Array<{ expr: string; total: number }> {
    const rolls: Array<{ expr: string; total: number }> = [];
    sock.on('msg:broadcast', (p: DiceMsg) => {
      if (p.msg?.type === 'dice' && p.msg.roll) rolls.push(p.msg.roll);
    });
    return rolls;
  }

  async function setTokenCover(ctx: Ctx, tokenId: string, cover: CoverKind4): Promise<void> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: {
        version: number;
        map: { tokens: Array<Record<string, unknown> & { id: string }>; [k: string]: unknown };
      };
    };
    const map = st.stateBoard.map;
    ctx.sock.emit('state:update', {
      patch: {
        map: {
          ...map,
          tokens: map.tokens.map((tk) => (tk.id === tokenId ? { ...tk, cover } : tk)),
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
  }

  it('目标半掩体 → effectiveAc +2，且 steps 含「掩体」', async () => {
    const ctx = await setupCombat('掩体房1');
    await setTokenCover(ctx, ctx.monsterTokenId, 'half');
    const res = await attackAck(ctx.sock, { targetTokenId: ctx.monsterTokenId });
    expect(res.ok).toBe(true);
    expect(res.result?.effectiveAc).toBe(17); // 地精 AC 15 + 2
    expect(res.result?.steps.some((s) => s.includes('掩体'))).toBe(true);
    ctx.sock.close();
  });

  it('目标全掩体 → ack 失败、message 含「全掩体」，且不掷骰', async () => {
    const ctx = await setupCombat('掩体房2');
    await setTokenCover(ctx, ctx.monsterTokenId, 'total');
    const dice = collectDice(ctx.sock);
    const res = await attackAck(ctx.sock, { targetTokenId: ctx.monsterTokenId });
    expect(res.ok).toBe(false);
    expect(String(res.message)).toContain('全掩体');
    await sleep(300);
    expect(dice.filter((d) => /^1d20/.test(d.expr))).toHaveLength(0);
    ctx.sock.close();
  });

  it('回归钉：目标无 cover 字段 → effectiveAc 不变（AC 15）', async () => {
    const ctx = await setupCombat('掩体房3');
    const res = await attackAck(ctx.sock, { targetTokenId: ctx.monsterTokenId });
    expect(res.ok).toBe(true);
    expect(res.result?.effectiveAc).toBe(15);
    ctx.sock.close();
  });

  it('KP 回合：PC 半掩体 → 怪物攻击骰式里的 AC 比原来高 2（1d20+4>=10）', async () => {
    const ctx = await setupCombat('掩体房4');
    await setTokenCover(ctx, `pc:${ctx.memberId}`, 'half');
    const dice = collectDice(ctx.sock);
    const res = await ackOf<PlanShape>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
      optionId: `attack-pc:${ctx.memberId}`,
    });
    expect(res.ok).toBe(true);
    await sleep(500);
    const attackRolls = dice.filter((d) => /^1d20/.test(d.expr));
    expect(attackRolls.length).toBeGreaterThanOrEqual(1);
    expect(attackRolls[0]!.expr).toContain('>=10'); // PC AC 8 + 2
    ctx.sock.close();
  });
});

/**
 * 施加 / 解除结构化状态（M21 / T-M21-07）。
 *
 * 在它之前，状态只能靠 Host 手改 `state:update`，而且怪物状态在令牌、PC 状态在状态板，
 * 两处口径不统一。这条链的价值不只是「少点几次」——它让**状态立刻能被攻击判定吃到**：
 * 最后一例就是「施加倒地 → 5 尺内攻击带优势」的端到端证明。
 */
describe('combat:condition（Host 施加/解除状态）', () => {
  interface CondAck {
    ok?: boolean;
    message?: string;
  }
  interface StateShape {
    stateBoard: {
      version: number;
      pcs: Record<string, { conditions: Array<Record<string, unknown>> }>;
      map: {
        tokens: Array<{ id: string; conditions?: Array<Record<string, unknown>> }>;
      };
    };
  }

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  function condAck(sock: Socket, payload: unknown): Promise<CondAck> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: 'ack 超时' }), 8000);
      (sock as unknown as { emit: (e: string, p: unknown, cb: (r: CondAck) => void) => void }).emit(
        'combat:condition',
        payload,
        (resp: CondAck) => {
          clearTimeout(timer);
          resolve(resp ?? {});
        },
      );
    });
  }

  async function readBoard(roomId: string): Promise<StateShape> {
    return (
      await app.inject({
        method: 'GET',
        url: `/rooms/${roomId}/state`,
      })
    ).json() as StateShape;
  }

  /** 以普通玩家身份加入已有房间（不带 hostToken） */
  async function connectPlayer(inviteCode: string, name: string): Promise<Socket> {
    const sock = await connect();
    const syncP = new Promise((r) => sock.once('room:sync', r as never));
    sock.emit('room:join', { inviteCode, name } as never);
    await syncP;
    return sock;
  }

  it('给怪物施加倒地 → 落在令牌上；重复施加只有一条（替换不追加）', async () => {
    const ctx = await setupCombat('状态房1');
    const first = await condAck(ctx.sock, {
      op: 'apply',
      tokenId: ctx.monsterTokenId,
      condition: { id: 'prone', label: '倒地' },
    });
    expect(first.ok).toBe(true);
    await sleep(400);

    let token = (await readBoard(ctx.roomId)).stateBoard.map.tokens.find(
      (t) => t.id === ctx.monsterTokenId,
    );
    expect(token?.conditions?.filter((c) => c['id'] === 'prone')).toHaveLength(1);

    const second = await condAck(ctx.sock, {
      op: 'apply',
      tokenId: ctx.monsterTokenId,
      condition: { id: 'prone', label: '倒地', rounds: 2 },
    });
    expect(second.ok).toBe(true);
    await sleep(400);

    token = (await readBoard(ctx.roomId)).stateBoard.map.tokens.find(
      (t) => t.id === ctx.monsterTokenId,
    );
    const prone = token?.conditions?.filter((c) => c['id'] === 'prone') ?? [];
    expect(prone).toHaveLength(1);
    expect(prone[0]?.['rounds']).toBe(2);
    ctx.sock.close();
  });

  it('解除状态 → 令牌上不再有它', async () => {
    const ctx = await setupCombat('状态房2');
    await condAck(ctx.sock, {
      op: 'apply',
      tokenId: ctx.monsterTokenId,
      condition: { id: 'poisoned', label: '中毒' },
    });
    await sleep(400);
    const removed = await condAck(ctx.sock, {
      op: 'remove',
      tokenId: ctx.monsterTokenId,
      condition: { id: 'poisoned', label: '中毒' },
    });
    expect(removed.ok).toBe(true);
    await sleep(400);
    const token = (await readBoard(ctx.roomId)).stateBoard.map.tokens.find(
      (t) => t.id === ctx.monsterTokenId,
    );
    expect(token?.conditions?.some((c) => c['id'] === 'poisoned')).toBe(false);
    ctx.sock.close();
  });

  it('给 PC 施加中毒 → 落在状态板 pcs（不是令牌）', async () => {
    const ctx = await setupCombat('状态房3');
    const res = await condAck(ctx.sock, {
      op: 'apply',
      tokenId: `pc:${ctx.memberId}`,
      condition: { id: 'poisoned', label: '中毒' },
    });
    expect(res.ok).toBe(true);
    await sleep(400);
    const pc = (await readBoard(ctx.roomId)).stateBoard.pcs[ctx.memberId];
    expect(pc?.conditions.some((c) => c['id'] === 'poisoned')).toBe(true);
    ctx.sock.close();
  });

  it('非 Host 调用被拒', async () => {
    const ctx = await setupCombat('状态房4');
    const intruder = await connectPlayer(ctx.inviteCode, '路人');
    const res = await condAck(intruder, {
      op: 'apply',
      tokenId: ctx.monsterTokenId,
      condition: { id: 'prone', label: '倒地' },
    });
    expect(res.ok).toBe(false);
    expect(String(res.message)).toContain('Host');
    intruder.close();
    ctx.sock.close();
  });

  it('施加倒地后攻击 5 尺内目标 → 攻击骰带优势（kh1）', async () => {
    const ctx = await setupCombat('状态房5');
    const dice: Array<{ expr: string }> = [];
    ctx.sock.on('msg:broadcast', (p: { msg?: { type?: string; roll?: { expr: string } } }) => {
      if (p.msg?.type === 'dice' && p.msg.roll) dice.push(p.msg.roll);
    });

    await condAck(ctx.sock, {
      op: 'apply',
      tokenId: ctx.monsterTokenId,
      condition: { id: 'prone', label: '倒地' },
    });
    await sleep(400);

    const res = await ackOf<PlanShape>(ctx.sock, 'combat:attack', {
      targetTokenId: ctx.monsterTokenId,
    });
    expect(res.ok).toBe(true);
    await sleep(500);
    const attackRolls = dice.filter((d) => /^2d20/.test(d.expr));
    expect(attackRolls.length).toBeGreaterThanOrEqual(1);
    expect(attackRolls[0]!.expr).toContain('kh1');
    ctx.sock.close();
  });
});

/**
 * 状态轮数递减（M21 / T-M21-08）。
 *
 * `ConditionState.rounds` 此前只有 schema 和 UI，没有任何递减逻辑——填了
 * 「2 回合」的状态永远不消失。本组用例钉住：Host 手动推进回合时递减一次、
 * 第二次推进到期移除并给系统提示；**不推进（只改事实）时不扣回合**。
 *
 * 推进仍只来自 Host 的 `state:update`（ADR-3-06：没有定时器、不自动推进）。
 */
describe('state:update（回合推进的状态轮数递减）', () => {
  interface TickStateShape {
    stateBoard: {
      version: number;
      scene: {
        name: string;
        time: string;
        publicDesc: string;
        initiative?: { order: unknown[]; currentIdx: number; round: number } | null;
      };
      pcs: Record<string, { conditions: Array<Record<string, unknown>> }>;
      map: { tokens: Array<{ id: string; conditions?: Array<Record<string, unknown>> }> };
    };
  }

  interface CondAck {
    ok?: boolean;
    message?: string;
  }

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  function condAck(sock: Socket, payload: unknown): Promise<CondAck> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: 'ack 超时' }), 8000);
      (sock as unknown as { emit: (e: string, p: unknown, cb: (r: CondAck) => void) => void }).emit(
        'combat:condition',
        payload,
        (resp: CondAck) => {
          clearTimeout(timer);
          resolve(resp ?? {});
        },
      );
    });
  }

  async function readBoard(roomId: string): Promise<TickStateShape> {
    return (
      await app.inject({ method: 'GET', url: `/rooms/${roomId}/state` })
    ).json() as TickStateShape;
  }

  /** 模拟 Host 手动推进一步：轮次 +1（整块 scene 替换，符合 patch 语义） */
  async function advanceRound(ctx: Ctx): Promise<void> {
    const st = await readBoard(ctx.roomId);
    const scene = st.stateBoard.scene;
    const initiative = scene.initiative ?? { order: [], currentIdx: 0, round: 0 };
    ctx.sock.emit('state:update', {
      patch: {
        scene: { ...scene, initiative: { ...initiative, round: initiative.round + 1 } },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
  }

  function collectNotices(sock: Socket): string[] {
    const notices: string[] = [];
    sock.on('msg:broadcast', (p: { msg?: { type?: string; content?: string } }) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string') {
        notices.push(p.msg.content);
      }
    });
    return notices;
  }

  function tokenConditions(st: TickStateShape, tokenId: string): Array<Record<string, unknown>> {
    return st.stateBoard.map.tokens.find((t) => t.id === tokenId)?.conditions ?? [];
  }

  it('推进一步 rounds 2→1，再推进 → 消失且系统提示含「到期」', async () => {
    const ctx = await setupCombat('轮数房1');
    const notices = collectNotices(ctx.sock);

    // 怪物状态写地图令牌、PC 状态写状态板——两处来源都要递减
    await condAck(ctx.sock, {
      op: 'apply',
      tokenId: ctx.monsterTokenId,
      condition: { id: 'prone', label: '倒地', rounds: 2 },
    });
    await sleep(400);
    await condAck(ctx.sock, {
      op: 'apply',
      tokenId: `pc:${ctx.memberId}`,
      condition: { id: 'poisoned', label: '中毒', rounds: 2 },
    });
    await sleep(400);

    // 第一步：2 → 1
    await advanceRound(ctx);
    let st = await readBoard(ctx.roomId);
    expect(
      tokenConditions(st, ctx.monsterTokenId).find((c) => c['id'] === 'prone')?.['rounds'],
    ).toBe(1);
    expect(
      st.stateBoard.pcs[ctx.memberId]!.conditions.find((c) => c['id'] === 'poisoned')?.['rounds'],
    ).toBe(1);

    // 第二步：1 → 到期移除
    await advanceRound(ctx);
    st = await readBoard(ctx.roomId);
    expect(tokenConditions(st, ctx.monsterTokenId).some((c) => c['id'] === 'prone')).toBe(false);
    expect(st.stateBoard.pcs[ctx.memberId]!.conditions.some((c) => c['id'] === 'poisoned')).toBe(
      false,
    );
    expect(notices.some((n) => n.includes('到期'))).toBe(true);
    expect(notices.some((n) => n.includes('倒地') && n.includes('中毒'))).toBe(true);

    ctx.sock.close();
  });

  it('回归钉：不推进（只改 facts）时 rounds 不变', async () => {
    const ctx = await setupCombat('轮数房2');
    await condAck(ctx.sock, {
      op: 'apply',
      tokenId: ctx.monsterTokenId,
      condition: { id: 'prone', label: '倒地', rounds: 2 },
    });
    await sleep(400);

    const before = await readBoard(ctx.roomId);
    ctx.sock.emit('state:update', {
      // 只改事实：没有任何回合推进信息，rounds 不该被扣
      patch: { facts: ['只改了一条事实'] },
      expectedVersion: before.stateBoard.version,
    } as never);
    await sleep(400);

    const after = await readBoard(ctx.roomId);
    expect(
      tokenConditions(after, ctx.monsterTokenId).find((c) => c['id'] === 'prone')?.['rounds'],
    ).toBe(2);
    ctx.sock.close();
  });
});

/**
 * 燃烧 / 窒息 tick（M22 / T-M22-02）。
 *
 * 病史：`hazards.ts` 的 `burningTick()` / `suffocationExhaustionGain()` 此前零消费方——
 * 「站在火里每回合吃 1d4」「屏息用尽后每回合 +1 级力竭」两条规则从来没算过。
 *
 * 接线点与状态轮数递减同一处：Host 手动推进回合时结算一次（**没有定时器**）。
 * 「燃烧」「窒息」都不是 15 条状态枚举之一，所以按 `label` 认。
 */
describe('state:update（回合推进的燃烧/窒息结算）', () => {
  interface HazardStateShape {
    stateBoard: {
      version: number;
      scene: {
        name: string;
        time: string;
        publicDesc: string;
        initiative?: { order: unknown[]; currentIdx: number; round: number } | null;
      };
      pcs: Record<string, { conditions: Array<Record<string, unknown>> }>;
      monsters?: Record<string, { id: string; hp: { max: number; current: number } }>;
      map: { tokens: Array<{ id: string; conditions?: Array<Record<string, unknown>> }> };
    };
  }

  interface CondAck {
    ok?: boolean;
    message?: string;
  }

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  function condAck(sock: Socket, payload: unknown): Promise<CondAck> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: 'ack 超时' }), 8000);
      (sock as unknown as { emit: (e: string, p: unknown, cb: (r: CondAck) => void) => void }).emit(
        'combat:condition',
        payload,
        (resp: CondAck) => {
          clearTimeout(timer);
          resolve(resp ?? {});
        },
      );
    });
  }

  async function readBoard(roomId: string): Promise<HazardStateShape> {
    return (
      await app.inject({ method: 'GET', url: `/rooms/${roomId}/state` })
    ).json() as HazardStateShape;
  }

  /** 模拟 Host 手动推进一步（轮次 +1，整块 scene 替换） */
  async function advanceRound(ctx: Ctx): Promise<void> {
    const st = await readBoard(ctx.roomId);
    const scene = st.stateBoard.scene;
    const initiative = scene.initiative ?? { order: [], currentIdx: 0, round: 0 };
    ctx.sock.emit('state:update', {
      patch: {
        scene: { ...scene, initiative: { ...initiative, round: initiative.round + 1 } },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(500);
  }

  function collectNotices(sock: Socket): string[] {
    const notices: string[] = [];
    sock.on('msg:broadcast', (p: { msg?: { type?: string; content?: string } }) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string') {
        notices.push(p.msg.content);
      }
    });
    return notices;
  }

  function collectDice(sock: Socket): Array<{ expr: string }> {
    const rolls: Array<{ expr: string }> = [];
    sock.on('msg:broadcast', (p: { msg?: { type?: string; roll?: { expr: string } } }) => {
      if (p.msg?.type === 'dice' && p.msg.roll) rolls.push(p.msg.roll);
    });
    return rolls;
  }

  /** 怪物实例 id（地图令牌是 mon:<id>） */
  function monsterIdOf(ctx: Ctx): string {
    return ctx.monsterTokenId.slice('mon:'.length);
  }

  it('燃烧的怪物：每推进一轮掷一次 1d4、掉血，且提示含「燃烧」', async () => {
    const ctx = await setupCombat('燃烧房1');
    const notices = collectNotices(ctx.sock);
    const dice = collectDice(ctx.sock);

    await condAck(ctx.sock, {
      op: 'apply',
      tokenId: ctx.monsterTokenId,
      condition: { label: '燃烧' },
    });
    await sleep(400);
    const hpBefore = (await readBoard(ctx.roomId)).stateBoard.monsters![monsterIdOf(ctx)]!.hp
      .current;

    await advanceRound(ctx);
    const afterFirst = await readBoard(ctx.roomId);
    const hpAfterFirst = afterFirst.stateBoard.monsters![monsterIdOf(ctx)]!.hp.current;
    expect(dice.filter((d) => d.expr === '1d4').length).toBeGreaterThanOrEqual(1);
    expect(hpAfterFirst).toBeLessThan(hpBefore);
    expect(notices.some((n) => n.includes('燃烧'))).toBe(true);

    // 再推进一轮 → 再掷一次（证明是每轮一次，不是只算第一次）
    const firstCount = dice.filter((d) => d.expr === '1d4').length;
    await advanceRound(ctx);
    expect(dice.filter((d) => d.expr === '1d4').length).toBe(firstCount + 1);

    ctx.sock.close();
  });

  it('回归钉：没有燃烧状态 → 推进时不产生任何 1d4 骰', async () => {
    const ctx = await setupCombat('燃烧房2');
    const dice = collectDice(ctx.sock);
    await advanceRound(ctx);
    expect(dice.filter((d) => d.expr === '1d4')).toHaveLength(0);
    ctx.sock.close();
  });

  it('窒息：PC 力竭等级每推进一轮 +1（1 → 2），提示含「窒息」', async () => {
    const ctx = await setupCombat('窒息房1');
    const notices = collectNotices(ctx.sock);
    await condAck(ctx.sock, {
      op: 'apply',
      tokenId: `pc:${ctx.memberId}`,
      condition: { id: 'exhaustion', label: '窒息', level: 1 },
    });
    await sleep(400);

    await advanceRound(ctx);
    const st = await readBoard(ctx.roomId);
    const cond = st.stateBoard.pcs[ctx.memberId]!.conditions.find((c) => c['id'] === 'exhaustion');
    expect(cond?.['level']).toBe(2);
    expect(notices.some((n) => n.includes('窒息'))).toBe(true);
    ctx.sock.close();
  });

  it('窒息上限 5 级：已经 5 级时推进不再往上加', async () => {
    const ctx = await setupCombat('窒息房2');
    await condAck(ctx.sock, {
      op: 'apply',
      tokenId: `pc:${ctx.memberId}`,
      condition: { id: 'exhaustion', label: '窒息', level: 5 },
    });
    await sleep(400);

    await advanceRound(ctx);
    const st = await readBoard(ctx.roomId);
    const cond = st.stateBoard.pcs[ctx.memberId]!.conditions.find((c) => c['id'] === 'exhaustion');
    expect(cond?.['level']).toBe(5);
    ctx.sock.close();
  });

  it('回归钉：不推进（只改 facts）→ 不掷骰、力竭等级不变', async () => {
    const ctx = await setupCombat('窒息房3');
    const dice = collectDice(ctx.sock);
    await condAck(ctx.sock, {
      op: 'apply',
      tokenId: `pc:${ctx.memberId}`,
      condition: { id: 'exhaustion', label: '窒息', level: 1 },
    });
    await sleep(400);

    const before = await readBoard(ctx.roomId);
    ctx.sock.emit('state:update', {
      patch: { facts: ['只改了一条事实'] },
      expectedVersion: before.stateBoard.version,
    } as never);
    await sleep(500);

    const after = await readBoard(ctx.roomId);
    const cond = after.stateBoard.pcs[ctx.memberId]!.conditions.find(
      (c) => c['id'] === 'exhaustion',
    );
    expect(cond?.['level']).toBe(1);
    expect(dice.filter((d) => d.expr === '1d4')).toHaveLength(0);
    ctx.sock.close();
  });
});

/**
 * 遭遇开始 / 结束（M23 / T-M23-03）。
 *
 * 病史：此前没有任何「遭遇开始了」的信号——动作槽只能靠回合推进被动重置；
 * 打完也没有收尾，XP 从来没结算过。
 *
 * 这两个事件只做 Host 已经决定的事：开始 = 清空回合槽 + 记事实；
 * 结束 = 判全灭 + 结算 XP。**不清怪物、不推进回合**。
 */
describe('combat:start / combat:end（遭遇边界与 XP 结算）', () => {
  interface CombatStateShape {
    stateBoard: {
      version: number;
      facts: string[];
      pcs: Record<
        string,
        { sheet: { xp?: number; rulebook?: string }; conditions: Array<Record<string, unknown>> }
      >;
      monsters?: Record<string, { id: string; name: string; hp: { max: number; current: number } }>;
      map: {
        tokens: Array<{
          id: string;
          slots?: { actionUsed?: boolean; bonusUsed?: boolean; reactionUsed?: boolean };
          movedFt?: number;
        }>;
      };
    };
  }

  interface BoundaryAck {
    ok?: boolean;
    message?: string;
    surprise?: string;
    totalXp?: number;
    perPc?: number;
    awarded?: string[];
    skipped?: string[];
  }

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  function boundaryAck(sock: Socket, event: string, payload: unknown): Promise<BoundaryAck> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: 'ack 超时' }), 8000);
      (
        sock as unknown as {
          emit: (e: string, p: unknown, cb: (r: BoundaryAck) => void) => void;
        }
      ).emit(event, payload, (resp: BoundaryAck) => {
        clearTimeout(timer);
        resolve(resp ?? {});
      });
    });
  }

  async function readBoard(roomId: string): Promise<CombatStateShape> {
    return (
      await app.inject({ method: 'GET', url: `/rooms/${roomId}/state` })
    ).json() as CombatStateShape;
  }

  async function connectPlayer(inviteCode: string, name: string): Promise<Socket> {
    const sock = await connect();
    const syncP = new Promise((r) => sock.once('room:sync', r as never));
    sock.emit('room:join', { inviteCode, name } as never);
    await syncP;
    return sock;
  }

  /** 直接把怪物打到 0 血（省掉掷骰的随机性：全灭判定只读 hp.current） */
  async function killAllMonsters(ctx: Ctx): Promise<void> {
    const st = await readBoard(ctx.roomId);
    const monsters = st.stateBoard.monsters ?? {};
    const next: typeof monsters = {};
    for (const [id, monster] of Object.entries(monsters)) {
      next[id] = { ...monster, hp: { ...monster.hp, current: 0 } };
    }
    ctx.sock.emit('state:update', {
      patch: { monsters: next },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
  }

  it('combat:start 清空所有令牌的回合槽，并写一条「遭遇开始」事实', async () => {
    const ctx = await setupCombat('遭遇房1');
    // 先花掉一个动作，让槽位有东西可清
    const used = await ackOf<{ ok?: boolean; message?: string }>(ctx.sock, 'combat:action', {
      action: 'attack',
    });
    expect(used.ok).toBe(true);
    await sleep(400);
    const before = await readBoard(ctx.roomId);
    const pcToken = before.stateBoard.map.tokens.find((t) => t.id === `pc:${ctx.memberId}`);
    expect(pcToken?.slots?.actionUsed).toBe(true);

    const res = await boundaryAck(ctx.sock, 'combat:start', { surprise: 'pc' });
    expect(res.ok).toBe(true);
    expect(res.surprise).toBe('pc');

    const after = await readBoard(ctx.roomId);
    const pcAfter = after.stateBoard.map.tokens.find((t) => t.id === `pc:${ctx.memberId}`);
    expect(pcAfter?.slots?.actionUsed).toBe(false);
    expect(pcAfter?.movedFt).toBe(0);
    expect(after.stateBoard.facts.some((f) => f.includes('遭遇开始'))).toBe(true);
    expect(after.stateBoard.facts.some((f) => f.includes('PC 方'))).toBe(true);
    ctx.sock.close();
  });

  it('combat:start 省略 surprise 时按「无突袭」（Zod 默认值生效）', async () => {
    const ctx = await setupCombat('遭遇房2');
    const res = await boundaryAck(ctx.sock, 'combat:start', {});
    expect(res.ok).toBe(true);
    expect(res.surprise).toBe('none');
    const after = await readBoard(ctx.roomId);
    expect(after.stateBoard.facts.some((f) => f.includes('无'))).toBe(true);
    ctx.sock.close();
  });

  it('还有活怪时 combat:end 被拒，message 说明剩余数量', async () => {
    const ctx = await setupCombat('遭遇房3');
    const res = await boundaryAck(ctx.sock, 'combat:end', {});
    expect(res.ok).toBe(false);
    expect(String(res.message)).toContain('1');
    expect(String(res.message)).toContain('不能结束');
    ctx.sock.close();
  });

  it('全灭后 combat:end → totalXp=50（地精 CR 1/4），PC 的 sheet.xp 增加', async () => {
    const ctx = await setupCombat('遭遇房4');
    await killAllMonsters(ctx);
    const before = await readBoard(ctx.roomId);
    expect(before.stateBoard.pcs[ctx.memberId]!.sheet.xp ?? 0).toBe(0);

    const res = await boundaryAck(ctx.sock, 'combat:end', {});
    expect(res.ok).toBe(true);
    expect(res.totalXp).toBe(50);
    expect(res.perPc).toBe(50); // 只有 1 个 PC
    expect(res.awarded).toEqual([ctx.memberId]);
    expect(res.skipped).toEqual([]);

    const after = await readBoard(ctx.roomId);
    expect(after.stateBoard.pcs[ctx.memberId]!.sheet.xp).toBe(50);
    expect(after.stateBoard.facts.some((f) => f.includes('战斗结束'))).toBe(true);
    // 不自动清怪物：尸体留在桌上
    expect(Object.keys(after.stateBoard.monsters ?? {})).toHaveLength(1);
    ctx.sock.close();
  });

  it('回归钉：awardXp=false → perPc 仍有值但 sheet.xp 不变', async () => {
    const ctx = await setupCombat('遭遇房5');
    await killAllMonsters(ctx);
    const before = await readBoard(ctx.roomId);

    const res = await boundaryAck(ctx.sock, 'combat:end', { awardXp: false });
    expect(res.ok).toBe(true);
    expect(res.totalXp).toBe(50);
    expect(res.perPc).toBe(50);
    expect(res.awarded).toEqual([]);

    const after = await readBoard(ctx.roomId);
    expect(after.stateBoard.pcs[ctx.memberId]!.sheet.xp ?? 0).toBe(
      before.stateBoard.pcs[ctx.memberId]!.sheet.xp ?? 0,
    );
    expect(after.stateBoard.facts.some((f) => f.includes('未发放'))).toBe(true);
    ctx.sock.close();
  });

  it('非 Host 调用 combat:start / combat:end 都被拒', async () => {
    const ctx = await setupCombat('遭遇房6');
    const intruder = await connectPlayer(ctx.inviteCode, '路人');
    const start = await boundaryAck(intruder, 'combat:start', { surprise: 'mon' });
    expect(start.ok).toBe(false);
    expect(String(start.message)).toContain('Host');
    const end = await boundaryAck(intruder, 'combat:end', {});
    expect(end.ok).toBe(false);
    expect(String(end.message)).toContain('Host');
    intruder.close();
    ctx.sock.close();
  });
});

/**
 * 服务端掷先攻（M23 / T-M23-01）。
 *
 * 病史：`initiativeModeFor` / `surpriseInitiativeMode` 写好了却零消费方，
 * 服务端没有任何掷先攻的地方——先攻表只能 Host 手录，突袭也就从没影响过掷骰。
 *
 * 红线：本事件**只掷骰并返回降序建议名单**，绝不写 `scene.initiative`——
 * 看板的写入与推进只有 Host 能做（ADR-3-06）。
 */
describe('combat:roll-initiative（服务端掷先攻）', () => {
  interface RollStateShape {
    stateBoard: {
      version: number;
      scene: {
        name: string;
        time: string;
        publicDesc: string;
        initiative?: unknown;
      };
      pcs: Record<string, { sheet: { xp?: number }; conditions: Array<Record<string, unknown>> }>;
      monsters?: Record<string, { id: string; name: string; hp: { max: number; current: number } }>;
    };
  }

  interface RollAck {
    ok?: boolean;
    message?: string;
    surprise?: string;
    entries?: Array<{ ref: string; label: string; roll: number }>;
  }

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  function rollAck(sock: Socket, payload: unknown): Promise<RollAck> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: 'ack 超时' }), 8000);
      (sock as unknown as { emit: (e: string, p: unknown, cb: (r: RollAck) => void) => void }).emit(
        'combat:roll-initiative',
        payload,
        (resp: RollAck) => {
          clearTimeout(timer);
          resolve(resp ?? {});
        },
      );
    });
  }

  async function readBoard(roomId: string): Promise<RollStateShape> {
    return (
      await app.inject({ method: 'GET', url: `/rooms/${roomId}/state` })
    ).json() as RollStateShape;
  }

  async function connectPlayer(inviteCode: string, name: string): Promise<Socket> {
    const sock = await connect();
    const syncP = new Promise((r) => sock.once('room:sync', r as never));
    sock.emit('room:join', { inviteCode, name } as never);
    await syncP;
    return sock;
  }

  /** 收集本次调用掷出的全部骰卡 expr（按掷出顺序） */
  function collectDice(sock: Socket): Array<{ expr: string }> {
    const rolls: Array<{ expr: string }> = [];
    sock.on('msg:broadcast', (p: { msg?: { type?: string; roll?: { expr: string } } }) => {
      if (p.msg?.type === 'dice' && p.msg.roll) rolls.push(p.msg.roll);
    });
    return rolls;
  }

  /** 给某个令牌施加状态（Host 通道，走 combat:condition） */
  async function applyCondition(
    sock: Socket,
    tokenId: string,
    condition: Record<string, unknown>,
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 8000);
      (
        sock as unknown as {
          emit: (e: string, p: unknown, cb: (r: { ok?: boolean }) => void) => void;
        }
      ).emit('combat:condition', { op: 'apply', tokenId, condition }, () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await sleep(400);
  }

  it('无突袭：每条骰都是普通 1d20，entries 按 roll 降序且数量=PC+怪物', async () => {
    const ctx = await setupCombat('先攻房1');
    const dice = collectDice(ctx.sock);

    const res = await rollAck(ctx.sock, {});
    expect(res.ok).toBe(true);
    expect(res.surprise).toBe('none');
    expect(res.entries).toHaveLength(2); // 1 个 PC + 1 只怪

    await sleep(400);
    const initRolls = dice.filter((d) => /^1d20/.test(d.expr));
    expect(initRolls.length).toBeGreaterThanOrEqual(2);
    // 无突袭、无状态 → 不该出现优劣势展开的 2d20
    expect(initRolls.some((d) => d.expr.includes('2d20'))).toBe(false);

    const entries = res.entries!;
    const sorted = [...entries].sort((a, b) => b.roll - a.roll);
    expect(entries.map((e) => e.roll)).toEqual(sorted.map((e) => e.roll));
    expect(entries.some((e) => e.ref.startsWith('pc:'))).toBe(true);
    expect(entries.some((e) => e.ref.startsWith('mon:'))).toBe(true);
    ctx.sock.close();
  });

  it('surprise=pc：PC 掷先攻带劣势（kl1），怪物仍是普通 1d20', async () => {
    const ctx = await setupCombat('先攻房2');
    const dice = collectDice(ctx.sock);

    const res = await rollAck(ctx.sock, { surprise: 'pc' });
    expect(res.ok).toBe(true);
    expect(res.surprise).toBe('pc');
    await sleep(400);

    const all = dice.filter((d) => /^2d20|^1d20/.test(d.expr));
    const disadvantage = all.filter((d) => d.expr.includes('kl1'));
    const plain = all.filter((d) => /^1d20/.test(d.expr));
    expect(disadvantage.length).toBeGreaterThanOrEqual(1); // PC 那条
    expect(plain.length).toBeGreaterThanOrEqual(1); // 怪物那条
    ctx.sock.close();
  });

  it('PC 隐形 → 该 PC 掷先攻带优势（kh1）', async () => {
    const ctx = await setupCombat('先攻房3');
    await applyCondition(ctx.sock, `pc:${ctx.memberId}`, { id: 'invisible', label: '隐形' });
    const dice = collectDice(ctx.sock);

    const res = await rollAck(ctx.sock, {});
    expect(res.ok).toBe(true);
    await sleep(400);

    const advantage = dice.filter((d) => d.expr.includes('kh1'));
    expect(advantage.length).toBeGreaterThanOrEqual(1);
    ctx.sock.close();
  });

  it('突袭 + 隐形同时存在 → 抵消为普通（不出现 2d20）', async () => {
    const ctx = await setupCombat('先攻房4');
    await applyCondition(ctx.sock, `pc:${ctx.memberId}`, { id: 'invisible', label: '隐形' });
    const dice = collectDice(ctx.sock);

    const res = await rollAck(ctx.sock, { surprise: 'pc' });
    expect(res.ok).toBe(true);
    await sleep(400);

    // PC 侧：突袭劣势 + 隐形优势 → 抵消；怪物侧本来就没有优劣势
    const all = dice.filter((d) => /^2d20|^1d20/.test(d.expr));
    expect(all.some((d) => d.expr.includes('2d20'))).toBe(false);
    ctx.sock.close();
  });

  it('红线：掷先攻不写 scene.initiative（读 state 仍是 undefined）', async () => {
    const ctx = await setupCombat('先攻房5');
    const before = await readBoard(ctx.roomId);
    expect(before.stateBoard.scene.initiative).toBeUndefined();

    const res = await rollAck(ctx.sock, { surprise: 'mon' });
    expect(res.ok).toBe(true);
    await sleep(500);

    const after = await readBoard(ctx.roomId);
    expect(after.stateBoard.scene.initiative).toBeUndefined();
    ctx.sock.close();
  });

  it('非 Host 调用被拒', async () => {
    const ctx = await setupCombat('先攻房6');
    const intruder = await connectPlayer(ctx.inviteCode, '路人');
    const res = await rollAck(intruder, { surprise: 'pc' });
    expect(res.ok).toBe(false);
    expect(String(res.message)).toContain('Host');
    intruder.close();
    ctx.sock.close();
  });
});

/**
 * 遭遇工具进游戏内（M23 / T-M23-04）。
 *
 * 边界：本组钉的是「**只加提示**」——难度与怪群建议都进 ack 的 `plan.notes` 给 Host 看，
 * 不额外广播、不改任何掷骰与落血。怪群结算表给的是期望值，拿它当实际伤害落板会绕过
 * 「每次伤害必须有 CSPRNG 骰值与审计流水」的铁律。
 */
describe('combat:kp-turn 的事前建议（难度 + 怪群）', () => {
  interface AdvicePlan {
    actorTokenId: string;
    option: { id: string; kind: string };
    options: unknown[];
    notes?: string[];
  }

  interface AdviceStateShape {
    stateBoard: {
      version: number;
      monsters?: Record<string, Record<string, unknown> & { id: string; name: string }>;
    };
  }

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  async function readState(roomId: string): Promise<AdviceStateShape> {
    return (
      await app.inject({ method: 'GET', url: `/rooms/${roomId}/state` })
    ).json() as AdviceStateShape;
  }

  /** 整体替换怪物集合（Host 通道；本组用例需要精确控制存活数量与 CR 字段） */
  async function setMonsters(
    ctx: Ctx,
    monsters: Record<string, Record<string, unknown>>,
  ): Promise<void> {
    const st = await readState(ctx.roomId);
    ctx.sock.emit('state:update', {
      patch: { monsters },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(450);
  }

  function monsterIdOf(ctx: Ctx): string {
    return ctx.monsterTokenId.slice('mon:'.length);
  }

  it('1 只地精：plan.notes 有一条含「难度」与预算数字，且没有怪群建议（回归钉）', async () => {
    const ctx = await setupCombat('建议房1');
    const res = await ackOf<AdvicePlan>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
    });
    expect(res.ok).toBe(true);
    const notes = res.plan!.notes ?? [];
    const difficulty = notes.find((n) => n.includes('难度'));
    expect(difficulty).toBeDefined();
    expect(difficulty).toContain('预算');
    expect(/预算 \d+ 已用 \d+/.test(difficulty!)).toBe(true);
    // 不足 8 只 → 不该出现怪群/结算建议
    expect(notes.some((n) => n.includes('怪群') || n.includes('结算'))).toBe(false);
    ctx.sock.close();
  });

  it('8 只同卡地精：出现含「怪群」且带命中数 N/8 的提示', async () => {
    const ctx = await setupCombat('建议房2');
    const st = await readState(ctx.roomId);
    const base = st.stateBoard.monsters![monsterIdOf(ctx)]!;
    // 保留原实例（地图上有它的令牌），再补 7 只同卡（同 cardId）
    const monsters: Record<string, Record<string, unknown>> = { [monsterIdOf(ctx)]: base };
    for (let i = 1; i <= 7; i += 1) {
      monsters[`${monsterIdOf(ctx)}-copy-${i}`] = {
        ...base,
        id: `${monsterIdOf(ctx)}-copy-${i}`,
        name: `地精 ${i + 1}`,
      };
    }
    await setMonsters(ctx, monsters);

    const res = await ackOf<AdvicePlan>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
    });
    expect(res.ok).toBe(true);
    const notes = res.plan!.notes ?? [];
    const mob = notes.find((n) => n.includes('怪群') || n.includes('结算'));
    expect(mob).toBeDefined();
    expect(/命中 \d+\/8/.test(mob!)).toBe(true);
    ctx.sock.close();
  });

  it('CR 缺失：不崩，且不加「难度」那条（其它建议可保留）', async () => {
    const ctx = await setupCombat('建议房3');
    const st = await readState(ctx.roomId);
    const base = st.stateBoard.monsters![monsterIdOf(ctx)]!;
    const { cr: _cr, ...withoutCr } = base;
    await setMonsters(ctx, { [monsterIdOf(ctx)]: withoutCr });

    const res = await ackOf<AdvicePlan>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
    });
    expect(res.ok).toBe(true);
    const notes = res.plan!.notes ?? [];
    expect(notes.some((n) => n.includes('难度'))).toBe(false);
    ctx.sock.close();
  });

  it('回归钉：无地图时 combat:kp-turn 仍按既有行为失败', async () => {
    const room = await createRoom(layout, {
      name: '建议房4',
      memberLimit: 4,
      hostName: 'Host',
    } as never);
    const sock = await connect();
    const syncP = new Promise<{ members: Array<{ id: string; name: string }> }>((r) =>
      sock.once('room:sync', r as never),
    );
    sock.emit('room:join', {
      inviteCode: room.inviteCode,
      name: 'Host',
      hostToken: room.hostToken,
    } as never);
    await syncP;
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await sleep(600);

    const res = await ackOf<AdvicePlan>(sock, 'combat:kp-turn', {});
    expect(res.ok).toBe(false);
    expect(String(res.message)).toContain('地图');
    sock.close();
  });
});

/**
 * 专注被打断（M24）。
 *
 * 规则书原文（`术语汇编/其他术语.htm`）：「当你受到伤害时，必须成功通过一次体质豁免检定
 * 才能维持专注。该次体质豁免的DC等于 10，或者等于你所受伤害的一半（向下取整），
 * 两者取高者，DC至高为30。」
 *
 * 这一组测的是**接线**：专注建好之后，真的被「怪物打 PC」这条既有伤害路径打断，
 * 而不是只把判定函数写好了没人调。判定本身的口径在 domain/combat/concentration.test.ts。
 */
describe('专注被打断（M24）', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  interface DiceMsg {
    msg?: { type?: string; roll?: { expr: string; total: number } };
  }

  interface ConcStateShape {
    stateBoard: {
      version: number;
      map: {
        tokens: Array<{
          id: string;
          concentration?: { spellId: string; spellName: string; castLevel: number };
        }>;
      };
    };
  }

  interface AdvicePlan {
    ok?: boolean;
    message?: string;
    plan?: { notes?: string[] };
  }

  async function readState(roomId: string): Promise<ConcStateShape> {
    return (
      await app.inject({ method: 'GET', url: `/rooms/${roomId}/state` })
    ).json() as ConcStateShape;
  }

  function collectDice(sock: Socket): Array<{ expr: string; total: number }> {
    const rolls: Array<{ expr: string; total: number }> = [];
    sock.on('msg:broadcast', (p: DiceMsg) => {
      if (p.msg?.type === 'dice' && p.msg.roll) rolls.push(p.msg.roll);
    });
    return rolls;
  }

  function collectNotices(sock: Socket): string[] {
    const notices: string[] = [];
    sock.on('msg:broadcast', (p: { msg?: { type?: string; content?: string } }) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string')
        notices.push(p.msg.content);
    });
    return notices;
  }

  /** 给 PC 令牌挂一个专注（Host 通道：state:update 整表替换地图） */
  async function setPcConcentration(
    ctx: Ctx,
    concentration: { spellId: string; spellName: string; castLevel: number },
  ): Promise<void> {
    const st = await readState(ctx.roomId);
    const tokens = st.stateBoard.map.tokens.map((t) =>
      t.id === `pc:${ctx.memberId}` ? { ...t, concentration } : t,
    );
    ctx.sock.emit('state:update', {
      patch: { map: { ...st.stateBoard.map, tokens } },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
  }

  async function pcConcentration(
    roomId: string,
    memberId: string,
  ): Promise<{ spellId: string; spellName: string; castLevel: number } | undefined> {
    const st = await readState(roomId);
    return st.stateBoard.map.tokens.find((t) => t.id === `pc:${memberId}`)?.concentration;
  }

  it('专注中的 PC 受伤后：出现专注判定提示（维持或被打断）', async () => {
    const ctx = await setupCombat('专注房1');
    await setPcConcentration(ctx, {
      spellId: 'bless',
      spellName: '祝福术',
      castLevel: 1,
    });
    // 先确认专注真的挂上了，否则后面的断言会变成「本来就没有」的假通过
    expect(await pcConcentration(ctx.roomId, ctx.memberId)).toBeDefined();

    const notices = collectNotices(ctx.sock);
    const dice = collectDice(ctx.sock);

    const res = await ackOf<AdvicePlan>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
    });
    expect(res.ok).toBe(true);
    await sleep(700);

    // 攻击骰一定掷了
    expect(dice.some((d) => /^1d20/.test(d.expr) && d.expr.includes('>='))).toBe(true);

    // 只要这次真的造成了伤害，就必须留下专注判定的痕迹。
    // 「专注字段无声无息地留着」正是这条接线要防的失败形态。
    const dealtDamage = notices.some((n) => n.includes('造成') && n.includes('点伤害'));
    if (dealtDamage) {
      const concNotice = notices.find((n) => n.includes('专注'));
      expect(concNotice, `伤害后应有专注判定提示，实际提示：${notices.join(' / ')}`).toBeDefined();
      expect(concNotice).toMatch(/专注维持|专注被打断|专注终止/);
    }
    ctx.sock.close();
  });

  it('专注判定用体质豁免且 DC 由伤害算出（骰式带 DC）', async () => {
    const ctx = await setupCombat('专注房2');
    await setPcConcentration(ctx, {
      spellId: 'hex',
      spellName: '脆弱诅咒',
      castLevel: 1,
    });

    const dice = collectDice(ctx.sock);
    await ackOf<AdvicePlan>(ctx.sock, 'combat:kp-turn', { tokenId: ctx.monsterTokenId });
    await sleep(700);

    // 受伤时除了攻击骰，还应多出一条「带 DC 的 d20」（专注的体质豁免）
    const saveRolls = dice.filter((d) => /^1d20/.test(d.expr) && d.expr.includes('>='));
    if (saveRolls.length >= 2) {
      // 第二条是专注豁免：DC = max(10, 伤害一半) ≤ 30
      const dc = Number(saveRolls[1]!.expr.split('>=')[1]?.split(' ')[0] ?? '0');
      expect(dc).toBeGreaterThanOrEqual(10);
      expect(dc).toBeLessThanOrEqual(30);
    }
    ctx.sock.close();
  });
});

/**
 * 反应法术走网关（M24）。
 *
 * 规则书里反应法术只在**触发条件满足时**可用。这一组测的是网关侧的两条红线：
 * 1. 玩家不能自己声明触发条件（否则随时白送一次护盾术）
 * 2. 触发条件不匹配时明确拒绝，而不是当普通法术结算
 *
 * 触发条件本身的判定在 domain/combat/reaction.test.ts。
 */
describe('反应法术（M24）', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  interface CastAck {
    ok?: boolean;
    message?: string;
    result?: { spell: string; slotLevelUsed: number; steps: string[] };
  }

  function castAck(sock: Socket, payload: unknown): Promise<CastAck> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: 'ack 超时' }), 8000);
      (sock as unknown as { emit: (e: string, p: unknown, cb: (r: CastAck) => void) => void }).emit(
        'combat:cast',
        payload,
        (resp: CastAck) => {
          clearTimeout(timer);
          resolve(resp ?? {});
        },
      );
    });
  }

  /** 把 PC 改成有法术位的法师（护盾术是一环法术） */
  async function makeWizardWithSlot(ctx: Ctx): Promise<void> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: {
        version: number;
        pcs: Record<string, { sheet: Record<string, unknown>; conditions: unknown[] }>;
      };
    };
    const pc = st.stateBoard.pcs[ctx.memberId]!;
    ctx.sock.emit('state:update', {
      patch: {
        pcs: {
          [ctx.memberId]: {
            sheet: {
              ...pc.sheet,
              classId: 'wizard',
              level: 5,
              abilities: { str: 10, dex: 12, con: 14, int: 16, wis: 10, cha: 8 },
            },
            conditions: pc.conditions,
            resources: [{ name: '一环法术位', current: 2, max: 2, resetOn: 'long_rest' }],
          },
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
  }

  it('玩家不能自己声明触发条件：没给事件时拒绝（否则等于白送护盾术）', async () => {
    const ctx = await setupCombat('反应房1');
    await makeWizardWithSlot(ctx);

    const res = await castAck(ctx.sock, { spell: 'shield', slotLevel: 1 });
    // Host 在场不传 reactionEvent → 也拒绝：触发条件是事实，不是声明
    expect(res.ok).toBe(false);
    expect(String(res.message)).toContain('反应');
    expect(String(res.message)).toContain('触发条件');
    ctx.sock.close();
  });

  it('Host 给出匹配的触发事件时，护盾术可以施放', async () => {
    const ctx = await setupCombat('反应房2');
    await makeWizardWithSlot(ctx);

    const res = await castAck(ctx.sock, {
      spell: 'shield',
      slotLevel: 1,
      reactionEvent: { event: 'hit-by-attack' },
    });
    expect(res.ok, `msg=${String(res.message ?? '')}`).toBe(true);
    expect(res.result?.spell).toBe('护盾术');
    // 反应法术扣反应槽，不扣动作槽
    expect(res.result?.steps.join()).toContain('反应触发');
    ctx.sock.close();
  });

  it('触发事件不匹配时拒绝（不能用护盾术应付坠落）', async () => {
    const ctx = await setupCombat('反应房3');
    await makeWizardWithSlot(ctx);

    const res = await castAck(ctx.sock, {
      spell: 'shield',
      slotLevel: 1,
      reactionEvent: { event: 'falling' },
    });
    expect(res.ok).toBe(false);
    expect(String(res.message)).toContain('只能在');
    ctx.sock.close();
  });

  it('反应法术消耗反应槽：施放后反应槽被置为已用', async () => {
    const ctx = await setupCombat('反应房4');
    await makeWizardWithSlot(ctx);

    const first = await castAck(ctx.sock, {
      spell: 'shield',
      slotLevel: 1,
      reactionEvent: { event: 'hit-by-attack' },
    });
    expect(first.ok, `msg=${String(first.message ?? '')}`).toBe(true);
    await sleep(400);

    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: {
        map: {
          tokens: Array<{ id: string; slots?: { reactionUsed?: boolean; actionUsed?: boolean } }>;
        };
      };
    };
    const token = st.stateBoard.map.tokens.find((t) => t.id === `pc:${ctx.memberId}`);
    // 关键：反应被消耗，而**动作槽没被动过**——反应法术扣错槽正是这条要防的
    expect(token?.slots?.reactionUsed).toBe(true);
    expect(token?.slots?.actionUsed).toBe(false);
    ctx.sock.close();
  });

  it('反应法术仍受「每回合至多一个法术位」限制（它也消耗法术位）', async () => {
    const ctx = await setupCombat('反应房5');
    await makeWizardWithSlot(ctx);

    const first = await castAck(ctx.sock, {
      spell: 'shield',
      slotLevel: 1,
      reactionEvent: { event: 'hit-by-attack' },
    });
    expect(first.ok).toBe(true);
    await sleep(400);

    // 第二次：先撞上「每回合一个法术位」那条（它比反应槽更前置），这也是对的——
    // 规则书那条限速针对的是「通过施法消耗法术位」，反应施法同样消耗法术位。
    const second = await castAck(ctx.sock, {
      spell: 'shield',
      slotLevel: 1,
      reactionEvent: { event: 'hit-by-attack' },
    });
    expect(second.ok).toBe(false);
    expect(String(second.message)).toMatch(/每回合/);
    ctx.sock.close();
  });
});

/**
 * 怪物施法（M24）。
 *
 * 规则书里怪物施法写的是「每日 X 次 / 随意施展」，**没有法术位体系**。
 * 所以怪物施法的成本由**动作槽**表达（一回合一个动作），与多重攻击同一口径；
 * 法术必须在该怪物卡的 `spells` 列表里（不能凭空放）。
 */
describe('怪物施法（M24）', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  interface CastAck {
    ok?: boolean;
    message?: string;
    result?: { spell: string; slotLevelUsed: number; targets: string[] };
  }

  function castAck(sock: Socket, payload: unknown): Promise<CastAck> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: 'ack 超时' }), 8000);
      (sock as unknown as { emit: (e: string, p: unknown, cb: (r: CastAck) => void) => void }).emit(
        'combat:cast',
        payload,
        (resp: CastAck) => {
          clearTimeout(timer);
          resolve(resp ?? {});
        },
      );
    });
  }

  /** 给桌上一只怪物挂上法术列表（Host 通道） */
  async function giveMonsterSpells(ctx: Ctx, spells: string[]): Promise<void> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: { version: number; monsters: Record<string, Record<string, unknown>> };
    };
    const id = ctx.monsterTokenId.slice('mon:'.length);
    const monsters = { ...st.stateBoard.monsters };
    monsters[id] = { ...monsters[id], spells };
    ctx.sock.emit('state:update', {
      patch: { monsters },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
  }

  it('怪物卡上没有这道法术 → 拒绝（不能凭空放）', async () => {
    const ctx = await setupCombat('怪物施法1');
    const res = await castAck(ctx.sock, {
      spell: 'fireball',
      casterTokenId: ctx.monsterTokenId,
      slotLevel: 3,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    expect(res.ok).toBe(false);
    expect(String(res.message)).toContain('卡上没有');
    ctx.sock.close();
  });

  it('卡上列了这道法术 → 可以施放，且不消耗法术位', async () => {
    const ctx = await setupCombat('怪物施法2');
    await giveMonsterSpells(ctx, ['fireball']);

    const res = await castAck(ctx.sock, {
      spell: 'fireball',
      casterTokenId: ctx.monsterTokenId,
      slotLevel: 3,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    expect(res.ok, `msg=${String(res.message ?? '')}`).toBe(true);
    expect(res.result?.spell).toBe('火球术');
    // 怪物没有法术位体系：slotLevelUsed 必须是 0
    expect(res.result?.slotLevelUsed).toBe(0);
    ctx.sock.close();
  });

  it('怪物施法消耗动作槽（一回合一个动作）', async () => {
    const ctx = await setupCombat('怪物施法3');
    await giveMonsterSpells(ctx, ['fireball']);

    await castAck(ctx.sock, {
      spell: 'fireball',
      casterTokenId: ctx.monsterTokenId,
      slotLevel: 3,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    await sleep(400);

    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: { map: { tokens: Array<{ id: string; slots?: { actionUsed?: boolean } }> } };
    };
    const token = st.stateBoard.map.tokens.find((t) => t.id === ctx.monsterTokenId);
    expect(token?.slots?.actionUsed).toBe(true);
    ctx.sock.close();
  });
});
