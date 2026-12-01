import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ClassDefinitionSchema,
  DND2024_CLASS_IDS,
  Dnd5eSheetSchema,
  SpellSlotTableSchema,
  type ClassDefinition,
  type Dnd5eSheet,
  type SessionSettings,
  type Spell,
  type SpellSlotTable,
} from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../../adapters/storage/layout.js';
import { clearDnd2024Cache } from './library.js';
import { clearSpellCache, loadSpellLibrary, loadSpellSlots, slotsAtLevel } from './spells.js';
import { slotResourcesFrom, spellcasterOf } from './spellcasting.js';
import { resolveCast } from '../combat/cast.js';
import { hpPatch } from '../stateboard/engine-writes.js';
import { rollDice } from '../dice/evaluator.js';
import { createCsprngRandom } from '../dice/random.js';
import { createRoom } from '../session/rooms.js';
import { createSession } from '../session/sessions.js';
import { declarePc } from '../stateboard/declare.js';
import { readStateBoard, emptyStateBoard } from '../stateboard/board.js';
import { createServer } from '../../index.js';
import type { FastifyInstance } from 'fastify';

/**
 * 职业覆盖：牧师与游荡者（M25 / P0-5）。
 *
 * 为什么这是 P0 而不是「再加两个职业」：LMoP 入门套装 5 张官方角色卡里有两张是
 * **矮人牧师**与**半身人盗贼**。在补上这两个 id 之前，`classId: 'cleric'` 会被
 * `Dnd5eSheetSchema` 直接拒掉——40% 的官方卡连存都存不进去；而牧师即使存进去也
 * 拿不到法术位与法术列表（数据侧 cleric 归属 0 条）。
 *
 * 本文件钉三件事：
 * 1. **契约**：enum 含 cleric/rogue，卡能存；
 * 2. **数据**：职业表 / 法术位表 / 法术归属齐全（数值对回原文，用 `examples/dnd2024` 真实数据）；
 * 3. **链路**：开团后牧师真的拿到法术位、能选到疗伤术、治疗量能落到 HP 上。
 *
 * 边界（有意为之）：游荡者本体不施法——诡术师子职才是 1/3 施法者，子职施法不在
 * 本轮范围。所以 rogue 有职业数据、**没有**法术位表与职业法术列表，`spellcasterOf`
 * 对它必须给出可读拒绝理由。
 */

const ROOT = join(process.cwd(), 'examples', 'dnd2024');

function readJson<T>(rel: string): T {
  return JSON.parse(readFileSync(join(ROOT, rel), 'utf8')) as T;
}

function loadClass(id: string): ClassDefinition {
  const parsed = ClassDefinitionSchema.safeParse(readJson(join('classes', `${id}.json`)));
  if (!parsed.success) throw new Error(`职业数据不合法：${id}`);
  return parsed.data;
}

const cleric = loadClass('cleric');
const rogue = loadClass('rogue');
const slotTable: SpellSlotTable = (() => {
  const parsed = SpellSlotTableSchema.safeParse(readJson('spell-slots.json'));
  if (!parsed.success) throw new Error('法术位数据不合法');
  return parsed.data;
})();
const mechanicsTotal = (readJson<{ spells: Spell[] }>('spells/mechanics.json').spells ?? []).length;

/** 官方「矮人牧师」轮廓：感知 16、1 级、CON 14 */
function clericSheet(over: Partial<Dnd5eSheet> = {}): Dnd5eSheet {
  return {
    rulebook: 'dnd5e',
    playerName: '菲欧娜·铁誓',
    occupation: '矮人 · 士兵',
    abilities: { str: 14, dex: 10, con: 14, int: 8, wis: 16, cha: 12 },
    proficiencyBonus: 2,
    ac: 18,
    hp: { max: 10, current: 10 },
    level: 1,
    classId: 'cleric',
    proficientSkills: ['医药', '宗教'],
    proficientSaves: ['wis', 'cha'],
    ...over,
  };
}

function spellOf(id: string): Spell {
  const lib = readJson<{ spells: Spell[] }>('spells/mechanics.json');
  const hit = lib.spells.find((s) => s.id === id);
  if (!hit) throw new Error(`法术不存在：${id}`);
  return hit;
}

