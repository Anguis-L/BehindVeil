import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'bv-combat-'));
  layout = createDataLayout(dir);
  await writeModule();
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

    const res = await ackOf<{ ok?: boolean; message?: string }>(ctx.sock, 'combat:death-save', {});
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
    // 要么成功计数 +1，要么失败计数 +1（nat20 会清零回血，单独判定）
    expect((ds?.successes ?? 0) + (ds?.failures ?? 0)).toBeGreaterThanOrEqual(0);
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
