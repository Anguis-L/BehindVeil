import { z } from 'zod';
import { GenericRuleSchema, NAT20_RULES, RULEBOOK_IDS } from './dice.js';
import { NarrativeGuidanceSchema, NarrativeProgressSchema } from './narrative.js';
import { MonstersSchema } from './monster.js';
import { BattleMapStateSchema } from './battlemap.js';
import {
  CONDITION_IDS,
  DamageTypeSchema,
  DeathSaveStateSchema,
  SpellEffectSchema,
} from './combat-rules.js';
import { ABILITY_KEYS, DND2024_CLASS_IDS } from './dnd2024.js';

/**
 * 领域模型骨架（TDD §3.1 Room/Session、§3.3 角色卡、§3.4 世界书、§3.7 状态板）。
 *
 * 本文件是 T-M0-02「契约先行」的骨架交付：Schema 即类型源（z.infer），
 * 后续里程碑按章节细化——世界书完整 Schema 于 T-M2-01 抽到独立 worldbook.ts，
 * 模组包 Schema 于 T-M5-05 落 module.ts，此处不提前展开。
 */

// ---- Room / Session（§3.1）----

export const MemberRoleSchema = z.enum(['host', 'player', 'observer']);
export type MemberRole = z.infer<typeof MemberRoleSchema>;

/** 房间成员（members.json，TDD §3.1/§6） */
export const MemberSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: MemberRoleSchema,
  /** ISO8601 */
  joinedAt: z.string(),
});
export type Member = z.infer<typeof MemberSchema>;

/** 会话级 LLM/管线设置（TDD §3.1 settings）。全字段必填：裁剪窗/预算/扫描深度缺失会让管线行为失义 */
export const SessionSettingsSchema = z
  .object({
    provider: z.string(),
    model: z.string(),
    temperature: z.number().min(0).max(2),
    /**
     * nat20/nat1 适用面（5e；COC 不使用，随会话设置一并持久化）。
     * 可选而非 default：旧会话数据无此字段时保持缺失、不改写落盘结构，消费侧按 DEFAULT_NAT20_RULE 兜底。
     */
    nat20Rule: z.enum(NAT20_RULES).optional(),
    /** 历史裁剪窗（默认 40，由创建方填入） */
    maxHistoryMessages: z.number().int().positive(),
    /** 世界书预算（默认 2000，由创建方填入） */
    worldBookBudgetTokens: z.number().int().nonnegative(),
    /** 世界书扫描深度（默认 4，由创建方填入） */
    scanDepth: z.number().int().positive(),
    /**
     * 模型上下文窗口与输出预留（S7 硬顶 = contextWindowTokens - outputReserveTokens，
     * TDD §5.1 S7；硬顶须随黄金用例输入驱动回退，故进会话级设置。默认按 32K 级模型）。
     */
    contextWindowTokens: z.number().int().positive().default(32_768),
    outputReserveTokens: z.number().int().positive().default(2_048),
    /**
     * 向量召回 topK（v3 FR-33，可选而非 default：旧会话数据无此字段时保持缺失、
     * 不改写落盘结构，消费侧按 DEFAULT_VECTOR_RECALL_K=8 兜底）。
     */
    vectorRecallK: z.number().int().min(1).max(64).optional(),
    /** 向量召回相似度阈值（余弦下限）；消费侧按 DEFAULT_VECTOR_RECALL_THRESHOLD=0.78 兜底 */
    vectorRecallThreshold: z.number().min(0).max(1).optional(),
    /**
     * AI 剧情梗概开关（v3 FR-36，ADR-3-09）：S5 裁剪发生后链外生成梗概提案，
     * Host 确认后回写 session.synopsis。缺省关（v3 首期灰度，NFR-11 默认配置零负担）。
     */
    aiSynopsis: z.boolean().optional(),
    /**
     * 叙事引导开关（M14 / T-M14-03，FR-42）。缺省关 = 行为与 v3.0 逐字节一致
     * （G-M14「可关断红线」：关掉时最终 messages 必须与 v3.0 同 fixture 完全一致）。
     * 模组卡未携带 extensions.aidle.narrative 时，开启本开关也不注入任何内容。
     */
    narrativeGuidance: z.boolean().optional(),
    /**
     * KP 声明的 scene/facts 是否直接落状态板（M14 / T-M14-05，决议 2）。
     * 缺省 **开**：需要 Host 每轮确认的机制在真实使用中会退化成「什么都不做」
     * （E-06：真团里 Host 全程没动过状态板）。关闭时降级为「仅记录不入板」。
     *
     * 红线：本开关只影响 scene/facts 这类**叙事性事实**；数值永远走服务端掷骰。
     */
    autoApplyFacts: z.boolean().optional(),
  })
  // S7 硬顶 = context - reserve（TDD §5.1）：配置颠倒会让硬顶为负、历史裁空仍超限
  .refine((s) => s.contextWindowTokens > s.outputReserveTokens, {
    message: 'contextWindowTokens 必须大于 outputReserveTokens（S7 硬顶 = 二者之差）',
  });
export type SessionSettings = z.infer<typeof SessionSettingsSchema>;

