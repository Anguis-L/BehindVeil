/**
 * 「附加骰怎么接进骰式」的**唯一口径**（M25 / P2-12）。
 *
 * 为什么单独一个文件：附加骰现在有**三条**来源（`attackSaveBonusExpr` / `saveBonusExpr` /
 * `checkBonusExpr`）与**一个带符号**约定（正骰 `1d4`、惩罚 `-1d4`），而接法要出现在
 * 四个入口（`resolveSave` / `resolveAttack` / `resolveCheck` / `planAttack`）。
 * 如果每处各写一遍 `` `+${expr}` ``，负骰就会拼出 `+-1d4` 这种骰子引擎不接受的写法，
 * 而且「惩罚也是一条独立骰」这件事会在某一处悄悄退化成固定加值。**收在这里一处**。
 *
 * 约定：
 * - `bonus` 为 `undefined` / 空串 → 原样返回 `base`（**零迁移**：没有附加骰时逐字不变）；
 * - `bonus` 以 `-` 开头 → 直接相接（`1d20+5` + `-1d4` = `1d20+5-1d4`）；
 * - 其余 → 前面补 `+`（`1d20+5` + `1d4` = `1d20+5+1d4`）。
 *
 * 骰子引擎会把 `1d4` / `-1d4` 当作**独立的一条骰**掷出并计入总值
 * （所以审计流水里看得见那颗 d4，而不是被折成一个固定加值）。
 */
export function joinBonusExpr(base: string, bonus: string | undefined): string {
  if (bonus === undefined || bonus === '') return base;
  return `${base}${bonus.startsWith('-') ? '' : '+'}${bonus}`;
}

/**
 * 把多条带符号骰式并成**一条**（`['1d4', '-1d4']` → `1d4-1d4`）；
 * 一条都没有时返回 `undefined`（调用方据此走「没有附加骰」的原路径）。
 */
export function sumBonusExpr(exprs: ReadonlyArray<string | undefined>): string | undefined {
  const kept = exprs.filter((v): v is string => v !== undefined && v !== '');
  if (kept.length === 0) return undefined;
  return kept.map((e, i) => (i === 0 || e.startsWith('-') ? e : `+${e}`)).join('');
}
