import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createDataLayout, type DataLayout } from '../../adapters/storage/layout.js';
import { registerMonsterRoutes } from './monsters.js';
import { registerPcCardRoutes } from './pc-cards.js';
import { registerPcRoutes } from './pcs.js';
import { createRoom, readRoomFile, saveRoomFile } from '../../domain/session/rooms.js';
import { createSession } from '../../domain/session/sessions.js';
import { addMember } from '../../domain/session/members.js';
import { readStateBoard } from '../../domain/stateboard/board.js';

/**
 * 怪物卡 / 人物卡的路由（M15/M16）。
 *
 * 这两个模块之前只有域层测试，HTTP 层几乎没覆盖——但「卡能不能建、能不能放到
 * 桌上、能不能存/读」正是玩家实际点的那几下，所以补上端到端的路由验证。
 */

const SETTINGS = {
  provider: 'openai-compat',
  model: 'x',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
  contextWindowTokens: 32768,
  outputReserveTokens: 2048,
};

const SHEET = {
  rulebook: 'dnd5e' as const,
  playerName: '阿尔德里克',
  occupation: '战士',
  abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
  proficiencyBonus: 2,
  ac: 18,
  hp: { max: 28, current: 28 },
  proficientSkills: [],
  proficientSaves: [],
  classId: 'fighter' as const,
  level: 3,
};

const GOBLIN_CARD = {
  name: '地精',
  cr: '1/4',
  ac: 15,
  hpExpr: '2d6',
  attackBonus: 4,
  damageExpr: '1d6+2',
  notes: '会跑',
};

let dir: string;
let layout: DataLayout;
let app: FastifyInstance;
let roomId: string;
let sessionId: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bv-cards-'));
  layout = createDataLayout(dir);
  app = Fastify({ logger: false });
  registerMonsterRoutes(app, { layout });
  registerPcCardRoutes(app, { layout });
  // 从桌上存卡要先能声明 PC，所以把声明路由也挂上
  registerPcRoutes(app, { layout, adminToken: undefined });
  await app.ready();

  const room = await createRoom(layout, {
    name: '测试房',
    memberLimit: 4,
    hostName: 'Host',
  } as never);
  roomId = room.id;
  const session = await createSession(layout, roomId, {
    moduleId: 'lost-mine-of-phandelver-5e',
    settings: SETTINGS as never,
    initState: undefined,
    rulebook: 'dnd5e',
  } as never);
  sessionId = session.id;
  const rf = await readRoomFile(layout, roomId);
  await saveRoomFile(layout, { ...rf!, activeSessionId: sessionId });
});

afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true });
});

