import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createDataLayout } from '../../adapters/storage/layout.js';
import { clearDnd2024Cache } from '../../domain/dnd2024/library.js';
import { registerDnd2024Routes } from './dnd2024.js';

/**
 * 5e 2024 规则接口（M16）。
 *
 * 这些接口把「规则算数」暴露给前端与调试工具：职业数据、升级建议、战斗建议。
 * 测试重点：数据缺失时给出可读的 404 而不是崩；建议接口必须带理由；
 * 战斗建议必须来自状态板真实数字。
 */

const EX_DIR = join(
  process.cwd(),
  'packages',
  'server',
  'src',
  'gateway',
  'http',
  '..',
  '..',
  '..',
  '..',
  '..',
  'examples',
  'dnd2024',
);

let dir: string;
let app: FastifyInstance;

async function seedData(root: string): Promise<void> {
  const target = join(root, 'dnd2024');
  await mkdir(join(target, 'classes'), { recursive: true });
  const classDir = join(EX_DIR, 'classes');
  const files = await readdir(classDir);
  for (const f of files) {
    if (f.endsWith('.json')) await copyFile(join(classDir, f), join(target, 'classes', f));
  }
  await copyFile(join(EX_DIR, 'progression.json'), join(target, 'progression.json'));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bv-dnd2024-'));
  await seedData(dir);
  clearDnd2024Cache();
  app = Fastify({ logger: false });
  registerDnd2024Routes(app, { layout: createDataLayout(dir) });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true });
  clearDnd2024Cache();
});

describe('职业数据接口', () => {
  it('列表返回六职业，含生命骰与施法信息', async () => {
    const res = await app.inject({ method: 'GET', url: '/dnd2024/classes' });
    expect(res.statusCode).toBe(200);
    const list = res.json() as Array<{
      id: string;
      name: string;
      hitDie: number;
      spellcasting: unknown;
    }>;
    expect(list).toHaveLength(6);
    const fighter = list.find((c) => c.id === 'fighter');
    expect(fighter?.hitDie).toBe(10);
    expect(fighter?.spellcasting).toBeNull();
    const wizard = list.find((c) => c.id === 'wizard');
    expect(wizard?.spellcasting).toEqual({ ability: '智力' });
  });

  it('单个职业返回 20 级特性表', async () => {
    const res = await app.inject({ method: 'GET', url: '/dnd2024/classes/fighter' });
    expect(res.statusCode).toBe(200);
    const cls = res.json() as { levels: Array<{ level: number; pb: number }> };
    expect(cls.levels).toHaveLength(20);
    expect(cls.levels[0]?.level).toBe(1);
    expect(cls.levels[4]?.pb).toBe(3);
  });

  it('未知职业 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/dnd2024/classes/barbarian' });
    expect(res.statusCode).toBe(404);
  });

  it('升级表接口返回 XP 阈值', async () => {
    const res = await app.inject({ method: 'GET', url: '/dnd2024/progression' });
    expect(res.statusCode).toBe(200);
    const t = res.json() as { xpThresholds: Array<{ level: number; xp: number }> };
    expect(t.xpThresholds).toHaveLength(20);
    expect(t.xpThresholds[1]?.xp).toBe(300);
  });
});

describe('升级建议接口', () => {
  it('返回确定值 + 推荐（含理由）', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/dnd2024/level-up/advice',
      payload: {
        build: { classId: 'fighter', level: 3, xp: 900 },
        abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      plan: { toLevel: number; grantsAbilityScoreIncrease: boolean; recommendedHpGain: number };
      abilitySuggestions: Array<{ ability: string; reason: string }>;
      suggestions: Array<{ kind: string; reason: string }>;
      headline: string;
      derived: { maxHp: number; pb: number };
    };
    expect(body.plan.toLevel).toBe(4);
    expect(body.plan.grantsAbilityScoreIncrease).toBe(true);
    expect(body.abilitySuggestions[0]?.ability).toBe('str');
    expect(body.abilitySuggestions[0]?.reason.length).toBeGreaterThan(0);
    expect(body.suggestions.length).toBeGreaterThan(0);
    // 4 级战士：HP = 10+2 + 3×(6+2) = 36
    expect(body.derived.maxHp).toBe(36);
    expect(body.derived.pb).toBe(2);
  });

  it('满级时拒绝', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/dnd2024/level-up/advice',
      payload: {
        build: { classId: 'fighter', level: 20, xp: 355000 },
        abilities: { str: 20, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('请求体不合法时 400 且理由可读', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/dnd2024/level-up/advice',
      payload: { build: { classId: 'nope', level: 3 }, abilities: {} },
    });
    expect(res.statusCode).toBe(400);
    expect(String((res.json() as { message?: string }).message ?? '')).toContain('classId');
  });

  it('纯数值计划接口不含建议', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/dnd2024/level-up/plan',
      payload: { classId: 'wizard', level: 1, con: 14 },
    });
    expect(res.statusCode).toBe(200);
    const plan = res.json() as { toLevel: number; fixedHpGain: number; recommendedHpGain: number };
    expect(plan.toLevel).toBe(2);
    expect(plan.fixedHpGain).toBe(4);
    expect(plan.recommendedHpGain).toBe(6);
  });
});

