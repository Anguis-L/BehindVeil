import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  BattleMapState,
  ConditionState,
  Dnd5eSheet,
  Monster,
  PCSheet,
  SessionSettings,
  StateBoard,
  StateBoardPc,
} from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../../adapters/storage/layout.js';
import { createRoom, readRoomFile, saveRoomFile } from '../../domain/session/rooms.js';
import { createSession } from '../../domain/session/sessions.js';
import { readStateBoard, saveStateBoard } from '../../domain/stateboard/board.js';
import { createServer } from '../../index.js';

/**
 * 坠落接口（M22，T-M22-01）：`POST /rooms/:roomId/combat/fall`。
 *
 * 装配走真实组装根（`createServer` + `app.inject`）：本路由要读房间/会话/状态板，
 * 掷骰还要落审计，只有真实数据目录才能把这条链路测完整。
 *
 * 口径：地图**没有高度模型**，落差由 Host 声明——测试里也是这么用的。
 * 用例对着工单验收：20 尺 → 2d6 + 掉血 + 倒地；5 尺 → 不掉血不加倒地；
 * 200 尺 → 20d6 上限；令牌/房间/会话/参数缺失 → 对应 4xx；审计里有 Nd6 记录。
 */

const SETTINGS: SessionSettings = {
  provider: 'mock',
  model: 'mock',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
  contextWindowTokens: 32768,
  outputReserveTokens: 2048,
};

let dir: string;
let app: FastifyInstance;
let layout: DataLayout;
let roomId: string;
let sessionId: string;

/** 5e 卡；hp 可调（大血量用于验证 20d6 不被 clamp，便于对照骰值） */
function dnd5eSheet(over: { hpMax?: number; hpCurrent?: number } = {}): Dnd5eSheet {
  return {
    rulebook: 'dnd5e',
    playerName: '测试员',
    occupation: '',
    abilities: { str: 14, dex: 12, con: 12, int: 10, wis: 10, cha: 8 },
    proficiencyBonus: 2,
    ac: 14,
    hp: { max: over.hpMax ?? 30, current: over.hpCurrent ?? 30 },
    proficientSkills: [],
    proficientSaves: [],
  };
}

/** COC7 卡（非 5e，用于「不适用坠落伤害」的用例） */
function coc7Sheet(): PCSheet {
  return {
    rulebook: 'coc7',
    playerName: '调查员',
    occupation: '',
    str: 10,
    con: 10,
    siz: 10,
    dex: 10,
    app: 10,
    int: 10,
    pow: 10,
    edu: 10,
    luck: 10,
    hp: 10,
    mp: 10,
    san: 50,
    db: '0',
    build: '0',
    skills: {},
  };
}

function pcOf(sheet: PCSheet, conditions: ConditionState[] = []): StateBoardPc {
  return { sheet, conditions, resources: [] };
}

/** 最小战术地图：只有一个怪物令牌（领地精状态写令牌 conditions 的路径） */
function mapWithMonster(): BattleMapState {
  return {
    name: '坠落测试地图',
    asset: 'maps/test.webp',
    grid: { cols: 10, rows: 10, ftPerCell: 5 },
    tokens: [{ id: 'mon:goblin-1', cell: { col: 1, row: 1 }, size: 1, speedFt: 30, movedFt: 0 }],
    hazards: [],
    pois: [],
    playerVisible: true,
  };
}

const GOBLIN: Monster = {
  id: 'goblin-1',
  name: '地精',
  ac: 13,
  hp: { max: 10, current: 10 },
  attackBonus: 4,
};

function boardOf(over: Partial<StateBoard> = {}): StateBoard {
  return {
    version: 0,
    pcs: {},
    scene: { name: '', time: '', publicDesc: '' },
    facts: [],
    updatedAt: new Date().toISOString(),
    ...over,
  };
}

async function seedBoard(board: StateBoard): Promise<void> {
  await saveStateBoard(layout, roomId, sessionId, board);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bv-fall-'));
  app = await createServer({ dataDir: dir, logger: false });
  await app.ready();
  layout = createDataLayout(dir);

  const room = await createRoom(layout, { name: '坠落测试' });
  roomId = room.id;
  const session = await createSession(layout, roomId, {
    moduleId: 'test-module',
    settings: SETTINGS,
    rulebook: 'dnd5e',
  });
  sessionId = session.id;
});

afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true });
});

function injectFall(payload: unknown, id = roomId) {
  return app.inject({
    method: 'POST',
    url: `/rooms/${id}/combat/fall`,
    payload: payload as Record<string, unknown>,
  });
}

