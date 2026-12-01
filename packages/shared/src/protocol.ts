import { z } from 'zod';
import { AppErrorSchema } from './errors.js';
import { MessageSchema } from './message.js';
import {
  MemberSchema,
  SessionSettingsSchema,
  StateBoardPcSchema,
  StateBoardSceneSchema,
  StateBoardSchema,
} from './domain.js';
import { MonstersSchema } from './monster.js';
import { CONDITION_IDS, ConditionStateSchema } from './combat-rules.js';
import { AddMapMarkSchema } from './battlemap-preset.js';
import {
  BattleMapStateSchema,
  MapHazardSchema,
  MapPoiSchema,
  MoveTokenSchema,
} from './battlemap.js';

/**
 * Socket.IO 事件契约（T-M1-04，TDD §4.1/§4.2 + docs/socketio-asyncapi.yaml）。
 *
 * 双向校验不变式（TDD §8）：入站事件 payload 必须命中 CLIENT_EVENT_SCHEMAS，
 * 出站事件同样按 Schema 校验；非白名单事件直接断连（isClientEvent/isServerEvent）。
 * 非法 payload 一律断连，不回业务错误（防伪造事件注入）。
 */

// ---- 客户端 → 服务端（TDD §4.1）----

export const RoomJoinSchema = z.object({
  /** 6 位邀请码 */
  inviteCode: z.string().length(6),
  /** 房内展示昵称 */
  name: z.string().min(1).max(50),
  /** 决议 D-02：Host 不可申请（建房者即 Host，v1 不可转让）；缺省为 player */
  wantRole: z.enum(['player', 'observer']).default('player'),
  /**
   * 开放问题①（按建议默认执行，待复核）：建房者以 REST 建房返回的 hostToken
   * 证明 Host 身份；缺省或错误时按 wantRole 加入。
   */
  hostToken: z.string().optional(),
  /** 断线重连：携带原 memberId 复用身份（缺省则新建成员） */
  memberId: z.string().optional(),
  /** 断线重连（T-M1-08）：客户端已收到的最大 seq，服务端据此补发缺口 */
  lastSeq: z.number().int().nonnegative().optional(),
});
export type RoomJoinPayload = z.infer<typeof RoomJoinSchema>;

export const SessionStartSchema = z.object({
  moduleId: z.string().min(1),
  settings: SessionSettingsSchema,
});
export type SessionStartPayload = z.infer<typeof SessionStartSchema>;

export const MsgSendSchema = z.object({
  type: z.enum(['ic', 'ooc']),
  content: z.string(),
  /**
   * OOC 可见性（TDD §3.2）：all=全房可见、host=仅 Host 可见。
   * 带 targetId 时一律按 whisper 处理，本字段忽略。
   */
  visibility: z.enum(['all', 'host']).optional(),
  /** visibility=whisper 时的收件人 memberId */
  targetId: z.string().optional(),
});
export type MsgSendPayload = z.infer<typeof MsgSendSchema>;

export const AiInvokeSchema = z.object({
  reason: z.string().optional(),
});
export type AiInvokePayload = z.infer<typeof AiInvokeSchema>;

export const DiceRollSchema = z.object({
  expr: z.string(),
  /**
   * 暗骰（FR-14）。决议 D-10：玩家也可掷暗骰，结果仅 Host 与掷骰者本人可见
   * （消解「玩家看不见自己掷的骰子」的体验问题）。
   */
  hidden: z.boolean().optional(),
  label: z.string().optional(),
});
export type DiceRollPayload = z.infer<typeof DiceRollSchema>;

/** 状态板局部更新（TDD §5.5）：仅允许的业务字段，version 走乐观锁单独传递 */
export const StatePatchSchema = z.object({
  pcs: z.record(z.string(), StateBoardPcSchema).optional(),
  scene: StateBoardSceneSchema.optional(),
  facts: z.array(z.string()).optional(),
  /**
   * 怪物集合（M15）：**整表替换**语义——Host 增删改怪物都走这里。
   * 与 pcs 的按键合并不同，怪物数量少且常一次性换场，整表更好理解。
   */
  monsters: MonstersSchema.optional(),
  /** 战术地图（M17）：整表替换（建图/移动/揭示都走这里） */
  map: BattleMapStateSchema.optional(),
  /** 会话地图库（M17 续作）：整表替换 */
  mapLibrary: z.array(BattleMapStateSchema).max(10).optional(),
});
export type StatePatch = z.infer<typeof StatePatchSchema>;

