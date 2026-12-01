import {
  DAMAGE_TYPES,
  ITEM_EFFECT_IDS,
  ITEM_ITEM_EFFECT_IDS,
  MagicItemSchema,
  PCSheetSchema,
  PcWeaponSchema,
  WEAPON_ITEM_EFFECT_IDS,
  type DamageType,
  type Dnd5eSheet,
  type MagicItem,
  type PcWeapon,
} from '@behindveil/shared';

/**
 * 已实现效果的物品 id：**从 shared 的主词表再导出**（M25 / P2-4；P2-6 消耗品；P2-7 被动效果）。
 *
 * 这里曾经自己列一份（`['lightbringer','dragonguard','potion-of-healing']`），理由是
 * 「shared 只导出 `z.enum`、没导出字面量数组」。**现在 shared 导出了 `ITEM_EFFECT_IDS`**
 * （P2-7 收敛：武器侧 2 值 / 物品侧 3 值两处独立列举已经开始漂移），所以改成直接再导出——
 * 少一处真源。原注释担心的「共享加新 id 这里没跟上」从此在**编译期**就会红，
 * 不需要等 `precheck` 用真实 schema 复核。
 *
 * 注意：`potion-of-healing` / `ring-of-protection` / `gauntlets-of-ogre-power` 只在
 * **物品侧**（`MagicItemSchema.itemId`）；写进 `weapons[].itemId` 仍会被 **schema 直接拒**
 * （封闭枚举的价值就是「打错就响亮失败」）。
 */
export { ITEM_EFFECT_IDS };
export type ItemEffectId = (typeof ITEM_EFFECT_IDS)[number];

/**
 * 主词表收窄到「两侧各自能写的值」（P2-8）。
 *
 * 为什么需要：`items[]` **不接受**武器专属效果（`spider-staff` 是武器效果），
 * `weapons[]` 也不接受纯物品效果（`staff-of-defense`）。shared 里已经有这两张子表，
 * 这里把它们用作**类型收窄**——让「把武器效果挂到护甲清单」在编译期就红，
 * 而不是等到 `MagicItemSchema` 静默拒绝或运行时才发现。
 */
export type ItemSideEffectId = (typeof ITEM_ITEM_EFFECT_IDS)[number];
export type WeaponSideEffectId = (typeof WEAPON_ITEM_EFFECT_IDS)[number];
export function isItemSideEffect(id: ItemEffectId): id is ItemSideEffectId {
  return (ITEM_ITEM_EFFECT_IDS as readonly string[]).includes(id);
}
export function isWeaponSideEffect(id: ItemEffectId): id is WeaponSideEffectId {
  return (WEAPON_ITEM_EFFECT_IDS as readonly string[]).includes(id);
}

/** 特殊效果下拉的一个选项 */
export interface EffectOption {
  /** `value`：写进条目的 `itemId`（空串 = 不写） */
  id: ItemEffectId | '';
  /** **效果描述**，不是 id——Host 认的是「这物品干什么」（下拉里显示，含物品名） */
  label: string;
  /** 一句话效果说明（清单标签、提示文案共用；不含物品名） */
  description: string;
  /** 这个效果必须挂在哪类清单上（挂错数组 → 效果静默不生效） */
  kind: ItemKind;
}

/**
 * 特殊效果选项表（id → 标签 → 应挂类型）。
 *
 * 「应挂类型」是这条任务的核心防线：光明使者是**武器**（效果在 `weaponOf` 那条链上，
 * 读 `weapons[].itemId`）、龙卫是**护甲**（效果读 `items[].itemId`）、治疗药水是
 * **消耗品**（P2-6，`items[]` + `count`，靠 `item:use` 喝）。表单类型选错
 * → 效果**静默不生效**——`giveWeapon`/`giveArmor`/`giveConsumable` 会拦住这种组合并给可读原因。
 *
 * 数值只在**服务端**（`domain/stateboard/item-use.ts` 的 `2d4+2`）；这里的
 * 「喝下恢复 2d4+2」是**界面文案**，与那条链路同源（两侧测试都钉了 `2d4+2`）。
 */
export function effectOptions(): EffectOption[] {
  return [
    { id: '', label: '（无）', description: '普通物品，没有特殊效果', kind: 'weapon' },
    {
      id: 'lightbringer',
      label: '光明使者：对亡灵 +1d6 光耀',
      description: '对亡灵 +1d6 光耀',
      kind: 'weapon',
    },
    {
      id: 'dragonguard',
      label: '龙卫：对龙吐息豁免有优势',
      description: '对龙吐息豁免有优势',
      kind: 'armor',
    },
    {
      id: 'ring-of-protection',
      label: '防护戒指：AC +1、豁免 +1',
      description: 'AC +1、所有豁免 +1',
      kind: 'armor',
    },
    {
      id: 'gauntlets-of-ogre-power',
      label: '力量手套：力量变为 19',
      description: '力量变为 19（原本 ≥19 时无效）',
      kind: 'armor',
    },
    {
      id: 'spider-staff',
      label: '蜘蛛法杖：命中额外 1d6 毒',
      description: '命中额外 1d6 毒（充能记在条目上，长休恢复 1d6+4）',
      kind: 'weapon',
    },
    {
      id: 'staff-of-defense',
      label: '防御法杖：AC +1',
      description: '持杖 AC +1（充能记在条目上，长休恢复 1d6+4）',
      kind: 'armor',
    },
    {
      id: 'potion-of-healing',
      label: '治疗药水：喝下恢复 2d4+2',
      description: '喝下恢复 2d4+2',
      kind: 'consumable',
    },
  ];
}

