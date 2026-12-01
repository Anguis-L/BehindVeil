import { z } from 'zod';

/**
 * 战斗规则契约（M19）。
 *
 * 只放**规则书里有确定数值/枚举**的东西，不放散文。每个枚举的注释都写明依据，
 * 便于日后核对（数据来源：5e 2024 中文整合本，见 00.development/refs）。
 *
 * 这一层的存在理由：状态、伤害类型、掩体这些东西会被「攻击判定」「伤害结算」
 * 「决策模型」「界面」四处同时用到，枚举散落各处必然写错。
 */

// ---- 伤害类型（术语汇编，13 种）----

export const DAMAGE_TYPES = [
  'bludgeoning',
  'piercing',
  'slashing',
  'acid',
  'cold',
  'fire',
  'force',
  'lightning',
  'necrotic',
  'poison',
  'psychic',
  'radiant',
  'thunder',
] as const;
export type DamageType = (typeof DAMAGE_TYPES)[number];

export const DamageTypeSchema = z.enum(DAMAGE_TYPES);

export const DAMAGE_TYPE_LABELS: Record<DamageType, string> = {
  bludgeoning: '钝击',
  piercing: '穿刺',
  slashing: '斩击',
  acid: '酸蚀',
  cold: '寒冷',
  fire: '火焰',
  force: '力场',
  lightning: '闪电',
  necrotic: '黯蚀',
  poison: '毒素',
  psychic: '心灵',
  radiant: '光耀',
  thunder: '雷鸣',
};

// ---- 状态（术语汇编，15 种）----

export const CONDITION_IDS = [
  'blinded',
  'charmed',
  'deafened',
  'exhaustion',
  'frightened',
  'grappled',
  'incapacitated',
  'invisible',
  'paralyzed',
  'petrified',
  'poisoned',
  'prone',
  'restrained',
  'stunned',
  'unconscious',
] as const;
export type ConditionId = (typeof CONDITION_IDS)[number];

export const CONDITION_LABELS: Record<ConditionId, string> = {
  blinded: '目盲',
  charmed: '魅惑',
  deafened: '耳聋',
  exhaustion: '力竭',
  frightened: '恐慌',
  grappled: '受擒',
  incapacitated: '失能',
  invisible: '隐形',
  paralyzed: '麻痹',
  petrified: '石化',
  poisoned: '中毒',
  prone: '倒地',
  restrained: '束缚',
  stunned: '震慑',
  unconscious: '昏迷',
};

/** 结构化状态：带 id 才参与机制计算；只有 label 的自由文本照旧保留（KP 随手写的） */
export const ConditionStateSchema = z.object({
  id: z.enum(CONDITION_IDS).optional(),
  label: z.string().max(60),
  /** 来源（谁施加的，用于魅惑/恐慌等「对源」判定） */
  sourceTokenId: z.string().max(80).optional(),
  /** 剩余回合（缺省=不自动结束，由 Host/KP 手动解除） */
  rounds: z.number().int().min(0).max(99).optional(),
  /** 力竭等级（1–6，仅 exhaustion 用；2024：每级 -2 d20 检定、-5 尺速度，6 级死亡） */
  level: z.number().int().min(1).max(6).optional(),
  /**
   * **这条状态是哪个法术落的**（P2-16）：专注被打断 / 法术结束时按它清掉。
   *
   * 为什么需要：`clearSpellEffects` 只清 `spellEffects`（AC / 生命上限 / 附加骰那类），
   * 而条件型法术（定身类人 → 麻痹、恐惧术 → 恐慌……）落的是 **`conditions`** ——
   * 于是「专注一断，麻痹还在」（既有缺口，`socket.ts` 的 `brokenPc` 那一支）。
   * 只**新增**这个字段：老存档没有它 → 读回 `undefined` → 行为与改造前一致（零迁移）。
   */
  spellId: z.string().min(1).max(60).optional(),
});
export type ConditionState = z.infer<typeof ConditionStateSchema>;