/** Host 身份锚定方式（T-M8-06，FR-26）：token=建房者凭 hostToken（v1）；member=转让后凭成员角色标记 */
export const HOST_AUTH_MODES = ['token', 'member'] as const;
export type HostAuthMode = (typeof HOST_AUTH_MODES)[number];

export const RoomSchema = z.object({
  /** nanoid(12)，T-M1-01/M1 REST 建房时生成 */
  id: z.string(),
  name: z.string(),
  /** ISO8601 */
  createdAt: z.string(),
  /** 6 位邀请码，Host 可重置（TDD §8） */
  inviteCode: z.string().length(6),
  activeSessionId: z.string().nullable(),
  memberLimit: z.number().int().positive(),
  /**
   * Host 转让标记（T-M8-06）：可选而非 default——v1 room.json 无此字段，按 'token' 处理
   * （消费侧归一）。'member' 时 Host 重连凭 members.json 角色标记 + memberId 恢复（旧 token 已轮换失效）。
   */
  hostAuth: z.enum(HOST_AUTH_MODES).optional(),
  /**
   * 副 Host（T-M8-06，FR-26）：房间级角色标记（一名），获得快照/状态编辑权限；
   * 不发新 token。可选而非 default：v1 room.json 无此字段，按无副 Host 处理。
   */
  coHostMemberId: z.string().nullable().optional(),
  /**
   * 本房默认会话设置（docs/openapi RoomSettingsPatch）：只影响之后新建的会话，
   * 不改写已存在 Session 的 settings；缺省时由 session:start 显式给出。
   */
  defaultSessionSettings: SessionSettingsSchema.optional(),
});
export type Room = z.infer<typeof RoomSchema>;

export const SessionSchema = z.object({
  id: z.string(),
  roomId: z.string(),
  /** module id + version（§3.6） */
  moduleRef: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  /**
   * 本会话采用的规则书（v2 FR-20 / 设计 §5.1）：一房一规则书，开团时由模组决定。
   * 可选而非 default：v1 存量 session.json 无此字段，按 coc7 处理（消费侧归一）。
   */
  rulebook: z.enum(RULEBOOK_IDS).optional(),
  /**
   * generic 规则书配置快照（v3 FR-40 / ADR-3-08）：开团时自 KP 卡冻结——会话必须
   * 自足（重启后无卡也能掷骰判定），且 KP 卡中途换配置不影响进行中的会话。
   * 可选：仅 rulebook='generic' 的会话携带；旧存档无此字段照常解析。
   */
  genericRule: GenericRuleSchema.optional(),
  /** 状态板乐观锁版本号（§3.7 / E-ST-01） */
  stateBoardVersion: z.number().int().nonnegative(),
  settings: SessionSettingsSchema,
  /**
   * 剧情梗概（决议 D-01 默认方案）：历史裁剪后被裁部分以梗概块替代，
   * v1 由 Host 直接手编本文件维护，载入时过 Schema 校验，无运行时编辑 UI。
   */
  synopsis: z.string().default(''),
  /**
   * 叙事进度（M14 / T-M14-03，决议 1）：KP 声明推进到哪一幕/节点，
   * 服务端记账，Host 可覆盖与回滚。可选而非 default——旧存档无此字段时
   * 视为「未开始」，不改写落盘结构（与 genericRule / aiSynopsis 同口径）。
   */
  narrativeProgress: NarrativeProgressSchema.optional(),
});
export type Session = z.infer<typeof SessionSchema>;

// ---- PCSheet / StateBoard（§3.3 / §3.7）----

/**
 * COC7 调查员卡（v1 原样保留，仅加判别字段）。
 * `rulebook` 带 default：v1 存量数据与旧角色卡无此字段，解析时自动补 coc7（实测 discriminatedUnion 会应用 default，
 * 故存量 state.json 零迁移）。
 */
export const Coc7SheetSchema = z.object({
  rulebook: z.literal('coc7').default('coc7'),
  playerName: z.string(),
  occupation: z.string(),
  str: z.number(),
  con: z.number(),
  siz: z.number(),
  dex: z.number(),
  app: z.number(),
  int: z.number(),
  pow: z.number(),
  edu: z.number(),
  luck: z.number(),
  hp: z.number(),
  mp: z.number(),
  san: z.number(),
  db: z.string(),
  build: z.string(),
  /** { "侦查": 60, "图书馆使用": 50 } */
  skills: z.record(z.string(), z.number()),
});
export type Coc7Sheet = z.infer<typeof Coc7SheetSchema>;

/** 5e 六维（属性值，不是调整值——调整值由服务端现算，见 roster） */
export const DND5E_ABILITIES = ['str', 'dex', 'con', 'int', 'wis', 'cha'] as const;
export type Dnd5eAbility = (typeof DND5E_ABILITIES)[number];

