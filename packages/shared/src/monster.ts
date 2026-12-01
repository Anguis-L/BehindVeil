import { z } from 'zod';
import { CONDITION_IDS, DamageTypeSchema } from './combat-rules.js';
import { Dnd5eAbilitySchema } from './dnd2024.js';
import type { Dnd5eAbility } from './domain.js';
import { SpellAreaSchema } from './spells.js';

/**
 * 怪物的**豁免加值**（M25 / P1-10）——卡上直写**最终值**。
 *
 * ## 为什么直写最终值，而不是存六维 + 在引擎里推
 *
 * 1. **源头给的就是最终值**：LMoP 附录的数据块写着 `豁免 INT +5, WIS +3`
 *    （`00.development/lmop-zh/b0.md` 等），**照抄它 = 不编** ✓；按 CR 推熟练是**我们自己发明**的推导 ✗。
 * 2. **它与法术结算的输入同名同形状**：`CastTargetInput.saveBonus`（`domain/combat/cast.ts`）
 *    已经是 `Partial<Record<Dnd5eAbility, number>>` ⇒ 卡 → 结算**不需要翻译层** ✓
 *    （「同一件事一个词」✓）。这也是路径 2 只需在调用方**透传**的原因 ✓。
 *
 * ⚠️ **刻意不存六维**：它**没有消费者** ✗ —— 六维唯一用途是算豁免/属性检定，
 * 而豁免值已直写；怪物侧的属性检定本项目没做 ✗。
 * **加六个没人读的字段 = 又一个「能力建好、路没修」** ✓。
 * 将来真要做怪物属性检定，**届时按同一源头（附录数据块）加六维** ✓。
 *
 * 📌 **2026-11-01 更新（P2-26）**：**「没有消费者」这个前提变了一半** ——
 * **怪物被动察觉**（= 10 + WIS 调整值）确实需要一个消费者（LMoP 有 2 处：
 * `00.development/lmop-zh/c03.md:11`/`:77` 的「PC 隐匿 vs 地精被动」）。
 * **但仍然现在不加** ✓：**只有 2 处用法**，而代价是 **28 张卡 + 拷贝白名单 + 迁移口径** ⇒
 * **投入产出比差**。⇒ **将来若做「怪物属性检定」或上面那 2 处，再按同一源头加六维** ✓。
 * ⚠️ **别拿 `saveBonus.wis` 顶替**：那是**豁免加值**（含熟练），不是属性调整值 ——
 * 实例：`zombie` 的 `saveBonus.wis = 0` 而 WIS 调整值是 **−2**（差 2 正好是熟练加值）⇒
 * 用它算被动会得到 **10** 而不是 **8** ✗。
 * （见 `packages/server/src/domain/rulebook/dnd5e.ts` 的 `passivePerceptionOf` 注释。）
 *
 * ⚠️ 缺省 `undefined` = **这张卡定不了源** ⇒ 调用方按 +0 算**并如实标注**
 * （与加字段之前逐字一致 ✓ 零迁移）。
 */
export const MonsterSaveBonusSchema = z
  .object({
    str: z.number().int().optional(),
    dex: z.number().int().optional(),
    con: z.number().int().optional(),
    int: z.number().int().optional(),
    wis: z.number().int().optional(),
    cha: z.number().int().optional(),
  })
  // 写错键名（如 `intelligence`）要**响亮拒绝**，不能被 strip 成「没有这一项」⇒ 静默回到 +0 ✗
  .strict();

export type MonsterSaveBonus = z.infer<typeof MonsterSaveBonusSchema>;

/**
 * 这张怪的某个能力的豁免加值——**唯一读法**（四条结算路径都调它，判据一处 ✓）。
 *
 * 四条路径（P1-10 实查）：特殊动作 `saveBaseOf`、法术 `cast.ts` 的 `saveModifierOf`
 * （由 `castTargetOf` 透传）、陷阱豁免、专注的体质豁免。
 *
 * @returns 卡上没有这一项 → `undefined`（调用方按 +0 处理并**如实标注** ✓，零迁移）
 */