/** 读审计流水（JSONL），返回全部条目 */
async function readAudit(): Promise<Array<{ expr: string; total: number; roomId: string }>> {
  const raw = await readFile(layout.auditDiceFile, 'utf8');
  return raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { expr: string; total: number; roomId: string });
}

describe('POST /rooms/:roomId/combat/fall（正常结算）', () => {
  it('落差 20 尺 → 掷 2d6、掉血、加倒地', async () => {
    await seedBoard(boardOf({ pcs: { alice: pcOf(dnd5eSheet()) } }));

    const res = await injectFall({ tokenId: 'pc:alice', feet: 20 });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; expr: string; damage: number; prone: boolean };
    expect(body.ok).toBe(true);
    expect(body.expr).toBe('2d6');
    expect(body.prone).toBe(true);
    expect(body.damage).toBeGreaterThanOrEqual(2);
    expect(body.damage).toBeLessThanOrEqual(12);

    const board = await readStateBoard(layout, roomId, sessionId);
    const pc = board.pcs['alice']!;
    if (pc.sheet.rulebook !== 'dnd5e') throw new Error('卡类型断言失败');
    expect(pc.sheet.hp.current).toBe(30 - body.damage);
    expect(pc.conditions).toContainEqual({ id: 'prone', label: '倒地' });
  });

  it('落差 5 尺 → 不掉血、也不加倒地（不足 10 尺不受伤）', async () => {
    await seedBoard(boardOf({ pcs: { alice: pcOf(dnd5eSheet()) } }));

    const res = await injectFall({ tokenId: 'pc:alice', feet: 5 });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; expr: null; damage: number; prone: boolean };
    expect(body).toEqual({ ok: true, expr: null, damage: 0, prone: false });

    const board = await readStateBoard(layout, roomId, sessionId);
    const pc = board.pcs['alice']!;
    if (pc.sheet.rulebook !== 'dnd5e') throw new Error('卡类型断言失败');
    expect(pc.sheet.hp.current).toBe(30);
    expect(pc.conditions.some((c) => c.id === 'prone')).toBe(false);

    // 不掷骰 → 不应留下审计流水
    expect(existsSync(layout.auditDiceFile)).toBe(false);
  });

  it('落差 200 尺 → 20d6 上限（每 10 尺 1 颗，200 尺封顶）', async () => {
    await seedBoard(boardOf({ pcs: { alice: pcOf(dnd5eSheet({ hpMax: 300, hpCurrent: 300 })) } }));

    const res = await injectFall({ tokenId: 'pc:alice', feet: 200 });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { expr: string; damage: number; prone: boolean };
    expect(body.expr).toBe('20d6');
    expect(body.damage).toBeGreaterThanOrEqual(20);
    expect(body.damage).toBeLessThanOrEqual(120);
    expect(body.prone).toBe(true);

    const board = await readStateBoard(layout, roomId, sessionId);
    const pc = board.pcs['alice']!;
    if (pc.sheet.rulebook !== 'dnd5e') throw new Error('卡类型断言失败');
    // 血量足够大，不会被 clamp，扣血应等于骰值
    expect(pc.sheet.hp.current).toBe(300 - body.damage);

    // 审计里有一条 20d6，且 total 就是掉血量
    const entries = await readAudit();
    const fallRoll = entries.find((e) => e.expr === '20d6' && e.roomId === roomId);
    expect(fallRoll).toBeDefined();
    expect(fallRoll!.total).toBe(body.damage);
  });

  it('审计流水记录 Nd6（2d6 两颗骰、面值 1..6、total 与掉血一致）', async () => {
    await seedBoard(boardOf({ pcs: { alice: pcOf(dnd5eSheet()) } }));

    const res = await injectFall({ tokenId: 'pc:alice', feet: 20 });
    const body = res.json() as { damage: number };
    const entries = await readAudit();
    const fallRoll = entries.find((e) => e.expr === '2d6' && e.roomId === roomId);
    expect(fallRoll).toBeDefined();
    expect(fallRoll!.total).toBe(body.damage);
  });

  it('目标已有倒地 → 不重复加第二条 prone', async () => {
    await seedBoard(
      boardOf({ pcs: { alice: pcOf(dnd5eSheet(), [{ id: 'prone', label: '倒地' }]) } }),
    );

    const res = await injectFall({ tokenId: 'pc:alice', feet: 20 });
    expect(res.statusCode).toBe(200);
    const board = await readStateBoard(layout, roomId, sessionId);
    const prone = board.pcs['alice']!.conditions.filter((c) => c.id === 'prone');
    expect(prone).toHaveLength(1);
  });
});

