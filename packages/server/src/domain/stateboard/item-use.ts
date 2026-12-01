import type { MagicItem } from '@behindveil/shared';

/**
 * 消耗品（M25 / P2-6）：治疗药水这类「用掉一瓶」的物品。
 *
 * ## 一句话分工
 * 这是「用掉一瓶会怎样」的**唯一真相**；数据里（`MagicItemSchema`）只留
 * 「**这是哪一件物品**」（`itemId`）+「**还剩几个**」（`count`）。
 *
 * ## 为什么不把 `heal: '2d4+2'` 存进 schema（后来人最容易改过去的地方）
 * 把效果写进数据看起来更「配置化」——但那条路等于**把数值交给写卡的人**
 * （Host 手填 / 客户端上传的 JSON），直接违反本仓第一条原则：
 * **叙事交给 LLM，规则交给代码；任何改动都不得让 LLM 或客户端自己产生数值**
 * （`AGENTS.md`，`CODING_STANDARDS.md` §2.2 服务端权威）。
 * 治疗量必须由服务端 `rollDice` + `createCsprngRandom()` 掷出、`recordDice`
 * 落审计流水；数据侧只负责声明「这是哪件物品」。扩 `itemId` 枚举的同时
 * **必须扩这张表并补测试**——这是当初定「封闭枚举」时的约定。
 *
 * ## 数值回核（不凭记忆）
 * - `00.development/lmop-raw/LMoP-原文-英文.md:2035`：
 *   「You regain **2d4 + 2** hit points when you drink this potion.」
 *   （第 2031 行 `#### Potion of Healing`；2033 行 `*P，common* — 重量 0.5 磅`）
 * - `00.development/m25/content-inventory.md:461`：药水 · 普通 · **无同调** · 0.5 磅 · 恢复 **2d4+2**
 * - **档位**：LMoP 原文里 `greater / superior / supreme healing` **0 命中**，
 *   物品说明清单也只列 `Potion of Healing` → **只做这一档**，不做全系列。
 *   飞行/隐形/活力药水是**别的物品**、需要本仓没有的机制（飞行、隐形、力竭），不做。
 *
 * 分层与 `engine-writes.ts` 同口径：纯函数、不掷骰、不做 IO。掷骰与落板在网关
 * （`item:use`），本文件只回答「能不能用」与「用掉之后清单长什么样」。
 */

/** 一种消耗品的效果（`expr` 由**服务端**掷，客户端永远看不到、也传不了） */
export interface ConsumableEffect {
  /** 掷骰表达式；治疗量由它决定（`hpPatch(..., 'heal', roll)` 走既有 clamp） */
  expr: string;
  /** 给人看的名字（播报文案用） */
  label: string;
  /** 一句话说明（界面用同一句话，避免两处口径漂移） */
  description: string;
}

/**
 * 已实现的消耗品：`itemId` → 效果。
 *
 * 目前只有一件，且**只有这一档**——见文件头「数值回核」。
 */
export const CONSUMABLE_EFFECTS: Record<string, ConsumableEffect> = {
  'potion-of-healing': {
    expr: '2d4+2',
    label: '治疗药水',
    description: '喝下恢复 2d4+2 HP',
  },
};

/** 这件物品是不是已实现的消耗品（不是 → 没有「使用」这个动作） */
export function consumableEffectOf(itemId: string | undefined): ConsumableEffect | null {
  if (itemId === undefined) return null;
  return CONSUMABLE_EFFECTS[itemId] ?? null;
}

/**
 * 这件物品还剩几个。
 *
 * **缺省 1**：手写 JSON 的一瓶药水（`{name:'治疗药水', equipped:false,
 * itemId:'potion-of-healing'}`）不会因为没写数量就变成「0 个、用不了」。
 * 旧卡没有该字段 → 也不受影响（旧卡的 `itemId` 本来就不是消耗品）。
 */
export function consumableCountOf(item: Pick<MagicItem, 'count'>): number {
  return item.count ?? 1;
}

/** 「使用」的三个失败原因（都要求给**人话**，不是错误码） */
export type ConsumableUseError =
  | { kind: 'no-such-item'; message: string }
  | { kind: 'not-consumable'; message: string }
  | { kind: 'empty'; message: string }
  | { kind: 'dead'; message: string };

