import { ITEM_EFFECT_IDS } from '@behindveil/shared';
import type {
  CreatureType,
  DamageType,
  ItemEffectId,
  MagicItem,
  Monster,
  MonsterAction,
  PcWeapon,
} from '@behindveil/shared';

/**
 * 已实现效果的魔法物品（M25 / P2-2）。
 *
 * 背景：LMoP 把 17 件奖励写进了世界书，但**能改数值的只有三类**（+N 武器 / +N 护甲 /
 * 展示性 notes，见 `MagicItemSchema` 注释）。这一层补的是第四类：**带条件的数值效果**——
 * 目前两件，都需要「知道对手是什么生物类型」才可能生效：
 *
 * - **光明使者**（Lightbringer，+1 钉头锤）：对**亡灵**额外 **1d6 光耀**；
 * - **龙卫**（Dragonguard，+1 胸甲）：对**龙的吐息武器**的豁免有**优势**。
 *
 * 数值回核 `00.development/lmop-raw/items.json`（LMoP p48 两条原文）。两处与任务描述
 * 不完全一致，按原文取：
 * 1. 光明使者原文是「**发光时**（while glowing）对亡灵额外 1d6」——**本轮简化成常驻**：
 *    建光照状态要一个字段 + UI 开关，而「20 尺光照」的战术意义我们**根本没建模**
 *    （潮音洞穴是黑的，光照在 LMoP 里是有意义的——**这里少了一层，写在这里供后来人知悉**）。
 *    失败方向是「玩家多拿一点加成」，不会产生错误数值、也不挡流程。
 * 2. 龙卫原文是「对**具有龙类型生物的吐息武器**的豁免」——**不是「对龙的一切」**：
 *    龙的爪子/法术不在覆盖范围内。所以判定要同时看**来源生物是龙**与**该动作是吐息武器**
 *    （`MonsterAction.breath`）。
 *
 * 分层：纯函数、不掷骰、不做 IO（与 `hazards.ts` / `rest.ts` 同一口径）。额外伤害骰由网关
 * 单独掷、单独过 `applyDamageRules`——**不拼进武器伤害表达式**，否则光耀会跟着挥砍一起
 * 吃穿刺/斩击的抗性，那是错的。
 */

/**
 * 已实现效果的 id：**从 shared 的主词表再导出**（M25 / P2-7）。
 *
 * 这里曾经自己列举一遍（`['lightbringer','dragonguard']`）——与两侧 schema 的枚举
 * 构成第二处真源（武器侧 2 值、物品侧 3 值，已经漂移）。现收敛为 shared 的
 * `ITEM_EFFECT_IDS`：扩效果只改一处。
 */
export { ITEM_EFFECT_IDS };
export type { ItemEffectId };

/** 光明使者对亡灵的额外伤害（原文：`extra 1d6 radiant damage to undead creatures`） */
export const LIGHTBRINGER_EXTRA: { expr: string; type: DamageType } = {
  expr: '1d6',
  type: 'radiant',
};

/** 蜘蛛法杖（P2-8）命中时的额外毒素（原文：`1d6 extra poison damage on a hit`） */
export const SPIDER_STAFF_EXTRA: { expr: string; type: DamageType } = {
  expr: '1d6',
  type: 'poison',
};

/** 一条「命中时附加的额外伤害」（单独掷骰、单独过抗性） */
export interface ExtraDamage {
  expr: string;
  type: DamageType;
  /** 进骰卡与审计的理由 */
  reason: string;
}

/** 该生物是不是亡灵（`type` 缺省 → 否；旧卡零迁移） */
export function isUndead(type: CreatureType | undefined): boolean {
  return type === 'undead';
}

/** 该生物是不是龙（`type` 缺省 → 否） */
export function isDragon(type: CreatureType | undefined): boolean {
  return type === 'dragon';
}

/**
 * 这次效应是不是「龙的吐息武器」——龙卫优势的唯一判定入口。
 *
 * 要求**两个条件同时成立**：来源生物 `type === 'dragon'` **且** 该动作声明了
 * `breath: true`。只按 `kind === 'save' && area` 结构推断会把「带区域的凝视」误判成吐息，
 * 那是规则上的错误（原文只覆盖吐息武器）。
 */
