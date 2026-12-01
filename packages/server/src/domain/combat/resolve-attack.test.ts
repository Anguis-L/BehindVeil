import { describe, expect, it } from 'vitest';
import type { ConditionState } from '@behindveil/shared';
import { applyDamageRules, critDamageExpr, planAttack } from './attack.js';
import {
  applyResolvedDamage,
  resolveAttack,
  type AttackResolutionInput,
} from './resolve-attack.js';

/**
 * `resolveAttack` 的护栏测试（M20 / T-M20-01）。
 *
 * 这一层的价值是「以后口径只改一处」，所以最要紧的测试不是「某个用例算得对」，
 * 而是**它与既有引擎逐字段一致**——`planAttack` / `critDamageExpr` / `applyDamageRules`
 * 才是真相来源，本层只是编排。下面第 ① 组就是这条护栏。
 */

const cond = (id: ConditionState['id'], label = String(id)): ConditionState => ({
  id,
  label,
});

/** 手工按旧路径拼一遍，作为对照基准 */
function manualPlan(input: AttackResolutionInput) {
  return planAttack({
    attacker: { conditions: input.attacker.conditions, attackBonus: input.attacker.attackBonus },
    defender: {
      conditions: input.defender.conditions,
      ac: input.defender.ac,
      ...(input.defender.isGrappler !== undefined ? { isGrappler: input.defender.isGrappler } : {}),
    },
    cover: input.cover,
    distanceFt: input.distanceFt,
    reachFt: input.reachFt,
    ...(input.ranged !== undefined ? { ranged: input.ranged } : {}),
    ...(input.enemyWithin5ft !== undefined ? { enemyWithin5ft: input.enemyWithin5ft } : {}),
  });
}

const base = (over: Partial<AttackResolutionInput> = {}): AttackResolutionInput => ({
  attacker: { conditions: [], attackBonus: 5, damageExpr: '1d6+2', damageType: 'slashing' },
  defender: { conditions: [], ac: 15 },
  cover: 'none',
  distanceFt: 5,
  reachFt: 5,
  ...over,
});

describe('① 与既有引擎逐字段一致（护栏）', () => {
  const cases: Array<[string, AttackResolutionInput]> = [
    ['平地近战', base()],
    ['半掩体', base({ cover: 'half' })],
    [
      '目标倒地（5 尺内，优势）',
      base({ defender: { conditions: [cond('prone', '倒地')], ac: 15 } }),
    ],
    ['目标隐形（劣势）', base({ defender: { conditions: [cond('invisible', '隐形')], ac: 15 } })],
    ['远程超出常规射程', base({ distanceFt: 40, ranged: { normalFt: 20, longFt: 60 } })],
    [
      '攻击者力竭 2 级',
      base({
        attacker: {
          conditions: [{ id: 'exhaustion', label: '力竭', level: 2 }],
          attackBonus: 5,
          damageExpr: '1d6+2',
          damageType: 'slashing',
        },
      }),
    ],
  ];

  for (const [name, input] of cases) {
    it(`${name}：攻击段与 planAttack 相同`, () => {
      const plan = manualPlan(input);
      const res = resolveAttack(input);
      expect(res.attackExpr).toBe(plan.expr);
      expect(res.effectiveAc).toBe(plan.effectiveAc);
      expect(res.mode).toBe(plan.mode);
      expect(res.reasons).toEqual(plan.reasons);
      expect(res.autoCritical).toBe(plan.autoCritical);
      expect(res.rangeBand).toBe(plan.rangeBand);
      expect(res.blocked).toBe(plan.blocked);
    });

    it(`${name}：伤害段与 critDamageExpr 相同`, () => {
      const res = resolveAttack(input);
      const expr = input.attacker.damageExpr;
      if (expr === undefined) {
        expect(res.damage).toBeUndefined();
        return;
      }
      expect(res.damage?.expr).toBe(expr);
      expect(res.damage?.critExpr).toBe(critDamageExpr(expr));
    });
  }
});