describe('契约：enum 与角色卡（P0-5 的直接复现钉）', () => {
  it('DND2024_CLASS_IDS 含 cleric 与 rogue，且仍是 8 个', () => {
    expect(DND2024_CLASS_IDS).toContain('cleric');
    expect(DND2024_CLASS_IDS).toContain('rogue');
    expect([...DND2024_CLASS_IDS]).toHaveLength(8);
  });

  it('classId: cleric / rogue 的角色卡能通过 schema（补之前被直接拒）', () => {
    expect(Dnd5eSheetSchema.safeParse(clericSheet()).success).toBe(true);
    expect(Dnd5eSheetSchema.safeParse(clericSheet({ classId: 'rogue' })).success).toBe(true);
  });

  it('未收录的职业仍然被拒（没有放松校验）', () => {
    const bad = Dnd5eSheetSchema.safeParse({ ...clericSheet(), classId: 'barbarian' });
    expect(bad.success).toBe(false);
  });
});

describe('职业数据：牧师 / 游荡者', () => {
  it('牧师：d8、感知与魅力豁免、感知施法、20 级特性表', () => {
    expect(cleric.hitDie).toBe(8);
    expect(cleric.savingThrows).toBe('感知与魅力');
    expect(cleric.spellcasting).toEqual({ ability: '感知' });
    expect(cleric.levels).toHaveLength(20);
    expect(cleric.levels.map((r) => r.level)).toEqual([...Array(20)].map((_, i) => i + 1));
    expect(cleric.levels[0]?.features).toEqual(['施法', '圣职']);
  });

  it('牧师：资源列按「职业特性之后、只收数值」——1 级没有引导神力，2 级才出现', () => {
    // 牧师表列序：引导神力｜戏法｜准备法术｜一环…九环；1 级引导神力印「—」→ 跳过
    expect(cleric.levels[0]?.resources).toEqual([3, 4, 2]); // 戏法 3、准备 4、一环 2
    expect(cleric.levels[1]?.resources).toEqual([2, 3, 5, 3]); // 引导神力 2 …
    expect(cleric.levels[19]?.resources).toEqual([4, 5, 22, 4, 3, 3, 3, 3, 2, 2, 1, 1]);
    expect(cleric.resourceLabels[0]).toBe('引导神力');
  });

  it('游荡者：d8、敏捷与智力豁免、本体不施法', () => {
    expect(rogue.hitDie).toBe(8);
    expect(rogue.savingThrows).toBe('敏捷与智力');
    expect(rogue.spellcasting).toBeUndefined();
    expect(rogue.levels).toHaveLength(20);
    expect(rogue.levels[0]?.features).toContain('偷袭');
    // 偷袭骰（1d6…10d6）是骰不是计数：按既有口径并入特性，不进 resources
    expect(rogue.levels[0]?.features).toContain('1d6');
    expect(rogue.levels[19]?.features).toContain('10d6');
    expect(rogue.levels.every((r) => r.resources.length === 0)).toBe(true);
  });
});

describe('法术位表', () => {
  it('牧师：20 行，1 级一个一环位，20 级 4/3/3/3/3/2/2/1/1', () => {
    const rows = slotTable.classes.cleric;
    expect(rows).toHaveLength(20);
    expect(rows?.[0]).toMatchObject({
      level: 1,
      cantrips: 3,
      prepared: 4,
      slots: [2, 0, 0, 0, 0, 0, 0, 0, 0],
    });
    expect(rows?.[19]).toMatchObject({
      level: 20,
      cantrips: 5,
      prepared: 22,
      slots: [4, 3, 3, 3, 3, 2, 2, 1, 1],
    });
  });

  it('牧师与法师同为全施法者：20 级逐级法术位全等（原文两条表本就相同）', () => {
    for (let level = 1; level <= 20; level += 1) {
      for (let ring = 1; ring <= 9; ring += 1) {
        expect(slotsAtLevel(slotTable, 'cleric', level, ring)).toBe(
          slotsAtLevel(slotTable, 'wizard', level, ring),
        );
      }
    }
  });

  it('游荡者没有法术位（本体不施法）→ 铺不出任何位', () => {
    expect(slotResourcesFrom(slotTable, 'rogue', 5)).toEqual([]);
    expect(slotResourcesFrom(slotTable, 'cleric', 1)).toEqual([
      { name: '一环法术位', current: 2, max: 2, resetOn: 'long_rest' },
    ]);
  });
});

