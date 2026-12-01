import { z } from 'zod';

/**
 * D&D 2024 规则数据契约（M16）。
 *
 * 数据来源：5e 2024 玩家手册 / 怪物图鉴的**数值与名称类事实**（等级表、熟练加值、
 * 生命骰、特性名、XP 阈值）。规则书的描述性正文不进仓库——那是受版权保护的表达，
 * 而数值表不是。所有数据文件都带 `source` 字段标注出处。
 *
 * 三条设计约束：
 * 1. **数值服务端权威**：XP→等级、HP、熟练加值、战斗建议全部由代码算，AI 只读不算；
 * 2. **只读数据**：职业/升级表是纯数据，运行时不做写操作（用户自制职业不在这期范围）；
 * 3. **向后兼容**：角色卡新增字段全部可选，旧卡照常解析与游玩。
 */

export const DND2024_CLASS_IDS = [
  'fighter',
  'bard',
  'wizard',
  'sorcerer',
  'druid',
  'paladin',
  /**
   * M25 / P0-5：补上 LMoP 官方预生成角色需要的两个职业。
   *
   * 入门套装 5 张官方卡是「战士 / **牧师** / **盗贼** / 法师 / 战士」——少了这两个，
   * 40% 的官方卡连存都存不进去（`classId` 被 enum 拒）。
   * 游荡者本体不施法（诡术师子职才施法，子职数据不在本轮范围）：它有职业数据，
   * 但**没有法术位表、也没有职业法术列表**，这是规则事实不是数据缺失。
   */
  'cleric',
  'rogue',
] as const;
export type Dnd2024ClassId = (typeof DND2024_CLASS_IDS)[number];
export const Dnd2024ClassIdSchema = z.enum(DND2024_CLASS_IDS);

export const ABILITY_KEYS = ['str', 'dex', 'con', 'int', 'wis', 'cha'] as const;
export type AbilityKey = (typeof ABILITY_KEYS)[number];
/** 六维键的 Schema（M24：法术豁免属性、施法属性都要用它） */
export const Dnd5eAbilitySchema = z.enum(ABILITY_KEYS);

/** 单个等级的记录（来自职业特性表） */
export const ClassLevelRowSchema = z.object({
  level: z.number().int().min(1).max(20),
  /** 熟练加值（等级决定，不需要查表推断） */
  pb: z.number().int().min(2).max(6),
  /** 该等级获得的特性名（中文，供展示与推荐） */
  features: z.array(z.string()).default([]),
  /**
   * 该等级的资源数值。抽取口径（对着职业特性表逐步核过，8 个职业一致）：
   * 取「职业特性」列**之后**的所有列，按原列序只收**数值**单元格；原书印「—」
   * 的列跳过——所以同一职业不同等级的数组长度会不同（圣武士 1 级是
   * [准备法术, 一环位]，3 级起前面多出「引导神力」）。含义随职业而定，
   * 列名见 `resourceLabels`。
   */
  resources: z.array(z.number().int()).default([]),
});
export type ClassLevelRow = z.infer<typeof ClassLevelRowSchema>;

/** 职业定义 */
export const ClassDefinitionSchema = z.object({
  id: z.enum(DND2024_CLASS_IDS),
  name: z.string(),
  /** 主要属性（中文，可能是「力量或敏捷」这类多选） */
  primaryAbility: z.string().default(''),
  /** 生命值骰面数（d10 → 10） */
  hitDie: z.number().int().min(4).max(12),
  savingThrows: z.string().default(''),
  /**
   * 技能熟练。**两种可解析写法**（见 `parseSkillProficiencies`）：
   * 枚举（`运动、察觉、历史`）或可选（`任选3项：特技、驯兽、…`）。
   * ⚠️ 只写「任选3项（见第一章）」这种**指路的话**是不合格的：界面列不出清单，
   * 解析会**响亮报错**（M25 / P2-13 就是这么发现诗人缺清单的）。
   */
  skillProficiencies: z.string().default(''),
  armorTraining: z.string().default(''),
  weaponProficiencies: z.string().default(''),
  /** 施法职业的施法属性；战系为 undefined */
  spellcasting: z.object({ ability: z.string() }).optional(),
  levels: z.array(ClassLevelRowSchema).length(20),
  /**
   * `levels[].resources` 的**候选列名**，按职业表列序（该等级非数值的列被跳过，
   * 所以不是逐位对应——`resources` 的位置随等级变化）。纯粹是数据自述，
   * 服务端不消费；M25 之前生成的职业数据没有这个字段（默认空数组）。
   */
  resourceLabels: z.array(z.string()).default([]),
  source: z.string().default(''),
});
export type ClassDefinition = z.infer<typeof ClassDefinitionSchema>;