describe('POST /rooms/:roomId/combat/fall（怪物令牌）', () => {
  it('怪物坠落 → 掉血 + 状态写地图令牌 conditions', async () => {
    await seedBoard(
      boardOf({
        monsters: { 'goblin-1': GOBLIN },
        map: mapWithMonster(),
      }),
    );

    const res = await injectFall({ tokenId: 'mon:goblin-1', feet: 20 });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { expr: string; damage: number; prone: boolean };
    expect(body.expr).toBe('2d6');
    expect(body.damage).toBeGreaterThanOrEqual(2);
    expect(body.damage).toBeLessThanOrEqual(10);

    const board = await readStateBoard(layout, roomId, sessionId);
    expect(board.monsters?.['goblin-1']?.hp.current).toBe(10 - body.damage);
    const token = board.map?.tokens.find((t) => t.id === 'mon:goblin-1');
    expect(token?.conditions).toContainEqual({ id: 'prone', label: '倒地' });
  });

  it('怪物不在战术地图上 → 400（状态无处可写，不掷骰）', async () => {
    await seedBoard(boardOf({ monsters: { 'goblin-1': GOBLIN } }));
    const res = await injectFall({ tokenId: 'mon:goblin-1', feet: 20 });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('地图');
    expect(existsSync(layout.auditDiceFile)).toBe(false);
  });
});

describe('POST /rooms/:roomId/combat/fall（参数与令牌校验）', () => {
  it('状态板上没有该角色 → 400', async () => {
    await seedBoard(boardOf({ pcs: { alice: pcOf(dnd5eSheet()) } }));
    const res = await injectFall({ tokenId: 'pc:bob', feet: 20 });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('找不到该角色');
  });

  it('状态板上没有该怪物 → 400', async () => {
    await seedBoard(boardOf({ monsters: { 'goblin-1': GOBLIN }, map: mapWithMonster() }));
    const res = await injectFall({ tokenId: 'mon:ghost', feet: 20 });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('找不到该怪物');
  });

  it('tokenId 不带 pc:/mon: 前缀 → 400', async () => {
    await seedBoard(boardOf({ pcs: { alice: pcOf(dnd5eSheet()) } }));
    const res = await injectFall({ tokenId: 'alice', feet: 20 });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code: string }).code).toBe('E-RULE-01');
  });

  it('非 5e 卡 → 400（坠落伤害只按 5e 生命值结算）', async () => {
    await seedBoard(boardOf({ pcs: { alice: pcOf(coc7Sheet()) } }));
    const res = await injectFall({ tokenId: 'pc:alice', feet: 20 });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('5e');
  });

  it('缺 feet → 400 且消息带字段路径；feet 超出 0..500 → 400', async () => {
    await seedBoard(boardOf({ pcs: { alice: pcOf(dnd5eSheet()) } }));

    const missing = await injectFall({ tokenId: 'pc:alice' });
    expect(missing.statusCode).toBe(400);
    expect((missing.json() as { message: string }).message).toContain('feet');

    const tooFar = await injectFall({ tokenId: 'pc:alice', feet: 600 });
    expect(tooFar.statusCode).toBe(400);
    expect((tooFar.json() as { message: string }).message).toContain('feet');

    const negative = await injectFall({ tokenId: 'pc:alice', feet: -1 });
    expect(negative.statusCode).toBe(400);
  });
});

describe('POST /rooms/:roomId/combat/fall（房间/会话）', () => {
  it('房间不存在 → 404', async () => {
    await seedBoard(boardOf({ pcs: { alice: pcOf(dnd5eSheet()) } }));
    const res = await injectFall({ tokenId: 'pc:alice', feet: 20 }, 'room_does_not_exist');
    expect(res.statusCode).toBe(404);
    expect((res.json() as { code: string }).code).toBe('E-ROOM-01');
  });

  it('房间尚未开团（无 activeSessionId）→ 400', async () => {
    const bare = await createRoom(layout, { name: '未开团' });
    const res = await injectFall({ tokenId: 'pc:alice', feet: 20 }, bare.id);
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code: string }).code).toBe('E-RULE-01');
  });

  it('activeSessionId 指向不存在的会话 → 404', async () => {
    const orphan = await createRoom(layout, { name: '坏会话' });
    const file = await readRoomFile(layout, orphan.id);
    await saveRoomFile(layout, { ...file!, activeSessionId: 'ses_missing' });
    const res = await injectFall({ tokenId: 'pc:alice', feet: 20 }, orphan.id);
    expect(res.statusCode).toBe(404);
    expect((res.json() as { code: string }).code).toBe('E-ROOM-01');
  });
});