/**
 * 某个类型能选哪些效果（表单据此过滤下拉）。
 *
 * 为什么必须过滤而不是「全列 + 提交时拦」：把「治疗药水」列在武器类型下，
 * Host 会先选中、再被拒——那是把可预见的错误留给用户去撞。`（无）` 永远在第一位。
 */
export function effectsFor(kind: ItemKind): EffectOption[] {
  return effectOptions().filter((option) => option.id === '' || option.kind === kind);
}

/** 按 id 取选项；未知 id（含空串）回 undefined（调用方别猜） */
export function effectOf(id: ItemEffectId | ''): EffectOption | undefined {
  return effectOptions().find((option) => option.id === id && id !== '');
}

/**
 * 能落在**武器条目**上的 `itemId`（`PcWeaponSchema.itemId` 的枚举只有这两个值）。
 *
 * 为什么需要这个转换：`potion-of-healing` 只存在于 `MagicItemSchema.itemId`——
 * 硬把它写进 `weapons[].itemId` 会被 **schema 直接拒**（封闭枚举的价值就是
 * 「打错就响亮失败」）。类型系统在这里正好替我们兜住：非武器效果一律 `undefined`。
 *
 * 「新加一个武器效果忘了同步」由测试兜住（`item-tools.test.ts` 里逐个断言
 * `kind === 'weapon'` 的选项都能过 `PcWeaponSchema`）——不靠这一行的自觉。
 */
export function weaponItemIdOf(id: ItemEffectId | ''): 'lightbringer' | 'dragonguard' | undefined {
  const effect = effectOf(id);
  if (effect === undefined || effect.kind !== 'weapon') return undefined;
  return effect.id as 'lightbringer' | 'dragonguard';
}

/**
 * 「把一件物品交给某个 PC」的纯函数层（M25 / P2-1）。
 *
 * 解决的问题：魔法物品的**数值路径**已经完整（塔隆 +1 长剑装上后攻击 `1d20+5→+6`、
 * 伤害 `1d8+3→1d8+3+1`；龙卫 AC `18→19`），但**给与路径**不存在——
 * LMoP 的塔隆在鸦爪巢穴的宝箱里、龙卫在潮音洞穴、光明使者在鸦爪堡，
 * 每一幕的奖励都靠「捡到」这个动作，而在此之前 Host 只能手改整张角色卡的 JSON。
 *
 * 这里只做「界面草稿 → 符合 schema 的条目 → 新的 sheet」这一层纯计算：
 * 不碰 socket、不读 store、不掷骰。`.vue` 只负责把它接到 `state:update`。
 * 与 `stateboard-edit.ts` 同一分层口径（web 包只单测 `.ts`）。
 *
 * ## 三条必须写进注释的现场事实（踩过才知道）
 *
 * 1. **武器没有 `equipped` 布尔，也没有 `attackBonus`**。`PcWeaponSchema` 只有
 *    `name`/`damageExpr`/`damageType`/`ability?`/`rangeFt?`/`magicBonus?`
 *    六个字段；攻击加值是**推导**的（属性调整值 + 熟练 + `magicBonus`），不能存。
 *    「当前持用」由 `Dnd5eSheet.equippedWeapon`（**按名字匹配的字符串**）表达。
 * 2. **Zod 会静默剥掉 schema 里没有的字段**（实测：手填
 *    `{name:'战锤', attackBonus:5, equipped:true}` 存下来只剩三个合法字段）。
 *    所以本模块**绝不写** `attackBonus`/`equipped` 这类武器字段——写了也白写，
 *    反而让 Host 以为设上了。将来若有人决定给 schema 加 `.strict()` 或做「丢弃警告」，
 *    改的是共享层，不是这里。
 * 3. **武器按名字标识**（`weaponOf` 按名字找 `equippedWeapon`，找不到就退回 `list[0]`），
 *    所以同名武器无法区分 → 本模块拒绝加入同名武器；且「给了一件没装备的武器」时，
 *    必须回报一句「它现在不生效、当前持有的是哪件」，否则又是一个「看起来给了、
 *    其实没生效」。
 */

/** 名称上限（与 `PcWeaponSchema`/`MagicItemSchema` 的 `max(60)` 对齐） */
export const ITEM_NAME_MAX = 60;
/** 伤害骰式上限（与 `PcWeaponSchema.damageExpr.max(40)` 对齐） */
export const WEAPON_EXPR_MAX = 40;
/** 加值范围：0 = 普通物品（不写 `magicBonus`/`acBonus`），1–3 = 与 schema 一致 */
export const ITEM_BONUS_MIN = 0;
export const ITEM_BONUS_MAX = 3;
/** 清单容量（与 schema 的 `max(8)`/`max(12)` 对齐）——超了服务端会拒 */
export const WEAPONS_MAX = 8;
export const ITEMS_MAX = 12;

/** 给与的类型：武器（`weapons[]`）/ 护甲饰品（`items[]`）/ 消耗品（`items[]` + `count`） */
export type ItemKind = 'weapon' | 'armor' | 'consumable';