export const StateUpdateSchema = z.object({
  patch: StatePatchSchema,
  /** 乐观锁：过期即 E-ST-01 拒绝并广播最新版 */
  expectedVersion: z.number().int().nonnegative(),
});
export type StateUpdatePayload = z.infer<typeof StateUpdateSchema>;

export const StateSnapshotSchema = z.object({});
export type StateSnapshotPayload = z.infer<typeof StateSnapshotSchema>;

/**
 * 叙事状态回滚（M14 / 决议 2「Host 一键回滚」）。
 *
 * KP 通过 `narrative` op 直落板后，Host 若认为这次变更不对，可撤销**最近一次**
 * 叙事写入（连同叙事进度一起回滚到写入前）。只回滚一步：这是操作级撤销，
 * 不是存档版本历史（多次回滚请重复调用）。
 */
export const NarrativeRevertSchema = z.object({});
export type NarrativeRevertPayload = z.infer<typeof NarrativeRevertSchema>;

/**
 * 创建/替换战术地图（M17）。Host only。
 *
 * 令牌不在这里传：服务端按当前状态板自动摆位（PC 左侧、怪物右侧），
 * 客户端只决定底图与格数——避免「前端自己算位置」的两份真相。
 */
export const MapCreateSchema = z
  .object({
    /** 用模组预设时给 id（其余网格参数可省） */
    presetId: z.string().min(1).max(40).optional(),
    name: z.string().min(1).max(80).optional(),
    /** 模组内资源路径（经 GET /modules/:id/assets/* 取图） */
    asset: z.string().min(1).max(200).optional(),
    cols: z.number().int().min(4).max(80).optional(),
    rows: z.number().int().min(4).max(60).optional(),
    /** 一格多少尺，缺省 5 */
    ftPerCell: z.number().int().min(1).max(20).optional(),
    hazards: z.array(MapHazardSchema).max(60).optional(),
    pois: z.array(MapPoiSchema).max(40).optional(),
  })
  // 二选一：要么用预设，要么自己给底图与格数
  .refine(
    (v) =>
      v.presetId !== undefined ||
      (v.asset !== undefined && v.cols !== undefined && v.rows !== undefined),
    {
      message: '要么给 presetId，要么同时给 asset/cols/rows',
    },
  );
export type MapCreatePayload = z.infer<typeof MapCreateSchema>;

/** 揭示/隐藏危险物（Host only） */
export const MapRevealSchema = z.object({
  hazardId: z.string().min(1).max(40),
  revealed: z.boolean().default(true),
});
export type MapRevealPayload = z.infer<typeof MapRevealSchema>;

/**
 * 掷一次死亡豁免（M19 续作）。
 *
 * 权限：角色本人或 Host/副 Host。掷骰由服务端完成——死亡豁免「与任何属性值无关」，
 * 是纯 1d20，不接受任何加值输入。
 */
export const CombatDeathSaveSchema = z.object({
  /** 缺省取调用者自己的角色 */
  tokenId: z.string().min(1).max(80).optional(),
});
export type CombatDeathSavePayload = z.infer<typeof CombatDeathSaveSchema>;

/**
 * 让 KP 为某只怪物执行一个战斗回合（M18，Host only）。
 *
 * 不带 tokenId 时取先攻表当前行动者（必须是怪物）。服务端会：
 * 1) 评估态势（血量/距离/敌我/士气）
 * 2) 生成候选战术并按规则打分
 * 3) 执行得分最高的一项（移动 + 攻击 + 伤害），掷骰走既有审计通道
 * 4) 把候选列表回给调用方，供 Host 改选
 *
 * 设计边界：**坐标与命中都不由 LLM 决定**。它只是「选哪条路」的执行器，
 * 位置由域层算、骰子由服务端掷（见 ADR-2026-10-28 与 M18 设计）。
 */
export const CombatKpTurnSchema = z.object({
  /** 指定令牌；缺省取先攻当前行动者 */
  tokenId: z.string().min(1).max(80).optional(),
  /** 强制指定候选（Host 改选）；缺省取最高分 */
  optionId: z.string().min(1).max(40).optional(),
});
export type CombatKpTurnPayload = z.infer<typeof CombatKpTurnSchema>;

