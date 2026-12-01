import { z } from 'zod';

/**
 * KP 叙事引导契约（M14 / T-M14-02，FR-41 / ADR-4-02）。
 *
 * 解决的问题：v3.0 的 KP 只知道「最近几条消息 + 冻结的开场场景」，不知道自己
 * 站在哪一幕、这一幕要达成什么、下一跳是什么。实测（2026-10-27，LMoP 7 轮）：
 * 状态板 `version` 全程 0，KP 靠「临时编事件」推进节奏。
 *
 * 设计约束（决议 4）：挂在 `extensions.aidle.narrative`，**可选字段**，
 * 不 bump `MODULE_API_VERSION`、不新增模组第四件套。存量模组不填 → 行为 = v3.0。
 *
 * 红线（决议 2）：本契约只描述**叙事性结构**（幕、节点、职责、文风），
 * 不承载任何数值、概率或判定结论。数值永远走 check/damage/heal/sanity/resource。
 */

/** 幕：一段有明确目标与退出的剧情单元 */
export const NarrativeActSchema = z.object({
  /** 幕标识，全模组内唯一（如 "act-1-goblin-arrows"） */
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  /** 这一幕要达成的目标（给 KP 看的一句话） */
  goal: z.string().min(1).max(300),
  /**
   * 退出条件：满足即表示这一幕可以结束（自然语言，KP 自行判断）
   * 例：「玩家已抵达凡达林」或「已救出西尔达」
   */
  exitCriteria: z.string().max(300).optional(),
});
export type NarrativeAct = z.infer<typeof NarrativeActSchema>;

/** 节点：幕内的一个可玩单元（一次遭遇 / 一次对话 / 一个地点） */
export const NarrativeBeatSchema = z.object({
  id: z.string().min(1).max(64),
  /** 所属幕 id */
  actId: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  /** 这个节点要达成什么 */
  goal: z.string().min(1).max(300),
  /**
   * 触发提示（KP 据此判断玩家是否已进入本节点）
   * 纯叙事描述，不含数值
   */
  triggerHints: z.array(z.string().max(160)).max(8).default([]),
  /**
   * 本节点建议的检定（T-M14-07）：给 KP 的提示，不是强制
   * 只写「何时该检定 + 检定什么」，DC 由 KP 按情境定
   */
  checkHints: z.array(z.string().max(200)).max(8).default([]),
  /** 进入本节点时给 KP 的一句话提示 */
  onEnterHint: z.string().max(300).optional(),
  /** 本节点解决后给 KP 的一句话提示（下一跳指向） */
  onResolveHint: z.string().max(300).optional(),
  /**
   * 是否建议在此请求检定（快捷标记；具体检什么写在 checkHints）
   * 缺省 false：不强制每节点都有检定
   *
   * ⚠️ **引擎不读本字段** —— 真正的判定是 `pipeline/stages.ts` 里的
   * `checkHints.length > 0`（见 `:349-350` 注入 KP、`:423` 的 `hasCheckHints`）。
   * 本字段**只作加载期一致性校验**（必须与 `checkHints.length > 0` 一致，
   * 见 `domain/module/narrative-consistency.ts`），**不要把它当成行为开关**。
   *
   * **为什么不干脆删掉**：删字段会破坏既有模组包（v3 兼容），而且它是**给人看的意图标记**。
   * **为什么不「实现它」**：它**没有独立信息量**（≡ `checkHints.length > 0`）⇒
   * 消费它只会制造「同一事实两个来源」——那正是我们杀了一年的病。
   */
  adviseCheck: z.boolean().default(false),
});
export type NarrativeBeat = z.infer<typeof NarrativeBeatSchema>;

/**
 * 文风护栏（T-M14-04）：把「不要复读、不要模板化」写成一等公民。
 * 服务端另有确定性检测器（domain/narrative/repetition.ts）兜底。
 */
export const NarrativeStyleGuardsSchema = z.object({
  /** 禁止连续以同一组选项清单收尾 */
  forbidOptionListEnding: z.boolean().default(true),
  /** 禁止与最近若干段出现逐字重复的收尾句 */
  forbidVerbatimRepeat: z.boolean().default(true),
  /** 重复检测的比对段数（与最近 N 段比） */
  repeatWindow: z.number().int().min(1).max(10).default(3),
  /** 语言一致性：正文不得中英夹杂 */
  forbidMixedLanguage: z.boolean().default(true),
});
export type NarrativeStyleGuards = z.infer<typeof NarrativeStyleGuardsSchema>;

