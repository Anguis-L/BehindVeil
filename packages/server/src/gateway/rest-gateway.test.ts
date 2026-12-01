import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  type Resource,
  type StateBoard,
  type StateBoardPc,
} from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../adapters/storage/layout.js';
import { createRoom, readRoomFile } from '../domain/session/rooms.js';
import { applyStatePatch, readStateBoard, saveStateBoard } from '../domain/stateboard/board.js';
import { attachGateway, type GatewayHandle } from './socket.js';
import { registerModuleRoutes } from './http/modules.js';
import { registerRoomRoutes } from './http/rooms.js';
import { registerPcRoutes } from './http/pcs.js';

/**
 * 休息（combat:short-rest / combat:long-rest，M25 / P0-1）网关链路。
 *
 * 只测网关层才有的东西：谁有权触发、骰子有没有落审计流水、状态板有没有落盘广播、
 * 24 小时闸门是不是真的拦得住、旧存档（无 hitDice 字段 / 无 classId）会不会炸。
 * 规则数值本身在 domain/combat/rest.test.ts 的纯函数用例里。
 */

const MODULE_ID = 'rest-mini';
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

/** 一环法术位（长休回满） */
const SLOT: Resource = { name: '一环法术位', current: 0, max: 3, resetOn: 'long_rest' };
/** 回气（战士，短休回满） */
const SECOND_WIND: Resource = { name: '回气', current: 0, max: 1, resetOn: 'short_rest' };
/** 箭矢（不随休息恢复） */
const ARROWS: Resource = { name: '箭矢', current: 5, max: 20, resetOn: 'none' };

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
      name: '休息测试模组',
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
}

/** 职业数据（生命骰面的权威源）：整个 classes 目录拷进临时 data 目录 */
async function seedClasses(): Promise<void> {
  const src = path.join(process.cwd(), 'examples', 'dnd2024', 'classes');
  const dst = path.join(dir, 'dnd2024', 'classes');
  await mkdir(dst, { recursive: true });
  for (const f of await readdir(src)) {
    if (f.endsWith('.json')) await copyFile(path.join(src, f), path.join(dst, f));
  }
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

interface AckShape {
  ok?: boolean;
  message?: string;
}

function ackOf(sock: Socket, event: string, payload: unknown): Promise<AckShape> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, message: 'ack 超时' }), 8000);
    (sock as unknown as { emit: (e: string, p: unknown, cb: (r: AckShape) => void) => void }).emit(
      event,
      payload,
      (resp: AckShape) => {
        clearTimeout(timer);
        resolve(resp ?? {});
      },
    );
  });
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'bv-rest-'));
  layout = createDataLayout(dir);
  await writeModule();
  await seedClasses();
  app = Fastify({ logger: false });
  registerModuleRoutes(app, { layout, adminToken: undefined });
  registerRoomRoutes(app, { layout, adminToken: undefined });
  registerPcRoutes(app, { layout, adminToken: undefined });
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
  sessionId: string;
  inviteCode: string;
  memberId: string;
  sock: Socket;
}

/** 开房 → 声明 3 级战士（CON 14 → 生命骰 d10、调整值 +2）→ 开团 */
async function setup(
  name: string,
  patch?: { hpCurrent?: number; noClassId?: boolean },
): Promise<Ctx> {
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
        ac: 16,
        hp: { max: 20, current: patch?.hpCurrent ?? 4 },
        proficientSkills: [],
        proficientSaves: [],
        ...(patch?.noClassId === true ? {} : { classId: 'fighter', level: 3 }),
      },
    },
  });
  await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
  const roomFile = await readRoomFile(layout, room.id);
  if (!roomFile?.activeSessionId) throw new Error('开团失败：没有活跃会话');
  return {
    roomId: room.id,
    sessionId: roomFile.activeSessionId,
    inviteCode: room.inviteCode,
    memberId,
    sock,
  };
}

async function boardOf(ctx: Ctx): Promise<StateBoard> {
  return readStateBoard(layout, ctx.roomId, ctx.sessionId);
}

/** 直接改盘上的状态板（模拟 Host 手改 / 旧存档），网关每次写前都重读盘 */
async function editBoardPc(ctx: Ctx, edit: (pc: StateBoardPc) => StateBoardPc): Promise<void> {
  const board = await boardOf(ctx);
  const pc = board.pcs[ctx.memberId];
  if (pc === undefined) throw new Error('状态板上没有这个角色');
  const lock = applyStatePatch(board, { pcs: { [ctx.memberId]: edit(pc) } }, board.version);
  if (!lock.ok) throw new Error('状态板版本冲突');
  await saveStateBoard(layout, ctx.roomId, ctx.sessionId, lock.next);
}

interface AuditEntry {
  seq: string;
  expr: string;
  rolls: number[][];
  kept: number[];
  total: number;
}

/** 读骰子审计流水（全局单文件） */
async function auditEntries(): Promise<AuditEntry[]> {
  const text = await readFile(layout.auditDiceFile, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as AuditEntry);
}