/**
 * 执行一个标准动作（M19 续作，行动经济接线）。
 *
 * 服务端按令牌的回合资源槽校验（动作/附赠动作是否已用、是否失能），
 * 把效果落到地图令牌（疾走 → 加移动力；撤离 → 免借机；回避 → 加劣势标记），
 * 然后广播状态板。**掷骰类动作（攻击/施法）不走这里**——那些走既有的检定链路。
 */
export const CombatActionSchema = z.object({
  /** 缺省取调用者自己的令牌 */
  tokenId: z.string().min(1).max(80).optional(),
  /** 动作类型（attack/dash/disengage/dodge/help/hide/influence/magic/ready/search/study/utilize/grapple/shove） */
  action: z.string().min(1).max(20),
});
export type CombatActionPayload = z.infer<typeof CombatActionSchema>;

/**
 * 协助急救：稳定一个 0 血角色的伤势（M19 续作）。
 *
 * 规则：协助动作 + DC10 感知（医药）检定。掷骰由服务端完成；
 * 成功后标记 stable（不再掷死亡豁免，但仍昏迷）。
 */
export const CombatStabilizeSchema = z.object({
  /** 要稳定的目标（必须是 0 血的 5e 角色卡） */
  tokenId: z.string().min(1).max(80),
});
export type CombatStabilizePayload = z.infer<typeof CombatStabilizeSchema>;

/**
 * 短休（1 小时，M25 / P0-1）：Host 与副 Host 专用。
 *
 * 客户端**只能声明「花几颗生命骰」**：骰面按职业数据定、CON 调整值、每颗回血量、
 * 上限截断、`resetOn === 'short_rest'` 的资源重置全部由服务端算；回血量与骰值
 * 均不接收（CODING_STANDARDS §2.2 服务端权威）。`hitDice: 0` 合法——只刷资源。
 * `tokenId` 缺省时休息调用者自己的角色。
 */
export const CombatShortRestSchema = z.object({
  /** 要休息的角色：`pc:<memberId>`；缺省 = 调用者自己的角色 */
  tokenId: z.string().min(1).max(80).optional(),
  /** 花几颗生命骰（0 = 只刷新短休资源，不花骰） */
  hitDice: z.number().int().min(0).max(20).default(0),
});
export type CombatShortRestPayload = z.infer<typeof CombatShortRestSchema>;

/**
 * 长休（8 小时，M25 / P0-1）：Host 与副 Host 专用。
 *
 * 服务端结算回满 HP、清临时血与死亡豁免、恢复一半生命骰、力竭 -1、重置
 * `resetOn === 'long_rest'` 的资源（法术位即在此回满），并记下时间戳——
 * 「24 小时内只能受益一次长休」靠比较该时间戳拒绝，不做任何定时推进（ADR-3-06）。
 */
export const CombatLongRestSchema = z.object({
  /** 要休息的角色：`pc:<memberId>`；缺省 = 调用者自己的角色 */
  tokenId: z.string().min(1).max(80).optional(),
});
export type CombatLongRestPayload = z.infer<typeof CombatLongRestSchema>;

/**
 * 施加 / 解除结构化状态（M21 / T-M21-07）：Host/副 Host 专用。
 *
 * 状态的两处来源是历史原因（PC 在状态板、怪物在地图令牌），本事件把「往哪写」
 * 收敛到网关一处，Host 不必再手改 state:update。`condition` 带 `id` 才参与机制计算。
 */
export const CombatConditionSchema = z
  .object({
    /** apply=施加/覆盖；remove=解除 */
    op: z.enum(['apply', 'remove']),
    /** 目标令牌：pc:<memberId> / mon:<monsterId> */
    tokenId: z.string().min(1).max(80),
    /** 状态本体；remove 时按 id（优先）或 label 匹配删除 */
    condition: ConditionStateSchema,
  })
  // remove 至少要给一个可匹配的键：结构化 id，或非空 label（自由文本状态只有 label）
  .refine((v) => v.op === 'apply' || v.condition.id !== undefined || v.condition.label.length > 0, {
    message: 'remove 需要 condition.id 或 condition.label 之一',
    path: ['condition'],
  });
export type CombatConditionPayload = z.infer<typeof CombatConditionSchema>;

