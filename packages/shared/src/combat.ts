import { z } from 'zod';

/**
 * KP 战斗决策模型（M18）。
 *
 * 设计原则（与项目铁律一致）：
 * - **候选与打分由代码算**：位置、距离、可达性、命中率、士气条件全部是确定性计算，
 *   可单测、可复现。LLM 不参与「能不能」的判断，也不产出坐标。
 * - **LLM 只负责叙述**：它拿到「这只怪物这一回合要做什么、为什么」之后写成画面。
 * - Host 可以改选：候选列表一并暴露给界面，允许临场改判（DM 的裁决权不能被代码夺走）。
 *
 * 规则依据（来自 5e 2024《城主指南》/《玩家手册》中文整合本，仅取条款口径，不搬正文）：
 * - 浴血 = 生命值降至上限一半或以下
 * - 士气：不确定是否愿意开战时，开战前做 DC 10 感知豁免；开战后若「浴血 + 超过半数盟友
 *   死亡或失能，而对方无人倒下」或「浴血 + 恐慌」，很可能逃跑
 * - 动作：疾走（额外移动 = 速度）、撤离（移动不引发借机攻击）、回避（攻击者劣势）、
 *   协助、预备；移动可在动作前后拆分
 * - 速度 ÷ 5 = 格数
 */

// ---- 态势评估 ----

export const BLOODIED_RATIO = 0.5;

export const CombatantStateSchema = z.object({
  /** 令牌 id：pc:<memberId> / mon:<monsterId> */
  tokenId: z.string().min(1).max(80),
  name: z.string().min(1).max(60),
  isPc: z.boolean(),
  hp: z.object({ current: z.number().int().min(0), max: z.number().int().min(1) }),
  ac: z.number().int().min(1).max(40),
  /** 到行动者的尺数（Chebyshev × 每格尺数） */
  distanceFt: z.number().int().min(0),
  /** 是否已倒下（0 血） */
  down: z.boolean(),
  /** 浴血：HP ≤ 上限一半 */
  bloodied: z.boolean(),
});
export type CombatantState = z.infer<typeof CombatantStateSchema>;

export const MoraleStateSchema = z.object({
  /** 是否应当考虑撤退/谈和 */
  shouldFlee: z.boolean(),
  /** 触发原因（可读，进 prompt） */
  reason: z.string().max(200),
  /** 依据的条款（便于追溯） */
  rule: z.enum(['bloodied-allies-down', 'bloodied-frightened', 'outnumbered', 'none']),
});
export type MoraleState = z.infer<typeof MoraleStateSchema>;

export const CombatSituationSchema = z.object({
  /** 当前行动者 */
  actor: z.object({
    tokenId: z.string().min(1).max(80),
    name: z.string().min(1).max(60),
    hp: z.object({ current: z.number().int().min(0), max: z.number().int().min(1) }),
    ac: z.number().int().min(1).max(40),
    attackBonus: z.number().int(),
    damageExpr: z.string().max(40).optional(),
    bloodied: z.boolean(),
    /** 本回合剩余可移动尺数 */
    remainingFt: z.number().int().min(0),
    /** 触及范围（默认 5 尺） */
    reachFt: z.number().int().min(0).max(30),
  }),
  /** 行动者的敌人（PC 一方） */
  enemies: z.array(CombatantStateSchema).max(20),
  /** 行动者的盟友（其他怪物） */
  allies: z.array(CombatantStateSchema).max(20),
  morale: MoraleStateSchema,
  /** 战场格数（用于候选计算） */
  grid: z.object({
    cols: z.number().int().min(1),
    rows: z.number().int().min(1),
    ftPerCell: z.number().int().min(1),
  }),
});
export type CombatSituation = z.infer<typeof CombatSituationSchema>;

// ---- 候选行动 ----

export const TACTIC_KINDS = [
  'attack-melee',
  'attack-ranged',
  'approach',
  'dash',
  'disengage',
  'dodge',
  'flee',
  'parley',
  'hold',
  /**
   * 怪物特殊动作（M25 / P1-1）：吐息、凝视、眼波、生命汲取。
   *
   * 单列一类而不是塞进 `attack-*`：它们的结算家族不同（强制豁免 / 多道射线 /
   * 命中后附带豁免），而且**替代整个攻击动作**——吐息不是「多重攻击里额外的一击」。
   */
  'special',
] as const;
export type TacticKind = (typeof TACTIC_KINDS)[number];

export const TacticalOptionSchema = z.object({
  /** 候选 id（选择时引用） */
  id: z.string().min(1).max(40),
  kind: z.enum(TACTIC_KINDS),
  /** 一句话说明「做什么」 */
  label: z.string().min(1).max(120),
  /** 为什么这么做（引用规则口径，进 prompt 供叙述） */
  rationale: z.string().min(1).max(200),
  /** 目标令牌（攻击/接近类） */
  targetTokenId: z.string().max(80).optional(),
  /**
   * 特殊动作 id（`kind==='special'` 时必填）：指向怪物卡 `actions[].id`。
   *
   * 不在候选里冗余携带整条动作定义——动作本体在怪物实例上（放桌时从卡拷贝），
   * 执行方按 id 回查即可；这样候选保持轻量、不与卡数据漂移。
   */
  actionId: z.string().min(1).max(40).optional(),
  /** 移动终点（无移动则省略） */
  toCell: z.object({ col: z.number().int(), row: z.number().int() }).optional(),
  /** 移动距离（尺） */
  moveFt: z.number().int().min(0).default(0),
  /** 是否消耗动作 */
  usesAction: z.boolean().default(true),
  /** 规则给的取舍说明（如「吃借机攻击」） */
  risk: z.string().max(200).optional(),
  /** 打分（越高越优先；同分按生成顺序） */
  score: z.number(),
});
export type TacticalOption = z.infer<typeof TacticalOptionSchema>;

export const CombatPlanSchema = z.object({
  actorTokenId: z.string().min(1).max(80),
  /** 选中的候选 */
  option: TacticalOptionSchema,
  /** 全部候选（供 Host 改选） */
  options: z.array(TacticalOptionSchema).min(1).max(8),
  situation: CombatSituationSchema,
  /**
   * 事前建议（M23 / T-M23-04，可选）：遭遇难度、怪群结算表建议等。
   *
   * 刻意与「执行结果」分开：这里的**只是给人看的建议文本**，不参与任何裁决
   * （怪群结算表给的是期望值而非掷骰，拿它当伤害会绕过审计铁律）。
   * 放 ack 而不是广播，避免每次 KP 回合都往消息流里塞建议。
   */
  notes: z.array(z.string().max(200)).max(10).optional(),
});
export type CombatPlan = z.infer<typeof CombatPlanSchema>;

/** Host 改判：指定候选 id */
export const CombatChooseSchema = z.object({
  optionId: z.string().min(1).max(40),
});
export type CombatChoosePayload = z.infer<typeof CombatChooseSchema>;
