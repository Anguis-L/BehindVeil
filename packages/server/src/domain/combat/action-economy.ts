import {
  ACTION_SPECS,
  emptyTurnSlots,
  type ActionKind,
  type ConditionState,
  type TokenState,
  type TurnSlots,
} from '@behindveil/shared';
import { effectsOf } from './conditions.js';

/**
 * 令牌级行动经济（M19 续作接线，M20 收口）。
 *
 * 动作表与槽位契约的唯一真相在 shared 的 `combat-actions.ts`（`ACTION_SPECS` /
 * `TurnSlots`）：前端要渲染「这个回合还能做什么」，服务端再存一份必然漂移。
 * 原 `turn.ts`（回合预算 + 第二份动作表）从落地起就没有调用方，「一个回合只有
 * 一个动作」在实战里根本没生效过——一只怪物理论上可以攻击 + 疾走 + 回避全做完。
 * 这里补上调用链；T-M20-03 已把 `turn.ts` 删除，语义只留下面这几个函数。
 */

/** 令牌当前回合槽；老令牌没有该字段时按全新回合处理 */
export function slotsOf(token: TokenState): TurnSlots {
  return token.slots ?? emptyTurnSlots();
}

export type TokenActionResult =
  | { ok: true; token: TokenState; note: string; slots: TurnSlots }
  | {
      ok: false;
      reason: 'incapacitated' | 'no-action' | 'no-bonus-action' | 'no-reaction';
      message: string;
    };

/**
 * 为一个令牌执行一个标准动作，返回更新后的令牌（不改地图，调用方落板）。
 *
 * 失能优先判（规则书：失能不能执行任何动作/附赠动作/反应）。
 * 掷骰类动作（攻击、施法、部分技能）只消耗槽位，具体判定走各自链路。
 */
export function spendTokenAction(
  token: TokenState,
  action: string,
  conditions: readonly ConditionState[] = [],
): TokenActionResult {
  const kind = action as ActionKind;
  const spec = ACTION_SPECS[kind];
  if (spec === undefined) {
    return { ok: false, reason: 'no-action', message: `未知动作：${action}` };
  }
  const effects = effectsOf(conditions);
  if (effects.incapacitated) {
    return { ok: false, reason: 'incapacitated', message: '处于失能状态，无法执行任何动作' };
  }

  const slots = { ...slotsOf(token) };
  if (spec.cost === 'bonus') {
    if (slots.bonusUsed) {
      return { ok: false, reason: 'no-bonus-action', message: '本回合的附赠动作已经用过了' };
    }
    slots.bonusUsed = true;
  } else {
    if (slots.actionUsed) {
      return { ok: false, reason: 'no-action', message: '本回合的动作已经用过了' };
    }
    slots.actionUsed = true;
    // 动作自带的持续效果（与旧 turn.ts 同一套口径）
    if (kind === 'dash') slots.dashBonusFt = token.speedFt;
    if (kind === 'disengage') slots.disengaged = true;
    if (kind === 'dodge') slots.dodging = true;
  }

  return {
    ok: true,
    token: { ...token, slots },
    slots,
    note: `${spec.label}——${spec.effect}`,
  };
}

/**
 * 消耗令牌的一次反应（每轮一次）。
 *
 * 依据 5e 2024「反应」：反应在你自己的回合之外使用，用过后直到你下个回合开始
 * 都不能再用；失能状态不能使用反应（与 `spendTokenAction` 同一口径，失能优先判）。
 *
 * 反应是**独立槽**：只置 `reactionUsed`，不碰 `actionUsed` / `bonusUsed`。
 * 老令牌没有 `slots` 字段时按全新回合处理，即视为反应还没用过。
 */
export function spendTokenReaction(
  token: TokenState,
  conditions: readonly ConditionState[] = [],
): TokenActionResult {
  const effects = effectsOf(conditions);
  if (effects.incapacitated) {
    return { ok: false, reason: 'incapacitated', message: '处于失能状态，无法使用反应' };
  }
  const slots = { ...slotsOf(token) };
  if (slots.reactionUsed) {
    return { ok: false, reason: 'no-reaction', message: '本轮的反应已经用过了' };
  }
  slots.reactionUsed = true;
  return {
    ok: true,
    token: { ...token, slots },
    slots,
    note: '反应已消耗',
  };
}

/**
 * 新回合：清空该令牌的已移动量与全部动作槽。
 *
 * 对外表现为「轮到你时你又是完整的」。反应按规则「到你下个回合开始」恢复，
 * 因此一并清掉；推进一格就是某人回合的开始，多清一次是宽松方向的无害简化。
 */
export function resetTokenTurn(token: TokenState): TokenState {
  return { ...token, movedFt: 0, slots: emptyTurnSlots() };
}
