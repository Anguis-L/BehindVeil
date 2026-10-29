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
 * 令牌级行动经济（M19 续作接线）。
 *
 * `turn.ts` 是纯规则逻辑（回合预算怎么算、超预算怎么拒）；这里把它接到
 * **地图令牌**上——令牌是真正落盘、被界面渲染、被 KP 读取的东西。
 *
 * 为什么要这一层：`turn.ts` 从落地起就没有调用方（和当年 `resetMovement`
 * 一样），「一个回合只有一个动作」在实战里根本没有生效过——一只怪物理论上
 * 可以攻击 + 疾走 + 回避全做完。这里补上调用链。
 */

/** 令牌当前回合槽；老令牌没有该字段时按全新回合处理 */
export function slotsOf(token: TokenState): TurnSlots {
  return token.slots ?? emptyTurnSlots();
}

export type TokenActionResult =
  | { ok: true; token: TokenState; note: string; slots: TurnSlots }
  | { ok: false; reason: 'incapacitated' | 'no-action' | 'no-bonus-action'; message: string };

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
    // 动作自带的持续效果（turn.ts 里的同一套口径）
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
 * 新回合：清空该令牌的已移动量与全部动作槽。
 *
 * 对外表现为「轮到你时你又是完整的」。反应按规则「到你下个回合开始」恢复，
 * 因此一并清掉；推进一格就是某人回合的开始，多清一次是宽松方向的无害简化。
 */
export function resetTokenTurn(token: TokenState): TokenState {
  return { ...token, movedFt: 0, slots: emptyTurnSlots() };
}
