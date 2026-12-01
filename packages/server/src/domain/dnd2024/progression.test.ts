import { describe, expect, it } from 'vitest';
import type { ClassDefinition, ProgressionTable } from '@behindveil/shared';
import {
  abilityModifier,
  featuresAtLevel,
  levelForXp,
  maxHpAtLevel,
  planLevelUp,
  proficiencyBonus,
  xpForLevel,
  xpToNextLevel,
} from './progression.js';

/**
 * 升级计算（M16）。
 *
 * 这些数字错了会直接破坏角色平衡（HP 多算一级、PB 提前升级），所以每条都对着
 * 2024 PHB 的等级表与固定生命值表验证。
 */

const table: ProgressionTable = {
  source: 'test',
  xpThresholds: [
    { level: 1, xp: 0, pb: 2 },
    { level: 2, xp: 300, pb: 2 },
    { level: 3, xp: 900, pb: 2 },
    { level: 4, xp: 2700, pb: 2 },
    { level: 5, xp: 6500, pb: 3 },
    { level: 6, xp: 14000, pb: 3 },
    { level: 7, xp: 23000, pb: 3 },
    { level: 8, xp: 34000, pb: 3 },
    { level: 9, xp: 48000, pb: 4 },
    { level: 10, xp: 64000, pb: 4 },
    { level: 11, xp: 85000, pb: 4 },
    { level: 12, xp: 100000, pb: 4 },
    { level: 13, xp: 120000, pb: 5 },
    { level: 14, xp: 140000, pb: 5 },
    { level: 15, xp: 165000, pb: 5 },
    { level: 16, xp: 195000, pb: 5 },
    { level: 17, xp: 225000, pb: 6 },
    { level: 18, xp: 265000, pb: 6 },
    { level: 19, xp: 305000, pb: 6 },
    { level: 20, xp: 355000, pb: 6 },
  ],
  fixedHpPerLevel: { fighter: 6, wizard: 4, bard: 5 },
  abilityNames: ['str', 'dex', 'con', 'int', 'wis', 'cha'],
  abilityLabels: { str: '力量' },
};

function cls(id: 'fighter' | 'wizard', hitDie: number): ClassDefinition {
  return {
    id,
    name: id === 'fighter' ? '战士' : '法师',
    primaryAbility: '',
    hitDie,
    savingThrows: '',
    skillProficiencies: '',
    armorTraining: '',
    weaponProficiencies: '',
    levels: Array.from({ length: 20 }, (_, i) => ({
      level: i + 1,
      pb: i + 1 <= 4 ? 2 : i + 1 <= 8 ? 3 : i + 1 <= 12 ? 4 : i + 1 <= 16 ? 5 : 6,
      features:
        i + 1 === 1
          ? ['战斗风格']
          : i + 1 === 2
            ? ['动作如潮（一次）']
            : i + 1 === 4
              ? ['属性值提升']
              : [],
      resources: [],
    })),
    resourceLabels: [],
    source: 'test',
  };
}

describe('abilityModifier', () => {
  it('10 为 0，8 为 -1，20 为 +5', () => {
    expect(abilityModifier(10)).toBe(0);
    expect(abilityModifier(8)).toBe(-1);
    expect(abilityModifier(20)).toBe(5);
  });

  it('奇数向下取整（2024 规则：15 → +2）', () => {
    expect(abilityModifier(15)).toBe(2);
    expect(abilityModifier(11)).toBe(0);
    expect(abilityModifier(9)).toBe(-1);
  });
});

describe('等级与经验', () => {
  it('XP 恰好等于阈值即升级', () => {
    expect(levelForXp(0, table)).toBe(1);
    expect(levelForXp(299, table)).toBe(1);
    expect(levelForXp(300, table)).toBe(2);
    expect(levelForXp(899, table)).toBe(2);
    expect(levelForXp(900, table)).toBe(3);
  });

  it('满级封顶 20', () => {
    expect(levelForXp(999999, table)).toBe(20);
  });

  it('xpForLevel 越界钳到 1..20', () => {
    expect(xpForLevel(0, table)).toBe(0);
    expect(xpForLevel(99, table)).toBe(355000);
  });

  it('下一级所需 XP', () => {
    expect(xpToNextLevel(1, table)).toBe(300);
    expect(xpToNextLevel(4, table)).toBe(3800); // 6500-2700
    expect(xpToNextLevel(20, table)).toBeNull();
  });
});

describe('熟练加值', () => {
  it('1–4 级 +2，5–8 +3，9–12 +4，13–16 +5，17–20 +6', () => {
    for (const [lv, pb] of [
      [1, 2],
      [4, 2],
      [5, 3],
      [8, 3],
      [9, 4],
      [12, 4],
      [13, 5],
      [16, 5],
      [17, 6],
      [20, 6],
    ] as const) {
      expect(proficiencyBonus(lv, table), `level ${lv}`).toBe(pb);
    }
  });
});

describe('生命值上限', () => {
  it('1 级 = 生命骰 + 体质调整', () => {
    expect(maxHpAtLevel(cls('fighter', 10), table, 1, 2)).toBe(12);
  });

  it('之后每级 = 固定值 + 体质调整（战士 d10 → 固定 6）', () => {
    // 1 级 12，2/3 级各 +8 → 28
    expect(maxHpAtLevel(cls('fighter', 10), table, 3, 2)).toBe(28);
  });

  it('法师固定值低（d6 → 4）', () => {
    expect(maxHpAtLevel(cls('wizard', 6), table, 1, 1)).toBe(7);
    expect(maxHpAtLevel(cls('wizard', 6), table, 3, 1)).toBe(17);
  });

  it('体质为负时每级至少 +1（不会倒扣）', () => {
    // con -2（体质 7）：固定 6-2=4，但 1 级 10-2=8
    expect(maxHpAtLevel(cls('fighter', 10), table, 2, -2)).toBe(12);
    // 极端：con -5 时每级仍 +1
    const weird = maxHpAtLevel(cls('wizard', 6), table, 3, -5);
    expect(weird).toBeGreaterThan(0);
  });
});

describe('planLevelUp', () => {
  it('1 → 2：给出新特性、PB、生命值增量', () => {
    const plan = planLevelUp(cls('fighter', 10), table, 1, 2);
    expect(plan.fromLevel).toBe(1);
    expect(plan.toLevel).toBe(2);
    expect(plan.features).toEqual(['动作如潮（一次）']);
    expect(plan.pb).toBe(2);
    expect(plan.fixedHpGain).toBe(6);
    expect(plan.recommendedHpGain).toBe(8);
    expect(plan.grantsAbilityScoreIncrease).toBe(false);
  });

  it('3 → 4 识别属性值提升', () => {
    const plan = planLevelUp(cls('fighter', 10), table, 3, 2);
    expect(plan.grantsAbilityScoreIncrease).toBe(true);
  });

  it('到了 5 级 PB 变 3', () => {
    expect(planLevelUp(cls('fighter', 10), table, 4, 2).pb).toBe(3);
  });

  it('19 → 20 正常；20 级时 fromLevel 钳在 19（不越界）', () => {
    expect(planLevelUp(cls('fighter', 10), table, 19, 2).toLevel).toBe(20);
    expect(planLevelUp(cls('fighter', 10), table, 20, 2).fromLevel).toBe(19);
  });

  it('特性查询越界返回空数组', () => {
    expect(featuresAtLevel(cls('fighter', 10), 0)).toEqual([]);
    expect(featuresAtLevel(cls('fighter', 10), 99)).toEqual([]);
  });
});
