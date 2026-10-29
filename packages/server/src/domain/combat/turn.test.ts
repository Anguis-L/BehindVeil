import { describe, expect, it } from 'vitest';
import type { ConditionState } from '@behindveil/shared';
import {
  ACTION_SPECS,
  availableActions,
  emptyTurnBudget,
  remainingMovement,
  spendAction,
  spendMovement,
  spendReaction,
  startRound,
  startTurn,
} from './turn.js';

/**
 * 行动经济（M19 续作）。
 *
 * 依据 5e 2024「战斗流程」：一回合 = 移动 + 一个动作（+ 可选的附赠动作），
 * 反应每轮一次。失能时全都做不了。
 */

const incapacitated: ConditionState[] = [{ id: 'incapacitated', label: '失能' }];

describe('标准动作清单', () => {
  it('覆盖规则书里的常用动作', () => {
    for (const kind of [
      'attack',
      'dash',
      'disengage',
      'dodge',
      'help',
      'ready',
      'grapple',
      'shove',
    ]) {
      expect(ACTION_SPECS[kind as keyof typeof ACTION_SPECS]).toBeDefined();
    }
  });

  it('每个动作都有可读效果说明', () => {
    for (const spec of Object.values(ACTION_SPECS)) {
      expect(spec.effect.length).toBeGreaterThan(0);
    }
  });
});

describe('spendAction', () => {
  it('第一个动作可以用', () => {
    const r = spendAction(emptyTurnBudget(), 'attack');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.budget.actionUsed).toBe(true);
  });

  it('第二个动作被拒', () => {
    const first = spendAction(emptyTurnBudget(), 'attack');
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = spendAction(first.budget, 'dash');
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe('no-action');
  });

  it('失能时不能执行任何动作', () => {
    const r = spendAction(emptyTurnBudget(), 'attack', incapacitated);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('incapacitated');
  });

  it('疾走：额外移动力等于速度', () => {
    const r = spendAction(emptyTurnBudget(30), 'dash');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.budget.dashBonusFt).toBe(30);
    expect(remainingMovement(r.budget)).toBe(60);
  });

  it('撤离：标记 disengaged', () => {
    const r = spendAction(emptyTurnBudget(), 'disengage');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.budget.disengaged).toBe(true);
  });

  it('回避：标记 dodging', () => {
    const r = spendAction(emptyTurnBudget(), 'dodge');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.budget.dodging).toBe(true);
  });
});

describe('spendMovement', () => {
  it('预算内可移动并累计', () => {
    const r = spendMovement(emptyTurnBudget(30), 20);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.budget.movedFt).toBe(20);
    expect(remainingMovement(r.budget)).toBe(10);
  });

  it('超预算被拒并说明差多少', () => {
    const r = spendMovement(emptyTurnBudget(30), 40);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toContain('只剩 30 尺');
  });

  it('疾走后可以走两倍速度', () => {
    const dash = spendAction(emptyTurnBudget(30), 'dash');
    expect(dash.ok).toBe(true);
    if (!dash.ok) return;
    expect(spendMovement(dash.budget, 60).ok).toBe(true);
  });
});

describe('spendReaction', () => {
  it('每轮一次', () => {
    const first = spendReaction(emptyTurnBudget());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = spendReaction(first.budget);
    expect(second.ok).toBe(false);
  });

  it('失能不能用反应', () => {
    const r = spendReaction(emptyTurnBudget(), incapacitated);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('incapacitated');
  });
});

describe('回合与轮的重置', () => {
  it('新回合：动作/附赠/移动/疾走/撤离/回避重置，反应保留', () => {
    const used = {
      ...emptyTurnBudget(30),
      actionUsed: true,
      bonusUsed: true,
      reactionUsed: true,
      movedFt: 25,
      dashBonusFt: 30,
      disengaged: true,
      dodging: true,
    };
    const next = startTurn(used);
    expect(next.actionUsed).toBe(false);
    expect(next.bonusUsed).toBe(false);
    expect(next.movedFt).toBe(0);
    expect(next.dashBonusFt).toBe(0);
    expect(next.disengaged).toBe(false);
    expect(next.dodging).toBe(false);
    expect(next.reactionUsed).toBe(true);
  });

  it('新的一轮：反应恢复', () => {
    const next = startRound({ ...emptyTurnBudget(), reactionUsed: true });
    expect(next.reactionUsed).toBe(false);
  });
});

describe('availableActions', () => {
  it('未用动作时列出全部', () => {
    expect(availableActions(emptyTurnBudget()).length).toBe(Object.keys(ACTION_SPECS).length);
  });

  it('用掉动作后不再列出动作类', () => {
    const r = spendAction(emptyTurnBudget(), 'attack');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const left = availableActions(r.budget);
    expect(left).not.toContain('attack');
    expect(left).not.toContain('dash');
  });
});