/**
 * 消耗品数量范围（与 `MagicItemSchema.count` 的 `min(0).max(20)` 对齐）。
 * 表单只写 1–20：`count: 0` 是「用完之后的形态」，不是给人手填的。
 */
export const CONSUMABLE_COUNT_MIN = 1;
export const CONSUMABLE_COUNT_MAX = 20;

/** 表单草稿（数字字段允许空串：输入框清空时是 `''`） */
export interface ItemDraft {
  name: string;
  kind: ItemKind;
  /** 加值：0–3（空串按 0 处理） */
  bonus: number | string;
  /** 是否立刻装备/穿戴（默认 false：捡到 ≠ 戴上） */
  equip: boolean;
  /** 武器必填：伤害骰式（如 `1d8+3`；界面从当前武器预填） */
  damageExpr: string;
  /** 武器必填：伤害类型 */
  damageType: string;
  /**
   * 特殊效果（M25 / P2-4）：对应 `PcWeaponSchema` / `MagicItemSchema` 的 `itemId`
   * 枚举。空串 = 不写（普通 +N 物品）。选了之后**必须挂在正确的清单**——
   * 光明使者是武器、龙卫是护甲、治疗药水是消耗品——挂错数组效果会**静默不生效**
   * （见 `effectOptions`）。
   */
  effectId: ItemEffectId | '';
  /** 消耗品必填：给几个（1–20；空串按 1） */
  count: number | string;
}

/** 一次给与/操作的成败：失败必须带可读原因（本项目不许静默失败） */
export type SheetOpResult =
  { ok: true; sheet: Dnd5eSheet; notice?: string } | { ok: false; reason: string };

/** 名称清洗：去首尾空白并按 schema 上限裁切（空 = 调用方报错） */
export function normalizeItemName(raw: string): string {
  return raw.trim().slice(0, ITEM_NAME_MAX);
}

/** 伤害骰式清洗（同样裁切；空 = 调用方报错） */
export function normalizeWeaponExpr(raw: string): string {
  return raw.trim().slice(0, WEAPON_EXPR_MAX);
}

/** 加值归一化：空串/NaN → 0；其它取整并钳到 0–3（与 schema 的 1–3 兼容：0 表示普通物品） */
export function normalizeBonus(raw: number | string): number {
  if (raw === '' || raw === undefined) return 0;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(ITEM_BONUS_MIN, Math.min(ITEM_BONUS_MAX, Math.trunc(n)));
}

/** 伤害类型是否是合法枚举（前端不发明类型） */
export function isDamageType(value: string): value is DamageType {
  return (DAMAGE_TYPES as readonly string[]).includes(value);
}

/**
 * 当前**持用**的武器名（与 `weaponOf` 同口径）。
 *
 * `equippedWeapon` 按名字匹配；匹配不到或没设 → 清单第一件。
 * 没有武器清单 → `undefined`（调用方退回服务端的保守兜底）。
 */
export function activeWeaponName(sheet: Dnd5eSheet): string | undefined {
  const list = sheet.weapons ?? [];
  if (list.length === 0) return undefined;
  const equipped = sheet.equippedWeapon;
  const byName = equipped !== undefined ? list.find((w) => w.name === equipped) : undefined;
  return (byName ?? list[0])?.name;
}

/** 这件武器现在是不是「在手上」（展示「已装备」与「未持有」共用这一处判定） */
export function weaponIsActive(sheet: Dnd5eSheet, name: string): boolean {
  return activeWeaponName(sheet) === name;
}

/** 表单预填：武器分支的伤害骰式/类型从当前武器抄（**抄数据，不做规则计算**） */
export function weaponFieldDefaults(sheet: Dnd5eSheet): {
  damageExpr: string;
  damageType: DamageType;
} {
  const list = sheet.weapons ?? [];
  const active = activeWeaponName(sheet);
  const weapon = list.find((w) => w.name === active);
  return {
    damageExpr: weapon?.damageExpr ?? '1d8',
    damageType: weapon?.damageType ?? 'slashing',
  };
}

/** 武器草稿 → 条目；不合法时给出可读原因 */
function buildWeapon(
  draft: ItemDraft,
): { ok: true; weapon: PcWeapon } | { ok: false; reason: string } {
  const name = normalizeItemName(draft.name);
  if (name === '') return { ok: false, reason: '请填写物品名称' };
  const expr = normalizeWeaponExpr(draft.damageExpr);
  if (expr === '') {
    return {
      ok: false,
      reason: '武器需要伤害骰式（如 1d8+3）——没有它服务端掷不出伤害，卡也过不了校验',
    };
  }
  if (!isDamageType(draft.damageType)) {
    return { ok: false, reason: `伤害类型「${draft.damageType}」不是规则书里的类型` };
  }
  const bonus = normalizeBonus(draft.bonus);
  // 特殊效果守门（M25 / P2-4）：选了武器效果但类型是护甲 → 拦住。
  // 拦的不是「schema 会拒」（枚举两侧都收），而是**更隐蔽的那层**：`items[]` 只有
  // `acBonus`，`lightbringer` 写进 items 不报错、只是永远没人读——静默失效。
  const effect = effectOf(draft.effectId);
  if (effect !== undefined && effect.kind !== 'weapon') {
    return {
      ok: false,
      reason: `「${effect.label}」是武器效果（额外光耀只在攻击时读武器条目），要挂在武器清单上；当前表单是「护甲饰品」——效果不会生效，请把「类型」切成「武器」再提交`,
    };
  }
  // 武器侧枚举只有两个值（药水不在其中）——类型系统在这里替我们挡住「武器挂药水」
  const weaponId = weaponItemIdOf(draft.effectId);
  return {
    ok: true,
    weapon: {
      name,
      damageExpr: expr,
      damageType: draft.damageType,
      // 0 不加：普通武器不该凭空长出 `magicBonus`（那是「魔法武器」的声明）
      ...(bonus > 0 ? { magicBonus: bonus } : {}),
      // 特殊效果：空串不写（普通 +N 物品），选了才带 id
      ...(weaponId !== undefined ? { itemId: weaponId } : {}),
    },
  };
}

