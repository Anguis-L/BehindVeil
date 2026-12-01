import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ClassDefinitionSchema,
  ProgressionTableSchema,
  SpellSlotTableSchema,
  type ClassDefinition,
  type Dnd2024ClassId,
  type Dnd5eSheet,
  type ProgressionTable,
  type Resource,
  type SpellSlotTable,
} from '@behindveil/shared';
import { applyLevelUp, type LevelUpInput } from './level-up.js';

/**
 * 升级写路径的**纯计算**（M25 / P0-2）。
 *
 * 数值全部由表推出，所以这里用 `examples/dnd2024/` 的**真实规则数据**
 * （不是手写夹具）钉住结果：职业生命骰、固定生命值、熟练加值表、法术位表四者
 * 一旦有谁漂移，这些用例就会红。
 *
 * 路由层（写板/鉴权/持久化）在 `gateway/http/level-up.test.ts`。
 */

const ROOT = join(process.cwd(), 'examples', 'dnd2024');

function readJson<T>(rel: string): T {
  return JSON.parse(readFileSync(join(ROOT, rel), 'utf8')) as T;
}

const progression: ProgressionTable = (() => {
  const parsed = ProgressionTableSchema.safeParse(readJson('progression.json'));
  if (!parsed.success) throw new Error('升级表数据不合法');
  return parsed.data;
})();

const slotTable: SpellSlotTable = (() => {
  const parsed = SpellSlotTableSchema.safeParse(readJson('spell-slots.json'));
  if (!parsed.success) throw new Error('法术位数据不合法');
  return parsed.data;
})();

function loadClass(id: Dnd2024ClassId): ClassDefinition {
  const parsed = ClassDefinitionSchema.safeParse(readJson(join('classes', `${id}.json`)));
  if (!parsed.success) throw new Error(`职业数据不合法：${id}`);
  return parsed.data;
}

const wizard = loadClass('wizard');
const fighter = loadClass('fighter');

