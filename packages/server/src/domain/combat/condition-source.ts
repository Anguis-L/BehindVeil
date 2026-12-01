import {
  TOKEN_PC_PREFIX,
  type BattleMapState,
  type ConditionState,
  type SpellEffect,
  type StateBoard,
  type StatePatch,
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
  /**
   * 只对**非 PC** 令牌需要（PC 的权威在状态板）；调用方手边没有地图时传 `undefined` 即可
   * ——与孪生 `spellEffectsOf` 同口径（P1-11 起两对函数签名一致）。
   */
  map: BattleMapState | undefined,
  tokenId: string,
): ConditionState[] {
  if (tokenId.startsWith(TOKEN_PC_PREFIX)) {
    return board.pcs[tokenId.slice(TOKEN_PC_PREFIX.length)]?.conditions ?? [];
  }
  // mon:<id> 的状态挂在地图令牌上。PC 之外的令牌一律按这条读——
  // 不给「未知前缀」单独开分支，免得将来新增前缀时状态被静默丢弃。
  if (map === undefined) return [];
  const token = map.tokens.find((t) => t.id === tokenId);
  return token?.conditions ?? [];
}

/**
 * 把状态**写回正确的容器**——`conditionsOf` 的写侧孪生（M25 / P2-9 修的缺口）。
 *
 * 为什么必须有它：`hold person` / `blindness` 这类**对敌人施放**的法术，
 * 状态要落在**怪物的地图令牌**上（`token.conditions`），而不是状态板的 PC 里。
 * 2026-10-31 的实测缺陷正是「只有 `applySpellEffects(pc, …)` 这一个调用点」——
 * 单测只覆盖 PC 目标所以绿着，而真实用途（对地精放定身类人）**静默无效**。
 *
 * 与读侧同一收敛点：读 `conditionsOf`、写 `withConditions`，不要再手写前缀判断。
 * 找不到状态板条目 / 令牌 → 返回 `null`，调用方据此跳过（**不静默写到错的地方**）。
 */
export function withConditions(
  board: StateBoard,
  /**
   * PC 目标不需要它（权威在状态板）；写**非 PC**令牌时它是必须的，缺省则返回 `null`。
   * 与孪生 `withSpellEffects` 同口径（P1-11 起两者签名一致）——这样「手边没有地图、
   * 只落 PC 状态」的调用方（如 `specialActionStatusPatch`）也能走同一个收敛点，
   * 不必再手写一份 `pcs[key].conditions`。
   */
  map: BattleMapState | undefined,
  tokenId: string,
  next: readonly ConditionState[],
): StatePatch | null {
  if (tokenId.startsWith(TOKEN_PC_PREFIX)) {
    const key = tokenId.slice(TOKEN_PC_PREFIX.length);
    const pc = board.pcs[key];
    if (pc === undefined) return null;
    return { pcs: { [key]: { ...pc, conditions: [...next] } } };
  }
  if (map === undefined) return null;
  const token = map.tokens.find((t) => t.id === tokenId);
  if (token === undefined) return null;
  return {
    map: {
      ...map,
      tokens: map.tokens.map((t) => (t.id === tokenId ? { ...t, conditions: [...next] } : t)),
    },
  };
}

/**
 * 「这个令牌身上有哪些法术效果」的唯一口径（P2-12）——与 `conditionsOf` **并排**。
 *
 * 为什么放在同一处：**同样的两处分家**——PC 的数值权威在状态板
 * （`board.pcs[key].spellEffects`），而怪物没有角色卡，效果只能挂在它的令牌上
 * （`token.spellEffects`，P2-12 新加；`bane` / 灾祸术的目标正是**怪物**）。
 *
 * **不要手写 `pc:` / `mon:` 前缀判断**：`conditionsOf` 那边已经吃过这个亏
 * （历史上正是各自手写前缀，漏掉了怪物身上的状态）。读 `spellEffectsOf`、
 * 写 `withSpellEffects`；将来新增令牌前缀时这两个函数一起改。
 */
export function spellEffectsOf(
  board: StateBoard,
  /** 只对**非 PC** 令牌需要（PC 的权威在状态板）；调用方手边没有地图时传 `undefined` 即可 */
  map: BattleMapState | undefined,
  tokenId: string,
): SpellEffect[] {
  if (tokenId.startsWith(TOKEN_PC_PREFIX)) {
    return board.pcs[tokenId.slice(TOKEN_PC_PREFIX.length)]?.spellEffects ?? [];
  }
  if (map === undefined) return [];
  const token = map.tokens.find((t) => t.id === tokenId);
  return token?.spellEffects ?? [];
}

/**
 * `spellEffectsOf` 的写侧孪生（P2-12）：PC 进状态板、其余进地图令牌。
 * 找不到状态板条目 / 令牌 → 返回 `null`，调用方据此跳过（**不静默写到错的地方**）。
 * 传空数组即「清掉这条效果」（字段会被移除，而不是留一个空数组——零迁移口径）。
 */
export function withSpellEffects(
  board: StateBoard,
  /** PC 目标不需要它（权威在状态板）；写**非 PC**令牌时它是必须的，缺省则返回 `null` */
  map: BattleMapState | undefined,
  tokenId: string,
  next: readonly SpellEffect[],
): StatePatch | null {
  if (tokenId.startsWith(TOKEN_PC_PREFIX)) {
    const key = tokenId.slice(TOKEN_PC_PREFIX.length);
    const pc = board.pcs[key];
    if (pc === undefined) return null;
    return {
      pcs: {
        [key]: {
          ...pc,
          ...(next.length === 0 ? { spellEffects: undefined } : { spellEffects: [...next] }),
        },
      },
    };
  }
  if (map === undefined) return null;
  const token = map.tokens.find((t) => t.id === tokenId);
  if (token === undefined) return null;
  return {
    map: {
      ...map,
      tokens: map.tokens.map((t) =>
        t.id === tokenId
          ? {
              ...t,
              ...(next.length === 0 ? { spellEffects: undefined } : { spellEffects: [...next] }),
            }
          : t,
      ),
    },
  };
}
