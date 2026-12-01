import { z } from 'zod';
import { Dnd5eAbilitySchema, Dnd2024ClassIdSchema } from './dnd2024.js';
import { DamageTypeSchema } from './combat-rules.js';

/**
 * 法术契约（M24）。
 *
 * 依据 5e 2024「法术」章节（本地 `00.development/refs/DND5e_chm_full/玩家手册2024/法术/`），
 * 口径裁决见 `00.development/ADR-2026-10-30-法术子系统房规.md`。
 *
 * ## 这一层只放「规则书有确定数值/枚举」的东西
 *
 * 环阶、学派、施法时间类型、距离、成分、持续时间、豁免属性、伤害骰与类型、效应区域形状
 * ——这些是规则事实，会被「施法引擎」「KP 回合」「界面」「升级推荐」四处同时消费，
 * 枚举散落必然写错（与 `combat-rules.ts` 同一理由）。
 *
 * **法术效应正文不进契约**：那是受版权保护的表达。数据文件只存机制字段，
 * 效果描述由 KP 按叙事自由发挥——这正是「叙事交给 LLM，规则交给代码」的分界。
 *
 * ## 三条容易搞错的口径（都来自规则书原文，不是推断）
 *
 * 1. 法术豁免 DC = 8 + 施法属性调整值 + 熟练加值；法术攻击加值 = 施法属性调整值 + 熟练加值。
 * 2. 专注同时只能一个；受伤维持专注的体质豁免 DC = max(10, floor(伤害/2))，**上限 30**；
 *    失能或死亡立即终止。
 * 3. 每个回合通过施法**至多消耗一个法术位**（魔法动作耗位 + 附赠动作耗位同回合不允许）；
 *    戏法与仪式不耗位，因此不受此限。
 */

// ---- 学派（8 种，本身不带规则）----

export const SPELL_SCHOOLS = [
  '防护',
  '咒法',
  '预言',
  '惑控',
  '塑能',
  '幻术',
  '死灵',
  '变化',
] as const;
export type SpellSchool = (typeof SPELL_SCHOOLS)[number];
export const SpellSchoolSchema = z.enum(SPELL_SCHOOLS);

// ---- 施法时间 ----

/**
 * 施法时间类型。
 *
 * `longer` 涵盖 1 分钟以上的所有时长（1分钟/10分钟/1小时/8小时/12小时/24小时）：
 * 战斗中这类法术的规则是「每个自己的回合都要执行魔法动作并保持专注」，
 * 引擎无法在一个回合内结算完，因此只登记类型与原文短语，结算交 Host 裁决。
 */
export const CASTING_TIME_KINDS = ['action', 'bonus', 'reaction', 'longer'] as const;
export type CastingTimeKind = (typeof CASTING_TIME_KINDS)[number];

/**
 * 反应法术的触发条件（M24）。
 *
 * 规则书里施法时间为「反应」的法术**全库只有 4 条**（已逐条核对数据文件），
 * 每个对应一个触发时机。把它结构化的理由：反应法术的规则是「只在触发条件满足时可用」，
 * 用一段中文去 `includes('命中')` 判既不可测，也无法表达「谁对谁」。
 */
export const REACTION_TRIGGERS = [
  'hit-by-attack',
  'targeted-by-magic-missile',
  'damaged-by-visible-creature',
  'falling',
  'creature-casts-spell',
] as const;
export type ReactionTrigger = (typeof REACTION_TRIGGERS)[number];

/** 触发条件的中文说明（给玩家看的解释；与 `CastingTime.text` 的原文短语分开） */
export const REACTION_TRIGGER_LABELS: Record<ReactionTrigger, string> = {
  'hit-by-attack': '当你被攻击命中时',
  'targeted-by-magic-missile': '当你成为魔法飞弹的目标时',
  'damaged-by-visible-creature': '当你受到 60 尺内可见生物的伤害时',
  falling: '当你或 60 尺内可见生物坠落时',
  'creature-casts-spell': '当你看见 60 尺内生物施展法术时',
};