/** 护甲饰品草稿 → 条目；不合法时给出可读原因 */
function buildItem(
  draft: ItemDraft,
): { ok: true; item: MagicItem } | { ok: false; reason: string } {
  const name = normalizeItemName(draft.name);
  if (name === '') return { ok: false, reason: '请填写物品名称' };
  const bonus = normalizeBonus(draft.bonus);
  // 特殊效果守门（同 buildWeapon 的镜像）：龙卫是护甲效果，选成武器 → 拦住。
  // `dragonguard` 写进 weapons 不报错（枚举两侧都收），但引擎只在豁免侧读
  // `items[].itemId`——挂错清单 = 永远不生效，正是要拦的静默失效。
  const effect = effectOf(draft.effectId);
  if (effect !== undefined && effect.kind !== 'armor') {
    return {
      ok: false,
      reason: `「${effect.label}」是武器效果（额外光耀只在攻击时读武器条目），要挂在武器清单上；当前表单是「护甲饰品」——效果不会生效，请把「类型」切成「武器」再提交`,
    };
  }
  return {
    ok: true,
    item: {
      name,
      // `equipped` 是**必填**（schema 不给 default：捡到 ≠ 戴上必须由调用方表态）
      equipped: draft.equip,
      ...(bonus > 0 ? { acBonus: bonus } : {}),
      // 特殊效果：空串不写；龙卫的 id 只有写进 items 才会被豁免侧读到。
      // 收窄到「物品侧能写的值」：武器专属效果（如蜘蛛法杖）不该写进 items[]
      ...(draft.effectId !== '' && isItemSideEffect(draft.effectId)
        ? { itemId: draft.effectId }
        : {}),
    },
  };
}

/**
 * 给一件**武器**。
 *
 * - 追加到 `weapons[]` 末尾（清单是「身上有什么」，不是「拿在哪只手上」）；
 * - `equip=true` 才写 `equippedWeapon = name`；不勾就一个字段都不动；
 * - 不勾时如果它**不会**成为当前武器，回报一句可读提示点明「现在不生效、当前持有谁」。
 */
export function giveWeapon(sheet: Dnd5eSheet, draft: ItemDraft): SheetOpResult {
  const built = buildWeapon(draft);
  if (!built.ok) return built;
  /**
   * 提交前自检一次（P2-3 债 2）：条目是逐字段拼的，正常情况下这里必然干净；
   * 但「构造出带未知键的条目」正是 Zod 会**静默剥掉**的那种失败——
   * 与其让它悄悄丢字段，不如在这里拦住并说清替代写法（belt-and-suspenders）。
   */
  const check = precheckWeaponEntry(built.weapon);
  if (!check.ok) return { ok: false, reason: check.message };
  const list = sheet.weapons ?? [];
  if (list.length >= WEAPONS_MAX) {
    return { ok: false, reason: `武器清单已满（最多 ${WEAPONS_MAX} 件），先取走一件再给` };
  }
  if (list.some((w) => w.name === built.weapon.name)) {
    return {
      ok: false,
      reason: `清单里已经有同名武器「${built.weapon.name}」——武器按名字识别，请换个名字（如「塔隆 +1」）`,
    };
  }
  const weapons = [...list, built.weapon];
  const next: Dnd5eSheet = draft.equip
    ? { ...sheet, weapons, equippedWeapon: built.weapon.name }
    : { ...sheet, weapons };
  const active = activeWeaponName(next);
  const effectNote = built.weapon.itemId === 'lightbringer' ? '（对亡灵命中时另掷 1d6 光耀）' : '';
  const notice = draft.equip
    ? `「${built.weapon.name}」已交给角色，并设为当前武器${effectNote}`
    : active === built.weapon.name
      ? `「${built.weapon.name}」已交出：角色原本没有别的武器，它自动成为当前武器（要收起请用「取走」）${effectNote}`
      : `「${built.weapon.name}」已交出，但目前不生效——角色当前持有的是「${active}」，点它右侧的「设为当前武器」才会用上${effectNote}`;
  return { ok: true, sheet: next, notice };
}

/**
 * 给一件**护甲/饰品**（进 `items[]`；`equipped` 由表单勾选决定） */
