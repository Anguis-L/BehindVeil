import type { NarrativeGuidance, NarrativeProgress } from '@behindveil/shared';

/**
 * `narrative` op 的**进度推进判据**（P1-13）。
 *
 * ## 修的是什么
 * 网关原来直接照抄 AI 给的 id ✗：
 * ```ts
 * const beat = input.beatId ? guidance?.beats.find((b) => b.id === input.beatId) : undefined;
 * const nextActId = input.actId ?? beat?.actId ?? prev?.actId ?? null;
 * const nextBeatId = input.beatId ?? prev?.beatId ?? null;   // ← 查不到也照写 ✗
 * ```
 * ⇒ **进度指向一个不存在的节点** ✗（界面只能显示到「幕」）；更糟的是下面那条
 * 「上一个节点记为已完成」会被触发 ⇒ **一次坏 id 把一个真实节点误标为已访问** ✗。
 *
 * **「节点 id 是否合法」是代码该管的事实** ✓，不该由 LLM 自觉 ✗ ——
 * 而旧代码**明知道查不到**（`beat === undefined`）却还是写进去了 ✗，
 * 这就是「代码知道答案，但不使用它」。
 *
 * ## 不变量（本函数的全部职责）
 * 1. **`actId` 必须在 `guidance.acts` 里**（AI 编一个幕 id 是同一个错 ✗）；
 * 2. **`beatId` 必须在 `guidance.beats` 里**；
 * 3. **`beatId` 所属的 `actId` 必须等于进度的 `actId`** ——
 *    模组加载期已用同款校验（`NarrativeGuidanceSchema` 的 `superRefine` 检查 `beat.actId` 在 acts 里），
 *    这里把它延续到**运行时进度**上 ✓。**换幕必须把 `beatId` 置 `null`**（留着旧节点就自相矛盾）✗；
 * 4. **`visited` 只在「真的推进到一个合法的、不同的节点」时才变** ✓ ——
 *    被拒时一个字节都不动 ✓。
 *
 * ## 边界：拒写只拒「进度那一段」
 * `narrative` op 里 **scene / facts 与进度是两块独立的东西** ✓ ——
 * 一个坏 `beatId` 不该连累合法的场景与事实（那是「全拒」的过度反应）✓。
 * 所以本函数只回答「进度该写成什么」，板面由 `narrativePatch` 独立处理。
 */

export interface ProgressResolutionInput {
  /** 模组的叙事引导；`undefined` = 该模组没有节点表（此时任何 id 都无从校验） */
  guidance: NarrativeGuidance | undefined;
  /** 上一次的进度 */
  prev: NarrativeProgress | undefined;
  /** AI 声明的幕（可选） */
  actId?: string;
  /** AI 声明的节点（可选） */
  beatId?: string;
}

export interface ProgressResolution {
  /** 推进后的幕（`null` = 还没进幕） */
  actId: string | null;
  /** 推进后的节点（`null` = 幕内未进节点） */
  beatId: string | null;
  visited: string[];
  /**
   * 需要**告知**（AI 自愈 + KP 知情）的一句话；`undefined` = 一切正常。
   * ⚠️ 它**不**表示「整条指令失败」——scene/facts 照常落 ✓。
   */
  warning?: string;
}

/** 提示里最多列几个可用节点（避免把 200 个 beat 塞进上下文） */
const MAX_LISTED_BEATS = 8;

/** 节点清单文案：「标题（id x；目标 y）」——与 `stages.ts` 的注入口径一致，便于 AI 对上号 */
function describeBeat(b: { id: string; title: string }): string {
  return `「${b.title}」${b.id}`;
}

/**
 * 解析一次进度推进。
 *
 * 判定顺序（每条都对应上面的一条不变量）：
 * 1. `beatId` 给了且**查得到** ⇒ 幕由节点推出（`beat.actId`，节点比幕更具体）；
 * 2. `beatId` 给了但**查不到** ⇒ **不写节点**；幕取合法的 `actId`（换幕则节点置 `null`），
 *    并把可用节点列给 AI（这是「可自愈」的关键 ✓）；
 * 3. 只给 `actId` ⇒ 校验后写幕；**换幕时节点置 `null`**（否则节点属于旧幕，自相矛盾）；
 * 4. 什么都没给 ⇒ 原样不动。
 */