export function monsterSaveBonusOf(
  monster: { saveBonus?: MonsterSaveBonus } | undefined,
  ability: Dnd5eAbility,
): number | undefined {
  return monster?.saveBonus?.[ability];
}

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

// ---- 生物类型（M25 / P2-2）----

/**
 * 5e 的 14 种生物类型（数据卡上「类型」那一栏）。
 *
 * 为什么现在才加：LMoP 的**光明使者**（对亡灵额外 1d6 光耀）与**龙卫**（对龙的吐息武器
 * 豁免有优势）都要求引擎能回答「这只怪是不是亡灵/龙」。缺这一栏，两项模组奖励在机制上
 * 等于不存在——而光明使者被放在鸦爪堡（亡灵出没）正是因为它对亡灵特攻。
 *
 * **刻意不建子类型**（源数据里的 `humanoid (goblinoid)`、`dragon (green)` 那种）：
 * 当前没有任何消费者，加了就是空壳（与 `MagicItemSchema` 明确不做同调同一口径）。
 * 真要时再加，且必须同时有消费者与测试。
 */
export const CREATURE_TYPES = [
  'aberration',
  'beast',
  'celestial',
  'construct',
  'dragon',
  'elemental',
  'fey',
  'fiend',
  'giant',
  'humanoid',
  'monstrosity',
  'ooze',
  'plant',
  'undead',
] as const;
export const CreatureTypeSchema = z.enum(CREATURE_TYPES);
export type CreatureType = z.infer<typeof CreatureTypeSchema>;

// ---- 怪物特殊动作（M25 / P1-1）----

/**
 * 特殊动作的结算家族。
 *
 * - `save`：强制区域内的生物各自做一次豁免（毒牙毒息：30 尺锥、DC 14 体质、失败 12d6、成功半伤）；
 * - `rays`：每回合若干道、每道自带豁免的射线（旁观者眼波：每回合至多 2 道、4 种、DC 13）；
 * - `attack`：走既有命中链路、**命中后**附带一次豁免的动作（怨灵生命汲取：+5 命中 3d8+3，
 *   命中后 DC 13 体质豁免，失败则生命上限等量降低，直到长休）。
 */
export const MONSTER_ACTION_KINDS = ['save', 'rays', 'attack'] as const;
export type MonsterActionKind = (typeof MONSTER_ACTION_KINDS)[number];

const ActionSaveSchema = z.object({
  ability: Dnd5eAbilitySchema,
  dc: z.number().int().min(1).max(30),
});

const ActionDamageSchema = z.object({
  expr: z.string().min(1).max(40),
  type: DamageTypeSchema,
  /** 成功豁免时伤害减半（毒息与「致伤射线」都写这条）；缺省视为 false */
  halfOnSuccess: z.boolean().optional(),
});

const ActionConditionSchema = z.object({
  id: z.enum(CONDITION_IDS),
  /**
   * 持续回合数（10 = 1 分钟）。**只记数字，不建计时器**（ADR-3-06）：
   * 「每回合结束可重掷豁免」这类语义写在 `note` 里，由 KP/Host 手动推进；
   * 本平台没有任何后台任务会去数回合。
   */
  rounds: z.number().int().min(1).max(99).optional(),
  /** 补充说明（如「每回合结束可重掷 DC 13 体质」） */
  note: z.string().max(120).optional(),
});

const ActionRaySchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().min(1).max(60),
  save: ActionSaveSchema,
  damage: ActionDamageSchema.optional(),
  condition: ActionConditionSchema.optional(),
  /**
   * 一句话备注：给「引擎故意不建模」的部分留个如实交代的地方
   * （如困惑射线「只能用动作攻击随机目标」——本项目不做乱走判定，由 KP 叙述）。
   */
  notes: z.string().max(200).optional(),
});

/**
 * 一条怪物特殊动作。
 *
 * 数值全部来自怪物卡（规则书数据），由服务端掷骰；AI 只声明「用哪个动作、打谁」。
 * 区域形状复用 `SpellAreaSchema`（同一条 ADR-2026-10-30 R1 覆盖口径），不另起一套。
 * 缺省语义（照本文件既有约定：能由下游按规则书补的就不落字段）：`halfOnSuccess` 缺省 false、
 * `consumesTurn` 缺省 true。
 */