describe('数据缺失时的降级', () => {
  it('没有数据目录：列表返回空数组而不是崩', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'bv-dnd2024-empty-'));
    clearDnd2024Cache();
    const bare = Fastify({ logger: false });
    registerDnd2024Routes(bare, { layout: createDataLayout(empty) });
    await bare.ready();
    const res = await bare.inject({ method: 'GET', url: '/dnd2024/classes' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
    const single = await bare.inject({ method: 'GET', url: '/dnd2024/classes/fighter' });
    expect(single.statusCode).toBe(404);
    await bare.close();
    await rm(empty, { recursive: true, force: true });
    clearDnd2024Cache();
  });
});

describe('战斗建议的名册兜底（中途加入的玩家）', () => {
  it('状态板里没有该 PC、但房间名册有声明时，仍能给出建议', async () => {
    const { createRoom } = await import('../../domain/session/rooms.js');
    const { declarePc, readRoomRoster } = await import('../../domain/stateboard/declare.js');
    const { saveStateBoard } = await import('../../domain/stateboard/board.js');
    const { createSession } = await import('../../domain/session/sessions.js');
    const layout = createDataLayout(dir);

    const room = await createRoom(layout, {
      name: '名册兜底',
      memberLimit: 4,
      hostName: 'Host',
      defaultSessionSettings: undefined,
    } as never);
    const session = await createSession(layout, room.id, {
      moduleId: 'lost-mine-of-phandelver-5e',
      settings: {
        provider: 'openai-compat',
        model: 'x',
        temperature: 0.7,
        maxHistoryMessages: 40,
        worldBookBudgetTokens: 2000,
        scanDepth: 4,
        contextWindowTokens: 32768,
        outputReserveTokens: 2048,
      },
      initState: undefined,
      rulebook: 'dnd5e',
    } as never);
    await saveStateBoard(layout, room.id, session.id, {
      version: 1,
      pcs: {},
      scene: { name: '小路', time: '', publicDesc: '' },
      facts: [],
      monsters: {
        'goblin-1': {
          id: 'goblin-1',
          name: '地精',
          ac: 15,
          hp: { max: 7, current: 3 },
          attackBonus: 4,
        },
      },
      updatedAt: '2026-10-28T00:00:00.000Z',
    });
    // 只写名册，不写状态板
    await declarePc(layout, room.id, 'm-late', {
      sheet: {
        rulebook: 'dnd5e',
        playerName: '迟到者',
        occupation: '',
        abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
        proficiencyBonus: 2,
        ac: 16,
        hp: { max: 28, current: 20 },
        proficientSkills: [],
        proficientSaves: [],
        classId: 'fighter',
        level: 3,
      },
      source: 'manual',
    });
    // 房间要指向当前会话
    const { readRoomFile, saveRoomFile } = await import('../../domain/session/rooms.js');
    const rf = await readRoomFile(layout, room.id);
    await saveRoomFile(layout, { ...rf!, activeSessionId: session.id });

    const res = await app.inject({
      method: 'POST',
      url: '/rooms/' + room.id + '/combat/advice',
      payload: { pcKey: 'm-late' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      assessment: { danger: string; focusTarget: string | null };
      suggestions: unknown[];
    };
    expect(body.assessment.focusTarget).toBe('goblin-1');
    expect(body.suggestions.length).toBeGreaterThan(0);
    expect((await readRoomRoster(layout, room.id)).pcs['m-late']).toBeDefined();
  });
});
