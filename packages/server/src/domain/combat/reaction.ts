import { REACTION_TRIGGER_LABELS, type Spell } from '@behindveil/shared';

/**
 * 反应法术的可用性判定（M24）。
 *
 * ## 规则书口径
 *
 * 反应法术（全库 4 条）的施法时间是「反应」，规则是**只在特定触发条件满足时可用**，
 * 且反应每轮只有一个（「当你执行了一个反应后，直至你的下个回合开始，你都不能再次执行反应」）。
 *
 * 之前的实现只把「用动作施放反应法术」拒掉了（否则等于白送一次护盾术），
 * 但没有回答**什么时候可以施**。本模块补上这一环：把「刚刚发生了什么」归一成
 * 一个事件，再看这道法术的 `triggerKind` 是否与之匹配。
 *
 * ## 边界（重要）
 *
 * 本模块**只判定「这次施法是否被允许」**，不做任何结算：
 * 护盾术的 AC+5、炼狱叱喝的豁免与伤害、法术反制的对抗，仍由各自的既有链路处理。
 * 触发事件由网关在真实动作发生时构造（例如攻击命中后），不是由客户端声明——
 * 否则玩家可以随时声称「我刚被命中」。
 */

/**
 * 触发事件：刚刚发生的、可能让某个反应法术生效的事情。
 *
 * 刻意做成**闭集**：规则书里 4 条反应法术只对应这几种情形，多一种都是编造。
 */
export const REACTION_EVENTS = [
  /** 某个生物被攻击命中（含施法者自己） */
  'hit-by-attack',
  /** 某个生物被当作魔法飞弹的目标 */
  'targeted-by-magic-missile',
  /** 某个生物受到伤害，且伤害来源在 60 尺内可见 */
  'damaged-by-visible-creature',
  /** 某个生物正在坠落 */
  'falling',
  /** 某个生物正在施展法术 */
  'creature-casts-spell',
] as const;
export type ReactionEvent = (typeof REACTION_EVENTS)[number];

/** 一次触发事件的上下文 */
export interface ReactionEventContext {
  event: ReactionEvent;
  /** 事件涉及的生物令牌 id（被命中的、受伤的、坠落的、施法的） */
  subjectTokenId?: string;
  /** 施法者与事件涉及者的距离（尺）；需要「60 尺内可见」的触发用它判 */
  distanceFt?: number;
  /** 施法者是否能看到事件涉及者（无视线建模时由调用方按状态判定：目盲/隐形/遮蔽） */
  visible?: boolean;
}

/** 判定结果 */
export interface ReactionAvailability {
  /** 这道法术现在能不能施 */
  allowed: boolean;
  /** 不允许时的可读原因 */
  reason?: string;
  /** 允许时：触发条件的说明（进系统提示） */
  triggerLabel?: string;
}

/**
 * 这道法术的触发条件是否被给定事件满足。
 *
 * 匹配规则（每条都来自规则书原文）：
 * - 护盾术 `hit-by-attack`：需要「被攻击命中」
 * - 护盾术 `targeted-by-magic-missile`：需要「成为魔法飞弹的目标」
 *   （护盾术原文两种触发都有；数据里存的是主触发，这里两种都接受）
 * - 炼狱叱喝 `damaged-by-visible-creature`：需要「受到伤害」且**来源在 60 尺内可见**
 * - 羽落术 `falling`：需要「坠落」，且**你或 60 尺内可见生物**
 * - 法术反制 `creature-casts-spell`：需要「看见 60 尺内生物施法」
 */
export function reactionTriggeredBy(spell: Spell, ctx: ReactionEventContext): ReactionAvailability {
  const trigger = spell.castingTime.triggerKind;
  if (trigger === undefined) {
    return {
      allowed: false,
      reason: `${spell.name}的触发条件无法自动判定（数据里没有结构化触发条件）`,
    };
  }

  // 护盾术的两种触发：数据里存主触发（被攻击命中），魔法飞弹是附加情形。
  // 这里两种都接受——规则书原文是「被攻击命中**或**被作为魔法飞弹的目标」。
  const accepted = new Set<ReactionEvent>([trigger]);
  if (trigger === 'hit-by-attack') accepted.add('targeted-by-magic-missile');

  if (!accepted.has(ctx.event)) {
    return {
      allowed: false,
      reason: `${spell.name}只能在${REACTION_TRIGGER_LABELS[trigger]}使用，当前没有满足该条件`,
    };
  }

  // 需要「60 尺内可见」的三类触发（坠落/受伤/施法）逐一校验。
  const needsVisibleRange =
    trigger === 'falling' ||
    trigger === 'damaged-by-visible-creature' ||
    trigger === 'creature-casts-spell';
  if (needsVisibleRange) {
    if (ctx.visible === false) {
      return {
        allowed: false,
        reason: `${spell.name}只能对你能看见的生物使用，当前你看不见它`,
      };
    }
    if (ctx.distanceFt !== undefined && ctx.distanceFt > 60) {
      return {
        allowed: false,
        reason: `${spell.name}只能对 60 尺内的生物使用，当前距离 ${ctx.distanceFt} 尺`,
      };
    }
  }

  return { allowed: true, triggerLabel: REACTION_TRIGGER_LABELS[trigger] };
}

/**
 * 反应法术是否可用（含「本回合反应是否已用」这条）。
 *
 * 反应每轮只有一个：规则书原文「当你执行了一个反应后，直至你的下个回合开始，
 * 你都不能再次执行反应」。这条与触发条件独立——两者都满足才可施。
 */
export function canCastReaction(input: {
  spell: Spell;
  ctx: ReactionEventContext;
  /** 本回合/本轮反应是否已用（来自令牌 `slots.reactionUsed`） */
  reactionUsed?: boolean;
  /** 施法者是否失能（失能不能用反应） */
  incapacitated?: boolean;
}): ReactionAvailability {
  if (input.incapacitated === true) {
    return { allowed: false, reason: '处于失能状态，无法使用反应' };
  }
  if (input.reactionUsed === true) {
    return { allowed: false, reason: '本轮的反应已经用过了（每轮只有一个反应）' };
  }
  return reactionTriggeredBy(input.spell, input.ctx);
}

/** 这是不是一道反应法术（网关据此决定走反应链路还是普通施法） */
export function isReactionSpell(spell: Spell): boolean {
  return spell.castingTime.kind === 'reaction';
}

/** 一句话说明某道反应法术的触发条件（界面与 KP 提示用） */
export function describeReactionTrigger(spell: Spell): string {
  const trigger = spell.castingTime.triggerKind;
  if (trigger === undefined) return `${spell.name}：触发条件未结构化`;
  return `${spell.name}：${REACTION_TRIGGER_LABELS[trigger]}`;
}
