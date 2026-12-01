import { describe, expect, it } from 'vitest';
import type {
  ClassDefinition,
  Dnd5eSheet,
  Resource,
  Spell,
  SpellSlotTable,
} from '@behindveil/shared';
import {
  bestSlotLevelFor,
  describeSpellcaster,
  expectedSlotsAt,
  slotBalanceOf,
  slotResourcesFrom,
  spellcasterOf,
  spellcastingAbilityOf,
} from './spellcasting.js';

/**
 * 施法者画像（M24）。
 *
 * 这条链每一步都可能断（卡没填职业、职业数据缺失、职业不施法、资源没记），
 * 每处断都必须给出**玩家看得懂**的原因，而不是静默算成 0。
 */

const cls = (over: Partial<ClassDefinition> = {}): ClassDefinition => ({
  id: 'wizard',
  name: '法师',
  primaryAbility: '智力',
  hitDie: 6,
  savingThrows: '智力与感知',
  skillProficiencies: '',
  armorTraining: '无',
  weaponProficiencies: '简易武器',
  spellcasting: { ability: '智力' },
  levels: Array.from({ length: 20 }, (_, i) => ({
    level: i + 1,
    pb: Math.min(6, 2 + Math.floor(i / 4)),
    features: [],
    resources: [],
  })),
  resourceLabels: [],
  source: '',
  ...over,
});

const sheet = (over: Partial<Dnd5eSheet> = {}): Dnd5eSheet => ({
  rulebook: 'dnd5e',
  playerName: '阿尔德里克',
  occupation: '',
  abilities: { str: 10, dex: 14, con: 12, int: 16, wis: 10, cha: 8 },
  proficiencyBonus: 3,
  ac: 14,
  hp: { max: 24, current: 24 },
  proficientSkills: [],
  proficientSaves: [],
  classId: 'wizard',
  level: 5,
  ...over,
});

describe('spellcastingAbilityOf', () => {
  it('中文属性串映射到六维键', () => {
    expect(spellcastingAbilityOf(cls({ spellcasting: { ability: '智力' } }))).toBe('int');
    expect(spellcastingAbilityOf(cls({ spellcasting: { ability: '感知' } }))).toBe('wis');
    expect(spellcastingAbilityOf(cls({ spellcasting: { ability: '魅力' } }))).toBe('cha');
  });

  it('非施法职业（无 spellcasting 字段）→ undefined', () => {
    expect(spellcastingAbilityOf(cls({ spellcasting: undefined }))).toBeUndefined();
  });

  it('空串 → undefined', () => {
    expect(spellcastingAbilityOf(cls({ spellcasting: { ability: '' } }))).toBeUndefined();
  });

  it('认不出的属性串 → undefined（不瞎猜）', () => {
    expect(spellcastingAbilityOf(cls({ spellcasting: { ability: '幸运' } }))).toBeUndefined();
  });

  it('双属性表述取第一个认出来的', () => {
    expect(spellcastingAbilityOf(cls({ spellcasting: { ability: '智力或感知' } }))).toBe('int');
  });

  it('职业数据缺失 → undefined', () => {
    expect(spellcastingAbilityOf(undefined)).toBeUndefined();
  });
});

describe('spellcasterOf', () => {
  it('正常路径：智力 16 → 调整值 +3，熟练 +3，5 级', () => {
    const r = spellcasterOf(sheet(), cls());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.profile.ability).toBe('int');
      expect(r.profile.spellcastingMod).toBe(3);
      expect(r.profile.proficiencyBonus).toBe(3);
      expect(r.profile.characterLevel).toBe(5);
    }
  });

  it('卡没填 classId → 给出可读原因（不静默算 0）', () => {
    const r = spellcasterOf(sheet({ classId: undefined }), cls());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('没有填职业');
  });

  it('职业数据缺失 → 给出可读原因', () => {
    const r = spellcasterOf(sheet(), undefined);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('找不到职业数据');
  });

  it('非施法职业 → 给出可读原因', () => {
    const fighter = cls({ id: 'fighter', name: '战士', spellcasting: undefined });
    const r = spellcasterOf(sheet({ classId: 'fighter' }), fighter);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('不是施法职业');
  });

  it('非 5e 卡 → 拒绝', () => {
    // 用一个假对象绕过类型（真实场景是 coc7 卡进到这里）
    const r = spellcasterOf({ ...sheet(), rulebook: 'coc7' } as unknown as Dnd5eSheet, cls());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('5e 角色卡');
  });

  it('等级缺省按 1 级（戏法强化不因缺字段而爆掉）', () => {
    const r = spellcasterOf(sheet({ level: undefined }), cls());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.profile.characterLevel).toBe(1);
  });

  it('负调整值照算（体质 8 → -1）', () => {
    const r = spellcasterOf(
      sheet({ abilities: { str: 10, dex: 14, con: 12, int: 8, wis: 10, cha: 8 } }),
      cls(),
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.profile.spellcastingMod).toBe(-1);
  });
});

describe('slotBalanceOf', () => {
  const resources: Resource[] = [
    { name: '一环法术位', current: 3, max: 4, resetOn: 'long_rest' },
    { name: '二环法术位', current: 0, max: 3, resetOn: 'long_rest' },
  ];

  it('读到余额与上限', () => {
    expect(slotBalanceOf(resources, 1)).toEqual({ current: 3, max: 4 });
    expect(slotBalanceOf(resources, 2)).toEqual({ current: 0, max: 3 });
  });

  it('没有该环资源 → 0/0（不按规则表编造）', () => {
    expect(slotBalanceOf(resources, 3)).toEqual({ current: 0, max: 0 });
    expect(slotBalanceOf([], 1)).toEqual({ current: 0, max: 0 });
  });

  it('戏法（0 环）没有资源名 → 0/0', () => {
    expect(slotBalanceOf(resources, 0)).toEqual({ current: 0, max: 0 });
  });
});

