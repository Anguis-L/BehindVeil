import { describe, expect, it } from 'vitest';
import type { ConditionState } from '@behindveil/shared';
import { planAttack } from './attack.js';
import { planAttackWithEnvironment, type EnvironmentAttackInput } from './attack-extras.js';

/**
 * 带环境修正的攻击规划（M19 续作）。
 *
 * 重点是「叠加而不是重写」：没有环境附加项时结果必须与 `planAttack` **完全一致**
 * （深比较钉住），水下修正只做加法，且优/劣势按规则「不叠加」抵消为普通。
 */

const cond = (id: ConditionState['id']): ConditionState => ({ id, label: String(id) });

const base = (over: Partial<EnvironmentAttackInput> = {}): EnvironmentAttackInput => ({
  attacker: { conditions: [], attackBonus: 5 },
  defender: { conditions: [], ac: 15 },
  cover: 'none',
  distanceFt: 5,
  reachFt: 5,
  ...over,
});

describe('planAttackWithEnvironment：无环境附加项时与引擎一致', () => {
  it('陆上近战：与 planAttack 输出完全相同', () => {
    expect(planAttackWithEnvironment(base())).toEqual(planAttack(base()));
  });

  it('陆上远程（常规射程/长射程）也不改变引擎结论', () => {
    const normal = base({ distanceFt: 30, ranged: { normalFt: 80, longFt: 320 } });
    expect(planAttackWithEnvironment(normal)).toEqual(planAttack(normal));

    const long = base({ distanceFt: 100, ranged: { normalFt: 80, longFt: 320 } });
    expect(planAttackWithEnvironment(long)).toEqual(planAttack(long));
  });

  it('掩体、状态、力竭仍由引擎算（环境层不重复实现）', () => {
    const input = base({
      defender: { conditions: [cond('restrained')], ac: 15 },
      cover: 'half',
    });
    const plan = planAttackWithEnvironment(input);
    expect(plan.effectiveAc).toBe(17);
    expect(plan.mode).toBe('advantage');
    expect(plan.expr).toBe('1d20+5>=17 adv');
  });
});

describe('planAttackWithEnvironment：水下', () => {
  const underwater = { hasSwimSpeed: false, piercing: false, normalFt: 80 };

  it('近战无游泳速度且非穿刺 → 劣势（骰式带 dis）', () => {
    const plan = planAttackWithEnvironment(base({ underwater }));
    expect(plan.mode).toBe('disadvantage');
    expect(plan.expr).toBe('1d20+5>=15 dis');
    expect(plan.reasons.join()).toContain('水下');
  });

  it('穿刺武器不受水下近战劣势（仍劣势时不重复扣）', () => {
    const plan = planAttackWithEnvironment(base({ underwater: { ...underwater, piercing: true } }));
    expect(plan.mode).toBe('normal');
    expect(plan.expr).toBe('1d20+5>=15');
  });

  it('水下劣势与目标束缚（优势）抵消为普通（优/劣不叠加）', () => {
    const plan = planAttackWithEnvironment(
      base({ underwater, defender: { conditions: [cond('restrained')], ac: 15 } }),
    );
    expect(plan.mode).toBe('normal');
    expect(plan.expr).toBe('1d20+5>=15');
  });

  it('水下劣势叠加到已有劣势仍是劣势', () => {
    const plan = planAttackWithEnvironment(
      base({ underwater, attacker: { conditions: [cond('poisoned')], attackBonus: 5 } }),
    );
    expect(plan.mode).toBe('disadvantage');
    expect(plan.expr).toBe('1d20+5>=15 dis');
  });

  it('远程超常规射程 → blocked（自动失手）', () => {
    const plan = planAttackWithEnvironment(
      base({ underwater, distanceFt: 100, ranged: { normalFt: 80, longFt: 320 } }),
    );
    expect(plan.blocked).toContain('自动失手');
    expect(plan.effectiveAc).toBe(15);
  });

  it('远程常规射程内 → 劣势', () => {
    const plan = planAttackWithEnvironment(
      base({ underwater, distanceFt: 30, ranged: { normalFt: 80, longFt: 320 } }),
    );
    expect(plan.blocked).toBeUndefined();
    expect(plan.mode).toBe('disadvantage');
    expect(plan.expr.endsWith(' dis')).toBe(true);
  });

  it('引擎已判 blocked（全掩体/超最大射程）优先于环境修正', () => {
    const totalCover = planAttackWithEnvironment(base({ underwater, cover: 'total' }));
    expect(totalCover.blocked).toContain('全掩体');

    const tooFar = planAttackWithEnvironment(
      base({ underwater, distanceFt: 400, ranged: { normalFt: 80, longFt: 320 } }),
    );
    expect(tooFar.blocked).toContain('最大射程');
  });

  it('等效 AC 与环境修正无关（掩体加值只由引擎算）', () => {
    const plan = planAttackWithEnvironment(base({ underwater, cover: 'half' }));
    expect(plan.effectiveAc).toBe(17);
    expect(plan.mode).toBe('disadvantage');
  });
});

describe('planAttackWithEnvironment：骑乘', () => {
  it('骑乘只追加提示，不改变攻击模式与骰式（2024 无骑乘攻击加值）', () => {
    const plan = planAttackWithEnvironment(base({ mounted: true }));
    const plain = planAttack(base());
    expect(plan.mode).toBe(plain.mode);
    expect(plan.expr).toBe(plain.expr);
    expect(plan.effectiveAc).toBe(plain.effectiveAc);
    expect(plan.reasons.join()).toContain('骑乘');
  });

  it('骑乘与水下可同时叠加', () => {
    const plan = planAttackWithEnvironment(
      base({ mounted: true, underwater: { hasSwimSpeed: false, piercing: false, normalFt: 80 } }),
    );
    expect(plan.mode).toBe('disadvantage');
    expect(plan.reasons.join()).toContain('骑乘');
    expect(plan.reasons.join()).toContain('水下');
  });
});