describe('法术归属', () => {
  const spells = readJson<{ spells: Spell[] }>('spells/mechanics.json').spells;
  const clericSpells = spells.filter((s) => s.classes.includes('cleric'));

  it('391 条总数不变（只是补归属，不是加法术）', () => {
    expect(spells).toHaveLength(391);
    expect(mechanicsTotal).toBe(391);
  });

  it('cleric 归属非空，且与职业法术列表页面口径一致（117 条）', () => {
    expect(clericSpells.length).toBe(117);
  });

  it('牧师标志性法术都在 cleric 归属里', () => {
    for (const id of [
      'cure-wounds',
      'healing-word',
      'bless',
      'guidance',
      'guiding-bolt',
      'shield-of-faith',
      'sacred-flame',
      'spiritual-weapon',
      'spirit-guardians',
    ]) {
      const spell = spells.find((s) => s.id === id);
      expect(spell, `法术缺失：${id}`).toBeDefined();
      expect(spell?.classes, `${id} 缺 cleric 归属`).toContain('cleric');
    }
  });

  it('存在只属于牧师的法术（不是「顺手加个 id」）', () => {
    const onlyCleric = spells.filter((s) => s.classes.length === 1 && s.classes[0] === 'cleric');
    expect(onlyCleric.length).toBeGreaterThan(0);
  });

  it('其他职业的归属没被这次改动带偏（抽查火球术仍是法师/术士的）', () => {
    const fireball = spells.find((s) => s.id === 'fireball');
    expect(fireball?.classes).toContain('wizard');
    expect(fireball?.classes).not.toContain('cleric');
  });
});

describe('施法者画像（感知牧师可用 / 游荡者如实拒绝）', () => {
  it('牧师：施法属性感知，等级取卡上的', () => {
    const r = spellcasterOf(clericSheet({ level: 3, proficiencyBonus: 2 }), cleric);
    if (!r.ok) throw new Error(r.reason);
    expect(r.profile.ability).toBe('wis');
    expect(r.profile.spellcastingMod).toBe(3); // 感知 16
    expect(r.profile.characterLevel).toBe(3);
  });

  it('游荡者：明确拒绝并说明「不是施法职业」，不静默算成 0', () => {
    const r = spellcasterOf(clericSheet({ classId: 'rogue' }), rogue);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('不该成功');
    expect(r.reason).toContain('施法');
  });
});

describe('端到端：官方矮人牧师开团 → 有法术位 → 能选疗伤术 → 治疗落 HP', () => {
  it('真实法术数据 + 牧师画像：疗伤术产出 2d8 治疗量', () => {
    const r = spellcasterOf(clericSheet(), cleric);
    if (!r.ok) throw new Error(r.reason);
    const cast = resolveCast({
      spell: spellOf('cure-wounds'),
      caster: {
        spellcastingMod: r.profile.spellcastingMod,
        proficiencyBonus: r.profile.proficiencyBonus,
        conditions: [],
        characterLevel: r.profile.characterLevel,
      },
      casterTokenId: 'pc:alice',
      slotLevel: 1,
      targets: [{ tokenId: 'pc:bob', name: '受术者', ac: 12, conditions: [] }],
    });
    expect(cast.blocked).toBeUndefined();
    expect(cast.targets[0]?.healing?.expr).toBe('2d8');
  });

  it('治疗量用 CSPRNG 掷出并落板：HP 从 4 涨上去', () => {
    const roll = rollDice('2d8', { random: createCsprngRandom() });
    const board = emptyStateBoard();
    board.pcs['bob'] = {
      sheet: clericSheet({ hp: { max: 10, current: 4 } }),
      conditions: [],
      resources: [],
    };
    const patched = hpPatch(board, 'bob', 'heal', roll);
    if (!patched.ok) throw new Error('落板失败');
    const pc = patched.patch.pcs?.['bob'];
    if (pc?.sheet.rulebook !== 'dnd5e') throw new Error('卡类型断言失败');
    expect(roll.total).toBeGreaterThanOrEqual(2);
    // 治疗不会超过上限（hpPatch 的口径），10 就是这张卡的上限
    expect(pc.sheet.hp.current).toBe(Math.min(10, 4 + roll.total));
    expect(pc.sheet.hp.current).toBeGreaterThan(4);
  });
});

// ---- 真实组装根：开团后牧师真的拿到法术位、接口真的能列出牧师法术 ----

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

const EX_DIR = join(process.cwd(), 'examples', 'dnd2024');