function sheet(over: Partial<Dnd5eSheet> = {}): Dnd5eSheet {
  return {
    rulebook: 'dnd5e',
    playerName: '测试法师',
    occupation: '',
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

/** 一环法术位（已被花掉：0/2），用来验证「升级即回满」 */
function spentSlots(): Resource[] {
  return [{ name: '一环法术位', current: 0, max: 2, resetOn: 'long_rest' }];
}

function cast(over: Partial<LevelUpInput> = {}) {
  return applyLevelUp({
    sheet: sheet(),
    resources: spentSlots(),
    cls: wizard,
    table: progression,
    slots: slotTable,
    ...over,
  });
}

describe('applyLevelUp（1→2 级：生命值/熟练/法术位）', () => {
  it('法师（d6、CON 14）升 2 级：HP 8→14（固定 4 + 体质 2）', () => {
    const out = cast();
    if (!out.ok) throw new Error(out.reason);
    expect(out.fromLevel).toBe(1);
    expect(out.toLevel).toBe(2);
    // 法师固定生命值 = floor(6/2)+1 = 4；CON 14 → +2 ⇒ 每级 +6
    expect(out.hpGained).toBe(6);
    expect(out.hpMaxFrom).toBe(8);
    expect(out.hpMaxTo).toBe(14);
    expect(out.sheet.hp).toEqual({ max: 14, current: 14 });
    expect(out.sheet.level).toBe(2);
  });

  it('熟练加值按表重算（1→2 仍是 +2），并写进 sheet', () => {
    const out = cast();
    if (!out.ok) throw new Error(out.reason);
    expect(out.pbFrom).toBe(2);
    expect(out.pbTo).toBe(2);
    expect(out.sheet.proficiencyBonus).toBe(2);
  });

  it('法术位按新等级重建：一环 2 → 3，且余额回满（旧 0/2 被替换）', () => {
    const out = cast();
    if (!out.ok) throw new Error(out.reason);
    expect(out.slots).toEqual([{ name: '一环法术位', current: 3, max: 3, resetOn: 'long_rest' }]);
    expect(out.resources).toEqual(out.slots);
    expect(out.slotsRebuilt).toBe(true);
  });

  it('新等级特性进结果（法师 2 级 = 学者）', () => {
    const out = cast();
    if (!out.ok) throw new Error(out.reason);
    expect(out.features).toContain('学者');
    expect(out.summary).toContain('学者');
  });

  it('摘要含等级、HP 与熟练三件事', () => {
    const out = cast();
    if (!out.ok) throw new Error(out.reason);
    expect(out.summary).toContain('升到 2 级');
    expect(out.summary).toContain('HP 8→14');
    expect(out.summary).toContain('熟练 +2→+2');
  });

  it('体质为负时每级至少 +1（法师 CON 1 → 调整值 -5）', () => {
    const out = cast({
      sheet: sheet({ abilities: { str: 8, dex: 14, con: 1, int: 16, wis: 12, cha: 10 } }),
    });
    if (!out.ok) throw new Error(out.reason);
    expect(out.hpGained).toBe(1);
    expect(out.hpMaxTo).toBe(9);
  });
});

describe('applyLevelUp（熟练加值边界）', () => {
  it('5→6 级：熟练 +3 不变（跨 5 级的台阶在 5 级就已经跨过）', () => {
    const out = cast({
      sheet: sheet({ level: 5, proficiencyBonus: 3, hp: { max: 32, current: 30 } }),
    });
    if (!out.ok) throw new Error(out.reason);
    expect(out.pbFrom).toBe(3);
    expect(out.pbTo).toBe(3);
    expect(out.sheet.proficiencyBonus).toBe(3);
  });

  it('9→10 级：熟练 +4', () => {
    const out = cast({
      sheet: sheet({ level: 9, proficiencyBonus: 4, hp: { max: 56, current: 56 } }),
    });
    if (!out.ok) throw new Error(out.reason);
    expect(out.pbTo).toBe(4);
    expect(out.sheet.proficiencyBonus).toBe(4);
  });

  it('8→9 级：熟练 +3 → +4（台阶真的会动）', () => {
    const out = cast({
      sheet: sheet({ level: 8, proficiencyBonus: 3, hp: { max: 50, current: 50 } }),
    });
    if (!out.ok) throw new Error(out.reason);
    expect(out.pbFrom).toBe(3);
    expect(out.pbTo).toBe(4);
  });

  it('升级回血不会超过新上限（当前血多于旧上限的异常卡也收敛）', () => {
    const out = cast({ sheet: sheet({ hp: { max: 8, current: 99 } }) });
    if (!out.ok) throw new Error(out.reason);
    expect(out.sheet.hp).toEqual({ max: 14, current: 14 });
  });
});

describe('applyLevelUp（拒绝跳级/降级/越界）', () => {
  it('跳级被拒（1 → 3）', () => {
    const out = cast({ toLevel: 3 });
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('不该成功');
    expect(out.reason).toContain('跳级');
  });

  it('降级被拒（3 → 2）', () => {
    const out = cast({ sheet: sheet({ level: 3 }), toLevel: 2 });
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('不该成功');
    expect(out.reason).toContain('降级');
  });

  it('原地不动（3 → 3）也按降级拒绝', () => {
    const out = cast({ sheet: sheet({ level: 3 }), toLevel: 3 });
    expect(out.ok).toBe(false);
  });

  it('超过 20 被拒（1 → 21）', () => {
    const out = cast({ toLevel: 21 });
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('不该成功');
    expect(out.reason).toContain('20');
  });

  it('已满级（20）拒绝，且缺省 toLevel 不会造出 21 级', () => {
    const out = cast({ sheet: sheet({ level: 20 }) });
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('不该成功');
    expect(out.reason).toContain('满级');
  });

  it('level 字段缺失按 1 级处理（旧卡零迁移）', () => {
    const out = cast({ sheet: sheet({ level: undefined }) });
    if (!out.ok) throw new Error(out.reason);
    expect(out.fromLevel).toBe(1);
    expect(out.toLevel).toBe(2);
  });
});

describe('applyLevelUp（法术位重建的边界）', () => {
  it('非施法职业：等级与 HP 照升，resources 原样保留（含非法术位资源）', () => {
    const out = applyLevelUp({
      sheet: sheet({ classId: 'fighter', hp: { max: 12, current: 12 } }),
      resources: [{ name: '回气', current: 0, max: 1, resetOn: 'short_rest' }],
      cls: fighter,
      table: progression,
      slots: slotTable,
    });
    if (!out.ok) throw new Error(out.reason);
    expect(out.toLevel).toBe(2);
    expect(out.hpGained).toBe(8); // 战士固定 6 + CON 2
    expect(out.resources).toEqual([{ name: '回气', current: 0, max: 1, resetOn: 'short_rest' }]);
    expect(out.slots).toEqual([]);
    expect(out.slotsRebuilt).toBe(false);
  });

  it('施法职业：重建时只替换法术位条目，其它资源留下且顺序稳定', () => {
    const ammo: Resource = { name: '箭矢', current: 12, max: 20, resetOn: 'none' };
    const out = cast({ resources: [ammo, ...spentSlots()] });
    if (!out.ok) throw new Error(out.reason);
    expect(out.resources).toEqual([ammo, ...out.slots]);
    expect(out.resources.filter((r) => r.name === '一环法术位')).toHaveLength(1);
  });

  it('法术位表未装载（slots=null）：等级照升，resources 不动、不误删', () => {
    const out = cast({ slots: null });
    if (!out.ok) throw new Error(out.reason);
    expect(out.toLevel).toBe(2);
    expect(out.resources).toEqual(spentSlots());
    expect(out.slotsRebuilt).toBe(false);
  });

  it('高环：法师 5→6 重建出 3 环位、且各环都是满的', () => {
    const out = cast({
      sheet: sheet({ level: 5, proficiencyBonus: 3, hp: { max: 32, current: 20 } }),
      resources: [
        { name: '一环法术位', current: 0, max: 4, resetOn: 'long_rest' },
        { name: '二环法术位', current: 0, max: 3, resetOn: 'long_rest' },
        { name: '三环法术位', current: 0, max: 2, resetOn: 'long_rest' },
      ],
    });
    if (!out.ok) throw new Error(out.reason);
    expect(out.slots.map((s) => `${s.name}:${s.current}/${s.max}`)).toEqual([
      '一环法术位:4/4',
      '二环法术位:3/3',
      '三环法术位:3/3',
    ]);
  });
});
