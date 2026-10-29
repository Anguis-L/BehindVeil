import type { ConditionState } from '@behindveil/shared';
import { effectsOf } from './conditions.js';

/**
 * 行动经济（M19 续作）。
 *
 * 依据 5e 2024「战斗流程」：一个回合里可以移动（至多等于速度）并执行**一个动作**；
 * 部分能力给**附赠动作**；**反应**在别人的回合里用，每轮一次。
 *
 * 规则书原文要点：
 * - 「在你的回合中，你可以进行移动，移动的距离至多等于你的速度，你还可以执行一个动作」
 * - 移动可以在动作前后拆分
 * - 疾走：额外移动力等于速度
 * - 撤离：本回合剩余时间内移动不引发借机攻击
 * - 回避：直到下回合开始，对你攻击有劣势、敏捷豁免有优势（失能或速度 0 时失去）
 * - 协助、预备（设定触发条件，用反应执行）、擒抱/推撞（作为攻击的一部分）
 * - 失能状态不能执行任何动作、附赠动作与反应
 */

export type ActionKind =
  | 'attack'
  | 'dash'
  | 'disengage'
  | 'dodge'
  | 'help'
  | 'hide'
  | 'ready'
  | 'search'
  | 'use-object'
  | 'grapple'
  | 'shove'
  | 'cast';

export interface ActionSpec {
  kind: ActionKind;
  label: string;
  /** 规则书里的效果要点（进 prompt / 界面提示） */
  effect: string;
  /** 消耗：动作还是附赠动作 */
  cost: 'action' | 'bonus';
}

export const ACTION_SPECS: Record<ActionKind, ActionSpec> = {
  attack: { kind: 'attack', label: '攻击', effect: '发动一次攻击', cost: 'action' },
  dash: {
    kind: 'dash',
    label: '疾走',
    effect: '本回合额外获得等于速度的移动力',
    cost: 'action',
  },
  disengage: {
    kind: 'disengage',
    label: '撤离',
    effect: '本回合剩余时间内，你的移动不会引发借机攻击',
    cost: 'action',
  },
  dodge: {
    kind: 'dodge',
    label: '回避',
    effect: '直到下回合开始，对你攻击有劣势、你的敏捷豁免有优势（失能或速度 0 时失去）',
    cost: 'action',
  },
  help: {
    kind: 'help',
    label: '协助',
    effect: '让盟友的下一次检定有优势，或进行急救',
    cost: 'action',
  },
  hide: { kind: 'hide', label: '躲藏', effect: '进行一次敏捷（隐匿）检定', cost: 'action' },
  ready: {
    kind: 'ready',
    label: '预备',
    effect: '设定一个可感知的触发条件，届时用反应执行动作或移动',
    cost: 'action',
  },
  search: {
    kind: 'search',
    label: '搜索',
    effect: '进行一次感知（察觉/调查）检定',
    cost: 'action',
  },
  'use-object': {
    kind: 'use-object',
    label: '使用物品',
    effect: '与一个物件互动（可配合自由互动）',
    cost: 'action',
  },
  grapple: {
    kind: 'grapple',
    label: '擒抱',
    effect: '以攻击的一部分尝试使目标受擒（目标力量/敏捷豁免对抗）',
    cost: 'action',
  },
  shove: {
    kind: 'shove',
    label: '推撞',
    effect: '以攻击的一部分使目标倒地或推开 5 尺',
    cost: 'action',
  },
  cast: { kind: 'cast', label: '施法', effect: '施展一个施法时间为动作的法术', cost: 'action' },
};

export interface TurnBudget {
  /** 本回合已用动作 */
  actionUsed: boolean;
  /** 本回合已用附赠动作 */
  bonusUsed: boolean;
  /** 本回合已用反应（反应在别人回合也能用，所以单独记） */
  reactionUsed: boolean;
  /** 已移动尺数 */
  movedFt: number;
  /** 速度（尺） */
  speedFt: number;
  /** 疾走带来的额外移动力 */
  dashBonusFt: number;
  /** 本回合是否已撤离 */
  disengaged: boolean;
  /** 本回合是否已回避 */
  dodging: boolean;
}

