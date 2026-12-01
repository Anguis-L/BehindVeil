import type { NarrativeGuidance } from '@behindveil/shared';

/**
 * `adviseCheck` 与 `checkHints` 的**一致性校验**（P3-1）。
 *
 * ## 为什么需要它
 * `adviseCheck` 是**冗余旧字段**：它的信息量完全被 `checkHints.length > 0` 覆盖
 * （= 「本节点有没有建议的检定」）。而引擎**只读 `checkHints`**
 * （`pipeline/stages.ts:349-350` 注入 KP、`:423` 的 `hasCheckHints`），
 * **从不读 `adviseCheck`** ⇒ 两者一旦漂移，`adviseCheck` 就变成一句**说错话的注释**，
 * 下一个人读到 `false` 会以为「这节点不建议检定」，而 `checkHints` 里明明躺着 3 条。
 *
 * ## 为什么在**加载期**校验，而不是渲染期
 * 判据只该出现一次。加载期拒掉坏包，作者当场就知道写得不对；
 * 渲染期反复检查既浪费、又会被当成「运行时保护」而没人去看日志。
 * **同类的先例**：`loadModule` 里已有的「KP 卡玩家卡数值技能名校验」
 * （`skillValidationErrorOfSheet`）就是加载期拒 —— 本函数与它并排调用。
 *
 * ## ⚠️ 「字段缺省」也算 `false`
 * `adviseCheck` 的 schema 是 `z.boolean().default(false)` ⇒ **不写 = false**。
 * 所以「有 checkHints 但没写 adviseCheck」**同样会被拒** —— **这是有意的**：
 * 「写了 3 条检定建议却没表态要检定」正是要防的那种漂移。
 *
 * @returns 不一致时返回**可操作**的中文原因（告诉作者怎么改）；全部一致返回 `null`
 */
export function narrativeAdviseCheckErrorOf(narrative: NarrativeGuidance | null): string | null {
  if (narrative === null) return null;
  for (const beat of narrative.beats) {
    const hasHints = beat.checkHints.length > 0;
    // schema 缺省即 false —— 用 `?? false` 显式表达这件事（见上面注释）
    const advise = beat.adviseCheck ?? false;
    if (advise === hasHints) continue;
    // ⚠️ 错误信息的第一读者是「刚写错的那个人」，所以要说**该怎么办**，不只是「规则是什么」
    if (hasHints) {
      return `叙事节点「${beat.title}」（${beat.id}）的 adviseCheck 是 false，但它写了 ${beat.checkHints.length} 条 checkHints —— 如果你确实想在这个节点建议检定，请写 "adviseCheck": true；如果不想，请删除这些 checkHints。`;
    }
    return `叙事节点「${beat.title}」（${beat.id}）的 adviseCheck 是 true，但 checkHints 是空的 —— 请补上具体的检定建议（写清「何时该检定 + 检定什么」），或者把 "adviseCheck" 改成 false。`;
  }
  return null;
}
