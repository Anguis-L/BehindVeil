import { describe, expect, it } from 'vitest';
import type { ConditionState } from '@behindveil/shared';
import { canAct, effectsOf, exhaustionPenalty, tickConditionRounds } from './conditions.js';

/**
 * 状态机制（M19）。
 *
 * 依据 5e 2024 术语汇编 15 条状态。最容易写错的三处：
 * 派生失能/倒地、倒地时近战与远程方向相反、麻痹与昏迷的「5 尺内自动重击」。
 */

const cond = (id: ConditionState['id'], extra: Partial<ConditionState> = {}): ConditionState => ({
  id,
  label: String(id),
  ...extra,
});

describe('exhaustionPenalty（力竭）', () => {
  it('每级 -2 D20、-5 尺速度', () => {
    expect(exhaustionPenalty(0)).toEqual({ d20: 0, speedFt: 0 });
    expect(exhaustionPenalty(3)).toEqual({ d20: -6, speedFt: -15 });
    expect(exhaustionPenalty(6)).toEqual({ d20: -12, speedFt: -30 });
  });

  it('越界值被夹到 0–6', () => {
    expect(exhaustionPenalty(-1)).toEqual({ d20: 0, speedFt: 0 });
    expect(exhaustionPenalty(99)).toEqual({ d20: -12, speedFt: -30 });
  });
});

describe('effectsOf（逐条状态）', () => {
  it('目盲：受击优势 + 自己攻击劣势', () => {
    const e = effectsOf([cond('blinded')]);
    expect(e.attacksAgainstAdvantage).toBe(true);
    expect(e.attacksOwnDisadvantage).toBe(true);
  });

  it('中毒：自己攻击劣势（受击不吃优势）', () => {
    const e = effectsOf([cond('poisoned')]);
    expect(e.attacksOwnDisadvantage).toBe(true);
    expect(e.attacksAgainstAdvantage).toBe(false);
  });

  it('麻痹：派生失能 + 自动失败力敏豁免 + 受击优势 + 5 尺内自动重击', () => {
    const e = effectsOf([cond('paralyzed')]);
    expect(e.incapacitated).toBe(true);
    expect(e.autoFailStrDexSaves).toBe(true);
    expect(e.attacksAgainstAdvantage).toBe(true);
    expect(e.autoCriticalWithin5ft).toBe(true);
    expect(e.speedZero).toBe(true);
  });

  it('震慑：派生失能，但**不**自动重击', () => {
    const e = effectsOf([cond('stunned')]);
    expect(e.incapacitated).toBe(true);
    expect(e.autoCriticalWithin5ft).toBe(false);
  });

  it('昏迷：派生失能与倒地', () => {
    const e = effectsOf([cond('unconscious')]);
    expect(e.incapacitated).toBe(true);
    expect(e.prone).toBe(true);
    expect(e.autoCriticalWithin5ft).toBe(true);
  });

  it('石化：派生失能 + 全伤害抗性，但不自动重击', () => {
    const e = effectsOf([cond('petrified')]);
    expect(e.incapacitated).toBe(true);
    expect(e.resistAllDamage).toBe(true);
    expect(e.autoCriticalWithin5ft).toBe(false);
  });

  it('束缚：速度归零 + 受击优势 + 自己攻击劣势', () => {
    const e = effectsOf([cond('restrained')]);
    expect(e.speedZero).toBe(true);
    expect(e.attacksAgainstAdvantage).toBe(true);
    expect(e.attacksOwnDisadvantage).toBe(true);
  });

  it('隐形：自己攻击优势 + 受击劣势', () => {
    const e = effectsOf([cond('invisible')]);
    expect(e.invisible).toBe(true);
    expect(e.attacksOwnAdvantage).toBe(true);
  });

  it('恐慌：攻击劣势并记住恐惧源', () => {
    const e = effectsOf([cond('frightened', { sourceTokenId: 'mon:g1' })]);
    expect(e.attacksOwnDisadvantage).toBe(true);
    expect(e.frightenedBy).toBe('mon:g1');
  });

  it('魅惑：记住魅惑源（不能攻击它）', () => {
    expect(effectsOf([cond('charmed', { sourceTokenId: 'mon:v1' })]).charmedBy).toBe('mon:v1');
  });

  it('受擒：速度归零并标记 grappled', () => {
    const e = effectsOf([cond('grappled')]);
    expect(e.speedZero).toBe(true);
    expect(e.grappled).toBe(true);
  });

  it('力竭取最高等级', () => {
    const e = effectsOf([cond('exhaustion', { level: 2 }), cond('exhaustion', { level: 4 })]);
    expect(e.exhaustionLevel).toBe(4);
  });

  it('力竭缺 level 时按 1 级算', () => {
    expect(effectsOf([cond('exhaustion')]).exhaustionLevel).toBe(1);
  });

  it('只有 label 的自由文本不触发机制，但会出现在 labels 里', () => {
    const e = effectsOf([{ label: '浑身是泥' }]);
    expect(e.attacksOwnDisadvantage).toBe(false);
    expect(e.incapacitated).toBe(false);
    expect(e.labels).toContain('浑身是泥');
  });

  it('多个状态叠加（失能 + 中毒）', () => {
    const e = effectsOf([cond('incapacitated'), cond('poisoned')]);
    expect(e.incapacitated).toBe(true);
    expect(e.attacksOwnDisadvantage).toBe(true);
  });
});

describe('canAct', () => {
  it('失能不能行动', () => {
    expect(canAct([cond('paralyzed')])).toBe(false);
    expect(canAct([cond('stunned')])).toBe(false);
  });

  it('中毒仍能行动', () => {
    expect(canAct([cond('poisoned')])).toBe(true);
  });
});

describe('tickConditionRounds（回合推进时的轮数递减）', () => {
  it('rounds=2 → 减为 1，且不算到期', () => {
    const { next, expired } = tickConditionRounds([cond('prone', { rounds: 2 })]);
    expect(next).toEqual([{ id: 'prone', label: 'prone', rounds: 1 }]);
    expect(expired).toEqual([]);
  });

  it('rounds=1 → 移除，并把 label 收进 expired', () => {
    const { next, expired } = tickConditionRounds([cond('poisoned', { rounds: 1 })]);
    expect(next).toEqual([]);
    expect(expired).toEqual(['poisoned']);
  });

  it('无 rounds 的状态原样保留（不自动到期）', () => {
    const untouched = cond('blinded');
    const { next, expired } = tickConditionRounds([untouched]);
    expect(next).toEqual([untouched]);
    expect(expired).toEqual([]);
  });

  it('空数组 / 全部无 rounds：返回新数组但内容等价（回归钉）', () => {
    const empty = tickConditionRounds([]);
    expect(empty).toEqual({ next: [], expired: [] });

    const input = [cond('poisoned'), cond('prone')];
    const { next, expired } = tickConditionRounds(input);
    expect(next).toEqual(input);
    expect(next).not.toBe(input); // 新数组，调用方可以安全并进 patch
    expect(expired).toEqual([]);
  });
});