export const MonsterActionSchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().min(1).max(60),
  kind: z.enum(MONSTER_ACTION_KINDS),
  /** 区域型（毒息）：六形状 + 「格心落在区域内即覆盖」 */
  area: SpellAreaSchema.optional(),
  /** 射程（尺）：单体凝视 30、眼波 90；区域型用 `area` 表达，不再填这里 */
  rangeFt: z.number().int().min(5).max(600).optional(),
  /** `kind==='save'` 的豁免；区域型对每个被覆盖者各掷一次 */
  save: ActionSaveSchema.optional(),
  damage: ActionDamageSchema.optional(),
  condition: ActionConditionSchema.optional(),
  /** `kind==='attack'`：命中加值（走既有 `planAttack` 链路） */
  attackBonus: z.number().int().min(-10).max(30).optional(),
  /** `kind==='attack'`：命中后的附带豁免效果 */
  rider: z
    .object({
      save: ActionSaveSchema,
      /** 失败时：生命上限减去本次伤害（直到长休复原） */
      effect: z.enum(['reduce-hp-max']),
    })
    .optional(),
  /** `kind==='rays'`：可选射线表；每回合实际放几道由 `raysPerTurn` 与在场敌数决定 */
  rays: z.array(ActionRaySchema).min(1).max(6).optional(),
  raysPerTurn: z.number().int().min(1).max(6).optional(),
  /**
   * 充能：怪物回合开始时掷 d6，≥ `min` 即恢复可用（5e 口径 5–6 记 `min: 5`）。
   * 「已花掉」记在实例的 `rechargeSpent` 上——那是会话态，不随重载白送。
   */
  recharge: z.object({ min: z.number().int().min(2).max(6) }).optional(),
  /** 是否替代整个攻击动作（缺省 true）：吐息不是「多重攻击里额外的一击」 */
  consumesTurn: z.boolean().optional(),
  /**
   * 这是不是**吐息武器**（M25 / P2-2，缺省 false）。
   *
   * 单列一个字段而不是按「`kind==='save'` 且有 `area`」结构推断：那样会把「带区域的凝视」
   * 也算成吐息，而**龙卫的优势只覆盖吐息武器**（原文措辞如此，比「对龙」窄得多）。
   * 目前只有毒牙的毒息是 `true`。
   */
  breath: z.boolean().optional(),
  /** 一句话备注（进 prompt，帮助 KP 演得像） */
  notes: z.string().max(200).optional(),
});
export type MonsterAction = z.infer<typeof MonsterActionSchema>;