/**
 * 带充能的物品的充能状态（M25 / P2-8：蜘蛛法杖 / 防御法杖）。
 *
 * 为什么不复用 `count`：`count` 的语义是「还剩**几个**药水」（无 `max`、上限 20），
 * 而法杖要「**上限 10** + 未满才恢复」——把两种语义塞进一个字段，正是这几轮一直在
 * 消灭的「同名字段两种含义」（`itemId` 枚举漂移刚杀过一次）。
 *
 * **武器侧与物品侧共用这一个子形状**：蜘蛛法杖**既是武器**（quarterstaff，命中额外
 * 1d6 毒要读 `weapons[].itemId`）**又要记充能**；只在物品侧加会让 Host 把同一把法杖
 * 填两处（一份在 `weapons` 一份在 `items`）——那是把「同名字段两种含义」换成
 * 「同一件物品两条记录」，更糟。
 *
 * 缺省语义：没有 `charges` → 视为**满充能**、且**不参与恢复**（没有 `max` 就不知道该
 * 恢复到哪）。旧卡零迁移。
 */
export const ItemChargesSchema = z.object({
  current: z.number().int().min(0).max(50),
  /** 上限：LMoP 两把法杖都是 10；留成数据而不是硬编码，将来别的法杖可以不同 */
  max: z.number().int().min(1).max(50),
});
export type ItemCharges = z.infer<typeof ItemChargesSchema>;

/**
 * 玩家武器（M20 / T-M20-13）。
 *
 * 为什么需要：此前 PC 的攻击加值靠「力/敏取高 + 熟练」猜，伤害靠「1d8 + 力量修正」兜底，
 * **没有射程、也没有伤害类型**。后果是：PC 打带抗性的怪永远算不出抗性，远程攻击也从来
 * 不触发「超出常规射程」与「近身短打」两条劣势。
 *
 * 刻意只做最小形态：不建完整装备系统、不做金币与重量，只让「一件武器是什么」有地方写。
 * `rangeFt` 有值即视为远程武器（判定用敏捷；可用 `ability` 覆盖）。
 */
export const PcWeaponSchema = z.object({
  /** 展示名，如「短弓」 */
  name: z.string().min(1).max(60),
  /** 伤害骰式（如 `1d6+3`，调整值已由卡作者算好） */
  damageExpr: z.string().min(1).max(40),
  /** 伤害类型：决定抗性/易伤/免疫是否生效 */
  damageType: DamageTypeSchema,
  /** 用哪一属性做攻击检定；缺省：远程武器用敏捷、近战用力量 */
  ability: z.enum(['str', 'dex']).optional(),
  /** 射程（尺）；近战武器不填。填了就当远程武器处理 */
  rangeFt: z
    .object({ normalFt: z.number().int().min(5), longFt: z.number().int().min(5) })
    .optional(),
  /**
   * 魔法武器的 +N（M25 / P1-2）。5e 里「+1 武器」的口径就是**攻击检定与伤害掷骰同时 +N**，
   * 所以一个字段同时管两处，不拆成攻击/伤害两个数（拆了必然有一处写岔）。
   *
   * 缺省即普通武器（旧卡零迁移）。上限 +3 是 DMG「+1/+2/+3 武器」的通例；
   * 本仓数据（LMoP 附录 A + 4 件具名）全是 +1。
   */
  magicBonus: z.number().int().min(1).max(3).optional(),
  /** 充能（M25 / P2-8）：蜘蛛法杖既是武器又记充能，所以武器侧也要这个字段 */
  charges: ItemChargesSchema.optional(),
  /**
   * 这件物品带**哪一种已实现的特殊效果**（M25 / P2-2，可选）。
   *
   * 为什么是**封闭枚举**而不是自由字符串：这个字段的语义是「带哪种已实现效果」，
   * 不是「物品数据库 id」。自由字符串下，Host 打错一个字 → 效果静默不生效
   * （正是这几轮在修的「静默失败」病）；封闭枚举则**响亮失败**（schema 直接拒）。
   * 将来做更多物品效果就扩这个枚举——那本来就该同时写效果与测试，是一次显式改动。
   *
   * 目前只有 LMoP 两件：
   * - `lightbringer`：光明使者（对亡灵额外 1d6 光耀；**已简化成常驻**，见 item-effects.ts）；
   * - `dragonguard`：龙卫（对**龙的吐息武器**的豁免有优势）。
   */
  /**
   * 武器侧取值就地列举（与下面的 `WEAPON_ITEM_EFFECT_IDS` **必须一致**）：
   * 常量声明在这条 schema 之后，`z.enum(常量)` 会触发「used before declaration」，
   * 那会让 `packages/shared` 构建失败。一致性由用例钉住（武器侧 ⊆ 主词表 + 两处相等）。
   */
  itemId: z.enum(['lightbringer', 'dragonguard', 'spider-staff']).optional(),
});
export type PcWeapon = z.infer<typeof PcWeaponSchema>;

/**
 * 已实现效果的**主词表**（M25 / P2-2 / P2-7）——所有效果的唯一真源。
 *
 * 为什么需要它：原先 `PcWeaponSchema.itemId`（2 值）与 `MagicItemSchema.itemId`（3 值）
 * **各自列举**，已经开始漂移（本会话反复出现的「同一规则两处真源」：`chooseOption` 排序、
 * 豁免拼法、`Content-Type` 副本…）。现在两侧都从这张表**派生**，并由一条用例穷尽断言
 * 「表里每个值都至少属于一侧、且每条分支都有测试」——**扩枚举不给效果就红**。
 *
 * 为什么**不**做成「两侧共用一个枚举」：药水/戒指/手套只能落在 `items[]`。若把
 * `potion-of-healing` 加进武器侧，`weapons:[{itemId:'potion-of-healing'}]` 会**通过校验
 * 却什么都做不了**——正是我们这几轮在消灭的「可过校验的静默无效」。所以保留**侧别隔离**，
 * 只把「有哪些效果」收敛成一处。
 */
