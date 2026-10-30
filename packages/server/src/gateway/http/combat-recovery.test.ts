import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ConditionState,
  DeathSaveState,
  Dnd5eSheet,
  PCSheet,
  SessionSettings,
} from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../../adapters/storage/layout.js';
import { createRoom, readRoomFile, saveRoomFile } from '../../domain/session/rooms.js';
import { createSession } from '../../domain/session/sessions.js';
import { readStateBoard, saveStateBoard } from '../../domain/stateboard/board.js';
import { createServer } from '../../index.js';

/**
 * 稳定恢复接口（M21，T-M21-04）：`POST /rooms/:roomId/combat/recover-stable`。
 *
 * 装配走真实组装根（`createServer` + `app.inject`）——本路由要读房间/会话/状态板，
 * 且掷骰要落审计，只有真实数据目录才能把这条链路测完整。
 *
 * 用例对着工单验收：正常 → 200 且 hours∈1..4、HP=1、死亡豁免清零；其余校验拒绝都 400。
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

/** 5e 卡：默认 0 血、已稳定（正常恢复的起点）；over 可改关键字段用于异常用例 */
function dnd5eSheet(over: { hpCurrent?: number; deathSaves?: DeathSaveState } = {}): Dnd5eSheet {
  return {
    rulebook: 'dnd5e',
    playerName: '测试员',
    occupation: '',
    abilities: { str: 14, dex: 12, con: 12, int: 10, wis: 10, cha: 8 },
    proficiencyBonus: 2,
    ac: 14,
    hp: { max: 20, current: over.hpCurrent ?? 0 },
    deathSaves: over.deathSaves ?? { successes: 0, failures: 0, stable: true, dead: false },
    proficientSkills: [],
    proficientSaves: [],
  };
}

/** COC7 卡（非 5e，用于「不适用稳定恢复」的用例） */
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

