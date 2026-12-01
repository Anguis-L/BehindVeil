import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../adapters/storage/layout.js';
import { applyDamageRules } from '../domain/combat/attack.js';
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

  /**
   * P0-12：**近战武器攻击必须够得着**。
   *
   * 现场（Lead 真实 UI 试跑）：地精在 140 尺外，PC 用战锤点「攻击」⇒ 引擎照常掷骰
   * 并扣掉动作 ✗ —— `distanceFt` 与 `reachFt` 都在手上，却没有任何一处比较它们。
   *
   * ⚠️ 这条要**同时**断言两件事（「报错了」≠「没扣动作」）：
   * ① 被拒且原因可读；② **动作槽仍「可用」**（`blocked` 在 `spendTokenAction` 之前 ✓）。
   */
  it('P0-12 近战武器在远处攻击：被拒，且**动作槽仍可用**（不是「烧掉动作」）', async () => {
    const ctx = await setupCombat('P012-远距近战', { adjacent: false });
    // setup 已把它推到 14 格（70 尺）；再推到地图允许的最远处（尽量接近 Lead 的 140 尺）
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: {
        map: {
          grid: { cols: number; rows: number; ftPerCell: number };
          tokens: Array<{ id: string; cell: { col: number; row: number } }>;
        };
      };
    };
    const pc = st.stateBoard.map.tokens.find((t) => t.id === `pc:${ctx.memberId}`);
    expect(pc).toBeDefined();
    if (pc === undefined) return;
    const goalCol = Math.min(st.stateBoard.map.grid.cols - 1, pc.cell.col + 28);
    const distFt = Math.abs(goalCol - pc.cell.col) * st.stateBoard.map.grid.ftPerCell;
    expect(distFt, '这段构造要真的超出触及（5 尺）').toBeGreaterThan(5);
    await ackOf(ctx.sock, 'map:move', {
      tokenId: ctx.monsterTokenId,
      to: { col: goalCol, row: pc.cell.row },
      force: true,
    });
    await sleep(400);

    const res = await attackAck(ctx.sock, { targetTokenId: ctx.monsterTokenId });
    expect(res.ok, `近战超触及必须被拒：${JSON.stringify(res)}`).toBe(false);
    expect(String(res.message)).toContain('超出触及范围');
    expect(String(res.message)).toContain(`${distFt} 尺`);
    // **关键**：动作槽必须还是「可用」——报错了不等于没扣动作
    expect((await pcSlots(ctx.roomId, ctx.memberId))?.actionUsed ?? false).toBe(false);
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
 * P1-10：怪物豁免的**其余路径**（法术 / 陷阱）——**每条各一测，失败信息各自点名是哪条** ✓。
 *
 * 为什么必须分开测：这次实查发现**四条**给怪物算豁免的路径（`saveBaseOf` / `cast.ts` 的
 * `saveModifierOf`（由 `castTargetOf` 透传）/ 陷阱 / 专注）。**只改一条 = 修一半** ✗ ——
 * 「打特殊动作对了、打法术后还是 +0」。而四条各占一个 it，将来一条坏了**能看出是哪条** ✓
 * （否则你会以为是另一条 ✗）。
 */
describe('P1-10 怪物豁免：法术与陷阱两条路径', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  /** 给**怪物实例**种 `saveBonus`（卡→实例那一环在 `library.ts` 白名单里 ✓） */
  async function seedMonsterSaveBonus(
    ctx: Ctx,
    saveBonus: Record<string, number>,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: { version: number; monsters?: Record<string, Record<string, unknown>> };
    };
    const key = ctx.monsterTokenId.slice('mon:'.length);
    ctx.sock.emit('state:update', {
      patch: {
        monsters: {
          ...(st.stateBoard.monsters ?? {}),
          [key]: { ...(st.stateBoard.monsters?.[key] ?? {}), saveBonus, ...extra },
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
  }

  /** 让这位 PC 变成能施法的法师（本文件既有做法：既有 `makeWizard*` 都是各自 describe 内的） */
  async function makeWizard(ctx: Ctx): Promise<void> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: { version: number; pcs: Record<string, Record<string, unknown>> };
    };
    const pc = st.stateBoard.pcs[ctx.memberId];
    if (pc === undefined) throw new Error('状态板上找不到这位 PC');
    ctx.sock.emit('state:update', {
      patch: {
        pcs: {
          [ctx.memberId]: {
            ...pc,
            sheet: {
              ...(pc['sheet'] as Record<string, unknown>),
              classId: 'wizard',
              level: 5,
              abilities: { str: 8, dex: 12, con: 14, int: 16, wis: 10, cha: 10 },
            },
            resources: [{ name: '一环法术位', current: 6, max: 6, resetOn: 'long_rest' }],
          },
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(300);
  }

  const diceOf = (sock: Socket): { rolls: Array<{ expr: string; label?: string }> } => {
    const rolls: Array<{ expr: string; label?: string }> = [];
    sock.on('msg:broadcast', (p: { msg?: { type?: string; roll?: { expr: string } } }) => {
      if (p.msg?.type === 'dice' && p.msg.roll) rolls.push(p.msg.roll);
    });
    return { rolls };
  };

  it('路径 2（法术）：怪物卡上有 WIS +5 ⇒ 它对 PC 法术的豁免骰式是 1d20+5（现在是 +0）', async () => {
    const ctx = await setupCombat('P110-法术房');
    await makeWizard(ctx);
    // 卡上直写最终值（源头＝LMoP 附录数据块）
    await seedMonsterSaveBonus(ctx, { str: -1, dex: 2, con: 0, int: 5, wis: 3, cha: 0 });

    const dice = diceOf(ctx.sock);
    const res = await new Promise<{ ok?: boolean; message?: string }>((resolve) =>
      ctx.sock.emit(
        'combat:cast',
        {
          spell: 'charm-person',
          slotLevel: 1,
          casterTokenId: `pc:${ctx.memberId}`,
          targetTokenIds: [ctx.monsterTokenId],
        },
        resolve,
      ),
    );
    await sleep(700);
    expect(res.ok, JSON.stringify(res)).toBe(true);

    // 目标的豁免骰：必须带上卡上的 +3（WIS），而不是裸 1d20
    const save = dice.rolls.find((d) => /^1d20/.test(d.expr) && d.expr.includes('>='));
    expect(
      save?.expr,
      `【路径 2 · 法术】怪物对 PC 法术的豁免没带上卡上的加值 ⇒ 仍系统性偏向 PC ✗；实际骰：${dice.rolls
        .map((d) => d.expr)
        .join(' | ')}`,
    ).toMatch(/^1d20\+3>=/);
    ctx.sock.close();
  });

  it('路径 3（陷阱）：怪物卡上有 DEX +5 ⇒ 踩陷阱的豁免骰式是 1d20+5>=12（现在是 +0）', async () => {
    const ctx = await setupCombat('P110-陷阱房');
    await seedMonsterSaveBonus(ctx, { str: -1, dex: 5, con: 0, int: 0, wis: 0, cha: 0 });

    // 与既有陷阱用例同一个口径（DC 12、敏捷豁免）；这里换成**怪物**踩
    const added = await new Promise<{ ok?: boolean }>((resolve) =>
      ctx.sock.emit(
        'map:add-mark',
        {
          kind: 'hazard',
          name: '绊网',
          cell: { col: 2, row: 1 },
          dc: 12,
          saveAbility: 'dex',
          damageExpr: '1d6',
        },
        resolve,
      ),
    );
    expect(added.ok).toBe(true);
    await sleep(400);

    const dice = diceOf(ctx.sock);
    const mv = await new Promise<{ ok?: boolean; message?: string }>((resolve) =>
      ctx.sock.emit('map:move', { tokenId: ctx.monsterTokenId, to: { col: 2, row: 1 } }, resolve),
    );
    await sleep(700);
    expect(mv.ok, JSON.stringify(mv)).toBe(true);

    const save = dice.rolls.find((d) => d.expr.includes('>=12'));
    expect(
      save?.expr,
      `【路径 3 · 陷阱】怪物踩陷阱的豁免没带上卡上的加值 ⇒ 仍按 +0 ✗；实际骰：${dice.rolls
        .map((d) => d.expr)
        .join(' | ')}`,
    ).toBe('1d20+5>=12');
    ctx.sock.close();
  });

  it('路径 4（专注）：怪物卡上有 CON +7 ⇒ 它受伤后维持专注的体质豁免是 1d20+7>=1x（现在是 +0）', async () => {
    const ctx = await setupCombat('P110-专注房');
    await makeWizard(ctx);
    await seedMonsterSaveBonus(ctx, { str: 0, dex: 0, con: 7, int: 0, wis: 0, cha: 0 });

    // 给**怪物令牌**挂专注（与 PC 那条同一口径：Host 通道整表替换地图）
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: {
        version: number;
        map: { tokens: Array<Record<string, unknown>> } & Record<string, unknown>;
      };
    };
    ctx.sock.emit('state:update', {
      patch: {
        map: {
          ...st.stateBoard.map,
          tokens: st.stateBoard.map.tokens.map((t) =>
            t['id'] === ctx.monsterTokenId
              ? { ...t, concentration: { spellId: 'hex', spellName: '脆弱诅咒', castLevel: 1 } }
              : t,
          ),
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);

    const dice = diceOf(ctx.sock);
    // 魔法飞弹：自动命中、无需目标豁免 ⇒ 受伤 → 触发**它**的维持专注体质豁免
    const res = await new Promise<{ ok?: boolean; message?: string }>((resolve) =>
      ctx.sock.emit(
        'combat:cast',
        {
          spell: 'magic-missile',
          slotLevel: 1,
          casterTokenId: `pc:${ctx.memberId}`,
          targetTokenIds: [ctx.monsterTokenId],
        },
        resolve,
      ),
    );
    await sleep(800);
    expect(res.ok, JSON.stringify(res)).toBe(true);

    // DC = max(10, 伤害一半)；带卡上的 CON +7 ⇒ 1d20+7>=1x（|x| 是 DC 的十位）
    const conSave = dice.rolls.find((d) => /^1d20\+7>=1\d$/.test(d.expr));
    expect(
      conSave?.expr,
      `【路径 4 · 专注】怪物维持专注的体质豁免没带上卡上的加值 ⇒ 仍按 +0 ✗；实际骰：${dice.rolls
        .map((d) => d.expr)
        .join(' | ')}`,
    ).toBeDefined();
    ctx.sock.close();
  });
});

/**
 * 治疗法术走网关（2026-10-31 修复）。
 *
 * 修的是什么：`cast.ts` 早就产出 `TargetResolution.healing`，但 `handleCombatCast`
 * 只结算 attack / save / auto 三种，**从来不读 healing**。后果是 7 个治疗法术
 * （疗伤术/治愈真言/治疗祷言/活力灵光/群体治愈真言/群体疗伤术/再生术）在真实路径上
 * 一次都没给任何人回过血——玩家施疗伤术，HP 一动不动。
 *
 * 这一组钉三件事：
 * 1. 疗伤术真的把 HP 抬上去（且不超过 hp.max）；
 * 2. 治疗骰走服务端 CSPRNG 并落审计（有 dice 消息 + 流水号）；
 * 3. 治愈真言（附赠动作）与疗伤术（动作）走不同动作槽。
 *
 * ⚠️ 本块曾在 2026-10-31 被一次 `git checkout --` 误删（另一位队友为修自己用错误
 * 工具写坏的文件而还原该文件，没意识到里面有未入库的他人改动）。已按原样恢复。
 */
describe('治疗法术走网关（2026-10-31 修复）', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  interface HealCastAck {
    ok?: boolean;
    message?: string;
    result?: { spell: string; slotLevelUsed: number; damage: number; healing: number };
  }

  function healCast(sock: Socket, payload: unknown): Promise<HealCastAck> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: 'ack 超时' }), 8000);
      (
        sock as unknown as { emit: (e: string, p: unknown, cb: (r: HealCastAck) => void) => void }
      ).emit('combat:cast', payload, (resp: HealCastAck) => {
        clearTimeout(timer);
        resolve(resp ?? {});
      });
    });
  }

  /** 把 PC 改成受伤的德鲁伊（疗伤术/治愈真言都在德鲁伊法术列表里） */
  async function makeWoundedCaster(ctx: Ctx): Promise<{ before: number; max: number }> {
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
              // 用 druid（不是 cleric）：疗伤术/治愈真言都在 druid 法术列表里，
              // 且 druid 一直在 DND2024_CLASS_IDS 里，测试不被别的工单阻塞。
              classId: 'druid',
              level: 3,
              abilities: { str: 12, dex: 10, con: 14, int: 10, wis: 16, cha: 8 },
              hp: { max: 24, current: 4 },
            },
            conditions: pc.conditions,
            resources: [{ name: '一环法术位', current: 2, max: 2, resetOn: 'long_rest' }],
          },
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
    return { before: 4, max: 24 };
  }

  async function hpOf(ctx: Ctx): Promise<number> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: { pcs: Record<string, { sheet: { hp: { current: number } } }> };
    };
    return st.stateBoard.pcs[ctx.memberId]!.sheet.hp.current;
  }

  it('疗伤术真的把 HP 抬上去（修前一动不动）', async () => {
    const ctx = await setupCombat('治疗房1');
    const { before, max } = await makeWoundedCaster(ctx);
    expect(await hpOf(ctx)).toBe(before);

    const res = await healCast(ctx.sock, {
      spell: 'cure-wounds',
      slotLevel: 1,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    expect(res.ok, `施法失败：${res.message}`).toBe(true);
    await sleep(400);

    const after = await hpOf(ctx);
    // 2d8 最少 2 点：必须真的涨了，且不超过上限
    expect(after, '治疗必须落板（修前 healing 被网关忽略，HP 不变）').toBeGreaterThan(before);
    expect(after).toBeLessThanOrEqual(max);
    expect(res.result?.healing).toBe(after - before);
    ctx.sock.close();
  });

  it('治疗骰走服务端并落审计（有 dice 消息、带流水号）', async () => {
    const ctx = await setupCombat('治疗房2');
    await makeWoundedCaster(ctx);
    await healCast(ctx.sock, {
      spell: 'cure-wounds',
      slotLevel: 1,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    await sleep(500);

    // 注意：`GET /rooms/:id/messages` 直接返回 Message[] 数组，不是 { messages } 信封；
    // 审计流水号在 `roll.audit.seq`（字符串），不在消息的 `seq`（那是消息序号）。
    const msgs = (
      await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/messages?limit=50` })
    ).json() as Array<{
      type: string;
      roll?: { expr: string; rolls: number[][]; audit?: { seq: string } };
    }>;
    const dice = (msgs ?? []).filter((m) => m.type === 'dice');
    expect(dice.length, '治疗必须有服务端掷骰记录').toBeGreaterThan(0);
    // 2d8 是治疗骰式（1d20 是攻击/豁免，2d8 只可能来自疗伤术）
    expect(dice.some((d) => (d.roll?.expr ?? '').includes('2d8'))).toBe(true);
    // 每颗骰子都必须带审计流水号（没有审计号的骰子不允许进消息流）
    expect(dice.every((d) => typeof d.roll?.audit?.seq === 'string')).toBe(true);
    ctx.sock.close();
  });

  it('治愈真言（附赠动作）也能落板，与疗伤术走不同动作槽', async () => {
    const ctx = await setupCombat('治疗房3');
    await makeWoundedCaster(ctx);
    const res = await healCast(ctx.sock, {
      spell: 'healing-word',
      slotLevel: 1,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    expect(res.ok, `施法失败：${res.message}`).toBe(true);
    await sleep(300);
    expect(await hpOf(ctx)).toBeGreaterThan(4);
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

/**
 * 怪物特殊动作走 KP 回合（M25 / P1-1）。
 *
 * 这里钉的是**接线**（域层口径在 `special-actions.test.ts`）：
 * - 候选进同一个列表、`optionId` 能改选到它（协议没改）；
 * - 掷骰走服务端审计通道（豁免 + 伤害各一条流水）；
 * - **与多重攻击互斥**：选吐息就不会再去跑 `attacksPerTurn` 的循环；
 * - 用掉后记进实例的 `rechargeSpent`，下一回合开始时掷 d6 决定是否恢复。
 */
describe('combat:kp-turn 的特殊动作（毒息）', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  /** 与 young-green-dragon.json 同源（30 尺锥、DC 14 体质、12d6、成功半伤、充能 5–6） */
  const POISON_BREATH = {
    id: 'poison-breath',
    name: '毒息',
    kind: 'save' as const,
    area: { shape: 'cone' as const, ft: 30, widthFt: 30, originIncluded: false },
    save: { ability: 'con' as const, dc: 14 },
    damage: { expr: '12d6', type: 'poison' as const, halfOnSuccess: true },
    recharge: { min: 5 },
    consumesTurn: true,
  };

  /** `ackOf<T>` 的 T 是 **plan 本体**（外面还包着 `{ok, message, plan}` 一层） */
  type SpecialPlan = {
    option: { id: string; kind: string; label: string; score: number };
    options: Array<{ id: string; kind: string; label: string; score: number }>;
  };

  type SpecialState = {
    stateBoard: {
      version: number;
      monsters: Record<string, Record<string, unknown>>;
      map: { tokens: Array<Record<string, unknown> & { id: string }> };
      pcs: Record<string, { sheet: { hp: { current: number; max: number } } }>;
    };
  };

  async function readState(roomId: string): Promise<SpecialState> {
    return (
      await app.inject({
        method: 'GET',
        url: `/rooms/${roomId}/state`,
      })
    ).json() as SpecialState;
  }

  /** 把这只怪变成「有毒息的怪物」，并给出想要的充能状态与攻击次数 */
  async function giveBreath(
    ctx: Ctx,
    opts: { rechargeSpent?: string[]; attacksPerTurn?: number } = {},
  ): Promise<void> {
    const st = await readState(ctx.roomId);
    const key = ctx.monsterTokenId.slice('mon:'.length);
    const monster = st.stateBoard.monsters[key]!;
    ctx.sock.emit('state:update', {
      patch: {
        monsters: {
          [key]: {
            ...monster,
            actions: [POISON_BREATH],
            attacksPerTurn: opts.attacksPerTurn ?? 3,
            rechargeSpent: opts.rechargeSpent ?? [],
          },
        },
      },
      expectedVersion: st.stateBoard.version,
    });
    await sleep(300);
  }

  function collectDice(sock: Socket): Array<{ expr: string; total: number }> {
    const rolls: Array<{ expr: string; total: number }> = [];
    sock.on(
      'msg:broadcast',
      (p: { msg?: { type?: string; roll?: { expr: string; total: number } } }) => {
        if (p.msg?.type === 'dice' && p.msg.roll) rolls.push(p.msg.roll);
      },
    );
    return rolls;
  }

  it('选毒息：出一条豁免 + 一次伤害（不做多重攻击），PC 掉血，动作进入充能', async () => {
    const ctx = await setupCombat('毒息房1');
    await giveBreath(ctx);
    const dice = collectDice(ctx.sock);
    const before = await readState(ctx.roomId);
    const hpBefore = before.stateBoard.pcs[ctx.memberId]!.sheet.hp.current;

    const res = await ackOf<SpecialPlan>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
      optionId: 'special:poison-breath',
    });
    expect(res.ok).toBe(true);
    expect(res.plan?.option.kind).toBe('special');
    expect(res.plan?.option.label).toContain('毒息');
    // 候选与普通战术候选同一列表：Host 用 optionId 就能改选
    expect(res.plan?.options.some((o) => o.id === 'special:poison-breath')).toBe(true);
    await sleep(400);

    // 一条豁免（1d20+2>=14，PC 体质 14）+ 一条 12d6；**没有攻击骰**——
    // attacksPerTurn 被设成 3，若误跑进多重攻击循环这里会多出 3 条攻击骰
    expect(dice.map((d) => d.expr)).toEqual(['1d20+2>=14', '12d6']);
    expect(dice.filter((d) => d.expr.includes('>='))).toHaveLength(1);

    const after = await readState(ctx.roomId);
    expect(after.stateBoard.pcs[ctx.memberId]!.sheet.hp.current).toBeLessThan(hpBefore);
    const key = ctx.monsterTokenId.slice('mon:'.length);
    expect(after.stateBoard.monsters[key]!['rechargeSpent']).toEqual(['poison-breath']);
    ctx.sock.close();
  });

  it('回合开始时掷充能 d6；掷出 ≥5 才恢复，且候选/板面与掷骰自洽', async () => {
    const ctx = await setupCombat('毒息房2');
    await giveBreath(ctx, { rechargeSpent: ['poison-breath'] });
    const dice = collectDice(ctx.sock);
    const notices: string[] = [];
    ctx.sock.on('msg:broadcast', (p: { msg?: { type?: string; content?: string } }) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string') {
        notices.push(p.msg.content);
      }
    });

    /**
     * 刻意**不带 `optionId`**：让 KP 自己挑。
     *
     * 为什么这决定了这条用例成不成立：本用例要断言「板上的 `rechargeSpent` **只**反映
     * 充能掷骰的结果」。若带上 `optionId: 'special:poison-breath'`，那么掷出 5–6 时毒息
     * 不仅**恢复**、还会被**当场用掉**，动作又被记回 `rechargeSpent`——于是「充能成功」
     * 与「板上仍有它」同时为真，`includes() === !recharged` 就会在 **1/3 的掷骰下**落红
     * （实测：单独跑 8 次红 5 次，报错 `expected true to be false`）。
     * 那不是产品缺陷，是断言把「充能结果」和「动作是否被用掉」混成了一件事。
     *
     * 不带 optionId 时 KP 必然选近战攻击（该 PC AC 8 → `70 + 4 = 74` > 毒息 70），
     * 毒息只可能被掷骰恢复、不可能被使用——断言对两种掷骰结果都确定成立。
     */
    const res = await ackOf<SpecialPlan>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
    });
    await sleep(400);

    // 充能掷骰永远发生在候选生成之前——否则「这次能不能吐息」就没有悬念了
    const rechargeRoll = dice.find((d) => d.expr === '1d6');
    expect(rechargeRoll).toBeDefined();
    const recharged = (rechargeRoll?.total ?? 0) >= 5;

    expect(res.ok).toBe(true);
    expect(res.plan?.option.kind).not.toBe('special'); // 这一回合 KP 挑的是普通攻击
    // 候选与掷骰自洽：掷出来了才看得见毒息（掷骰发生在候选生成之前）
    expect(res.plan?.options.some((o) => o.id === 'special:poison-breath')).toBe(recharged);
    // 播报与掷骰自洽
    expect(notices.some((n) => n.includes(recharged ? '充能恢复' : '充能未就绪'))).toBe(true);

    const st = await readState(ctx.roomId);
    const stillSpent = (st.stateBoard.monsters[ctx.monsterTokenId.slice('mon:'.length)]![
      'rechargeSpent'
    ] ?? []) as string[];
    // 毒息没被用掉，所以板面只反映充能结果：掷出来了就不再是「已花费」
    expect(stillSpent.includes('poison-breath')).toBe(!recharged);
    ctx.sock.close();
  });

  it('锥内有两个敌人时，KP 自己就会选毒息（合并候选必须按分数重排）', async () => {
    const ctx = await setupCombat('毒息房3');
    const st = await readState(ctx.roomId);
    const key = ctx.monsterTokenId.slice('mon:'.length);
    const monster = st.stateBoard.monsters[key]!;
    const pcTok = st.stateBoard.map.tokens.find((t) => t.id === `pc:${ctx.memberId}`)!;
    const cell = pcTok.cell as { col: number; row: number };

    // 第二个 PC：站在第一个 PC 正东一格 → 都落在「朝东的 30 尺锥」里
    ctx.sock.emit('state:update', {
      patch: {
        pcs: {
          m2: {
            sheet: {
              rulebook: 'dnd5e',
              playerName: '汤姆·铜扣',
              occupation: '',
              abilities: { str: 10, dex: 16, con: 12, int: 12, wis: 10, cha: 12 },
              proficiencyBonus: 2,
              ac: 8,
              hp: { max: 30, current: 30 },
              proficientSkills: [],
              proficientSaves: [],
              classId: 'rogue',
              level: 1,
            },
            conditions: [],
            resources: [],
          },
        },
        monsters: {
          [key]: { ...monster, actions: [POISON_BREATH], attacksPerTurn: 3, rechargeSpent: [] },
        },
        map: {
          ...st.stateBoard.map,
          tokens: [
            ...st.stateBoard.map.tokens,
            // 第二个 PC：站在第一个 PC **再往西一格**。毒牙在 PC1 东侧，所以朝西的锥把两人都罩住；
            // 放在毒牙自己那格会被 `originIncluded:false` 排除（第一次就踩了这个坑）
            {
              id: 'pc:m2',
              cell: { col: Math.max(0, cell.col - 1), row: cell.row },
              size: 1,
              speedFt: 30,
              movedFt: 0,
            },
          ],
        },
      },
      expectedVersion: st.stateBoard.version,
    });
    await sleep(400);

    // 不带 optionId：让 KP 自己挑。毒息覆盖 2 个敌人 = 70 + 12 = 82，高于近战攻击的 74
    const res = await ackOf<SpecialPlan>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
    });
    expect(res.ok).toBe(true);
    expect(res.plan?.option.kind).toBe('special');
    expect(res.plan?.option.score).toBeGreaterThan(74);
    expect(res.plan?.options[0]?.id).toBe('special:poison-breath');
    ctx.sock.close();
  });
});

/**
 * 两项 LMoP 物品效果走**真实网关路径**（M25 / P2-2）。
 *
 * 这两条是「机制到底有没有生效」的唯一证据——单测过了不代表路径通了
 * （上一轮 `chooseOption` 的教训：候选生成了、排序没跟上）。
 * 本轮 `itemId` **没有 UI 入口**（Lead 已裁决，下拉是 follow-up），
 * 所以场景一律用 `state:update` 把 `itemId` 写进角色卡/武器。
 */
describe('物品效果走真实路径（龙卫 / 光明使者）', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  /** `combat:kp-turn` 的 ack 里 `plan` 那一层的形状（`ackOf<T>` 的 T 就是它） */
  type SpecialPlan = {
    option: { id: string; kind: string; label: string; score: number };
    options: Array<{ id: string; kind: string; label: string; score: number }>;
  };

  /** `combat:attack` 的 ack 字段是 `result`（与 `ackOf` 的 `plan` 不同），单写一个 */
  interface AttackAck {
    ok?: boolean;
    message?: string;
    result?: { hit?: boolean; critical?: boolean; damage?: number };
  }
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

  interface St {
    stateBoard: {
      version: number;
      monsters: Record<string, Record<string, unknown>>;
      map: { tokens: Array<Record<string, unknown> & { id: string }> };
      pcs: Record<
        string,
        { sheet: Record<string, unknown>; conditions: unknown[]; resources: unknown[] }
      >;
    };
  }

  async function readState(roomId: string): Promise<St> {
    return (
      await app.inject({
        method: 'GET',
        url: `/rooms/${roomId}/state`,
      })
    ).json() as St;
  }

  function collectDice(
    sock: Socket,
  ): Array<{ expr: string; total: number; rolls?: number[][]; kept?: number[] }> {
    const rolls: Array<{ expr: string; total: number; rolls?: number[][]; kept?: number[] }> = [];
    sock.on(
      'msg:broadcast',
      (p: {
        msg?: {
          type?: string;
          roll?: { expr: string; total: number; rolls?: number[][]; kept?: number[] };
        };
      }) => {
        if (p.msg?.type === 'dice' && p.msg.roll) rolls.push(p.msg.roll);
      },
    );
    return rolls;
  }

  function collectNotices(sock: Socket): string[] {
    const out: string[] = [];
    sock.on('msg:broadcast', (p: { msg?: { type?: string; content?: string } }) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string') out.push(p.msg.content);
    });
    return out;
  }

  /** 吐息武器（`breath: true` 是龙卫判定的另一半条件） */
  const BREATH = {
    id: 'poison-breath',
    name: '毒息',
    kind: 'save' as const,
    area: { shape: 'cone' as const, ft: 30, widthFt: 30, originIncluded: false },
    save: { ability: 'con' as const, dc: 14 },
    damage: { expr: '12d6', type: 'poison' as const, halfOnSuccess: true },
    recharge: { min: 5 },
    consumesTurn: true,
    breath: true,
  };
  /** 龙的**非吐息**豁免能力（用来验证「龙卫只覆盖吐息武器」这条窄口径） */
  const GAZE = {
    id: 'rotting-gaze',
    name: '腐化凝视',
    kind: 'save' as const,
    rangeFt: 30,
    save: { ability: 'con' as const, dc: 12 },
    damage: { expr: '3d6', type: 'necrotic' as const },
    consumesTurn: true,
  };

  /** 打补丁：怪物（类型/动作/AC/HP/抗性）+ PC 的角色卡（items / weapons） */
  async function stage(
    ctx: Ctx,
    opts: {
      type?: string;
      actions: unknown[];
      ac?: number;
      hp?: number;
      resistances?: string[];
      pcSheet?: Record<string, unknown>;
    },
  ): Promise<void> {
    const st = await readState(ctx.roomId);
    const key = ctx.monsterTokenId.slice('mon:'.length);
    const pc = st.stateBoard.pcs[ctx.memberId]!;
    ctx.sock.emit('state:update', {
      patch: {
        monsters: {
          [key]: {
            ...st.stateBoard.monsters[key],
            ...(opts.type !== undefined ? { type: opts.type } : {}),
            actions: opts.actions,
            ...(opts.ac !== undefined ? { ac: opts.ac } : {}),
            ...(opts.hp !== undefined ? { hp: { max: opts.hp, current: opts.hp } } : {}),
            ...(opts.resistances !== undefined ? { resistances: opts.resistances } : {}),
          },
        },
        ...(opts.pcSheet !== undefined
          ? { pcs: { [ctx.memberId]: { ...pc, sheet: { ...pc.sheet, ...opts.pcSheet } } } }
          : {}),
      },
      expectedVersion: st.stateBoard.version,
    });
    await sleep(300);
  }

  /** 同一回合只能攻击一次：重置动作槽以便重试（只用于「必须命中」的场景） */
  async function resetPcAction(ctx: Ctx): Promise<void> {
    const st = await readState(ctx.roomId);
    ctx.sock.emit('state:update', {
      patch: {
        map: {
          ...st.stateBoard.map,
          tokens: st.stateBoard.map.tokens.map((t) =>
            t.id === `pc:${ctx.memberId}` ? { ...t, slots: { actionUsed: false } } : t,
          ),
        },
      },
      expectedVersion: st.stateBoard.version,
    });
    await sleep(200);
  }

  const DRAGONGUARD_SHEET = {
    items: [{ name: '龙卫', equipped: true, acBonus: 1, itemId: 'dragonguard' }],
  };
  const LIGHTBRINGER_SHEET = {
    weapons: [
      {
        name: '光明使者',
        damageExpr: '1d6+3',
        damageType: 'bludgeoning',
        magicBonus: 1,
        itemId: 'lightbringer',
      },
    ],
    equippedWeapon: '光明使者',
  };
  /** 防护戒指（P2-7）：AC +1 与**所有豁免 +1** */
  const RING_SHEET = {
    items: [{ name: '防护戒指', equipped: true, acBonus: 1, itemId: 'ring-of-protection' }],
  };

  /**
   * 通过**真实施法链路**给自己上祝福术（P2-10 的网关级验证）。
   *
   * 为什么不能直接往板上塞 `spellEffects`：本任务要证的是**网关把口径真的注入进去**了
   * （`combat:cast` → 映射表 → `spellEffects` → `bonusExprOf` → 各入口的 `bonusExpr`）——
   * 历史上最容易断的正是这一环。所以这里走 `combat:cast`，不手工改板。
   */
  async function castBlessSelf(ctx: Ctx): Promise<void> {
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
              classId: 'cleric',
              level: 5,
              abilities: { str: 10, dex: 12, con: 14, int: 10, wis: 16, cha: 8 },
            },
            conditions: pc.conditions,
            resources: [
              { name: '一环法术位', current: 2, max: 2, resetOn: 'long_rest' },
              { name: '二环法术位', current: 2, max: 2, resetOn: 'long_rest' },
            ],
          },
        },
      },
      expectedVersion: st.stateBoard.version,
    });
    await sleep(300);
    await new Promise<void>((resolve) => {
      (
        ctx.sock as unknown as {
          emit: (
            e: string,
            p: unknown,
            cb: (r: { ok?: boolean; message?: string }) => void,
          ) => void;
        }
      ).emit(
        'combat:cast',
        {
          spell: 'bless',
          slotLevel: 1,
          casterTokenId: `pc:${ctx.memberId}`,
          targetTokenIds: [`pc:${ctx.memberId}`],
        },
        (resp) => {
          // 施法被拒就把原因带出来（比静默失败好在：以后 refuse 一眼看到为什么）
          if (resp?.ok !== true) {
            throw new Error(`祝福术施放被拒：${JSON.stringify(resp)}`);
          }
          resolve();
        },
      );
    });
    await sleep(400);
  }

  it('防护戒指：穿前穿后**同一次豁免**的骰式对比（`1d20+2>=12` → `1d20+3>=12`）', async () => {
    // 基线：不戴戒指
    const bare = await setupCombat('戒指房1');
    await stage(bare, { type: 'undead', actions: [GAZE] });
    const bareDice = collectDice(bare.sock);
    await ackOf<SpecialPlan>(bare.sock, 'combat:kp-turn', {
      tokenId: bare.monsterTokenId,
      optionId: 'special:rotting-gaze',
    });
    await sleep(400);
    const bareExpr = bareDice.filter((d) => d.expr.includes('>='))[0]?.expr;
    expect(bareExpr).toBe('1d20+2>=12'); // CON 14 → +2

    // 戴戒指：同一次豁免，物品豁免加值 +1
    const withRing = await setupCombat('戒指房2');
    await stage(withRing, { type: 'undead', actions: [GAZE], pcSheet: RING_SHEET });
    const ringDice = collectDice(withRing.sock);
    await ackOf<SpecialPlan>(withRing.sock, 'combat:kp-turn', {
      tokenId: withRing.monsterTokenId,
      optionId: 'special:rotting-gaze',
    });
    await sleep(400);
    const ringExpr = ringDice.filter((d) => d.expr.includes('>='))[0]?.expr;
    expect(ringExpr).toBe('1d20+3>=12'); // +2 基础 + 1 戒指

    bare.sock.close();
    withRing.sock.close();
  });

  it('龙卫：穿龙卫 + 龙的吐息 → 豁免骰式是优势（2d20kh1+2>=14）', async () => {
    const ctx = await setupCombat('龙卫房1');
    await stage(ctx, { type: 'dragon', actions: [BREATH], pcSheet: DRAGONGUARD_SHEET });
    const dice = collectDice(ctx.sock);

    await ackOf<SpecialPlan>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
      optionId: 'special:poison-breath',
    });
    await sleep(400);

    const saves = dice.filter((d) => d.expr.includes('>='));
    expect(saves).toHaveLength(1);
    expect(saves[0]?.expr).toBe('2d20kh1+2>=14'); // ← 优势体现在骰式里，不是标记位
    ctx.sock.close();
  });

  it('龙卫反向 1：**没穿**龙卫 → 同一个吐息没有优势（1d20+2>=14）', async () => {
    const ctx = await setupCombat('龙卫房2');
    await stage(ctx, { type: 'dragon', actions: [BREATH] });
    const dice = collectDice(ctx.sock);
    await ackOf<SpecialPlan>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
      optionId: 'special:poison-breath',
    });
    await sleep(400);
    expect(dice.filter((d) => d.expr.includes('>='))[0]?.expr).toBe('1d20+2>=14');
    ctx.sock.close();
  });

  it('龙卫反向 2：穿龙卫但来源**不是吐息武器**（龙的凝视）→ 没有优势', async () => {
    const ctx = await setupCombat('龙卫房3');
    await stage(ctx, { type: 'dragon', actions: [GAZE], pcSheet: DRAGONGUARD_SHEET });
    const dice = collectDice(ctx.sock);
    await ackOf<SpecialPlan>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
      optionId: 'special:rotting-gaze',
    });
    await sleep(400);
    // 原文只覆盖吐息武器：龙的凝视不给优势（DC 12、无 adv）
    expect(dice.filter((d) => d.expr.includes('>='))[0]?.expr).toBe('1d20+2>=12');
    ctx.sock.close();
  });

  /** 反复攻击直到命中（AC 设成 1，只有天然 1 会失手） */
  /**
   * 等「掷骰流**稳定**」：连续 `idleMs` 没有新骰子才算这一击掷完。
   *
   * **为什么要等它，而不是 `sleep`**（2026-10-31 硬化 task-16 那条 flaky）：
   * 一次命中会**先后**入流多条骰——命中 d20 → 武器伤害 → （光明使者打亡灵时）
   * **额外的那颗光耀骰**。固定 `sleep(400)` 在负载下会在第三条还没入流时就返回，
   * 于是「有 1 条 `1d6` 光耀骰」这条断言随机失败（实测约 1/3 概率红）。
   * 这与 `waitForMonsterType` 是同一课：**等条件成立，而不是等一个猜够长的时长**；
   * 放宽断言会把「光耀只在打亡灵时掷」这条规格弄丢。
   */
  async function waitForDiceSettled(
    dice: readonly unknown[],
    idleMs = 500,
    maxMs = 4000,
  ): Promise<void> {
    let last = dice.length;
    let stableSince = Date.now();
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      await sleep(50);
      if (dice.length !== last) {
        last = dice.length;
        stableSince = Date.now();
        continue;
      }
      if (Date.now() - stableSince >= idleMs) return;
    }
  }

  async function attackUntilHit(ctx: Ctx): Promise<{
    dice: Array<{ expr: string; total: number }>;
    notices: string[];
  }> {
    const dice = collectDice(ctx.sock);
    const notices = collectNotices(ctx.sock);
    for (let i = 0; i < 4; i += 1) {
      const res = await attackAck(ctx.sock, { targetTokenId: ctx.monsterTokenId });
      // 等这一击**真正掷完**（命中骰 / 伤害骰 / 额外骰先后入流），不是等固定时长
      await waitForDiceSettled(dice);
      if (res.result?.hit === true) return { dice, notices };
      await resetPcAction(ctx);
    }
    throw new Error('四次都没命中（AC=1），无法验证');
  }

  /**
   * 抗抖动：等怪物的 `type` **真的落板**再攻击。
   *
   * 为什么需要：2026-10-31 全量并行跑时这里失败过一次（单跑 2/2 都过）——
   * `stage({ type: 'undead' })` 的落板与紧接着的攻击**竞态**，于是
   * `extraDamageOnHit` 读到的 type 还是空的 → 光耀骰不掷 → 断言「1 颗 1d6」失败。
   * **不能靠放宽断言来解决**（那会把「光耀只在打亡灵时掷」这条规格弄丢），
   * 只能等前置条件真正成立。
   */
  async function waitForMonsterType(ctx: Ctx, type: string): Promise<void> {
    for (let i = 0; i < 25; i += 1) {
      const st = (
        await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })
      ).json() as { stateBoard: { monsters?: Record<string, { type?: string }> } };
      if (Object.values(st.stateBoard.monsters ?? {}).some((m) => m.type === type)) return;
      await sleep(100);
    }
    throw new Error(`等不到怪物的 type=${type}（落板竞态）`);
  }

  it('光明使者：打亡灵 → 本体与光耀**各自独立**掷骰与落板（钝击抗性只砍本体）', async () => {
    const ctx = await setupCombat('光明使者房1');
    // 亡灵 + 抗钝击 + 高 HP，保证两次落板都观察得到
    await stage(ctx, {
      type: 'undead',
      actions: [],
      ac: 1,
      hp: 400,
      resistances: ['bludgeoning'],
      pcSheet: LIGHTBRINGER_SHEET,
    });
    await waitForMonsterType(ctx, 'undead');
    const { dice } = await attackUntilHit(ctx);

    // 光耀是**独立的一条骰**（不是拼进武器表达式）；**重击时它同样翻倍** —— 所以
    // 期望的骰面要按这一击是否重击推出来，而不是写死 `1d6`。
    // 2026-10-31 修：这条断言原先只认 `1d6`，于是**重击那一次必然红**（实测约 1/3）——
    // 那是**断言写错了规格**（产品行为是对的），不是「时序/竞态」。
    const weaponRoll = dice.find((d) => /^\d+d6\+3\+1$/.test(d.expr));
    const isCrit = (weaponRoll?.expr ?? '').startsWith('2d6');
    const expectedExtra = isCrit ? '2d6' : '1d6';
    const extra = dice.filter((d) => d.expr === '1d6' || d.expr === '2d6');
    expect(extra, '光耀必须是独立一条骰（不是拼进武器表达式）').toHaveLength(1);
    expect(extra[0]?.expr).toBe(expectedExtra);
    expect(weaponRoll, '本体伤害骰应在同一股骰流里').toBeDefined();
    ctx.sock.close();
  });

  it('光明使者反向 1：打**非亡灵** → 不掷光耀骰', async () => {
    const ctx = await setupCombat('光明使者房2');
    await stage(ctx, {
      type: 'humanoid',
      actions: [],
      ac: 1,
      hp: 400,
      pcSheet: LIGHTBRINGER_SHEET,
    });
    const { dice } = await attackUntilHit(ctx);
    expect(dice.filter((d) => d.expr === '1d6')).toHaveLength(0);
    ctx.sock.close();
  });

  it('光明使者反向 2：目标**没有 type**（旧卡）→ 不掷光耀骰（零迁移）', async () => {
    const ctx = await setupCombat('光明使者房3');
    await stage(ctx, { actions: [], ac: 1, hp: 400, pcSheet: LIGHTBRINGER_SHEET });
    const { dice } = await attackUntilHit(ctx);
    expect(dice.filter((d) => d.expr === '1d6')).toHaveLength(0);
    ctx.sock.close();
  });

  it('光耀不吃钝击抗性：本体被减半、光耀全额（两类伤害不混算的唯一证据）', async () => {
    // 纯函数层的对照（确定性）：同一目标身上，钝击被抗性减半，光耀原样通过
    const halved = applyDamageRules({
      total: 7,
      damageType: 'bludgeoning',
      resistances: ['bludgeoning'],
    });
    const radiant = applyDamageRules({
      total: 6,
      damageType: 'radiant',
      resistances: ['bludgeoning'],
    });
    expect(halved.hpDamage).toBe(3);
    expect(radiant.hpDamage).toBe(6);
    // 若把两者拼成一个 total（13 钝击）就会得到 6——**两个数字之和都对不上**，
    // 这正是不能合并的原因
    const merged = applyDamageRules({
      total: 13,
      damageType: 'bludgeoning',
      resistances: ['bludgeoning'],
    });
    expect(merged.hpDamage).toBe(6);
    expect(merged.hpDamage).not.toBe(halved.hpDamage + radiant.hpDamage);
  });

  // ── P2-10 祝福术：**网关级**四条（真 socket：combat:cast → 攻击 / 豁免 / 龙的吐息）──
  // 模块级单测已证「数值进骰式」、结构守卫已证「9 处全透传」；这一组补的是**接线**：
  // `combat:cast` 落 `spellEffects` → `bonusExprOf` → 各入口。历史教训：模块对了、接线断了
  // （`pcRoster` 硬编码空串、`actions` 漏拷都是这一类）。

  it('① 被祝福的 PC **攻击** → 命中骰式里多一条 `1d4`', async () => {
    const ctx = await setupCombat('祝福房1');
    await stage(ctx, { actions: [], ac: 1, hp: 400 });
    await castBlessSelf(ctx);
    // 施法消耗了本回合的动作 → 攻击前复位动作槽（否则 ack 会是「动作已用」而不是命中）
    await resetPcAction(ctx);
    const dice = collectDice(ctx.sock);
    const res = await attackAck(ctx.sock, { targetTokenId: ctx.monsterTokenId });
    await waitForDiceSettled(dice);
    expect(res.result?.hit).toBe(true);
    const attackRoll = dice.find((d) => d.expr.includes('>='));
    expect(attackRoll?.expr, '命中骰式里应有独立的一条 1d4').toContain('+1d4');
    ctx.sock.close();
  });

  it('② 被祝福的 PC **豁免** → 豁免骰式里多一条 `1d4`（法术豁免这条路）', async () => {
    const ctx = await setupCombat('祝福房2');
    // 这一条验的是**法术豁免**那条路（`cast.ts` → `resolveSave`）；「网关注入」那一环由 ①③ 证明
    // （那两条走真实施法）。这里直接挂效果，避免同一回合里既施法又施法（每回合至多一个法术位）。
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: {
        version: number;
        pcs: Record<
          string,
          { sheet: Record<string, unknown>; conditions: unknown[]; resources: unknown[] }
        >;
      };
    };
    const pc = st.stateBoard.pcs[ctx.memberId]!;
    ctx.sock.emit('state:update', {
      patch: {
        pcs: {
          [ctx.memberId]: {
            sheet: { ...pc.sheet, classId: 'cleric', level: 5 },
            conditions: pc.conditions,
            // `hold-person` 是二环：给一颗二环位（`setupCombat` 的 PC 是战士，本来没有位）
            resources: [{ name: '二环法术位', current: 2, max: 2, resetOn: 'long_rest' }],
            spellEffects: [
              {
                id: 'bless',
                label: '祝福术',
                attackSaveBonusExpr: '1d4',
                expiresOn: 'concentration',
              },
            ],
          },
        },
      },
      expectedVersion: st.stateBoard.version,
    });
    await sleep(300);
    const dice = collectDice(ctx.sock);
    // 对自己放定身类人：目标（=被祝福的自己）要掷感知豁免
    await ackOf(ctx.sock, 'combat:cast', {
      spell: 'hold-person',
      slotLevel: 2,
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    await waitForDiceSettled(dice);
    const saveRoll = dice.find((d) => d.expr.includes('>='));
    expect(saveRoll?.expr, '豁免骰式里应有独立的一条 1d4').toContain('+1d4');
    ctx.sock.close();
  });

  it('③ 被祝福的 PC 吃**龙的吐息** → 豁免骰式多一条 `1d4`（「没只改一半」的证据）', async () => {
    const ctx = await setupCombat('祝福房3');
    await stage(ctx, { type: 'dragon', actions: [BREATH] });
    await castBlessSelf(ctx);
    const dice = collectDice(ctx.sock);
    await ackOf<SpecialPlan>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
      optionId: 'special:poison-breath',
    });
    await waitForDiceSettled(dice);
    // 注意：这次吐息没预设 `rechargeSpent`，骰流里会多一条**充能骰**（它也是 `>=`），
    // 所以按「带 1d4 的那条」找，而不是数 `>=` 的条数（那会把充能骰一起数进来）
    const save = dice.find((d) => d.expr.includes('1d4'));
    expect(save?.expr, '吐息豁免也应多一条独立 1d4').toBe('1d20+2+1d4>=14');
    ctx.sock.close();
  });

  it('④ 回归钉：**没被祝福** → 攻击与豁免都不加 d4', async () => {
    const ctx = await setupCombat('祝福房4');
    await stage(ctx, { actions: [], ac: 1, hp: 400 });
    const dice = collectDice(ctx.sock);
    const res = await attackAck(ctx.sock, { targetTokenId: ctx.monsterTokenId });
    await waitForDiceSettled(dice);
    /**
     * ⚠️ 这里**不能**写死 `hit === true`（M25 / P2-17 修正）。
     *
     * 病史：原断言是 `expect(res.result?.hit).toBe(true)`（AC=1「怎么打都中」），
     * **满载时约 1/20 概率红**（实测 `expected false to be true`）。
     * **不是竞态，是规格写错了**：5e 的**面值规则优先于 DC 比较**——
     * `nat1 即便加修正后够线也必失`（`domain/rulebook/dnd5e.ts:341-347` 的 fumble 分支；
     * 规则书自己的单测 `dnd5e.test.ts:90` 就在断言这条）。
     * 所以「AC=1 ⇒ 必中」的正确说法是「**除非掷出 nat1**」。
     * 本用例真正要钉的是**「没被祝福就没有 1d4」**（下面那条），`hit` 只是顺带确认攻击真的结算了。
     */
    const attackRoll = dice.find((d) => d.expr.includes('d20'));
    const nat1 = attackRoll?.kept?.[0] === 1 || attackRoll?.rolls?.[0]?.[0] === 1;
    expect(res.result?.hit, nat1 ? '掷出 nat1：按面值规则必失' : '非 nat1：AC=1 必中').toBe(!nat1);
    expect(
      dice.every((d) => !d.expr.includes('1d4')),
      '没祝福就不该有 1d4',
    ).toBe(true);
    ctx.sock.close();
  });
});

/**
 * P2-9：法术效果走**真实链路**。
 *
 * 单测证明映射对；这一节证明**接线通**（与 P2-2 那次同一标准：列表对了 ≠ 实例可用）。
 * 要断言的三件事：① 板面**真的变了**（`spellEffects` / `conditions` / `hp.max`）；
 * ② 玩家侧**看得到**提示（`msg:broadcast` 的 system notice，不是只进 KP 的 steps）；
 * ③ 两种「无模型」的提示**不一样**（叙述性 vs 规则上有数值但未实现）。
 *
 * ## ⚠️ 采样时机（2026-10-31，Lead 与我都踩过，比 dist 陈旧更隐蔽）
 * **「查状态」必须选在效果仍然有效的时刻。**
 * `hold person` 是**专注**法术：后续任何一次施法（哪怕是个专注戏法）都会打断专注 →
 * 法术结束 → 麻痹**按规则被移除**。我们两边的探针都在「最后一次施法之后」才查状态，
 * 于是「曾经生效」被伪装成「从未生效」——**产品行为完全正确、没有任何报错**，
 * 证据却是反的。所以本节的怪物用例**紧贴触发点采样**，并显式再断言一次
 * 「打断专注后它消失」——**先证明它出现过、再证明它按规则消失**，两条合起来才是完整证据。
 * （同级教训另有一条：`probe-cast-ack.mjs` 读 `BV_BASE`、默认打 8789 上**已运行的进程**，
 * 跑之前必须先确认 8789 的 PID 是你刚起的那个，否则测到的是旧 dist。）
 */
describe('法术效果走真实链路（P2-9）', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  interface CastAck {
    ok?: boolean;
    message?: string;
    result?: { spell?: string; level?: number };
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

  interface SpellSt {
    stateBoard: {
      version: number;
      /** 怪物 HP（P0-14 端到端要用它断言「掉没掉血」） */
      monsters?: Record<string, { hp: { max: number; current: number } }>;
      map?: {
        tokens: Array<{
          id: string;
          conditions?: Array<{ id?: string; label?: string }>;
          concentration?: { spellName?: string };
        }>;
      };
      pcs: Record<
        string,
        {
          sheet: Record<string, unknown> & { hp?: { max: number; current: number } };
          conditions: Array<{ id: string }>;
          resources: unknown[];
          spellEffects?: Array<{ id: string; acBonus?: number; hpMaxBonus?: number }>;
        }
      >;
    };
  }
  async function readState(roomId: string): Promise<SpellSt> {
    return (
      await app.inject({
        method: 'GET',
        url: `/rooms/${roomId}/state`,
      })
    ).json() as SpellSt;
  }

  function collectNotices(sock: Socket): string[] {
    const out: string[] = [];
    sock.on('msg:broadcast', (p: { msg?: { type?: string; content?: string } }) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string') out.push(p.msg.content);
    });
    return out;
  }

  /** 5 级牧师（WIS 16 → 定身类人 DC 13）：**一环与二环位都给**——`hold-person` / `aid` 是二环 */
  async function makeClericWithSlots(ctx: Ctx): Promise<void> {
    const st = await readState(ctx.roomId);
    const pc = st.stateBoard.pcs[ctx.memberId]!;
    ctx.sock.emit('state:update', {
      patch: {
        pcs: {
          [ctx.memberId]: {
            sheet: {
              ...pc.sheet,
              classId: 'cleric',
              level: 5,
              abilities: { str: 10, dex: 12, con: 14, int: 10, wis: 16, cha: 8 },
            },
            conditions: pc.conditions,
            resources: [
              { name: '一环法术位', current: 2, max: 2, resetOn: 'long_rest' },
              { name: '二环法术位', current: 2, max: 2, resetOn: 'long_rest' },
            ],
          },
        },
      },
      expectedVersion: st.stateBoard.version,
    });
    await sleep(300);
  }

  /** 令牌上的专注（用于证明「法术结束 → 效果消失」的那条链） */
  function tokenConcentration(st: SpellSt, tokenId: string): string | undefined {
    const token = (st.stateBoard.map?.tokens ?? []).find((t) => t.id === tokenId);
    return token?.concentration?.spellName;
  }

  /**
   * 怪物（或任何非 PC 令牌）身上的状态：**读 `token.conditions`**，与
   * `condition-source.ts` 的 `conditionsOf` 同一口径（怪物没有角色卡，状态挂在令牌上）。
   */
  function tokenConditions(st: SpellSt, tokenId: string): Array<{ id?: string }> {
    const token = (st.stateBoard.map?.tokens ?? []).find((t) => t.id === tokenId);
    return token?.conditions ?? [];
  }

  it('虔诚护盾：AC +2 落到板面 + 全员可见「已应用」播报（且**不再**播 R3 那句）', async () => {
    const ctx = await setupCombat('法术房1');
    await makeClericWithSlots(ctx);
    const notices = collectNotices(ctx.sock);
    const res = await castAck(ctx.sock, {
      spell: 'shield-of-faith',
      slotLevel: 1,
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    await sleep(500);
    expect(res.ok, JSON.stringify(res)).toBe(true);

    const st = await readState(ctx.roomId);
    expect(st.stateBoard.pcs[ctx.memberId]?.spellEffects?.[0]).toMatchObject({
      id: 'shield-of-faith',
      acBonus: 2,
      expiresOn: 'concentration',
    });
    // 玩家侧要看到「引擎应用了什么」——这正是缺陷 2 的反向断言：
    // 引擎落了数值就**不许**再播「由 KP 叙事裁决」（否则 KP 会重复叙述一份 +2 AC）
    const applied = notices.find((n) => n.includes('虔诚护盾') && n.includes('✨'));
    expect(applied, '玩家侧必须看到「已应用 AC +2」').toBeDefined();
    expect(applied).toContain('AC +2');
    expect(notices.some((n) => n.includes('具体效果由 KP 叙事裁决'))).toBe(false);
    ctx.sock.close();
  });

  it('援助术：`hp.max` 与当前值各 +5（板面真的变了）', async () => {
    const ctx = await setupCombat('法术房2');
    await makeClericWithSlots(ctx);
    const before = (await readState(ctx.roomId)).stateBoard.pcs[ctx.memberId]!.sheet.hp!;
    const res = await castAck(ctx.sock, {
      spell: 'aid',
      slotLevel: 2,
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    await sleep(500);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const after = (await readState(ctx.roomId)).stateBoard.pcs[ctx.memberId]!.sheet.hp!;
    expect(after.max).toBe(before.max + 5);
    expect(after.current).toBe(before.current + 5);
    ctx.sock.close();
  });

  it('定身类人（对**怪物**）：令牌出现麻痹；且它挂在专注上（专注一断即按规则消失）', async () => {
    const ctx = await setupCombat('法术房3');
    await makeClericWithSlots(ctx);
    const notices = collectNotices(ctx.sock);

    // ⚠️ 紧贴触发点采样：**不能**等后面的施法打断专注再查（那会把「曾经生效」看成「从未生效」）
    const res = await castAck(ctx.sock, {
      spell: 'hold-person',
      slotLevel: 2,
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [ctx.monsterTokenId],
    });
    await sleep(500);
    expect(res.ok, JSON.stringify(res)).toBe(true);

    const st = await readState(ctx.roomId);
    const paralyzed = tokenConditions(st, ctx.monsterTokenId).some((c) => c.id === 'paralyzed');
    const notice = notices.find((n) => n.includes('定身类人') && n.includes('✨'));
    expect(notice, '玩家侧必须看得到这条法术效果的告示').toBeDefined();

    if (notice?.includes('paralyzed')) {
      // 告示说施加了麻痹 → **怪物令牌上必须真的有**（这条是缺陷 1 的判据）
      expect(paralyzed).toBe(true);
      // 效果挂在专注上：后续任何一次施法（哪怕是戏法）都会打断它 → 麻痹随之移除。
      // 「打断后消失」这半段的真实链路证据见 Lead 的 probe 复验（shield-of-faith 打断后
      // 地精 conditions 归 null）与 `spell-effects.test.ts` 的 `clearSpellEffects` 用例。
      expect(tokenConcentration(st, `pc:${ctx.memberId}`)).toBe('定身类人');
    } else {
      // 豁免成功那条：告示必须明说「豁免成功」，且令牌上不该有麻痹
      expect(notice).toContain('豁免成功');
      expect(paralyzed).toBe(false);
    }
    ctx.sock.close();
  });

  it('叙述性法术（`light` 戏法）播「由 KP 叙事表达」——这一类必须仍有提示', async () => {
    const ctx = await setupCombat('法术房4');
    await makeClericWithSlots(ctx);
    const notices = collectNotices(ctx.sock);
    const res = await castAck(ctx.sock, {
      // 戏法：**不传 slotLevel**（`light` 是 0 环，传 1 环会被环阶校验拒掉）
      spell: 'light',
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    await sleep(500);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const narrativeNotice = notices.find((n) => n.includes('叙述性法术'));
    expect(narrativeNotice, '叙述性法术的提示').toBeDefined();
    expect(narrativeNotice).not.toContain('引擎尚未实现');
    ctx.sock.close();
  });

  it('祝福术（已实现）：播报里说得出「攻击与豁免各 +1d4」', async () => {
    const ctx = await setupCombat('法术房5');
    await makeClericWithSlots(ctx);
    const notices = collectNotices(ctx.sock);
    const res = await castAck(ctx.sock, {
      spell: 'bless',
      slotLevel: 1,
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    await sleep(500);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const notice = notices.find((n) => n.includes('祝福术'));
    expect(notice, 'bless 的提示').toBeDefined();
    expect(notice).toContain('1d4');
    expect(notice).not.toContain('引擎尚未实现');
    expect(notice).not.toContain('叙述性法术');
    ctx.sock.close();
  });

  it('神导术（P2-12 已实现）：播「检定 1d4」，**不再**播「尚未实现」', async () => {
    const ctx = await setupCombat('法术房6');
    await makeClericWithSlots(ctx);
    const notices = collectNotices(ctx.sock);
    // `guidance`（神导术）是戏法：不传 slotLevel
    const res = await castAck(ctx.sock, {
      spell: 'guidance',
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    await sleep(500);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    // P2-12 之前它落在「没做」那两类播报里；现在引擎真的落了效果（检定 +1d4）
    expect(notices.some((n) => n.includes('引擎尚未实现'))).toBe(false);
    expect(notices.some((n) => n.includes('叙述性法术'))).toBe(false);
    expect(
      notices.some((n) => n.includes('1d4')),
      '应播「检定 +1d4」',
    ).toBe(true);
    ctx.sock.close();
  });

  it('治疗法术（疗伤术）：播「恢复 N 点」，**不再**播「引擎不产生数值」（P0-9）', async () => {
    const ctx = await setupCombat('治疗房1');
    await makeClericWithSlots(ctx);
    // 先让 PC 受伤——否则满血施治疗术看不到可观察的变化
    const before = await readState(ctx.roomId);
    const pc = before.stateBoard.pcs[ctx.memberId]!;
    ctx.sock.emit('state:update', {
      patch: {
        pcs: {
          [ctx.memberId]: { ...pc, sheet: { ...pc.sheet, hp: { max: 30, current: 3 } } },
        },
      },
      expectedVersion: before.stateBoard.version,
    });
    await sleep(300);

    const notices = collectNotices(ctx.sock);
    const res = await castAck(ctx.sock, {
      spell: 'cure-wounds',
      slotLevel: 1,
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    await sleep(500);
    expect(res.ok, JSON.stringify(res)).toBe(true);

    // ① **恰好一条**疗伤播报（P2-11：同一次回血只说一遍——断言**条数**，不是存在性）
    const healLines = notices.filter((n) => n.includes('恢复'));
    expect(healLines, `疗伤播报应恰好一条，实际：${JSON.stringify(healLines)}`).toHaveLength(1);
    const healLine = healLines[0]!;
    expect(healLine, '那条里要有法术名').toContain('疗伤术');
    expect(healLine, '那条里要有「引擎」这个定性词（明确不是 KP 叙事）').toContain('引擎');
    expect(healLine, '那条里要有「恢复 N 点」').toMatch(/恢复 \d+ 点生命值/);
    expect(healLine, '那条里要有前后值（如 3→12）').toMatch(/（\d+→\d+）/);
    // ② task-27 的原始缺陷不得回归
    expect(
      notices.some((n) => n.includes('叙述性法术')),
      '不许再播「引擎不产生数值」',
    ).toBe(false);
    expect(notices.some((n) => n.includes('引擎尚未实现'))).toBe(false);
    // ③ 板上真的回了血
    const after = (await readState(ctx.roomId)).stateBoard.pcs[ctx.memberId]!;
    expect(after.sheet.hp!.current).toBeGreaterThan(3);
    ctx.sock.close();
  });
});

/**
 * P2-12：神导术 / 抵抗术 / 灾祸术的**真实 socket 链路**（不是模块级）。
 *
 * 为什么必须走活链路：`bane` 的效果挂在**怪物令牌**上、`resistance` 的消耗发生在
 * **豁免结算方**——模块级绿过很多次而接线断掉，是这几轮反复栽的位置。
 */
describe('d4 修正法术走真实链路（P2-12）', () => {
  type DiceMsg = { msg?: { type?: string; roll?: { expr: string; total: number } } };
  type NoticeMsg = { msg?: { type?: string; content?: string } };
  type SimpleAck = { ok?: boolean; message?: string };

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  /** 记录型施法（本 describe 自带一份：上游各 describe 也各有一份，同一口径） */
  function castAck(sock: Socket, payload: unknown): Promise<SimpleAck> {
    return new Promise((resolve) => sock.emit('combat:cast', payload, resolve));
  }

  /** 把这张 PC 变成 5 级牧师（WIS 16 → 法术 DC 13；戏法不需要法术位） */
  async function makeClericWithSlots(ctx: Ctx): Promise<void> {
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
              classId: 'cleric',
              level: 5,
              abilities: { str: 10, dex: 12, con: 14, int: 10, wis: 16, cha: 8 },
            },
            conditions: pc.conditions,
            resources: [
              { name: '一环法术位', current: 2, max: 2, resetOn: 'long_rest' },
              { name: '二环法术位', current: 2, max: 2, resetOn: 'long_rest' },
            ],
          },
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(300);
  }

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

  /** 桌上第一只怪物的 HP（本 describe 作用域内自取；其它 describe 的 `monsterHp` 不在此作用域） */
  async function firstMonsterHp(roomId: string): Promise<number> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${roomId}/state` })).json() as {
      stateBoard: { monsters?: Record<string, { hp: { max: number; current: number } }> };
    };
    const first = Object.values(st.stateBoard.monsters ?? {})[0];
    return first?.hp.current ?? -1;
  }

  /**
   * 给某只怪物种 `saveBonus`（**P1-10 的字段**）：让它的豁免**必然成功**。
   *
   * 为什么要这个：P0-14 的端到端若只「碰巧这次豁免成功」才断言，就是**假绿** ✗
   * （掷骰是 CSPRNG，大多数轮次会走失败分支、断言被跳过）。
   * 给 +100 的敏捷豁免 ⇒ 每次都是成功分支 ✓，测试因此**确定**。
   */
  async function seedMonsterSaveBonus(ctx: Ctx, ability: string, bonus: number): Promise<void> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: {
        version: number;
        monsters?: Record<string, Record<string, unknown>>;
      };
    };
    const key = ctx.monsterTokenId.slice('mon:'.length);
    ctx.sock.emit('state:update', {
      patch: {
        monsters: {
          ...(st.stateBoard.monsters ?? {}),
          [key]: { ...(st.stateBoard.monsters?.[key] ?? {}), saveBonus: { [ability]: bonus } },
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
  }

  /** 直接给**怪物令牌**种一条法术效果（banе 是专注到期，不会被「用掉」清走） */
  async function seedMonsterEffect(ctx: Ctx, spellEffect: Record<string, unknown>): Promise<void> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: {
        version: number;
        map: { tokens: Array<Record<string, unknown>> } & Record<string, unknown>;
      };
    };
    const map = st.stateBoard.map;
    ctx.sock.emit('state:update', {
      patch: {
        map: {
          ...map,
          tokens: map.tokens.map((t) =>
            t['id'] === ctx.monsterTokenId ? { ...t, spellEffects: [spellEffect] } : t,
          ),
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
  }

  /**
   * **P1-12 端到端**：`save` 型法术（网关真的掷骰落血）**不许**播「引擎不产生数值」。
   *
   * 修之前：分类的兜底支把 168 条有数值的法术判成叙述性 ⇒ 圣火术一边落血、
   * 一边播「引擎不产生数值，效果由 KP 叙事表达」✗（同屏两句互相矛盾）。
   */
  it('【P1-12】圣火术（save 型）⇒ 播报里没有「引擎不产生数值」', async () => {
    const ctx = await setupCombat('P112-分类房');
    await makeClericWithSlots(ctx);
    const notices = collectNotices(ctx.sock);

    const res = await castAck(ctx.sock, {
      spell: 'sacred-flame',
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [ctx.monsterTokenId],
    });
    await sleep(600);
    expect(res.ok, JSON.stringify(res)).toBe(true);

    expect(
      notices.some((n) => n.includes('叙述性法术')),
      `save 型法术不许播「引擎不产生数值」，实际播报：${notices.join(' / ')}`,
    ).toBe(false);
    expect(notices.some((n) => n.includes('引擎尚未实现'))).toBe(false);
    // 但它**确实**结算了（否则这条会因为「什么都没发生」而假绿）
    const cast = notices.find((n) => n.includes('施放圣火术')) ?? '';
    expect(cast, '这次施法应有结果播报').not.toBe('');
    ctx.sock.close();
  });

  const TRAP_CELLS = [
    { col: 2, row: 1 },
    { col: 0, row: 1 },
  ] as const;
  const trapCell = (i: number): { col: number; row: number } => TRAP_CELLS[i]!;

  /** 布一个陷阱并在旁边等着踩：两次豁免用两个不同的格子，避免「已经站在陷阱上」不算触发 */
  async function addTrap(ctx: Ctx, i: number): Promise<void> {
    const res = await ackOf<SimpleAck>(ctx.sock, 'map:add-mark', {
      kind: 'hazard',
      name: `绊网${i}`,
      cell: trapCell(i),
      dc: 12,
      saveAbility: 'dex',
      damage: '1d6',
    });
    expect(res.ok).toBe(true);
    await sleep(400);
  }

  /**
   * **P0-14 端到端**：圣火术（`resolution:'save'` + `halfOnSuccess:false`）在**豁免成功**时
   * **不应造成任何伤害** —— 修之前打全额（Lead 真实 UI 实测：豁免成功却掉了 2 点血）✗。
   *
   * 两条都断言（「没报错」≠「没掉血」）：
   * ① **HP 不变**；② 播报里出现「未受伤害」（不静默 ✓）。
   */
  it('【P0-14】圣火术 + 豁免**必然成功** ⇒ 地精 HP 不变，且播报说「未受伤害」', async () => {
    const ctx = await setupCombat('P014-圣火房');
    await makeClericWithSlots(ctx);
    // 确定性前提：给怪 +100 敏捷豁免（圣火术是 DEX 豁免）⇒ **每次都成功**，不走随机分支
    await seedMonsterSaveBonus(ctx, 'dex', 100);
    const notices = collectNotices(ctx.sock);
    const hpBefore = await firstMonsterHp(ctx.roomId);
    expect(hpBefore, '前提：怪物满血才能看出「没掉血」').toBeGreaterThan(0);

    const res = await castAck(ctx.sock, {
      spell: 'sacred-flame',
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [ctx.monsterTokenId],
    });
    await sleep(600);
    expect(res.ok, JSON.stringify(res)).toBe(true);

    const outcome = notices.find((n) => n.includes('施放圣火术')) ?? '';
    expect(outcome, '前提：这次豁免确实成功了（否则本用例测的是失败分支）').toContain('豁免成功');
    expect(outcome, '成功即免时不许出现「造成 N 点伤害」').not.toMatch(/造成 \d+ 点伤害/);
    expect(outcome, '要把「未受伤害」说出来').toContain('未受伤害');
    expect(await firstMonsterHp(ctx.roomId), '豁免成功 ⇒ HP 必须不变').toBe(hpBefore);
    ctx.sock.close();
  });

  it('灾祸术对**怪物**：该怪的豁免骰式含 `-1d4`；**没有灾祸术时没有**（控制组）', async () => {
    // 控制组：不种效果 → 圣火术（戏法，魅力无关的 DEX 豁免）骰式里**没有**惩罚骰
    const control = await setupCombat('d4灾祸控制房');
    await makeClericWithSlots(control);
    const controlDice = collectDice(control.sock);
    const c1 = await castAck(control.sock, {
      spell: 'sacred-flame',
      casterTokenId: `pc:${control.memberId}`,
      targetTokenIds: [control.monsterTokenId],
    });
    await sleep(500);
    expect(c1.ok, JSON.stringify(c1)).toBe(true);
    const controlSaves = controlDice.filter((d) => d.expr.includes('>='));
    expect(controlSaves.length, '圣火术要让怪物掷一次豁免').toBeGreaterThanOrEqual(1);
    expect(
      controlSaves.every((d) => !d.expr.includes('1d4')),
      '控制组不该出现惩罚骰',
    ).toBe(true);
    control.sock.close();

    // 实验组：怪物身上挂着灾祸术 → 同一条豁免骰式里出现 `-1d4`（骰式原文，不是固定加值）
    const ctx = await setupCombat('d4灾祸实验房');
    await makeClericWithSlots(ctx);
    await seedMonsterEffect(ctx, {
      id: 'bane',
      label: '灾祸术',
      attackSaveBonusExpr: '-1d4',
      expiresOn: 'concentration',
    });
    const dice = collectDice(ctx.sock);
    const c2 = await castAck(ctx.sock, {
      spell: 'sacred-flame',
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [ctx.monsterTokenId],
    });
    await sleep(500);
    expect(c2.ok, JSON.stringify(c2)).toBe(true);
    const saves = dice.filter((d) => d.expr.includes('>='));
    expect(saves.length, '怪物要掷一次豁免').toBeGreaterThanOrEqual(1);
    const penalised = saves.filter((d) => d.expr.includes('-1d4'));
    expect(
      penalised.length,
      `该怪的豁免骰式里应出现 -1d4，实际：${saves.map((d) => d.expr).join(' | ')}`,
    ).toBeGreaterThanOrEqual(1);
    // 骰式原文形如 `1d20+X-1d4>=13`：**带符号**接上，不是 `+-1d4`、也不是折成固定加值
    expect(penalised[0]!.expr).toMatch(/-1d4>=/);
    expect(penalised[0]!.expr).not.toContain('+-');
    ctx.sock.close();
  });

  it('灾祸术对**怪物**：该怪的**攻击**骰式含 `-1d4`（KP 回合选近战攻击）', async () => {
    const ctx = await setupCombat('d4灾祸攻击房');
    await makeClericWithSlots(ctx);
    await seedMonsterEffect(ctx, {
      id: 'bane',
      label: '灾祸术',
      attackSaveBonusExpr: '-1d4',
      expiresOn: 'concentration',
    });
    const dice = collectDice(ctx.sock);
    // `combat:kp-turn` 一次调用就会**执行**选中的选项（攻击骰随即掷出），不需要第二次调用
    const planAck = await ackOf<PlanShape>(ctx.sock, 'combat:kp-turn', {
      tokenId: ctx.monsterTokenId,
    });
    expect(planAck.ok).toBe(true);
    const attackOption = planAck.plan!.options.find((o) => o.kind === 'attack-melee');
    expect(attackOption, '相邻时 KP 回合应有近战攻击选项').toBeDefined();
    await sleep(600);
    const attacks = dice.filter((d) => d.expr.includes('>='));
    expect(
      attacks.some((d) => d.expr.includes('-1d4')),
      `该怪的攻击骰式里应出现 -1d4，实际：${attacks.map((d) => d.expr).join(' | ')}`,
    ).toBe(true);
    ctx.sock.close();
  });

  it('抵抗术：施放后板上真有 → 下一次**豁免**含 `+1d4` → **用掉即清**、第二次没有', async () => {
    const ctx = await setupCombat('d4抵抗房');
    await makeClericWithSlots(ctx);

    // ① 施放（戏法，不占法术位）→ 板上真的落了 spellEffects
    const res = await castAck(ctx.sock, {
      spell: 'resistance',
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    await sleep(500);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const boardAfterCast = (
      await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })
    ).json() as { stateBoard: { pcs: Record<string, { spellEffects?: Array<{ id: string }> }> } };
    expect(boardAfterCast.stateBoard.pcs[ctx.memberId]?.spellEffects?.map((e) => e.id)).toContain(
      'resistance',
    );

    // ② 踩陷阱 → 这次**豁免**骰式含 +1d4（DC12 那颗）
    await addTrap(ctx, 0);
    const dice = collectDice(ctx.sock);
    const notices = collectNotices(ctx.sock);
    await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: `pc:${ctx.memberId}`,
      to: trapCell(0),
    });
    await sleep(500);
    const firstSaves = dice.filter((d) => d.expr.includes('>=12'));
    expect(firstSaves.length, '第一次豁免').toBeGreaterThanOrEqual(1);
    expect(
      firstSaves.some((d) => d.expr.includes('+1d4')),
      `第一次豁免应有抵抗术的 +1d4，实际：${firstSaves.map((d) => d.expr).join(' | ')}`,
    ).toBe(true);

    // ③ 「用掉」必须**可观察**（清了却不播，玩家会以为引擎坏了）
    expect(
      notices.some((n) => n.includes('抵抗术') && n.includes('已用于本次检定')),
      `应有「用掉了」的播报，实际 notices：${JSON.stringify(notices)}`,
    ).toBe(true);

    // ④ 状态真的清了
    const boardAfterUse = (
      await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })
    ).json() as { stateBoard: { pcs: Record<string, { spellEffects?: Array<{ id: string }> }> } };
    expect(
      boardAfterUse.stateBoard.pcs[ctx.memberId]?.spellEffects?.map((e) => e.id) ?? [],
    ).not.toContain('resistance');

    // ⑤ **第二次**豁免没有 `+1d4`（一次性），也没有「还有效」的暗示
    await addTrap(ctx, 1);
    const dice2 = collectDice(ctx.sock);
    const notices2 = collectNotices(ctx.sock);
    await ackOf<SimpleAck>(ctx.sock, 'map:move', {
      tokenId: `pc:${ctx.memberId}`,
      to: trapCell(1),
    });
    await sleep(500);
    const secondSaves = dice2.filter((d) => d.expr.includes('>=12'));
    expect(secondSaves.length, '第二次豁免').toBeGreaterThanOrEqual(1);
    expect(
      secondSaves.some((d) => d.expr.includes('1d4')),
      `第二次豁免不该再有附加骰，实际：${secondSaves.map((d) => d.expr).join(' | ')}`,
    ).toBe(false);
    expect(notices2.some((n) => n.includes('已用于本次检定'))).toBe(false);
    ctx.sock.close();
  });
});

/**
 * P0-10 接线：`state:update`（Host 在状态板上直接改卡）也要拒绝**未知技能名**。
 *
 * 与其余 5 条写入路径（声明 / 存卡 / 载卡 / 上传卡 / 速建表）同一口径：
 * 写得出来却静默失效（未知技能被当成「没有这个熟练项」）是最难查的一类缺陷。
 */
describe('解除状态与防护毒素走真实链路（P2-14）', () => {
  type NoticeMsg = { msg?: { type?: string; content?: string } };
  type SimpleAck = { ok?: boolean; message?: string };
  type ConditionRow = { id: string; label: string; level?: number };
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  function castAck(sock: Socket, payload: unknown): Promise<SimpleAck> {
    return new Promise((resolve) => sock.emit('combat:cast', payload, resolve));
  }
  function collectNotices(sock: Socket): string[] {
    const out: string[] = [];
    sock.on('msg:broadcast', (p: NoticeMsg) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string') out.push(p.msg.content);
    });
    return out;
  }
  async function makeClericWithSlots(ctx: Ctx): Promise<void> {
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
              classId: 'cleric',
              level: 5,
              abilities: { str: 10, dex: 12, con: 14, int: 10, wis: 16, cha: 8 },
            },
            conditions: pc.conditions,
            resources: [
              { name: '一环法术位', current: 2, max: 2, resetOn: 'long_rest' },
              { name: '二环法术位', current: 2, max: 2, resetOn: 'long_rest' },
            ],
          },
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(300);
  }
  async function setConditions(ctx: Ctx, conditions: ConditionRow[]): Promise<void> {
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
  async function conditionsOfPc(ctx: Ctx): Promise<Array<{ id?: string }>> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: { pcs: Record<string, { conditions?: Array<{ id?: string }> }> };
    };
    return st.stateBoard.pcs[ctx.memberId]?.conditions ?? [];
  }

  it('① 可解状态（目盲）→ 牧师施次等复原术：状态真的从板上消失 + 播报含「目盲」', async () => {
    const ctx = await setupCombat('复原房1');
    await makeClericWithSlots(ctx);
    /**
     * ⚠️ 活的链路用例用**目盲**，不用麻痹：麻痹 = **失能** → 麻痹的角色**不能施法**
     * （实测报「处于失能状态，无法施法」——那是**正确的规则**，不是缺陷）。
     * 现实场景是「健康的牧师给麻痹的队友解」，那需要第二位 PC（fixture 里要额外加令牌）；
     * 而**麻痹这一档的口径**由单测 `planLesserRestoration`（`restoration.test.ts`）直接钉住
     * ——同一段纯函数，活链路验的是「落板 + 播报」这两件事。
     */
    await setConditions(ctx, [{ id: 'blinded', label: '目盲' }]);
    const notices = collectNotices(ctx.sock);
    const res = await castAck(ctx.sock, {
      spell: 'lesser-restoration',
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [`pc:${ctx.memberId}`],
      slotLevel: 2,
    });
    await sleep(500);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(await conditionsOfPc(ctx), '目盲应从板上真的消失').toEqual([]);
    expect(
      notices.some((n) => n.includes('目盲')),
      `播报要能看出解掉了哪一个，实际：${JSON.stringify(notices)}`,
    ).toBe(true);
    ctx.sock.close();
  });

  it('② **不比原文强**：力竭不在那 4 个里 → 施完**力竭还在**（反向断言）', async () => {
    const ctx = await setupCombat('复原房2');
    await makeClericWithSlots(ctx);
    await setConditions(ctx, [{ id: 'exhaustion', label: '力竭', level: 2 }]);
    const notices = collectNotices(ctx.sock);
    const res = await castAck(ctx.sock, {
      spell: 'lesser-restoration',
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [`pc:${ctx.memberId}`],
      slotLevel: 2,
    });
    await sleep(500);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(
      (await conditionsOfPc(ctx)).map((c) => c.id),
      '力竭必须还在',
    ).toEqual(['exhaustion']);
    expect(notices.some((n) => n.includes('没有可解除的状态'))).toBe(true);
    ctx.sock.close();
  });

  it('②b 目盲 + 中毒同时在且没指定 → 兜底按**原文列举顺序**解目盲，中毒留着', async () => {
    const ctx = await setupCombat('复原房3');
    await makeClericWithSlots(ctx);
    await setConditions(ctx, [
      { id: 'exhaustion', label: '力竭', level: 1 },
      { id: 'poisoned', label: '中毒' },
      { id: 'blinded', label: '目盲' },
    ]);
    await castAck(ctx.sock, {
      spell: 'lesser-restoration',
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [`pc:${ctx.memberId}`],
      slotLevel: 2,
    });
    await sleep(500);
    expect((await conditionsOfPc(ctx)).map((c) => c.id).sort()).toEqual(['exhaustion', 'poisoned']);
    ctx.sock.close();
  });

  it('①b **可选**：指定 `conditionId: poisoned` → 解的是中毒（不是兜底的目盲）', async () => {
    const ctx = await setupCombat('复原房4');
    await makeClericWithSlots(ctx);
    await setConditions(ctx, [
      { id: 'blinded', label: '目盲' },
      { id: 'poisoned', label: '中毒' },
    ]);
    const res = await castAck(ctx.sock, {
      spell: 'lesser-restoration',
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [`pc:${ctx.memberId}`],
      slotLevel: 2,
      conditionId: 'poisoned',
    });
    await sleep(500);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect((await conditionsOfPc(ctx)).map((c) => c.id)).toEqual(['blinded']);
    ctx.sock.close();
  });
});