export const ITEM_EFFECT_IDS = [
  'lightbringer',
  'dragonguard',
  'potion-of-healing',
  'ring-of-protection',
  'gauntlets-of-ogre-power',
  // P2-8：两把法杖（蜘蛛法杖既是武器又有充能；防御法杖是纯物品）
  'spider-staff',
  'staff-of-defense',
] as const;
export type ItemEffectId = (typeof ITEM_EFFECT_IDS)[number];

/** 武器侧可用的效果（`PcWeaponSchema.itemId` 的取值） */
export const WEAPON_ITEM_EFFECT_IDS = [
  'lightbringer',
  'dragonguard',
  // 蜘蛛法杖「可以当作 quarterstaff 使」→ 命中额外 1d6 毒读的是 `weapons[].itemId`
  'spider-staff',
] as const;

/**
 * 物品侧可用的效果（`MagicItemSchema.itemId` 的取值）。
 *
 * **纯新增**：原有 3 个值（`lightbringer` / `dragonguard` / `potion-of-healing`）一个不动，
 * 只加 P2-7 的两个——边界要求「扩枚举但不改既有字段语义」。
 * （原本想过把 `lightbringer` 从物品侧移除、让武器/物品各自隔离，但那是**语义变更**：
 * 存量卡里把它写在 `items[]` 的会一夜之间被 schema 拒。留作将来一次显式改动。）
 *
 * 新增：
 * - `ring-of-protection` 防护戒指（P2-7，AC +1 与**所有豁免 +1**；源数据 `reqAttune:true`，
 *   但本仓刻意不表达同调——见 `MagicItemSchema` 注释）
 * - `gauntlets-of-ogre-power` 力量手套（P2-7，**力量设为 19**，原本 ≥19 时无效）
 */
export const ITEM_ITEM_EFFECT_IDS = [
  'lightbringer',
  'dragonguard',
  'potion-of-healing',
  'ring-of-protection',
  'gauntlets-of-ogre-power',
  // P2-8：防御法杖是纯物品（持杖 AC +1），充能也挂在物品侧
  'staff-of-defense',
] as const;

/**
 * 非武器魔法物品（M25 / P1-2）。
 *
 * 为什么只做这些字段：LMoP 的 13 件附录 A + 4 件具名里，**真正改数值的只有三类**——
 * +N 武器（焊在 `PcWeaponSchema.magicBonus` 上，见那里的注释）、+N 护甲/盾（本表的
 * `acBonus`）、以及只在展示上生效的特例（`notes`）。刻意**不**做：
 * - 同调（attunement）：LMoP 只有两把法杖需要（源数据 `reqAttune=true`），
 *   真实作用（上限 3 件 + 短休绑定）对自托管单团无数值影响，加字段就是空壳。
 *
 * **充能（P2-8 已做）**：`charges`（见 `ItemChargesSchema`）——每日恢复映射到长休，
 * 掷 `1d6+4` 落审计流水。「**从法杖施法**」本轮**刻意不做**（不是工作量问题）：
 * `spider-climb` / `mage-armor` / `shield` 在法术数据里都是 `resolution:"utility"`
 * （没有任何数值/状态效果；`shield` 还需要本仓没有的反应窗口），而 `web` 的数据
 * `reviewed:false` 且带 `damage:{2d4, fire}`——那是「蛛网被点燃」的燃烧伤害、
 * **不是 Web 本体**（本体是敏捷豁免失败→束缚+困难地形）。照现在数据施放会**凭空
 * 打出 2d4 火焰**。宁可先不做，也不要造一个会打出错误数字的按钮。
 *
 * `equipped` 刻意**必填**：「捡到 ≠ 戴上」是「装上 +1 / 卸下复原」这条验收的前提，
 * 给 default 会变成「刚捡到就凭空生效」。
 */
