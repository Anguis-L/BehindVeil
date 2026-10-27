import type { Message } from '@behindveil/shared';

/**
 * 停滞检测（M14 / T-M14-08，FR-47 / ADR-4-08）。
 *
 * 真团反馈里「玩家说『等』，KP 就继续描述」是叙事断档的典型形态：没有新输入，
 * KP 也不推动，回合空转。本模块判定「玩家已连续若干轮没有实质推进」，供 S1.5
 * 注入强制推进约束。
 *
 * **决议 3 红线**：不引入定时器型 KP 主动回合（与「回合容易断」那条线正面相撞，
 * 且无人房间成本不可控）。检测只在**玩家发言后的下一轮**生效——是「这一轮别
 * 原地打转」，不是「没玩家也替他们跑」。
 *
 * 判定两条并行，任一命中即算停滞：
 * 1. **等待类词表**：整条发言极短且落在等待语义里（等/继续/看着/别动…）；
 * 2. **语义高度相似**：与上一条玩家发言的关键词重合度 ≥ 阈值（连续 N 轮）。
 */

/** 等待类词表（整句只有这些、且长度很短 → 无实质动作） */
const WAIT_WORDS = [
  '等',
  '等等',
  '再等',
  '再等等',
  '等一下',
  '继续',
  '看着',
  '听着',
  '别动',
  '不动',
  '观察',
  '待着',
  '原地',
  '不动声色',
  '嗯',
  '哦',
  '过',
  '等待',
];

/** 判定为「极短发言」的字数上限（超过这个长度多半带了具体动作） */
const SHORT_UTTERANCE_MAX = 12;

/**
 * 连续相似多少次「发言切换」算停滞。
 *
 * 取 1：两条相邻的玩家发言高度相似（玩家在重复自己）就已经是「没有推进」的
 * 强信号，等三条会把一次空转拖成两轮空转。要更保守可上调，但 0 无意义。
 */
export const STALL_ROUNDS_THRESHOLD = 1;

/** 关键词重合度阈值（Jaccard） */
export const STALL_SIMILARITY_THRESHOLD = 0.6;

export interface StallState {
  /** 是否判定为停滞（本轮应强制推进） */
  stalled: boolean;
  /** 连续停滞轮数（未停滞为 0） */
  rounds: number;
  /** 判定依据（进 trace 与日志，便于解释「为什么这轮催了 KP」） */
  reason: 'wait-word' | 'similar-utterance' | null;
}

const NO_STALL: StallState = { stalled: false, rounds: 0, reason: null };

/** 取玩家（非 KP/非系统）的 IC 发言，按时间正序 */
function playerUtterances(messages: Message[], limit: number): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (m.type !== 'ic') continue;
    const content = (m.content ?? '').trim();
    if (content === '') continue;
    out.push(content);
  }
  return out.slice(-limit);
}

/** 是否是一条「只表示等待/继续」的极短发言 */
export function isWaitUtterance(text: string): boolean {
  const t = text.trim().replace(/[。，、！？!?.,\s~～…]/g, '');
  if (t === '') return true;
  if (t.length > SHORT_UTTERANCE_MAX) return false;
  return WAIT_WORDS.some((w) => t === w || t.startsWith(w));
}

/** 粗粒度关键词：中文按二元字组，英文/数字按词（无需分词依赖） */
export function keywordsOf(text: string): Set<string> {
  const cleaned = text.replace(/[^\p{Script=Han}a-zA-Z0-9]/gu, ' ').toLowerCase();
  const out = new Set<string>();
  for (const token of cleaned.split(/\s+/)) {
    if (token === '') continue;
    const han = token.match(/\p{Script=Han}/gu);
    if (han && han.length >= 2) {
      for (let i = 0; i + 1 < han.length; i += 1) out.add(han[i]! + han[i + 1]!);
    } else if (token.length >= 2) {
      out.add(token);
    }
  }
  return out;
}

/** Jaccard 相似度；任一为空集返回 0（无证据不算相似） */
export function similarity(a: string, b: string): number {
  const ka = keywordsOf(a);
  const kb = keywordsOf(b);
  if (ka.size === 0 || kb.size === 0) return 0;
  let inter = 0;
  for (const k of ka) if (kb.has(k)) inter += 1;
  return inter / (ka.size + kb.size - inter);
}

/**
 * 计算停滞状态。只看**最近若干条玩家 IC 发言**，够判就够用——
 * 不需要全量历史（也避免长团下 O(n) 扫描）。
 */
export function detectStall(
  messages: Message[],
  opts: { threshold?: number; similarityThreshold?: number } = {},
): StallState {
  const roundsNeeded = opts.threshold ?? STALL_ROUNDS_THRESHOLD;
  const simThreshold = opts.similarityThreshold ?? STALL_SIMILARITY_THRESHOLD;
  // 多看两条：判定 roundsNeeded 轮连续相似需要 roundsNeeded+1 条做比较
  const recent = playerUtterances(messages, roundsNeeded + 2);
  if (recent.length === 0) return NO_STALL;

  const last = recent[recent.length - 1]!;

  // ① 等待类词：单条即可判定（「等」本身就是最强的停滞信号）
  if (isWaitUtterance(last)) {
    // 连续几条都是等待词才算「连续停滞」，单条只看作本轮停滞
    let consecutive = 1;
    for (let i = recent.length - 2; i >= 0; i -= 1) {
      if (isWaitUtterance(recent[i]!)) consecutive += 1;
      else break;
    }
    return {
      stalled: true,
      rounds: Math.min(consecutive, 9),
      reason: 'wait-word',
    };
  }

  // ② 语义高度相似：连续 N 轮与上一条高度重合
  let consecutive = 0;
  for (let i = recent.length - 1; i > 0; i -= 1) {
    if (similarity(recent[i]!, recent[i - 1]!) >= simThreshold) consecutive += 1;
    else break;
  }
  if (consecutive >= roundsNeeded) {
    return { stalled: true, rounds: Math.min(consecutive, 9), reason: 'similar-utterance' };
  }

  return NO_STALL;
}
