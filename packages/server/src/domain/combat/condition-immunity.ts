import { CONDITION_LABELS, type ConditionId } from '@behindveil/shared';

/**
 * 怪物状态免疫（P1-11）——**唯一的判定口径**。
 *
 * ## 为什么需要它
 * LMoP 附录给每只怪写了「状态免疫」（11/31 块有值，如火焰头骨免疫
 * 魅惑/恐慌/麻痹/中毒/倒地）。卡上没这一栏时，**该免疫的怪会被状态命中** ✗ ——
 * 数值正确性问题，与 A8（豁免 +0）同族。
 *
 * ## 为什么收敛成一个函数（而不是在每个落状态的地方手写判断）
 * 「施加状态」在本仓有**三个入口**（P1-11 实测）：
 * 1. `socket.ts` 的施法主路径 → 走 `withConditions`（唯一写侧收敛点）；
 * 2. `special-actions.ts` 的 `specialActionStatusPatch` → **历史第二写入口**，手写
 *    `conditions: [...pc.conditions, ...added]`（P1-11 起改走 `withConditions`）；
 * 3. `state:update`（Host 手改状态板）—— **刻意不拦**（见下）。
 * 手写判断的话，漏一处就是「修一半」（task-47 那次就是四条路径）。
 *
 * ## 与 `sleepImmune` 的关系：**两件事，刻意不合并**
 * `sleepImmune` = 「不需要睡眠」（只影响睡眠术的豁免）；这里 = 「不可能处于某状态」。
 *
 * ## 「无免疫」的怪：`conditionImmunities` 缺省 ⇒ 本函数返回 `null` ⇒ 调用方照旧放行
 * （零迁移：旧卡没有该字段，行为逐字不变）。
 *
 * @param monster 目标怪物实例（**不是卡**）；`undefined` = 目标不是怪物（PC）⇒ 不拦
 * @param conditionId 要落的状态 id（自由文本状态没有 id ⇒ 不拦，与既有语义一致）
 * @returns 被免疫时返回**人话理由**（调用方必须把它播报出去，**不许静默**）；
 *          不拦时返回 `null`
 */
export function conditionImmunityOf(
  monster: { name?: string; conditionImmunities?: readonly ConditionId[] } | undefined,
  conditionId: ConditionId | undefined,
): string | null {
  if (monster === undefined) return null;
  if (conditionId === undefined) return null;
  const immune = monster.conditionImmunities;
  if (immune === undefined || immune.length === 0) return null;
  if (!immune.includes(conditionId)) return null;
  const label = CONDITION_LABELS[conditionId];
  const who = monster.name !== undefined && monster.name !== '' ? `「${monster.name}」` : '该怪物';
  return `${who}免疫「${label}」（它的卡上写了状态免疫：${label}）`;
}
