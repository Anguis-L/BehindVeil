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
  /** 该等级的资源数值（如回气次数、武器精通数），含义随职业而定 */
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
  skillProficiencies: z.string().default(''),
  armorTraining: z.string().default(''),
  weaponProficiencies: z.string().default(''),
  /** 施法职业的施法属性；战系为 undefined */
  spellcasting: z.object({ ability: z.string() }).optional(),
  levels: z.array(ClassLevelRowSchema).length(20),
  source: z.string().default(''),
});
export type ClassDefinition = z.infer<typeof ClassDefinitionSchema>;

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