/**
 * 使用物品（M25 / P2-6）：治疗药水这类**消耗品**。
 *
 * 为什么是 socket 事件而不是 REST：这条链路要「房间串行队列 + 服务端掷骰落审计 +
 * system 播报 + `state:broadcast`」，**只有网关里有**（`enqueue` / `rollDice` /
 * `recordDice` / `persistAndDeliver` / `applyStatePatch`）；HTTP 管理面只写盘不广播
 * （本仓踩过「放完怪物地图上没有棋子」）。
 *
 * **payload 里没有数值**：不传治疗量、不传骰值、不传 patch——`2d4+2` 由服务端
 * `rollDice(createCsprngRandom())` 掷出并落审计（CODING_STANDARDS §2.2）。
 * `itemIndex` 是 `items[]` 的下标（与「穿上/取走」按钮同一口径）。
 */
export const ItemUseSchema = z.object({
  /** 用谁身上的物品：`pc:<memberId>`；缺省 = 调用者自己的角色 */
  tokenId: z.string().min(1).max(80).optional(),
  /** `items[]` 里的下标（0 起） */
  itemIndex: z.number().int().min(0).max(63),
});
export type ItemUsePayload = z.infer<typeof ItemUseSchema>;

/**
 * 遭遇开始 / 结束（M23 / T-M23-03）：Host 手动给一场战斗划边界。
 *
 * 为什么需要：在此之前没有任何「遭遇开始了」的信号——动作槽只能靠回合推进被动
 * 重置，打完也没有收尾与 XP 结算。这两个事件**只做 Host 已经决定的事**：
 * 开始 = 清空全部令牌的回合槽 + 记一条事实；结束 = 判断是否全灭 + 结算 XP。
 * 服务端不自动清怪物、不自动推进回合（ADR-3-06：推进与收尾一律 Host 手动）。
 */
export const COMBAT_SURPRISE_SIDES = ['none', 'pc', 'mon'] as const;
export type CombatSurpriseSide = (typeof COMBAT_SURPRISE_SIDES)[number];

export const CombatStartSchema = z.object({
  /**
   * 哪一方被突袭：none=无突袭 / pc=PC 方被突袭 / mon=怪物方被突袭。
   * 只作为战斗开始的事实记录与后续先攻掷骰口径，本事件不掷骰。
   */
  surprise: z.enum(COMBAT_SURPRISE_SIDES).default('none'),
});
export type CombatStartPayload = z.infer<typeof CombatStartSchema>;

export const CombatEndSchema = z.object({
  /**
   * 是否把 XP 发到角色卡（默认发）。
   * false 用于「Host 想自己决定奖励」的场合：返回里仍给出建议数值，但不改档。
   */
  awardXp: z.boolean().default(true),
});
export type CombatEndPayload = z.infer<typeof CombatEndSchema>;

/**
 * 掷先攻（M23 / T-M23-01）：Host 请服务端替全场掷一次。
 *
 * 为什么需要：先攻表此前只能 Host 手录——`initiativeModeFor` / `surpriseInitiativeMode`
 * 写好了却零消费方，突袭也就从来没影响过先攻掷骰。
 *
 * 本事件**只掷骰并给出建议名单**：返回降序列表由 Host 自己录入看板。
 * 服务端不写看板、不替 Host 决定谁先动（ADR-3-06：看板的写入与推进只有 Host）。
 */
export const CombatRollInitiativeSchema = z.object({
  /**
   * 哪一方被突袭（2024 口径：被突袭方掷先攻有劣势，不是 2014 的「跳过回合」）。
   * 与 `combat:start` 用同一个枚举，保证两处的突袭口径不会分叉。
   */
  surprise: z.enum(COMBAT_SURPRISE_SIDES).default('none'),
});
export type CombatRollInitiativePayload = z.infer<typeof CombatRollInitiativeSchema>;

/**
 * 攻击（M20 / T-M20-04）：客户端声明「我用这个棋子打那个棋子」。
 *
 * 为什么需要：在此之前**玩家侧的攻击根本不过引擎**——只能靠 KP 发 `check` 指令，
 * 骰式是裸 `1d20+加值>=DC`，而那个 DC（= 目标 AC）是 LLM 给的。这直接违背
 * 「叙事交给 LLM，规则交给代码」。
 *
 * 本事件里客户端**只能声明打谁**：攻击加值、伤害骰式、武器伤害类型与射程、
 * 目标 AC 与掩体、双方结构化状态、距离、回避标记，全部由服务端从状态板与地图现取，
 * 再交给 `resolveAttack` 算出「该怎么掷」，掷骰与落血也在服务端完成。
 */