describe('combat:short-rest（短休）', () => {
  it('Host 花 2 颗生命骰：服务端掷 2d10、回血正确、落审计、落盘广播', async () => {
    const ctx = await setup('休息房-短休');
    await editBoardPc(ctx, (pc) => ({ ...pc, resources: [SECOND_WIND, SLOT, ARROWS] }));

    const states: StateBoard[] = [];
    const systemLines: string[] = [];
    ctx.sock.on('state:broadcast', (p: { stateBoard: StateBoard }) => states.push(p.stateBoard));
    ctx.sock.on('msg:broadcast', (p: { msg?: { type?: string; content?: string } }) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string') {
        systemLines.push(p.msg.content);
      }
    });

    const res = await ackOf(ctx.sock, 'combat:short-rest', {
      tokenId: `pc:${ctx.memberId}`,
      hitDice: 2,
    });
    expect(res.ok).toBe(true);
    expect(res.message).toContain('花费 2 颗生命骰（d10）');

    // 骰子必须落审计流水：expr 2d10、两颗原始骰值都在
    const entries = await auditEntries();
    const entry = entries[entries.length - 1];
    expect(entry?.expr).toBe('2d10');
    expect(entry?.rolls[0]?.length).toBe(2);
    expect(entry?.seq).toBeDefined();

    // 回血量 = Σ max(1, 骰值 + CON 调整值(+2))，由服务端算
    const conMod = 2;
    const expectedHeal = (entry?.kept ?? []).reduce(
      (sum, face) => sum + Math.max(1, face + conMod),
      0,
    );
    const board = await boardOf(ctx);
    const pc = board.pcs[ctx.memberId];
    if (pc?.sheet.rulebook !== 'dnd5e') throw new Error('不是 5e 卡');
    expect(pc.sheet.hp.current).toBe(Math.min(20, 4 + expectedHeal));
    expect(pc.hitDice).toEqual({ total: 3, used: 2 });
    // 短休资源回满、长休资源与 resetOn=none 资源都不动
    expect(pc.resources.find((r) => r.name === '回气')?.current).toBe(1);
    expect(pc.resources.find((r) => r.name === '一环法术位')?.current).toBe(0);
    expect(pc.resources.find((r) => r.name === '箭矢')?.current).toBe(5);

    // 出站只用 state:broadcast + system 消息
    expect(states.length).toBeGreaterThan(0);
    expect(states[states.length - 1]?.pcs[ctx.memberId]?.hitDice).toEqual({ total: 3, used: 2 });
    expect(systemLines.some((line) => line.includes('短休（1 小时）'))).toBe(true);
    ctx.sock.close();
  });

  it('花 0 颗合法：只刷短休资源', async () => {
    const ctx = await setup('休息房-短休0');
    await editBoardPc(ctx, (pc) => ({ ...pc, resources: [SECOND_WIND, SLOT] }));
    const res = await ackOf(ctx.sock, 'combat:short-rest', {
      tokenId: `pc:${ctx.memberId}`,
      hitDice: 0,
    });
    expect(res.ok).toBe(true);
    expect(res.message).toContain('未花生命骰');
    const pc = (await boardOf(ctx)).pcs[ctx.memberId];
    if (pc?.sheet.rulebook !== 'dnd5e') throw new Error('不是 5e 卡');
    expect(pc.sheet.hp.current).toBe(4);
    expect(pc.resources.find((r) => r.name === '回气')?.current).toBe(1);
    expect(pc.hitDice).toEqual({ total: 3, used: 0 });
    ctx.sock.close();
  });

  it('生命骰耗尽后被拒（3 级只有 3 颗）', async () => {
    const ctx = await setup('休息房-耗尽');
    await ackOf(ctx.sock, 'combat:short-rest', { tokenId: `pc:${ctx.memberId}`, hitDice: 3 });
    const res = await ackOf(ctx.sock, 'combat:short-rest', {
      tokenId: `pc:${ctx.memberId}`,
      hitDice: 1,
    });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('生命骰不足');
    ctx.sock.close();
  });

  it('非 Host / 副 Host 无法裁决休息', async () => {
    const ctx = await setup('休息房-权限');
    const player = await connect();
    const syncP = new Promise<{ members: Array<{ id: string; name: string }> }>((r) =>
      player.once('room:sync', r as never),
    );
    player.emit('room:join', { inviteCode: ctx.inviteCode, name: '玩家' } as never);
    await syncP;
    const res = await ackOf(player, 'combat:short-rest', {
      tokenId: `pc:${ctx.memberId}`,
      hitDice: 1,
    });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('Host');
    const pc = (await boardOf(ctx)).pcs[ctx.memberId];
    if (pc?.sheet.rulebook !== 'dnd5e') throw new Error('不是 5e 卡');
    expect(pc.sheet.hp.current).toBe(4);
    player.close();
    ctx.sock.close();
  });

  it('旧存档（卡上没有 classId）花骰被拒、但花 0 颗仍可用', async () => {
    const ctx = await setup('休息房-旧卡', { noClassId: true });
    const denied = await ackOf(ctx.sock, 'combat:short-rest', {
      tokenId: `pc:${ctx.memberId}`,
      hitDice: 1,
    });
    expect(denied.ok).toBe(false);
    expect(denied.message).toContain('生命骰面');

    const ok = await ackOf(ctx.sock, 'combat:short-rest', {
      tokenId: `pc:${ctx.memberId}`,
      hitDice: 0,
    });
    expect(ok.ok).toBe(true);
    ctx.sock.close();
  });
});