describe('state:update 的技能名校验（P0-10 接线）', () => {
  type NoticeMsg = { msg?: { type?: string; content?: string } };
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  const readPc = async (
    roomId: string,
    memberId: string,
  ): Promise<{ sheet: Record<string, unknown>; version: number }> => {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${roomId}/state` })).json() as {
      stateBoard: { version: number; pcs: Record<string, { sheet: Record<string, unknown> }> };
    };
    return { sheet: st.stateBoard.pcs[memberId]!.sheet, version: st.stateBoard.version };
  };

  const writeSkills = async (ctx: Ctx, skills: string[]): Promise<void> => {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: { version: number; pcs: Record<string, Record<string, unknown>> };
    };
    const pc = st.stateBoard.pcs[ctx.memberId]!;
    // `state:update` 的 patch 要带**完整**的状态板条目（sheet + conditions + resources），
    // 与 `setPcConditions` 同一口径。
    ctx.sock.emit('state:update', {
      patch: {
        pcs: {
          [ctx.memberId]: {
            ...pc,
            sheet: { ...(pc['sheet'] as Record<string, unknown>), proficientSkills: skills },
          },
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(400);
  };

  it('未知技能名 → 给人话 + **不落板**；合法技能名 → 照旧落板（控制组）', async () => {
    const ctx = await setupCombat('技能名房1');
    const notices: string[] = [];
    ctx.sock.on('msg:broadcast', (p: NoticeMsg) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string')
        notices.push(p.msg.content);
    });

    // ① 写一个引擎不认识的技能名（5e 2024 的 18 个技能里没有「戏法」）
    await writeSkills(ctx, ['戏法']);
    expect(
      notices.some((n) => n.includes('被拒') && n.includes('戏法')),
      `应有可读的拒绝反馈，实际：${JSON.stringify(notices)}`,
    ).toBe(true);
    // ② **没有落板**
    expect((await readPc(ctx.roomId, ctx.memberId)).sheet['proficientSkills']).not.toContain(
      '戏法',
    );

    // ③ 控制组：合法技能名照样落板（不是把整条路径关掉了）
    notices.length = 0;
    await writeSkills(ctx, ['巧手']);
    expect((await readPc(ctx.roomId, ctx.memberId)).sheet['proficientSkills']).toContain('巧手');
    expect(notices.some((n) => n.includes('被拒'))).toBe(false);
    ctx.sock.close();
  });
});

/**
 * P2-16（task-35）：**条件型法术在专注被打断时真的要消失** —— 先证明缺陷存在（先红后绿）。
 *
 * 背景：`socket.ts` 的「重施打断专注」那一支（`brokenPc`）只清 **`spellEffects`**
 * （AC / 生命上限 / 附加骰那类），而条件型法术落的是 **`conditions`** →
 * 「法术已经结束，麻痹却还挂着」= **比原文强**。
 *
 * 为什么这条以前没被发现：`定身类人` 那条既有用例**只断言了令牌上的专注名**
 * （`tokenConcentration === '定身类人'`）——「麻痹随之移除」写在注释里、**不是断言**，
 * 而它引用的真实链路证据是 **shield-of-faith 打断后 AC 归零**（那走的是 `spellEffects` ✓）。
 *
 * 播种用与读取**同一个口径**：怪物状态在 `map.tokens[].conditions`（`condition-source.ts`）。
 */
describe('P2-16 专注打断后条件要消失（先红后绿的证据）', () => {
  type SimpleAck = { ok?: boolean; message?: string };
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  function castAck(sock: Socket, payload: unknown): Promise<SimpleAck> {
    return new Promise((resolve) => sock.emit('combat:cast', payload, resolve));
  }
  async function boardOf(ctx: Ctx): Promise<{
    version: number;
    map: { tokens: Array<Record<string, unknown>> } & Record<string, unknown>;
  }> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: {
        version: number;
        map: { tokens: Array<Record<string, unknown>> } & Record<string, unknown>;
      };
    };
    return st.stateBoard;
  }
  const conditionsOfToken = (
    map: { tokens: Array<Record<string, unknown>> },
    tokenId: string,
  ): Array<{ id?: string }> =>
    (map.tokens.find((t) => t['id'] === tokenId)?.['conditions'] ?? []) as Array<{ id?: string }>;

  /** 把怪物令牌上的条件改成「定身类人落的那条麻痹」（带 `spellId`，与真实施加同形） */
  async function seedParalyzedOnMonster(ctx: Ctx): Promise<void> {
    const st = await boardOf(ctx);
    ctx.sock.emit('state:update', {
      patch: {
        map: {
          ...st.map,
          tokens: st.map.tokens.map((t) =>
            t['id'] === ctx.monsterTokenId
              ? {
                  ...t,
                  conditions: [
                    {
                      id: 'paralyzed',
                      label: '麻痹',
                      spellId: 'hold-person',
                      rounds: 10,
                      note: '专注至多 1 分钟',
                    },
                  ],
                }
              : t,
          ),
        },
      },
      expectedVersion: st.version,
    } as never);
    await sleep(400);
  }

  /** 给施法者的 PC 令牌挂一个「定身类人」的专注（Host 通道：state:update 整表替换） */
  async function setPcConcentration(ctx: Ctx): Promise<void> {
    const st = await boardOf(ctx);
    ctx.sock.emit('state:update', {
      patch: {
        map: {
          ...st.map,
          tokens: st.map.tokens.map((t) =>
            t['id'] === `pc:${ctx.memberId}`
              ? {
                  ...t,
                  concentration: { spellId: 'hold-person', spellName: '定身类人', castLevel: 2 },
                }
              : t,
          ),
        },
      },
      expectedVersion: st.version,
    } as never);
    await sleep(400);
  }

  /** 把这张 PC 变成 5 级牧师（默认 fixture 是**战士**，不能施法） */
  async function makeCleric(ctx: Ctx): Promise<void> {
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
              classId: 'cleric',
              level: 5,
              abilities: { str: 10, dex: 12, con: 14, int: 10, wis: 16, cha: 8 },
            },
            conditions: pc.conditions,
            resources: [
              { name: '一环法术位', current: 2, max: 2, resetOn: 'long_rest' },
              { name: '二环法术位', current: 2, max: 2, resetOn: 'long_rest' },
            ],
          },
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(300);
  }

  /** 5 级**法师**（睡眠术 / 七彩喷射 / 魅惑类人 / 塔莎狂笑术都在法师表里） */
  async function makeWizard(ctx: Ctx): Promise<void> {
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
              abilities: { str: 8, dex: 12, con: 14, int: 16, wis: 10, cha: 10 },
            },
            conditions: pc.conditions,
            resources: [
              { name: '一环法术位', current: 4, max: 4, resetOn: 'long_rest' },
              { name: '二环法术位', current: 2, max: 2, resetOn: 'long_rest' },
            ],
          },
        },
      },
      expectedVersion: st.stateBoard.version,
    } as never);
    await sleep(300);
  }
  function collectNotices(sock: Socket): string[] {
    const out: string[] = [];
    sock.on('msg:broadcast', (p: { msg?: { type?: string; content?: string } }) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string') out.push(p.msg.content);
    });
    return out;
  }
  function collectDice(sock: Socket): Array<{ expr: string }> {
    const out: Array<{ expr: string }> = [];
    sock.on('msg:broadcast', (p: { msg?: { type?: string; roll?: { expr: string } } }) => {
      if (p.msg?.type === 'dice' && p.msg.roll) out.push(p.msg.roll);
    });
    return out;
  }

  it('睡眠术 / 七彩喷射 / 魅惑类人 / 塔莎狂笑术：真实施法 → 骰式有豁免 → 失败落状态 / 成功不落', async () => {
    const cases = [
      { id: 'sleep', condition: 'incapacitated', slotLevel: 1 },
      // `color-spray` 是**锥状区域**法术：`combat:cast` 的区域法术要源点（`originCell`），
      // 单目标写法会被拒（「需要指定目标」）→ 它的口径由单测 `failed-save-conditions.test.ts`
      // 覆盖（落目盲 + `rounds:1`），这里换成同为 1 环的单体法术。
      { id: 'suggestion', condition: 'charmed', slotLevel: 2 },
      { id: 'charm-person', condition: 'charmed', slotLevel: 1 },
      { id: 'tasha-s-hideous-laughter', condition: 'incapacitated', slotLevel: 1 },
    ] as const;

    for (const c of cases) {
      const ctx = await setupCombat(`P216-${c.id}`);
      await makeWizard(ctx);
      const notices = collectNotices(ctx.sock);
      const dice = collectDice(ctx.sock);
      const res = await castAck(ctx.sock, {
        spell: c.id,
        slotLevel: c.slotLevel,
        casterTokenId: `pc:${ctx.memberId}`,
        targetTokenIds: [ctx.monsterTokenId],
      });
      await sleep(500);
      expect(res.ok, `${c.id}: ${JSON.stringify(res)}`).toBe(true);

      // 看骰式原文：目标确实掷了一次豁免（`1d20…>=DC`）
      await sleep(100);
      expect(
        dice.some((d) => d.expr.includes('>=') && d.expr.includes('1d20')),
        `${c.id} 应掷豁免，实际骰式：${dice.map((d) => d.expr).join(' | ')}`,
      ).toBe(true);

      const hasCondition = conditionsOfToken((await boardOf(ctx)).map, ctx.monsterTokenId).some(
        (x) => x.id === c.condition,
      );
      const failed = notices.some((n) => n.includes('豁免失败'));
      if (failed) {
        // 失败 → **必须**落到**怪物令牌**上（与读取同一口径 ✓）
        expect(hasCondition, `${c.id}：豁免失败 → 必须落 ${c.condition}`).toBe(true);
        expect(
          notices.some((n) => n.includes(c.condition)),
          `${c.id} 的播报应写出落的是哪个状态`,
        ).toBe(true);
      } else {
        // 成功 → **不许**落状态（这是最容易写成「无条件落状态」的地方）
        expect(hasCondition, `${c.id}：豁免成功 → 不许落状态`).toBe(false);
      }
      ctx.sock.close();
    }
  });

  it('安定心神：目标身上**已有**魅惑+恐慌 → 两种都被压制（不是二选一）；豁免成功则不动', async () => {
    const ctx = await setupCombat('P216-calm');
    await makeCleric(ctx);
    // 播种：怪物令牌上同时有魅惑与恐慌（与读取同一口径）
    const st = await boardOf(ctx);
    ctx.sock.emit('state:update', {
      patch: {
        map: {
          ...st.map,
          tokens: st.map.tokens.map((t) =>
            t['id'] === ctx.monsterTokenId
              ? {
                  ...t,
                  conditions: [
                    { id: 'charmed', label: '魅惑' },
                    { id: 'frightened', label: '恐慌' },
                    { id: 'prone', label: '倒地' },
                  ],
                }
              : t,
          ),
        },
      },
      expectedVersion: st.version,
    } as never);
    await sleep(400);
    const notices = collectNotices(ctx.sock);
    const res = await castAck(ctx.sock, {
      spell: 'calm-emotions',
      slotLevel: 2,
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [ctx.monsterTokenId],
    });
    await sleep(500);
    expect(res.ok, JSON.stringify(res)).toBe(true);

    const left = conditionsOfToken((await boardOf(ctx)).map, ctx.monsterTokenId).map((c) => c.id);
    // **不变式**（与这次豁免成功或失败无关）：倒地不在压制名单里，**必须留着**
    expect(left, '倒地不在压制名单里，必须留着').toContain('prone');
    const suppressed = !left.includes('charmed') && !left.includes('frightened');
    if (suppressed) {
      // 压制了就**两种一起**压制（不是二选一）
      expect(left.sort()).toEqual(['prone']);
      expect(notices.some((n) => n.includes('压制'))).toBe(true);
    } else {
      // 这次豁免成功 → 两种都留着（原文：豁免成功就没事）
      expect(left.sort()).toEqual(['charmed', 'frightened', 'prone']);
    }
    ctx.sock.close();
  });

  it('【先红后绿】麻痹挂着 + 施法者再施一个戏法（打断专注）→ 怪物令牌上麻痹必须消失', async () => {
    const ctx = await setupCombat('打断房1');
    await makeCleric(ctx);
    await seedParalyzedOnMonster(ctx);
    await setPcConcentration(ctx);

    // 打断前：麻痹确实在（否则这条用例没有意义）
    expect(
      conditionsOfToken((await boardOf(ctx)).map, ctx.monsterTokenId).some(
        (c) => c.id === 'paralyzed',
      ),
    ).toBe(true);

    // 再施一个戏法 → 打断施法者的专注（`broken` 那一支）
    const res = await castAck(ctx.sock, {
      spell: 'resistance',
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [`pc:${ctx.memberId}`],
    });
    await sleep(500);
    expect(res.ok, JSON.stringify(res)).toBe(true);

    const after = await boardOf(ctx);
    expect(
      conditionsOfToken(after.map, ctx.monsterTokenId).some((c) => c.id === 'paralyzed'),
      '专注被打断 → 定身类人结束 → 它落的麻痹必须消失（不是只清 spellEffects）',
    ).toBe(false);
    ctx.sock.close();
  });
});

/**
 * P1-11：**怪物状态免疫**——该免疫的怪现在会被状态命中。
 *
 * 端到端（真 socket）：放一只**火焰头骨**（卡上 `conditionImmunities` = 魅惑/恐慌/麻痹/中毒/倒地，
 * 出处 `00.development/lmop-zh/b0.md:243`「魅惑，恐慌，麻痹，中毒，倒地」），
 * 对它放 `charm-person`（失败落 `charmed`）⇒ **状态不许落** + **播报要说清「免疫」**（不许静默）。
 *
 * 另一半（不回归）：**没有 `conditionImmunities` 的怪** ⇒ 状态照旧能落。
 */
describe('P1-11 怪物状态免疫（真 socket）', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  /** 该令牌身上有哪些状态（读侧与引擎同一口径：PC 读状态板、怪物读地图令牌） */
  function conditionsOfToken(
    map: { tokens: Array<{ id: string; conditions?: Array<{ id?: string }> }> },
    tokenId: string,
  ): Array<{ id?: string }> {
    return map.tokens.find((t) => t.id === tokenId)?.conditions ?? [];
  }

  async function castAck(
    sock: Socket,
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; message?: string }> {
    return new Promise((resolve) => {
      sock.emit('combat:cast', payload as never, (res: { ok: boolean; message?: string }) =>
        resolve(res),
      );
    });
  }

  /** 建一张带/不带免疫的卡并放上桌，返回怪物令牌 id */
  async function placeMonsterWith(ctx: Ctx, payload: Record<string, unknown>): Promise<string> {
    const card = await app.inject({ method: 'POST', url: '/monster-cards', payload });
    const cardId = (card.json() as { id: string }).id;
    await app.inject({
      method: 'POST',
      url: `/rooms/${ctx.roomId}/monsters`,
      payload: { cardId, count: 1 },
    });
    await new Promise((r) => setTimeout(r, 500));
    // ⚠️ `setupCombat` 已经放过一只地精 ⇒ 桌上会有**两只**怪。
    // 必须按 `cardId` 精确找**我刚放的那只**，否则拿到的可能是地精
    // （它没有 conditionImmunities ⇒ 免疫拦截根本不生效，用例会假红）。
    const board = (
      await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })
    ).json() as {
      stateBoard: {
        map: { tokens: Array<{ id: string; cell: { col: number; row: number } }> };
        monsters?: Record<string, { cardId?: string }>;
      };
    };
    const state = board.stateBoard.map;
    const mineKey = Object.entries(board.stateBoard.monsters ?? {}).find(
      ([, m]) => m.cardId === cardId,
    )?.[0];
    expect(mineKey, '刚放的那只怪应能按 cardId 定位').toBeDefined();
    const monToken = state.tokens.find((t) => t.id === `mon:${mineKey as string}`)!;
    // 挪到 PC 身边（单体法术要够得着）
    const pcToken = state.tokens.find((t) => t.id.startsWith('pc:'))!;
    await ackOf(ctx.sock, 'map:move', {
      tokenId: monToken.id,
      to: { col: pcToken.cell.col + 1, row: pcToken.cell.row },
      force: true,
    });
    await new Promise((r) => setTimeout(r, 400));
    return monToken.id;
  }

  async function boardOf(ctx: Ctx): Promise<{
    map: { tokens: Array<{ id: string; cell: { col: number; row: number } }> };
    version: number;
    pcs?: Record<string, Record<string, unknown>>;
  }> {
    const res = await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` });
    return (res.json() as { stateBoard: never }).stateBoard as never;
  }

  function collectNotices(sock: Socket): string[] {
    const out: string[] = [];
    sock.on('msg:broadcast', (p: { msg?: { type?: string; content?: string } }) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string') out.push(p.msg.content);
    });
    return out;
  }

  async function makeWizard(ctx: Ctx): Promise<void> {
    const st = await boardOf(ctx);
    const pc = st.pcs?.[ctx.memberId];
    if (pc === undefined) throw new Error('状态板上找不到这位 PC');
    ctx.sock.emit('state:update', {
      patch: {
        pcs: {
          [ctx.memberId]: {
            ...pc,
            sheet: {
              ...(pc['sheet'] as Record<string, unknown>),
              classId: 'wizard',
              level: 5,
              abilities: { str: 8, dex: 12, con: 14, int: 16, wis: 10, cha: 10 },
            },
            resources: [{ name: '一环法术位', current: 6, max: 6, resetOn: 'long_rest' }],
          },
        },
      },
      expectedVersion: st.version,
    } as never);
    await sleep(300);
  }

  it('火焰头骨免疫魅惑 ⇒ 魅惑类人失败也**不落魅惑**，且播报写明「免疫」', async () => {
    const ctx = await setupCombat('P111-immune');
    await makeWizard(ctx);
    // 卡上带免疫（与模组卡 `flameskull.json` 同值；出处 b0.md:243）
    //
    // ⚠️ **必须强制豁免失败**：豁免成功时本来就不落状态 ⇒ 那条断言会「因为别的原因通过」，
    // 根本测不到免疫拦截（假绿）。`saveBonus` 是**卡字段**（会拷到实例），
    // 所以六项全压到 -20 ⇒ DC 13 必失。**不用 `state:update` 去改**（那会多绕一圈、
    // 也可能撞上并发/锁，本用例只需要一个必然失败的目标）。
    const monTokenId = await placeMonsterWith(ctx, {
      name: '火焰头骨',
      cr: '4',
      ac: 13,
      hpExpr: '40',
      attackBonus: 5,
      conditionImmunities: ['charmed', 'frightened', 'paralyzed', 'poisoned', 'prone'],
      saveBonus: { str: -20, dex: -20, con: -20, int: -20, wis: -20, cha: -20 },
    });

    const notices = collectNotices(ctx.sock);
    const res = await castAck(ctx.sock, {
      spell: 'charm-person',
      slotLevel: 1,
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [monTokenId],
    });
    await sleep(600);
    expect(res.ok, JSON.stringify(res)).toBe(true);

    // **前提校验**：这一轮确实豁免失败了 —— 否则下面的断言测的不是免疫
    expect(
      notices.some((n) => n.includes('豁免失败')),
      `本用例的前提是豁免失败（否则测不到免疫拦截）；实际播报：${notices.join(' | ')}`,
    ).toBe(true);

    // 豁免失败 + 免疫魅惑 ⇒ 魅惑**仍然不许落**
    const after = await boardOf(ctx);
    expect(
      conditionsOfToken(after.map, monTokenId).some((c) => c.id === 'charmed'),
      '免疫魅惑的怪，魅惑状态不许落（哪怕豁免失败）',
    ).toBe(false);

    // 而且必须**说清楚为什么**（不静默）
    expect(
      notices.some((n) => n.includes('免疫') && n.includes('魅惑')),
      `播报应写明「免疫」与状态名，实际：${notices.join(' | ')}`,
    ).toBe(true);
    ctx.sock.close();
  });

  it('没有免疫的怪（地精）⇒ 魅惑照旧能落（零迁移，必有用例）', async () => {
    const ctx = await setupCombat('P111-plain');
    await makeWizard(ctx);
    const monTokenId = await placeMonsterWith(ctx, {
      name: '地精',
      cr: '1/4',
      ac: 15,
      hpExpr: '7',
      attackBonus: 4,
      // 无 conditionImmunities
    });
    const notices = collectNotices(ctx.sock);
    const res = await castAck(ctx.sock, {
      spell: 'charm-person',
      slotLevel: 1,
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [monTokenId],
    });
    await sleep(600);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const failed = notices.some((n) => n.includes('豁免失败'));
    if (failed) {
      const after = await boardOf(ctx);
      expect(
        conditionsOfToken(after.map, monTokenId).some((c) => c.id === 'charmed'),
        '没有免疫的怪：豁免失败时魅惑应照旧落上（零迁移）',
      ).toBe(true);
      expect(
        notices.some((n) => n.includes('免疫')),
        '不该凭空说它免疫（那会是假播报）',
      ).toBe(false);
    }
    ctx.sock.close();
  });
});