export const MagicItemSchema = z.object({
  /** 展示名，如「龙卫」「防护戒指」 */
  name: z.string().min(1).max(60),
  /** 是否已装备/穿戴；未装备的物品不产生任何数值效果 */
  equipped: z.boolean(),
  /** 护甲/盾/戒指/法杖等给的 AC 加值 */
  acBonus: z.number().int().min(1).max(3).optional(),
  /**
   * 这件物品带**哪一种已实现的特殊效果**（M25 / P2-2，可选）。
   *
   * 与 `PcWeaponSchema.itemId` 同一套词表、同一理由（封闭枚举 = **打错就响亮失败**，
   * 而不是自由字符串下「效果静默不生效」）。这一侧比武器侧多一个值：
   * - `dragonguard`：龙卫（胸甲，对龙吐息豁免有优势）；
   * - `potion-of-healing`：治疗药水（M25 / P2-6，**消耗品**，喝下恢复 2d4+2 HP）。
   *
   * **为什么药水只加在这一侧**（而不是同时加进 `PcWeaponSchema.itemId`）：
   * 药水**只能**落在 `items[]`，把值加进武器侧的枚举等于允许
   * `weapons:[{itemId:'potion-of-healing'}]` 通过校验却什么都做不了——那正是
   * 我们要避免的「可过校验的静默无效」。留在这侧 → 写成武器时 schema **直接拒**。
   *
   * **光明使者的「发光」前置状态本轮简化成常驻**——Host 在界面上给这件物品时的
   * **心智模型就该是「一直亮着」**，否则他会来问「我怎么让它发光」。原文是
   * `while glowing`（下令才发光），我们**没有**建这个开关。
   * **同时记明：光照半径（20 尺明亮光照）未建模**——潮音洞穴是黑的，光照在 LMoP 里
   * 有真实战术后果（谁看得见谁）。这层缺失是**已知**的，不是漏了。
   */
  itemId: z.enum(ITEM_ITEM_EFFECT_IDS).optional(),
  /** 充能（M25 / P2-8）：防御法杖是纯物品（不必是武器），充能挂在物品侧 */
  charges: ItemChargesSchema.optional(),
  /**
   * 这件物品**还剩几个**（M25 / P2-6，可选）。
   *
   * 为什么需要它：LMoP 里治疗药水是**反复发放且成组出现**的（巢穴 8 区 ×2、
   * 国王寝居 ×3、伽拉埃尔报酬 ×3……），一件物品一行、没有数量就表达不了
   * 「包里还有两瓶」。
   *
   * **零迁移**：旧卡与旧存档没有这个字段 → `undefined`，行为逐字段一致。
   * 语义只对**消耗品**（`itemId` 里声明了「用掉」的物品）有效；普通 +N 物品写它
   * 只是展示，不产生机制。消耗品上用 `undefined` = **还有 1 个**（手写 JSON 的
   * 一瓶药水不会因为没写数量就变成 0 个用不了）。
   *
   * 上界 20：够用（LMoP 单点最多 ×3），防手滑写成天文数字。
   */
  count: z.number().int().min(0).max(20).optional(),
  /** 展示用的一句话特例（如「照亮 20 尺」）；不参与机制计算 */
  notes: z.string().max(120).optional(),
});
export type MagicItem = z.infer<typeof MagicItemSchema>;

/** D&D 5e 角色卡（v2 FR-24）：只存「原始数值」，一切修正值由服务端现算 */
export const Dnd5eSheetSchema = z.object({
  rulebook: z.literal('dnd5e'),
  playerName: z.string(),
  /** 职业与种族（展示与名册用；内容不内置，由模组/卡自己给） */
  occupation: z.string().default(''),
  abilities: z.object({
    str: z.number(),
    dex: z.number(),
    con: z.number(),
    int: z.number(),
    wis: z.number(),
    cha: z.number(),
  }),
  /** 熟练加值（随等级走，卡里写死，服务端不推导等级） */
  proficiencyBonus: z.number(),
  ac: z.number(),
  hp: z.object({ max: z.number(), current: z.number() }),
  /** 临时生命值（M19）：受伤时优先扣除，不叠加，长休后清空 */
  tempHp: z.number().int().min(0).optional(),
  /** 死亡豁免记录（M19 续作）：0 血后才用得上，旧卡没有这个字段 */
  deathSaves: DeathSaveStateSchema.optional(),
  /** 熟练技能名（与技能表对齐，取值时按名匹配属性） */
  proficientSkills: z.array(z.string()).default([]),
  /** 熟练豁免（六维键） */
  proficientSaves: z.array(z.enum(DND5E_ABILITIES)).default([]),
  /**
   * 职业身份（M16，全部可选：旧卡缺这些字段照常在 5e 规则下游玩）。
   *
   * 刻意与 `occupation`（自由文本）分开：occupation 只用于展示，
   * 下面这些才是升级推荐与战斗建议要用的结构化数据。
   */
  classId: z.enum(DND2024_CLASS_IDS).optional(),
  /** 等级 1–20；缺省按 1 级处理 */
  level: z.number().int().min(1).max(20).optional(),
  /** 累计经验值 */
  xp: z.number().int().nonnegative().optional(),
  /** 子职名（多数职业 3 级选） */
  subclass: z.string().max(40).optional(),
  /** 已选专长（可选：旧卡没有这个字段，输出类型必须保持可选才不会打断既有夹具） */
  feats: z.array(z.string().max(60)).optional(),
  /** 属性提升记录（升级推荐据此判断是否已投过点） */
  abilityScoreIncreases: z.partialRecord(z.enum(ABILITY_KEYS), z.number().int()).optional(),
  /**
   * 武器清单（M20 / T-M20-13，可选）。缺省时退回旧的保守兜底：
   * 攻击加值 = 力/敏取高 + 熟练，伤害 = `1d8` + 力量修正（旧卡零迁移）。
   */
  weapons: z.array(PcWeaponSchema).max(8).optional(),
  /** 当前持用武器名（须出现在 `weapons` 里）；缺省取清单第一件 */
  equippedWeapon: z.string().max(60).optional(),
  /**
   * 非武器魔法物品（M25 / P1-2，可选）。缺省 = 身上没有魔法物品，
   * 旧卡/旧存档读回时字段不出现，行为与加这个字段之前逐字一致（零迁移）。
   */
  items: z.array(MagicItemSchema).max(12).optional(),
});
export type Dnd5eSheet = z.infer<typeof Dnd5eSheetSchema>;