/**
 * 职业技能熟练的**可解析形状**（M25 / P2-13）。
 *
 * `skillProficiencies` 一直是**人话字符串**，但它其实有两种可机械解析的写法：
 * - **枚举**：`运动、察觉、历史、游说`（字符串本身就是清单）；
 * - **可选**：`选择2项：运动、洞悉、…` / `任选3项：特技、驯兽、…`（前缀说明选几项，后面是候选）。
 *
 * ## 为什么要解析它
 * 界面要能**列出**「这个职业能选哪些、选几项」。而旧数据里诗人写的是
 * **「任选3项（见第一章）」——一句指路的话、没有清单**，界面于是显示「没有可选技能」。
 * 本仓口径是**不许静默**：解析不出清单就**响亮报错**，由调用方（界面/用例）显示出来。
 *
 * ## 5e 2024 原文（回核过）
 * `00.development/refs/DND5e_chm_full/玩家手册2024/角色职业/吟游诗人/吟游诗人.htm` 的
 * 「吟游诗人核心特质」表里，技能熟练写的是「**任选3项（见第一章）**」——
 * 第一章的「技能 Skills」表恰好就是那 18 项，即**任意 3 项技能**（`bard.json` 里已列全）。
 */
export type SkillProficiencyShape =
  { kind: 'fixed'; skills: string[] } | { kind: 'choose'; count: number; skills: string[] };

export type SkillProficiencyParse =
  { ok: true; value: SkillProficiencyShape } | { ok: false; message: string };

/** 可选前缀：`选择2项：` / `任选3项：` / `从下列任选2项：`（冒号可有可无） */
const CHOOSE_PREFIX = /^(?:从下列)?\s*(?:选择|任选)\s*(\d+)\s*项\s*[:：]\s*/;
/** 清单项里不该有的东西（说明文字/括号/英文标点）：出现即视为「指路的话」，不是清单 */
const BAD_ITEM = /[(（）)【】[\]《》]|见第/;

/**
 * 解析 `skillProficiencies`。规则很短，但有两条是**故意严格**的：
 * 1. 空的字符串 → 报错（「这个职业没写技能熟练」和数据缺口不是一回事，但都必须可见）；
 * 2. 项里出现括号/「见第…章」这类**说明文字** → 报错（那是指路的话，不是清单）。
 */
export function parseSkillProficiencies(text: string): SkillProficiencyParse {
  const raw = text.trim();
  if (raw === '') {
    return { ok: false, message: '这个职业的 `skillProficiencies` 是空的，界面列不出可选技能。' };
  }
  const prefix = CHOOSE_PREFIX.exec(raw);
  const listText = prefix === null ? raw : raw.slice(prefix[0].length);
  const items = listText
    .split(/[、,，]/)
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (items.length === 0) {
    return {
      ok: false,
      message: `「${raw}」只说了选几项、没给候选清单（例如「任选3项（见第一章）」）——请把候选技能逐个列出。`,
    };
  }
  const bad = items.find((item) => BAD_ITEM.test(item) || item.length > 8);
  if (bad !== undefined) {
    return {
      ok: false,
      message: `技能清单里的「${bad}」不像技能名（像说明文字）——请只列技能名，用「、」分隔。`,
    };
  }
  if (prefix !== null) {
    const count = Number(prefix[1]);
    if (!Number.isInteger(count) || count <= 0 || count > items.length) {
      return {
        ok: false,
        message: `「任选 ${prefix[1]} 项」与候选数量（${items.length}）对不上。`,
      };
    }
    return { ok: true, value: { kind: 'choose', count, skills: items } };
  }
  return { ok: true, value: { kind: 'fixed', skills: items } };
}

/** 反向：形状 → 人话（界面与文档用同一口径，避免两套说法） */
export function skillProficiencyTextOf(shape: SkillProficiencyShape): string {
  const list = shape.skills.join('、');
  return shape.kind === 'fixed' ? list : `任选 ${shape.count} 项：${list}`;
}

/** 升级总表（XP 阈值 + 固定生命值） */
export const ProgressionTableSchema = z.object({
  source: z.string().default(''),
  xpThresholds: z
    .array(
      z.object({
        level: z.number().int().min(1).max(20),
        xp: z.number().int().nonnegative(),
        pb: z.number().int().min(2).max(6),
      }),
    )
    .length(20),
  /** 每个职业升级时的固定生命值（不含体质调整） */
  fixedHpPerLevel: z.record(z.string(), z.number().int().min(1)),
  abilityNames: z.array(z.enum(ABILITY_KEYS)).length(6),
  abilityLabels: z.record(z.string(), z.string()),
});
export type ProgressionTable = z.infer<typeof ProgressionTableSchema>;