export const CombatAttackSchema = z.object({
  /** 目标令牌：pc:<memberId> / mon:<monsterId> */
  targetTokenId: z.string().min(1).max(80),
  /** 攻击者令牌；缺省取调用者自己的角色 */
  attackerTokenId: z.string().min(1).max(80).optional(),
});
export type CombatAttackPayload = z.infer<typeof CombatAttackSchema>;

/**
 * 施法（M24）：客户端声明「我用这个棋子施这道法术，目标是那个棋子」。
 *
 * 与 `combat:attack` 同一条红线：客户端**只能声明意图**——法术名、环阶、目标、是否仪式。
 * 施法属性调整值、熟练加值、法术豁免 DC、法术攻击加值、伤害骰与类型、戏法强化、
 * 升环增量、效应区域覆盖了谁、法术位够不够，全部由服务端从状态板与规则数据现取，
 * 再交给 `resolveCast` 算出结果，掷骰与落血也在服务端完成。
 *
 * `slotLevel` 由客户端显式给：升环施法**是玩家的选择**（「我用五环位放火球术」），
 * 不是服务端能替玩家决定的事。但服务端会校验「该法术能不能用这个环位」。
 */
export const CombatCastSchema = z.object({
  /** 法术 id（`Spell.id`，如 `fireball`）或中文名（如 `火球术`）；两种都收 */
  spell: z.string().min(1).max(80),
  /** 施法者令牌；缺省取调用者自己的角色 */
  casterTokenId: z.string().min(1).max(80).optional(),
  /**
   * 使用的法术位环阶：戏法传 0；不升环时传法术自身环阶；升环时传更高环。
   * 缺省 = 用法术自身环阶（戏法自然为 0）。
   */
  slotLevel: z.number().int().min(0).max(9).optional(),
  /** 是否用仪式版施展（+10 分钟、不耗位、不可升环）；缺省 false */
  useRitual: z.boolean().optional(),
  /**
   * 目标令牌列表。单体法术给 1 个；范围法术（如火球术）**只需给源点目标**，
   * 服务端按效应区域自己算出被波及的令牌——客户端不能声明「谁被炸到」。
   */
  targetTokenIds: z.array(z.string().min(1).max(80)).max(20).default([]),
  /**
   * **要终止哪一个状态**（P2-14，次等复原术/防护毒素这类「结束一个状态」的法术）。
   *
   * 原文是「终止正影响它的**一种**状态」（施法者选）→ 这里就是那个「选」。
   * 缺省时服务端按**原文自身的列举顺序**兜底（目盲→耳聋→麻痹→中毒），**确定、不随机**；
   * 给了但目标身上没有该状态 → 明确拒绝（不静默）。
   * 只接受 `CONDITION_IDS` 里存在的 id；**是否可解**由各法术自己的清单决定（服务端判定）。
   */
  conditionId: z.enum(CONDITION_IDS).optional(),
  /**
   * 范围法术的源点格（可选）：缺省取第一个目标的格。
   * 客户端给坐标是允许的——坐标本来就是「声明意图」，不是数值。
   */
  originCell: z
    .object({ col: z.number().int().nonnegative(), row: z.number().int().nonnegative() })
    .optional(),
  /** 锥状/线状法术的方向（弧度，0 = 向右）；缺省 0 */
  directionRad: z.number().min(-Math.PI).max(Math.PI).optional(),
  /**
   * 反应法术的触发事件（M24，仅反应法术需要）。
   *
   * **只接受 Host/副 Host 提供**：触发条件是「刚刚发生了什么」的事实，
   * 若允许玩家自己声明，等于可以随时声称「我刚被命中」白送一次护盾术。
   * 玩家施放反应法术时必须由 Host 在真实动作发生后把事件带过来。
   */
  reactionEvent: z
    .object({
      event: z.enum([
        'hit-by-attack',
        'targeted-by-magic-missile',
        'damaged-by-visible-creature',
        'falling',
        'creature-casts-spell',
      ]),
      /** 事件涉及者的令牌 id */
      subjectTokenId: z.string().min(1).max(80).optional(),
      /** 施法者与事件涉及者的距离（尺） */
      distanceFt: z.number().int().min(0).max(10_000).optional(),
      /** 施法者是否看得见事件涉及者 */
      visible: z.boolean().optional(),
    })
    .optional(),
});
export type CombatCastPayload = z.infer<typeof CombatCastSchema>;