export const CastingTimeSchema = z.object({
  kind: z.enum(CASTING_TIME_KINDS),
  /**
   * 原文短语（如「附赠动作，当你使用近战武器命中一个目标后立即执行」）。
   * 这是**机制短语**而非效应正文，可以入库：反应/附赠法术的触发条件必须能被读到。
   */
  text: z.string().max(80).default(''),
  /** 触发条件摘要（仅反应/附赠且原文带触发条件时有值），供网关校验「现在能不能施」 */
  trigger: z.string().max(80).optional(),
  /** 结构化触发条件（仅反应法术有值）；见 `REACTION_TRIGGERS` */
  triggerKind: z.enum(REACTION_TRIGGERS).optional(),
});
export type CastingTime = z.infer<typeof CastingTimeSchema>;

// ---- 施法距离 ----

export const RANGE_KINDS = ['self', 'touch', 'ranged', 'unlimited', 'special'] as const;
export type RangeKind = (typeof RANGE_KINDS)[number];

export const SpellRangeSchema = z.object({
  kind: z.enum(RANGE_KINDS),
  /** 距离（尺）；kind='ranged' 时必有。1 里按 5280 尺换算（投影术「500里」= 2,640,000） */
  ft: z.number().int().min(0).max(10_000_000).optional(),
  text: z.string().max(40).default(''),
});
export type SpellRange = z.infer<typeof SpellRangeSchema>;

// ---- 法术成分（只留布尔；材料名属描述性正文，不入库）----

export const SpellComponentsSchema = z.object({
  v: z.boolean().default(false),
  s: z.boolean().default(false),
  m: z.boolean().default(false),
});
export type SpellComponents = z.infer<typeof SpellComponentsSchema>;

// ---- 持续时间 ----

/**
 * 持续时间。`rounds` 把时长换算成回合（1 轮 = 6 秒，1 分钟 = 10 回合…），
 * 用于状态轮数递减与专注到期提示；「立即」「特殊」「直至被解除」不带 rounds。
 *
 * **不做自动到期**（看板红线，M14 决议 3 / ADR-3-06）：rounds 只是给 Host 与界面看的数字，
 * 服务端在回合推进时递减并给出到期提示，移除仍由 Host 或专注规则触发。
 */
export const SpellDurationSchema = z.object({
  concentration: z.boolean().default(false),
  rounds: z.number().int().min(0).max(1_000_000).optional(),
  text: z.string().max(40).default(''),
});
export type SpellDuration = z.infer<typeof SpellDurationSchema>;

// ---- 结算方式（房规 R3 的四分类）----

/**
 * 一道法术的结算方式，决定引擎走哪条链路：
 *
 * - `attack`：法术攻击检定（近战/远程法术攻击），命中后掷伤害；
 * - `save`：目标豁免，失败全额/成功半伤或**成功即免**（`halfOnSuccess`；缺省 false = 成功即免）；
 * - `auto`：无攻击无豁免的确定伤害（如魔法飞弹）；
 * - `utility`：功能类，引擎**只记账**（扣法术位 + 建专注），效果交 KP 叙事。
 *
 * 这是 ADR-2026-10-30 R3 的直接落地：391 条全入库，但只有前三类被引擎算。
 */
export const SPELL_RESOLUTIONS = ['attack', 'save', 'auto', 'utility'] as const;
export type SpellResolution = (typeof SPELL_RESOLUTIONS)[number];

/** 法术攻击的形态（决定射程带与近身劣势口径） */
export const SPELL_ATTACK_KINDS = ['melee', 'ranged'] as const;
export type SpellAttackKind = (typeof SPELL_ATTACK_KINDS)[number];

export const SpellSaveSchema = z.object({
  ability: Dnd5eAbilitySchema,
  /**
   * 豁免成功时伤害减半（向下取整）。规则书原文：「许多豁免效应会在目标成功通过豁免检定时，
   * 只对目标造成半伤（向下取整）」。
   *
   * ⚠️ **缺省 `false` 的含义是「豁免成功即完全免除」**（不是「没声明」）——
   * 原文常见写法是「失败 X…**否则**受到…伤害」，成功 = 抵抗住 = 0 伤害
   * （如圣火术、诺西克腐化凝视）。**成功时的伤害一律走
   * `domain/combat/hazards.ts` 的 `damageOnSuccessfulSave`**（三支的唯一判据，P0-14）。
   */
  halfOnSuccess: z.boolean().default(false),
});
export type SpellSave = z.infer<typeof SpellSaveSchema>;

