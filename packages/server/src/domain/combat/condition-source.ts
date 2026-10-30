import {
  TOKEN_PC_PREFIX,
  type BattleMapState,
  type ConditionState,
  type StateBoard,
} from '@behindveil/shared';

/**
 * 「这个令牌身上有哪些状态」的唯一口径（T-M22-07）。
 *
 * 两处来源是历史原因，不是设计：
 * - PC 的状态进状态板 `board.pcs[key].conditions`——PC 的数值权威在状态板；
 * - 怪物没有角色卡，状态只能挂在战术地图的令牌上 `token.conditions`。
 *
 * 收敛点就在这里。后续所有消费方（战术候选、攻击规划、行动经济……）都该走它，
 * 不要再各自手写 `pc:` / `mon:` 前缀判断——每多一处手写判断，就多一处漏掉的状态
 * （历史上正是这样漏出「失能的怪照样生成攻击候选、被擒抱的怪照样满场跑」的）。
 *
 * 找不到状态板条目 / 令牌时返回空数组，与既有的 `token.conditions ?? []` 同口径。
 */
export function conditionsOf(
  board: StateBoard,
  map: BattleMapState,
  tokenId: string,
): ConditionState[] {
  if (tokenId.startsWith(TOKEN_PC_PREFIX)) {
    return board.pcs[tokenId.slice(TOKEN_PC_PREFIX.length)]?.conditions ?? [];
  }
  // mon:<id> 的状态挂在地图令牌上。PC 之外的令牌一律按这条读——
  // 不给「未知前缀」单独开分支，免得将来新增前缀时状态被静默丢弃。
  const token = map.tokens.find((t) => t.id === tokenId);
  return token?.conditions ?? [];
}