/**
 * 切换地图（M17 续作）：Host only。
 *
 * 两种来源二选一：切到模组预设（presetId），或切回会话里存过的地图（libraryId）。
 * 切换会把**当前地图连同陷阱/地点标记**存进会话地图库，切回时标记还在；
 * 棋子按新图重新摆位（换图本来就是重新布阵，保留旧坐标没有意义）。
 */
export const MapSwitchSchema = z
  .object({
    presetId: z.string().min(1).max(40).optional(),
    libraryId: z.string().min(1).max(40).optional(),
  })
  .refine((v) => (v.presetId !== undefined) !== (v.libraryId !== undefined), {
    message: 'presetId 与 libraryId 二选一',
  });
export type MapSwitchPayload = z.infer<typeof MapSwitchSchema>;

/**
 * 前往地图上的兴趣点（M17 城镇交互）。
 *
 * Host only：城镇/地点切换会改场景（会影响所有人看到的当前场景与 KP 上下文），
 * 属于主持职责。玩家想过去就用棋子移动，到了之后由 Host 点「前往」切场景。
 */
export const MapTravelSchema = z.object({
  poiId: z.string().min(1).max(40),
});
export type MapTravelPayload = z.infer<typeof MapTravelSchema>;

export const KpPreviewPromptSchema = z.object({
  /** 指定历史 seq 的预览（TC-FR-13-002）；缺省取当前状态 */
  seq: z.number().int().nonnegative().optional(),
});
export type KpPreviewPromptPayload = z.infer<typeof KpPreviewPromptSchema>;

/**
 * 房内实时指标请求（T-M6-03/05，FR-13 / R-02，TDD §9）。
 *
 * 为什么要有 Socket 版：`GET /metrics` 走管理面令牌门禁，而前端不带 X-Admin-Token，
 * 拿不到；KP 控制台要的又是**当前会话**的实时数，不是全局数。故房内另开一对事件，
 * 权限照 `kp:previewPrompt`：仅 Host。
 */
export const KpMetricsSchema = z.object({
  /** 指定会话；缺省取房间当前活跃会话 */
  sessionId: z.string().min(1).optional(),
});
export type KpMetricsPayload = z.infer<typeof KpMetricsSchema>;

/**
 * AI 梗概提案确认（v3 T-M11-04，FR-36 / ADR-3-09）：Host 只读。
 * 确认（可手改文本）后写回 session.synopsis；D-01 的 Host 权威保留——
 * AI 只产提案，写盘永远经 Host 确认。
 */
export const SynopsisConfirmSchema = z.object({
  sessionId: z.string().min(1),
  /** Host 确认（可能已手改）的梗概正文；空串等同清除 */
  text: z.string().max(2000),
});
export type SynopsisConfirmPayload = z.infer<typeof SynopsisConfirmSchema>;

export const SynopsisDismissSchema = z.object({
  sessionId: z.string().min(1),
});
export type SynopsisDismissPayload = z.infer<typeof SynopsisDismissSchema>;

// ---- 服务端 → 客户端（TDD §4.2，出站同样须过 Schema）----

export const MsgBroadcastSchema = z.object({
  msg: MessageSchema,
});
export type MsgBroadcastPayload = z.infer<typeof MsgBroadcastSchema>;

export const NarrationDeltaSchema = z.object({
  seq: z.number().int().nonnegative(),
  delta: z.string(),
});
export type NarrationDeltaPayload = z.infer<typeof NarrationDeltaSchema>;

export const NarrationDoneSchema = z.object({
  seq: z.number().int().nonnegative(),
});
export type NarrationDonePayload = z.infer<typeof NarrationDoneSchema>;

export const StateBroadcastSchema = z.object({
  stateBoard: StateBoardSchema,
});
export type StateBroadcastPayload = z.infer<typeof StateBroadcastSchema>;

/** PipelineTrace 的线上形状（TDD §5.1；与 server/src/pipeline/types.ts 结构对应） */
export const PipelineTraceSchema = z.object({
  stages: z.array(
    z.object({
      name: z.string(),
      tokenCount: z.number(),
      detail: z.unknown(),
    }),
  ),
  messages: z.array(
    z.object({
      role: z.enum(['system', 'user', 'assistant']),
      content: z.string(),
    }),
  ),
});
export type PipelineTracePayload = z.infer<typeof PipelineTraceSchema>;