describe('② 掩体', () => {
  it('半掩体：有效 AC = 面板 +2', () => {
    const res = resolveAttack(base({ cover: 'half' }));
    expect(res.effectiveAc).toBe(17);
    expect(res.attackExpr).toContain('>=17');
    expect(res.reasons).toContain('目标有掩体（AC +2）');
  });

  it('全掩体：blocked 且不给伤害计划', () => {
    const res = resolveAttack(base({ cover: 'total' }));
    expect(res.blocked).toBe('目标处于全掩体，无法直接攻击');
    expect(res.damage).toBeUndefined();
    expect(res.steps[0]).toBe('无法攻击：目标处于全掩体，无法直接攻击');
  });

  it('超最大射程：blocked', () => {
    const res = resolveAttack(base({ distanceFt: 120, ranged: { normalFt: 20, longFt: 60 } }));
    expect(res.blocked).toContain('超出最大射程');
    expect(res.damage).toBeUndefined();
  });
});

describe('③ 自动重击（麻痹 / 昏迷且 5 尺内）', () => {
  it('麻痹目标贴身：autoCritical 且重击伤害骰翻倍、调整值只加一次', () => {
    const res = resolveAttack(
      base({ defender: { conditions: [cond('paralyzed', '麻痹')], ac: 15 } }),
    );
    expect(res.autoCritical).toBe(true);
    expect(res.damage?.expr).toBe('1d6+2');
    expect(res.damage?.critExpr).toBe('2d6+2');
    expect(res.steps.some((s) => s.includes('命中即重击'))).toBe(true);
  });

  it('麻痹目标超出触及：不自动重击', () => {
    const res = resolveAttack(
      base({
        distanceFt: 10,
        reachFt: 5,
        defender: { conditions: [cond('paralyzed', '麻痹')], ac: 15 },
      }),
    );
    expect(res.autoCritical).toBe(false);
  });

  it('原本 2d8-1 的攻击重击后是 4d8-1', () => {
    const res = resolveAttack(
      base({
        attacker: {
          conditions: [],
          attackBonus: 5,
          damageExpr: '2d8-1',
          damageType: 'slashing',
        },
        defender: { conditions: [cond('unconscious', '昏迷')], ac: 15 },
      }),
    );
    expect(res.damage?.critExpr).toBe('4d8-1');
  });
});

describe('④ 伤害类型 / 抗性 / 免疫 / 易伤', () => {
  const fireAttacker = (type: AttackResolutionInput['attacker']['damageType']) => ({
    conditions: [],
    attackBonus: 5,
    damageExpr: '1d8',
    ...(type !== undefined ? { damageType: type } : {}),
  });

  it('火焰抗性 + 火焰伤害 → 减半（向下取整）', () => {
    const res = resolveAttack(
      base({
        attacker: fireAttacker('fire'),
        defender: { conditions: [], ac: 15, resistances: ['fire'] },
      }),
    );
    expect(applyResolvedDamage(res, 7)?.hpDamage).toBe(3);
    expect(res.steps.some((s) => s.includes('目标抗火焰'))).toBe(true);
  });

  it('同样的抗性，但伤害没给类型 → 不减（这正是当前线上路径漏掉的一环）', () => {
    const res = resolveAttack(
      base({
        attacker: fireAttacker(undefined),
        defender: { conditions: [], ac: 15, resistances: ['fire'] },
      }),
    );
    expect(applyResolvedDamage(res, 7)?.hpDamage).toBe(7);
  });

  it('免疫 → 0；易伤 → 加倍', () => {
    const immune = resolveAttack(
      base({
        attacker: fireAttacker('fire'),
        defender: { conditions: [], ac: 15, immunities: ['fire'] },
      }),
    );
    expect(applyResolvedDamage(immune, 9)?.hpDamage).toBe(0);
    expect(immune.steps.some((s) => s.includes('目标免疫火焰'))).toBe(true);

    const vulnerable = resolveAttack(
      base({
        attacker: fireAttacker('fire'),
        defender: { conditions: [], ac: 15, vulnerabilities: ['fire'] },
      }),
    );
    expect(applyResolvedDamage(vulnerable, 9)?.hpDamage).toBe(18);
  });

  it('临时生命值不在本层结算：伤害计划里不带 tempHp（由 hpPatch 吸收一次，避免双扣）', () => {
    const res = resolveAttack(base());
    expect(res.damage?.rules).not.toHaveProperty('tempHp');
    // 本层只做抗性，不做临时血吸收
    expect(applyResolvedDamage(res, 7)?.tempAbsorbed).toBe(0);
    expect(applyResolvedDamage(res, 7)?.hpDamage).toBe(7);
  });
});

