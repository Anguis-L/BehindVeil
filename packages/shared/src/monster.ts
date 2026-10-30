import { z } from 'zod';
import { DamageTypeSchema } from './combat-rules.js';

/**
 * 怪物实体（M15，战斗闭环）。
 *
 * 解决的问题（2026-10-28 实测）：状态板此前只有 `pcs`，没有怪物。
 * 后果有三：
 * 1. 「玩家打中地精」的伤害无处可记——KP 把它算到玩家自己头上（战士砍地精，
 *    自己掉 5 点血）；
 * 2. 「地精打玩家」的掷骰用的是**被打玩家的属性**（地精弯刀掷 1d20+战士力量+熟练），
 *    而不是地精的攻击加值；
 * 3. 20 轮战斗里 HP 一次没变——战斗没有后果。
 *
 * 设计取舍：
 * - 怪物是**状态板实体**（跟着会话走），不是玩家卡；
 * - 数值全部来自怪物卡（模组作者/图鉴给的数据），由服务端掷骰，AI 只声明打谁；
 * - 怪物不承载完整 5e 规则（没有豁免/技能/等级），只做「AC + HP + 攻击加值 + 伤害骰」，
 *   够跑一场遭遇战，不追求做成 VTT。
 */

/**
 * 射程（远程攻击）：常规射程内正常，超出常规但在长射程内则劣势（5e 2024 口径）。
 *
 * 卡与实例共用同一形状，避免两处写岔；不做 `longFt ≥ normalFt` 的交叉校验——
 * 那会把「先填常规射程、长射程稍后再补」的建卡过程卡住，由下游按口径取用即可。
 */
const RangedSchema = z.object({
  normalFt: z.number().int().min(5),
  longFt: z.number().int().min(5),
});

/** 单只怪物（状态板内实例） */
export const MonsterSchema = z.object({
  /** 实例 id（如 `mon-goblin-1`），注入 prompt 与指令 target 用 */
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(60),
  /** 挑战等级（放桌时从卡拷贝；遭遇难度反推要用，如 "1/4"） */
  cr: z.string().max(12).optional(),
  /** 护甲值：玩家攻击要打到这里 */
  ac: z.number().int().min(1).max(40),
  hp: z.object({
    max: z.number().int().min(1),
    current: z.number().int(),
  }),
  /** 攻击加值：怪物发起攻击时 d20 加它 */
  attackBonus: z.number().int().min(-10).max(30),
  /** 伤害骰式（如 `1d6+2`）；缺省时由 KP 在 narrative 里交代，不掷骰 */
  damageExpr: z.string().max(40).optional(),
  /**
   * 该怪物**攻击**造成的伤害类型（放桌时从卡拷贝）。
   * 决定目标抗性/免疫/易伤是否生效：缺了这个字段，`applyDamageRules`
   * 的三个分支在真实路径上永远走不到。
   */
  damageType: DamageTypeSchema.optional(),
  /** 特性/状态备注（注入 prompt，帮助 KP 演得像） */
  notes: z.string().max(300).optional(),
  /** 移动速度（尺/回合，M17 地图移动预算；缺省 30） */
  speedFt: z.number().int().min(0).max(200).optional(),
  /**
   * 每回合攻击次数（M19 续作：多动作/multiattack）。
   * 规则书里怪物数据卡的「多重攻击」写成「它发动两次爪击」，这里用次数表达。
   * 缺省 1；由 KP 战斗回合按次数连续结算。
   */
  attacksPerTurn: z.number().int().min(1).max(6).optional(),
  /**
   * 触及（尺）：近战能打到的距离，如 5（中/小型）、10（多数大型）、15（触手）。
   * 缺省 5，由攻击判定按 `max(reachFt, 5)` 取用。
   */
  reachFt: z.number().int().min(0).max(30).optional(),
  /**
   * 体型（占几格）：1=中/小型（1 格）、2=大型（2×2）、3=巨型、4=超巨型。
   * 与地图令牌的 `TokenState.size` 同口径，放桌时据此摆位。
   */
  size: z.number().int().min(1).max(4).optional(),
  /** 先攻加值：战斗开始时 d20 + 它（规则书数据卡的「先攻」栏） */
  initiativeBonus: z.number().int().min(-10).max(30).optional(),
  /** 远程攻击射程；缺省则视为无远程攻击 */
  ranged: RangedSchema.optional(),
  /**
   * 这个怪物会施的法术（M24）：存法术 id（如 `fireball`），施放时按 `mechanics.json` 查。
   *
   * **刻意只存 id 列表，不存环阶与法术位**：规则书里怪物施法通常是
   * 「每日 X 次」或「随意施展」，没有「法术位」这个概念——给怪物套上法术位
   * 等于把玩家角色的资源体系强加给怪物数据卡。怪物施法的成本由
   * **动作槽**表达（一个回合一个动作），这与怪物多重攻击同一口径。
   */
  spells: z.array(z.string().min(1).max(80)).max(20).optional(),
  /** 伤害抗性（减半，M19 战斗规则） */
  resistances: z.array(DamageTypeSchema).max(13).optional(),
  /** 伤害免疫（为 0） */
  immunities: z.array(DamageTypeSchema).max(13).optional(),
  /** 伤害易伤（翻倍） */
  vulnerabilities: z.array(DamageTypeSchema).max(13).optional(),
  /** 来源怪物卡 id（从卡库放入桌时带上，便于追溯） */
  cardId: z.string().max(80).optional(),
});
export type Monster = z.infer<typeof MonsterSchema>;

