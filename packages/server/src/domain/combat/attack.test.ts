import { describe, expect, it } from 'vitest';
import type { ConditionState } from '@behindveil/shared';
import { applyDamageRules, critDamageExpr, planAttack } from './attack.js';

/**
 * 攻击判定与伤害结算（M19）。
 *
 * 每条都对着规则书条款：
 * - 优势/劣势同时存在 → 普通（「优劣不叠加」）
 * - 半掩体 +2 AC、四分之三 +5、全掩体打不到
 * - 远程：超常规射程劣势、超最大射程打不到、近身短打劣势
 * - 倒地：5 尺内优势、远处劣势
 * - 麻痹/昏迷：5 尺内命中自动重击
 * - 力竭：每级 -2
 * - 重击：伤害骰翻倍、调整值只加一次
 * - 伤害顺序：免疫 → 抗性（减半向下取整）→ 易伤（翻倍）→ 临时生命值
 */

const cond = (id: ConditionState['id']): ConditionState => ({ id, label: String(id) });

function base(over: Partial<Parameters<typeof planAttack>[0]> = {}) {
  return planAttack({
    attacker: { conditions: [], attackBonus: 5 },
    defender: { conditions: [], ac: 15 },
    cover: 'none',
    distanceFt: 5,
    reachFt: 5,
    ...over,
  });
}