/** 戏法强化：按**角色总等级**提升（5/11/17 级三档），与职业等级无关 */
export const CantripScalingSchema = z.partialRecord(
  z.enum(['5', '11', '17']),
  z.string().min(1).max(40),
);
export type CantripScaling = z.infer<typeof CantripScalingSchema>;

export const SpellDamageSchema = z.object({
  /** 基础伤害骰式（如 `8d6`、`1d10`、`1d4+1`）；升环/戏法强化在下面两栏 */
  expr: z.string().min(1).max(40),
  type: DamageTypeSchema,
  /** 戏法强化表：`{ "5": "2d6", "11": "3d6", "17": "4d6" }` */
  cantrip: CantripScalingSchema.optional(),
  /**
   * 升环增量：**只记单一数值增量**（如 `1d6`、`1d10`、`2`）。
   * 复合描述（每环既加伤害又加目标数）留空——那种法术的升环由 Host 裁决，
   * 强行结构化会把「加目标」误当成「加伤害」。
   */
  upcastPerLevel: z.string().max(20).optional(),
});
export type SpellDamage = z.infer<typeof SpellDamageSchema>;

/** 治疗量（只记机制骰式，不记描述） */
export const SpellHealingSchema = z.object({
  expr: z.string().min(1).max(40),
  /** 升环增量，同 damage 口径 */
  upcastPerLevel: z.string().max(20).optional(),
});
export type SpellHealing = z.infer<typeof SpellHealingSchema>;

// ---- 效应区域（六种形状，源点规则见 ADR R1）----

export const AREA_SHAPES = ['sphere', 'cone', 'cube', 'cylinder', 'line', 'aura'] as const;
export type AreaShape = (typeof AREA_SHAPES)[number];

/**
 * 效应区域。**规则书没有「区域如何覆盖格子」的条文**，本项目按 ADR-2026-10-30 R1：
 * 格子中心落在区域内即视为被覆盖（房规）。
 *
 * `originIncluded`：源点所在格是否算区域的一部分。规则书原文——球状/柱状包含，
 * 锥/线/立方/光环不包含（除创造者选择包含）。引擎按此判定，不由法术各自声明。
 */
export const SpellAreaSchema = z.object({
  shape: z.enum(AREA_SHAPES),
  /** 尺寸（尺）：球/光环=半径，立方=边长，柱=底面半径，锥/线=长度 */
  ft: z.number().int().min(5).max(1000),
  /** 线状/锥状/立方/光环的宽度或高度（尺）；球状不用 */
  widthFt: z.number().int().min(0).max(1000).optional(),
  originIncluded: z.boolean(),
});
export type SpellArea = z.infer<typeof SpellAreaSchema>;

/** 目标形态：决定网关如何校验「这个目标合法吗」 */
export const SPELL_TARGETINGS = ['self', 'point', 'creature', 'creatures', 'object'] as const;
export type SpellTargeting = (typeof SPELL_TARGETINGS)[number];

// ---- 专注（挂在令牌上，随状态板落盘）----

/**
 * 一个令牌正在维持的专注。
 *
 * 依据规则书（`术语汇编/其他术语.htm` 完整穷举三类打断）：同时只能维持一个；
 * 受伤需体质豁免 `DC = max(10, floor(伤害/2))`（上限 30）；失能或死亡立即终止。
 *
 * **挂在令牌而不是角色卡**：专注是战斗态（会因伤害/失能/死亡终止），角色卡是持久态
 * （跨场次存盘）。挂卡上会出现「长休后专注还在」「换图后专注还在」这类规则错误。
 *
 * 刻意只存**引用与剩余轮数**，不存法术效果本体：效果由 KP 叙事与状态系统表达，
 * 引擎只记账（ADR-2026-10-30 R3 的同一口径）。
 */
export const ConcentrationStateSchema = z.object({
  /** 正在维持专注的法术 id（`Spell.id`） */
  spellId: z.string().min(1).max(80),
  /** 法术名（展示用；存下来避免每次回查数据文件） */
  spellName: z.string().min(1).max(60),
  /** 施放时实际用的法术环阶（升环时与 `spell.level` 不同） */
  castLevel: z.number().int().min(0).max(9),
  /** 剩余回合；缺省 = 不自动到期（「直至被解除」这类） */
  rounds: z.number().int().min(0).max(1_000_000).optional(),
});
export type ConcentrationState = z.infer<typeof ConcentrationStateSchema>;