/** 状态板内的怪物集合（key = 实例 id） */
export const MonstersSchema = z.record(z.string(), MonsterSchema);
export type Monsters = z.infer<typeof MonstersSchema>;

/**
 * 怪物卡（卡库条目）：**建卡用的模板**，与状态板里的实例分开。
 *
 * 一张「地精」卡可以放到桌上变成 3 只实例（mon-goblin-1..3），各自独立掉血。
 */
export const MonsterCardSchema = z.object({
  /** 卡 id（`data/monster-cards/<id>.json` 的文件名主干） */
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(60),
  /** 挑战等级/强弱参考（如 "1/4"），仅供展示与挑选 */
  cr: z.string().max(12).optional(),
  ac: z.number().int().min(1).max(40),
  /** 生命值骰式（如 `2d6`）——放桌时用服务端掷出实际 HP */
  hpExpr: z.string().max(40),
  attackBonus: z.number().int().min(-10).max(30),
  damageExpr: z.string().max(40).optional(),
  /** 该卡描述的攻击造成的伤害类型（放桌时拷到实例，供抗性/免疫/易伤判定） */
  damageType: DamageTypeSchema.optional(),
  /**
   * 以下字段让一张卡足以描述规则书里的真实数据卡（速度/多动作/触及/体型/
   * 先攻/抗性/射程）。全部 optional 且不用 default：老卡读回时不该凭空长字段，
   * 缺省语义由下游按规则书口径补（如速度缺省 30、触及缺省 5）。
   */
  /** 移动速度（尺/回合），如 30 / 40 / 飞行 60 */
  speedFt: z.number().int().min(0).max(200).optional(),
  /** 每回合攻击次数（「多重攻击」） */
  attacksPerTurn: z.number().int().min(1).max(6).optional(),
  /** 触及（尺）：近战能打到的距离 */
  reachFt: z.number().int().min(0).max(30).optional(),
  /** 体型（占几格，与令牌 `size` 同口径） */
  size: z.number().int().min(1).max(4).optional(),
  /** 先攻加值 */
  initiativeBonus: z.number().int().min(-10).max(30).optional(),
  /** 伤害抗性（减半） */
  resistances: z.array(DamageTypeSchema).max(13).optional(),
  /** 伤害免疫（为 0） */
  immunities: z.array(DamageTypeSchema).max(13).optional(),
  /** 伤害易伤（翻倍） */
  vulnerabilities: z.array(DamageTypeSchema).max(13).optional(),
  /** 远程攻击射程；缺省则视为该卡没有远程攻击 */
  ranged: RangedSchema.optional(),
  /**
   * 这张卡的怪物会施的法术（M24）：存法术 id 列表（如 `["fireball"]`）。
   * 放桌时拷到实例；施放成本由**动作槽**表达，不套法术位（怪物没有法术位体系）。
   */
  spells: z.array(z.string().min(1).max(80)).max(20).optional(),
  notes: z.string().max(500).optional(),
  /** 来源标注（如 "LMoP 附录 B"），便于合规与追溯 */
  source: z.string().max(120).optional(),
  createdAt: z.string(),
});
export type MonsterCard = z.infer<typeof MonsterCardSchema>;

/** 建卡入参（id/createdAt 由服务端生成） */
export const MonsterCardInputSchema = MonsterCardSchema.omit({ id: true, createdAt: true });
export type MonsterCardInput = z.infer<typeof MonsterCardInputSchema>;

/** 把怪物卡放到桌上：给几只 + 可选名称前缀 */
export const AddMonstersSchema = z.object({
  cardId: z.string().min(1).max(64),
  count: z.number().int().min(1).max(12).default(1),
});
export type AddMonstersPayload = z.infer<typeof AddMonstersSchema>;