describe('combat:long-rest（长休）', () => {
  it('回满 HP / 清临时血与死亡豁免 / 恢复一半生命骰 / 力竭 -1 / 法术位回满，且 24h 内二次被拒', async () => {
    const ctx = await setup('休息房-长休', { hpCurrent: 3 });
    await editBoardPc(ctx, (pc) => ({
      ...pc,
      resources: [SLOT, ARROWS, SECOND_WIND],
      conditions: [
        { id: 'exhaustion', label: '力竭', level: 2 },
        { id: 'unconscious', label: '昏迷' },
      ],
      hitDice: { total: 5, used: 4 },
      sheet:
        pc.sheet.rulebook === 'dnd5e'
          ? {
              ...pc.sheet,
              tempHp: 5,
              deathSaves: { successes: 1, failures: 2, stable: false, dead: false },
            }
          : pc.sheet,
    }));

    const states: StateBoard[] = [];
    const systemLines: string[] = [];
    ctx.sock.on('state:broadcast', (p: { stateBoard: StateBoard }) => states.push(p.stateBoard));
    ctx.sock.on('msg:broadcast', (p: { msg?: { type?: string; content?: string } }) => {
      if (p.msg?.type === 'system' && typeof p.msg.content === 'string') {
        systemLines.push(p.msg.content);
      }
    });

    const res = await ackOf(ctx.sock, 'combat:long-rest', { tokenId: `pc:${ctx.memberId}` });
    expect(res.ok).toBe(true);
    expect(res.message).toContain('长休（8 小时）');

    const pc = (await boardOf(ctx)).pcs[ctx.memberId];
    if (pc?.sheet.rulebook !== 'dnd5e') throw new Error('不是 5e 卡');
    expect(pc.sheet.hp.current).toBe(20);
    expect(pc.sheet.tempHp).toBe(0);
    expect(pc.sheet.deathSaves).toEqual({
      successes: 0,
      failures: 0,
      stable: false,
      dead: false,
    });
    expect(pc.resources.find((r) => r.name === '一环法术位')?.current).toBe(3);
    expect(pc.resources.find((r) => r.name === '回气')?.current).toBe(0);
    expect(pc.resources.find((r) => r.name === '箭矢')?.current).toBe(5);
    expect(pc.hitDice).toEqual({ total: 5, used: 2 });
    expect(pc.conditions.find((c) => c.id === 'exhaustion')?.level).toBe(1);
    expect(pc.conditions.some((c) => c.id === 'unconscious')).toBe(false);
    expect(typeof pc.lastLongRestAt).toBe('string');
    expect(states.length).toBeGreaterThan(0);
    expect(systemLines.some((line) => line.includes('长休（8 小时）'))).toBe(true);

    // 24 小时内只能受益一次：第二次长休被拒，且不再改板
    const again = await ackOf(ctx.sock, 'combat:long-rest', { tokenId: `pc:${ctx.memberId}` });
    expect(again.ok).toBe(false);
    expect(again.message).toContain('24 小时');
    ctx.sock.close();
  });

  it('0 血但未死亡的角色可以靠长休回满；已死亡角色被拒', async () => {
    const ctx = await setup('休息房-长休0血', { hpCurrent: 0 });
    await editBoardPc(ctx, (pc) => ({
      ...pc,
      conditions: [{ id: 'unconscious', label: '昏迷' }],
      sheet:
        pc.sheet.rulebook === 'dnd5e'
          ? {
              ...pc.sheet,
              deathSaves: { successes: 1, failures: 1, stable: false, dead: false },
            }
          : pc.sheet,
    }));
    const res = await ackOf(ctx.sock, 'combat:long-rest', { tokenId: `pc:${ctx.memberId}` });
    expect(res.ok).toBe(true);
    const pc = (await boardOf(ctx)).pcs[ctx.memberId];
    if (pc?.sheet.rulebook !== 'dnd5e') throw new Error('不是 5e 卡');
    expect(pc.sheet.hp.current).toBe(20);
    expect(pc.conditions.some((c) => c.id === 'unconscious')).toBe(false);

    // 已死亡：长休拒绝
    const deadCtx = await setup('休息房-长休死亡', { hpCurrent: 0 });
    await editBoardPc(deadCtx, (pc) => ({
      ...pc,
      sheet:
        pc.sheet.rulebook === 'dnd5e'
          ? {
              ...pc.sheet,
              deathSaves: { successes: 0, failures: 3, stable: false, dead: true },
            }
          : pc.sheet,
    }));
    const dead = await ackOf(deadCtx.sock, 'combat:long-rest', {
      tokenId: `pc:${deadCtx.memberId}`,
    });
    expect(dead.ok).toBe(false);
    expect(dead.message).toContain('死亡');
    deadCtx.sock.close();
    ctx.sock.close();
  });
});