// ---- 法术条目本体 ----

export const SpellSchema = z.object({
  /** 稳定 id：英文名小写去空格连字符（如 `acid-splash`、`magic-missile`） */
  id: z.string().min(1).max(80),
  /** 中文名（展示与检索主键） */
  name: z.string().min(1).max(60),
  /** 英文名（与数据源标题一致，便于核对） */
  enName: z.string().max(60).default(''),
  /** 环阶 0–9，0 = 戏法 */
  level: z.number().int().min(0).max(9),
  school: SpellSchoolSchema,
  /** 属于哪些职业的法术列表（六职业 id；空数组 = 六职业都没有，仅入库备查） */
  classes: z.array(Dnd2024ClassIdSchema).default([]),
  castingTime: CastingTimeSchema,
  range: SpellRangeSchema,
  components: SpellComponentsSchema,
  duration: SpellDurationSchema,
  /** 仪式版：施法时间 +10 分钟、不耗法术位、**不可升环** */
  ritual: z.boolean().default(false),
  resolution: z.enum(SPELL_RESOLUTIONS),
  /** resolution='attack' 时必有 */
  attackKind: z.enum(SPELL_ATTACK_KINDS).optional(),
  /** resolution='save' 时必有 */
  save: SpellSaveSchema.optional(),
  damage: SpellDamageSchema.optional(),
  healing: SpellHealingSchema.optional(),
  area: SpellAreaSchema.optional(),
  /**
   * 目标形态。
   *
   * **可选**：数据里 30 条法术的正文推不出目标形态（规则书写法各异），
   * 强行填默认值等于替规则书编造。缺失时引擎按 `range.kind` 兜底推断
   * （见 `targetingOf`）：`self` → 自身；有 `area` → 一点；`touch`/`ranged` → 一名生物。
   * 这样「拿不准」不会变成「假定是单体生物」这种明确的错误。
   */
  targeting: z.enum(SPELL_TARGETINGS).optional(),
  /**
   * 是否已人工复核机制字段。
   *
   * 数据由脚本从规则书 HTML 抽取，正则推断难免有噪声；`reviewed=false` 的条目
   * 引擎仍可结算，但界面会标注「机制字段待复核」——诚实优于假装全对。
   */
  reviewed: z.boolean().default(false),
  /** 机制性备注（≤60 字）：如「同时含豁免」「升环描述复合，未抽」；不得写效应正文 */
  notes: z.string().max(60).optional(),
});
export type Spell = z.infer<typeof SpellSchema>;

/** 法术数据文件（`data/dnd2024/spells/mechanics.json`） */
export const SpellLibrarySchema = z.object({
  source: z.string().default(''),
  generatedAt: z.string().default(''),
  spells: z.array(SpellSchema),
});
export type SpellLibrary = z.infer<typeof SpellLibrarySchema>;

// ---- 法术位表 ----

/**
 * 单级法术位一行。`slots` 恰好 9 个数（一环…九环），没有该环为 0。
 *
 * 数据来源：各职业页的「每环法术位」表（已用脚本按表头对齐抽取，20 级 × 9 环逐格比对，
 * 四个全施法者表全等）。这是规则书数值，不是推断。
 */
export const SpellSlotRowSchema = z.object({
  level: z.number().int().min(1).max(20),
  /** 戏法数；某些职业页无此列时为 undefined */
  cantrips: z.number().int().min(0).max(10).optional(),
  /** 准备法术数；某些职业页无此列时为 undefined */
  prepared: z.number().int().min(0).max(30).optional(),
  slots: z.array(z.number().int().min(0).max(4)).length(9),
});
export type SpellSlotRow = z.infer<typeof SpellSlotRowSchema>;

export const SpellSlotTableSchema = z.object({
  source: z.string().default(''),
  generatedAt: z.string().default(''),
  /** 职业 id → 20 行法术位表（只含施法职业） */
  classes: z.partialRecord(Dnd2024ClassIdSchema, z.array(SpellSlotRowSchema)),
});
export type SpellSlotTable = z.infer<typeof SpellSlotTableSchema>;

// ---- 纯函数：规则书公式（前后端共用，保证同一套算法）----