describe('怪物卡路由', () => {
  it('建卡 → 列表 → 读回 → 删卡', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/monster-cards',
      payload: GOBLIN_CARD,
    });
    expect(created.statusCode).toBe(201);
    const card = created.json() as { id: string; name: string; ac: number };
    expect(card.name).toBe('地精');
    expect(card.ac).toBe(15);

    const list = await app.inject({ method: 'GET', url: '/monster-cards' });
    expect((list.json() as unknown[]).length).toBe(1);

    const read = await app.inject({ method: 'GET', url: `/monster-cards/${card.id}` });
    expect(read.statusCode).toBe(200);

    const del = await app.inject({ method: 'DELETE', url: `/monster-cards/${card.id}` });
    expect(del.statusCode).toBe(204);
    const gone = await app.inject({ method: 'GET', url: `/monster-cards/${card.id}` });
    expect(gone.statusCode).toBe(404);
  });

  it('字段非法时 400 并说明原因', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/monster-cards',
      payload: { ...GOBLIN_CARD, ac: 99 },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message.length).toBeGreaterThan(0);
  });

  it('放桌：按 hpExpr 掷出实际血量并写入状态板', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/monster-cards',
      payload: GOBLIN_CARD,
    });
    const card = created.json() as { id: string };

    const placed = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/monsters`,
      payload: { cardId: card.id, count: 2 },
    });
    expect(placed.statusCode).toBe(201);
    const body = placed.json() as {
      added: Array<{ id: string; hp: { max: number; current: number } }>;
      stateBoard: { monsters: Record<string, unknown> };
    };
    expect(body.added).toHaveLength(2);
    for (const m of body.added) {
      expect(m.hp.max).toBeGreaterThanOrEqual(2);
      expect(m.hp.current).toBe(m.hp.max);
    }
    expect(Object.keys(body.stateBoard.monsters)).toHaveLength(2);
  });

  it('未开团时放桌被拒', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/monster-cards',
      payload: GOBLIN_CARD,
    });
    const card = created.json() as { id: string };
    const rf = await readRoomFile(layout, roomId);
    await saveRoomFile(layout, { ...rf!, activeSessionId: null });
    const res = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/monsters`,
      payload: { cardId: card.id },
    });
    expect(res.statusCode).toBe(400);
  });

  it('卡不存在时放桌 404', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/monsters`,
      payload: { cardId: 'nope' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('清场：怪物从状态板移除', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/monster-cards',
      payload: GOBLIN_CARD,
    });
    const card = created.json() as { id: string };
    await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/monsters`,
      payload: { cardId: card.id, count: 1 },
    });
    const cleared = await app.inject({ method: 'DELETE', url: `/rooms/${roomId}/monsters` });
    expect(cleared.statusCode).toBe(204);
    const board = await readStateBoard(layout, roomId, sessionId);
    expect(Object.keys(board.monsters ?? {})).toHaveLength(0);
  });
});

describe('人物卡路由', () => {
  let memberId: string;

  beforeEach(async () => {
    const member = await addMember(layout, roomId, { name: '甲', role: 'player' } as never);
    memberId = (member as { id: string }).id;
  });

  it('存卡 → 列表 → 读回 → 载入到成员', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/pc-cards',
      payload: { sheet: { ...SHEET, hp: { max: 28, current: 5 } } },
    });
    expect(created.statusCode).toBe(201);
    const card = created.json() as { id: string; sheet: { hp: { current: number; max: number } } };
    // 存卡时 HP 归满（卡是模板不是存档）
    expect(card.sheet.hp.current).toBe(card.sheet.hp.max);

    const list = await app.inject({ method: 'GET', url: '/pc-cards' });
    expect((list.json() as unknown[]).length).toBe(1);

    const loaded = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/pcs/${memberId}/load-from-card`,
      payload: { cardId: card.id },
    });
    expect(loaded.statusCode).toBe(201);
    expect((loaded.json() as { sheet: { playerName: string } }).sheet.playerName).toBe(
      '阿尔德里克',
    );
  });

  it('从桌上存卡（直接拿成员当前角色）', async () => {
    await app.inject({
      method: 'PUT',
      url: `/rooms/${roomId}/pcs/${memberId}`,
      payload: { sheet: SHEET },
    });
    const saved = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/pcs/${memberId}/save-to-card`,
      payload: { name: '老兵' },
    });
    expect(saved.statusCode).toBe(201);
    expect((saved.json() as { name: string }).name).toBe('老兵');
  });

  it('成员未声明角色时从桌上存卡 404', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/pcs/${memberId}/save-to-card`,
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });

  it('载入不存在的卡 404；成员不存在 400', async () => {
    const noCard = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/pcs/${memberId}/load-from-card`,
      payload: { cardId: 'ghost' },
    });
    expect(noCard.statusCode).toBe(404);

    const noMember = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/pcs/ghost/load-from-card`,
      payload: { cardId: 'x' },
    });
    expect(noMember.statusCode).toBe(400);
  });

  it('删卡', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/pc-cards',
      payload: { sheet: SHEET },
    });
    const card = created.json() as { id: string };
    const del = await app.inject({ method: 'DELETE', url: `/pc-cards/${card.id}` });
    expect(del.statusCode).toBe(204);
    const gone = await app.inject({ method: 'GET', url: `/pc-cards/${card.id}` });
    expect(gone.statusCode).toBe(404);
  });
});