export const emptyTurnBudget = (speedFt = 30): TurnBudget => ({
  actionUsed: false,
  bonusUsed: false,
  reactionUsed: false,
  movedFt: 0,
  speedFt,
  dashBonusFt: 0,
  disengaged: false,
  dodging: false,
});

/** 本回合剩余可移动尺数（含疾走加成） */
export function remainingMovement(budget: TurnBudget): number {
  return Math.max(0, budget.speedFt + budget.dashBonusFt - budget.movedFt);
}

export type SpendResult =
  | { ok: true; budget: TurnBudget; note: string }
  | {
      ok: false;
      reason: 'incapacitated' | 'no-action' | 'no-bonus-action' | 'no-reaction';
      message: string;
    };

/**
 * 消耗资源执行一个动作。
 *
 * 失能优先判：失能时任何动作、附赠动作、反应都做不了（规则书「无法行动」）。
 */
export function spendAction(
  budget: TurnBudget,
  kind: ActionKind,
  conditions: readonly ConditionState[] = [],
): SpendResult {
  const effects = effectsOf(conditions);
  if (effects.incapacitated) {
    return { ok: false, reason: 'incapacitated', message: '处于失能状态，无法执行任何动作' };
  }
  const spec = ACTION_SPECS[kind];
  if (spec.cost === 'bonus') {
    if (budget.bonusUsed) {
      return { ok: false, reason: 'no-bonus-action', message: '本回合的附赠动作已经用过了' };
    }
    return {
      ok: true,
      budget: { ...budget, bonusUsed: true },
      note: `附赠动作：${spec.label}——${spec.effect}`,
    };
  }
  if (budget.actionUsed) {
    return { ok: false, reason: 'no-action', message: '本回合的动作已经用过了' };
  }
  const next: TurnBudget = { ...budget, actionUsed: true };
  // 动作自带的持续效果
  if (kind === 'dash') next.dashBonusFt = budget.speedFt;
  if (kind === 'disengage') next.disengaged = true;
  if (kind === 'dodge') next.dodging = true;
  return { ok: true, budget: next, note: `动作：${spec.label}——${spec.effect}` };
}

/** 消耗反应（每轮一次） */
export function spendReaction(
  budget: TurnBudget,
  conditions: readonly ConditionState[] = [],
): SpendResult {
  const effects = effectsOf(conditions);
  if (effects.incapacitated) {
    return { ok: false, reason: 'incapacitated', message: '处于失能状态，无法使用反应' };
  }
  if (budget.reactionUsed) {
    return { ok: false, reason: 'no-reaction', message: '本轮的反应已经用过了' };
  }
  return { ok: true, budget: { ...budget, reactionUsed: true }, note: '反应已消耗' };
}

/** 移动：超出剩余移动力时拒绝，并说明还差多少 */
export function spendMovement(
  budget: TurnBudget,
  ft: number,
): { ok: true; budget: TurnBudget } | { ok: false; message: string } {
  const remaining = remainingMovement(budget);
  if (ft > remaining) {
    return {
      ok: false,
      message: `移动超预算：这一步 ${ft} 尺，本回合只剩 ${remaining} 尺`,
    };
  }
  return { ok: true, budget: { ...budget, movedFt: budget.movedFt + ft } };
}

/**
 * 新回合开始：动作、附赠动作、移动、疾走/撤离/回避都重置。
 *
 * 反应**不重置**在这里——反应按「轮」而不是按「回合」恢复，由调用方在轮次推进时清。
 */
export function startTurn(budget: TurnBudget, speedFt?: number): TurnBudget {
  return {
    ...emptyTurnBudget(speedFt ?? budget.speedFt),
    reactionUsed: budget.reactionUsed,
  };
}

/** 新的一轮开始：反应恢复 */
export function startRound(budget: TurnBudget): TurnBudget {
  return { ...budget, reactionUsed: false };
}

/** 本回合还剩哪些动作可用（界面用） */
export function availableActions(budget: TurnBudget): ActionKind[] {
  return (Object.keys(ACTION_SPECS) as ActionKind[]).filter(
    (k) => !(ACTION_SPECS[k].cost === 'action' ? budget.actionUsed : budget.bonusUsed),
  );
}