/** 法术豁免 DC = 8 + 施法属性调整值 + 熟练加值（规则书原文，两处独立表述一致） */
export function spellSaveDc(spellcastingMod: number, proficiencyBonus: number): number {
  return 8 + spellcastingMod + proficiencyBonus;
}

/** 法术攻击加值 = 施法属性调整值 + 熟练加值（规则书原文） */
export function spellAttackBonus(spellcastingMod: number, proficiencyBonus: number): number {
  return spellcastingMod + proficiencyBonus;
}

/**
 * 维持专注的体质豁免 DC = max(10, floor(伤害 / 2))，**上限 30**。
 *
 * 规则书原文：「该次体质豁免的DC等于10，或者等于你所受伤害的一半（向下取整），
 * 两者取高者，DC至高为30」。上限是原文明确写的，漏掉会让大伤害把 DC 推到掷不出。
 */
export function concentrationDc(damageTaken: number): number {
  const half = Math.floor(Math.max(0, damageTaken) / 2);
  return Math.min(30, Math.max(10, half));
}

/**
 * 该环阶的法术位名（与 `StateBoardPc.resources[].name` 的约定命名一致）。
 *
 * 沿用既有通用资源计数器而不给角色卡加字段（见 ADR-2026-10-30 第二条约束）：
 * `ResourceSchema` 的注释本来就写明它承载「法术位、弹药、理智点余量」。
 */
export const SPELL_SLOT_RESOURCE_NAMES: Record<number, string> = {
  1: '一环法术位',
  2: '二环法术位',
  3: '三环法术位',
  4: '四环法术位',
  5: '五环法术位',
  6: '六环法术位',
  7: '七环法术位',
  8: '八环法术位',
  9: '九环法术位',
};

/** 环阶中文名（0 环单独叫戏法，不能叫「零环法术位」——戏法不耗位） */
export const SPELL_LEVEL_LABELS: Record<number, string> = {
  0: '戏法',
  1: '一环',
  2: '二环',
  3: '三环',
  4: '四环',
  5: '五环',
  6: '六环',
  7: '七环',
  8: '八环',
  9: '九环',
};

/**
 * 取一道法术的目标形态，数据缺失时按规则书可推的线索兜底。
 *
 * 顺序：数据给的 `targeting` → **有 `area` 就是「一点」** → `range.kind='self'` 才是自身
 * → 其余按「一名生物」（触碰与指定距离的单体法术占绝大多数）。
 *
 * ⚠️ 两件容易混淆的事（实测踩过）：
 * - `range.kind='self'` 只表示**源点在你身上**，不表示「只影响你自己」。
 *   雷鸣波、燃烧之手、闪电束、灵体卫士都是 `range=self` 但**范围效应**——
 *   它们的 `targeting` 必须是 `point`（以自己为源点铺开），不是 `self`。
 * - 因此**先判 `area`，再判 `range`**。顺序反了会让这些法术变成「不能指定目标」，
 *   实战中直接施不出来。
 */
export function targetingOf(spell: Spell): SpellTargeting {
  if (spell.targeting !== undefined) return spell.targeting;
  if (spell.area !== undefined) return 'point';
  if (spell.range.kind === 'self') return 'self';
  return 'creature';
}