/**
 * 一条「法术带来的持续效果」（M25 / P2-9 起，P2-12 扩了三条 d4 修正法术）。
 *
 * **为什么定义在这里而不是 `domain.ts`**：效果现在**同时**挂在两类容器上——
 * PC 的状态板条目（`StateBoardPcSchema.spellEffects`）与**怪物的地图令牌**
 * （`BattleMapState.tokens[].spellEffects`，P2-12 为 `bane` 加的）。而 `domain.ts`
 * **import 了** `battlemap.js`，它再被 `battlemap.ts` 反向 import 就是循环 ✗，
 * 所以 schema 的**唯一定义**放在两边都能 import 的 `combat-rules.ts`；
 * `domain.ts` 原样 re-export，`@behindveil/shared` 的对外接口逐字不变。
 */
export const SpellEffectSchema = z.object({
  /** 来源法术 id（如 `bless`）：重施同名法术时按它替换，不叠加 */
  id: z.string().min(1).max(60),
  /** 展示名（如「祝福术」） */
  label: z.string().min(1).max(60),
  /** AC **加值**（与物品 `acBonus` 同口径，可叠加） */
  acBonus: z.number().int().min(1).max(10).optional(),
  /** AC **设定值**（如 `13 + 敏捷`）：取 `max`，**不是**相加 */
  acSet: z.number().int().min(1).max(30).optional(),
  /** 生命上限（**与当前值**）额外加值（援助术 +5） */
  hpMaxBonus: z.number().int().min(1).max(50).optional(),
  /**
   * **攻击检定与豁免**各多掷一颗的骰式（祝福术 `1d4` / 灾祸术 `-1d4`）。
   *
   * **带符号**：惩罚直接写成 `-1d4`，拼进骰式时按符号连接 →
   * 骰式原文（与审计流水）里**看得见那颗 d4**，而不是被折成一个固定加值。
   */
  attackSaveBonusExpr: z.string().min(1).max(20).optional(),
  /** **只给豁免**的附加骰（抵抗术 `1d4`） */
  saveBonusExpr: z.string().min(1).max(20).optional(),
  /** **只给检定（技能/属性）**的附加骰（神导术 `1d4`） */
  checkBonusExpr: z.string().min(1).max(20).optional(),
  /**
   * **伤害抗性**（防护毒素 = `['poison']`，P2-14）：与物品/卡面抗性**取并集**，不覆盖。
   * 读取口径是 `spell-effects.ts` 的 `spellResistancesOf`。
   */
  resistances: z.array(DamageTypeSchema).max(12).optional(),
  /**
   * **豁免优势的范围**（防护毒素 = `['poison']`，P2-14）：只对**中毒**豁免给优势。
   * 消费方是 `item-effects.ts` 的 `saveAdvantageAgainst`（新增的那一档）；
   * `cause` 由**效应来源**给出（动作的伤害类型是 poison），**不泛化成「凡毒伤一律给优势」**。
   */
  saveAdvantageAgainst: z.array(z.string().min(1).max(20)).max(6).optional(),
  /**
   * 过期末源——**三种**：
   * - `long_rest`：长休清除（法师护甲 / 援助术）；
   * - `concentration`：专注结束即清除（虔诚护盾 / 祝福术 / 灾祸术）；
   * - `used`：**一次性**（神导术 / 抵抗术）——目标**用掉那一次**检定/豁免后立刻清除。
   *   ⚠️ 它**同时**仍随专注结束与长休清除：原文的 1 分钟专注期仍然在，
   *   只做「用掉即清」会让**挂着不用**的神导术永远留着，那是比原文强的偏差（P2-12 明确要求两条路都有）。
   */
  expiresOn: z.enum(['long_rest', 'short_rest', 'concentration', 'used']),
  /** 展示/审计用的一句话 */
  note: z.string().max(120).optional(),
});
export type SpellEffect = z.infer<typeof SpellEffectSchema>;