export function isDragonBreath(
  source: Pick<Monster, 'type'> | undefined,
  action: Pick<MonsterAction, 'breath'> | undefined,
): boolean {
  return isDragon(source?.type) && action?.breath === true;
}

/**
 * 命中时该武器给出的额外伤害。
 *
 * `weapon` 取角色卡上**当前持用**的那件武器（`weaponOf(sheet)` 的结果）；
 * `targetType` 是被打那只怪的类型。不满足条件就不附加（返回空数组）。
 *
 * 每一项都由网关**单独掷骰、单独 `applyDamageRules`**（不拼进武器伤害表达式）——
 * 否则光耀/毒素会跟着本体（钝击/穿刺）一起过同一次抗性，算错。
 */
export function extraDamageOnHit(input: {
  weapon: Pick<PcWeapon, 'itemId'> | undefined;
  targetType: CreatureType | undefined;
}): ExtraDamage[] {
  const out: ExtraDamage[] = [];
  if (input.weapon?.itemId === 'lightbringer' && isUndead(input.targetType)) {
    out.push({
      expr: LIGHTBRINGER_EXTRA.expr,
      type: LIGHTBRINGER_EXTRA.type,
      reason: '光明使者：对亡灵额外 1d6 光耀',
    });
  }
  /**
   * 蜘蛛法杖（P2-8）：原文 `It deals 1d6 extra poison damage on a hit when used to make a
   * weapon attack.`——**与充能无关**（它是武器属性，不是「消耗充能的能力」），
   * 所以 `charges.current === 0` 时照样附加。这一条有测试钉住。
   */
  if (input.weapon?.itemId === 'spider-staff') {
    out.push({
      expr: SPIDER_STAFF_EXTRA.expr,
      type: SPIDER_STAFF_EXTRA.type,
      reason: '蜘蛛法杖：命中额外 1d6 毒',
    });
  }
  return out;
}

/** 穿戴者是否在穿某件已实现效果的物品（只看 `equipped: true` 的） */
export function wearsItem(
  items: readonly Pick<MagicItem, 'itemId' | 'equipped'>[] | undefined,
  itemId: ItemEffectId,
): boolean {
  return (items ?? []).some((item) => item.equipped && item.itemId === itemId);
}

/**
 * 这次豁免该不该有优势（目前只有龙卫：对龙的吐息武器）。
 *
 * `items` 取**豁免方**角色卡的魔法物品；`source` / `action` 是**效应来源**（怪物与其动作）。
 * 三者任一不满足就是 `false` —— 缺省语义「不是龙/不是吐息/没穿龙卫」都不加成，
 * 与 44 张旧卡的行为逐字段一致。
 */
export function saveAdvantageAgainst(input: {
  saverItems: readonly Pick<MagicItem, 'itemId' | 'equipped'>[] | undefined;
  source: Pick<Monster, 'type'> | undefined;
  action: Pick<MonsterAction, 'breath'> | undefined;
  /**
   * **法术侧来源**（P2-14）：豁免方身上带「对中毒豁免优势」的持续效果（防护毒素）。
   * 判据是效果自己的字段（数据事实），不是一张法术名单。
   */
  saverSpellEffects?: readonly { saveAdvantageAgainst?: readonly string[] }[] | undefined;
  /**
   * **效应来源的性质**（P2-14 新增的这一档）：`'poison'` = 这次豁免是「避免陷入**或结束**中毒状态」。
   *
   * ⚠️ **只由效应来源给出**（毒息的 `damageType: 'poison'` / 动作本身注明中毒）——
   * **不许**泛化成「凡毒伤一律给中毒豁免优势」：原文给的是「避免陷入或结束**中毒状态**的豁免」，
   * 泛化会强于原文。
   */
  cause?: 'poison' | undefined;
}): boolean {
  // 既有那一档语义**一字未动**（龙卫 && 龙吐息，有测试钉着）
  if (wearsItem(input.saverItems, 'dragonguard') && isDragonBreath(input.source, input.action)) {
    return true;
  }
  // P2-14 新增的一档：防护毒素（法术）→ 对**中毒**豁免的优势
  const poisonWard = (input.saverSpellEffects ?? []).some((e) =>
    (e.saveAdvantageAgainst ?? []).includes('poison'),
  );
  return poisonWard && input.cause === 'poison';
}

// ---- P2-7：两项被动数值效果（防护戒指 / 力量手套）----

