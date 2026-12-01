import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Dnd5eSheet, PCSheet, SessionSettings, StateBoardPc } from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../../adapters/storage/layout.js';
import { clearDnd2024Cache } from '../../domain/dnd2024/library.js';
import { clearSpellCache } from '../../domain/dnd2024/spells.js';
import { createRoom } from '../../domain/session/rooms.js';
import { createSession } from '../../domain/session/sessions.js';
import { readStateBoard, saveStateBoard } from '../../domain/stateboard/board.js';
import { createServer } from '../../index.js';
import { registerLevelUpRoutes } from './level-up.js';

/**
 * 升级写路径（M25 / P0-2）：`POST /rooms/:roomId/pcs/:memberId/level-up`。
 *
 * 装配走真实组装根（`createServer` + `app.inject`）：本路由要读房间/会话/状态板，
 * 还要读 `data/dnd2024` 的规则数据，只有真实数据目录才能把这条链路测完整。
 *
 * 数值正确性由 `domain/dnd2024/level-up.test.ts` 用真实规则数据钉；这里测
 * **写板**（真的落盘）、**拒绝分支**（跳级/降级/越界/非 5e/无职业/非 Host）
 * 与**不误伤**（状态板上别的字段别的 PC 都不动）。
 */

const EX_DIR = join(process.cwd(), 'examples', 'dnd2024');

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

const ADMIN_TOKEN = 'test-admin-token';

let dir: string;
let app: FastifyInstance;
let layout: DataLayout;
let roomId: string;
let sessionId: string;

/** 把 `examples/dnd2024` 的规则数据搬进临时数据目录（职业 + 升级表 + 法术位表） */
async function seedRules(root: string): Promise<void> {
  const target = join(root, 'dnd2024');
  await mkdir(join(target, 'classes'), { recursive: true });
  const classDir = join(EX_DIR, 'classes');
  for (const f of await readdir(classDir)) {
    if (f.endsWith('.json')) await copyFile(join(classDir, f), join(target, 'classes', f));
  }
  await copyFile(join(EX_DIR, 'progression.json'), join(target, 'progression.json'));
  await copyFile(join(EX_DIR, 'spell-slots.json'), join(target, 'spell-slots.json'));
}

/** 法师 1 级（CON 14 → 每级 +6：固定 4 + 2） */
function wizardSheet(over: Partial<Dnd5eSheet> = {}): Dnd5eSheet {
  return {
    rulebook: 'dnd5e',
    playerName: '测试法师',
    occupation: '高等精灵 · 法师 1',
    abilities: { str: 8, dex: 14, con: 14, int: 16, wis: 12, cha: 10 },
    proficiencyBonus: 2,
    ac: 12,
    hp: { max: 8, current: 8 },
    level: 1,
    classId: 'wizard',
    proficientSkills: [],
    proficientSaves: [],
    ...over,
  };
}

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

/** 覆写状态板（一个 PC） */
async function seedBoard(pc: StateBoardPc, key = 'alice'): Promise<void> {
  await saveStateBoard(layout, roomId, sessionId, {
    version: 0,
    pcs: { [key]: pc },
    scene: { name: '', time: '', publicDesc: '' },
    facts: [],
    updatedAt: new Date().toISOString(),
  });
}

/** 升级前的默认板：法师 + 已花掉的一环法术位（0/2） */
function seedWizard(over: {
  sheet?: Partial<Dnd5eSheet>;
  resources?: StateBoardPc['resources'];
}): Promise<void> {
  return seedBoard({
    sheet: wizardSheet(over.sheet),
    conditions: [],
    resources: over.resources ?? [{ name: '一环法术位', current: 0, max: 2, resetOn: 'long_rest' }],
  });
}

async function boardPc(key = 'alice'): Promise<StateBoardPc> {
  const board = await readStateBoard(layout, roomId, sessionId);
  const pc = board.pcs[key];
  if (!pc) throw new Error('状态板上找不到该角色');
  return pc;
}