// ---- 掩体（玩家手册 2024「战斗」：半掩体 +2 AC，四分之三掩体 +5 AC，全掩体不可被瞄准）----

export const COVER_KINDS = ['none', 'half', 'three-quarters', 'total'] as const;
export type CoverKind = (typeof COVER_KINDS)[number];

/** 掩体给目标 AC 的加值；全掩体无法被直接瞄准（返回 null） */
export function coverAcBonus(cover: CoverKind): number | null {
  switch (cover) {
    case 'none':
      return 0;
    case 'half':
      return 2;
    case 'three-quarters':
      return 5;
    case 'total':
      return null;
  }
}

/**
 * 掩体给**敏捷豁免**的加值（术语汇编「掩护」：半身掩护 AC 与敏捷豁免 +2、
 * 四分之三掩护 +5、全身掩护无法被直接选为目标）。
 *
 * 这条容易被漏：只做 AC 会让火球术一类的敏捷豁免效应完全无视掩体。
 * 全身掩护返回 null——不是「加 0」，而是「不能被直接选为目标」。
 */
export function coverSaveBonus(cover: CoverKind): number | null {
  return coverAcBonus(cover);
}

export const COVER_LABELS: Record<CoverKind, string> = {
  none: '无掩体',
  half: '半掩体',
  'three-quarters': '四分之三掩体',
  total: '全掩体',
};

// ---- 攻击判定输入（纯数据，供域层算，不在这里算）----

export const ATTACK_MODES = ['normal', 'advantage', 'disadvantage'] as const;
export type AttackMode = (typeof ATTACK_MODES)[number];

export const AttackPlanSchema = z.object({
  /** 能否攻击；不能时 blocked 说明原因 */
  blocked: z.string().max(120).optional(),
  /** 攻击检定骰式（已含掩体后的 AC 与 adv/dis 后缀） */
  expr: z.string().max(80),
  /** 目标的实际 AC（含掩体加值） */
  effectiveAc: z.number().int(),
  mode: z.enum(ATTACK_MODES),
  /** 优/劣势的来源（可读，进 prompt 与界面） */
  reasons: z.array(z.string().max(80)).max(8),
  /** 命中是否自动视为重击（麻痹/昏迷且攻击者在 5 尺内） */
  autoCritical: z.boolean(),
  /** 远程射程带（供叙述：常规射程内/外） */
  rangeBand: z.enum(['melee', 'normal', 'long']).optional(),
});
export type AttackPlan = z.infer<typeof AttackPlanSchema>;

/** 伤害结算结果（抗性/易伤/免疫/临时生命值的处理顺序） */
export const DamageResultSchema = z.object({
  /** 进入生命值的实际伤害 */
  hpDamage: z.number().int().min(0),
  /** 被临时生命值吸收的部分 */
  tempAbsorbed: z.number().int().min(0),
  /** 处理步骤（可读，便于叙述与排查） */
  steps: z.array(z.string().max(120)).max(6),
});
export type DamageResult = z.infer<typeof DamageResultSchema>;

// ---- 死亡与濒死（M19 续作）----

/**
 * 死亡豁免记录（5e 2024「生命值降至 0 点」）。
 *
 * 三次成功 → 伤势稳定；三次失败 → 死亡。掷出 1 记两次失败、掷出 20 恢复 1 点生命值。
 * 计数在「稳定」或「恢复任意生命值」时清零。
 */
export const DeathSaveStateSchema = z.object({
  successes: z.number().int().min(0).max(3),
  failures: z.number().int().min(0).max(3),
  /** 伤势已稳定：不再需要掷死亡豁免 */
  stable: z.boolean(),
  /** 已死亡 */
  dead: z.boolean(),
});
export type DeathSaveState = z.infer<typeof DeathSaveStateSchema>;

export const emptyDeathSaveState = (): DeathSaveState => ({
  successes: 0,
  failures: 0,
  stable: false,
  dead: false,
});