/** 防护戒指的豁免加值（原文：`+1 bonus to AC and saving throws while wearing this ring`） */
export const RING_OF_PROTECTION_SAVE_BONUS = 1;

/**
 * 「所有豁免 +1」的物品加值（目前只有防护戒指）。
 *
 * 落点说明：这个值必须被**每一条豁免路径**取到。它**不是 `resolveSave` 的参数**——
 * 所以上一轮那条「按 `resolveSave({` 切片、逐片查 `mode:`」的守卫在这里**根本测不到**
 * （那条能成立只是因为 `mode` 是实参）。可靠做法只有两条：把它放进**推导本体
 * `dnd5eSaveModifier`**，并把网关里那两处**内联**的豁免基数改成走同一推导。
 * 判定「漏了」的方式见 `tests/architecture/item-save-bonus-wiring.test.ts` 的注释。
 *
 * 回核陷阱：PaBTSO 的 *Netherese Ring of Protection* 多一句「防脱手 +4」，
 * **LMoP 用的是 DMG 直版**，不带那条——不实现。
 */
export function saveBonusFrom(
  items: readonly Pick<MagicItem, 'itemId' | 'equipped'>[] | undefined,
): number {
  return wearsItem(items, 'ring-of-protection') ? RING_OF_PROTECTION_SAVE_BONUS : 0;
}

/** 力量手套把力量**设为** 19（原文：`Your Strength score is 19 while you wear these gauntlets.`） */
export const GAUNTLETS_STR = 19;

/**
 * 有效力量（M25 / P2-7）。
 *
 * 原文后半句是关键：`They have no effect on you if your Strength is already 19 or higher
 * without them.`——**只有原本更低时才生效**（`Math.max` 正好表达这条）。
 *
 * 为什么用「有效值」而不是改写 `sheet.abilities.str`：`Dnd5eSheet` 是玩家卡真相，
 * 改写会把「角色真实力量」与「装备带来的力量」**永久混在一起**（卸下还原不了，
 * 旧存档还会被写坏一次）。力量是**推导体**（攻击加值 / 伤害加值 / 力量豁免 /
 * 力量检定 / 运动技能都从它推），所以只在**取值处**替换。
 *
 * 多件不叠加：有一件就生效（同值 19 本来也不叠加）；本仓刻意不引入同调与装备槽位。
 */
export function effectiveStr(
  items: readonly Pick<MagicItem, 'itemId' | 'equipped'>[] | undefined,
  baseStr: number,
): number {
  if (!wearsItem(items, 'gauntlets-of-ogre-power')) return baseStr;
  return Math.max(baseStr, GAUNTLETS_STR);
}

// ---- P2-8：法杖每日充能（蜘蛛法杖 / 防御法杖）----

/** 原文：`The staff regains 1d6 + 4 expended charges each day at dusk / at dawn.` */
export const STAFF_RECHARGE_EXPR = '1d6+4';

/** 一条待恢复的法杖（`where` = 它落在角色卡的哪个清单：蜘蛛法杖是武器、防御法杖是物品） */
export interface StaffRechargeTarget {
  where: 'weapons' | 'items';
  index: number;
  name: string;
  current: number;
  max: number;
}

/**
 * 长休时要恢复充能的法杖清单。
 *
 * 只收「有 `charges` 且**未满**」的条目：
 * - 没有 `charges` 的旧物品 → **视为满充能、不参与恢复**（没有 `max` 就不知道该恢复到哪）；
 * - 已满的 → 不必掷骰（免得日志里出现无意义的掷骰）。
 */
export function staffChargesToRecharge(input: {
  weapons?: readonly PcWeapon[];
  items?: readonly MagicItem[];
}): StaffRechargeTarget[] {
  const out: StaffRechargeTarget[] = [];
  (input.weapons ?? []).forEach((weapon, index) => {
    const charges = weapon.charges;
    if (charges !== undefined && charges.current < charges.max) {
      out.push({
        where: 'weapons',
        index,
        name: weapon.name,
        current: charges.current,
        max: charges.max,
      });
    }
  });
  (input.items ?? []).forEach((item, index) => {
    const charges = item.charges;
    if (charges !== undefined && charges.current < charges.max) {
      out.push({
        where: 'items',
        index,
        name: item.name,
        current: charges.current,
        max: charges.max,
      });
    }
  });
  return out;
}