/** 角色卡判别联合：按 rulebook 分流两套字段体系 */
export const PCSheetSchema = z.discriminatedUnion('rulebook', [Coc7SheetSchema, Dnd5eSheetSchema]);
export type PCSheet = z.infer<typeof PCSheetSchema>;

/**
 * 状态条目（v3 FR-39）：由裸字符串升级为对象，承载「说明」与「到期提示」。
 * 迁移器首个真实用例——v1 的 `string` 由 state 链 v1→v2 节点升为 `{ label }`。
 */
export const ConditionSchema = z.object({
  /** 状态名，如「重伤」「疯狂(临时)」 */
  label: z.string(),
  /**
   * 结构化状态 id（M19）：带上它才参与机制计算（攻击优劣势、自动重击等）。
   * 不带 id 的自由文本状态照旧保存，但不影响掷骰——KP 随手写的「浑身是泥」不会误触发规则。
   */
  id: z.enum(CONDITION_IDS).optional(),
  /** 来源令牌（魅惑/恐慌等「对源」判定用） */
  sourceTokenId: z.string().max(80).optional(),
  /** 剩余回合（缺省=不自动结束，解除仍由 Host/KP 手动） */
  rounds: z.number().int().min(0).max(99).optional(),
  /** 力竭等级（1–6，仅力竭使用） */
  level: z.number().int().min(1).max(6).optional(),
  /** 补充说明，如「左腿，行动 -20%」 */
  note: z.string().optional(),
  /** 到期提示（人读文本，不做任何自动解除——看板红线），如「3 回合后」「长休后」 */
  expiresHint: z.string().optional(),
});
export type Condition = z.infer<typeof ConditionSchema>;

/**
 * 状态条目的单行文本：note 以括号附注。
 * expiresHint 刻意不入——它是给 Host 看的到期提示（看板红线：不做自动解除），
 * 进 prompt 只会涨 token 且诱导 AI 自行到期。UI 与导出各自按需展示。
 */
export function conditionText(condition: Condition): string {
  return condition.note ? `${condition.label}（${condition.note}）` : condition.label;
}

/**
 * 通用资源计数器（v3 FR-38 / ADR-3-07）：法术位、弹药、理智点余量之类「有上限的消耗品」。
 * 挂在状态板 PC 层（与 conditions 并列）而非 PCSheet——规则书不感知、机制通用，
 * 且避免 M8 判别联合式全仓消费面改造重演。
 * `resetOn` 是给休息结算（M25 / P0-1）读的标签：Host 显式触发一次短休/长休时，
 * 对应档位的资源回到 max。**仍然没有任何自动重置**——服务端不会按时间、按回合、
 * 按叙事自行推进（看板红线 / ADR-3-06），必须由 Host 点下休息那一下。
 */
export const RESOURCE_RESET_ON = ['short_rest', 'long_rest', 'none'] as const;
export type ResourceResetOn = (typeof RESOURCE_RESET_ON)[number];

export const ResourceSchema = z.object({
  /** 资源名，如「一环法术位」「箭矢」 */
  name: z.string(),
  current: z.number(),
  max: z.number(),
  resetOn: z.enum(RESOURCE_RESET_ON).default('none'),
});
export type Resource = z.infer<typeof ResourceSchema>;

/**
 * 生命骰池（M25 / P0-1 休息系统）。
 *
 * 放状态板 PC 层（与 `resources` / `conditions` 同层）而不是角色卡：
 * - `used` 每次休息都变，是**会话态**，卡面存它没有意义；
 * - `total` 虽然等于角色等级（卡面属性），但服务端能从 `sheet.level` 现推，
 *   落板一份只是把「已推过的口径」固定下来供 Host 修正——两处都存会漂移。
 * 全部可选：旧存档没有这个字段照常解析，首次休息时服务端按等级补齐（零迁移）。
 */
export const HitDiceSchema = z.object({
  /** 生命骰总数（= 角色等级；1 级 1 颗） */
  total: z.number().int().min(1).max(20),
  /** 已花费颗数 */
  used: z.number().int().min(0).max(20),
});
export type HitDice = z.infer<typeof HitDiceSchema>;

/**
 * 「法术带来的持续效果」的 schema **唯一定义在 `combat-rules.ts`**（P2-12）。
 *
 * 为什么要挪：效果现在也挂在**怪物的地图令牌**上（`battlemap.ts` 的
 * `tokens[].spellEffects`），而本文件 import 了 `battlemap.js` → 反向 import 就是循环 ✗。
 * 这里**原样 re-export**，`@behindveil/shared` 的对外接口逐字不变。
 */
export { SpellEffectSchema, type SpellEffect } from './combat-rules.js';