/**
 * 能不能用第 `index` 个物品。
 *
 * 顺序即优先级：**角色已死** → **找不到条目** → **不是消耗品** → **已经用光**。
 * 每一条都必须能读懂「为什么不行、该怎么办」（本仓不许静默失败）。
 *
 * 「已死」排在最前是有意的：那是**硬停**——药水不是复活手段（LMoP 里那是
 * `revivify` 卷轴那条线），其余三条都还留着「改一下就能喝」的余地。
 */
export function consumableUseError(
  items: readonly MagicItem[] | undefined,
  index: number,
  opts: { dead: boolean },
): ConsumableUseError | null {
  const list = items ?? [];
  const item = list[index];
  if (opts.dead) {
    return { kind: 'dead', message: '角色已经死亡，药水救不回来（需要复活手段）' };
  }
  if (item === undefined) {
    return {
      kind: 'no-such-item',
      message: `物品清单里没有第 ${index + 1} 项（清单可能刚被改动，刷新后再试）`,
    };
  }
  const effect = consumableEffectOf(item.itemId);
  if (effect === null) {
    return {
      kind: 'not-consumable',
      message: `「${item.name}」不是可使用的消耗品——被动装备请用「穿上/设为当前武器」，不是「使用」`,
    };
  }
  if (consumableCountOf(item) <= 0) {
    return {
      kind: 'empty',
      message: `「${item.name}」已经用完了（×0）——让 Host 用「物品（Host）」块再给你一瓶`,
    };
  }
  return null;
}

/**
 * 用掉一个：数量减一；**减到 0 就把这条从清单里去掉**。
 *
 * 为什么用光后**消失**而不是留 `count: 0`：
 * 1. 清单的语义是「身上有什么」（与 `weapons[]` 一致）；一排「治疗药水 ×0」的
 *    灰条目与这个语义相反，而且**没有任何可达操作**（按钮全禁用）——纯噪音；
 * 2. 「兜底上下文」由**系统播报**承担：用掉最后一瓶时播「最后一瓶…已用尽」，
 *    Host 与玩家都能回消息流（e2e 里有断言，不靠设计意图）；
 * 3. 两种设计都必须处理 `count: 0`（验收点名），消失只是让界面不再骗人。
 */
export function consumeAt(
  items: readonly MagicItem[] | undefined,
  index: number,
): { items: MagicItem[]; used: MagicItem; countAfter: number; vanished: boolean } {
  const list = [...(items ?? [])];
  const used = list[index] as MagicItem;
  const countAfter = consumableCountOf(used) - 1;
  if (countAfter <= 0) {
    list.splice(index, 1);
    return { items: list, used, countAfter: 0, vanished: true };
  }
  list[index] = { ...used, count: countAfter };
  return { items: list, used, countAfter, vanished: false };
}

/**
 * 播报正文（一条 system 消息说清「谁喝了什么、掷出多少、HP 变成多少、还剩几瓶」）。
 *
 * 骰面与固定加值都从 `faces` / `rollTotal` **现算**（不硬编码 `+2`）——表达式换档时
 * 这里不会悄悄写错。
 */
export function potionNotice(input: {
  who: string;
  itemName: string;
  faces: readonly number[];
  rollTotal: number;
  hpBefore: number;
  hpAfter: number;
  hpMax: number;
  countAfter: number;
  vanished: boolean;
}): string {
  const constant = input.rollTotal - input.faces.reduce((sum, face) => sum + face, 0);
  const dice = input.faces.join('+');
  const formula = `${dice}${constant > 0 ? `+${constant}` : ''} = ${input.rollTotal}`;
  const healed = input.hpAfter - input.hpBefore;
  const overflow = input.rollTotal - healed;
  return [
    `${input.who} 喝下${input.itemName}：恢复 ${healed} HP（${formula}；HP ${input.hpBefore}→${input.hpAfter}/${input.hpMax}）`,
    // 溢出要**点明**（clamp 生效但不静默丢信息）
    ...(overflow > 0 ? [`（已到上限，${overflow} 点治疗量被截断）`] : []),
    // 最后一瓶：兜底上下文（清单里已经没有它了，这里留一句可回看的记录）
    ...(input.vanished ? ['最后一瓶已用尽。'] : [`还剩 ${input.countAfter} 瓶。`]),
  ].join(' ');
}
