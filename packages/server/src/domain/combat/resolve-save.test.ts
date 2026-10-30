import { describe, expect, it } from 'vitest';
import type { ConditionState } from '@behindveil/shared';
import { resolveSave } from './resolve-save.js';

/**
 * 豁免掷法（M21，T-M21-05）。
 *
 * 每条都对着规则书条款口径：
 * - 掩护只加**敏捷豁免**：半掩体 +2、四分之三 +5；全身掩护不可被直接选为目标
 * - 力竭每级 -2 D20 检定
 * - 麻痹 / 震慑 / 石化 / 昏迷：自动失败力量与敏捷豁免，其余属性照常
 * - 优/劣势由调用方给定，不由状态推导
 * - 骰式拼法与 planAttack 一致（`1d20+5>=15` / ` adv` / ` dis`，修正 0 省略加号）
 */

const cond = (id: ConditionState['id'], extra: Partial<ConditionState> = {}): ConditionState => ({
  id,
  label: String(id),
  ...extra,
});

/** 基础入参：+3 修正、DC 15、无掩体、无状态、普通掷法 */
function base(over: Partial<Parameters<typeof resolveSave>[0]> = {}) {
  return resolveSave({
    base: 3,
    ability: 'dex',
    conditions: [],
    dc: 15,
    ...over,
  });
}

describe('resolveSave（掩体对敏捷豁免的加值）', () => {
  it('dex 豁免：无掩体 +0、半掩体 +2、四分之三 +5', () => {
    // base=0 才能把「掩体加值本身」量出来，而不是量到 3+加值
    expect(base({ base: 0, cover: 'none' }).modifier).toBe(0);
    expect(base({ base: 0, cover: 'half' }).modifier).toBe(2);
    expect(base({ base: 0, cover: 'three-quarters' }).modifier).toBe(5);
  });

  it('掩体加值只对 dex 生效：con 豁免三种掩体都是 +0', () => {
    for (const cover of ['none', 'half', 'three-quarters'] as const) {
      const plan = base({ base: 0, ability: 'con', cover });
      expect(plan.modifier).toBe(0);
      expect(plan.expr).toBe('1d20>=15');
    }
  });

  it('掩体加值进骰式，并写进修正来源', () => {
    const plan = base({ cover: 'three-quarters' });
    expect(plan.expr).toBe('1d20+8>=15');
    expect(plan.reasons.some((r) => r.includes('掩体'))).toBe(true);
  });

  it('全身掩护：不可被直接选为目标，且不拼骰式', () => {
    const plan = base({ cover: 'total' });
    expect(plan.blocked).toContain('全掩体');
    expect(plan.expr).toBe('');
    expect(plan.autoFail).toBeUndefined();
  });

  it('掩体缺省按无掩体（非敏捷豁免不必强制传 cover）', () => {
    expect(base({ ability: 'con', cover: undefined }).modifier).toBe(3);
  });
});

describe('resolveSave（力竭）', () => {
  it('力竭 2 级 → -4', () => {
    const plan = base({ conditions: [cond('exhaustion', { level: 2 })] });
    expect(plan.modifier).toBe(-1);
    expect(plan.expr).toBe('1d20-1>=15');
    expect(plan.reasons.some((r) => r.includes('力竭 2 级'))).toBe(true);
  });

  it('力竭 6 级 → -12', () => {
    expect(base({ conditions: [cond('exhaustion', { level: 6 })] }).modifier).toBe(-9);
  });

  it('无状态时力竭项为 +0（不引入 -0）', () => {
    // 深比较会把 -0 当成不同的值；exhaustionPenalty 已处理过这个坑，这里钉住本函数不重犯
    const plan = resolveSave({ base: 0, ability: 'con', conditions: [], dc: 10 });
    expect(Object.is(plan.modifier, 0)).toBe(true);
    expect(plan.expr).toBe('1d20>=10');
  });
});

describe('resolveSave（自动失败力量与敏捷豁免）', () => {
  it('麻痹：力量与敏捷豁免 autoFail 有值，且不拼骰式', () => {
    const str = base({ ability: 'str', conditions: [cond('paralyzed')] });
    const dex = base({ ability: 'dex', conditions: [cond('paralyzed')] });
    expect(str.autoFail).toContain('自动失败');
    expect(dex.autoFail).toContain('自动失败');
    expect(str.expr).toBe('');
    expect(dex.expr).toBe('');
  });

  it('麻痹时体质豁免正常掷', () => {
    const plan = base({ ability: 'con', conditions: [cond('paralyzed')] });
    expect(plan.autoFail).toBeUndefined();
    expect(plan.expr).toBe('1d20+3>=15');
  });

  it('震慑 / 石化 / 昏迷同样自动失败敏捷豁免', () => {
    for (const id of ['stunned', 'petrified', 'unconscious'] as const) {
      expect(base({ conditions: [cond(id)] }).autoFail).toContain('自动失败');
    }
  });

  it('自动失败时修正值仍如实给出（供审计与展示）', () => {
    const plan = base({ conditions: [cond('paralyzed'), cond('exhaustion', { level: 1 })] });
    expect(plan.modifier).toBe(1);
    expect(plan.expr).toBe('');
  });

  it('不自动失败的状态（如中毒）照常掷', () => {
    expect(base({ conditions: [cond('poisoned')] }).expr).toBe('1d20+3>=15');
  });
});

describe('resolveSave（骰式拼法）', () => {
  it('expr 形如 1d20+5>=15', () => {
    expect(base({ base: 5, dc: 15 }).expr).toBe('1d20+5>=15');
  });

  it('带 mode=advantage 时是 1d20+5>=15 adv', () => {
    expect(base({ base: 5, dc: 15, mode: 'advantage' }).expr).toBe('1d20+5>=15 adv');
  });

  it('带 mode=disadvantage 时是 1d20+5>=15 dis', () => {
    expect(base({ base: 5, dc: 15, mode: 'disadvantage' }).expr).toBe('1d20+5>=15 dis');
  });

  it('修正为 0 时省略加号', () => {
    expect(resolveSave({ base: 0, ability: 'con', conditions: [], dc: 12 }).expr).toBe('1d20>=12');
  });

  it('mode 缺省为普通掷法', () => {
    expect(base({ mode: undefined }).expr).toBe('1d20+3>=15');
  });
});

describe('resolveSave（叠加）', () => {
  it('掩体 + 力竭叠加：半掩体 +2 与力竭 2 级 -4 同时生效，净 -2', () => {
    // base=0 时净修正就是两项叠加的结果：+2 - 4 = -2
    const plan = base({ base: 0, conditions: [cond('exhaustion', { level: 2 })], cover: 'half' });
    expect(plan.modifier).toBe(-2);
    expect(plan.reasons).toEqual(['力竭 2 级（-4）', '掩体（敏捷豁免 +2）']);
    expect(plan.expr).toBe('1d20-2>=15');
  });

  it('掩体 + 力竭 + 优劣势三者并存', () => {
    const plan = base({
      base: 0,
      conditions: [cond('exhaustion', { level: 2 })],
      cover: 'three-quarters',
      mode: 'disadvantage',
    });
    expect(plan.modifier).toBe(1); // 0 + 5 - 4
    expect(plan.expr).toBe('1d20+1>=15 dis');
  });
});
