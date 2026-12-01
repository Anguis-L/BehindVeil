import type { CardEntry } from '@behindveil/shared';

/**
 * 「起始角色」卡片排列（P3 修复）。
 *
 * 病史（2026-11-01 Lead 试跑 r24-04-assigned.png）：卡库里五张 LMoP 预生成卡的**名字**里
 * 带编号（`LMoP 起始角色 ②：…`），但列表按服务端返回顺序（= 文件名首字母）渲染，
 * 于是屏幕上读出来是 **② → ④ → ③ → ⑤ → ①**。编号暗示了顺序、显示却没按它排，
 * 玩家会以为漏了或重了。
 *
 * 取舍：**编号是数据（模组作者给的），顺序是展示**——所以这里改「排序」而不是改编号。
 * 没有编号的卡（示范卡、自制卡）排在有编号的后面，彼此保持原有先后（稳定排序）。
 */

/** 圈号 ①…⑳（U+2460 起连续 20 个），用来从名字里读「起始角色」的序号 */
const CIRCLED_NUMBERS = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';

/**
 * 从卡名里读起始角色序号；没有编号返回 `Infinity`（排到最后）。
 *
 * 只看**第一个**出现的圈号：像「起始角色 ②：矮人·牧师」这种，② 就是它的序号。
 * 名字里若同时出现多个圈号（数据不规范），取第一个即可——这里不做纠正，只做排序。
 */
export function startingNumber(name: string): number {
  // 按**字符串里的先后**找第一个圈号（不是按符号表大小找最小的那个）
  for (const ch of name) {
    const index = CIRCLED_NUMBERS.indexOf(ch);
    if (index !== -1) return index + 1;
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * 按起始角色编号排序（① ② ③ …），无编号的排在后面并保序。
 *
 * 纯函数、不改入参：返回新数组。排序键 `(编号, 原下标)` ——
 * 用 `Infinity` 参与比较时不能直接相减（`Infinity - Infinity = NaN`），故显式分支。
 */
export function sortPcCardsByStartingNumber<T extends { name: string }>(cards: readonly T[]): T[] {
  return cards
    .map((card, index) => ({ card, index, rank: startingNumber(card.name) }))
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1;
      return a.index - b.index;
    })
    .map((entry) => entry.card);
}

/** 卡库里「可分配的角色」（KP 卡不能当 PC），并按起始角色编号排列 */
export function setupPcCards(cards: readonly CardEntry[]): CardEntry[] {
  return sortPcCardsByStartingNumber(cards.filter((c) => c.kind === 'pc'));
}
