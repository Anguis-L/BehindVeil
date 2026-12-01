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
  const subDir = join(EX_DIR, 'subclasses');
  try {
    await mkdir(join(target, 'subclasses'), { recursive: true });
    for (const f of await readdir(subDir)) {
      if (f.endsWith('.json')) await copyFile(join(subDir, f), join(target, 'subclasses', f));
    }
  } catch {
    // 没有子职数据也不该让其它用例失败
  }
  const spellDir = join(EX_DIR, 'spells');
  try {
    await mkdir(join(target, 'spells'), { recursive: true });
    for (const f of await readdir(spellDir)) {
      if (f.endsWith('.json')) await copyFile(join(spellDir, f), join(target, 'spells', f));
    }
  } catch {
    // 没有法术表也不该让其它用例失败
  }
  // 法术位表（M24）：放在 dnd2024/ 根下，不在 spells/ 里
  try {
    await copyFile(join(EX_DIR, 'spell-slots.json'), join(target, 'spell-slots.json'));
  } catch {
    // 没有法术位表同样不该让用例失败
  }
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
  it('列表返回八职业（M25 补牧师/游荡者），含生命骰与施法信息', async () => {
    const res = await app.inject({ method: 'GET', url: '/dnd2024/classes' });
    expect(res.statusCode).toBe(200);
    const list = res.json() as Array<{
      id: string;
      name: string;
      hitDie: number;
      spellcasting: unknown;
    }>;
    // 八职业：六原始 + 牧师 + 游荡者（LMoP 官方预生成角色需要后两个）
    expect(list).toHaveLength(8);
    const fighter = list.find((c) => c.id === 'fighter');
    expect(fighter?.hitDie).toBe(10);
    expect(fighter?.spellcasting).toBeNull();
    const wizard = list.find((c) => c.id === 'wizard');
    expect(wizard?.spellcasting).toEqual({ ability: '智力' });
    const cleric = list.find((c) => c.id === 'cleric');
    expect(cleric?.hitDie).toBe(8);
    expect(cleric?.spellcasting).toEqual({ ability: '感知' });
    const rogue = list.find((c) => c.id === 'rogue');
    expect(rogue?.hitDie).toBe(8);
    // 游荡者本体不施法（诡术师子职才施法，不在本轮范围）
    expect(rogue?.spellcasting).toBeNull();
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

describe('法术机制库（M24）', () => {
  it('返回 391 条法术的完整机制字段', async () => {
    const res = await app.inject({ method: 'GET', url: '/dnd2024/spells' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      total: number;
      spells: Array<{
        id: string;
        name: string;
        level: number;
        resolution: string;
        classes: string[];
      }>;
    };
    expect(body.total).toBe(391);
    // 抽查一条：火球术的三环/塑能/save 都在
    const fireball = body.spells.find((s) => s.id === 'fireball');
    expect(fireball?.level).toBe(3);
    expect(fireball?.resolution).toBe('save');
    expect(fireball?.classes).toContain('wizard');
  });

  it('按职业过滤：法师能看到火球术，吟游诗人看不到', async () => {
    const wizard = await app.inject({ method: 'GET', url: '/dnd2024/spells?classId=wizard' });
    expect(wizard.statusCode).toBe(200);
    const wizardBody = wizard.json() as { total: number; spells: Array<{ id: string }> };
    expect(wizardBody.spells.some((s) => s.id === 'fireball')).toBe(true);

    const bard = await app.inject({ method: 'GET', url: '/dnd2024/spells?classId=bard' });
    const bardBody = bard.json() as { spells: Array<{ id: string }> };
    expect(bardBody.spells.some((s) => s.id === 'fireball')).toBe(false);
  });

  it('按环阶过滤', async () => {
    const res = await app.inject({ method: 'GET', url: '/dnd2024/spells?level=0' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { total: number; spells: Array<{ level: number }> };
    expect(body.total).toBeGreaterThan(20);
    expect(body.spells.every((s) => s.level === 0)).toBe(true);
  });

  it('非法环阶 400、未知职业 404（不静默返回空表）', async () => {
    const badLevel = await app.inject({ method: 'GET', url: '/dnd2024/spells?level=99' });
    expect(badLevel.statusCode).toBe(400);
    const badClass = await app.inject({ method: 'GET', url: '/dnd2024/spells?classId=nope' });
    expect(badClass.statusCode).toBe(404);
  });
});

describe('法术表与法术推荐', () => {
  it('法师法术表返回 213 个法术与环阶分布', async () => {
    const res = await app.inject({ method: 'GET', url: '/dnd2024/classes/wizard/spells' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      total: number;
      byLevel: Array<{ level: number; count: number }>;
      spells: Array<{ level: number; name: string; school: string }>;
    };
    expect(body.total).toBe(213);
    const lv1 = body.byLevel.find((b) => b.level === 1);
    expect(lv1?.count).toBeGreaterThan(20);
    // 抽取一条确认字段完整
    const sample = body.spells.find((s) => s.level === 0);
    expect(sample?.name.length).toBeGreaterThan(0);
    expect(sample?.school.length).toBeGreaterThan(0);
  });

  it('战系职业查法术表 404（不是施法者）', async () => {
    const res = await app.inject({ method: 'GET', url: '/dnd2024/classes/fighter/spells' });
    expect(res.statusCode).toBe(404);
  });

  it('法师升级建议里出现具体法术名与理由', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/dnd2024/level-up/advice',
      payload: {
        build: { classId: 'wizard', level: 2, xp: 300 },
        abilities: { str: 8, dex: 14, con: 12, int: 16, wis: 12, cha: 10 },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      suggestions: Array<{ kind: string; title: string; reason: string }>;
      derived: { maxSpellLevel: number };
    };
    const spells = body.suggestions.filter((s) => s.kind === 'spell');
    expect(spells.length).toBeGreaterThan(0);
    expect(spells[0]?.title).toContain('环');
    expect(spells[0]?.reason.length).toBeGreaterThan(8);
    expect(body.derived.maxSpellLevel).toBe(2); // 3 级法师解锁 2 环
  });

  it('圣武士 1 级不推法术，2 级开始推', async () => {
    const lv1 = await app.inject({
      method: 'POST',
      url: '/dnd2024/level-up/advice',
      payload: {
        build: { classId: 'paladin', level: 1, xp: 0 },
        abilities: { str: 16, dex: 10, con: 14, int: 8, wis: 12, cha: 16 },
      },
    });
    const b1 = lv1.json() as { derived: { maxSpellLevel: number } };
    expect(b1.derived.maxSpellLevel).toBe(1); // 升到 2 级才有一环
    const lv2 = await app.inject({
      method: 'POST',
      url: '/dnd2024/level-up/advice',
      payload: {
        build: { classId: 'paladin', level: 2, xp: 300 },
        abilities: { str: 16, dex: 10, con: 14, int: 8, wis: 12, cha: 16 },
      },
    });
    const b2 = lv2.json() as { suggestions: Array<{ kind: string }> };
    expect(b2.suggestions.some((s) => s.kind === 'spell')).toBe(true);
  });
});

describe('子职数据与选子职建议', () => {
  it('战士子职列表含 3 级选与各子职特性', async () => {
    const res = await app.inject({ method: 'GET', url: '/dnd2024/classes/fighter/subclasses' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      subclassLevel: number;
      total: number;
      subclasses: Array<{
        id: string;
        name: string;
        features: Array<{ level: number; name: string }>;
      }>;
    };
    expect(body.subclassLevel).toBe(3);
    expect(body.total).toBeGreaterThanOrEqual(4);
    const champ = body.subclasses.find((s) => s.name === '勇士');
    expect(champ).toBeDefined();
    expect(champ!.features.some((f) => f.level === 3)).toBe(true);
  });

  it('升级到 3 级时给出子职候选（含各子职特性预览）', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/dnd2024/level-up/advice',
      payload: {
        build: { classId: 'fighter', level: 2, xp: 300 },
        abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
      },
    });
    const body = res.json() as {
      suggestions: Array<{ title: string; reason: string; priority: string }>;
      derived: { subclassLevel: number };
    };
    expect(body.derived.subclassLevel).toBe(3);
    const pick = body.suggestions.find((s) => s.title.includes('选子职'));
    expect(pick).toBeDefined();
    expect(pick?.priority).toBe('high');
    expect(pick?.reason.length).toBeGreaterThan(20);
  });

  it('已选子职后不再催选，改为提示该级子职特性', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/dnd2024/level-up/advice',
      payload: {
        build: { classId: 'fighter', level: 6, xp: 14000, subclass: 'champion' },
        abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
      },
    });
    const body = res.json() as { suggestions: Array<{ title: string }> };
    expect(body.suggestions.some((s) => s.title.includes('选子职'))).toBe(false);
    expect(body.suggestions.some((s) => s.title.includes('勇士'))).toBe(true);
  });
});