export function giveArmor(sheet: Dnd5eSheet, draft: ItemDraft): SheetOpResult {
  const built = buildItem(draft);
  if (!built.ok) return built;
  // 提交前自检（同 `giveWeapon`）：条目不该带未知键，带了就拦住并给替代写法
  const check = precheckItemEntry(built.item);
  if (!check.ok) return { ok: false, reason: check.message };
  const items = sheet.items ?? [];
  if (items.length >= ITEMS_MAX) {
    return { ok: false, reason: `物品清单已满（最多 ${ITEMS_MAX} 件），先取走一件再给` };
  }
  if (items.some((i) => i.name === built.item.name)) {
    return { ok: false, reason: `清单里已经有同名物品「${built.item.name}」，请换个名字` };
  }
  const next = { ...sheet, items: [...items, built.item] };
  const bonusText =
    built.item.acBonus !== undefined ? `+${built.item.acBonus} AC` : '（无 AC 加值）';
  const effectNote = built.item.itemId === 'dragonguard' ? '（对龙的吐息豁免有优势）' : '';
  return {
    ok: true,
    sheet: next,
    notice: built.item.equipped
      ? `「${built.item.name}」已交给角色并穿戴（${bonusText}）${effectNote}`
      : `「${built.item.name}」已交出但未穿戴（${bonusText} 暂不生效）——点「穿上」才生效${effectNote}`,
  };
}

/**
 * 给一件**消耗品**（M25 / P2-6：治疗药水这类，进 `items[]` 且带 `count`）。
 *
 * 三条与武器/护甲不同的地方：
 * 1. `equipped` **强制 false**：schema 要求必填，但药水不是「穿戴」的东西——
 *    让 Host 勾「立刻装备」是没意义的开关，所以这里直接写死，界面也不显示那个框；
 * 2. 必须带 `itemId`（服务端靠它查效果表；没有 id 的消耗品 = 一瓶没法喝的药水）；
 * 3. 带 `count`（1–20）。
 */
export function giveConsumable(sheet: Dnd5eSheet, draft: ItemDraft): SheetOpResult {
  const name = normalizeItemName(draft.name);
  if (name === '') return { ok: false, reason: '请填写物品名称' };
  const effectId = draft.effectId;
  const effect = effectOf(effectId);
  if (effect === undefined || effectId === '') {
    return {
      ok: false,
      reason:
        '消耗品要在「特殊效果」里选一个已实现的效果（目前只有治疗药水）——没有效果的东西喝下去什么都不会发生',
    };
  }
  if (effect.kind !== 'consumable') {
    return {
      ok: false,
      reason: `「${effect.label}」是${effect.kind === 'weapon' ? '武器' : '护甲饰品'}效果，不是消耗品；请把「类型」切回去，或用「特殊效果」选治疗药水`,
    };
  }
  const count = normalizeCount(draft.count);
  // 药水是物品侧的消耗品 → 收窄到物品侧词表（类型层面就挡住武器专属效果）
  const item: MagicItem = {
    name,
    equipped: false,
    ...(isItemSideEffect(effectId) ? { itemId: effectId } : {}),
    count,
  };
  // 与武器/护甲同一道自检：条目不该带 schema 没有的键（Zod 会静默剥掉）
  const check = precheckItemEntry(item);
  if (!check.ok) return { ok: false, reason: check.message };
  const items = sheet.items ?? [];
  if (items.length >= ITEMS_MAX) {
    return { ok: false, reason: `物品清单已满（最多 ${ITEMS_MAX} 件），先取走一件再给` };
  }
  const next = { ...sheet, items: [...items, item] };
  return {
    ok: true,
    sheet: next,
    notice: `「${name}」已交给角色 ×${count}（${effect.description}）——点它右侧的「使用」就能喝`,
  };
}

/** 消耗品数量清洗：空串/NaN → 1，其余取整并钳到 1–20（与 schema 一致） */
export function normalizeCount(raw: number | string): number {
  if (raw === '' || raw === undefined) return CONSUMABLE_COUNT_MIN;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return CONSUMABLE_COUNT_MIN;
  return Math.max(CONSUMABLE_COUNT_MIN, Math.min(CONSUMABLE_COUNT_MAX, Math.trunc(n)));
}

/** 物品清单里的一瓶（界面「使用」按钮用索引定位；`items[]` 没有 id） */
export interface ConsumableRow {
  index: number;
  name: string;
  /** 还剩几个（缺省 1，与服务端 `consumableCountOf` 同口径） */
  count: number;
  /** 效果说明（如「喝下恢复 2d4+2」）；非消耗品不会出现在行里 */
  effectText: string;
  /** 还能不能按（`count > 0`） */
  usable: boolean;
}

/**
 * 清单里的**消耗品**行（`items[]` 下标保持不变，界面靠它发 `item:use`）。
 *
 * `count: 0` 的行**也列出来**（只是 `usable: false`）：刚喝完最后一瓶那一瞬，
 * 界面要能说出「已经用完了」，而不是让条目凭空消失得莫名其妙。
 */
export function consumableRowsOf(sheet: Dnd5eSheet): ConsumableRow[] {
  const rows: ConsumableRow[] = [];
  (sheet.items ?? []).forEach((item, index) => {
    const effect = effectOf(item.itemId ?? '');
    if (effect === undefined || effect.kind !== 'consumable') return;
    const count = item.count ?? 1;
    rows.push({
      index,
      name: item.name,
      count,
      effectText: effect.description,
      usable: count > 0,
    });
  });
  return rows;
}

/**
 * 谁能按「使用」：**角色本人，或 Host / 副 Host**（与服务端 `handleItemUse` 同一口径）。
 *
 * 界面据此决定按钮可见性——**这条判断必须在两个视角下都成立**：
 * 玩家看自己的卡要有按钮，玩家看别人的卡**不能**有（不能替队友喝）。
 */