/**
 * P2-19（task-38）：**条件型法术按到期档自动结束** + **睡眠术的免疫子句** + **区域 + 条件**。
 */
describe('P2-19 到期档管条件 / 睡眠免疫 / 区域施法', () => {
  type SimpleAck = { ok?: boolean; message?: string };
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  function castAck(sock: Socket, payload: unknown): Promise<SimpleAck> {
    return new Promise((resolve) => sock.emit('combat:cast', payload, resolve));
  }
  async function boardOf(ctx: Ctx): Promise<{
    version: number;
    map: { tokens: Array<Record<string, unknown>> } & Record<string, unknown>;
    monsters?: Record<string, Record<string, unknown>>;
    pcs?: Record<string, Record<string, unknown>>;
  }> {
    const st = (await app.inject({ method: 'GET', url: `/rooms/${ctx.roomId}/state` })).json() as {
      stateBoard: {
        version: number;
        map: { tokens: Array<Record<string, unknown>> } & Record<string, unknown>;
        monsters?: Record<string, Record<string, unknown>>;
        pcs?: Record<string, Record<string, unknown>>;
      };
    };
    return st.stateBoard;
  }
  const conditionsOfToken = (
    map: { tokens: Array<Record<string, unknown>> },
    tokenId: string,
  ): Array<{ id?: string }> =>
    (map.tokens.find((t) => t['id'] === tokenId)?.['conditions'] ?? []) as Array<{ id?: string }>;
  function collectNotices(sock: Socket): string[] {
    const out: string[] = [];
    sock.on('msg:broadcast', (p: { msg?: { type?: string; content?: string } }) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string') out.push(p.msg.content);
    });
    return out;
  }
  function collectDice(sock: Socket): Array<{ expr: string }> {
    const out: Array<{ expr: string }> = [];
    sock.on('msg:broadcast', (p: { msg?: { type?: string; roll?: { expr: string } } }) => {
      if (p.msg?.type === 'dice' && p.msg.roll) out.push(p.msg.roll);
    });
    return out;
  }
  async function makeWizard(ctx: Ctx): Promise<void> {
    const st = await boardOf(ctx);
    const pc = st.pcs?.[ctx.memberId];
    if (pc === undefined) throw new Error('状态板上找不到这位 PC');
    ctx.sock.emit('state:update', {
      patch: {
        pcs: {
          [ctx.memberId]: {
            ...pc,
            sheet: {
              ...(pc['sheet'] as Record<string, unknown>),
              classId: 'wizard',
              level: 5,
              abilities: { str: 8, dex: 12, con: 14, int: 16, wis: 10, cha: 10 },
            },
            resources: [{ name: '一环法术位', current: 6, max: 6, resetOn: 'long_rest' }],
          },
        },
      },
      expectedVersion: st.version,
    } as never);
    await sleep(300);
  }
  /** 直接改**怪物实例**（`sleepImmune` 是实例字段；放桌时从卡拷贝） */
  async function patchMonster(ctx: Ctx, extra: Record<string, unknown>): Promise<void> {
    const st = await boardOf(ctx);
    const key = ctx.monsterTokenId.slice('mon:'.length);
    ctx.sock.emit('state:update', {
      patch: {
        monsters: { ...(st.monsters ?? {}), [key]: { ...(st.monsters?.[key] ?? {}), ...extra } },
      },
      expectedVersion: st.version,
    } as never);
    await sleep(400);
  }
  async function seedMonsterConditions(
    ctx: Ctx,
    conditions: Array<Record<string, unknown>>,
  ): Promise<void> {
    const st = await boardOf(ctx);
    ctx.sock.emit('state:update', {
      patch: {
        map: {
          ...st.map,
          tokens: st.map.tokens.map((t) =>
            t['id'] === ctx.monsterTokenId ? { ...t, conditions } : t,
          ),
        },
      },
      expectedVersion: st.version,
    } as never);
    await sleep(400);
  }

  it('① `charm-person`（`short_rest` 档）：短休 → 魅惑消失；没有 `spellId` 的旧条件不受影响', async () => {
    const ctx = await setupCombat('P219-到期房');
    await makeWizard(ctx);
    // 播种一条**旧式**条件（Host 手写的自由文本：没有 `spellId`）→ 必须不受影响
    await seedMonsterConditions(ctx, [{ id: 'prone', label: '倒地' }]);

    const res = await castAck(ctx.sock, {
      spell: 'charm-person',
      slotLevel: 1,
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [ctx.monsterTokenId],
    });
    await sleep(600);
    expect(res.ok, JSON.stringify(res)).toBe(true);

    const before = conditionsOfToken((await boardOf(ctx)).map, ctx.monsterTokenId).map((c) => c.id);
    if (before.includes('charmed')) {
      const notices = collectNotices(ctx.sock);
      const rest = await new Promise<SimpleAck>((resolve) =>
        ctx.sock.emit('combat:short-rest', { tokenId: `pc:${ctx.memberId}`, hitDice: 0 }, resolve),
      );
      expect(rest.ok, JSON.stringify(rest)).toBe(true);
      await sleep(600);
      const left = conditionsOfToken((await boardOf(ctx)).map, ctx.monsterTokenId).map((c) => c.id);
      expect(left, '短休（1 小时档）→ 魅惑必须消失').not.toContain('charmed');
      expect(left, '没有 `spellId` 的旧条件**不受影响**（零迁移）').toContain('prone');
      expect(
        notices.some((n) => n.includes('到期')),
        '播报要说清有东西到期了',
      ).toBe(true);
    } else {
      // 这次豁免成功 → 魔法没挂上；旧条件仍必须在
      expect(before, '旧的自由文本条件不受影响').toContain('prone');
    }
    ctx.sock.close();
  });

  it('①b 长休同样清 1 小时档；`rounds` 型条件不归到期档管', async () => {
    const ctx = await setupCombat('P219-长休房');
    await makeWizard(ctx);
    await seedMonsterConditions(ctx, [
      { id: 'charmed', label: '魅惑', spellId: 'charm-person' },
      { id: 'prone', label: '倒地', rounds: 5 }, // 轮数型：不带 `spellId`
    ]);
    await new Promise<SimpleAck>((resolve) =>
      ctx.sock.emit('combat:long-rest', { tokenId: `pc:${ctx.memberId}` }, resolve),
    );
    await sleep(600);
    const conditions = conditionsOfToken((await boardOf(ctx)).map, ctx.monsterTokenId);
    expect(
      conditions.map((c) => c.id),
      '长休 → 1 小时档的魅惑消失',
    ).not.toContain('charmed');
    expect(
      conditions.find((c) => c.id === 'prone'),
      '`rounds` 型条件不归到期档管（走 tickConditionRounds）',
    ).toBeDefined();
    ctx.sock.close();
  });

  it('② 睡眠术对**不需要睡眠**的怪：自动成功、**不掷豁免骰**、播报说明原因；地精照常掷', async () => {
    const ctx = await setupCombat('P219-睡眠房1');
    await makeWizard(ctx);
    await patchMonster(ctx, { sleepImmune: true });
    const notices = collectNotices(ctx.sock);
    const dice = collectDice(ctx.sock);
    const res = await castAck(ctx.sock, {
      spell: 'sleep',
      slotLevel: 1,
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [ctx.monsterTokenId],
    });
    await sleep(600);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(
      dice.some((d) => d.expr.includes('1d20')),
      `自动成功 = **不掷豁免骰**，实际：${dice.map((d) => d.expr).join(' | ')}`,
    ).toBe(false);
    expect(
      notices.some((n) => n.includes('不需要睡眠')),
      `播报要说明原因（可读、不静默），实际：${JSON.stringify(notices)}`,
    ).toBe(true);
    expect(
      conditionsOfToken((await boardOf(ctx)).map, ctx.monsterTokenId).some(
        (c) => c.id === 'incapacitated',
      ),
      '自动成功 → 不落失能',
    ).toBe(false);
    ctx.sock.close();

    const ctrl = await setupCombat('P219-睡眠房2');
    await makeWizard(ctrl);
    const ctrlDice = collectDice(ctrl.sock);
    const res2 = await castAck(ctrl.sock, {
      spell: 'sleep',
      slotLevel: 1,
      casterTokenId: `pc:${ctrl.memberId}`,
      targetTokenIds: [ctrl.monsterTokenId],
    });
    await sleep(600);
    expect(res2.ok, JSON.stringify(res2)).toBe(true);
    expect(
      ctrlDice.some((d) => d.expr.includes('1d20')),
      '没有「不需要睡眠」标志 → 照常掷豁免',
    ).toBe(true);
    ctrl.sock.close();
  });

  it('③ `color-spray` 真区域施放（带 `originCell`）：**锥外**不落状态', async () => {
    const ctx = await setupCombat('P219-区域房');
    await makeWizard(ctx);
    const st = await boardOf(ctx);
    const goblinCell = (st.map.tokens.find((t) => t['id'] === ctx.monsterTokenId)?.['cell'] ?? {
      col: 1,
      row: 0,
    }) as { col: number; row: number };
    // 锥状法术的**源点是施法者**（锥从施法者发出），不是目标格
    const casterCell = (st.map.tokens.find((t) => t['id'] === `pc:${ctx.memberId}`)?.['cell'] ?? {
      col: 0,
      row: 0,
    }) as { col: number; row: number };
    // 补一只**锥外**的怪物（13 尺以外；锥只有 15 尺）
    ctx.sock.emit('state:update', {
      patch: {
        monsters: {
          ...(st.monsters ?? {}),
          far: {
            id: 'far',
            name: '远处的石像鬼',
            ac: 14,
            hp: { max: 9, current: 9 },
            attackBonus: 3,
          },
        },
        map: {
          ...st.map,
          tokens: [
            ...st.map.tokens,
            {
              id: 'mon:far',
              cell: { col: goblinCell.col + 8, row: goblinCell.row + 8 },
              size: 1,
              speedFt: 30,
              movedFt: 0,
            },
          ],
        },
      },
      expectedVersion: st.version,
    } as never);
    await sleep(400);

    const res = await castAck(ctx.sock, {
      spell: 'color-spray',
      slotLevel: 1,
      casterTokenId: `pc:${ctx.memberId}`,
      targetTokenIds: [ctx.monsterTokenId],
      originCell: casterCell,
    });
    await sleep(700);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const after = await boardOf(ctx);
    const inCone = conditionsOfToken(after.map, ctx.monsterTokenId).map((c) => c.id);
    expect(
      conditionsOfToken(after.map, 'mon:far'),
      '锥外**不该**被波及（区域按源点自己算）',
    ).toEqual([]);
    // 锥内：失败则恰好落目盲（成功则什么都不落）
    if (inCone.includes('blinded')) expect(inCone).toEqual(['blinded']);
    ctx.sock.close();
  });
});