/**
 * KP 叙事引导总契约。
 *
 * 全部字段可选：一份只写 `acts` 的模组也能用（beats 留空 = 只有幕级引导）。
 */
export const NarrativeGuidanceSchema = z
  .object({
    /**
     * 职责白名单（T-M14-02）：给 KP 的行为约束，逐条注入 system。
     * 例：「每幕至少推进一个节点」「不得连续两段以选项清单收尾」
     */
    duties: z.array(z.string().max(200)).max(12).default([]),
    /** 幕列表（按推进顺序） */
    acts: z.array(NarrativeActSchema).max(30).default([]),
    /** 节点列表 */
    beats: z.array(NarrativeBeatSchema).max(200).default([]),
    /** 文风护栏 */
    styleGuards: NarrativeStyleGuardsSchema.optional(),
    /**
     * 开场引导（M14 把 `initState.opening` 的消费点收编到这里）：
     * 开团首轮注入，告诉 KP 从哪里开始、先给玩家什么画面。
     */
    opening: z.string().max(2000).default(''),
  })
  .superRefine((val, ctx) => {
    // beats.actId 必须指向存在的 act（模组作者手写时最容易错的引用）
    const actIds = new Set(val.acts.map((a) => a.id));
    val.beats.forEach((beat, i) => {
      if (!actIds.has(beat.actId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['beats', i, 'actId'],
          message: `beat「${beat.id}」的 actId「${beat.actId}」在 acts 中不存在`,
        });
      }
    });
    // act.id / beat.id 唯一
    const dupAct = findDuplicate(val.acts.map((a) => a.id));
    if (dupAct !== null) {
      ctx.addIssue({ code: 'custom', path: ['acts'], message: `act id 重复：「${dupAct}」` });
    }
    const dupBeat = findDuplicate(val.beats.map((b) => b.id));
    if (dupBeat !== null) {
      ctx.addIssue({ code: 'custom', path: ['beats'], message: `beat id 重复：「${dupBeat}」` });
    }
  });
export type NarrativeGuidance = z.infer<typeof NarrativeGuidanceSchema>;

function findDuplicate(ids: string[]): string | null {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) return id;
    seen.add(id);
  }
  return null;
}

/**
 * 叙事进度（会话级）：KP 声明推进到哪里，服务端记账，Host 可覆盖（决议 1）。
 *
 * 存 `session.narrativeProgress`；缺省 = 模组无 narrative 字段或尚未开始。
 *
 * ## ⚠️ 不变量：`beatId` 所属的幕必须等于 `actId`
 *
 * **同一条不变量在两处生效**（判据一处）：
 * - **加载期**：本文件下方 `NarrativeGuidanceSchema.superRefine` 检查每个
 *   `beat.actId` 都在 `acts` 里（模组作者手写引用最容易错的地方）；
 * - **运行期**：`packages/server/src/domain/narrative/progress.ts` 的
 *   `resolveNarrativeProgress` 检查「写进来的 `beatId` 是否在 `beats` 里、
 *   它的 `actId` 是否就是进度的 `actId`」。
 *
 * ⇒ **换幕时必须把 `beatId` 置 `null`** —— 留着上一幕的节点会让进度自相矛盾
 * （节点不属于当前幕）。**这不是特例，是不变量的直接推论**：
 * `actId` 变了而 `beatId` 没变 ⇒ 不变量被破坏 ✗。
 */
export const NarrativeProgressSchema = z.object({
  /** 当前幕 id；null = 尚未进入任何幕 */
  actId: z.string().min(1).max(64).nullable(),
  /** 当前节点 id；null = 幕内但未进入具体节点 */
  beatId: z.string().min(1).max(64).nullable(),
  /** 已完成节点 id 列表（按完成顺序，去重） */
  visited: z.array(z.string().min(1).max(64)).max(200).default([]),
  /** 最后更新者：kp=KP 声明推进；host=Host 手动纠正（决议 1 要求可覆盖） */
  updatedBy: z.enum(['kp', 'host']).default('kp'),
});
export type NarrativeProgress = z.infer<typeof NarrativeProgressSchema>;

/** 空进度（未开始） */
export function emptyNarrativeProgress(): NarrativeProgress {
  return { actId: null, beatId: null, visited: [], updatedBy: 'kp' };
}