export function mayUseConsumable(opts: { isSelf: boolean; canHost: boolean }): boolean {
  return opts.isSelf || opts.canHost;
}

/**
 * 本人**不能**自己喝的情形（界面据此给原因，而不是显示一个点了被拒的按钮）。
 *
 * 只有一条：**0 血昏迷 + 普通玩家**——昏迷中无法动作，必须由 Host / 副 Host 灌药。
 * Host / 副 Host 自己手下的人物倒了**不受这条限制**：灌药是「由他人完成的动作」，
 * 而他们就在替桌上执行它；否则单人开团（没有副 KP）时那瓶药永远用不出去。
 * 与服务端 `handleItemUse` 同一条判据（`isSelf && hp <= 0 && !isHostLike`）。
 */
export function selfUseBlockedReason(opts: {
  isSelf: boolean;
  canHost: boolean;
  hpCurrent: number;
}): string | null {
  if (opts.isSelf && !opts.canHost && opts.hpCurrent <= 0) {
    return '你已经昏迷，无法自己喝药——需要 Host / 副 Host 替你灌药';
  }
  return null;
}

/** 把某件武器设为当前武器（等价于写 `equippedWeapon`） */
export function setActiveWeapon(sheet: Dnd5eSheet, name: string): SheetOpResult {
  const list = sheet.weapons ?? [];
  if (!list.some((w) => w.name === name)) {
    return { ok: false, reason: `武器清单里没有「${name}」` };
  }
  return { ok: true, sheet: { ...sheet, equippedWeapon: name }, notice: `当前武器：${name}` };
}

/**
 * 收起当前武器（改指另一件）。
 *
 * **这是本轮唯一「做不到就如实拒绝」的操作**：清单里只有一件武器时，
 * `weaponOf` 会退回 `list[0]`——无论怎么写 `equippedWeapon` 它都还是当前武器。
 * 与其给一个点了没反应的按钮，不如说清原因。
 */
export function unequipWeapon(sheet: Dnd5eSheet, name: string): SheetOpResult {
  const active = activeWeaponName(sheet);
  if (active !== name) return { ok: false, reason: `「${name}」本来就没在手上` };
  const other = (sheet.weapons ?? []).find((w) => w.name !== name);
  if (other === undefined) {
    return {
      ok: false,
      reason: `这是角色唯一的武器：卸下后没有武器可用（服务端会退回清单第一件）。请先给另一件武器，或用「取走」把它移出清单`,
    };
  }
  return {
    ok: true,
    sheet: { ...sheet, equippedWeapon: other.name },
    notice: `已收起「${name}」——当前武器改为「${other.name}」`,
  };
}

/** 取走一件武器：从 `weapons[]` 删除；它若是当前武器，顺位交给下一件 */
export function removeWeapon(sheet: Dnd5eSheet, name: string): SheetOpResult {
  const list = sheet.weapons ?? [];
  if (!list.some((w) => w.name === name)) {
    return { ok: false, reason: `武器清单里没有「${name}」` };
  }
  const weapons = list.filter((w) => w.name !== name);
  const wasActive = activeWeaponName(sheet) === name;
  const next: Dnd5eSheet = { ...sheet, weapons };
  if (wasActive) {
    const heir = weapons[0]?.name;
    // 删掉键（而不是留空串）：`equippedWeapon` 空串会走「匹配不到 → list[0]」，
    // 留下一个指向已删除武器的名字则是死引用，两者都不如直接清掉可读。
    if (heir !== undefined) next.equippedWeapon = heir;
    else delete next.equippedWeapon;
  }
  return {
    ok: true,
    sheet: next,
    notice:
      wasActive && weapons[0] !== undefined
        ? `已取走「${name}」——当前武器改为「${weapons[0].name}」`
        : `已取走「${name}」`,
  };
}

/** 穿上/脱下（`items[].equipped` 是必填布尔，这里只翻转它） */
export function toggleItem(sheet: Dnd5eSheet, index: number): SheetOpResult {
  const items = sheet.items ?? [];
  const target = items[index];
  if (target === undefined)
    return { ok: false, reason: '这件物品已经不在清单里了（状态板可能刚被他人更新）' };
  const next = items.map((item, i) => (i === index ? { ...item, equipped: !item.equipped } : item));
  return {
    ok: true,
    sheet: { ...sheet, items: next },
    notice: `${target.name}：${target.equipped ? '已脱下（加值不再生效）' : '已穿上（加值开始生效）'}`,
  };
}

/** 取走一件物品（按索引：`MagicItem` 没有 id，索引才是它在清单里的身份） */
export function removeItem(sheet: Dnd5eSheet, index: number): SheetOpResult {
  const items = sheet.items ?? [];
  const target = items[index];
  if (target === undefined)
    return { ok: false, reason: '这件物品已经不在清单里了（状态板可能刚被他人更新）' };
  return {
    ok: true,
    sheet: { ...sheet, items: items.filter((_, i) => i !== index) },
    notice: `已取走「${target.name}」`,
  };
}

/**
 * `state:update` 的失败文本 → 给人看的话。
 *
 * `state:update` **没有 ack**（服务端冲突时只 `emitError` + 广播最新版），
 * 所以界面只能从 `store.error`（格式 `[E-ST-01] ...`）里认出来。
 * 认不出时原样返回——宁可显示服务端原话，也不吞掉。
 */