/**
 * 把调用方掷好的 `1d6+4` 逐个套到法杖上：`current = min(max, current + roll)`（**clamp，不溢出**）。
 *
 * **本函数不掷骰**——与 `rest.ts` 的 doctrine 一致（「只算 patch，骰子由调用方掷」），
 * 掷骰在网关（CSPRNG + 审计流水号）。掷值不够（调用方只掷了一部分）→ 剩下的条目
 * **不恢复**（宁可少恢复，也不替玩家编数字）。
 *
 * `restored` 为空时返回的 `weapons`/`items` 是 `undefined`：**没变化就不进 patch**。
 *
 * **「黎明/黄昏」怎么表达（近似说明）**：ADR-3-06 禁定时器，本仓不建模昼夜；两把法杖都是
 * 「每日一次」，所以映射到**长休**。长休 8 小时通常跨过黎明，时机基本对得上；
 * **蜘蛛法杖的「黄昏」严格说差半天**——这是**已知偏差，不是漏**。
 */
export function rechargeStavesOnLongRest(input: {
  weapons?: readonly PcWeapon[];
  items?: readonly MagicItem[];
  rolls: readonly number[];
}): {
  weapons?: PcWeapon[];
  items?: MagicItem[];
  restored: Array<{ name: string; from: number; to: number; roll: number }>;
} {
  const targets = staffChargesToRecharge(input);
  const restored: Array<{ name: string; from: number; to: number; roll: number }> = [];
  if (targets.length === 0) return { restored };

  const weapons = input.weapons?.map((weapon) => ({ ...weapon }));
  const items = input.items?.map((item) => ({ ...item }));
  targets.forEach((target, i) => {
    const roll = input.rolls[i];
    if (roll === undefined) return;
    const to = Math.min(target.max, target.current + roll);
    const container = target.where === 'weapons' ? weapons : items;
    const entry = container?.[target.index];
    if (entry === undefined) return;
    entry.charges = { current: to, max: target.max };
    restored.push({ name: target.name, from: target.current, to, roll });
  });

  return {
    ...(restored.length > 0 && weapons !== undefined ? { weapons } : {}),
    ...(restored.length > 0 && items !== undefined ? { items } : {}),
    restored,
  };
}

/**
 * **本轮刻意不做：从法杖施法**（`spider climb` / `web` / `mage armor` / `shield`）。
 *
 * 理由不是工作量，而是**现在做出来只会是「只记账」或打出错误数字**（与 P0-4「治疗法术
 * 只记账」同一个病——那次甚至把「功能类（只记账）」写成了规格）：
 * 1. `spider-climb` / `mage-armor` / `shield` 在 `examples/dnd2024/spells/mechanics.json`
 *    里都是 `resolution: "utility"`——**没有任何数值/状态效果**；`shield` 还需要
 *    「被命中时的反应窗口」，本仓没有反应窗口（`action-economy` 有反应槽，但没有
 *    「触发时机」的机制）。
 * 2. **`web` 的数据本身是错的**：`resolution:"save"` + `reviewed:false`，且带
 *    `damage:{expr:"2d4", type:"fire"}`——那是「蛛网**被火点燃**」的燃烧伤害，
 *    **不是 Web 的本体**（本体是敏捷豁免失败 → **束缚** + 困难地形）。照现在数据施放，
 *    会凭空打出 2d4 火焰伤害，那是**错的数值**。
 *
 * **最后一发 d20 因此也不实现、且不留死代码**：唯一的消耗入口就是施法；造一个
 * 「消耗一发」的按钮却不产生任何法术效果，正是我们要避免的「假按钮」，而造一个没有
 * 调用点的判定函数会让下一个人以为它生效了。规则形状记在 follow-up：
 * 消耗一发 → 若 `current === 0` 则掷 d20、出 1 销毁该条目（`spider staff` / `staff of
 * defense` 原文各一句）。
 *
 * **follow-up（按顺序）**：① 先补法术效果模型（`resolution:"utility"` 的法术要么给
 * 效果、要么**响亮拒绝**——不许静默吃掉法术位）；② 修 `web` 数据（把本体改成
 * 束缚/困难地形，把「被火点燃」的 2d4 火焰单独建模）；③ 再做「从物品施法」+ 最后一发 d20。
 */
