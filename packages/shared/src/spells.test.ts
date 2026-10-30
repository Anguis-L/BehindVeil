import { describe, expect, it } from 'vitest';
import {
  concentrationDc,
  spellAttackBonus,
  spellSaveDc,
  cantripDamageExpr,
  upcastDamageExpr,
  canCastAtLevel,
  spellSlotLevelFor,
  targetingOf,
  SPELL_SLOT_RESOURCE_NAMES,
  type Spell,
} from '@behindveil/shared';

/**
 * 法术契约的纯函数测试（M24）。
 *
 * 数值全部来自规则书原文，逐条钉住：
 * - 法术豁免 DC = 8 + 施法属性调整值 + 熟练加值
 * - 法术攻击加值 = 施法属性调整值 + 熟练加值
 * - 维持专注的体质豁免 DC = max(10, floor(伤害/2))，**上限 30**
 * - 戏法强化按**角色总等级** 5/11/17 三档
 */

const fireBolt = (): Spell => ({
  id: 'fire-bolt',
  name: '火焰箭',
  enName: 'Fire Bolt',
  level: 0,
  school: '塑能',
  classes: ['sorcerer', 'wizard'],
  castingTime: { kind: 'action', text: '动作' },
  range: { kind: 'ranged', ft: 120, text: '120尺' },
  components: { v: true, s: true, m: false },
  duration: { concentration: false, text: '立即' },
  ritual: false,
  resolution: 'attack',
  attackKind: 'ranged',
  damage: {
    expr: '1d10',
    type: 'fire',
    cantrip: { '5': '2d10', '11': '3d10', '17': '4d10' },
  },
  targeting: 'creature',
  reviewed: true,
});

describe('规则书公式', () => {
  it('法术豁免 DC = 8 + 施法属性调整值 + 熟练加值', () => {
    // 智力 16（+3）、5 级（熟练 +3）→ 8 + 3 + 3 = 14
    expect(spellSaveDc(3, 3)).toBe(14);
    // 智力 20（+5）、17 级（熟练 +6）→ 8 + 5 + 6 = 19
    expect(spellSaveDc(5, 6)).toBe(19);
    // 负调整值也照算：体质 8（-1）、1 级（+2）→ 9
    expect(spellSaveDc(-1, 2)).toBe(9);
  });

  it('法术攻击加值 = 施法属性调整值 + 熟练加值', () => {
    expect(spellAttackBonus(3, 3)).toBe(6);
    expect(spellAttackBonus(5, 6)).toBe(11);
    expect(spellAttackBonus(-1, 2)).toBe(1);
  });
});

describe('专注豁免 DC（规则书：max(10, 伤害一半)，上限 30）', () => {
  it('小伤害走 10 的下限', () => {
    expect(concentrationDc(0)).toBe(10);
    expect(concentrationDc(1)).toBe(10);
    expect(concentrationDc(19)).toBe(10);
    // 20 的一半是 10，与下限相等
    expect(concentrationDc(20)).toBe(10);
  });

  it('伤害一半超过 10 时按一半（向下取整）', () => {
    expect(concentrationDc(22)).toBe(11);
    expect(concentrationDc(30)).toBe(15);
    // 奇数向下取整：31 → 15
    expect(concentrationDc(31)).toBe(15);
  });

  it('上限 30 —— 规则书原文「DC至高为30」', () => {
    expect(concentrationDc(60)).toBe(30);
    expect(concentrationDc(61)).toBe(30);
    expect(concentrationDc(200)).toBe(30);
    // 恰好到顶：59 → floor(29.5) = 29，60 → 30
    expect(concentrationDc(59)).toBe(29);
  });

  it('负数伤害按 0 处理（防御性，不该发生）', () => {
    expect(concentrationDc(-5)).toBe(10);
  });
});

describe('戏法强化（按角色总等级 5/11/17）', () => {
  const dmg = fireBolt().damage!;

  it('各档取不超过当前等级的最高档', () => {
    expect(cantripDamageExpr(dmg, 1)).toBe('1d10');
    expect(cantripDamageExpr(dmg, 4)).toBe('1d10');
    expect(cantripDamageExpr(dmg, 5)).toBe('2d10');
    expect(cantripDamageExpr(dmg, 10)).toBe('2d10');
    expect(cantripDamageExpr(dmg, 11)).toBe('3d10');
    expect(cantripDamageExpr(dmg, 16)).toBe('3d10');
    expect(cantripDamageExpr(dmg, 17)).toBe('4d10');
    expect(cantripDamageExpr(dmg, 20)).toBe('4d10');
  });

  it('没有强化表时永远返回基础骰式', () => {
    expect(cantripDamageExpr({ expr: '1d8', type: 'fire' }, 20)).toBe('1d8');
  });

  it('强化表缺档时退回已抽到的最高档（不退回基础值）', () => {
    const partial = { expr: '1d6', type: 'acid' as const, cantrip: { '5': '2d6' } };
    expect(cantripDamageExpr(partial, 5)).toBe('2d6');
    // 11 级档位缺失：伤害只会随等级单调上升，绝不会退回 1d6，
    // 因此按「已抽到的最高档」处理，而不是退回基础骰式。
    expect(cantripDamageExpr(partial, 11)).toBe('2d6');
    expect(cantripDamageExpr(partial, 17)).toBe('2d6');
  });
});