export const KpPromptPreviewSchema = z.object({
  pipeline: PipelineTraceSchema,
});
export type KpPromptPreviewPayload = z.infer<typeof KpPromptPreviewSchema>;

/**
 * 会话级实时指标（T-M6-03/05，FR-13 / R-01 / R-02）。
 *
 * 与 `GET /metrics`（全局、含 uptimeSec）互为补充：这里是**单个会话**的口径，
 * 多一项按 TDD §12 成本模型折算的 `cost.estimatedCny`（R-02 成本失控的早期预警）。
 * 延迟分布取最近 N 次 LLM 调用（p50/p95/max/avg，单位毫秒），无样本时全 0。
 */
export const KpMetricsResultSchema = z.object({
  sessionId: z.string(),
  directives: z.object({
    attempts: z.number(),
    successes: z.number(),
    rate: z.number(),
  }),
  dice: z.object({
    total: z.number(),
    hidden: z.number(),
  }),
  llm: z.object({
    calls: z.number(),
    failures: z.number(),
    tokensIn: z.number(),
    tokensOut: z.number(),
    latencyMs: z.object({
      p50: z.number(),
      p95: z.number(),
      max: z.number(),
      avg: z.number(),
    }),
  }),
  cost: z.object({
    estimatedCny: z.number(),
  }),
});
export type KpMetricsResultPayload = z.infer<typeof KpMetricsResultSchema>;

/** 业务错误出口（TDD §4.2 error:app），code 必须落在 §11 错误码表内 */
export const ErrorAppSchema = AppErrorSchema;
export type ErrorAppPayload = z.infer<typeof ErrorAppSchema>;

/** AI 梗概提案（v3 T-M11-04，FR-36）：仅投递 Host/副 Host，不进消息流 */
export const SynopsisProposedSchema = z.object({
  sessionId: z.string(),
  /** AI 生成（≤400 字）的梗概提案正文 */
  proposal: z.string(),
  /** 提案生成时间（ISO8601） */
  createdAt: z.string(),
});
export type SynopsisProposedPayload = z.infer<typeof SynopsisProposedSchema>;

/**
 * 房间状态快照推送（2026-10-07 GUI 真人调试修复）：成员进离/开团等房间级变更
 * 此前只以 system 消息入流，已连接客户端的成员栏与「尚未开团」态不随之刷新。
 * 服务端在 join / leave / session:start 三个生命周期点向全房推送本事件，
 * 客户端以 payload 为准整体覆盖成员栏与活跃会话。
 */
export const RoomSyncSchema = z.object({
  members: z.array(MemberSchema),
  /**
   * **在线成员**的 memberId 列表（M25 / P2-20）。
   *
   * ⚠️ 与 `members` 是**两层**，别把它们当一回事：
   * - `members` = **持久化名册**（`members.json`）：**离开不会把人删掉**，是「谁在这个房间」；
   * - `onlineMemberIds` = **当前有活连接**的成员（服务端内存态 `roomMembers`）：
   *   最后一条连接断开就移除，是「谁现在在」。
   *
   * 为什么必须分开下发：界面曾有「选择接任成员（**在线**）」这类下拉，选项却取自名册
   * ⇒ **离线成员也列在里面**，点了被服务端 400「目标成员不在线」，玩家以为系统坏了。
   * **这是一处层次混用**（与「部署令牌 vs 牌桌身份」同类）：服务端已经是权威，
   * 前端**只渲染不推断**——所以在线态必须由服务端告知，不能让前端从名册猜。
   *
   * `optional` **只为滚动升级窗口**（旧服务端不带这个字段时 payload 仍能过出站校验，
   * 与上面的 `coHostMemberId` 同一口径）；**本服务端总是发**。
   * 客户端遇到缺字段时必须当**「未知」**处理——**不许假装知道、也不许因此写「在线」字样**。
   */
  onlineMemberIds: z.array(z.string()).optional(),
  activeSessionId: z.string().nullable(),
  /**
   * 副 Host 的 memberId（M25 / P2-3，optional 以便向后兼容）。
   *
   * 服务端**本就允许**副 Host 写状态板（`role === 'host' || memberId === coHostMemberId`），
   * 但此前前端根本收不到这个身份 → 副 KP 服务端能做、界面上什么都看不到。
   * 现在随 `room:sync` 与 `room:join` ack 一起下发，前端以 `canHost` 统一判定。
   */
  coHostMemberId: z.string().nullable().optional(),
});
export type RoomSyncPayload = z.infer<typeof RoomSyncSchema>;