describe('bestSlotLevelFor', () => {
  const fireball: Spell = {
    id: 'fireball',
    name: '火球术',
    enName: 'Fireball',
    level: 3,
    school: '塑能',
    classes: ['sorcerer', 'wizard'],
    castingTime: { kind: 'action', text: '动作' },
    range: { kind: 'ranged', ft: 150, text: '150 尺' },
    components: { v: true, s: true, m: true },
    duration: { concentration: false, text: '立即' },
    ritual: false,
    resolution: 'save',
    save: { ability: 'dex', halfOnSuccess: true },
    damage: { expr: '8d6', type: 'fire', upcastPerLevel: '1d6' },
    targeting: 'point',
    reviewed: true,
  };

  it('戏法恒为 0（不耗位）', () => {
    const fireBolt: Spell = { ...fireball, level: 0, resolution: 'attack' };
    expect(bestSlotLevelFor(fireBolt, [])).toBe(0);
  });

  it('取有余额的最高环阶（升环优先）', () => {
    const resources: Resource[] = [
      { name: '三环法术位', current: 1, max: 2, resetOn: 'long_rest' },
      { name: '五环法术位', current: 1, max: 1, resetOn: 'long_rest' },
    ];
    expect(bestSlotLevelFor(fireball, resources)).toBe(5);
  });

  it('高环为空时退回有余额的低环', () => {
    const resources: Resource[] = [
      { name: '三环法术位', current: 1, max: 2, resetOn: 'long_rest' },
      { name: '五环法术位', current: 0, max: 1, resetOn: 'long_rest' },
    ];
    expect(bestSlotLevelFor(fireball, resources)).toBe(3);
  });

  it('全部为空时返回法术自身环阶（让后续校验给出「位不够」的可读原因）', () => {
    const resources: Resource[] = [
      { name: '三环法术位', current: 0, max: 2, resetOn: 'long_rest' },
    ];
    expect(bestSlotLevelFor(fireball, resources)).toBe(3);
  });

  it('不把低环位当成能施高环法术（只看 >= spell.level）', () => {
    const resources: Resource[] = [
      { name: '一环法术位', current: 4, max: 4, resetOn: 'long_rest' },
    ];
    expect(bestSlotLevelFor(fireball, resources)).toBe(3);
  });
});

describe('expectedSlotsAt', () => {
  const table: SpellSlotTable = {
    source: 'test',
    generatedAt: '',
    classes: {
      wizard: [
        { level: 1, cantrips: 3, prepared: 4, slots: [2, 0, 0, 0, 0, 0, 0, 0, 0] },
        { level: 5, cantrips: 4, prepared: 9, slots: [4, 3, 2, 0, 0, 0, 0, 0, 0] },
      ],
    },
  };

  it('按规则书表回答「规则允许几个」', () => {
    expect(expectedSlotsAt(table, 'wizard', 1, 1)).toBe(2);
    expect(expectedSlotsAt(table, 'wizard', 5, 3)).toBe(2);
    expect(expectedSlotsAt(table, 'wizard', 5, 1)).toBe(4);
  });

  it('该环没有位 → 0', () => {
    expect(expectedSlotsAt(table, 'wizard', 1, 2)).toBe(0);
  });

  it('表缺失 → 0（不崩）', () => {
    expect(expectedSlotsAt(null, 'wizard', 5, 3)).toBe(0);
  });

  it('非施法职业 / 未收录等级 → 0', () => {
    expect(expectedSlotsAt(table, 'fighter', 5, 1)).toBe(0);
    expect(expectedSlotsAt(table, 'wizard', 10, 1)).toBe(0);
  });
});

describe('slotResourcesFrom', () => {
  const table: SpellSlotTable = {
    source: 'test',
    generatedAt: '',
    classes: {
      wizard: [{ level: 5, cantrips: 4, prepared: 9, slots: [4, 3, 2, 0, 0, 0, 0, 0, 0] }],
    },
  };

  it('把规则表铺成 resources，只保留有位数的环', () => {
    const resources = slotResourcesFrom(table, 'wizard', 5);
    expect(resources).toHaveLength(3);
    expect(resources[0]).toEqual({ name: '一环法术位', current: 4, max: 4, resetOn: 'long_rest' });
    expect(resources[1]).toEqual({ name: '二环法术位', current: 3, max: 3, resetOn: 'long_rest' });
    expect(resources[2]).toEqual({ name: '三环法术位', current: 2, max: 2, resetOn: 'long_rest' });
  });

  it('长休恢复的标签写对（服务端不自动重置）', () => {
    expect(slotResourcesFrom(table, 'wizard', 5).every((r) => r.resetOn === 'long_rest')).toBe(
      true,
    );
  });

  it('表缺失 → 空数组', () => {
    expect(slotResourcesFrom(null, 'wizard', 5)).toEqual([]);
  });
});

describe('describeSpellcaster', () => {
  it('正调整值带加号', () => {
    const text = describeSpellcaster({
      ability: 'int',
      spellcastingMod: 3,
      proficiencyBonus: 3,
      characterLevel: 5,
    });
    expect(text).toContain('智力');
    expect(text).toContain('+3');
  });

  it('负调整值不带加号', () => {
    const text = describeSpellcaster({
      ability: 'cha',
      spellcastingMod: -1,
      proficiencyBonus: 2,
      characterLevel: 1,
    });
    expect(text).toContain('魅力');
    expect(text).toContain('-1');
  });
});