describe('planAttack（命中判定）', () => {
  it('基础：骰式含攻击加值与 AC', () => {
    const p = base();
    expect(p.expr).toBe('1d20+5>=15');
    expect(p.mode).toBe('normal');
    expect(p.effectiveAc).toBe(15);
    expect(p.autoCritical).toBe(false);
  });

  it('负攻击加值不加多余符号', () => {
    const p = base({ attacker: { conditions: [], attackBonus: -1 } });
    expect(p.expr).toBe('1d20-1>=15');
  });

  it('零攻击加值时省略', () => {
    expect(base({ attacker: { conditions: [], attackBonus: 0 } }).expr).toBe('1d20>=15');
  });

  it('半掩体 +2 AC，四分之三 +5 AC', () => {
    expect(base({ cover: 'half' }).effectiveAc).toBe(17);
    expect(base({ cover: 'half' }).expr).toBe('1d20+5>=17');
    expect(base({ cover: 'three-quarters' }).effectiveAc).toBe(20);
  });

  it('全掩体打不到，并给出原因', () => {
    const p = base({ cover: 'total' });
    expect(p.blocked).toContain('全掩体');
  });

  it('攻击者目盲 → 劣势', () => {
    const p = base({ attacker: { conditions: [cond('blinded')], attackBonus: 5 } });
    expect(p.mode).toBe('disadvantage');
    expect(p.expr.endsWith(' dis')).toBe(true);
  });

  it('目标束缚 → 优势', () => {
    const p = base({ defender: { conditions: [cond('restrained')], ac: 15 } });
    expect(p.mode).toBe('advantage');
    expect(p.expr.endsWith(' adv')).toBe(true);
  });

  it('优势与劣势同时存在 → 普通（优劣不叠加）', () => {
    const p = base({
      attacker: { conditions: [cond('poisoned')], attackBonus: 5 },
      defender: { conditions: [cond('restrained')], ac: 15 },
    });
    expect(p.mode).toBe('normal');
    expect(p.expr).not.toContain(' adv');
    expect(p.expr).not.toContain(' dis');
  });

  it('目标倒地：5 尺内优势', () => {
    const p = base({ defender: { conditions: [cond('prone')], ac: 15 }, distanceFt: 5 });
    expect(p.mode).toBe('advantage');
  });

  it('目标倒地：远处劣势（方向相反）', () => {
    const p = base({
      defender: { conditions: [cond('prone')], ac: 15 },
      distanceFt: 30,
      ranged: { normalFt: 80, longFt: 320 },
    });
    expect(p.mode).toBe('disadvantage');
  });

  it('目标隐形 → 劣势', () => {
    expect(base({ defender: { conditions: [cond('invisible')], ac: 15 } }).mode).toBe(
      'disadvantage',
    );
  });

  it('麻痹目标 5 尺内 → 自动重击', () => {
    const p = base({ defender: { conditions: [cond('paralyzed')], ac: 15 }, distanceFt: 5 });
    expect(p.autoCritical).toBe(true);
    expect(p.mode).toBe('advantage');
  });

  it('麻痹目标但距离较远 → 不自动重击', () => {
    const p = base({
      defender: { conditions: [cond('paralyzed')], ac: 15 },
      distanceFt: 30,
      ranged: { normalFt: 80, longFt: 320 },
    });
    expect(p.autoCritical).toBe(false);
  });

  it('远程：超出常规射程 → 劣势', () => {
    const p = base({ distanceFt: 100, ranged: { normalFt: 80, longFt: 320 } });
    expect(p.mode).toBe('disadvantage');
    expect(p.rangeBand).toBe('long');
    expect(p.reasons.join()).toContain('常规射程');
  });

  it('远程：超出最大射程 → 打不到', () => {
    const p = base({ distanceFt: 400, ranged: { normalFt: 80, longFt: 320 } });
    expect(p.blocked).toContain('最大射程');
  });

  it('远程近身短打 → 劣势', () => {
    const p = base({ distanceFt: 30, ranged: { normalFt: 80, longFt: 320 }, enemyWithin5ft: true });
    expect(p.mode).toBe('disadvantage');
    expect(p.reasons.join()).toContain('近身短打');
  });

  it('力竭 3 级：攻击加值 -6', () => {
    const p = base({
      attacker: { conditions: [{ id: 'exhaustion', label: '力竭', level: 3 }], attackBonus: 5 },
    });
    expect(p.expr).toBe('1d20-1>=15');
    expect(p.reasons.join()).toContain('力竭');
  });

  it('被魅惑时不能攻击魅惑源', () => {
    const p = base({
      attacker: {
        conditions: [{ id: 'charmed', label: '魅惑', sourceTokenId: 'mon:v1' }],
        attackBonus: 5,
      },
      defender: { conditions: [{ id: 'charmed', label: 'x', sourceTokenId: 'mon:v1' }], ac: 15 },
    });
    expect(p.blocked).toContain('魅惑');
  });

  it('受擒攻击非擒抱者 → 劣势', () => {
    const p = base({ attacker: { conditions: [cond('grappled')], attackBonus: 5 } });
    expect(p.mode).toBe('disadvantage');
    expect(p.reasons.join()).toContain('受擒');
  });

  it('受擒攻击擒抱者本身 → 不吃该劣势', () => {
    const p = base({
      attacker: { conditions: [cond('grappled')], attackBonus: 5 },
      defender: { conditions: [], ac: 15, isGrappler: true },
    });
    expect(p.mode).toBe('normal');
  });

  it('掩体与状态可叠加（掩体加 AC、状态给优劣势）', () => {
    const p = base({
      defender: { conditions: [cond('restrained')], ac: 15 },
      cover: 'half',
    });
    expect(p.effectiveAc).toBe(17);
    expect(p.mode).toBe('advantage');
  });
});

describe('critDamageExpr（重击双骰）', () => {
  it('单骰翻倍，调整值只加一次', () => {
    expect(critDamageExpr('1d6+2')).toBe('2d6+2');
    expect(critDamageExpr('1d10+4')).toBe('2d10+4');
  });

  it('多骰翻倍', () => {
    expect(critDamageExpr('2d6')).toBe('4d6');
    expect(critDamageExpr('3d8-1')).toBe('6d8-1');
  });

  it('无调整值也正确', () => {
    expect(critDamageExpr('1d4')).toBe('2d4');
  });
});