// ---- 事件白名单（TDD §8：非白名单事件即断连）----

export const CLIENT_EVENTS = [
  'room:join',
  'session:start',
  'msg:send',
  'ai:invoke',
  'dice:roll',
  'state:update',
  'state:snapshot',
  'narrative:revert',
  'map:create',
  'map:move',
  'map:reveal',
  'map:travel',
  'map:add-mark',
  'map:switch',
  'combat:kp-turn',
  'combat:death-save',
  'combat:action',
  'combat:attack',
  'combat:cast',
  'combat:stabilize',
  'combat:short-rest',
  'combat:long-rest',
  'combat:condition',
  'item:use',
  'combat:start',
  'combat:end',
  'combat:roll-initiative',
  'kp:previewPrompt',
  'kp:metrics',
  'synopsis:confirm',
  'synopsis:dismiss',
] as const;
export type ClientEventName = (typeof CLIENT_EVENTS)[number];

export const SERVER_EVENTS = [
  'msg:broadcast',
  'narration:delta',
  'narration:done',
  'state:broadcast',
  'room:sync',
  'kp:promptPreview',
  'kp:metricsResult',
  'synopsis:proposed',
  'error:app',
] as const;
export type ServerEventName = (typeof SERVER_EVENTS)[number];

/** 入站事件 → Schema 映射（网关校验中间件的数据源） */
export const CLIENT_EVENT_SCHEMAS = {
  'room:join': RoomJoinSchema,
  'session:start': SessionStartSchema,
  'msg:send': MsgSendSchema,
  'ai:invoke': AiInvokeSchema,
  'dice:roll': DiceRollSchema,
  'state:update': StateUpdateSchema,
  'state:snapshot': StateSnapshotSchema,
  'narrative:revert': NarrativeRevertSchema,
  'map:create': MapCreateSchema,
  'map:move': MoveTokenSchema,
  'map:reveal': MapRevealSchema,
  'map:travel': MapTravelSchema,
  'map:add-mark': AddMapMarkSchema,
  'map:switch': MapSwitchSchema,
  'combat:kp-turn': CombatKpTurnSchema,
  'combat:death-save': CombatDeathSaveSchema,
  'combat:action': CombatActionSchema,
  'combat:attack': CombatAttackSchema,
  'combat:cast': CombatCastSchema,
  'combat:stabilize': CombatStabilizeSchema,
  'combat:short-rest': CombatShortRestSchema,
  'combat:long-rest': CombatLongRestSchema,
  'combat:condition': CombatConditionSchema,
  'item:use': ItemUseSchema,
  'combat:start': CombatStartSchema,
  'combat:end': CombatEndSchema,
  'combat:roll-initiative': CombatRollInitiativeSchema,
  'kp:previewPrompt': KpPreviewPromptSchema,
  'kp:metrics': KpMetricsSchema,
  'synopsis:confirm': SynopsisConfirmSchema,
  'synopsis:dismiss': SynopsisDismissSchema,
} as const satisfies Record<ClientEventName, z.ZodType>;

/** 出站事件 → Schema 映射（出站广播前的自检） */
export const SERVER_EVENT_SCHEMAS = {
  'msg:broadcast': MsgBroadcastSchema,
  'narration:delta': NarrationDeltaSchema,
  'narration:done': NarrationDoneSchema,
  'state:broadcast': StateBroadcastSchema,
  'room:sync': RoomSyncSchema,
  'kp:promptPreview': KpPromptPreviewSchema,
  'kp:metricsResult': KpMetricsResultSchema,
  'synopsis:proposed': SynopsisProposedSchema,
  'error:app': ErrorAppSchema,
} as const satisfies Record<ServerEventName, z.ZodType>;

const CLIENT_EVENT_SET: ReadonlySet<string> = new Set<string>(CLIENT_EVENTS);
const SERVER_EVENT_SET: ReadonlySet<string> = new Set<string>(SERVER_EVENTS);

/** Set 判定天然免疫 `__proto__` 等原型链键（防伪造事件注入） */
export function isClientEvent(name: string): boolean {
  return CLIENT_EVENT_SET.has(name);
}

export function isServerEvent(name: string): boolean {
  return SERVER_EVENT_SET.has(name);
}