export function stateUpdateErrorText(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  if (raw.includes('E-ST-01')) {
    return '状态板已被他人更新，请重试（面板已刷新到最新版）';
  }
  return raw;
}

/** 物品清单的一行（界面按钮用索引定位；`items[]` 没有 id） */
export interface ItemRow {
  index: number;
  name: string;
  equipped: boolean;
  /** 「+1 AC」这类展示；无加值时为 null */
  bonusText: string | null;
  /** 特殊效果标签（如「对龙吐息豁免有优势」「喝下恢复 2d4+2」）；普通物品为 null */
  effectText: string | null;
  /** 数量标记（消耗品：`×2`；未标数量的普通物品为 null） */
  countText: string | null;
}

/** 物品清单 → 可渲染行（只读，供 Host 块与玩家块列出现有物品） */
export function itemRowsOf(sheet: Dnd5eSheet): ItemRow[] {
  return (sheet.items ?? []).map((item, index) => {
    const effect = effectOf(item.itemId ?? '');
    const consumable = effect?.kind === 'consumable';
    return {
      index,
      name: item.name,
      equipped: item.equipped,
      bonusText: item.acBonus !== undefined ? `+${item.acBonus} AC` : null,
      // 标签取自同一个选项表的 description（不含物品名），避免两处文案漂移
      effectText: effect === undefined ? null : effect.description,
      // 消耗品一律显示数量（缺省 1 也显示，别让「有一瓶」看起来像「无限」）
      countText: consumable
        ? `×${item.count ?? 1}`
        : item.count !== undefined
          ? `×${item.count}`
          : null,
    };
  });
}

/** 武器清单的一行（含「是否当前武器」与「当前持有谁」，用来点明「未持有」） */
export interface WeaponRow {
  index: number;
  name: string;
  active: boolean;
  /** 「+1」这类加值标记；无加值时为 null */
  bonusText: string | null;
  /** 特殊效果标签（如「对亡灵 +1d6 光耀」）；普通武器为 null */
  effectText: string | null;
}

/** 武器清单 → 可渲染行 + 当前持有者名（供 Host 块给按钮与提示文案） */
export function weaponRowsOf(sheet: Dnd5eSheet): {
  rows: WeaponRow[];
  activeName: string | undefined;
} {
  const activeName = activeWeaponName(sheet);
  return {
    activeName,
    rows: (sheet.weapons ?? []).map((weapon, index) => ({
      index,
      name: weapon.name,
      active: weapon.name === activeName,
      bonusText: weapon.magicBonus !== undefined ? `+${weapon.magicBonus}` : null,
      effectText: weapon.itemId === 'lightbringer' ? '对亡灵 +1d6 光耀' : null,
    })),
  };
}

/* ------------------------------------------------------------------ *
 * 未知字段预检（M25 / P2-3 债 2）
 *
 * 问题现场（真实牌桌）：Host 在速建表贴
 * `weapons:[{name:'战锤', damageExpr:'1d8+2', damageType:'bludgeoning',
 *            attackBonus:5, equipped:true}]`
 * → 服务端存下来只剩 name/damageExpr/damageType。**Zod 默认 strip 未知键且不报错**
 * （`PcWeaponSchema` 没有 `attackBonus`/`equipped`），界面也不提示 → Host 以为自己设上了。
 * 这与「开团后改卡静默无效」是同一类病：**静默成功**。
 *
 * 这里**不改 schema**（字段已冻结），只在提交前用**真实 schema**解析一次，把被剥掉的
 * 字段名列出来，并给出**替代写法**（项目口径：错误必须给出可读的补救方向，不能只说「不支持」）。
 * ------------------------------------------------------------------ */

/** 被 schema 剥掉的一个字段 */
export interface DroppedField {
  /** 字段路径，如 `weapons[0].attackBonus` */
  path: string;
  /** 原值（展示用） */
  value: unknown;
  /** 补救建议（替代写法） */
  hint: string;
}

const WEAPON_ALLOWED = 'name / damageExpr / damageType / ability? / rangeFt? / magicBonus?';
const ITEM_ALLOWED = 'name / equipped / acBonus? / notes?';

/**
 * 「这个字段被丢弃了，那应该怎么写」——替代写法映射。
 *
 * 只对**已知的常见错法**给具体建议；其余给「这个层级允许哪些字段」，
 * 让人不用翻代码就能改对（比「不支持」有用得多）。
 */
