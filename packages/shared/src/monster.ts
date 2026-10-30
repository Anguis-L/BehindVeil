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