/**
 * 角色的规则身份（存在角色卡上）：职业 + 等级 + 经验。
 *
 * 刻意不存派生值（熟练加值/生命上限由等级算出来），避免两处数字打架。
 */
export const CharacterBuildSchema = z.object({
  classId: z.enum(DND2024_CLASS_IDS),
  level: z.number().int().min(1).max(20),
  xp: z.number().int().nonnegative().default(0),
  /** 子职（3 级选） */
  subclass: z.string().max(40).optional(),
  /** 属性提升记录：累计加到哪些属性上（升级推荐会看它） */
  abilityScoreIncreases: z.partialRecord(z.enum(ABILITY_KEYS), z.number().int()).optional(),
  /** 已选专长 */
  feats: z.array(z.string().max(60)).default([]),
});
export type CharacterBuild = z.infer<typeof CharacterBuildSchema>;

/** 升级结果（服务端算出来的确定值） */
export const LevelUpPlanSchema = z.object({
  classId: z.enum(DND2024_CLASS_IDS),
  fromLevel: z.number().int().min(1).max(20),
  toLevel: z.number().int().min(2).max(20),
  /** 升到 toLevel 需要的累计 XP */
  xpNeeded: z.number().int().nonnegative(),
  /** 新的熟练加值 */
  pb: z.number().int(),
  /** 该等级新获得的特性名 */
  features: z.array(z.string()),
  /** 固定生命值增量（不含体质） */
  fixedHpGain: z.number().int(),
  /** 含体质调整的推荐生命值增量 */
  recommendedHpGain: z.number().int(),
  /** 本等级是否给「属性值提升」 */
  grantsAbilityScoreIncrease: z.boolean(),
});
export type LevelUpPlan = z.infer<typeof LevelUpPlanSchema>;

/** 一条升级建议 */
export const LevelUpSuggestionSchema = z.object({
  /** 类别：ability=属性点，feat=专长，feature=职业特性，spell=法术 */
  kind: z.enum(['ability', 'feat', 'feature', 'spell']),
  /** 建议内容（一句话，可执行） */
  title: z.string(),
  /** 为什么推荐（给玩家判断依据） */
  reason: z.string(),
  /** 优先级：high=强烈建议，normal=推荐，low=可选 */
  priority: z.enum(['high', 'normal', 'low']),
});
export type LevelUpSuggestion = z.infer<typeof LevelUpSuggestionSchema>;

/** 升级推荐整体输出 */
export const LevelUpAdviceSchema = z.object({
  plan: LevelUpPlanSchema,
  /** 属性点建议（若是 ASI 等级） */
  abilitySuggestions: z.array(
    z.object({
      ability: z.enum(ABILITY_KEYS),
      label: z.string(),
      /** 该属性当前值（含种族/已加） */
      current: z.number().int().optional(),
      /** 加到多少 */
      target: z.number().int().optional(),
      /** 是否主属性 */
      primary: z.boolean(),
      reason: z.string(),
    }),
  ),
  /** 综合建议（含专长/特性/法术） */
  suggestions: z.array(LevelUpSuggestionSchema),
  /** 一句话总建议 */
  headline: z.string(),
});
export type LevelUpAdvice = z.infer<typeof LevelUpAdviceSchema>;

/** 战斗建议的一条 */
export const CombatSuggestionSchema = z.object({
  /** 动作经济类别：action / bonus / reaction / move / resource */
  slot: z.enum(['action', 'bonus', 'reaction', 'move', 'resource']),
  title: z.string(),
  reason: z.string(),
  priority: z.enum(['high', 'normal', 'low']),
});
export type CombatSuggestion = z.infer<typeof CombatSuggestionSchema>;

/** 战斗建议输出 */
export const CombatAdviceSchema = z.object({
  /** 当前局面评估 */
  assessment: z.object({
    hpRatio: z.number(),
    /** 危险度：safe / cautious / dangerous / critical */
    danger: z.enum(['safe', 'cautious', 'dangerous', 'critical']),
    /** 敌我数量对比描述 */
    odds: z.string(),
    /** 建议优先攻击的目标 id（弱点最明显/最容易击杀的） */
    focusTarget: z.string().nullable(),
  }),
  suggestions: z.array(CombatSuggestionSchema),
  /** 一句话总建议 */
  headline: z.string(),
});
export type CombatAdvice = z.infer<typeof CombatAdviceSchema>;

/** 战斗建议的输入（玩家/敌人都来自状态板） */
export const CombatAdviceInputSchema = z.object({
  /** 发起咨询的 PC 的 memberId（状态板 key） */
  pcKey: z.string().min(1),
  /** 当前是否处于先攻中（有先攻板时建议会更贴合回合） */
  inInitiative: z.boolean().default(false),
});
export type CombatAdviceInput = z.infer<typeof CombatAdviceInputSchema>;