export const StateBoardPcSchema = z.object({
  sheet: PCSheetSchema,
  /** 如 [{ label: "疯狂(临时)", note: "见血即触发" }] */
  conditions: z.array(ConditionSchema),
  /** 缺省空数组：v2.0 存档无此字段，加字段带默认即向后兼容 */
  resources: z.array(ResourceSchema).default([]),
  /**
   * 生命骰池（M25 / P0-1，可选）：短休花骰回血的记账。
   * 旧存档无此字段 → 首次休息时按等级初始化并落板。
   */
  hitDice: HitDiceSchema.optional(),
  /**
   * 上次「受益长休」的时间（ISO8601，M25 / P0-1，可选）。
   * 5e 规则「24 小时内只能受益一次长休」的记账：服务端比较时间戳后拒绝第二次，
   * **不做任何定时推进**（ADR-3-06）。
   */
  lastLongRestAt: z.string().optional(),
  /**
   * 生命上限被削减的量（M25 / P1-1，可选；怨灵「生命汲取」）。
   *
   * 规则口径：命中后豁免失败时**生命上限**减去本次伤害，「持续到目标完成一次长休」。
   * 语义选择：这个量从 `sheet.hp.max` 里**真的减掉**（不另存「有效上限」），于是治疗截断、
   * 血量条、`hpPatch` 全都自然尊重它；本字段只记「被减了多少」，长休时按它复原。
   * 放状态板 PC 层（同 `hitDice` / `lastLongRestAt`）：它是会话态，挂角色卡上会跟着卡走。
   * 可选 + 零迁移；短休**不**清零（原文只认长休）。
   */
  hpMaxReduction: z.number().int().min(0).optional(),
  /**
   * 法术带来的持续效果（M25 / P2-9，可选）。
   *
   * 为什么需要它：`mage armor`（AC = 13 + 敏捷）、`shield of faith`（AC +2）、
   * `aid`（生命上限与当前值 +5）这些**效果本身就是数值**，让 KP 叙事裁决等于
   * 要求 LLM 凭空产生数值——正是项目第一原则要避免的。而它们的**持续时间**又
   * 超出了「一次结算」的范围，所以需要一处会话态存储。
   *
   * 语义选择（与 `hpMaxReduction` 同一口径）：
   * - **不改真源**：`Dnd5eSheet` 是玩家卡真相，法术效果不改它（否则过期/卸下还原不了）；
   * - 放在**状态板 PC 层**（同 `hitDice` / `lastLongRestAt`）：它是会话态；
   * - `expiresOn` 是**唯一**的过期末源：`long_rest` 或 `concentration`（本仓无定时器，
   *   ADR-3-06；`concentration` 在「专注结束」那一刻清，见 `spell-effects.ts` 注释）。
   *
   * 可选 + 零迁移：旧存档没有这个字段 → 行为逐字段不变。
   */
  spellEffects: z.array(SpellEffectSchema).optional(),
});
export type StateBoardPc = z.infer<typeof StateBoardPcSchema>;

/**
 * 先攻条目（v3 FR-37）：ref 是状态板内的定位键——PC 用 memberId，NPC 用 `npc:<名字>`。
 * roll 是先攻值（由玩家掷骰产生、Host 录入或确认），看板只做排序与展示。
 */
export const InitiativeEntrySchema = z.object({
  ref: z.string(),
  label: z.string(),
  roll: z.number(),
});
export type InitiativeEntry = z.infer<typeof InitiativeEntrySchema>;

/**
 * 先攻看板（ADR-3-06：状态板 scene 扩展，复用 state:update / state:broadcast 既有通道）。
 * 红线：只做数据与展示——currentIdx / round 的推进一律由 Host 手动点，
 * 服务端与前端都不含任何「自动结算/自动推进」代码路径。
 */
export const InitiativeSchema = z.object({
  /** 按先攻值降序保存；展示即此顺序 */
  order: z.array(InitiativeEntrySchema),
  /** 当前行动者在 order 中的下标 */
  currentIdx: z.number().int(),
  /** 轮次，从 1 起 */
  round: z.number().int().nonnegative(),
});
export type Initiative = z.infer<typeof InitiativeSchema>;

export const StateBoardSceneSchema = z.object({
  name: z.string(),
  time: z.string(),
  publicDesc: z.string(),
  /** 缺省 = 本场景无先攻（v2.0 行为）；null = Host 显式清除 */
  initiative: InitiativeSchema.nullable().optional(),
});
export type StateBoardScene = z.infer<typeof StateBoardSceneSchema>;

/** PC 数值权威状态（§3.7）。任何数值以状态板为准；每次变更产生事件（TDD §5.5） */
export const StateBoardSchema = z.object({
  /** 乐观锁版本 */
  version: z.number().int().nonnegative(),
  /** key = memberId */
  pcs: z.record(z.string(), StateBoardPcSchema),
  scene: StateBoardSceneSchema,
  /** 已确立事实（Host 可维护，注入 prompt） */
  facts: z.array(z.string()),
  /**
   * 怪物实例（M15 战斗闭环）。可选而非 default：v3 存量 state.json 无此字段，
   * 消费侧按空集合处理（与 genericRule / resources 同口径，不改写旧存档结构）。
   */
  monsters: MonstersSchema.optional(),
  /**
   * 战术地图（M17）：静态底图 + 方格 + 令牌 + 陷阱 + 兴趣点。
   * 可选——没有地图的会话（纯叙事）照常运行。
   */
  map: BattleMapStateSchema.optional(),
  /**
   * 会话地图库（M17 续作）：切换地图时把上一张（连同陷阱/地点标记）存进来，
   * 切回时标记还在、棋子重新摆位。上限由写路径控制（10 张）。
   */
  mapLibrary: z.array(BattleMapStateSchema).max(10).optional(),
  updatedAt: z.string(),
});
export type StateBoard = z.infer<typeof StateBoardSchema>;