function injectLevelUp(
  payload: unknown,
  opts: { room?: string; headers?: Record<string, string> } = {},
) {
  return app.inject({
    method: 'POST',
    url: `/rooms/${opts.room ?? roomId}/pcs/alice/level-up`,
    payload: payload as Record<string, unknown>,
    ...(opts.headers ? { headers: opts.headers } : {}),
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bv-levelup-'));
  await seedRules(dir);
  clearDnd2024Cache();
  clearSpellCache();
  app = await createServer({ dataDir: dir, logger: false });
  await app.ready();
  layout = createDataLayout(dir);

  const room = await createRoom(layout, { name: '升级测试' });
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
  clearDnd2024Cache();
  clearSpellCache();
});

describe('POST /rooms/:roomId/pcs/:memberId/level-up（正常升级）', () => {
  it('法师 1→2：level/PB/HP 落盘，法术位重建并回满', async () => {
    await seedWizard({});

    const res = await injectLevelUp({});
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ok: boolean;
      fromLevel: number;
      toLevel: number;
      pb: { from: number; to: number };
      hp: { maxFrom: number; maxTo: number; current: number; gained: number };
      slots: Array<{ name: string; current: number; max: number }>;
      summary: string;
    };
    expect(body.ok).toBe(true);
    expect(body.fromLevel).toBe(1);
    expect(body.toLevel).toBe(2);
    expect(body.hp).toMatchObject({ maxFrom: 8, maxTo: 14, gained: 6, current: 14 });
    expect(body.pb).toEqual({ from: 2, to: 2 });
    expect(body.slots).toEqual([{ name: '一环法术位', current: 3, max: 3, resetOn: 'long_rest' }]);
    expect(body.summary).toContain('升到 2 级');

    // 真的改了卡（不是只回一句漂亮话）
    const pc = await boardPc();
    if (pc.sheet.rulebook !== 'dnd5e') throw new Error('卡类型断言失败');
    expect(pc.sheet.level).toBe(2);
    expect(pc.sheet.proficiencyBonus).toBe(2);
    expect(pc.sheet.hp).toEqual({ max: 14, current: 14 });
    expect(pc.resources).toEqual([
      { name: '一环法术位', current: 3, max: 3, resetOn: 'long_rest' },
    ]);
  });

  it('5→6 级：熟练加值不变（+3），但等级与 HP 照升', async () => {
    await seedWizard({ sheet: { level: 5, proficiencyBonus: 3, hp: { max: 32, current: 20 } } });

    const res = await injectLevelUp({});
    expect(res.statusCode).toBe(200);
    expect((res.json() as { pb: unknown }).pb).toEqual({ from: 3, to: 3 });

    const pc = await boardPc();
    if (pc.sheet.rulebook !== 'dnd5e') throw new Error('卡类型断言失败');
    expect(pc.sheet.level).toBe(6);
    expect(pc.sheet.hp.max).toBe(38);
    // 升级回血 6 点：20 → 26
    expect(pc.sheet.hp.current).toBe(26);
  });

  it('9→10 级：熟练 +4', async () => {
    await seedWizard({ sheet: { level: 9, proficiencyBonus: 4, hp: { max: 56, current: 56 } } });
    const res = await injectLevelUp({});
    expect(res.statusCode).toBe(200);
    expect((res.json() as { pb: { to: number } }).pb.to).toBe(4);
    const pc = await boardPc();
    if (pc.sheet.rulebook !== 'dnd5e') throw new Error('卡类型断言失败');
    expect(pc.sheet.proficiencyBonus).toBe(4);
    expect(pc.sheet.level).toBe(10);
  });

  it('显式 toLevel = 当前 +1 与缺省等价', async () => {
    await seedWizard({});
    const res = await injectLevelUp({ toLevel: 2 });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { toLevel: number }).toLevel).toBe(2);
  });

  it('不误伤：同一名 PC 的生命骰池与上次长休时间原样保留（与休息系统共存）', async () => {
    await seedBoard({
      sheet: wizardSheet(),
      conditions: [],
      resources: [],
      hitDice: { total: 1, used: 0 },
      lastLongRestAt: '2026-10-31T00:00:00.000Z',
    });

    const res = await injectLevelUp({});
    expect(res.statusCode).toBe(200);

    const pc = await boardPc();
    // 升级多一颗生命骰（5e：每级 +1 颗），已花颗数不动
    expect(pc.hitDice).toEqual({ total: 2, used: 0 });
    expect(pc.lastLongRestAt).toBe('2026-10-31T00:00:00.000Z');
  });

  it('不误伤：状态板上别的 PC 与场景/事实都不动', async () => {
    await saveStateBoard(layout, roomId, sessionId, {
      version: 0,
      pcs: {
        alice: {
          sheet: wizardSheet(),
          conditions: [],
          resources: [],
        },
        bob: {
          sheet: wizardSheet({
            playerName: '测试战士',
            classId: 'fighter',
            hp: { max: 12, current: 5 },
          }),
          conditions: [{ label: '中毒', id: 'poisoned' }],
          resources: [{ name: '回气', current: 0, max: 1, resetOn: 'short_rest' }],
        },
      },
      scene: { name: '凡达林', time: '傍晚', publicDesc: '小镇' },
      facts: ['队伍救出了西尔达'],
      updatedAt: new Date().toISOString(),
    });

    const res = await injectLevelUp({});
    expect(res.statusCode).toBe(200);

    const board = await readStateBoard(layout, roomId, sessionId);
    expect(board.scene.name).toBe('凡达林');
    expect(board.facts).toEqual(['队伍救出了西尔达']);
    const bob = board.pcs['bob'];
    if (!bob || bob.sheet.rulebook !== 'dnd5e') throw new Error('bob 断言失败');
    expect(bob.sheet.level).toBe(1);
    expect(bob.sheet.hp).toEqual({ max: 12, current: 5 });
    expect(bob.conditions).toEqual([{ label: '中毒', id: 'poisoned' }]);
    expect(bob.resources).toEqual([{ name: '回气', current: 0, max: 1, resetOn: 'short_rest' }]);
  });

  it('非施法职业：升级不改动非法术位资源', async () => {
    await seedBoard({
      sheet: wizardSheet({ classId: 'fighter', hp: { max: 12, current: 12 } }),
      conditions: [],
      resources: [{ name: '回气', current: 0, max: 1, resetOn: 'short_rest' }],
    });

    const res = await injectLevelUp({});
    expect(res.statusCode).toBe(200);
    expect((res.json() as { slots: unknown[] }).slots).toEqual([]);
    const pc = await boardPc();
    expect(pc.resources).toEqual([{ name: '回气', current: 0, max: 1, resetOn: 'short_rest' }]);
  });
});