describe('升环施法', () => {
  it('单一骰式增量按超出的环数叠加', () => {
    // 火球术 8d6，每高一环 +1d6；三环位 → 8d6，五环位 → 10d6
    expect(upcastDamageExpr('8d6', '1d6', 3, 3)).toBe('8d6');
    expect(upcastDamageExpr('8d6', '1d6', 4, 3)).toBe('9d6');
    expect(upcastDamageExpr('8d6', '1d6', 5, 3)).toBe('10d6');
    expect(upcastDamageExpr('8d6', '1d6', 9, 3)).toBe('14d6');
  });

  it('保留基础骰式的调整值部分', () => {
    expect(upcastDamageExpr('1d4+1', '1d4', 2, 1)).toBe('2d4+1');
  });

  it('骰面不同则追加独立骰组（不合并）', () => {
    expect(upcastDamageExpr('1d8', '1d6', 3, 1)).toBe('1d8+2d6');
  });

  it('定值增量追加到调整值', () => {
    // 虚假生命：每高一环临时生命 +5
    expect(upcastDamageExpr('1d4', '5', 3, 1)).toBe('1d4+10');
  });

  it('没有增量 / 未升环时原样返回', () => {
    expect(upcastDamageExpr('8d6', undefined, 5, 3)).toBe('8d6');
    expect(upcastDamageExpr('8d6', '1d6', 3, 3)).toBe('8d6');
    // 低环（不该发生）不产生负增量
    expect(upcastDamageExpr('8d6', '1d6', 2, 3)).toBe('8d6');
  });

  it('抽不出增量的复合描述按原样处理，不瞎猜', () => {
    expect(upcastDamageExpr('2d6', undefined, 9, 1)).toBe('2d6');
  });
});

describe('targetingOf（数据缺失时的兜底口径）', () => {
  it('数据给了就直接用', () => {
    expect(targetingOf({ ...fireBolt(), targeting: 'creatures' })).toBe('creatures');
  });

  it('有 area 就是「一点」——即使 range.kind 是 self', () => {
    // 雷鸣波/燃烧之手这类：源点在自己身上，但效应是范围铺开。
    // 判成 self 会让它们「不能指定目标」，实战里直接施不出来（实测踩过）。
    const thunderwave: Spell = {
      ...fireBolt(),
      level: 1,
      range: { kind: 'self', text: '自身' },
      area: { shape: 'cube', ft: 15, originIncluded: false },
      targeting: undefined,
      resolution: 'save',
      save: { ability: 'con', halfOnSuccess: true },
    };
    expect(targetingOf(thunderwave)).toBe('point');
  });

  it('没有 area 且 range=self 才是自身', () => {
    const selfOnly: Spell = {
      ...fireBolt(),
      range: { kind: 'self', text: '自身' },
      area: undefined,
      targeting: undefined,
    };
    expect(targetingOf(selfOnly)).toBe('self');
  });

  it('其余按「一名生物」（触碰与指定距离的单体法术占绝大多数）', () => {
    const plain: Spell = { ...fireBolt(), targeting: undefined, area: undefined };
    expect(targetingOf(plain)).toBe('creature');
    const touch: Spell = { ...plain, range: { kind: 'touch', text: '触碰' } };
    expect(targetingOf(touch)).toBe('creature');
  });
});

describe('法术位记账', () => {
  it('戏法与仪式不耗位', () => {
    expect(spellSlotLevelFor(fireBolt())).toBe(0);
    const ritualSpell: Spell = {
      ...fireBolt(),
      level: 1,
      ritual: true,
      resolution: 'utility',
    };
    expect(spellSlotLevelFor(ritualSpell)).toBe(1);
    expect(spellSlotLevelFor(ritualSpell, true)).toBe(0);
    // 没有仪式版的法术，useRitual 传 true 也照常耗位（canCastAtLevel 会先拒）
    const noRitual: Spell = { ...fireBolt(), level: 1, ritual: false };
    expect(spellSlotLevelFor(noRitual, true)).toBe(1);
  });

  it('资源名约定与既有 StateBoardPc.resources 一致', () => {
    expect(SPELL_SLOT_RESOURCE_NAMES[1]).toBe('一环法术位');
    expect(SPELL_SLOT_RESOURCE_NAMES[9]).toBe('九环法术位');
    // 戏法不耗位，不该有「零环法术位」这种资源名
    expect(SPELL_SLOT_RESOURCE_NAMES[0]).toBeUndefined();
  });
});

describe('canCastAtLevel', () => {
  const level1: Spell = { ...fireBolt(), level: 1, resolution: 'utility', ritual: false };

  it('戏法任意环阶都能施（本来就不耗位）', () => {
    expect(canCastAtLevel(fireBolt(), 0).ok).toBe(true);
    expect(canCastAtLevel(fireBolt(), 9).ok).toBe(true);
  });

  it('不能用低环位施展高环法术', () => {
    const r = canCastAtLevel(level1, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('一环法术');
  });

  it('用更高环位施展合法（升环）', () => {
    expect(canCastAtLevel(level1, 1).ok).toBe(true);
    expect(canCastAtLevel(level1, 5).ok).toBe(true);
  });

  it('仪式：没有仪式版的法术不能走仪式', () => {
    const r = canCastAtLevel(level1, 1, true);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('仪式');
  });

  it('仪式：有仪式版则合法且不耗位', () => {
    const ritual: Spell = { ...level1, ritual: true };
    expect(canCastAtLevel(ritual, 1, true).ok).toBe(true);
  });

  it('超过九环直接拒', () => {
    const r = canCastAtLevel(level1, 10);
    expect(r.ok).toBe(false);
  });
});