describe('⑤ 力竭惩罚', () => {
  it('力竭 2 级：攻击骰式含 -4，且提示里写明', () => {
    const res = resolveAttack(
      base({
        attacker: {
          conditions: [{ id: 'exhaustion', label: '力竭', level: 2 }],
          attackBonus: 5,
          damageExpr: '1d6+2',
          damageType: 'slashing',
        },
      }),
    );
    // 5 - 4 = 1
    expect(res.attackExpr).toContain('+1');
    expect(res.reasons.some((r) => r.includes('力竭'))).toBe(true);
  });

  it('力竭 1 级（缺省等级）只罚 -2', () => {
    const res = resolveAttack(
      base({
        attacker: {
          conditions: [cond('exhaustion', '力竭')],
          attackBonus: 5,
          damageExpr: '1d6+2',
          damageType: 'slashing',
        },
      }),
    );
    expect(res.attackExpr).toContain('+3');
  });
});

describe('⑥ 没有伤害骰的攻击', () => {
  it('只判命中：damage 为 undefined，applyResolvedDamage 也返回 undefined', () => {
    const res = resolveAttack(base({ attacker: { conditions: [], attackBonus: 5 } }));
    expect(res.damage).toBeUndefined();
    expect(applyResolvedDamage(res, 10)).toBeUndefined();
    expect(res.steps.some((s) => s.includes('没有伤害骰'))).toBe(true);
  });
});

describe('⑦ 与 applyDamageRules 的等价性', () => {
  it('有抗性时与手工调 applyDamageRules 相同（都不算临时血）', () => {
    const res = resolveAttack(
      base({
        attacker: { conditions: [], attackBonus: 5, damageExpr: '1d8', damageType: 'fire' },
        defender: { conditions: [], ac: 15, resistances: ['fire'] },
      }),
    );
    const manual = applyDamageRules({ total: 10, damageType: 'fire', resistances: ['fire'] });
    expect(applyResolvedDamage(res, 10)).toEqual(manual);
  });
});

describe('⑧ 回避透传（T-M20-08）', () => {
  it('defender.dodging=true → 攻击骰式带 dis，并给出理由', () => {
    const res = resolveAttack(base({ defender: { conditions: [], ac: 15, dodging: true } }));
    expect(res.mode).toBe('disadvantage');
    expect(res.attackExpr).toBe('1d20+5>=15 dis');
    expect(res.reasons).toContain('目标在回避');
  });

  it('除后缀与理由外，其余字段与不回避时相同', () => {
    const plain = resolveAttack(base());
    const dodged = resolveAttack(base({ defender: { conditions: [], ac: 15, dodging: true } }));
    expect(dodged.effectiveAc).toBe(plain.effectiveAc);
    expect(dodged.autoCritical).toBe(plain.autoCritical);
    expect(dodged.damage).toEqual(plain.damage);
  });
});

