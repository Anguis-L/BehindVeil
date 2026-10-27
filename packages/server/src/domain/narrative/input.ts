import type { CharacterCardV3, NarrativeGuidance, Session } from '@behindveil/shared';
import type { NarrativeInput } from '../../pipeline/types.js';

/**
 * 叙事引导输入装配（M14 / T-M14-03）。
 *
 * 门禁 G-M14「可关断红线」要求：`narrativeGuidance` 关着、或 KP 卡没有 narrative
 * 字段时，最终 messages 必须与 v3.0 同 fixture **逐字节一致**。因此本函数在
 * 不该注入时返回 `undefined`（而不是空对象），让管线整段跳过 S1.5。
 *
 * 判定顺序（任一不满足即不注入）：
 * 1. 会话设置 `narrativeGuidance === true`（缺省关；开团时若模组带 narrative，
 *    handleSessionStart 会把该开关补成 true，见 socket.ts）；
 * 2. KP 卡 `extensions.aidle.narrative` 存在。
 */

/** 从 KP 卡取叙事引导定义；无则为 undefined */
export function narrativeGuidanceOf(card: CharacterCardV3): NarrativeGuidance | undefined {
  return card.data.extensions.aidle?.narrative;
}

/**
 * 组装管线输入。返回 undefined = 不注入（行为 = v3.0）。
 *
 * `stalled` 由停滞检测（T-M14-08）在调用侧算出后传入；本函数只做开关与取数，
 * 不做判定，保持纯函数便于测试。
 */
export function buildNarrativeInput(
  session: Session,
  card: CharacterCardV3,
  opts: { stalled?: boolean; stallRounds?: number; repeatConstraint?: string } = {},
): NarrativeInput | undefined {
  if (session.settings.narrativeGuidance !== true) return undefined;
  const guidance = narrativeGuidanceOf(card);
  if (guidance === undefined) return undefined;

  const input: NarrativeInput = { guidance };
  if (session.narrativeProgress !== undefined) input.progress = session.narrativeProgress;
  if (opts.stalled === true) {
    input.stalled = true;
    input.stallRounds = opts.stallRounds ?? 1;
  }
  if (opts.repeatConstraint !== undefined && opts.repeatConstraint !== '') {
    input.repeatConstraint = opts.repeatConstraint;
  }
  return input;
}