describe('POST /rooms/:roomId/pcs/:memberId/level-up（拒绝分支）', () => {
  it('跳级（1 → 3）→ 400，消息说明一次只能升一级', async () => {
    await seedWizard({});
    const res = await injectLevelUp({ toLevel: 3 });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code: string; message: string };
    expect(body.code).toBe('E-RULE-01');
    expect(body.message).toContain('跳级');
    // 被拒就不该有副作用
    const pc = await boardPc();
    if (pc.sheet.rulebook !== 'dnd5e') throw new Error('卡类型断言失败');
    expect(pc.sheet.level).toBe(1);
  });

  it('降级（3 → 2）→ 400', async () => {
    await seedWizard({ sheet: { level: 3, hp: { max: 20, current: 20 } } });
    const res = await injectLevelUp({ toLevel: 2 });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('降级');
  });

  it('超过 20（1 → 21）→ 400，消息带上限', async () => {
    await seedWizard({});
    const res = await injectLevelUp({ toLevel: 21 });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('20');
  });

  it('已满级（20）→ 400，消息含「满级」', async () => {
    await seedWizard({ sheet: { level: 20, proficiencyBonus: 6, hp: { max: 100, current: 100 } } });
    const res = await injectLevelUp({});
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('满级');
  });

  it('非 5e 卡（COC7）→ 400，不写板', async () => {
    await seedBoard({ sheet: coc7Sheet(), conditions: [], resources: [] });
    const res = await injectLevelUp({});
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('5e');
    const pc = await boardPc();
    expect(pc.sheet.rulebook).toBe('coc7');
  });

  it('旧存档：有 classId 但没写 level → 按 1 级升到 2 级', async () => {
    await seedWizard({ sheet: { level: undefined } });
    const res = await injectLevelUp({});
    expect(res.statusCode).toBe(200);
    expect((res.json() as { fromLevel: number }).fromLevel).toBe(1);
  });

  it('旧存档：没有 classId → 400 且给可读原因，不猜生命骰', async () => {
    await seedWizard({ sheet: { classId: undefined } });
    const res = await injectLevelUp({});
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code: string; message: string };
    expect(body.code).toBe('E-RULE-01');
    expect(body.message).toContain('classId');
    const pc = await boardPc();
    if (pc.sheet.rulebook !== 'dnd5e') throw new Error('卡类型断言失败');
    expect(pc.sheet.level).toBe(1);
  });

  it('状态板上找不到该角色 → 400', async () => {
    await seedWizard({});
    const res = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/pcs/bob/level-up`,
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('找不到');
  });

  it('toLevel 不是整数 → 400 且消息带字段路径', async () => {
    await seedWizard({});
    const res = await injectLevelUp({ toLevel: 2.5 });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code: string; message: string };
    expect(body.code).toBe('E-RULE-01');
    expect(body.message).toContain('toLevel');
  });

  it('房间不存在 → 404', async () => {
    await seedWizard({});
    const res = await injectLevelUp({}, { room: 'room_does_not_exist' });
    expect(res.statusCode).toBe(404);
    expect((res.json() as { code: string }).code).toBe('E-ROOM-01');
  });

  it('尚未开团（无 activeSessionId）→ 400', async () => {
    const bare = await createRoom(layout, { name: '未开团' });
    const res = await app.inject({
      method: 'POST',
      url: `/rooms/${bare.id}/pcs/alice/level-up`,
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code: string }).code).toBe('E-RULE-01');
  });
});

describe('POST /rooms/:roomId/pcs/:memberId/level-up（升级表缺失）', () => {
  it('data/dnd2024 没有升级表 → 404，消息可读', async () => {
    clearDnd2024Cache();
    await rm(join(dir, 'dnd2024'), { recursive: true, force: true });
    await seedWizard({});
    const res = await injectLevelUp({});
    expect(res.statusCode).toBe(404);
    const body = res.json() as { code: string; message: string };
    expect(body.code).toBe('E-RULE-01');
    expect(body.message).toContain('升级表');
  });

  it('职业数据未装载 → 404', async () => {
    clearDnd2024Cache();
    await rm(join(dir, 'dnd2024', 'classes', 'wizard.json'), { force: true });
    await seedWizard({});
    const res = await injectLevelUp({});
    expect(res.statusCode).toBe(404);
    expect((res.json() as { message: string }).message).toContain('职业数据');
  });
});

describe('POST /rooms/:roomId/pcs/:memberId/level-up（管理面门禁）', () => {
  let secured: FastifyInstance;

  beforeEach(async () => {
    await seedWizard({});
    secured = Fastify({ logger: false });
    registerLevelUpRoutes(secured, { layout, adminToken: ADMIN_TOKEN });
    await secured.ready();
  });

  afterEach(async () => {
    await secured.close();
  });

  function securedInject(headers?: Record<string, string>) {
    return secured.inject({
      method: 'POST',
      url: `/rooms/${roomId}/pcs/alice/level-up`,
      payload: {},
      ...(headers ? { headers } : {}),
    });
  }

  it('未带令牌 → 401', async () => {
    expect((await securedInject()).statusCode).toBe(401);
  });

  it('错令牌 → 401', async () => {
    expect((await securedInject({ 'X-Admin-Token': 'wrong' })).statusCode).toBe(401);
  });

  it('正确令牌 → 200，且升级落盘（非 Host 拿不到写权限）', async () => {
    const res = await securedInject({ 'X-Admin-Token': ADMIN_TOKEN });
    expect(res.statusCode).toBe(200);
    const pc = await boardPc();
    if (pc.sheet.rulebook !== 'dnd5e') throw new Error('卡类型断言失败');
    expect(pc.sheet.level).toBe(2);
  });
});
