import type { MagicItem, PcWeapon } from '@behindveil/shared';

/**
 * 魔法物品的加值来源（M25 / P1-2）。
 *
 * 解决的问题：**LMoP 的魔法物品写进了世界书，拿在手上却不改任何数值**——
 * `attackBonusOf` / `armorClassOf` 结构上表达不了 +1 武器与 +1 护甲，
 * 于是「找到塔隆（+1 长剑）」这个 D&D 最核心的正反馈在机制上不存在。
 *
 * 这一层的职责只有一个：把「角色卡上写了什么魔法物品」翻成**服务端结算要用的数**。
 * 它不读状态板、不掷骰、不做 IO（与 `map.ts` / `rest.ts` 同一分层口径）；
 * `battlemap/opportunity.ts` 的三个取值函数调它就是全部接线。
 *
 * 数值口径（回核 `00.development/lmop-raw/items.json`，1649 条）：
 * - `Hew` / `Lightbringer` / `Dragonguard` 都带 `bonusWeapon`/`bonusAc = "+1"`；
 * - `Talon` 在 items.json 里**没有 LMoP 独立条目**（只有 BMT/EGW 的同名物），
 *   按 inventory §5.2 的口径取 +1 longsword（本模块不硬编码它——落卡时写
 *   `{name:'塔隆', damageExpr:'1d8+3', damageType:'slashing', magicBonus:1}` 即可）；
 * - `Hew` / `Lightbringer` / `Dragonguard` 的 `reqAttune` 在源数据里是 **undefined**
 *   （不需要同调）；只有 `Spider Staff` / `Staff of Defense` 是 `reqAttune=true`。
 *   本模块刻意**不**表达同调——原因见 `MagicItemSchema` 的注释，别下次又加回来。
 *
 * LMoP 的 17 件奖励落在这两个字段上的对应关系（**只有这些需要动数值**）：
 *
 * | 物品 | 落点 |
 * |---|---|
 * | 塔隆 +1 长剑 / 海薇 +1 战斧 / 光明使者 +1 钉头锤 / +1 武器（熔炉临时附魔） | `weapons[].magicBonus = 1` |
 * | 龙卫 +1 胸甲 / +1 护甲 / +1 盾 / 防护戒指 / 防御法杖 | `items[].acBonus = 1`（`equipped` 决定生效） |
 *
 * 临时附魔（绿焰熔炉浸泡 1 分钟 → +1，持续 1d12 小时）就靠**加/删这个条目**表达：
 * 到期由 Host 删掉，本仓不引入任何定时器（ADR-3-06）。
 *
 * 明确**不**覆盖（各有理由，别在这里补空壳）：力量手套（改属性 19 要动属性取值入口）、
 * 跳跃靴（角色卡连 `speedFt` 都没有）、药水/卷轴（消费路径 + 从物品施法，`cast.ts`）、
 * 法杖充能（每日黎明/黄昏恢复，与 `Resource.resetOn` 的长休语义对不上）、
 * 光明使者对亡灵 +1d6 与龙卫对龙豁免优势（**怪物卡没有 creature type**，先加 `type` 再说）。
 */

/**
 * 这件武器是不是**魔法武器**（防御方的「非魔法攻击抗性」要不要让路）。
 *
 * 推导依据：本仓数据里「+N」与「魔法性」一一对应——LMoP 的 4 件魔法武器
 * （Talon / Hew / Lightbringer / +1 武器）全是 +1，不存在 +0 的魔法武器
 * （DMG 的魔法武器表也只有 +1/+2/+3）。所以 `magicBonus >= 1` 即魔法武器。
 *
 * **改这里的前提**：如果日后引入「+0 但有特性的魔法武器」（如银质、精金），
 * 或者给武器加 `magical?: boolean`，只需要改这一个函数——不要在
 * `applyDamageRules` 或调用点里散落裸比较 `magicBonus > 0`。
 */
export function isMagicalWeapon(weapon: PcWeapon | undefined): boolean {
  return weaponMagicBonus(weapon) > 0;
}

/** +N 武器给**攻击检定**的加值；普通武器与「没有武器」都是 0（旧卡零迁移） */
export function weaponAttackBonus(weapon: PcWeapon | undefined): number {
  return weaponMagicBonus(weapon);
}

/**
 * 把武器加值并进**伤害骰式**。
 *
 * 追加而不是把 `1d8+3` 算成 `1d8+4`：骰式引擎支持分段相加（`1d8+3+1`），
 * 而保留 `+1` 这一项能让「伤害里哪一段是魔法加值」在骰卡与审计流水里看得见
 * （与 `notes` 里写清来源同一口径）。普通武器原样返回、一个字符都不动。
 */
export function weaponDamageExpr(baseExpr: string, weapon: PcWeapon | undefined): string {
  const bonus = weaponMagicBonus(weapon);
  return bonus === 0 ? baseExpr : `${baseExpr}+${bonus}`;
}

/** 已装备物品给的 **AC 加值**合计（未装备的不算；没有清单＝旧卡，返回 0） */
export function equippedItemAcBonus(items: readonly MagicItem[] | undefined): number {
  if (items === undefined || items.length === 0) return 0;
  let total = 0;
  for (const item of items) {
    if (!item.equipped) continue;
    total += item.acBonus ?? 0;
  }
  return total;
}

/** 唯一的「+N 从哪来」取值点（上面几个函数都走它，避免各写一遍比较） */
function weaponMagicBonus(weapon: PcWeapon | undefined): number {
  return weapon?.magicBonus ?? 0;
}