function hintFor(path: string, value: unknown): string {
  const inWeapons =
    path === 'weapons' || path.startsWith('weapons[') || path.startsWith('weapons.');
  const inItems = path === 'items' || path.startsWith('items[') || path.startsWith('items.');
  const leaf =
    path
      .split('.')
      .at(-1)
      ?.replace(/\[\d+\]$/, '') ?? path;
  if (leaf === 'attackBonus' && inWeapons) {
    return '攻击加值由引擎按「属性调整值 + 熟练 + magicBonus」推导，不需要手填（要 +1 就写 magicBonus: 1）';
  }
  if (leaf === 'equipped' && inWeapons) {
    return '武器没有 equipped：用角色卡的 equippedWeapon 写当前武器名（如 equippedWeapon: "战锤"），或先不装备、留给 Host 面板换手';
  }
  if (leaf === 'equipped' && !inItems) {
    return '装备状态只有两个落点：items[] 条目里的 equipped（必填布尔），或武器用 equippedWeapon 指名';
  }
  if (leaf === 'saveBonus') {
    return '豁免加值本轮未实现（防护戒指只做 acBonus: 1），写它不会被保存';
  }
  if (leaf === 'magicBonus' && !inWeapons) {
    return '魔法武器的加值写在 weapons[] 的条目里（magicBonus: 1–3）';
  }
  if (leaf === 'acBonus' && !inItems) {
    return 'AC 加值写在 items[] 的条目里（items: [{ name, equipped, acBonus }]）';
  }
  if (inWeapons) return `武器只认这些字段：${WEAPON_ALLOWED}`;
  if (inItems) return `物品只认这些字段：${ITEM_ALLOWED}`;
  if (typeof value === 'object' && value !== null) {
    return '本平台没有这一层字段（角色卡结构见 shared 的 PCSheetSchema）';
  }
  return '本平台的角色卡没有这个字段；武器/物品可用字段见 PcWeaponSchema / MagicItemSchema';
}

/**
 * 递归找出「输入里有、解析结果里没有」的键。
 *
 * zod 的 strip 模式正是「解析成功但未知键消失」——所以**对比输入与输出的键差**就能
 * 精确定位被丢弃的字段（含数组下标，如 `weapons[0].equipped`）。
 * 显式写成 `undefined` 的键不算（它不携带信息，报了就是误报）。
 */
export function droppedFieldsOf(input: unknown, parsed: unknown, path = ''): DroppedField[] {
  if (Array.isArray(input)) {
    if (!Array.isArray(parsed)) return [];
    const out: DroppedField[] = [];
    input.forEach((item, index) => {
      out.push(...droppedFieldsOf(item, parsed[index], `${path}[${index}]`));
    });
    return out;
  }
  if (
    typeof input === 'object' &&
    input !== null &&
    typeof parsed === 'object' &&
    parsed !== null
  ) {
    const parsedRecord = parsed as Record<string, unknown>;
    const out: DroppedField[] = [];
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      const childPath = path === '' ? key : `${path}.${key}`;
      if (value === undefined) continue;
      if (!(key in parsedRecord)) {
        out.push({ path: childPath, value, hint: hintFor(childPath, value) });
        continue;
      }
      out.push(...droppedFieldsOf(value, parsedRecord[key], childPath));
    }
    return out;
  }
  return [];
}

/** 预检结果：要么干净（带着解析后的数据），要么带着「被丢弃的字段 + 可读原因」 */
export type PrecheckResult =
  { ok: true; data: unknown } | { ok: false; dropped: DroppedField[]; message: string };

/** 被丢弃字段 → 告警正文（列字段名 + 每条给替代写法） */
export function droppedFieldsMessage(dropped: readonly DroppedField[]): string {
  const names = dropped.map((d) => d.path).join('、');
  const lines = dropped.map((d) => `· ${d.path}：${d.hint}`);
  return `以下字段不会被保存（本平台没有这些字段）：${names}\n${lines.join('\n')}`;
}

/** schema 校验失败的正文（本地先拦一次，别让服务端替我们报错） */
function invalidMessage(error: {
  issues: Array<{ path: PropertyKey[]; message: string }>;
}): string {
  const lines = error.issues
    .slice(0, 8)
    .map((i) => `· ${i.path.join('.') || '（根）'}：${i.message}`);
  const more = error.issues.length > 8 ? `\n（另有 ${error.issues.length - 8} 条未列出）` : '';
  return `角色卡不合法，服务端会拒绝：\n${lines.join('\n')}${more}`;
}

/**
 * 速建表/角色卡提交前预检（**用真实 schema**，不改 schema）。
 *
 * - 解析失败 → 直接给字段路径与原因（本地拦下，不浪费一次往返）；
 * - 解析成功但有未知键 → 列出被剥字段 + 替代写法；
 * - 干净 → `ok: true` 且 `dropped` 为空（**无未知键时不许误报**）。
 */
export function precheckSheet(input: unknown): PrecheckResult {
  const parsed = PCSheetSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, dropped: [], message: invalidMessage(parsed.error) };
  }
  const dropped = droppedFieldsOf(input, parsed.data);
  if (dropped.length === 0) return { ok: true, data: parsed.data };
  return { ok: false, dropped, message: droppedFieldsMessage(dropped) };
}

/** 武器条目预检（物品（Host）表单提交前自检：构造出的条目也会被复查一次） */
export function precheckWeaponEntry(input: unknown): PrecheckResult {
  const parsed = PcWeaponSchema.safeParse(input);
  if (!parsed.success) return { ok: false, dropped: [], message: invalidMessage(parsed.error) };
  const dropped = droppedFieldsOf(input, parsed.data);
  if (dropped.length === 0) return { ok: true, data: parsed.data };
  return { ok: false, dropped, message: droppedFieldsMessage(dropped) };
}

/** 物品条目预检（同上） */
export function precheckItemEntry(input: unknown): PrecheckResult {
  const parsed = MagicItemSchema.safeParse(input);
  if (!parsed.success) return { ok: false, dropped: [], message: invalidMessage(parsed.error) };
  const dropped = droppedFieldsOf(input, parsed.data);
  if (dropped.length === 0) return { ok: true, data: parsed.data };
  return { ok: false, dropped, message: droppedFieldsMessage(dropped) };
}