// ---- WorldBook（§3.4，与 ST 字段语义对齐）----

/** 0=AND_ANY 1=NOT_ALL 2=NOT_ANY 3=AND_ALL */
export const SELECTIVE_LOGICS = [0, 1, 2, 3] as const;
export type SelectiveLogic = (typeof SELECTIVE_LOGICS)[number];

export const WORLD_BOOK_POSITIONS = ['before_char', 'after_char', 'at_depth'] as const;
export type WorldBookPosition = (typeof WORLD_BOOK_POSITIONS)[number];

export const WorldBookEntrySchema = z.object({
  uid: z.number().int(),
  /** 主关键词，支持 /regex/ 形式 */
  key: z.array(z.string()),
  keysecondary: z.array(z.string()),
  selectiveLogic: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  content: z.string(),
  position: z.enum(WORLD_BOOK_POSITIONS),
  /** position=at_depth 时生效 */
  depth: z.number().int().nonnegative().optional(),
  /** 同优先级排序 */
  order: z.number().int(),
  /** 默认 100；预算不足时高权重保留（T-M2-03 裁剪依据） */
  weight: z.number().default(100),
  /** true = 常驻注入 */
  constant: z.boolean(),
  disabled: z.boolean(),
  /** aidle 扩展：kpOnly 条目 = 模组真相，注入 prompt 但不得出现在非 Host 可见输出（TDD §8） */
  extensions: z
    .object({
      kpOnly: z.boolean().optional(),
      /**
       * 该条目服务于哪几幕/节点（M14 / T-M14-06，FR-45 / ADR-4-06）。
       * 命中当前幕即主动注入，不再依赖关键词偶然撞上——解决「条件型条目永远
       * 不出现」的漏召回（E-09）。值为 narrative.acts[].id 或 beats[].id。
       */
      acts: z.array(z.string().min(1).max(64)).max(30).optional(),
      /**
       * 引导型条目：KP 应在该节点把它变成**可玩内容**，而不是当资料念一遍
       * （M14 / T-M14-06）。注入时带一句「请据此设计可玩的场面」。
       */
      guide: z.boolean().optional(),
    })
    .optional(),
});
export type WorldBookEntry = z.infer<typeof WorldBookEntrySchema>;

export const WorldBookSchema = z.object({
  entries: z.array(WorldBookEntrySchema),
});
export type WorldBook = z.infer<typeof WorldBookSchema>;

// ---- CharacterCardV3（§3.3，ccv3 兼容映射，ADR-06）----

export const AidleCardExtensionsSchema = z.object({
  rulebook: z.enum(RULEBOOK_IDS),
  /** rulebook='generic' 时的判定配置（FR-40）；其他规则书不携带 */
  genericRule: GenericRuleSchema.optional(),
  /** 玩家卡时携带 */
  pcSheet: PCSheetSchema.optional(),
  /**
   * KP 叙事引导（M14 / T-M14-02，FR-41）：幕结构 / 节点 / 职责 / 文风护栏。
   * **可选**——不填即行为等同 v3.0（决议 4：不 bump MODULE_API_VERSION，
   * 存量模组继续加载）。挂在这里而非新增第四件套，正是为了避免拒载用户资产。
   */
  narrative: NarrativeGuidanceSchema.optional(),
});
export type AidleCardExtensions = z.infer<typeof AidleCardExtensionsSchema>;

/**
 * ccv3 卡（M5/T-M5-01 细化）。
 *
 * 两个刻意的选择（FR-08「直接兼容社区存量资产」）：
 * 1. `spec_version` 显式保留——ccv3 规范字段，strip 掉会让导出回社区的卡残缺；
 * 2. `data` 用 looseObject——社区卡的 personality / creator_notes / tags / alternate_greetings
 *    等标准字段我们不消费，但导出时必须原样带回，否则「导入→导出」是有损的。
 *    我们依赖的那几个字段仍然严格校验（TC-FR-08-001）。
 */
export const CharacterCardV3Schema = z.object({
  spec: z.literal('chara_card_v3'),
  spec_version: z.string().optional(),
  data: z.looseObject({
    name: z.string(),
    /** KP 卡：行为准则 + 判定规则 */
    description: z.string(),
    scenario: z.string(),
    first_mes: z.string(),
    mes_example: z.string(),
    /** 卡内嵌世界书 */
    character_book: WorldBookSchema.optional(),
    extensions: z.looseObject({
      /** ccv3 允许任意扩展键，社区卡字段原样保留（T-M5-01 导入导出细化） */
      aidle: AidleCardExtensionsSchema.optional(),
    }),
  }),
});
export type CharacterCardV3 = z.infer<typeof CharacterCardV3Schema>;