describe('端到端（真实服务）：牧师开团与法术接口', () => {
  let dir: string;
  let app: FastifyInstance;
  let layout: DataLayout;
  let roomId: string;

  async function seedRules(root: string): Promise<void> {
    const target = join(root, 'dnd2024');
    await mkdir(join(target, 'classes'), { recursive: true });
    for (const f of await readdir(join(EX_DIR, 'classes'))) {
      if (f.endsWith('.json'))
        await copyFile(join(EX_DIR, 'classes', f), join(target, 'classes', f));
    }
    await mkdir(join(target, 'spells'), { recursive: true });
    for (const f of await readdir(join(EX_DIR, 'spells'))) {
      if (f.endsWith('.json')) await copyFile(join(EX_DIR, 'spells', f), join(target, 'spells', f));
    }
    await copyFile(join(EX_DIR, 'progression.json'), join(target, 'progression.json'));
    await copyFile(join(EX_DIR, 'spell-slots.json'), join(target, 'spell-slots.json'));
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bv-cleric-'));
    await seedRules(dir);
    clearDnd2024Cache();
    clearSpellCache();
    app = await createServer({ dataDir: dir, logger: false });
    await app.ready();
    layout = createDataLayout(dir);

    const room = await createRoom(layout, { name: '牧师测试' });
    roomId = room.id;
  });

  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
    clearDnd2024Cache();
    clearSpellCache();
  });

  it('开团：牧师的法术位被铺进状态板（1 级 = 一个一环位 2/2）', async () => {
    await declarePc(layout, roomId, 'm_cleric', { sheet: clericSheet(), source: 'manual' });
    const session = await createSession(layout, roomId, {
      moduleId: 'test-module',
      settings: SETTINGS,
      rulebook: 'dnd5e',
    });

    const board = await readStateBoard(layout, roomId, session.id);
    const pc = board.pcs['m_cleric'];
    expect(pc).toBeDefined();
    if (pc?.sheet.rulebook !== 'dnd5e') throw new Error('卡类型断言失败');
    expect(pc.sheet.classId).toBe('cleric');
    expect(pc.resources).toEqual([
      { name: '一环法术位', current: 2, max: 2, resetOn: 'long_rest' },
    ]);
  });

  it('法术接口：按职业过滤能列出牧师法术（含疗伤术）', async () => {
    const res = await app.inject({ method: 'GET', url: '/dnd2024/spells?classId=cleric' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { total: number; spells: Array<{ id: string }> };
    expect(body.total).toBe(117);
    expect(body.spells.map((s) => s.id)).toContain('cure-wounds');

    // 游荡者不是施法者：查到的是空集而不是报错，也不该混进牧师法术
    const rogueRes = await app.inject({ method: 'GET', url: '/dnd2024/spells?classId=rogue' });
    expect(rogueRes.statusCode).toBe(200);
    expect((rogueRes.json() as { total: number }).total).toBe(0);
  });

  it('职业法术表：牧师 200 且 117 条；游荡者 404（不是施法者）', async () => {
    const okRes = await app.inject({ method: 'GET', url: '/dnd2024/classes/cleric/spells' });
    expect(okRes.statusCode).toBe(200);
    const body = okRes.json() as { classId: string; total: number };
    expect(body.classId).toBe('cleric');
    expect(body.total).toBe(117);

    const noRes = await app.inject({ method: 'GET', url: '/dnd2024/classes/rogue/spells' });
    expect(noRes.statusCode).toBe(404);
    expect((noRes.json() as { message: string }).message).toContain('施法');
  });

  it('规则辅助：牧师的升级建议可用（不再 404）', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/dnd2024/level-up/advice',
      payload: {
        build: { classId: 'cleric', level: 1 },
        abilities: { str: 14, dex: 10, con: 14, int: 8, wis: 16, cha: 12 },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { plan: { classId: string; toLevel: number } };
    expect(body.plan.classId).toBe('cleric');
    expect(body.plan.toLevel).toBe(2);
  });

  it('法术库加载器：牧师位表与法术库都从 data/ 读到（不是测试夹具）', async () => {
    const table = await loadSpellSlots(layout);
    expect(table?.classes.cleric).toHaveLength(20);
    const library = await loadSpellLibrary(layout);
    expect(library?.spells.filter((s) => s.classes.includes('cleric')).length).toBe(117);
  });
});