/**
 * 这道法术该从**哪一侧**的棋子列表里选目标（M25 / P1-6）。
 *
 * ## 为什么需要它
 * 施法界面的目标下拉此前直接复用「攻击候选」（只列敌对且未倒下），后果有两条：
 * 1. **祝福术这类增益只能对盟友施放**，面板却只列敌人 → 引擎做好了、界面够不到；
 * 2. **倒下的队友被排除** → 牧师无法从界面给 0 血队友疗伤，而那是 LMoP 里
 *    牧师最重要的一个动作。
 *
 * ## 判定依据：**已有数据**（不新增字段、不在 web 另写一套）
 * - `targetingOf(spell) === 'self'` → `self`（不需要挑目标）；
 * - `targetingOf(spell) === 'object'` → `object`（目标不是棋子，见下）；
 * - `spell.healing !== undefined` 或 `resolution === 'utility'` → `ally`；
 * - 其余（`attack` / `save` / `auto`）→ `enemy`。
 *
 * 依据来自真实数据分布（`data/dnd2024/spells/mechanics.json`，391 条）：带 `healing`
 * 的 7 条全是治疗；`bless` / `heroism` / `aid` / `mage-armor` / `haste` / `shield`
 * 全是 `utility`；`fireball` / `sacred-flame` / `guiding-bolt` / `magic-missile` / `bane`
 * 全是 `attack` / `save` / `auto`。
 *
 * ## `object` 这一侧是什么
 * 目标**不是棋子**：修复术/敲击术/魔法武器/活化物品这类，棋盘上没有物件令牌可指定。
 * 界面此时**必须给出解释**（旧代码是「下拉不渲染 + 按钮禁用 + 一个字没有」，
 * 玩家只能对着灰按钮猜）。
 *
 * ## 覆盖表：抽取噪声造成的 6 条错判（**必须显式纠正**）
 * 界面**没有别的办法指定目标**（不能手输令牌 id、不能点棋子当目标）——
 * 所以「没列出来」就等于「施不了」。这 6 条按数据分类会落到**错的一侧**，
 * 于是它们在这里被显式覆盖（同一个函数内的一小段特例，不是第二处真源）：
 * - `sanctuary`（庇护术）：实际是「守护一个生物」的增益，数据里却是 `save`——
 *   因为原文的豁免由**攻击者**掷，抽取时被当成了目标的豁免 → `ally`；
 * - `seeming`（伪装术）：伪装盟友，数据 `save|creatures` → `ally`；
 * - `calm-emotions`（安定心神）：安抚盟友情绪（点源铺开），数据 `save|point` → `ally`；
 * - `maze`（迷宫术）：放逐一个生物，数据 `utility|creature` → `enemy`；
 * - `awaken`（启智术）：目标通常是 GM 侧的野兽/植物（本仓里就是 `mon:` 令牌），
 *   数据 `utility|creature` → `enemy`（列在 ally 侧反而选不到那个令牌）；
 * - `animate-dead`（活化死尸）：目标是**尸体**——本仓的令牌模型里「尸体」就是
 *   **倒下的棋子**，所以它 `enemy` 侧 + **允许倒下**（与其它伤害类相反，见 `castAllowsDowned`）。
 */
export type CastTargetSide = 'self' | 'ally' | 'enemy' | 'object';

/**
 * 抽取噪声的显式覆盖（见 `castTargetSideOf` 注释）。**改这张表要同时改测试**。
 */
export const CAST_TARGET_OVERRIDES: Record<
  string,
  { side: CastTargetSide; allowsDowned?: boolean }
> = {
  sanctuary: { side: 'ally' },
  seeming: { side: 'ally' },
  'calm-emotions': { side: 'ally' },
  maze: { side: 'enemy' },
  awaken: { side: 'enemy' },
  // 尸体 = 倒下的棋子：这一条与其它 enemy 侧法术相反，**要**倒下
  'animate-dead': { side: 'enemy', allowsDowned: true },
};

/** 这道法术该从哪一侧选目标（见 `castTargetSideOf` 注释） */
export function castTargetSideOf(spell: Spell): CastTargetSide {
  const override = CAST_TARGET_OVERRIDES[spell.id];
  if (override !== undefined) return override.side;
  const targeting = targetingOf(spell);
  if (targeting === 'self') return 'self';
  if (targeting === 'object') return 'object';
  if (spell.healing !== undefined || spell.resolution === 'utility') return 'ally';
  return 'enemy';
}

/**
 * 这一类目标**允不允许**选「已倒下」的棋子。
 *
 * - 治疗/增益侧：**要**（把 0 血队友拉起来是牧师最重要的动作；`healResetsDeathSaves`
 *   会自动脱昏迷 + 清死亡豁免）；
 * - 伤害/控制侧：**不要**（打尸体没意义）；
 * - 例外：`animate-dead` 的目标就是尸体 → 允许（见覆盖表）。
 */
export function castAllowsDowned(spell: Spell): boolean {
  const override = CAST_TARGET_OVERRIDES[spell.id];
  if (override?.allowsDowned !== undefined) return override.allowsDowned;
  return castTargetSideOf(spell) === 'ally';
}

/**
 * 这次施法要不要从**棋子列表**里挑目标。
 *
 * 与旧的 `targeting !== 'self'` 同义，但收成一处：`object` 侧也算「需要目标」
 * （只是**没有可选的棋子**）——界面据此给出解释，而不是静默禁用。
 */