describe('applyDamageRules（抗性/易伤/免疫/临时生命值）', () => {
  it('无修正时原样进入生命值', () => {
    expect(applyDamageRules({ total: 12 })).toEqual({ hpDamage: 12, tempAbsorbed: 0, steps: [] });
  });

  it('抗性减半（向下取整）', () => {
    const r = applyDamageRules({ total: 7, damageType: 'fire', resistances: ['fire'] });
    expect(r.hpDamage).toBe(3);
    expect(r.steps.join()).toContain('抗性');
  });

  it('易伤翻倍', () => {
    const r = applyDamageRules({ total: 7, damageType: 'fire', vulnerabilities: ['fire'] });
    expect(r.hpDamage).toBe(14);
  });

  it('免疫 → 0', () => {
    const r = applyDamageRules({ total: 20, damageType: 'poison', immunities: ['poison'] });
    expect(r.hpDamage).toBe(0);
    expect(r.steps.join()).toContain('免疫');
  });

  it('顺序：先抗性再易伤（7 → 3 → 6）', () => {
    const r = applyDamageRules({
      total: 7,
      damageType: 'fire',
      resistances: ['fire'],
      vulnerabilities: ['fire'],
    });
    expect(r.hpDamage).toBe(6);
  });

  it('全伤害抗性（石化）', () => {
    const r = applyDamageRules({ total: 20, damageType: 'slashing', resistAll: true });
    expect(r.hpDamage).toBe(10);
  });

  it('临时生命值先被扣光，余下才进生命值', () => {
    const r = applyDamageRules({ total: 7, tempHp: 5 });
    expect(r.tempAbsorbed).toBe(5);
    expect(r.hpDamage).toBe(2);
  });

  it('临时生命值足够时生命值不掉', () => {
    const r = applyDamageRules({ total: 5, tempHp: 10 });
    expect(r.tempAbsorbed).toBe(5);
    expect(r.hpDamage).toBe(0);
  });

  it('抗性后再被临时生命值吸收（顺序正确）', () => {
    const r = applyDamageRules({
      total: 20,
      damageType: 'fire',
      resistances: ['fire'],
      tempHp: 5,
    });
    expect(r.hpDamage).toBe(5); // 20 → 10 → 吸收 5 → 5
    expect(r.tempAbsorbed).toBe(5);
  });

  it('伤害类型不匹配时抗性不生效', () => {
    expect(
      applyDamageRules({ total: 10, damageType: 'cold', resistances: ['fire'] }).hpDamage,
    ).toBe(10);
  });
});

/**
 * 回避（M20 / T-M20-08）。
 *
 * `slots.dodging` 一直有写没读，所以「回避」动作在实战里毫无作用。
 * 规则口径：直到目标下个回合开始，对它攻击有劣势；失能或速度归零时失去这个好处。
 */
describe('planAttack：回避（T-M20-08）', () => {
  const dodging = (conditions: ConditionState[] = []) =>
    base({ defender: { conditions, ac: 15, dodging: true } });

  it('回避让攻击有劣势', () => {
    const p = dodging();
    expect(p.mode).toBe('disadvantage');
    expect(p.expr).toBe('1d20+5>=15 dis');
    expect(p.reasons).toContain('目标在回避');
  });

  it('失能的回避者没有好处（不给劣势，也不给理由）', () => {
    const p = dodging([cond('stunned')]);
    expect(p.mode).not.toBe('disadvantage');
    expect(p.reasons).not.toContain('目标在回避');
  });

  it('速度归零的回避者没有好处（受擒）', () => {
    const p = dodging([cond('grappled')]);
    expect(p.mode).not.toBe('disadvantage');
    expect(p.reasons).not.toContain('目标在回避');
  });

  it('回避（劣势）与倒地贴身（优势）抵消为普通', () => {
    const p = dodging([cond('prone')]);
    expect(p.mode).toBe('normal');
    expect(p.reasons).toContain('目标在回避');
    expect(p.reasons).toContain('目标倒地（5 尺内）');
  });

  it('不回避时行为与改造前一致（回归钉）', () => {
    const p = base();
    expect(p.mode).toBe('normal');
    expect(p.expr).toBe('1d20+5>=15');
    expect(p.reasons).toEqual([]);
  });
});