export function resolveNarrativeProgress(input: ProgressResolutionInput): ProgressResolution {
  const { guidance, prev } = input;
  const acts = guidance?.acts ?? [];
  const beats = guidance?.beats ?? [];
  const actIds = new Set(acts.map((a) => a.id));

  const prevActId = prev?.actId ?? null;
  const prevBeatId = prev?.beatId ?? null;
  const visited = [...(prev?.visited ?? [])];

  /** 把一个节点记为已完成 —— **只由「真的推进到一个合法的、不同的节点」调用** ✓ */
  const markPrevDone = (nextBeatId: string | null, advanced: boolean): void => {
    if (!advanced) return;
    if (prevBeatId === null || prevBeatId === nextBeatId) return;
    if (visited.includes(prevBeatId)) return;
    visited.push(prevBeatId);
  };

  // ---- 情形 1/2：给了 beatId ----
  if (input.beatId !== undefined) {
    const beat = beats.find((b) => b.id === input.beatId);
    if (beat !== undefined) {
      // 节点合法 ⇒ 幕由节点推出（节点更具体）；AI 同时给的 actId 与节点冲突时**以节点为准**
      const actId = beat.actId;
      markPrevDone(beat.id, true);
      const conflict =
        input.actId !== undefined && input.actId !== actId
          ? `AI 给的 actId「${input.actId}」与节点「${beat.id}」所属的幕「${actId}」不一致，已按节点所属的幕写`
          : undefined;
      return {
        actId,
        beatId: beat.id,
        visited,
        ...(conflict !== undefined ? { warning: conflict } : {}),
      };
    }

    // ---- 节点查不到：**不写节点** ----
    // 幕仍可推进（幕是独立合法信息）：只写幕、节点置 null（不变量 3）
    const actFromInput =
      input.actId !== undefined && actIds.has(input.actId) ? input.actId : undefined;
    const nextActId = actFromInput ?? prevActId;
    const actChanged = nextActId !== prevActId;
    const nextBeatId = actChanged ? null : prevBeatId;
    // 换幕（合法）时旧节点确实完成了 ⇒ 记为已访问；否则（幕没变）什么都不动
    markPrevDone(nextBeatId, actChanged);

    // 可用节点：优先「目标幕」的，其次「上一幕」的，再其次第一幕
    const actForList = acts.find((a) => a.id === nextActId) ?? acts[0];
    const pending = beats
      .filter((b) => (actForList === undefined ? false : b.actId === actForList.id))
      .filter((b) => !visited.includes(b.id))
      .slice(0, MAX_LISTED_BEATS);
    const available =
      pending.length > 0
        ? `；本幕可用节点：${pending.map(describeBeat).join('、')}`
        : '；本幕没有可推进的节点（或该模组没有节点表）';
    const actNote =
      input.actId !== undefined && actFromInput === undefined
        ? `；幕 id「${input.actId}」也不在幕表里`
        : '';
    return {
      actId: nextActId,
      beatId: nextBeatId,
      visited,
      warning: `节点 id「${input.beatId}」不在节点表里，本次未写入节点${actNote}${available}`,
    };
  }

  // ---- 情形 3：只给 actId ----
  if (input.actId !== undefined) {
    if (!actIds.has(input.actId)) {
      return {
        actId: prevActId,
        beatId: prevBeatId,
        visited,
        warning: `幕 id「${input.actId}」不在幕表里，本次未写入进度（进度保持不变）`,
      };
    }
    const actChanged = input.actId !== prevActId;
    const nextBeatId = actChanged ? null : prevBeatId;
    markPrevDone(nextBeatId, actChanged);
    return { actId: input.actId, beatId: nextBeatId, visited };
  }

  // ---- 情形 4：什么都没给 ----
  return { actId: prevActId, beatId: prevBeatId, visited };
}