export function castNeedsTokenTarget(spell: Spell): boolean {
  return castTargetSideOf(spell) !== 'self';
}

/**
 * 施法时实际消耗的法术位环阶：戏法与仪式为 0（不耗位），其余取法术自身环阶。
 *
 * 升环施展时调用方传 `slotLevel`（更高环），此处只回答「这道法术正常情况下要不要耗位」。
 */
export function spellSlotLevelFor(spell: Spell, useRitual = false): number {
  if (spell.level === 0) return 0;
  if (useRitual && spell.ritual) return 0;
  return spell.level;
}

/**
 * 按角色总等级取戏法强化的伤害骰式（5/11/17 三档，取不超过当前等级的最高档）。
 * 没有强化表或等级不足 5 时返回基础骰式。
 */
export function cantripDamageExpr(damage: SpellDamage, characterLevel: number): string {
  const table = damage.cantrip;
  if (table === undefined) return damage.expr;
  const tiers = [17, 11, 5] as const;
  for (const tier of tiers) {
    if (characterLevel >= tier) {
      const hit = table[String(tier) as '5' | '11' | '17'];
      if (hit !== undefined) return hit;
    }
  }
  return damage.expr;
}

/**
 * 升环增量叠加：把 `upcastPerLevel` 按超出环数叠到基础骰式上。
 *
 * **只支持单一骰式增量**（`1d6` → `8d6` 升到五环变 `10d6`）；`+2` 这种定值增量
 * 追加到调整值部分。抽不出增量的法术（复合描述）调用方应传 `slotLevel === spell.level`，
 * 由 Host 裁决强化效果——这条边界写进 ADR，不在代码里猜。
 */
export function upcastDamageExpr(
  baseExpr: string,
  upcastPerLevel: string | undefined,
  slotLevel: number,
  spellLevel: number,
): string {
  const extra = Math.max(0, slotLevel - spellLevel);
  if (upcastPerLevel === undefined || extra === 0) return baseExpr;
  const dice = upcastPerLevel.match(/^(\d+)d(\d+)$/);
  if (dice !== null) {
    const count = Number(dice[1]) * extra;
    const faces = dice[2];
    const base = baseExpr.match(/^(\d+)d(\d+)((?:[+-]\d+)?)$/);
    if (base !== null && base[2] === faces) {
      return `${Number(base[1]) + count}d${faces}${base[3] ?? ''}`;
    }
    return `${baseExpr}+${count}d${faces}`;
  }
  const flat = Number(upcastPerLevel);
  if (Number.isFinite(flat) && flat > 0) {
    return `${baseExpr}+${flat * extra}`;
  }
  return baseExpr;
}

/**
 * 治疗量升环（与 `upcastDamageExpr` 同一套增量规则，只是语义不同）。
 *
 * 为什么单列一个函数：治疗骰式的增量规则与伤害完全一致（`1d8`→升一环加 `1d8`、
 * `+2` 追加到定值部分），但**两者语义不同、调用点不同**，共用一个名字会让
 * 「疗伤术升环」读起来像在算伤害。实现上刻意委托给 `upcastDamageExpr`，
 * 保证两条路径的算术**永远不可能分叉**。
 */
export function upcastHealingExpr(
  baseExpr: string,
  upcastPerLevel: string | undefined,
  slotLevel: number,
  spellLevel: number,
): string {
  return upcastDamageExpr(baseExpr, upcastPerLevel, slotLevel, spellLevel);
}

/** 该法术能否用这个环阶的法术位施展（戏法随便；仪式不升环） */
export function canCastAtLevel(
  spell: Spell,
  slotLevel: number,
  useRitual = false,
): { ok: true } | { ok: false; reason: string } {
  if (spell.level === 0) return { ok: true };
  if (useRitual) {
    if (!spell.ritual) return { ok: false, reason: '这道法术没有仪式版' };
    return { ok: true };
  }
  if (slotLevel < spell.level) {
    return {
      ok: false,
      reason: `${spell.name}是${SPELL_LEVEL_LABELS[spell.level]}法术，不能用${SPELL_LEVEL_LABELS[slotLevel] ?? `${slotLevel} 环`}法术位施展`,
    };
  }
  if (slotLevel > 9) return { ok: false, reason: '法术位环阶超出九环' };
  return { ok: true };
}