describe('⑨ 环境修正（M22 / T-M22-03：水下 / 骑乘）', () => {
  it('未传 environment：输出与旧实现逐字段一致（回归钉）', () => {
    const plain = base();
    // 显式传 environment: undefined 与完全不传必须等价
    expect(resolveAttack({ ...base(), environment: undefined })).toEqual(resolveAttack(plain));

    const res = resolveAttack(plain);
    const plan = manualPlan(plain);
    expect(res.attackExpr).toBe(plan.expr);
    expect(res.effectiveAc).toBe(plan.effectiveAc);
    expect(res.mode).toBe(plan.mode);
    expect(res.reasons).toEqual(plan.reasons);
    expect(res.autoCritical).toBe(plan.autoCritical);
    expect(res.blocked).toBe(plan.blocked);
    // 没有环境就不该凭空多出抗性字段（旧输出形状不变）
    expect(res.damage?.rules).toEqual({ damageType: 'slashing' });
  });

  it('水下远程超出常规射程 → blocked 且原因含「水下」', () => {
    const res = resolveAttack(
      base({
        distanceFt: 60,
        ranged: { normalFt: 30, longFt: 120 },
        environment: { underwater: { hasSwimSpeed: false, piercing: false, normalFt: 30 } },
      }),
    );
    expect(res.blocked).toBeDefined();
    expect(res.blocked).toContain('水下');
    expect(res.damage).toBeUndefined();
  });

  it('水下近战（无游泳速度且非穿刺）→ 劣势；已有优势则抵消为普通', () => {
    const environment = {
      underwater: { hasSwimSpeed: false, piercing: false, normalFt: 30 },
    };
    const res = resolveAttack(base({ environment }));
    expect(res.mode).toBe('disadvantage');
    expect(res.attackExpr).toBe('1d20+5>=15 dis');
    expect(res.reasons.join()).toContain('水下');

    // 目标倒地（5 尺内）本来是优势，叠加水下近战劣势 → 抵消为普通
    const prone = resolveAttack(
      base({ defender: { conditions: [cond('prone', '倒地')], ac: 15 }, environment }),
    );
    expect(prone.mode).toBe('normal');
    expect(prone.attackExpr).toBe('1d20+5>=15');
  });

  it('水下火焰伤害 → 目标获得火焰抗性，applyResolvedDamage 伤害减半', () => {
    const res = resolveAttack(
      base({
        attacker: { conditions: [], attackBonus: 5, damageExpr: '1d8', damageType: 'fire' },
        defender: { conditions: [], ac: 15 },
        environment: { underwater: { hasSwimSpeed: true, piercing: true, normalFt: 30 } },
      }),
    );
    expect(res.damage?.rules.resistances).toContain('fire');
    expect(applyResolvedDamage(res, 7)?.hpDamage).toBe(3);
    expect(res.steps.some((s) => s.includes('水下') && s.includes('火焰抗性'))).toBe(true);
  });
});

/**
 * ⑩ 魔法武器 × 非魔法攻击抗性（M25 / P1-2）。
 *
 * 怨灵/格里克的钝/穿/斩抗性只对非魔法攻击生效。攻击侧由 `attacker.magical`
 * 表达（PC 端从 `PcWeapon.magicBonus` 推出），防御侧由 `defender.nonmagicalResistances`
 * 表达（怪物卡字段，补数据那一步随后）。
 */
describe('⑩ 魔法武器 × 非魔法攻击抗性（P1-2）', () => {
  const vsWraith = (magical?: boolean, total = 9) => {
    const res = resolveAttack(
      base({
        attacker: {
          conditions: [],
          attackBonus: 6,
          damageExpr: '1d8+3+1',
          damageType: 'slashing',
          ...(magical !== undefined ? { magical } : {}),
        },
        defender: {
          conditions: [],
          ac: 13,
          nonmagicalResistances: ['bludgeoning', 'piercing', 'slashing'],
        },
      }),
    );
    return { res, applied: applyResolvedDamage(res, total)?.hpDamage };
  };

  it('普通长剑打怨灵：伤害减半，steps 说清「非魔法」', () => {
    const { res, applied } = vsWraith(undefined);
    expect(res.damage?.rules.nonmagicalResistances).toEqual([
      'bludgeoning',
      'piercing',
      'slashing',
    ]);
    expect(applied).toBe(4);
    expect(res.steps.some((s) => s.includes('非魔法'))).toBe(true);
  });

  it('塔隆（+1 长剑）打怨灵：全额，且 steps 说明忽略了非魔法抗性', () => {
    const { res, applied } = vsWraith(true);
    expect(applied).toBe(9);
    expect(res.steps.some((s) => s.includes('魔法武器') && s.includes('忽略'))).toBe(true);
  });

  it('显式 magical:false 与缺省一致（保守按非魔法）', () => {
    expect(vsWraith(false).applied).toBe(4);
  });

  it('目标没有该字段时输出形状不变（回归钉）', () => {
    const res = resolveAttack(base());
    expect(res.damage?.rules).toEqual({ damageType: 'slashing' });
    expect(res.damage?.rules.nonmagicalResistances).toBeUndefined();
    expect(res.damage?.rules.magical).toBeUndefined();
  });
});