/** 覆写状态板（一个 PC），供每条用例摆出自己要的起点 */
async function seedBoard(
  sheet: PCSheet,
  conditions: ConditionState[] = [],
  key = 'alice',
): Promise<void> {
  await saveStateBoard(layout, roomId, sessionId, {
    version: 0,
    pcs: { [key]: { sheet, conditions, resources: [] } },
    scene: { name: '', time: '', publicDesc: '' },
    facts: [],
    updatedAt: new Date().toISOString(),
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bv-recover-'));
  app = await createServer({ dataDir: dir, logger: false });
  await app.ready();
  layout = createDataLayout(dir);

  const room = await createRoom(layout, { name: '稳定恢复测试' });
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

function injectRecover(payload: unknown, id = roomId) {
  return app.inject({
    method: 'POST',
    url: `/rooms/${id}/combat/recover-stable`,
    payload: payload as Record<string, unknown>,
  });
}

describe('POST /rooms/:roomId/combat/recover-stable（正常结算）', () => {
  it('稳定的 0 血角色 → 200，hours 在 1..4，HP=1，死亡豁免清零、昏迷移除', async () => {
    await seedBoard(dnd5eSheet(), [{ id: 'unconscious', label: '昏迷' }]);

    const res = await injectRecover({ tokenId: 'pc:alice' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; hours: number; hp: number };
    expect(body.ok).toBe(true);
    expect(body.hp).toBe(1);
    expect(body.hours).toBeGreaterThanOrEqual(1);
    expect(body.hours).toBeLessThanOrEqual(4);

    const board = await readStateBoard(layout, roomId, sessionId);
    const pc = board.pcs['alice']!;
    expect(pc.sheet.rulebook).toBe('dnd5e');
    if (pc.sheet.rulebook !== 'dnd5e') throw new Error('卡类型断言失败');
    expect(pc.sheet.hp.current).toBe(1);
    expect(pc.sheet.deathSaves).toEqual({
      successes: 0,
      failures: 0,
      stable: false,
      dead: false,
    });
    expect(pc.conditions.some((c) => c.id === 'unconscious')).toBe(false);
  });

  it('掷出的 1d4 落进审计流水（expr=1d4，面值 1..4）', async () => {
    await seedBoard(dnd5eSheet());
    const res = await injectRecover({ tokenId: 'pc:alice' });
    expect(res.statusCode).toBe(200);

    const raw = await readFile(layout.auditDiceFile, 'utf8');
    const entries = raw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { expr: string; total: number; roomId: string });
    const recoverRoll = entries.find((e) => e.expr === '1d4' && e.roomId === roomId);
    expect(recoverRoll).toBeDefined();
    expect(recoverRoll!.total).toBeGreaterThanOrEqual(1);
    expect(recoverRoll!.total).toBeLessThanOrEqual(4);
    // 返回的 hours 就是这颗 d4 的面值
    const body = res.json() as { hours: number };
    expect(body.hours).toBe(recoverRoll!.total);
  });
});

describe('POST /rooms/:roomId/combat/recover-stable（规则校验）', () => {
  it('生命值不为 0 → 400，提示不需要恢复', async () => {
    await seedBoard(dnd5eSheet({ hpCurrent: 5 }));
    const res = await injectRecover({ tokenId: 'pc:alice' });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code: string; message: string };
    expect(body.code).toBe('E-RULE-01');
    expect(body.message).toContain('不需要');
  });

  it('伤势未稳定（stable=false）→ 400', async () => {
    await seedBoard(
      dnd5eSheet({ deathSaves: { successes: 0, failures: 1, stable: false, dead: false } }),
    );
    const res = await injectRecover({ tokenId: 'pc:alice' });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('稳定');
  });

  it('已死亡（dead=true）→ 400', async () => {
    await seedBoard(
      dnd5eSheet({ deathSaves: { successes: 0, failures: 3, stable: false, dead: true } }),
    );
    const res = await injectRecover({ tokenId: 'pc:alice' });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('死亡');
  });

  it('非 5e 卡 → 400', async () => {
    await seedBoard(coc7Sheet());
    const res = await injectRecover({ tokenId: 'pc:alice' });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('5e');
  });

  it('tokenId 不是 pc:<key> → 400', async () => {
    await seedBoard(dnd5eSheet());
    const res = await injectRecover({ tokenId: 'mon:goblin-1' });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code: string }).code).toBe('E-RULE-01');
  });

  it('缺少 tokenId → 400 且消息带字段路径', async () => {
    await seedBoard(dnd5eSheet());
    const res = await injectRecover({});
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code: string; message: string };
    expect(body.code).toBe('E-RULE-01');
    expect(body.message).toContain('tokenId');
  });

  it('状态板上没有该角色 → 400', async () => {
    await seedBoard(dnd5eSheet());
    const res = await injectRecover({ tokenId: 'pc:bob' });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('找不到');
  });
});

describe('POST /rooms/:roomId/combat/recover-stable（房间/会话）', () => {
  it('房间不存在 → 404', async () => {
    await seedBoard(dnd5eSheet());
    const res = await injectRecover({ tokenId: 'pc:alice' }, 'room_does_not_exist');
    expect(res.statusCode).toBe(404);
    expect((res.json() as { code: string }).code).toBe('E-ROOM-01');
  });

  it('房间尚未开团（无 activeSessionId）→ 400', async () => {
    const bare = await createRoom(layout, { name: '未开团' });
    const res = await injectRecover({ tokenId: 'pc:alice' }, bare.id);
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code: string }).code).toBe('E-RULE-01');
  });

  it('activeSessionId 指向不存在的会话 → 404', async () => {
    const orphan = await createRoom(layout, { name: '坏会话' });
    const file = await readRoomFile(layout, orphan.id);
    await saveRoomFile(layout, { ...file!, activeSessionId: 'ses_missing' });
    const res = await injectRecover({ tokenId: 'pc:alice' }, orphan.id);
    expect(res.statusCode).toBe(404);
    expect((res.json() as { code: string }).code).toBe('E-ROOM-01');
  });
});
