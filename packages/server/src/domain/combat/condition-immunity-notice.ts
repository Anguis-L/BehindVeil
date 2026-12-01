import type { ConditionState, Monster, StatePatch } from '@behindveil/shared';
import { conditionImmunityOf } from './condition-immunity.js';

/**
 * `state:update`（Host 手改状态板）时的**免疫提醒**（P1-11）。
 *
 * ## 为什么不拦
 * `state:update` 是 Host 的**显式覆盖**（整块覆盖语义）。**免疫是规则，不是权限** ——
 * Host 恰恰是那个可以在自己桌面上说「这次算例外」的人，平台不该替他做这个决定。
 * 拦它会让「Host 想手动加个中毒」变成做不到，而界面还不告诉他为什么（又一个静默）。
 *
 * ## 但「不拦」≠「不说」
 * **规则被覆盖这件事必须可见**：否则平台就是装作没这回事。
 * ⇒ 返回**人话提醒**，调用方必须把它播到**界面**上（`system/notice`），不能只在 console。
 *
 * ## ⚠️ 怪物的状态挂在**地图令牌**上，不在怪物实例上
 * 这是本仓的两处来源（见 `condition-source.ts`）：PC 的状态进状态板 `pcs[key].conditions`，
 * 怪物没有角色卡 ⇒ 状态挂 `map.tokens[].conditions`。所以本函数除了 `patch.monsters`
 * （实例字段补丁，**里面没有 conditions**）之外，还必须看 **`patch.map`** 里的令牌状态。
 *
 * ## 判据
 * 只提醒「**这次手改里新加上去**、且目标怪物免疫它」的那些状态 ——
 * 已经挂着的不重复提醒（否则 Host 每改一次别的东西都被唠叨一遍）。
 *
 * @param board 当前（改动前的）状态板 —— 取怪物实例的 `conditionImmunities`
 * @param map 当前（改动前的）地图 —— 取令牌的旧状态，用来判「是不是新加的」
 * @param patch Host 提交的改动
 * @returns 每一条是一句人话，如「「火焰头骨」免疫「魅惑」（…）」；空数组 = 无需提醒
 */
export function monsterImmunityNotices(
  board: { monsters?: Record<string, Monster> | undefined },
  map: { tokens?: readonly { id: string; conditions?: readonly ConditionState[] }[] } | undefined,
  patch: StatePatch,
): string[] {
  const out: string[] = [];
  const before = new Map<string, Set<string>>();
  for (const token of map?.tokens ?? []) {
    before.set(token.id, new Set((token.conditions ?? []).flatMap((c) => (c.id ? [c.id] : []))));
  }
  for (const token of patch.map?.tokens ?? []) {
    const old = before.get(token.id) ?? new Set<string>();
    for (const condition of token.conditions ?? []) {
      if (condition.id === undefined) continue;
      if (old.has(condition.id)) continue; // 已经挂着的不重复提醒
      const key = token.id.startsWith('mon:') ? token.id.slice('mon:'.length) : '';
      const monster = key === '' ? undefined : board.monsters?.[key];
      if (monster === undefined) continue;
      const immune = conditionImmunityOf(monster, condition.id);
      if (immune !== null) out.push(immune);
    }
  }
  return out;
}