/** 单只怪物（状态板内实例） */
export const MonsterSchema = z.object({
  /** 实例 id（如 `mon-goblin-1`），注入 prompt 与指令 target 用 */
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(60),
  /** 挑战等级（放桌时从卡拷贝；遭遇难度反推要用，如 "1/4"） */
  cr: z.string().max(12).optional(),
  /**
   * 生物类型（M25 / P2-2，放桌时从卡拷贝）：判定「光明使者对亡灵 +1d6」「龙卫对龙的吐息
   * 武器豁免优势」的输入。**缺省 = 不是任何特殊类型** → 两项加成都按不触发处理，
   * 44 张旧卡行为逐字段不变（零迁移）。
   */
  type: CreatureTypeSchema.optional(),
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
  /**
   * 特殊动作（M25 / P1-1）：**放桌时从卡拷贝**——与 `damageType`/`resistances`/`spells`
   * 同一口径。执行 KP 回合时不必回读卡库，离线可跑。
   */
  actions: z.array(MonsterActionSchema).max(8).optional(),
  /**
   * 正在充能、暂时不能用的动作 id（M25 / P1-1，会话态）。
   *
   * 用掉的充能动作记在这里，怪物**下一次回合开始时**掷 d6，≥ `recharge.min` 就移除。
   * 刻意不做成「重载即恢复」：规则给的是下一次回合的掷骰，不是读档福利；也刻意不挂
   * `resetOn:'short_rest'`（那是给角色资源用的口径，怪物能力不吃休息）。
   */
  rechargeSpent: z.array(z.string().min(1).max(40)).max(8).optional(),
  /** 伤害抗性（减半，M19 战斗规则） */
  resistances: z.array(DamageTypeSchema).max(13).optional(),
  /**
   * **只对非魔法攻击生效**的伤害抗性（M25 / P1-2）：如怨灵/格里克的
   * 「非魔法攻击的钝击/穿刺/斩击」。`magical === true` 时不生效。
   *
   * 刻意与 `resistances` 分开：无条件抗性（如火抗）对 +1 武器照样生效，
   * 两者混在一个数组里就没法区分「魔法武器是否穿透」——这批卡早先只能
   * 把该抗性留空，正是因为没有这个区分。
   *
   * **法术路径刻意不传这个字段**（`socket.ts` 的 cast 分支只传
   * `resistances`/`immunities`/`vulnerabilities`）：法术不是「非魔法武器攻击」，
   * 拿它去比对等于给怪物凭空加抗性。别为了「三处传参点看起来一致」而补上。
   */
  nonmagicalResistances: z.array(DamageTypeSchema).max(13).optional(),
  /** 伤害免疫（为 0） */
  immunities: z.array(DamageTypeSchema).max(13).optional(),
  /**
   * **不需要睡眠 / 免疫魔法睡眠**（P2-19）：为 `true` 时**睡眠术**对它的豁免**自动成功**。
   *
   * **出处**（`00.development/refs/DND5e_chm_full`，逐条可查）：
   * - 睡眠术页 `玩家手册2024/法术详述/一环.htm`：*不需要睡眠的生物（例如精灵）或免疫 **力竭** 状态的生物
   *   自动成功通过对抗此法术的豁免*；
   * - 精灵 `玩家手册2024/角色起源/种族/精灵.htm`：*出神 Trance。你**无需睡眠**，魔法也无法使你陷入睡眠*；
   * - 亡灵（如 `多元宇宙的怪物/图鉴/不死生物/波达尸.htm`）：*亡灵本质 Unusual Nature。…
   *   **不需要呼吸、食物、饮水和睡眠***。
   *
   * ⚠️ **它只回答这一件事**：不呼吸 / 不吃东西**不在这里表达**，也**不要**把它扩成通用的
   * 「睡眠抗性」垃圾桶。⚠️ **引擎不写死任何生物类型**——「谁不需要睡眠」留在**卡的数据**里。
   */
  sleepImmune: z.boolean().optional(),
  /**
   * **状态免疫**（P1-11）：这只怪**不可能处于**这些状态（`poisoned` / `charmed` / `prone` …）。
   *
   * ⚠️ **与 `sleepImmune` 是两件事，刻意不合并**（P1-11 裁决）：
   * `sleepImmune` 的语义是「**不需要睡眠**」（RAW 原文口径），**只影响睡眠术的豁免**；
   * `conditionImmunities` 是「**不可能处于某状态**」——这是状态系统的事。
   * **合并会把两个不同的事实压成一个**（「同一件事两个名字」我们杀了一年，
   * 反过来「两件事一个名字」同样是病）。⇒ 两处注释互相指认。
   *
   * **取值锁死 `CONDITION_IDS` 那 15 种**（封闭枚举＝打错就响亮失败，
   * 而不是自由字符串下「免疫静默不生效」——与 `MagicItemSchema.itemId` 同一理由）。
   *
   * **缺省 = 无免疫**（**不是「未知」**）：5e 数据块「有则列、无则省」，
   * 20 张没有这一项的卡**不必携带噪声**（零迁移：旧卡没有该字段 ⇒ 行为逐字不变）。
   * 数据出处：`00.development/lmop-zh/b*.md` 的 `- **状态免疫** …` 行
   * （11 块有值；逐条对照见 `00.development/m25/engine-gap.md` 的「附录逐栏完整性核对」）。
   */
  conditionImmunities: z.array(z.enum(CONDITION_IDS)).max(15).optional(),
  /**
   * 豁免加值（P1-10）：**卡上直写最终值**（源头＝LMoP 附录数据块）。
   * 缺省 = 定不了源 ⇒ 结算按 +0 并如实标注（见 `MonsterSaveBonusSchema` 注释）。
   */
  saveBonus: MonsterSaveBonusSchema.optional(),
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
  /**
   * 生物类型（M25 / P2-2）：**逐张回核原文/图鉴**填，回核不到的如实留空（不编）。
   * 只取 14 种类型本身，不取子类型。
   */
  type: CreatureTypeSchema.optional(),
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
  /**
   * **只对非魔法攻击生效**的伤害抗性（M25 / P1-2）：如格里克/怨灵的
   * 「非魔法攻击的钝击/穿刺/斩击」，以及「非魔法且未镀银」那类条件。
   *
   * 与 `resistances` 分开的理由见实例侧同名字段。**引擎只能区分魔法/非魔法，
   * 识别不了镀银**：镀银的非魔法武器仍会吃到一次减半（略偏保守），这是有意的
   * 简化，别在本项里再塞条件表达式。
   */
  nonmagicalResistances: z.array(DamageTypeSchema).max(13).optional(),
  /** 伤害免疫（为 0） */
  immunities: z.array(DamageTypeSchema).max(13).optional(),
  /**
   * **不需要睡眠 / 免疫魔法睡眠**（P2-19）：为 `true` 时**睡眠术**对它的豁免**自动成功**。
   *
   * **出处**（`00.development/refs/DND5e_chm_full`，逐条可查）：
   * - 睡眠术页 `玩家手册2024/法术详述/一环.htm`：*不需要睡眠的生物（例如精灵）或免疫 **力竭** 状态的生物
   *   自动成功通过对抗此法术的豁免*；
   * - 精灵 `玩家手册2024/角色起源/种族/精灵.htm`：*出神 Trance。你**无需睡眠**，魔法也无法使你陷入睡眠*；
   * - 亡灵（如 `多元宇宙的怪物/图鉴/不死生物/波达尸.htm`）：*亡灵本质 Unusual Nature。…
   *   **不需要呼吸、食物、饮水和睡眠***。
   *
   * ⚠️ **它只回答这一件事**：不呼吸 / 不吃东西**不在这里表达**，也**不要**把它扩成通用的
   * 「睡眠抗性」垃圾桶。⚠️ **引擎不写死任何生物类型**——「谁不需要睡眠」留在**卡的数据**里。
   */
  sleepImmune: z.boolean().optional(),
  /**
   * **状态免疫**（P1-11）：与 `MonsterSchema.conditionImmunities` 同字段同语义
   * （卡与实例共用形状）。**缺省 = 无免疫，不是「未知」**。
   *
   * ⚠️ **与 `sleepImmune` 是两件事，刻意不合并** —— 理由写在 `MonsterSchema` 那份注释里
   * （`sleepImmune` = 「不需要睡眠」，只影响睡眠术豁免；这里是「不可能处于某状态」）。
   */
  conditionImmunities: z.array(z.enum(CONDITION_IDS)).max(15).optional(),
  /**
   * 豁免加值（P1-10）：**卡上直写最终值**（源头＝LMoP 附录数据块）。
   * 缺省 = 定不了源 ⇒ 结算按 +0 并如实标注（见 `MonsterSaveBonusSchema` 注释）。
   */
  saveBonus: MonsterSaveBonusSchema.optional(),
  /** 伤害易伤（翻倍） */
  vulnerabilities: z.array(DamageTypeSchema).max(13).optional(),
  /** 远程攻击射程；缺省则视为该卡没有远程攻击 */
  ranged: RangedSchema.optional(),
  /**
   * 这张卡的怪物会施的法术（M24）：存法术 id 列表（如 `["fireball"]`）。
   * 放桌时拷到实例；施放成本由**动作槽**表达，不套法术位（怪物没有法术位体系）。
   */
  spells: z.array(z.string().min(1).max(80)).max(20).optional(),
  /**
   * 特殊动作（M25 / P1-1）：把规则书数据卡上「不是一砍」的动作结构化成引擎能跑的东西。
   * 全部可选——44 张老卡没有这个字段，读回后行为与加字段前**逐字段一致**。
   */
  actions: z.array(MonsterActionSchema).max(8).optional(),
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
