import { appendFile, mkdir } from 'node:fs/promises';
import { Server, type Socket } from 'socket.io';
import {
  CLIENT_EVENT_SCHEMAS,
  PROTOCOL_VERSION,
  SERVER_EVENT_SCHEMAS,
  StateBoardSchema,
  isClientEvent,
  readCardExtensions,
  initiativeModeFor,
  coverAcBonus,
  ENCOUNTER_DIFFICULTY_LABELS,
  xpForCr,
  type ClientEventName,
  type ErrorCode,
  type KpMetricsPayload,
  type KpPreviewPromptPayload,
  type Member,
  type MemberRole,
  type Message,
  type OocVisibility,
  type GenericRule,
  type RollResult,
  type ServerEventName,
  type Session,
  type SynopsisConfirmPayload,
  type SynopsisDismissPayload,
  type SystemMsgSubtype,
  SPELL_LEVEL_LABELS,
  SPELL_SLOT_RESOURCE_NAMES,
  spellSlotLevelFor,
  type CombatCastPayload,
} from '@behindveil/shared';
import type { FastifyInstance } from 'fastify';
import { JsonlStore } from '../adapters/storage/jsonl-store.js';
import type { DataLayout } from '../adapters/storage/layout.js';
import type { ParsedRoll } from '../domain/dice/evaluator.js';
import { rollDice } from '../domain/dice/evaluator.js';
import { DiceExpressionError } from '../domain/dice/parser.js';
import { createCsprngRandom } from '../domain/dice/random.js';
import { createDiceAuditor } from '../domain/dice/audit.js';
import { createRuleBook, ruleBookIdOf } from '../domain/rulebook/index.js';
import { createGenericRuleBook } from '../domain/rulebook/generic.js';
import type { RuleBook } from '../domain/rulebook/types.js';
import { DirectiveSuccessTracker } from '../domain/ai-directive/degrade.js';
import type { DirectiveScanEvent } from '../domain/ai-directive/scan.js';
import { runAiTurn, type NarrativeEffectOutcome } from '../domain/ai-directive/loop.js';
import { narrativeGuidanceOf } from '../domain/narrative/input.js';
import type {
  AddMapMarkPayload,
  CombatActionPayload,
  CombatAttackPayload,
  CombatDeathSavePayload,
  CombatKpTurnPayload,
  CombatStabilizePayload,
  MapCreatePayload,
  MapSwitchPayload,
  MapRevealPayload,
  MapTravelPayload,
  MoveTokenPayload,
} from '@behindveil/shared';
import {
  archiveMap,
  ensureMapId,
  hazardAt,
  initiativeAdvanced,
  initMap,
  mapFromLibrary,
  moveToken,
  rebuildTokens,
  resetMovement,
  revealHazard,
  spendHazard,
  syncTokens,
  tokenIdOfPc,
} from '../domain/battlemap/map.js';
import { abilityModifier } from '../domain/dnd2024/progression.js';
import { buildCombatSituation } from '../domain/combat/assessment.js';
import { renderCombatCue, type CombatCue } from '../domain/combat/cue.js';
import { applyDamageRules, critDamageExpr, planAttack } from '../domain/combat/attack.js';
import { conditionsOf } from '../domain/combat/condition-source.js';
import { effectsOf, tickConditionRounds } from '../domain/combat/conditions.js';
import { burningTick, suffocationExhaustionGain } from '../domain/combat/hazards.js';
import { assessEncounter } from '../domain/encounter/assess.js';
import { resolveMobAttack } from '../domain/mob/resolve.js';
import { applyResolvedDamage, resolveAttack } from '../domain/combat/resolve-attack.js';
import { resolveSave } from '../domain/combat/resolve-save.js';
import {
  d20FaceOf,
  resolveDeathSave,
  stabilize,
  stabilizeSucceeds,
  STABILIZE_DC,
} from '../domain/combat/death.js';
import { chooseOption, generateOptions, attacksPerTurnOf } from '../domain/combat/tactics.js';
import { spendTokenAction, spendTokenReaction, slotsOf } from '../domain/combat/action-economy.js';
import {
  beginConcentration,
  breaksPrevious,
  canConcentrate,
  concentrationSaveDc,
  endConcentration,
  resolveConcentrationDamage,
  tickConcentration,
} from '../domain/combat/concentration.js';
import { resolveCast, type CastTargetInput } from '../domain/combat/cast.js';
import { tokensInArea } from '../domain/combat/area.js';
import { bestSlotLevelFor, slotBalanceOf, spellcasterOf } from '../domain/dnd2024/spellcasting.js';
import { findSpell, loadSpellLibrary } from '../domain/dnd2024/spells.js';
import { loadDnd2024Data } from '../domain/dnd2024/library.js';
import {
  armorClassOf,
  attackBonusOf,
  damageExprOf,
  opportunityAttackers,
  weaponOf,
  type OpportunityAttacker,
} from '../domain/battlemap/opportunity.js';
import type { LlmAdapter } from '../domain/llm.js';
import { applyStatePatch, readStateBoard, saveStateBoard } from '../domain/stateboard/board.js';
import { planDamage } from '../domain/stateboard/damage-apply.js';
import {
  narrativePatch,
  resourcePatch,
  sanityLossPatch,
} from '../domain/stateboard/engine-writes.js';
import { createStateBoardRoster } from '../domain/stateboard/roster.js';
import { loadBattleMapPresets, loadModule } from '../domain/module/library.js';
import { appendMessage, readMessagesAfter } from '../domain/session/messages.js';
import { addMember, readMembers, updateMemberRole } from '../domain/session/members.js';
import { generateHostToken } from '../domain/session/ids.js';
import { findByInviteCode, readRoomFile, saveRoomFile } from '../domain/session/rooms.js';
import {
  createSession,
  readSession,
  updateNarrativeProgress,
  updateSynopsis,
} from '../domain/session/sessions.js';
import { dismissProposal, proposeSynopsis } from '../domain/session/synopsis.js';
import { GlobalIndex, indexEntryOf } from '../observability/global-index.js';
import {
  buildPreviewTrace,
  DEFAULT_KP_CARD,
  type RecallContext,
} from '../observability/preview.js';
import { MetricsCollector } from '../observability/metrics.js';
import type {
  ActionKind,
  CombatConditionPayload,
  CombatEndPayload,
  CombatRollInitiativePayload,
  CombatStartPayload,
  CombatSurpriseSide,
  ConditionState,
  BattleMapState,
  DiceRollPayload,
  Monster,
  MsgSendPayload,
  RoomJoinPayload,
  SessionStartPayload,
  StateBoard,
  StatePatch,
  StateUpdatePayload,
  TacticKind,
  TokenState,
  Resource,
} from '@behindveil/shared';

/**
 * Socket.IO 网关（T-M1-03/05/06/07/08 + T-M3-06，TDD §4/§8/§5.4）。
 *
 * - 握手：校验协议版本（不一致拒绝连接）；邀请码/满员校验在 room:join 事件（E-ROOM-01）。
 * - 白名单：onAny 统一分发——非白名单事件或非法 payload 直接断连（TDD §8）。
 * - 主链路：msg:send → 校验 → 限速（10 条/30s/人）→ 每房串行队列（seq 分配 → WAP 落盘 →
 *   投递），保证落盘顺序与 seq 顺序一致（T-M1-05 注记）。
 * - OOC 可见性路由（T-M1-06）：all 走房间广播；host/whisper 走定向投递（绝不全房广播）。
 * - 出站自检：所有投递经 SERVER_EVENT_SCHEMAS 校验后才发出（双向 Zod，TC-FR-02-004）。
 * - KP prompt 预览（T-M2-05，FR-13）：kp:previewPrompt → host only → kp:promptPreview 定向回包。
 * - AI 触发（T-M3-06，D-07）：玩家 IC 自动触发 + ai:invoke 显式触发（每人每轮 1 次，
 *   「轮」= 相邻两次 AI 回合之间的窗口）；AI 回合独立串行队列，不阻塞消息主链路。
 * - AI 回合兜底（2026-10-22 P0）：玩家触发的回合**必以 narration:done 收尾**——整轮零
 *   可见叙事、回合内部错误、AI 未接入三种情形都落一条玩家可见的系统提示（不落空气泡），
 *   绝不出现「发出去的消息石沉大海、界面一直挂着」。
 * - 玩家骰（T-M4-02/03，FR-06/14）：dice:roll → 解析 → 掷骰 → 落审计 → 广播；
 *   暗骰按决议 D-10 仅投递 Host 与掷骰者；非法骰式回 E-DICE-01（行内提示，不广播）。
 * - 状态板写路径（T-M5-06，FR-09）：state:update → 仅 Host → 房间队列内乐观锁校验
 *   （E-ST-01 拒绝并广播最新版）→ 原子落盘 → state:broadcast 全员广播。
 *   状态板内存态按会话懒加载，检定名册（T-M5-04）同步读内存板。
 * - 快照机制（T-M5-07，SDD §5.4）：state:snapshot（Host）→ SnapshotMsg 入流
 *   （WAP 落盘 + 全房广播）；每 N=20 条消息追加提醒 notice，由 Host 确认生成。
 * - 指标埋点（T-M6-03/05，FR-13 / R-01 / R-02，TDD §9）：LLM 调用（耗时 / usage / 失败）
 *   与掷骰（总数 / 暗骰）记入进程内收集器；`kp:metrics`（Host）回本会话实时指标
 *   ——前端不带管理令牌，拿不到 `GET /metrics`，房内只能走这条。
 */

const MSG_RATE_LIMIT = 10;
const MSG_RATE_WINDOW_MS = 30_000;

/** 快照提醒周期（T-M5-07，SDD §5.4：每 N=20 条消息提醒 Host 确认生成快照） */
const SNAPSHOT_REMINDER_EVERY = 20;

/**
 * 危害的 label 识别词（M22 / T-M22-02）。
 *
 * 「燃烧」「窒息」都不在 15 条状态枚举（`CONDITION_IDS`）里——规则书把它们是
 * **危害**而不是状态，所以状态结构里只能用自由文本 `label` 承载。
 * 认 label 是当前唯一可行的口径：加新枚举要改 shared 契约，且会与既有 15 条的
 * 机制表混在一起。代价是 Host 必须把 label 写对（UI 上已有预设文案）。
 */
const BURNING_LABEL = '燃烧';
const SUFFOCATION_LABEL = '窒息';

/**
 * 窒息累积的力竭等级上限（5 级）。
 *
 * 规则书：力竭 6 级即死。但「判死」属于死亡链路（`damageWhileDying` /
 * `isMassiveDamage` 那条线），**不在这里做**——这里只负责把危害累积到 5 级并
 * 在提示里说明 6 级即死的后果，让 Host 决定何时推进到那一步。
 */
const SUFFOCATION_MAX_LEVEL = 5;

/** 突袭方 → 事实文案（M23 / T-M23-03：写进 facts 供 KP prompt 注入） */
const SURPRISE_LABEL: Record<CombatSurpriseSide, string> = {
  none: '无',
  pc: 'PC 方',
  mon: '怪物方',
};

/**
 * 目标令牌的**有效 AC**（T-M20-12 口径）：面板 AC + 掩体加值；全掩体返回 null
 * （不能被直接瞄准——这种目标不该进怪群建议）。
 */
function effectiveAcOf(board: StateBoard, map: BattleMapState, tokenId: string): number | null {
  const token = map.tokens.find((tk) => tk.id === tokenId);
  const coverBonus = coverAcBonus(token?.cover ?? 'none');
  if (coverBonus === null) return null;
  return armorClassOf(board, tokenId) + coverBonus;
}

/** 把 `[3,3,3,1]` 拼成 `3×3 级、1×1 级`（难度提示里的队伍简述） */
function partyLevelsText(levels: readonly number[]): string {
  const counts = new Map<number, number>();
  for (const level of levels) counts.set(level, (counts.get(level) ?? 0) + 1);
  return [...counts.entries()].map(([level, count]) => `${count}×${level} 级`).join('、');
}

/**
 * KP 回合的**事前建议**（M23 / T-M23-04）：难度如何、这轮要不要改用怪群结算表。
 *
 * 边界（重要）：本函数**只产出文本**。它不掷骰、不写状态板、不参与任何裁决——
 * 怪群结算表给的是期望值（估算），拿它当实际伤害落板会绕过「每次伤害必须有
 * CSPRNG 骰值与审计流水」的铁律。是否采用，由 Host 看完这句话自己决定。
 *
 * 健壮性：任何异常都只让**这一条**建议消失，绝不让 KP 回合失败——
 * 建议是锦上添花，不能变成新的失败点。所以两条建议各自 try/catch。
 */
function buildCombatAdvice(input: {
  board: StateBoard;
  map: BattleMapState;
  actor: { attackBonus: number; damageExpr?: string };
  targetTokenId?: string;
}): string[] {
  const notes: string[] = [];
  const aliveMonsters = Object.values(input.board.monsters ?? {}).filter((m) => m.hp.current > 0);

  // ① 当前遭遇难度（预算记账）：队伍等级取 5e 卡，怪物按 CR 聚合计数
  try {
    const partyLevels = Object.values(input.board.pcs)
      .map((pc) => pc.sheet)
      .filter((sheet) => sheet.rulebook === 'dnd5e')
      .map((sheet) => sheet.level ?? 1);
    const byCr = new Map<string, { count: number; name?: string }>();
    for (const monster of aliveMonsters) {
      if (monster.cr === undefined) continue; // CR 缺失不编造，跳过
      const cr = monster.cr.trim();
      if (cr === '') continue;
      const hit = byCr.get(cr);
      if (hit === undefined) {
        byCr.set(cr, { count: 1, name: monster.name });
      } else {
        hit.count += 1;
      }
    }
    if (partyLevels.length > 0 && byCr.size > 0) {
      // 预算参照取「低难度」：实际难度由花费反推（assessEncounter 的口径）
      const assessment = assessEncounter({
        partyLevels,
        difficulty: 'low',
        monsters: [...byCr.entries()].map(([cr, entry]) => ({
          cr,
          count: entry.count,
          ...(entry.name !== undefined ? { name: entry.name } : {}),
        })),
      });
      const monsterText = [...byCr.entries()]
        .map(([cr, entry]) =>
          entry.name === undefined
            ? `${entry.count} 只（CR ${cr}）`
            : `${entry.count} 只${entry.name}`,
        )
        .join('、');
      notes.push(
        `当前遭遇：${partyLevelsText(partyLevels)} vs ${monsterText}` +
          `（${ENCOUNTER_DIFFICULTY_LABELS[assessment.actualDifficulty]}，` +
          `预算 ${assessment.budget} 已用 ${assessment.spent}）`,
      );
    }
  } catch {
    // 难度算不出来就不加这条（KP 回合照常进行）
  }

  // ② 怪群结算建议：同卡存活 ≥ 8 只时，展示「用结算表会命中几次」的期望值
  try {
    const byCard = new Map<string, Monster[]>();
    for (const monster of aliveMonsters) {
      if (monster.cardId === undefined) continue;
      const list = byCard.get(monster.cardId);
      if (list === undefined) byCard.set(monster.cardId, [monster]);
      else list.push(monster);
    }
    const group = [...byCard.values()]
      .filter((list) => list.length >= 8)
      .sort((a, b) => b.length - a.length)[0];
    const sample = group?.[0];
    if (group !== undefined && sample !== undefined) {
      // 打谁：优先这一轮选定的目标，其次地图上第一个活着的 PC（只是建议的举例目标）
      const targetId =
        input.targetTokenId ??
        input.map.tokens.find(
          (tk) => tk.id.startsWith('pc:') && input.board.pcs[tk.id.slice(3)] !== undefined,
        )?.id;
      const ac = targetId === undefined ? null : effectiveAcOf(input.board, input.map, targetId);
      if (ac !== null) {
        const resolved = resolveMobAttack({
          target: ac,
          bonus: Math.trunc(input.actor.attackBonus),
          count: group.length,
          // 建议按通常情况算（优/劣势由 Host 真实掷骰那一次自己选）
          mode: 'normal',
          ...(input.actor.damageExpr !== undefined ? { damageExpr: input.actor.damageExpr } : {}),
        });
        const bonusText =
          resolved.count > 0 && input.actor.attackBonus >= 0
            ? `+${Math.trunc(input.actor.attackBonus)}`
            : `${Math.trunc(input.actor.attackBonus)}`;
        notes.push(
          `场上同种${sample.name} ${group.length} 只，建议用怪群结算表` +
            `（POST /combat/mob/resolve）替代逐只掷骰：${group.length} 只（${bonusText}）` +
            `打 AC ${ac} → 需要 ${resolved.requiredRoll}，预计命中 ${resolved.successes}/${resolved.count}`,
        );
      }
    }
  } catch {
    // 怪群建议算不出来就不加这条
  }

  return notes;
}

/**
 * 战术候选 kind → 行动经济的动作 kind（T-M20-05）。
 *
 * 规则书「一回合一个动作」：需要动作的候选先把槽位扣掉，扣不动就整轮作废。
 * 不消耗动作的候选（approach/hold）返回 null。flee 本质是「双移动」按 dash 计。
 */
function actionKindOfOption(kind: TacticKind): ActionKind | null {
  switch (kind) {
    case 'attack-melee':
    case 'attack-ranged':
      return 'attack';
    case 'dash':
    case 'flee':
      return 'dash';
    case 'disengage':
      return 'disengage';
    case 'dodge':
      return 'dodge';
    case 'parley':
      return 'influence';
    default:
      return null;
  }
}

/**
 * 会话规则书（T-M7-04）：按会话落盘的规则书标识装配（缺省 coc7，v1 存量数据无该字段）。
 * coc7/dnd5e 无状态随用随建；generic 的编译闭包按配置缓存，配置快照来自会话记录
 * （开团时自 KP 卡冻结，v3 FR-40）。
 */
function sessionRuleBook(session: Session | null): RuleBook {
  return createRuleBook(ruleBookIdOf(session?.rulebook), {
    nat20Rule: session?.settings.nat20Rule,
    genericRule: session?.genericRule,
  });
}

export interface GatewayDeps {
  layout: DataLayout;
  /** 启动恢复出的各会话 lastSeq：新消息 seq 从这里续（T-M0-04 → T-M1-05） */
  initialSeqs: Map<string, number>;
  /** LLM 适配器（装配根按配置产出；缺省/失败为 undefined → AI 触发不生效） */
  llm?: LlmAdapter;
  /** ChatRequest 参数（model/maxTokens 来自 config，temperature 装配侧定） */
  chat?: { model: string; temperature: number; maxTokens: number };
  /**
   * 开团后是否自动排一轮 AI 让 KP 说开场白（M24）。缺省 `true`。
   *
   * 关掉的两种正当用途：
   * 1. **需要精确回合计数的测试**：开场那轮会消耗 mock 脚本的第一步，
   *    让「玩家发言 → 一个 AI 回合」这类断言的时序前提失效（与它们已有的
   *    `ai: false` 测「AI 未接入」同一手法，是显式声明前提而非绕过）。
   * 2. **Host 想自己开场**：完全手动主持的桌不需要 AI 抢第一句。
   */
  openingNarration?: boolean;
  /**
   * 进程内指标收集器（T-M6-03）：装配根传入以与 `GET /metrics` 共用同一实例；
   * 缺省时网关自建一个（房内 `kp:metrics` 仍可用，只是不进全局端点）。
   */
  metrics?: MetricsCollector;
  /**
   * 向量召回上下文（v3 T-M11-03，FR-33）：llm.embedding 配置且装配成功才有。
   * 缺省 = 向量召回关闭（S3.5 跳过，行为与 v2.0 逐字节一致）。
   */
  recall?: RecallContext;
  /**
   * 跨房间全局消息索引（v3 T-M11-05，FR-34）：消息落盘同批追加一份索引行。
   * 注入口供测试对拍；缺省网关自建（写 `data/index/global.jsonl`）。
   * 传 false 显式关闭（索引是纯增益，关闭不影响任何主链路行为）。
   */
  globalIndex?: GlobalIndex | false;
}

export interface GatewayHandle {
  close(): Promise<void>;
  /**
   * 指令协议全程累计统计（T-M3-07，R-01）。汇总所有会话 tracker 的累计口径，
   * 供 50 轮回归（TC-FR-05-011）与后续 /metrics 取用；滑动窗口仍在各自 tracker 内。
   */
  directiveStats(): { attempts: number; successes: number; rate: number };
  /** Host 转让（T-M8-06，FR-26）：REST 管理面路由经此进入网关（在线状态/presence 在网关内存态） */
  transferHost(
    roomId: string,
    hostToken: string,
    toMemberId: string,
  ): Promise<{ ok: true; memberId: string } | { ok: false; code: ErrorCode; message: string }>;
  /** 副 Host 设置（memberId=null 为撤销） */
  setCoHost(
    roomId: string,
    hostToken: string,
    memberId: string | null,
  ): Promise<{ ok: true } | { ok: false; code: ErrorCode; message: string }>;
}

interface Presence {
  roomId: string;
  memberId: string;
  name: string;
  role: MemberRole;
}

type Ack = ((result: unknown) => void) | undefined;

interface JoinAck {
  ok: boolean;
  roomId?: string;
  memberId?: string;
  role?: MemberRole;
  activeSessionId?: string | null;
  lastSeq?: number;
  /** 提案增量（openapi 未列）：进房即带回名册 */
  members?: Member[];
  code?: ErrorCode;
  message?: string;
}

/** 串行队列内构造的待持久化消息（seq/ts/sessionId 由队列统一分配） */
type AppendableMessage =
  | { type: 'ic'; senderId: string; content: string }
  | {
      type: 'ooc';
      senderId: string;
      content: string;
      visibility: OocVisibility;
      targetId?: string;
    }
  | { type: 'system'; subtype: SystemMsgSubtype; content: string }
  | { type: 'dice'; roll: RollResult; hidden: boolean; senderId?: string }
  | { type: 'narration'; content: string }
  | { type: 'state_snapshot'; stateBoard: StateBoard };

/** 投递范围：room=全房广播；custom=定向 socket 列表（host/whisper 收窄场景） */
type Routing = { mode: 'room' } | { mode: 'custom'; socketIds: Iterable<string> };

export function attachGateway(app: FastifyInstance, deps: GatewayDeps): GatewayHandle {
  const { layout } = deps;
  const io = new Server(app.server);

  const presence = new Map<string, Presence>();
  const roomMembers = new Map<string, Set<string>>();
  const roomHostSockets = new Map<string, Set<string>>();
  const memberSockets = new Map<string, Set<string>>();
  const seqCounters = new Map<string, number>(deps.initialSeqs);
  const roomQueues = new Map<string, Promise<unknown>>();
  /** AI 回合独立串行队列（D-07：AI 忙时排队串行，不阻塞消息主链路） */
  const aiQueues = new Map<string, Promise<unknown>>();
  /** 「轮」计数（D-07）：每完成一个 AI 回合 +1；ai:invoke 配额按轮判定 */
  const aiRounds = new Map<string, number>();
  /** 成员最近一次 ai:invoke 所在轮（同一轮再次调用被限流，TC-FR-05-010） */
  const memberInvokeRound = new Map<string, Map<string, number>>();
  /** R-01 滑动窗口（T-M3-05）：挂在会话上，跨 AI 回合累计 */
  const trackers = new Map<string, DirectiveSuccessTracker>();
  const sendWindows = new Map<string, number[]>();
  const jsonlStores = new Map<string, JsonlStore>();
  /**
   * 状态板内存态（T-M5-06）：key = sessionId，首次访问从 state.json 懒加载，
   * 写路径在房间队列内同步维护。检定名册（createStateBoardRoster）按会话读此板，
   * PcRoster 端口保持同步签名。
   */
  const stateBoards = new Map<string, StateBoard>();
  /**
   * 叙事状态写入前的快照（M14 / 决议 2「Host 一键回滚」）：key = sessionId。
   * 每次 KP 通过 `narrative` op 落板前存上一版板与进度，Host 可回滚到最近一次。
   * 只留最近 20 次，内存态（重启即失——回滚是操作级撤销，不是存档版本历史）。
   */
  const narrativeSnapshots = new Map<
    string,
    Array<{
      board: StateBoard;
      progress: import('@behindveil/shared').NarrativeProgress | undefined;
    }>
  >();
  /** 骰子审计流水（T-M4-01）：所有掷骰先落审计再广播 */
  const auditor = createDiceAuditor(layout);
  const random = createCsprngRandom();
  /** 指标收集器（T-M6-03）：与装配根共用实例，缺省自建（见 GatewayDeps.metrics） */
  const metrics = deps.metrics ?? new MetricsCollector();
  /** 跨房间全局索引（T-M11-05，FR-34）：false = 显式关闭 */
  const globalIndex =
    deps.globalIndex === false
      ? null
      : (deps.globalIndex ?? new GlobalIndex(layout.globalIndexFile));

  app.addHook('onClose', async () => {
    io.disconnectSockets(true);
    io.removeAllListeners();
    // 索引句柄**不在关服时主动关闭**：关服瞬间可能有在途的 append 正握着它，
    // 主动 close 会让那次追加抛「file closed」并刷一行无意义的告警。
    // 索引是追加型派生数据（损坏可重建），句柄交给进程退出时回收即可。
  });

  // 握手第一关：协议版本（AsyncAPI「握手三校验」之一；邀请码/满员在 room:join 事件校验）
  io.use((socket, next) => {
    const protocol = socket.handshake.auth?.['protocol'];
    if (protocol !== PROTOCOL_VERSION) {
      next(new Error(`protocol-mismatch: 服务端 ${PROTOCOL_VERSION}`));
      return;
    }
    next();
  });

  io.on('connection', (socket) => {
    socket.onAny((event: string, ...args: unknown[]) => {
      // 非白名单事件断连（防伪造事件注入）
      if (!isClientEvent(event)) {
        socket.disconnect(true);
        return;
      }
      const schema = CLIENT_EVENT_SCHEMAS[event as ClientEventName];
      const parsed = schema.safeParse(args[0]);
      if (!parsed.success) {
        // 非法 payload 断连（TDD §8），不回业务错误
        socket.disconnect(true);
        return;
      }
      const ack = typeof args[1] === 'function' ? (args[1] as Ack) : undefined;
      void dispatch(socket, event as ClientEventName, parsed.data, ack).catch((err: unknown) => {
        console.error(`[gateway] 处理 ${event} 失败：`, err);
        // TC-FR-02-001 故障变体：写盘失败等内部错误 → 该消息不广播（落盘后才广播），
        // 并回业务错误让客户端可感知（2026-09-25 拍板：新增 E-SRV-01）
        emitError(socket, 'E-SRV-01', '服务器开小差了，请稍后重试');
      });
    });

    socket.on('disconnect', () => {
      void handleDisconnect(socket).catch((err: unknown) => {
        console.error('[gateway] 断开清理失败：', err);
      });
    });
  });

  async function dispatch(
    socket: Socket,
    event: ClientEventName,
    payload: unknown,
    ack: Ack,
  ): Promise<void> {
    switch (event) {
      case 'room:join':
        await handleJoin(socket, payload as RoomJoinPayload, ack);
        return;
      case 'msg:send':
        await handleMsgSend(socket, payload as MsgSendPayload);
        return;
      case 'session:start':
        await handleSessionStart(socket, payload as SessionStartPayload, ack);
        return;
      case 'kp:previewPrompt':
        await handlePreviewPrompt(socket, payload as KpPreviewPromptPayload);
        return;
      case 'kp:metrics':
        await handleMetrics(socket, payload as KpMetricsPayload);
        return;
      case 'ai:invoke':
        await handleAiInvoke(socket);
        return;
      case 'dice:roll':
        await handleDiceRoll(socket, payload as DiceRollPayload);
        return;
      case 'state:update':
        await handleStateUpdate(socket, payload as StateUpdatePayload);
        return;
      case 'state:snapshot':
        await handleStateSnapshot(socket);
        return;
      case 'narrative:revert':
        await handleNarrativeRevert(socket);
        return;
      case 'map:create':
        await handleMapCreate(socket, payload as MapCreatePayload, ack);
        return;
      case 'map:move':
        await handleMapMove(socket, payload as MoveTokenPayload, ack);
        return;
      case 'map:reveal':
        await handleMapReveal(socket, payload as MapRevealPayload, ack);
        return;
      case 'map:travel':
        await handleMapTravel(socket, payload as MapTravelPayload, ack);
        return;
      case 'map:add-mark':
        await handleMapAddMark(socket, payload as AddMapMarkPayload, ack);
        return;
      case 'map:switch':
        await handleMapSwitch(socket, payload as MapSwitchPayload, ack);
        return;
      case 'combat:kp-turn':
        await handleCombatKpTurn(socket, payload as CombatKpTurnPayload, ack);
        return;
      case 'combat:death-save':
        await handleCombatDeathSave(socket, payload as CombatDeathSavePayload, ack);
        return;
      case 'combat:action':
        await handleCombatAction(socket, payload as CombatActionPayload, ack);
        return;
      case 'combat:attack':
        await handleCombatAttack(socket, payload as CombatAttackPayload, ack);
        return;
      case 'combat:cast':
        await handleCombatCast(socket, payload as CombatCastPayload, ack);
        return;
      case 'combat:stabilize':
        await handleCombatStabilize(socket, payload as CombatStabilizePayload, ack);
        return;
      case 'combat:condition':
        await handleCombatCondition(socket, payload as CombatConditionPayload, ack);
        return;
      case 'combat:start':
        await handleCombatStart(socket, payload as CombatStartPayload, ack);
        return;
      case 'combat:end':
        await handleCombatEnd(socket, payload as CombatEndPayload, ack);
        return;
      case 'combat:roll-initiative':
        await handleCombatRollInitiative(socket, payload as CombatRollInitiativePayload, ack);
        return;
      case 'synopsis:confirm':
        await handleSynopsisConfirm(socket, payload as SynopsisConfirmPayload, ack);
        return;
      case 'synopsis:dismiss':
        await handleSynopsisDismiss(socket, payload as SynopsisDismissPayload, ack);
        return;
      default:
        return;
    }
  }

  function emitChecked(
    emitter: { emit(event: string, ...args: unknown[]): unknown },
    event: ServerEventName,
    payload: unknown,
  ): void {
    const parsed = SERVER_EVENT_SCHEMAS[event].safeParse(payload);
    if (!parsed.success) {
      console.error(`[gateway] 出站 payload 未通过 Schema 自检（${event}），已拦截`);
      return;
    }
    emitter.emit(event, parsed.data);
  }

  function emitError(
    emitter: { emit(event: string, ...args: unknown[]): unknown },
    code: ErrorCode,
    message: string,
  ): void {
    emitChecked(emitter, 'error:app', { code, message });
  }

  /**
   * 房间状态快照推送（room:sync，2026-10-07 GUI 真人调试修复）：成员进离/开团等
   * 房间级变更此前只以 system 消息入流，已连接客户端的成员栏与「尚未开团」态
   * 不随之刷新。join / leave / session:start / Host 转让四个生命周期点调用，
   * 客户端以 payload 为准整体覆盖成员栏与活跃会话。
   */
  async function emitRoomSync(roomId: string): Promise<void> {
    const [room, members] = await Promise.all([
      readRoomFile(layout, roomId),
      readMembers(layout, roomId),
    ]);
    emitChecked(io.to(`room:${roomId}`), 'room:sync', {
      members,
      activeSessionId: room?.activeSessionId ?? null,
    });
  }

  function enqueue<T>(roomId: string, task: () => Promise<T>): Promise<T> {
    const previous = roomQueues.get(roomId) ?? Promise.resolve();
    const next = previous.then(task, task); // 前序失败不阻塞后续消息
    roomQueues.set(
      roomId,
      next.catch(() => undefined),
    );
    return next;
  }

  /** AI 回合串行队列（与消息队列分离：LLM 生成期间玩家消息照常收发，D-07） */
  function enqueueAi(roomId: string, task: () => Promise<void>): Promise<void> {
    const previous = aiQueues.get(roomId) ?? Promise.resolve();
    const next = previous.then(task, task);
    aiQueues.set(
      roomId,
      next.catch(() => undefined),
    );
    return next;
  }

  function storeFor(roomId: string, sessionId: string): JsonlStore {
    const key = `${roomId}:${sessionId}`;
    let store = jsonlStores.get(key);
    if (!store) {
      store = new JsonlStore(layout.messagesFile(roomId, sessionId));
      jsonlStores.set(key, store);
    }
    return store;
  }

  /** 状态板内存态懒加载（T-M5-06）；须在房间队列内调用以与写路径串行 */
  /**
   * 取状态板（写路径用）：**每次都从盘上读**。
   *
   * 2026-10-29 修复：这里原本优先用内存缓存，但 HTTP 管理面（放怪物、载入角色卡）
   * 直接写盘、不经过网关，缓存会落后于盘——实测表现为「放完怪物地图上没有棋子」
   * （地图层按缓存里的 monsters 同步令牌，看不到磁盘上新加的怪物）。
   *
   * 状态板是小 JSON，读盘成本远低于「缓存与磁盘不一致」的代价；写完成后照旧
   * 回填 stateBoards，供只读路径（getBoard）使用。
   */
  async function boardFor(roomId: string, sessionId: string): Promise<StateBoard> {
    const board = await readStateBoard(layout, roomId, sessionId);
    stateBoards.set(sessionId, board);
    return board;
  }

  /**
   * 落板助手（T-M20-02）：把「乐观锁 → 内存态 → 原子落盘 → 全员广播」收敛成一处。
   * 原先四个伤害/治疗源（KP 回合、借机、陷阱、AI 指令）各自抄了一遍这段。
   *
   * 成功返回新板；版本冲突（E-ST-01）时广播最新板并返回 null——**不吞掉失败信号**，
   * 由调用方决定是否额外告警（AI 指令那处冲突时要 alert 副 Host）。
   */
  async function commitBoard(
    roomId: string,
    sessionId: string,
    board: StateBoard,
    patch: StatePatch,
  ): Promise<StateBoard | null> {
    const lock = applyStatePatch(board, patch, board.version);
    if (!lock.ok) {
      emitChecked(io.to(`room:${roomId}`), 'state:broadcast', { stateBoard: lock.current });
      return null;
    }
    stateBoards.set(sessionId, lock.next);
    await saveStateBoard(layout, roomId, sessionId, lock.next);
    emitChecked(io.to(`room:${roomId}`), 'state:broadcast', { stateBoard: lock.next });
    return lock.next;
  }

  function buildMessage(sessionId: string, appendable: AppendableMessage, seq: number): Message {
    const ts = new Date().toISOString();
    const base = { seq, ts, sessionId };
    switch (appendable.type) {
      case 'ic':
        return { ...base, type: 'ic', senderId: appendable.senderId, content: appendable.content };
      case 'ooc':
        return {
          ...base,
          type: 'ooc',
          senderId: appendable.senderId,
          content: appendable.content,
          visibility: appendable.visibility,
          ...(appendable.targetId ? { targetId: appendable.targetId } : {}),
        };
      case 'system':
        return {
          ...base,
          type: 'system',
          subtype: appendable.subtype,
          content: appendable.content,
        };
      case 'dice':
        return {
          ...base,
          type: 'dice',
          roll: appendable.roll,
          hidden: appendable.hidden,
          ...(appendable.senderId ? { senderId: appendable.senderId } : {}),
        };
      case 'narration':
        return { ...base, type: 'narration', streaming: false, content: appendable.content };
      case 'state_snapshot':
        return { ...base, type: 'state_snapshot', stateBoard: appendable.stateBoard };
    }
  }

  /** 在串行队列内：分配 seq → WAP 落盘 → 按路由投递（T-M1-05 主链路）；缺省全房广播。返回落盘 seq */
  async function persistAndDeliver(
    roomId: string,
    sessionId: string,
    appendable: AppendableMessage,
    routing: Routing = { mode: 'room' },
  ): Promise<number> {
    const seq = (seqCounters.get(sessionId) ?? 0) + 1;
    const message = buildMessage(sessionId, appendable, seq);
    await appendMessage(layout, roomId, sessionId, message, storeFor(roomId, sessionId));
    seqCounters.set(sessionId, seq);

    // 全局索引同批追加（FR-34）：与消息落盘同一队列操作，零新增写路径。
    // 索引是纯增益（损坏可 aidle-reindex 重建），失败只告警、绝不阻断主链路。
    if (globalIndex) {
      try {
        await globalIndex.append(indexEntryOf(roomId, sessionId, message));
      } catch (err) {
        console.warn(
          `[gateway] 全局索引追加失败（可用 aidle-reindex 重建）：${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    const payload = { msg: message };
    if (routing.mode === 'room') {
      emitChecked(io.to(`room:${roomId}`), 'msg:broadcast', payload);
    } else {
      for (const socketId of routing.socketIds) {
        emitChecked(io.to(socketId), 'msg:broadcast', payload);
      }
    }

    // 快照提醒（T-M5-07，TC-FR-09-005）：每 N=20 条消息追加一条 notice。
    // 提醒自身占 seq=N+1（N%20=0 时 N+1 不再命中周期），无连锁递归。
    if (seq % SNAPSHOT_REMINDER_EVERY === 0) {
      await persistAndDeliver(roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        content: `本会话已达 ${seq} 条消息，KP 可确认生成状态板快照（state:snapshot）`,
      });
    }
    return seq;
  }

  async function handleJoin(socket: Socket, data: RoomJoinPayload, ack: Ack): Promise<void> {
    const respond = (result: JoinAck): void => ack?.(result);

    const roomFile = await findByInviteCode(layout, data.inviteCode);
    if (!roomFile) {
      emitError(socket, 'E-ROOM-01', '邀请码无效');
      respond({ ok: false, code: 'E-ROOM-01', message: '邀请码无效' });
      return;
    }

    const onlineIds = roomMembers.get(roomFile.id) ?? new Set<string>();
    if (onlineIds.size >= roomFile.memberLimit && !onlineIds.has(data.memberId ?? '')) {
      emitError(socket, 'E-ROOM-01', '房间已满');
      respond({ ok: false, code: 'E-ROOM-01', message: '房间已满' });
      return;
    }

    // 开放问题①默认方案：建房者以 hostToken 证明 Host 身份（D-02：Host 不可申请）。
    // T-M8-06 转让后（hostAuth='member'）：Host 身份锚定 members.json 角色标记，
    // 凭 memberId 恢复（memberId 与 hostToken 同为客户端持有凭据，泄露面等价；旧 token 已轮换失效）。
    let member: Member | null = data.memberId
      ? await findExistingMember(roomFile.id, data.memberId)
      : null;
    const tokenHost = data.hostToken !== undefined && data.hostToken === roomFile.hostToken;
    const memberHost = roomFile.hostAuth === 'member' && member?.role === 'host';
    const role: MemberRole = tokenHost || memberHost ? 'host' : data.wantRole;

    if (member && member.role === 'host' && role !== 'host') {
      // Host 身份重连必须出示 hostToken，防止凭 memberId 冒领（hostAuth='token' 口径不变）
      member = null;
    }
    if (!member) {
      member = await addMember(layout, roomFile.id, { name: data.name, role });
    }

    presence.set(socket.id, {
      roomId: roomFile.id,
      memberId: member.id,
      name: member.name,
      role,
    });
    onlineIds.add(member.id);
    roomMembers.set(roomFile.id, onlineIds);
    const sockets = memberSockets.get(member.id) ?? new Set<string>();
    sockets.add(socket.id);
    memberSockets.set(member.id, sockets);
    if (role === 'host') {
      const hosts = roomHostSockets.get(roomFile.id) ?? new Set<string>();
      hosts.add(socket.id);
      roomHostSockets.set(roomFile.id, hosts);
    }
    socket.join(`room:${roomFile.id}`);

    const activeSessionId = roomFile.activeSessionId;
    const lastSeq = activeSessionId ? (seqCounters.get(activeSessionId) ?? 0) : 0;

    if (activeSessionId) {
      const name = member.name;
      await enqueue(roomFile.id, () =>
        persistAndDeliver(roomFile.id, activeSessionId, {
          type: 'system',
          subtype: 'join',
          content: `${name} 加入了房间`,
        }),
      );
    }

    respond({
      ok: true,
      roomId: roomFile.id,
      memberId: member.id,
      role,
      activeSessionId,
      lastSeq,
      // 提案增量（openapi 未列）：进房即带回名册，供前端成员栏渲染
      members: await readMembers(layout, roomFile.id),
    });

    // 房间状态推送（room:sync）：名册变更必须到达**已在线**的客户端——
    // join ack 只覆盖新进者，此前后进成员对先在线者不可见（成员栏/声明 PC 下拉全滞留）
    await emitRoomSync(roomFile.id);

    // 断线补发（T-M1-08）：seq > lastSeq 的消息按升序回放给本连接
    if (data.lastSeq !== undefined && activeSessionId) {
      // 补发按本连接身份过滤（FR-14 / D-10）：不给旁人补暗骰与密语
      const missed = await readMessagesAfter(
        layout,
        roomFile.id,
        activeSessionId,
        data.lastSeq,
        { memberId: member.id, role },
        storeFor(roomFile.id, activeSessionId),
      );
      for (const message of missed) emitChecked(socket, 'msg:broadcast', { msg: message });
    }
  }

  async function findExistingMember(roomId: string, memberId: string): Promise<Member | null> {
    const members = await readMembers(layout, roomId);
    return members.find((m) => m.id === memberId) ?? null;
  }

  async function handleMsgSend(socket: Socket, data: MsgSendPayload): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      emitError(socket, 'E-ROOM-01', '尚未加入房间');
      return;
    }
    if (me.role === 'observer') {
      // TDD §4.1：msg:send 权限 player+；观察者 v1 不可发言（错误码语义待评审细化）
      emitError(socket, 'E-ROOM-01', '观察者视角不能发言');
      return;
    }

    // 限速：10 条 / 30 秒 / 人，滑动窗口
    const now = Date.now();
    const window = (sendWindows.get(me.memberId) ?? []).filter((t) => now - t < MSG_RATE_WINDOW_MS);
    if (window.length >= MSG_RATE_LIMIT) {
      emitError(socket, 'E-ROOM-01', '发送太频繁，请稍后再试');
      sendWindows.set(me.memberId, window);
      return;
    }
    window.push(now);
    sendWindows.set(me.memberId, window);

    const room = await readRoomFile(layout, me.roomId);
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      emitError(socket, 'E-ROOM-01', '尚未开团，暂不能发言');
      return;
    }

    // OOC 可见性路由（T-M1-06）：收窄场景绝不走全房广播
    let routing: Routing = { mode: 'room' };
    let appendable: AppendableMessage;
    if (data.type === 'ic') {
      appendable = { type: 'ic', senderId: me.memberId, content: data.content };
    } else if (data.targetId) {
      const recipients = new Set<string>([
        ...(memberSockets.get(data.targetId) ?? []),
        ...(roomHostSockets.get(me.roomId) ?? []),
        ...(memberSockets.get(me.memberId) ?? []),
      ]);
      routing = { mode: 'custom', socketIds: recipients };
      appendable = {
        type: 'ooc',
        senderId: me.memberId,
        content: data.content,
        visibility: 'whisper',
        targetId: data.targetId,
      };
    } else if (data.visibility === 'host') {
      const recipients = new Set<string>([
        ...(roomHostSockets.get(me.roomId) ?? []),
        ...(memberSockets.get(me.memberId) ?? []),
      ]);
      routing = { mode: 'custom', socketIds: recipients };
      appendable = {
        type: 'ooc',
        senderId: me.memberId,
        content: data.content,
        visibility: 'host',
      };
    } else {
      appendable = {
        type: 'ooc',
        senderId: me.memberId,
        content: data.content,
        visibility: 'all',
      };
    }

    const seq = await enqueue(me.roomId, () =>
      persistAndDeliver(me.roomId, sessionId, appendable, routing),
    );
    // AI 自动触发（D-07）：仅 IC 消息触发，OOC 不触发。
    // LLM 未装配时同样走 scheduleAiTurn——由它回一条玩家可见的「AI 未接入」提示，
    // 不能沉默（2026-10-22 P0：发出去的消息不许石沉大海）。
    if (data.type === 'ic') {
      scheduleAiTurn(me.roomId, sessionId, seq);
    }
  }

  async function handleSessionStart(
    socket: Socket,
    data: SessionStartPayload,
    ack: Ack,
  ): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      emitError(socket, 'E-ROOM-01', '尚未加入房间');
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    if (me.role !== 'host') {
      emitError(socket, 'E-ROOM-01', '仅 Host 可开团');
      ack?.({ ok: false, code: 'E-ROOM-01', message: '仅 Host 可开团' });
      return;
    }
    // 模组校验（T-M5-05，TC-FR-10-001）：manifest + 三件套不通过即拒绝开团（E-MOD-01），
    // init-state 随 createSession 合入状态板初始值（TC-FR-10-003）
    const loaded = await loadModule(layout, data.moduleId);
    if (!loaded.ok) {
      emitError(socket, 'E-MOD-01', `模组无法装载：${loaded.message}`);
      ack?.({ ok: false, code: 'E-MOD-01', message: `模组无法装载：${loaded.message}` });
      return;
    }
    // 规则书选择（T-M7-04，设计 v2 §5.1）：KP 卡 rulebook 优先，回退 manifest，缺省 coc7
    const extensions = readCardExtensions(loaded.module.kpCard);
    const rulebook = ruleBookIdOf(extensions.rulebook ?? loaded.module.manifest.rulebook);
    // generic 配置（v3 FR-40 / ADR-3-08）：自 KP 卡取，装载时编译校验——
    // 坏配置（骰式不合法 / when 文法外）开团即拒 E-MOD-01，不带病进会话
    let genericRule: GenericRule | undefined;
    if (rulebook === 'generic') {
      if (!extensions.genericRule) {
        const message = 'KP 卡 rulebook 为 generic 但缺 genericRule 配置';
        emitError(socket, 'E-MOD-01', `模组无法装载：${message}`);
        ack?.({ ok: false, code: 'E-MOD-01', message: `模组无法装载：${message}` });
        return;
      }
      try {
        createGenericRuleBook(extensions.genericRule);
      } catch (err) {
        const message = err instanceof RangeError ? err.message : String(err);
        emitError(socket, 'E-MOD-01', `模组无法装载：${message}`);
        ack?.({ ok: false, code: 'E-MOD-01', message: `模组无法装载：${message}` });
        return;
      }
      genericRule = extensions.genericRule;
    }
    // 一房一规则书：本房已有活跃会话且规则书不同 → 拒绝开团（防混合态）
    const room = await readRoomFile(layout, me.roomId);
    const current = room?.activeSessionId
      ? await readSession(layout, me.roomId, room.activeSessionId)
      : null;
    if (current && current.endedAt === null && ruleBookIdOf(current.rulebook) !== rulebook) {
      const message = `本房当前会话使用 ${ruleBookIdOf(current.rulebook)} 规则，无法切换为 ${rulebook}（一房一规则书）`;
      emitError(socket, 'E-MOD-01', message);
      ack?.({ ok: false, code: 'E-MOD-01', message });
      return;
    }

    const session = await createSession(layout, me.roomId, {
      moduleId: data.moduleId,
      // M14（T-M14-03）：模组带叙事引导时，未显式设置就默认开启——
      // 否则每个玩家都得手填一个开关才能用上幕结构，实际等价于没做。
      // 显式 false 仍然尊重（可关断红线：关掉即回 v3.0 行为）。
      settings: {
        ...data.settings,
        ...(extensions.narrative !== undefined && data.settings.narrativeGuidance === undefined
          ? { narrativeGuidance: true }
          : {}),
      },
      initState: loaded.module.initState,
      rulebook,
      genericRule,
    });
    seqCounters.set(session.id, 0);
    await enqueue(me.roomId, () =>
      persistAndDeliver(me.roomId, session.id, {
        type: 'system',
        subtype: 'notice',
        content: `会话已开始（${data.moduleId}）`,
      }),
    );
    // room:sync：已在线客户端的「尚未开团」态与状态板有效性必须随开团刷新——
    // system 消息不承载会话状态，玩家端此前只能刷新重进才能解锁输入
    await emitRoomSync(me.roomId);
    ack?.({ ok: true, session });

    /**
     * 开场白（M24 修复）：开团后主动排一轮 AI，让 KP 把第一幕说出来。
     *
     * 为什么必须在这里做：此前 `handleSessionStart` 只写了一条「会话已开始」的
     * system 通知就结束了——**没有任何地方触发 AI 回合**。前端那句「KP 正在酝酿开场」
     * 等的是一个永远不会来的消息，玩家开团后面对一片空白，只能自己先发言才把 KP 叫醒。
     *
     * 位置在 ack 之后：开场白可能要几秒，不能把开团响应卡在 LLM 上。
     * `alwaysFinish: true`：开场白是 KP 主动要说的话，即便模型回空也要给
     * `narration:done` 收尾信号，否则等 done 的客户端会永久挂住（2026-10-08 的教训）。
     *
     * **只在 AI 已接入时排**：没配 LLM 的桌面跑团是「Host 全程口头主持」的用法，
     * 开团就弹一条「AI 未接入」的 system 通知纯属噪音，还会把消息流的 seq 打乱
     * （既有测试正是按 seq 顺序断言的）。
     */
    if (deps.llm !== undefined && deps.chat !== undefined && deps.openingNarration !== false) {
      scheduleAiTurn(me.roomId, session.id, seqCounters.get(session.id) ?? 0, {
        alwaysFinish: true,
      });
    }
  }

  /**
   * 掷骰落账（T-M4-01/02）：先写审计流水（WAP 同侧，record 返回即已 fsync），
   * 再交给消息主链路广播——无审计号的骰子进不了消息流（出站 Schema 自检会拦下）。
   */
  async function recordDice(
    roomId: string,
    sessionId: string,
    roll: ParsedRoll,
    meta: { hidden: boolean; senderId?: string },
  ): Promise<RollResult> {
    // 指标埋点（T-M6-03）：玩家骰与 AI 检定骰共用本入口，一次记全（暗骰单独计数）
    metrics.recordDice(sessionId, meta.hidden);
    const audit = await auditor.record({
      roomId,
      sessionId,
      actor: meta.senderId ?? null,
      hidden: meta.hidden,
      expr: roll.expr,
      rolls: roll.rolls,
      kept: roll.kept,
      total: roll.total,
      check: roll.check,
    });
    return {
      expr: roll.expr,
      rolls: roll.rolls,
      kept: roll.kept,
      total: roll.total,
      ...(roll.check ? { check: roll.check } : {}),
      audit,
    };
  }

  /**
   * 玩家骰（T-M4-02/03，FR-06/14）：dice:roll → 解析 → 掷骰 → 落审计 → 广播。
   * 暗骰按决议 D-10 只投 Host 与掷骰者本人；非法骰式回 E-DICE-01 行内提示
   * （不广播、不占 seq、不进审计——压根没掷出骰子）。
   */
  async function handleDiceRoll(socket: Socket, data: DiceRollPayload): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      emitError(socket, 'E-ROOM-01', '尚未加入房间');
      return;
    }
    if (me.role === 'observer') {
      emitError(socket, 'E-ROOM-01', '旁观视角不能掷骰');
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      emitError(socket, 'E-ROOM-01', '尚未开团，暂不能掷骰');
      return;
    }

    // 规则书与默认判定种类随会话走（T-M7-04）：5e 房的手掷骰按属性检定判定
    const session = await readSession(layout, me.roomId, sessionId);
    const rulebook = sessionRuleBook(session);

    let roll: ParsedRoll;
    try {
      roll = rollDice(data.expr, { random, rulebook, kind: rulebook.defaultKind });
    } catch (err) {
      if (err instanceof DiceExpressionError) {
        emitError(socket, 'E-DICE-01', `${err.message}。${err.help}`);
        return;
      }
      throw err;
    }

    const hidden = data.hidden === true;
    // 暗骰收窄投递：Host + 掷骰者本人（D-10）
    const routing: Routing = hidden
      ? {
          mode: 'custom',
          socketIds: new Set<string>([
            ...(roomHostSockets.get(me.roomId) ?? []),
            ...(memberSockets.get(me.memberId) ?? []),
          ]),
        }
      : { mode: 'room' };

    await enqueue(me.roomId, async () => {
      const diceRoll = await recordDice(me.roomId, sessionId, roll, {
        hidden,
        senderId: me.memberId,
      });
      await persistAndDeliver(
        me.roomId,
        sessionId,
        { type: 'dice', roll: diceRoll, hidden, senderId: me.memberId },
        routing,
      );
    });
  }

  /**
   * 状态板写路径（T-M5-06，TDD §5.5，TC-FR-09-001~003）：仅 Host 可写（引擎写路径走
   * engine-writes，不经 socket）；整个「校验 → 乐观锁 → 落盘 → 广播」在房间串行队列内，
   * 与消息主链路同一把队（读改写并发安全）。expectedVersion 过期 → E-ST-01 拒绝 +
   * 广播当前最新版，让发起者与全员对齐后再重试。
   */
  async function handleStateUpdate(socket: Socket, data: StateUpdatePayload): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      emitError(socket, 'E-ROOM-01', '尚未加入房间');
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    // T-M8-06：副 Host（房间标记 coHostMemberId）与 Host 同权（快照/状态编辑；掉线代行）
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      emitError(socket, 'E-ROOM-01', '仅 Host/副 Host 可编辑状态板');
      return;
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      emitError(socket, 'E-ROOM-01', '尚未开团，暂无状态板可编辑');
      return;
    }

    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      // 回合推进 → 移动力重置（M17 续作）：Host 改先攻表（轮次/当前行动者变化）时
      // 把「本回合已移动」清零，否则玩家走完一次之后永远走不动。
      const advanced = initiativeAdvanced(board.scene.initiative, data.patch.scene?.initiative);

      // 版本先校验一次：下面燃烧结算会掷骰并广播骰卡，若等到落板时才发现版本过期，
      // 就会出现「骰已经掷出、状态却没落盘」的悬空记录。失败分支与既有口径一致
      // （告警 + 广播最新版），由 Host 以最新版重试。
      if (board.version !== data.expectedVersion) {
        emitError(socket, 'E-ST-01', '状态板已被他人更新，请以最新版为准重试');
        emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: board });
        return;
      }

      // 回合推进钩子：状态轮数递减（M21 / T-M21-08）+ 燃烧/窒息结算（M22 / T-M22-02）。
      // 只在这处 Host **真正推进**时结算——改名字/改事实不白扣回合；也没有任何
      // 定时器路径（ADR-3-06 / M14 决议 3：推进只来自 Host 的 state:update）。
      // 全部结果并进**同一次** patch，状态板只广播一次。
      const expiredLabels: string[] = [];
      const hazardNotices: string[] = [];
      let effectivePatch: StatePatch = data.patch;
      if (advanced) {
        // ① 状态轮数递减：状态的权威来源有两处（PC 在状态板、怪物在地图令牌，
        //    见 condition-source.ts），两处都要递减。
        const pcs: StateBoard['pcs'] = {};
        for (const [key, pc] of Object.entries(board.pcs)) {
          const ticked = tickConditionRounds(pc.conditions);
          expiredLabels.push(...ticked.expired);
          pcs[key] = { ...pc, conditions: ticked.next };
        }
        let working: StateBoard = { ...board, pcs };
        // Host 同一次 patch 里改地图时，地图整表归他（我们不覆盖他的编辑）
        const hostEditsMap = data.patch.map !== undefined;
        if (board.map !== undefined && !hostEditsMap) {
          const tokens = board.map.tokens.map((token) => {
            const ticked = tickConditionRounds(token.conditions ?? []);
            expiredLabels.push(...ticked.expired);
            // 专注轮数同步递减（M24）：专注有规则书时长（「至多1分钟」这类），
            // 到期终止是规则本身；触发点仍是 Host 手动推进——没有定时器，
            // 与「状态不自动解除」的看板红线不冲突。
            const conc = tickConcentration(token);
            if (conc.expired !== undefined) {
              hazardNotices.push(`${conc.expired.spellName} 的专注已到期`);
            }
            return { ...conc.token, conditions: ticked.next };
          });
          working = { ...working, map: { ...board.map, tokens } };
        }

        // ② 窒息（玩家手册 2024「危害·窒息」）：屏息用尽后**每回合结束** +1 级力竭。
        //    按 label 认「窒息」（它不是 15 条状态枚举之一，只能用自由文本标）。
        //    上限 5 级；6 级即死由死亡链路判定，**不在这里判死**（这里只算危害累积）。
        const suffocationGain = suffocationExhaustionGain().levels;
        const bumpSuffocation = (
          conditions: readonly ConditionState[],
          name: string,
        ): ConditionState[] => {
          const index = conditions.findIndex(
            (c) => c.id === 'exhaustion' && c.label.includes(SUFFOCATION_LABEL),
          );
          const cond = index < 0 ? undefined : conditions[index];
          if (cond === undefined) return [...conditions];
          const level = cond.level ?? 1;
          if (level >= SUFFOCATION_MAX_LEVEL) return [...conditions];
          const nextLevel = Math.min(SUFFOCATION_MAX_LEVEL, level + suffocationGain);
          hazardNotices.push(`${name} 窒息：力竭 ${nextLevel} 级（6 级即死）`);
          const next = [...conditions];
          next[index] = { ...cond, level: nextLevel };
          return next;
        };

        const pcsWithSuffocation: StateBoard['pcs'] = {};
        for (const [key, pc] of Object.entries(working.pcs)) {
          const name = pc.sheet.rulebook === 'dnd5e' ? pc.sheet.playerName : key;
          pcsWithSuffocation[key] = { ...pc, conditions: bumpSuffocation(pc.conditions, name) };
        }
        working = { ...working, pcs: pcsWithSuffocation };
        if (working.map !== undefined && !hostEditsMap) {
          const tokens = working.map.tokens.map((token) => ({
            ...token,
            conditions: bumpSuffocation(token.conditions ?? [], token.id),
          }));
          working = { ...working, map: { ...working.map, tokens } };
        }

        // ③ 燃烧（玩家手册 2024「危害·燃烧」）：在燃烧中开始回合受 1d4 火焰伤害。
        //    骰式来自 burningTick()；面值走网关的 CSPRNG 通道并落审计（§2.2 服务端权威）。
        //    燃烧同样不在 15 条枚举里，按 label 认「燃烧」。
        //    令牌清单按「状态的两处权威源」拼接并去重：PC 取状态板、其余取地图令牌
        //    （地图里也有 pc 令牌，先按状态板那条登记，避免同一个 PC 被烧两次）。
        const burningTargets = new Map<string, readonly ConditionState[]>();
        for (const [key, pc] of Object.entries(working.pcs)) {
          burningTargets.set(tokenIdOfPc(key), pc.conditions);
        }
        for (const token of working.map?.tokens ?? []) {
          if (!burningTargets.has(token.id)) {
            burningTargets.set(token.id, token.conditions ?? []);
          }
        }
        const burningTokens = [...burningTargets.entries()].filter(([, conditions]) =>
          conditions.some((c) => c.label.includes(BURNING_LABEL)),
        );
        let monstersChanged = false;
        if (burningTokens.length > 0) {
          const session = await readSession(layout, me.roomId, sessionId);
          const hazardRulebook = sessionRuleBook(session);
          for (const [tokenId] of burningTokens) {
            const roll = rollDice(burningTick().expr, { random, rulebook: hazardRulebook });
            const dice = await recordDice(me.roomId, sessionId, roll, { hidden: false });
            await persistAndDeliver(me.roomId, sessionId, {
              type: 'dice',
              roll: dice,
              hidden: false,
            });
            // 掉血统一走 planDamage（PC/怪物分流、临时血吸收、0 血转昏迷都在里面）
            const planned = planDamage(working, tokenId, 'damage', roll);
            if (!planned.ok) continue;
            working = {
              ...working,
              pcs: { ...working.pcs, ...(planned.patch.pcs ?? {}) },
              monsters: planned.patch.monsters ?? working.monsters,
            };
            if (planned.target === 'monster') monstersChanged = true;
            hazardNotices.push(`${planned.name} 受到燃烧伤害 ${planned.applied}`);
          }
        }

        // ④ 把上面所有结算并成一次 patch。
        //    - PC 条目：Host 显式给的那条优先（他刚设的状态不立刻被我们覆盖）；
        //    - 地图：Host 显式改过就不动，否则带上 tick 后的令牌并重置移动力；
        //    - 怪物集合：只有燃烧真的落到怪物身上才带上（整表替换语义）。
        const patch: StatePatch = {
          ...data.patch,
          pcs: { ...working.pcs, ...(data.patch.pcs ?? {}) },
          ...(working.map !== undefined && !hostEditsMap
            ? { map: resetMovement(working.map) }
            : {}),
          ...(monstersChanged && data.patch.monsters === undefined
            ? { monsters: working.monsters }
            : {}),
        };
        effectivePatch = patch;
      }

      const result = applyStatePatch(board, effectivePatch, data.expectedVersion);
      if (!result.ok) {
        emitError(socket, 'E-ST-01', '状态板已被他人更新，请以最新版为准重试');
        emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', {
          stateBoard: result.current,
        });
        return;
      }
      stateBoards.set(sessionId, result.next);
      await saveStateBoard(layout, me.roomId, sessionId, result.next);
      emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: result.next });

      // 到期与危害是规则结算的结果，玩家要看得见：各补一条系统提示
      const expired = [...new Set(expiredLabels)];
      if (expired.length > 0) {
        await persistAndDeliver(me.roomId, sessionId, {
          type: 'system',
          subtype: 'notice',
          content: `状态到期：${expired.join('、')}`,
        });
      }
      if (hazardNotices.length > 0) {
        await persistAndDeliver(me.roomId, sessionId, {
          type: 'system',
          subtype: 'notice',
          content: hazardNotices.join('；'),
        });
      }
    });
  }

  /**
   * 快照生成（T-M5-07，TDD §5.5 / SDD §5.4）：仅 Host 触发，把当前状态板作为
   * SnapshotMsg 入流（WAP 落盘 + 全房广播）。数值权威仍是 state.json（S2 每轮注入
   * 当前板），快照是流内的存档点：断线补发与回放可从快照消息看到版本锚点。
   */
  async function handleStateSnapshot(socket: Socket): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      emitError(socket, 'E-ROOM-01', '尚未加入房间');
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      emitError(socket, 'E-ROOM-01', '仅 Host/副 Host 可生成快照');
      return;
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      emitError(socket, 'E-ROOM-01', '尚未开团，暂无状态板可快照');
      return;
    }

    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      await persistAndDeliver(me.roomId, sessionId, { type: 'state_snapshot', stateBoard: board });
    });
  }

  /**
   * 叙事状态回滚（M14 / 决议 2「Host 一键回滚」）。
   *
   * 撤销**最近一次** KP 叙事写入：把状态板与叙事进度一起恢复到那次写入之前。
   * 只回滚一步（操作级撤销，非存档版本历史）；Host/副 Host 可用，回滚后
   * 广播 state:broadcast 并落一条 system 提示，玩家能看到「Host 撤销了一次推进」。
   */
  /**
   * 建图（M17）：Host only。
   *
   * 令牌不由客户端传——服务端按当前状态板自动摆位（PC 左、怪物右），
   * 免得「前端算一套位置、服务端算一套」。
   */
  async function handleMapCreate(socket: Socket, data: MapCreatePayload, ack: Ack): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      emitError(socket, 'E-ROOM-01', '尚未加入房间');
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      emitError(socket, 'E-ROOM-01', '仅 Host/副 Host 可建图');
      ack?.({ ok: false, code: 'E-ROOM-01', message: '仅 Host/副 Host 可建图' });
      return;
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      emitError(socket, 'E-ROOM-01', '尚未开团，无法建图');
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团，无法建图' });
      return;
    }

    const mapSession = await readSession(layout, me.roomId, sessionId);
    if (!mapSession) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '会话不存在' });
      return;
    }

    // 解析地图参数：预设优先，否则要求手动三件（Schema 已保证二选一）
    let spec: {
      name: string;
      asset: string;
      cols: number;
      rows: number;
      ftPerCell: number;
      hazards: MapCreatePayload['hazards'];
      pois: MapCreatePayload['pois'];
    };
    if (data.presetId !== undefined) {
      const presets = await loadBattleMapPresets(layout, mapSession.moduleRef);
      const preset = presets.find((p) => p.id === data.presetId);
      if (!preset) {
        ack?.({ ok: false, code: 'E-MOD-01', message: `模组里没有这个地图预设：${data.presetId}` });
        return;
      }
      spec = {
        name: preset.name,
        asset: preset.asset,
        cols: preset.cols,
        rows: preset.rows,
        ftPerCell: preset.ftPerCell,
        // 调用方传的 hazards/pois 覆盖预设（允许开团前微调）
        hazards: data.hazards ?? preset.hazards,
        pois: data.pois ?? preset.pois,
      };
    } else {
      spec = {
        name: data.name!,
        asset: data.asset!,
        cols: data.cols!,
        rows: data.rows!,
        ftPerCell: data.ftPerCell ?? 5,
        hazards: data.hazards,
        pois: data.pois,
      };
    }

    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      const map = initMap({
        name: spec.name,
        asset: spec.asset,
        grid: {
          cols: spec.cols,
          rows: spec.rows,
          ftPerCell: spec.ftPerCell,
        },
        pcs: Object.keys(board.pcs).map((id) => ({ id })),
        monsters: Object.values(board.monsters ?? {}).map((m) => ({
          id: m.id,
          ...(m.speedFt !== undefined ? { speedFt: m.speedFt } : {}),
        })),
        hazards: spec.hazards ?? [],
        pois: spec.pois ?? [],
      });
      // 记住所属模组（前端拼资源地址）与地图 id（多地图切换靠它去重）
      const mapWithModule = {
        ...map,
        id: data.presetId ?? ensureMapId(map, board.mapLibrary ?? []),
        ...(mapSession ? { moduleId: mapSession.moduleRef } : {}),
      };
      const lock = applyStatePatch(board, { map: mapWithModule }, board.version);
      if (!lock.ok) {
        emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.current });
        return;
      }
      stateBoards.set(sessionId, lock.next);
      await saveStateBoard(layout, me.roomId, sessionId, lock.next);
      emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.next });
    });
    ack?.({ ok: true });
  }

  /**
   * 移动令牌（M17）。
   *
   * 权限：玩家只能挪自己的棋子（pc:<自己的 memberId>），Host/副 Host 可挪任意。
   * 校验（出界/占位/预算）在域层做，这里只负责权限与落盘广播。
   *
   * 陷阱：落到危险格时服务端**自己掷豁免**并结算伤害——不走 LLM。
   */
  async function handleMapMove(socket: Socket, data: MoveTokenPayload, ack: Ack): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      emitError(socket, 'E-ROOM-01', '尚未加入房间');
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      emitError(socket, 'E-ROOM-01', '尚未开团');
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }
    const isHost = me.role === 'host' || me.memberId === room.coHostMemberId;
    if (!isHost && data.tokenId !== tokenIdOfPc(me.memberId)) {
      emitError(socket, 'E-ROOM-01', '只能移动自己的棋子');
      ack?.({ ok: false, code: 'E-ROOM-01', message: '只能移动自己的棋子' });
      return;
    }

    const trapSession = await readSession(layout, me.roomId, sessionId);
    const trapRulebook = sessionRuleBook(trapSession);
    let failure: { message: string } | null = null;
    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      if (!board.map) {
        failure = { message: '当前没有地图' };
        return;
      }
      // 先把状态板的 PC/怪物与地图令牌对齐（新加入的玩家要有棋子）
      const synced = syncTokens(
        board.map,
        Object.keys(board.pcs).map((id) => ({ id })),
        Object.values(board.monsters ?? {}).map((m) => ({
          id: m.id,
          ...(m.speedFt !== undefined ? { speedFt: m.speedFt } : {}),
        })),
      );
      const moved = moveToken(synced, data.tokenId, data.to, {
        ...(isHost && data.force === true ? { force: true } : {}),
      });
      if (!moved.ok) {
        failure = { message: moved.message };
        return;
      }
      // 借机攻击：先按「起点/终点」判定谁会打，落盘之后再结算（顺序不能反，
      // 否则结算时读到的还是旧位置）
      // 取**移动前**的令牌（撤离动作写在它的 slots 上；移动后的令牌是另一份）。
      const moverBefore = synced.tokens.find((tk) => tk.id === data.tokenId);
      // 免借机只认「真花过撤离动作」（令牌 slots.disengaged）；客户端传的 data.disengage
      // 只能由 Host 当「临场豁免」用——普通玩家不能凭它白嫖。
      const slotDisengage = moverBefore?.slots?.disengaged === true;
      const declaredDisengage = isHost && data.disengage === true;
      const opportunity = opportunityAttackers({
        map: synced,
        board,
        moverId: data.tokenId,
        from: moverBefore!.cell,
        to: data.to,
        ...(declaredDisengage || slotDisengage ? { disengage: true } : {}),
      });

      // 陷阱：落到危险格 → 揭示 + 消耗。
      // **顺序很重要**：先落盘地图（位置与陷阱状态），再结算豁免与伤害——
      // 否则「豁免成功（无伤害）」时棋子位置不会保存（实测踩过）。
      let next = moved.map;
      const trap = hazardAt(next, data.to);
      const noticeParts: string[] = [];
      if (trap) {
        next = revealHazard(next, trap.id, true);
        next = spendHazard(next, trap.id);
        noticeParts.push(`触发「${trap.name}」`);
      }

      const mapLock = applyStatePatch(board, { map: next }, board.version);
      if (!mapLock.ok) {
        emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', {
          stateBoard: mapLock.current,
        });
        return;
      }
      stateBoards.set(sessionId, mapLock.next);
      await saveStateBoard(layout, me.roomId, sessionId, mapLock.next);
      emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: mapLock.next });

      // 借机攻击结算（掷骰 + 扣血），结果进同一条提示
      if (opportunity.length > 0) {
        const oaNotes = await resolveOpportunityAttacks(
          me.roomId,
          sessionId,
          mapLock.next,
          opportunity,
          data.tokenId,
          trapRulebook,
        );
        if (oaNotes.length > 0) {
          await persistAndDeliver(me.roomId, sessionId, {
            type: 'system',
            subtype: 'notice',
            content: `借机攻击：${oaNotes.join('；')}`,
          });
        }
      }

      // 陷阱结算：豁免由服务端掷（与玩家掷骰同一条审计通道），伤害同理
      if (trap && trap.dc !== undefined && trap.saveAbility !== undefined) {
        const key = data.tokenId.startsWith('pc:') ? data.tokenId.slice('pc:'.length) : '';
        const sheet = key !== '' ? mapLock.next.pcs[key]?.sheet : undefined;
        // 豁免修正：属性调整值 +（熟练 ? 熟练加值 : 0）。掩体 / 力竭 / 自动失败交给 resolveSave。
        const base =
          sheet !== undefined && sheet.rulebook === 'dnd5e'
            ? abilityModifier(sheet.abilities[trap.saveAbility]) +
              (sheet.proficientSaves.includes(trap.saveAbility) ? sheet.proficiencyBonus : 0)
            : 0;
        const pcConditions = conditionsOf(mapLock.next, mapLock.next.map ?? synced, data.tokenId);
        const savePlan = resolveSave({
          base,
          ability: trap.saveAbility,
          conditions: pcConditions,
          dc: trap.dc,
          cover: 'none',
        });
        // 自动失败（麻痹/震慑/石化/昏迷）或不可选为目标（全掩体）：不掷骰，按豁免失败全额结算。
        const autoFailReason = savePlan.autoFail ?? savePlan.blocked;
        let passed = false;
        if (autoFailReason !== undefined) {
          noticeParts.push(`豁免失败（${autoFailReason}）`);
        } else {
          const savedRoll = rollDice(savePlan.expr, {
            random,
            rulebook: trapRulebook,
            kind: 'save',
          });
          const savedDice = await recordDice(me.roomId, sessionId, savedRoll, { hidden: false });
          await persistAndDeliver(me.roomId, sessionId, {
            type: 'dice',
            roll: savedDice,
            hidden: false,
          });
          passed = savedRoll.check?.outcome === 'success';
          noticeParts.push(
            passed
              ? `豁免成功 ${savedRoll.total}≥${trap.dc}`
              : `豁免失败 ${savedRoll.total}<${trap.dc}`,
          );
        }
        if (
          (!passed || trap.halfOnSuccess === true) &&
          trap.damageExpr !== undefined &&
          key !== ''
        ) {
          const dmg = rollDice(trap.damageExpr, { random, rulebook: trapRulebook });
          const dmgDice = await recordDice(me.roomId, sessionId, dmg, { hidden: false });
          await persistAndDeliver(me.roomId, sessionId, {
            type: 'dice',
            roll: dmgDice,
            hidden: false,
          });
          // 规则书：豁免成功则伤害减半（向下取整）。halfOnSuccess 未标记时成功即完全躲开。
          const appliedAmt = passed ? Math.floor(dmg.total / 2) : dmg.total;
          const effRoll = { ...dmg, total: appliedAmt };
          const planned = planDamage(mapLock.next, data.tokenId, 'damage', effRoll);
          if (planned.ok) {
            const nextBoard = await commitBoard(me.roomId, sessionId, mapLock.next, planned.patch);
            if (nextBoard !== null) {
              noticeParts.push(
                passed
                  ? `豁免成功：半伤 ${appliedAmt} 点（掷出 ${dmg.total}）`
                  : `受到 ${dmg.total} 点伤害`,
              );
            }
          }
        }
      }

      if (noticeParts.length > 0) {
        await persistAndDeliver(me.roomId, sessionId, {
          type: 'system',
          subtype: 'notice',
          content: `地图：${noticeParts.join('，')}`,
        });
      }
    });
    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    ack?.({ ok: true });
  }

  /** 揭示/隐藏危险物（M17）：Host only */
  /**
   * 前往兴趣点（M17 城镇交互）：Host only。
   *
   * 切场景 + 记一条事实（去重）。城镇里的「逛街/打听消息」仍走正常对话与检定，
   * 这里只负责「到了哪」——避免把地点交互变成一堆点击式 UI。
   */
  /**
   * 在地图上加标记（M17 续作）：Host 点格子录入地点或陷阱。
   *
   * 为什么不做「预置坐标」：坐标必须对着图摆，凭空写会摆错，摆错的陷阱
   * 比没有更糟。所以预设只给网格与底图，标记由 Host 在界面点着加。
   */
  /**
   * 掷死亡豁免（M19 续作）：角色本人或 Host。
   *
   * 规则要点：死亡豁免是**纯 1d20**（与属性值无关），nat1 记两次失败、
   * nat20 恢复 1 点生命值。计数与死亡标记落在角色卡的 deathSaves 上。
   */
  async function handleCombatDeathSave(
    socket: Socket,
    data: CombatDeathSavePayload,
    ack: Ack,
  ): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }
    const isHost = me.role === 'host' || me.memberId === room.coHostMemberId;
    const tokenId = data.tokenId ?? `pc:${me.memberId}`;
    const key = tokenId.startsWith('pc:') ? tokenId.slice('pc:'.length) : '';
    if (key === '') {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '死亡豁免只适用于角色' });
      return;
    }
    if (!isHost && key !== me.memberId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '只能为自己的角色掷死亡豁免' });
      return;
    }

    const session = await readSession(layout, me.roomId, sessionId);
    const rulebook = sessionRuleBook(session);
    let failure: { message: string } | null = null;
    let resultOut: unknown = null;

    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      const pc = board.pcs[key];
      if (pc === undefined || pc.sheet.rulebook !== 'dnd5e') {
        failure = { message: '找不到这个角色（或不是 5e 角色卡）' };
        return;
      }
      const sheet = pc.sheet;
      if (sheet.hp.current > 0) {
        failure = { message: '角色生命值大于 0，不需要死亡豁免' };
        return;
      }
      const current = sheet.deathSaves ?? { successes: 0, failures: 0, stable: false, dead: false };
      if (current.dead) {
        failure = { message: '角色已经死亡' };
        return;
      }

      // 纯 1d20：死亡豁免不接受任何加值
      const roll = rollDice('1d20', { random, rulebook, kind: 'check' });
      const dice = await recordDice(me.roomId, sessionId, roll, { hidden: false });
      await persistAndDeliver(me.roomId, sessionId, {
        type: 'dice',
        roll: dice,
        hidden: false,
      });

      // 死亡豁免只看 d20 面值：用 d20FaceOf 取 kept[0]（roll.raw 是表达式文本，不能用）
      const outcome = resolveDeathSave(current, d20FaceOf(roll));
      resultOut = outcome;

      const nextSheet = {
        ...sheet,
        deathSaves: outcome.state,
        ...(outcome.kind === 'revive' ? { hp: { ...sheet.hp, current: 1 } } : {}),
      };
      const lock = applyStatePatch(
        board,
        {
          pcs: {
            [key]: { ...pc, sheet: nextSheet },
          },
        },
        board.version,
      );
      if (!lock.ok) {
        emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', {
          stateBoard: lock.current,
        });
        return;
      }
      stateBoards.set(sessionId, lock.next);
      await saveStateBoard(layout, me.roomId, sessionId, lock.next);
      emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.next });

      const name = sheet.playerName ?? key;
      await persistAndDeliver(me.roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        content: `死亡豁免（${name}）：${outcome.note}`,
      });
    });

    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    ack?.({ ok: true, outcome: resultOut });
  }

  /**
   * 攻击（M20 / T-M20-04）：让**玩家侧**的攻击也走规则引擎。
   *
   * 为什么需要：在此之前玩家攻击只能靠 KP 发 `check` 指令（裸 `1d20+加值>=DC`，
   * 且那个 DC = 目标 AC 是 LLM 给的），规则判定实际上交给了模型。
   *
   * 数值全部服务端现取：攻击加值 / 伤害骰式 / 武器伤害类型与射程 / 目标 AC 与状态 /
   * 距离 / 回避标记；客户端只声明「打谁」。
   *
   * 顺序刻意如此：先判能不能打（`resolveAttack.blocked`）→ 扣动作槽并落板 → 再掷骰。
   * 这样「全掩体 / 超射程 / 本回合动作已用」不会先掷出一颗无意义的骰。
   */
  async function handleCombatAttack(
    socket: Socket,
    data: CombatAttackPayload,
    ack: Ack,
  ): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }
    const isHost = me.role === 'host' || me.memberId === room.coHostMemberId;
    const attackerId = data.attackerTokenId ?? tokenIdOfPc(me.memberId);
    if (!isHost && attackerId !== tokenIdOfPc(me.memberId)) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '只能用自己的棋子攻击' });
      return;
    }
    if (attackerId === data.targetTokenId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '不能攻击自己' });
      return;
    }
    // 阵营口径与 opportunity.ts 一致：同前缀即同阵营（pc: 打 pc:、mon: 打 mon: 都算友方）
    if (attackerId.startsWith('pc:') === data.targetTokenId.startsWith('pc:')) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '不能攻击友方' });
      return;
    }

    const session = await readSession(layout, me.roomId, sessionId);
    const rulebook = sessionRuleBook(session);
    let failure: { message: string } | null = null;
    let resultOut: unknown = null;

    await enqueue(me.roomId, async () => {
      let board = await boardFor(me.roomId, sessionId);
      const map = board.map;
      if (map === undefined) {
        failure = { message: '当前没有地图，无法进行攻击判定' };
        return;
      }
      const attackerToken = map.tokens.find((t) => t.id === attackerId);
      if (attackerToken === undefined) {
        failure = { message: `地图上没有这个棋子：${attackerId}` };
        return;
      }
      const targetToken = map.tokens.find((t) => t.id === data.targetTokenId);
      if (targetToken === undefined) {
        failure = { message: `地图上没有这个棋子：${data.targetTokenId}` };
        return;
      }

      const ftPerCell = map.grid.ftPerCell;
      const cellsApart = (
        a: { col: number; row: number },
        b: { col: number; row: number },
      ): number => Math.max(Math.abs(a.col - b.col), Math.abs(a.row - b.row));
      const distanceFt = cellsApart(attackerToken.cell, targetToken.cell) * ftPerCell;

      const attackerConditions = conditionsOf(board, map, attackerId);
      const defenderConditions = conditionsOf(board, map, data.targetTokenId);
      const weapon = weaponOf(board, attackerId);
      const attackerDamageExpr = damageExprOf(board, attackerId);
      const attackerIsPc = attackerId.startsWith('pc:');
      // 远程近身劣势：5 尺内是否有敌对且未失能的棋子（这里只判距离与阵营；
      // 怪物没有状态建模时视为未失能，与 planAttack 的既有口径一致）
      const enemyWithin5ft = map.tokens.some((t) => {
        if (t.id === attackerId) return false;
        if (t.id.startsWith('pc:') === attackerIsPc) return false;
        return cellsApart(attackerToken.cell, t.cell) * ftPerCell <= 5;
      });
      const targetMonster = data.targetTokenId.startsWith('mon:')
        ? board.monsters?.[data.targetTokenId.slice('mon:'.length)]
        : undefined;

      const resolution = resolveAttack({
        attacker: {
          conditions: attackerConditions,
          attackBonus: attackBonusOf(board, attackerId),
          ...(attackerDamageExpr !== undefined ? { damageExpr: attackerDamageExpr } : {}),
          ...(weapon?.damageType !== undefined ? { damageType: weapon.damageType } : {}),
        },
        defender: {
          conditions: defenderConditions,
          ac: armorClassOf(board, data.targetTokenId),
          // 回避标记在这里接上：T-M20-08 让 planAttack 认识 dodging，这里把令牌上的状态喂进去
          dodging: targetToken.slots?.dodging === true,
          ...(targetMonster?.resistances !== undefined
            ? { resistances: targetMonster.resistances }
            : {}),
          ...(targetMonster?.immunities !== undefined
            ? { immunities: targetMonster.immunities }
            : {}),
          ...(targetMonster?.vulnerabilities !== undefined
            ? { vulnerabilities: targetMonster.vulnerabilities }
            : {}),
        },
        // 掩体来自目标令牌的 cover 字段（T-M20-12）；没有该字段 = 无掩体（老行为不变）
        cover: targetToken.cover ?? 'none',
        distanceFt,
        reachFt: 5,
        ...(weapon?.rangeFt !== undefined ? { ranged: weapon.rangeFt } : {}),
        ...(enemyWithin5ft ? { enemyWithin5ft: true } : {}),
      });
      if (resolution.blocked !== undefined) {
        failure = { message: resolution.blocked };
        return;
      }

      // 攻击是一个标准动作：先扣槽落板，避免「骰掷完了才发现动作已用」
      const spent = spendTokenAction(attackerToken, 'attack', attackerConditions);
      if (!spent.ok) {
        failure = { message: spent.message };
        return;
      }
      const afterSlots = await commitBoard(me.roomId, sessionId, board, {
        map: { ...map, tokens: map.tokens.map((t) => (t.id === attackerId ? spent.token : t)) },
      });
      if (afterSlots === null) {
        failure = { message: '状态板已被他人更新，请重试' };
        return;
      }
      board = afterSlots;

      const attack = rollDice(resolution.attackExpr, { random, rulebook, kind: 'attack' });
      const attackDice = await recordDice(me.roomId, sessionId, attack, { hidden: false });
      await persistAndDeliver(me.roomId, sessionId, {
        type: 'dice',
        roll: attackDice,
        hidden: false,
      });

      const outcome = attack.check?.outcome;
      const hit = outcome === 'success' || outcome === 'critical';
      const isCrit = outcome === 'critical' || resolution.autoCritical;
      const modeText =
        resolution.mode === 'advantage'
          ? '（优势）'
          : resolution.mode === 'disadvantage'
            ? '（劣势）'
            : '';
      const attackerName = attackerId.startsWith('pc:')
        ? (board.pcs[attackerId.slice('pc:'.length)]?.sheet.playerName ?? attackerId)
        : (board.monsters?.[attackerId.slice('mon:'.length)]?.name ?? attackerId);
      const targetName = data.targetTokenId.startsWith('pc:')
        ? (board.pcs[data.targetTokenId.slice('pc:'.length)]?.sheet.playerName ??
          data.targetTokenId)
        : (board.monsters?.[data.targetTokenId.slice('mon:'.length)]?.name ?? data.targetTokenId);

      const notes: string[] = [
        `攻击 ${targetName} ${isCrit ? '重击' : hit ? '命中' : '未命中'}${modeText}` +
          `（${attack.total} vs AC ${resolution.effectiveAc}）`,
      ];
      if (resolution.reasons.length > 0) notes.push(`［${resolution.reasons.join('、')}］`);

      let damageDealt = 0;
      if (hit && resolution.damage !== undefined) {
        const dmgExpr = isCrit ? resolution.damage.critExpr : resolution.damage.expr;
        const dmgRoll = rollDice(dmgExpr, { random, rulebook });
        const dmgDice = await recordDice(me.roomId, sessionId, dmgRoll, { hidden: false });
        await persistAndDeliver(me.roomId, sessionId, {
          type: 'dice',
          roll: dmgDice,
          hidden: false,
        });
        // 抗性/免疫/易伤在这里结算；临时生命值留给 hpPatch（不要在这层再扣一次）
        const applied = applyResolvedDamage(resolution, dmgRoll.total);
        const effective = { ...dmgRoll, total: applied?.hpDamage ?? dmgRoll.total };
        const planned = planDamage(board, data.targetTokenId, 'damage', effective);
        if (planned.ok) {
          const next = await commitBoard(me.roomId, sessionId, board, planned.patch);
          if (next !== null) {
            board = next;
            damageDealt = planned.applied;
            notes.push(`造成 ${planned.applied} 点伤害（${planned.before}→${planned.after}）`);
            if (applied !== undefined && applied.steps.length > 0) {
              notes.push(applied.steps.join('；'));
            }
            // 受伤维持专注（规则书：体质豁免 DC = max(10, 伤害一半)，上限 30）
            const mapNow = board.map;
            if (mapNow !== undefined) {
              const conc = await rollConcentrationOnDamage({
                roomId: me.roomId,
                sessionId,
                board,
                map: mapNow,
                tokenId: data.targetTokenId,
                damageTaken: planned.applied,
                rulebook,
              });
              board = conc.board;
              if (conc.note !== undefined) notes.push(conc.note);
            }
          }
        } else {
          notes.push('目标已不在状态板上，伤害未结算');
        }
      }
      resultOut = {
        hit,
        critical: isCrit,
        effectiveAc: resolution.effectiveAc,
        damage: damageDealt,
        steps: resolution.steps,
      };

      await persistAndDeliver(me.roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        content: `${attackerName}：${notes.join('；')}`,
      });
    });

    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    ack?.({ ok: true, result: resultOut });
  }

  /**
   * 法术落血（M24）：算出 patch 并真正提交状态板，返回实际伤害。
   *
   * 与 `handleCombatAttack` 的落血口径完全一致：`planDamage` → `commitBoard`，
   * 由 `hpPatch` 统一处理临时生命值吸收、0 血转昏迷、死亡豁免初始化。
   * **法术不另写一条落血路径**——否则抗性/临时血/昏迷这三条规则会在两条路径上分叉。
   */
  async function landSpellDamage(
    roomId: string,
    sessionId: string,
    board: StateBoard,
    targetTokenId: string,
    damage: number,
    notes: string[],
    rulebook: RuleBook,
  ): Promise<{ board: StateBoard; applied: number }> {
    if (damage <= 0) {
      notes.push('目标没有受到伤害');
      return { board, applied: 0 };
    }
    const planned = planDamage(board, targetTokenId, 'damage', {
      ...({} as ParsedRoll),
      total: damage,
    });
    if (!planned.ok) {
      notes.push('目标已不在状态板上，伤害未结算');
      return { board, applied: 0 };
    }
    const next = await commitBoard(roomId, sessionId, board, planned.patch);
    if (next === null) {
      notes.push('状态板冲突，伤害未结算');
      return { board, applied: 0 };
    }
    notes.push(`造成 ${planned.applied} 点伤害（${planned.before}→${planned.after}）`);
    // 受伤维持专注（规则书：体质豁免 DC = max(10, 伤害一半)，上限 30）
    const mapNow = next.map;
    if (mapNow === undefined) return { board: next, applied: planned.applied };
    const conc = await rollConcentrationOnDamage({
      roomId,
      sessionId,
      board: next,
      map: mapNow,
      tokenId: targetTokenId,
      damageTaken: planned.applied,
      rulebook,
    });
    if (conc.note !== undefined) notes.push(conc.note);
    return { board: conc.board, applied: planned.applied };
  }

  /**
   * 把状态板 + 地图里的一个令牌摘成施法目标（M24）。
   *
   * 与 `handleCombatAttack` 收集攻击目标的同一口径：AC、状态、掩体、回避、抗性全部
   * 从**权威源**现取，客户端不能声明任何数值。
   */
  function castTargetOf(board: StateBoard, map: BattleMapState, tokenId: string): CastTargetInput {
    const token = map.tokens.find((t) => t.id === tokenId);
    const monster = tokenId.startsWith('mon:')
      ? board.monsters?.[tokenId.slice('mon:'.length)]
      : undefined;
    const pcKey = tokenId.startsWith('pc:') ? tokenId.slice('pc:'.length) : undefined;
    const name =
      pcKey !== undefined
        ? (board.pcs[pcKey]?.sheet.playerName ?? tokenId)
        : (monster?.name ?? tokenId);
    return {
      tokenId,
      name,
      ac: armorClassOf(board, tokenId),
      conditions: conditionsOf(board, map, tokenId),
      ...(token?.cover !== undefined ? { cover: token.cover } : {}),
      ...(token?.slots?.dodging === true ? { dodging: true } : {}),
      ...(monster?.resistances !== undefined ? { resistances: monster.resistances } : {}),
      ...(monster?.immunities !== undefined ? { immunities: monster.immunities } : {}),
      ...(monster?.vulnerabilities !== undefined
        ? { vulnerabilities: monster.vulnerabilities }
        : {}),
    };
  }

  /**
   * 受伤后维持专注的判定（M24）。
   *
   * 规则书（`术语汇编/其他术语.htm`）：「当你受到伤害时，必须成功通过一次体质豁免检定
   * 才能维持专注。该次体质豁免的DC等于 10，或者等于你所受伤害的一半（向下取整），
   * 两者取高者，DC至高为30。」
   *
   * 为什么单独抽一个函数：伤害落点有多处（攻击、法术、KP 回合、陷阱、坠落、燃烧 tick），
   * 每处各写一遍判定必然漂移；这里统一「掷骰 + 记审计 + 清专注 + 返回那句提示」。
   *
   * 返回更新后的状态板；未在专注或无需判定时原样返回（不改板、不掷骰）。
   */
  async function rollConcentrationOnDamage(opts: {
    roomId: string;
    sessionId: string;
    board: StateBoard;
    map: BattleMapState;
    tokenId: string;
    damageTaken: number;
    rulebook: RuleBook;
  }): Promise<{ board: StateBoard; note?: string }> {
    const { roomId, sessionId, board, map, tokenId, damageTaken, rulebook: book } = opts;
    const token = map.tokens.find((t) => t.id === tokenId);
    if (token?.concentration === undefined || damageTaken <= 0) return { board };

    const conditions = conditionsOf(board, map, tokenId);
    // 体质豁免修正：属性调整值 +（该属性熟练 ? 熟练加值 : 0）；怪物没有角色卡，按 0 算
    let base = 0;
    if (tokenId.startsWith('pc:')) {
      const sheet = board.pcs[tokenId.slice('pc:'.length)]?.sheet;
      if (sheet !== undefined && sheet.rulebook === 'dnd5e') {
        base =
          abilityModifier(sheet.abilities.con) +
          (sheet.proficientSaves.includes('con') ? sheet.proficiencyBonus : 0);
      }
    }

    const dc = concentrationSaveDc(damageTaken);
    const plan = resolveSave({ base, ability: 'con', conditions, dc });

    // 不能掷骰的情况（失能等）：失能本就该终止专注，直接清掉
    if (plan.expr === '') {
      const cleaned = endConcentration(token);
      const next = await commitBoard(roomId, sessionId, board, {
        map: { ...map, tokens: map.tokens.map((t) => (t.id === tokenId ? cleaned : t)) },
      });
      if (next === null) return { board };
      return {
        board: next,
        note: `${token.concentration.spellName} 的专注终止（${plan.autoFail ?? plan.blocked ?? '无法豁免'}）`,
      };
    }

    const roll = rollDice(plan.expr, { random, rulebook: book, kind: 'save' });
    const dice = await recordDice(roomId, sessionId, roll, { hidden: false });
    await persistAndDeliver(roomId, sessionId, { type: 'dice', roll: dice, hidden: false });

    const succeeded = roll.check?.outcome === 'success' || roll.check?.outcome === 'critical';
    const outcome = resolveConcentrationDamage(token, damageTaken, succeeded, roll.total);
    if (outcome === undefined) return { board };

    const next = await commitBoard(roomId, sessionId, board, {
      map: { ...map, tokens: map.tokens.map((t) => (t.id === tokenId ? outcome.token : t)) },
    });
    if (next === null) return { board };
    return { board: next, note: outcome.check.note };
  }

  /**
   * 施法（M24）。
   *
   * 与 `handleCombatAttack` 同一条骨架与同一条红线：
   * 客户端只声明「用哪个棋子、施哪道法术、打哪个目标、用几环位」；
   * 施法属性调整值、熟练加值、豁免 DC、攻击加值、伤害骰与类型、戏法强化、升环增量、
   * 范围效应覆盖了谁、法术位够不够——全部由服务端从状态板与规则数据现算。
   *
   * 落板顺序刻意与攻击一致：**先扣动作槽与法术位、再掷骰**，避免「骰掷完了才发现
   * 动作已用/位不够」这种玩家会觉得被耍的情况。
   *
   * 三条容易漏的规则（都已实现）：
   * 1. 每回合至多消耗一个法术位（规则书原文硬限速，戏法/仪式不受限）
   * 2. 开新专注会打断旧专注 —— 在**掷骰之前**就要告诉玩家
   * 3. 法术伤害类型必须贯通到抗性/免疫/易伤（否则带抗性的怪永远算不对）
   */
  async function handleCombatCast(
    socket: Socket,
    data: CombatCastPayload,
    ack: Ack,
  ): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }
    const isHost = me.role === 'host' || me.memberId === room.coHostMemberId;
    const casterId = data.casterTokenId ?? tokenIdOfPc(me.memberId);
    if (!isHost && casterId !== tokenIdOfPc(me.memberId)) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '只能用自己的棋子施法' });
      return;
    }

    const session = await readSession(layout, me.roomId, sessionId);
    const rulebook = sessionRuleBook(session);
    let failure: { message: string } | null = null;
    let resultOut: unknown = null;

    await enqueue(me.roomId, async () => {
      let board = await boardFor(me.roomId, sessionId);
      const map = board.map;
      if (map === undefined) {
        failure = { message: '当前没有地图，无法施法' };
        return;
      }

      // ① 法术数据（缺失时给出可读原因，而不是「施法功能坏了」）
      const library = await loadSpellLibrary(layout);
      if (library === null) {
        failure = { message: '法术数据未装载（data/dnd2024/spells/mechanics.json 缺失）' };
        return;
      }
      const spell = findSpell(library, data.spell);
      if (spell === undefined) {
        failure = { message: `找不到法术：${data.spell}` };
        return;
      }

      const casterToken = map.tokens.find((t) => t.id === casterId);
      if (casterToken === undefined) {
        failure = { message: `地图上没有这个棋子：${casterId}` };
        return;
      }
      // ② 施法者画像：分玩家角色与怪物两条路（M24）
      //
      // PC：卡上的 classId → 职业数据 → 施法属性 → 调整值，法术位来自 resources。
      // 怪物：规则书里怪物施法写的是「每日 X 次 / 随意施展」，**没有法术位体系**，
      //       因此不套 PC 的资源模型；成本由**动作槽**表达（一回合一个动作），
      //       与怪物多重攻击同一口径。法术必须在卡的 `spells` 列表里（不能凭空放）。
      const isMonsterCaster = casterId.startsWith('mon:');
      const casterKey = isMonsterCaster
        ? casterId.slice('mon:'.length)
        : casterId.slice('pc:'.length);
      const casterPc = isMonsterCaster ? undefined : board.pcs[casterKey];
      const casterMonster = isMonsterCaster ? board.monsters?.[casterKey] : undefined;

      let castingMod: number;
      let proficiencyBonus: number;
      let characterLevel: number;
      let resources: readonly Resource[];

      if (isMonsterCaster) {
        if (casterMonster === undefined) {
          failure = { message: `状态板上没有这个怪物：${casterKey}` };
          return;
        }
        if (!(casterMonster.spells ?? []).includes(spell.id)) {
          failure = {
            message: `${casterMonster.name}的卡上没有${spell.name}（卡上的法术：${(casterMonster.spells ?? []).join('、') || '无'}）`,
          };
          return;
        }
        // 怪物没有施法属性；规则书用「法术豁免 DC」直接写在数据卡上。
        // 本项目怪物卡暂无该字段，按「攻击加值 - 熟练加值」反推施法调整值，
        // 缺省按 0（= DC 8 + PB，与 CR 无关的保守值）。这是有意的最小口径。
        proficiencyBonus = 2;
        castingMod = casterMonster.attackBonus - proficiencyBonus;
        characterLevel = 1;
        resources = [];
      } else {
        if (casterPc === undefined || casterPc.sheet.rulebook !== 'dnd5e') {
          failure = { message: '施法者不是 5e 角色卡' };
          return;
        }
        const dnd = await loadDnd2024Data(layout);
        const profile = spellcasterOf(casterPc.sheet, dnd.classes.get(casterPc.sheet.classId!));
        if (!profile.ok) {
          failure = { message: profile.reason };
          return;
        }
        castingMod = profile.profile.spellcastingMod;
        proficiencyBonus = profile.profile.proficiencyBonus;
        characterLevel = profile.profile.characterLevel;
        resources = casterPc.resources;
      }

      const casterConditions = conditionsOf(board, map, casterId);
      // 失能不能施法（规则书：任何让你无法执行动作的效应同样让你无法执行附赠动作）
      if (!canConcentrate(casterConditions).ok) {
        failure = { message: '处于失能状态，无法施法' };
        return;
      }

      // ③ 环阶与法术位（怪物没有法术位：只校验环阶与动作槽）
      const slotLevel =
        data.slotLevel ??
        (data.useRitual === true ? spell.level : bestSlotLevelFor(spell, resources));
      const slotToSpend = isMonsterCaster ? 0 : spellSlotLevelFor(spell, data.useRitual === true);
      if (slotToSpend > 0) {
        const balance = slotBalanceOf(resources, slotToSpend);
        if (balance.current <= 0) {
          failure = {
            message: `没有可用的${SPELL_LEVEL_LABELS[slotToSpend] ?? ''}法术位（当前 ${balance.current}/${balance.max}）`,
          };
          return;
        }
      }
      // 每回合至多一个法术位（规则书原文；戏法/仪式不耗位故不受限）
      const slotsNow = casterToken.slots;
      if (slotToSpend > 0 && slotsNow !== undefined && slotsNow.spellSlotUsed > 0) {
        failure = {
          message: `本回合已消耗过法术位（${SPELL_LEVEL_LABELS[slotsNow.spellSlotUsed] ?? ''}），规则每回合至多消耗一个法术位`,
        };
        return;
      }

      // ④ 目标解析：范围法术由服务端自己算覆盖谁，客户端不能声明「谁被炸到」
      const targets: CastTargetInput[] = [];
      let areaTargetCount: number | undefined;
      let distanceFt = 0;
      const originToken = map.tokens.find((t) => t.id === data.targetTokenIds[0]);

      if (spell.area !== undefined) {
        const origin = data.originCell ?? originToken?.cell ?? casterToken.cell;
        const covered = tokensInArea(
          map.tokens.filter((t) => t.id !== casterId),
          {
            area: spell.area,
            origin,
            ...(data.directionRad !== undefined ? { directionRad: data.directionRad } : {}),
          },
          map.grid,
        );
        areaTargetCount = covered.length;
        for (const hit of covered) {
          targets.push(castTargetOf(board, map, hit.token.id));
        }
      } else {
        for (const tokenId of data.targetTokenIds) {
          const token = map.tokens.find((t) => t.id === tokenId);
          if (token === undefined) {
            failure = { message: `地图上没有这个棋子：${tokenId}` };
            return;
          }
          if (tokenId.startsWith('pc:') === casterId.startsWith('pc:')) {
            // 友方是合法的（治疗/增益法术），但伤害类法术打友方大概率是误点——
            // 不在这里拦，交给 resolveCast 按法术类型处理（它本来就不判阵营）。
          }
          targets.push(castTargetOf(board, map, tokenId));
        }
        if (originToken !== undefined) {
          distanceFt =
            Math.max(
              Math.abs(originToken.cell.col - casterToken.cell.col),
              Math.abs(originToken.cell.row - casterToken.cell.row),
            ) * map.grid.ftPerCell;
        }
      }

      // ⑤ 解析施法（纯函数，不掷骰）
      // 反应法术的触发事件**只认 Host 给的**：玩家不能自己声明「我刚被命中」，
      // 否则等于白送一次护盾术。非 Host 传了也一律忽略。
      const reactionEvent = isHost ? data.reactionEvent : undefined;
      const resolution = resolveCast({
        spell,
        caster: {
          spellcastingMod: castingMod,
          proficiencyBonus,
          conditions: casterConditions,
          characterLevel,
          ...(isMonsterCaster ? { usesSpellSlots: false } : {}),
          ...(slotsNow !== undefined && slotsNow.spellSlotUsed > 0
            ? { slotUsedThisTurn: slotsNow.spellSlotUsed }
            : {}),
        },
        casterTokenId: casterId,
        slotLevel,
        ...(data.useRitual === true ? { useRitual: true } : {}),
        targets,
        ...(spell.area !== undefined ? { area: spell.area } : {}),
        ...(areaTargetCount !== undefined ? { areaTargetCount } : {}),
        distanceFt,
        ...(reactionEvent !== undefined ? { reactionEvent } : {}),
        ...(slotsNow?.reactionUsed === true ? { reactionUsed: true } : {}),
      });
      if (resolution.blocked !== undefined) {
        failure = { message: resolution.blocked };
        return;
      }

      // ⑥ 先记账落板：动作槽 + 法术位 + 专注（都在掷骰之前）
      const notes: string[] = [...resolution.steps];
      let tokensNext = map.tokens;
      // 施法时间决定消耗哪个槽（M24）：
      //   动作 → magic；附赠动作 → cast-bonus；反应 → spendTokenReaction（独立槽）。
      // 归错槽会让 35 条附赠动作法术既浪费动作、又永远用不掉附赠动作；
      // 反应法术扣动作槽则等于「用动作换了一次反应」，两边的账都是错的。
      const isReactionSpell = spell.castingTime.kind === 'reaction';
      const spellActionKind = spell.castingTime.kind === 'bonus' ? 'cast-bonus' : 'magic';
      const spent = isReactionSpell
        ? spendTokenReaction(casterToken, casterConditions)
        : spendTokenAction(casterToken, spellActionKind, casterConditions);
      if (!spent.ok) {
        failure = { message: spent.message };
        return;
      }
      let casterTokenNext: TokenState = spent.token;

      // 专注：开新的会断旧的，必须先告诉玩家
      const broken = breaksPrevious(casterTokenNext);
      if (resolution.concentration) {
        casterTokenNext = beginConcentration(
          casterTokenNext,
          spell,
          slotLevel,
          resolution.concentrationRounds,
        );
        if (broken !== undefined) {
          notes.push(`打断了原本的专注：${broken.spellName}`);
        }
      }

      // 法术位槽位记账（每回合至多一个的限速依据）
      if (slotToSpend > 0) {
        casterTokenNext = {
          ...casterTokenNext,
          slots: {
            ...slotsOf(casterTokenNext),
            spellSlotUsed: slotToSpend,
          },
        };
      }
      tokensNext = tokensNext.map((t) => (t.id === casterId ? casterTokenNext : t));

      // 法术位余额扣减（走既有 resourcePatch，不新写一条扣位路径）
      let boardAfterSlots = board;
      if (slotToSpend > 0) {
        const slotName = SPELL_SLOT_RESOURCE_NAMES[slotToSpend];
        if (slotName !== undefined) {
          const patched = resourcePatch(board, casterKey, slotName, -1);
          if (patched.ok) {
            notes.push(
              `消耗${SPELL_LEVEL_LABELS[slotToSpend] ?? ''}法术位（${patched.before}→${patched.after}）`,
            );
            const lock = applyStatePatch(board, patched.patch, board.version);
            if (!lock.ok) {
              failure = { message: '状态板已被他人更新，请重试' };
              return;
            }
            boardAfterSlots = lock.next;
            stateBoards.set(sessionId, lock.next);
            await saveStateBoard(layout, me.roomId, sessionId, lock.next);
          }
        }
      }

      const afterSlots = await commitBoard(me.roomId, sessionId, boardAfterSlots, {
        map: { ...map, tokens: tokensNext },
      });
      if (afterSlots === null) {
        failure = { message: '状态板已被他人更新，请重试' };
        return;
      }
      board = afterSlots;

      // ⑦ 掷骰与落血
      // 施法者名：PC 用角色名，怪物用怪物名（怪物施法也要能在战报里读得通）
      const casterName = isMonsterCaster
        ? (casterMonster?.name ?? casterKey)
        : (casterPc?.sheet.playerName ?? casterKey);
      const rolled: string[] = [];
      let totalDamage = 0;

      for (const targetResolution of resolution.targets) {
        const targetName = targetResolution.name;

        // 法术攻击
        if (targetResolution.attack !== undefined) {
          const atk = targetResolution.attack;
          const attackRoll = rollDice(atk.expr, { random, rulebook, kind: 'attack' });
          const attackDice = await recordDice(me.roomId, sessionId, attackRoll, { hidden: false });
          await persistAndDeliver(me.roomId, sessionId, {
            type: 'dice',
            roll: attackDice,
            hidden: false,
          });
          const outcome = attackRoll.check?.outcome;
          const hit = outcome === 'success' || outcome === 'critical';
          // 房规 R2：法术攻击可重击（按「攻击检定」统一语义推得，非规则书原文直述）
          const isCrit = outcome === 'critical' || atk.autoCritical;
          rolled.push(
            `${casterName} 对 ${targetName} 法术攻击${isCrit ? '重击' : hit ? '命中' : '未命中'}` +
              `（${attackRoll.total} vs AC ${atk.effectiveAc}）`,
          );
          if (hit && atk.damageExpr !== undefined) {
            const dmgExpr = isCrit ? (atk.critExpr ?? atk.damageExpr) : atk.damageExpr;
            const dmgRoll = rollDice(dmgExpr, { random, rulebook });
            const dmgDice = await recordDice(me.roomId, sessionId, dmgRoll, { hidden: false });
            await persistAndDeliver(me.roomId, sessionId, {
              type: 'dice',
              roll: dmgDice,
              hidden: false,
            });
            const applied = applyDamageRules({
              ...(atk.damageRules ?? {}),
              total: dmgRoll.total,
            });
            const landed = await landSpellDamage(
              me.roomId,
              sessionId,
              board,
              targetResolution.tokenId,
              applied.hpDamage,
              rolled,
              rulebook,
            );
            board = landed.board;
            totalDamage += landed.applied;
          }
        }

        // 豁免
        if (targetResolution.save !== undefined) {
          const sv = targetResolution.save;
          if (sv.expr === '') {
            // 自动失败或全掩体：不许掷骰
            const reason = sv.autoFail ?? sv.blocked ?? '无法豁免';
            rolled.push(`${targetName} ${reason}`);
            if (sv.autoFail !== undefined && sv.damageExpr !== undefined) {
              // 自动失败 = 全额伤害（相当于豁免没过）
              const dmgRoll = rollDice(sv.damageExpr, { random, rulebook });
              const dmgDice = await recordDice(me.roomId, sessionId, dmgRoll, { hidden: false });
              await persistAndDeliver(me.roomId, sessionId, {
                type: 'dice',
                roll: dmgDice,
                hidden: false,
              });
              const applied = applyDamageRules({ ...(sv.damageRules ?? {}), total: dmgRoll.total });
              const landed = await landSpellDamage(
                me.roomId,
                sessionId,
                board,
                targetResolution.tokenId,
                applied.hpDamage,
                rolled,
                rulebook,
              );
              board = landed.board;
              totalDamage += landed.applied;
            }
          } else {
            const saveRoll = rollDice(sv.expr, { random, rulebook, kind: 'save' });
            const saveDice = await recordDice(me.roomId, sessionId, saveRoll, { hidden: false });
            await persistAndDeliver(me.roomId, sessionId, {
              type: 'dice',
              roll: saveDice,
              hidden: false,
            });
            const succeeded =
              saveRoll.check?.outcome === 'success' || saveRoll.check?.outcome === 'critical';
            rolled.push(
              `${targetName} 豁免${succeeded ? '成功' : '失败'}（${saveRoll.total} vs DC ${sv.dc}）`,
            );
            if (sv.damageExpr !== undefined) {
              const dmgRoll = rollDice(sv.damageExpr, { random, rulebook });
              const dmgDice = await recordDice(me.roomId, sessionId, dmgRoll, { hidden: false });
              await persistAndDeliver(me.roomId, sessionId, {
                type: 'dice',
                roll: dmgDice,
                hidden: false,
              });
              // 规则书：豁免成功半伤（向下取整）
              const rawTotal =
                succeeded && sv.halfOnSuccess ? Math.floor(dmgRoll.total / 2) : dmgRoll.total;
              const applied = applyDamageRules({ ...(sv.damageRules ?? {}), total: rawTotal });
              const landed = await landSpellDamage(
                me.roomId,
                sessionId,
                board,
                targetResolution.tokenId,
                applied.hpDamage,
                rolled,
                rulebook,
              );
              board = landed.board;
              totalDamage += landed.applied;
            }
          }
        }

        // 自动伤害（魔法飞弹）
        if (targetResolution.auto !== undefined && targetResolution.auto.damageExpr !== undefined) {
          const auto = targetResolution.auto;
          const dmgRoll = rollDice(auto.damageExpr!, { random, rulebook });
          const dmgDice = await recordDice(me.roomId, sessionId, dmgRoll, { hidden: false });
          await persistAndDeliver(me.roomId, sessionId, {
            type: 'dice',
            roll: dmgDice,
            hidden: false,
          });
          const applied = applyDamageRules({ ...(auto.damageRules ?? {}), total: dmgRoll.total });
          rolled.push(`${targetName} 受到 ${auto.damageExpr}（${applied.hpDamage} 点）`);
          const landed = await landSpellDamage(
            me.roomId,
            sessionId,
            board,
            targetResolution.tokenId,
            applied.hpDamage,
            rolled,
            rulebook,
          );
          board = landed.board;
          totalDamage += landed.applied;
        }
      }

      resultOut = {
        spell: spell.name,
        level: spell.level,
        slotLevelUsed: resolution.slotLevelUsed,
        concentration: resolution.concentration,
        targets: resolution.targets.map((t) => t.name),
        damage: totalDamage,
        steps: notes,
        rolls: rolled,
      };

      await persistAndDeliver(me.roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        content: `${casterName} 施放${spell.name}：${rolled.length > 0 ? rolled.join('；') : notes.join('；')}`,
      });
    });

    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    ack?.({ ok: true, result: resultOut });
  }

  /**
   * 执行一个标准动作（M19 续作）。
   *
   * 只消耗动作槽并落「动作自带」的效果（疾走加移动力、撤离免借机、回避给劣势），
   * 掷骰类动作（攻击/施法）的实际判定走各自既有链路，这里不掷骰。
   * 权限与移动一致：玩家只能操作自己的棋子，Host/副 Host 可操作任意。
   */
  async function handleCombatAction(
    socket: Socket,
    data: CombatActionPayload,
    ack: Ack,
  ): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }
    const isHost = me.role === 'host' || me.memberId === room.coHostMemberId;
    const tokenId = data.tokenId ?? tokenIdOfPc(me.memberId);
    if (!isHost && tokenId !== tokenIdOfPc(me.memberId)) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '只能操作自己的棋子' });
      return;
    }

    let failure: { message: string } | null = null;
    let note: string | null = null;
    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      if (!board.map) {
        failure = { message: '当前没有地图' };
        return;
      }
      const token = board.map.tokens.find((t) => t.id === tokenId);
      if (!token) {
        failure = { message: `地图上没有这个棋子：${tokenId}` };
        return;
      }
      // 状态从权威源取：PC 用状态板 conditions，怪物用令牌自带 conditions
      const conditions = tokenId.startsWith('pc:')
        ? (board.pcs[tokenId.slice('pc:'.length)]?.conditions ?? [])
        : (token.conditions ?? []);
      const result = spendTokenAction(token, data.action, conditions);
      if (!result.ok) {
        failure = { message: result.message };
        return;
      }
      const next = {
        ...board.map,
        tokens: board.map.tokens.map((t) => (t.id === tokenId ? result.token : t)),
      };
      const lock = applyStatePatch(board, { map: next }, board.version);
      if (!lock.ok) {
        emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.current });
        return;
      }
      stateBoards.set(sessionId, lock.next);
      await saveStateBoard(layout, me.roomId, sessionId, lock.next);
      emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.next });
      note = result.note;
      const name = tokenId.startsWith('pc:')
        ? (board.pcs[tokenId.slice('pc:'.length)]?.sheet.playerName ?? tokenId)
        : (board.monsters?.[tokenId.slice('mon:'.length)]?.name ?? tokenId);
      await persistAndDeliver(me.roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        content: `${name}：${result.note}`,
      });
    });

    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    ack?.({ ok: true, note: note ?? '' });
  }

  /**
   * 协助急救：稳定一个 0 血角色的伤势（M19 续作）。
   *
   * 规则书：协助动作 + DC10 感知（医药）检定。掷骰由服务端做（CSPRNG），
   * 成功 → 标记 stable（不再掷死亡豁免，但仍昏迷）；失败 → 不改。
   * 掷骰者 = 调用者自己的角色（Host 代行时用其自己的医药修正，0 视为无修正）。
   */
  async function handleCombatStabilize(
    socket: Socket,
    data: CombatStabilizePayload,
    ack: Ack,
  ): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }
    if (!data.tokenId.startsWith('pc:')) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '协助急救只适用于角色' });
      return;
    }
    const key = data.tokenId.slice('pc:'.length);
    const session = await readSession(layout, me.roomId, sessionId);
    const rulebook = sessionRuleBook(session);
    let failure: { message: string } | null = null;
    let outcome: { ok: boolean; note: string } | null = null;

    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      const pc = board.pcs[key];
      if (pc === undefined || pc.sheet.rulebook !== 'dnd5e') {
        failure = { message: '找不到这个角色（或不是 5e 角色卡）' };
        return;
      }
      if (pc.sheet.hp.current > 0) {
        failure = { message: '目标生命值大于 0，不需要急救' };
        return;
      }
      const current = pc.sheet.deathSaves ?? {
        successes: 0,
        failures: 0,
        stable: false,
        dead: false,
      };
      if (current.dead) {
        failure = { message: '目标已经死亡，急救无效' };
        return;
      }
      // 医药检定：掷骰者自己的角色（Host 代行时也用其卡；查不到则按 +0）
      const healerLookup = createStateBoardRoster(board).skillValue(
        tokenIdOfPc(me.memberId),
        '医药',
      );
      const mod = healerLookup.found ? healerLookup.value : 0;
      const roll = rollDice(`1d20${mod >= 0 ? `+${mod}` : mod}>=${STABILIZE_DC}`, {
        random,
        rulebook,
        kind: 'check',
      });
      const dice = await recordDice(me.roomId, sessionId, roll, { hidden: false });
      await persistAndDeliver(me.roomId, sessionId, { type: 'dice', roll: dice, hidden: false });

      const passed = stabilizeSucceeds(Number(roll.total));
      const name = pc.sheet.playerName ?? key;
      if (!passed) {
        outcome = { ok: false, note: `医药检定失败（${roll.total} < ${STABILIZE_DC}）` };
        await persistAndDeliver(me.roomId, sessionId, {
          type: 'system',
          subtype: 'notice',
          content: `协助急救（${name}）：${outcome.note}`,
        });
        return;
      }
      const nextSheet = { ...pc.sheet, deathSaves: stabilize(current) };
      const lock = applyStatePatch(
        board,
        { pcs: { [key]: { ...pc, sheet: nextSheet } } },
        board.version,
      );
      if (!lock.ok) {
        emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.current });
        return;
      }
      stateBoards.set(sessionId, lock.next);
      await saveStateBoard(layout, me.roomId, sessionId, lock.next);
      emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.next });
      outcome = { ok: true, note: `伤势已稳定（${roll.total} ≥ ${STABILIZE_DC}）` };
      await persistAndDeliver(me.roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        content: `协助急救（${name}）：${outcome.note}`,
      });
    });

    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    const out = outcome as { ok: boolean; note: string } | null;
    ack?.({ ok: out?.ok ?? false, message: out?.note ?? '' });
  }

  /**
   * 状态列表的 apply/remove 归一（T-M21-07）。
   *
   * apply：同 id（无 id 时同 label）已存在则**替换**而不是重复追加——重复 append 会让
   * 「倒地」这种可叠加无意义的状态越叠越多，且 effectsOf 会重复计算。
   * remove：按 id 优先、否则按 label 删掉匹配的那一条；找不到即 no-op。
   * 上限沿用 ConditionStateSchema 的 20 条：超出时丢弃最早的一条。
   */
  function normalizeConditionList(
    current: readonly ConditionState[],
    op: 'apply' | 'remove',
    condition: ConditionState,
  ): ConditionState[] {
    const matches = (c: ConditionState): boolean =>
      condition.id !== undefined ? c.id === condition.id : c.label === condition.label;
    const index = current.findIndex(matches);
    if (op === 'remove') {
      if (index < 0) return [...current];
      return current.filter((_, i) => i !== index);
    }
    if (index >= 0) {
      const next = [...current];
      next[index] = condition;
      return next;
    }
    return [...current, condition].slice(-20);
  }

  /**
   * 施加 / 解除结构化状态（M21 / T-M21-07）：Host / 副 Host only。
   *
   * 状态的权威来源一直是两处（PC 在状态板 `pcs[k].conditions`、怪物在地图令牌
   * `tokens[].conditions`，见 condition-source.ts）；本事件把「往哪写」收敛到网关，
   * Host 不必再手改 state:update。落板走 commitBoard（乐观锁 + 广播）。
   */
  async function handleCombatCondition(
    socket: Socket,
    data: CombatConditionPayload,
    ack: Ack,
  ): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '仅 Host/副 Host 可施加/解除状态' });
      return;
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }

    let failure: { message: string } | null = null;
    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);

      // PC：状态写状态板（PC 的数值权威在状态板）
      if (data.tokenId.startsWith('pc:')) {
        const key = data.tokenId.slice('pc:'.length);
        const pc = board.pcs[key];
        if (pc === undefined) {
          failure = { message: `找不到这个角色：${data.tokenId}` };
          return;
        }
        const conditions = normalizeConditionList(pc.conditions, data.op, data.condition);
        const next = await commitBoard(me.roomId, sessionId, board, {
          pcs: { [key]: { ...pc, conditions } },
        });
        if (next === null) failure = { message: '状态板已被他人更新，请重试' };
        return;
      }

      // 怪物：状态写地图令牌（怪物没有角色卡）
      if (data.tokenId.startsWith('mon:')) {
        const map = board.map;
        if (map === undefined) {
          failure = { message: '当前没有地图' };
          return;
        }
        const token = map.tokens.find((tk) => tk.id === data.tokenId);
        if (token === undefined) {
          failure = { message: `地图上没有这个棋子：${data.tokenId}` };
          return;
        }
        const conditions = normalizeConditionList(token.conditions ?? [], data.op, data.condition);
        const next = await commitBoard(me.roomId, sessionId, board, {
          map: {
            ...map,
            tokens: map.tokens.map((tk) => (tk.id === data.tokenId ? { ...tk, conditions } : tk)),
          },
        });
        if (next === null) failure = { message: '状态板已被他人更新，请重试' };
        return;
      }

      failure = { message: `令牌 id 必须以 pc: 或 mon: 开头：${data.tokenId}` };
    });

    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    ack?.({ ok: true });
  }

  /**
   * 遭遇开始（M23 / T-M23-03）：Host / 副 Host only。
   *
   * 只做 Host 已经决定的事：把**全部令牌**的回合槽清空（`resetMovement`，与回合推进
   * 分支同一个函数，口径不会分叉），并写一条事实记下突袭方。**不掷先攻、不摆位、
   * 不清怪物**——那些仍是 Host 的手动操作（ADR-3-06：推进与收尾一律 Host 手动）。
   *
   * 清槽的意义：遭遇开始时上一场残留的 `actionUsed` / `dashBonusFt` / `disengaged`
   * 不该带进新战斗——否则玩家开局就「动作已经用过了」。
   */
  async function handleCombatStart(
    socket: Socket,
    data: CombatStartPayload,
    ack: Ack,
  ): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '仅 Host/副 Host 可宣布遭遇开始' });
      return;
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }

    let failure: { message: string } | null = null;
    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      const map = board.map;
      if (map === undefined) {
        failure = { message: '当前没有地图，无法开始遭遇' };
        return;
      }
      const next = await commitBoard(me.roomId, sessionId, board, {
        map: resetMovement(map),
        facts: [...board.facts, `遭遇开始（突袭：${SURPRISE_LABEL[data.surprise]}）`],
      });
      if (next === null) failure = { message: '状态板已被他人更新，请重试' };
    });

    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    ack?.({ ok: true, surprise: data.surprise });
  }

  /**
   * 遭遇结束（M23 / T-M23-03）：Host / 副 Host only。
   *
   * 两件事，顺序不可换：
   * 1. **先判全灭**：场上还有 `hp.current > 0` 的怪物就拒绝——「怪还站着就发 XP」会让
   *    结算变得可刷。返回里说明还剩几只，Host 好去收尾。
   * 2. **再结算 XP**：总 XP = Σ `xpForCr(monster.cr)`。注意 `cr` 是**字符串**（"1/4"），
   *    `xpForCr` 就是按字符串查表——`Number("1/4")` 会得到 NaN，这条坑踩过一次。
   *    缺 `cr` 或无法识别的实例进 `skipped`（不静默吞掉，Host 能看到谁没算上）。
   *
   * `awardXp === true` 时按**在场 5e 卡数**均分（向下取整）写进各 PC 的 `sheet.xp`；
   * false 时返回里仍给 `perPc`（Host 可以拿去自己发），但**一个 xp 都不改**。
   *
   * 不做的事：不清怪物、不移出令牌、不推进回合。战斗收尾后桌上留尸体是正常的。
   */
  async function handleCombatEnd(socket: Socket, data: CombatEndPayload, ack: Ack): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '仅 Host/副 Host 可宣布遭遇结束' });
      return;
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }

    let failure: { message: string } | null = null;
    let outcome: {
      totalXp: number;
      perPc: number;
      awarded: string[];
      skipped: string[];
    } | null = null;

    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      const monsters = Object.values(board.monsters ?? {});

      // ① 还有活怪 → 拒绝（全灭才允许收尾）
      const alive = monsters.filter((m) => m.hp.current > 0);
      if (alive.length > 0) {
        failure = {
          message: `还有 ${alive.length} 只怪物存活（${alive
            .map((m) => m.name)
            .join('、')}），不能结束遭遇`,
        };
        return;
      }

      // ② 总 XP：按字符串 CR 查表（不 Number）
      const skipped: string[] = [];
      let totalXp = 0;
      for (const monster of monsters) {
        const cr = monster.cr;
        const xp = cr === undefined ? null : xpForCr(cr);
        if (xp === null) {
          skipped.push(
            cr === undefined ? `${monster.name}（无 CR）` : `${monster.name}（CR ${cr}）`,
          );
          continue;
        }
        totalXp += xp;
      }

      // ③ 均分：只算在场 5e 角色卡（COC 卡没有 xp 字段，不参与分配）
      const pcKeys = Object.keys(board.pcs).filter((key) => {
        const pc = board.pcs[key];
        return pc !== undefined && pc.sheet.rulebook === 'dnd5e';
      });
      const perPc = pcKeys.length === 0 ? 0 : Math.floor(totalXp / pcKeys.length);

      // ④ 落板：awardXp 时给每张 5e 卡加 perPc（无 xp 字段则 0 起算）
      const pcs: StateBoard['pcs'] = {};
      if (data.awardXp) {
        for (const key of pcKeys) {
          const pc = board.pcs[key];
          if (pc === undefined || pc.sheet.rulebook !== 'dnd5e') continue;
          pcs[key] = {
            ...pc,
            sheet: { ...pc.sheet, xp: (pc.sheet.xp ?? 0) + perPc },
          };
        }
      }
      const fact =
        data.awardXp && pcKeys.length > 0
          ? `战斗结束（获得 ${totalXp} XP，每人 ${perPc}）`
          : `战斗结束（共 ${totalXp} XP，未发放）`;
      const next = await commitBoard(me.roomId, sessionId, board, {
        ...(Object.keys(pcs).length > 0 ? { pcs } : {}),
        facts: [...board.facts, fact],
      });
      if (next === null) {
        failure = { message: '状态板已被他人更新，请重试' };
        return;
      }
      outcome = {
        totalXp,
        perPc,
        awarded: data.awardXp ? pcKeys : [],
        skipped,
      };
    });

    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    const out = outcome as {
      totalXp: number;
      perPc: number;
      awarded: string[];
      skipped: string[];
    } | null;
    ack?.({ ok: true, ...(out ?? { totalXp: 0, perPc: 0, awarded: [], skipped: [] }) });
  }

  /**
   * 掷先攻（M23 / T-M23-01）：Host / 副 Host only。
   *
   * 规则口径（5e 2024）：先攻 = 敏捷检定，`1d20 + 敏捷调整值`（怪物用数据卡的
   * `initiativeBonus`）。突袭按 2024 口径处理：**被突袭方掷先攻有劣势**
   * （不是 2014 的「突袭轮不能行动」）。隐形 → 优势，失能 → 劣势，
   * 优劣同时存在则抵消——这套合并逻辑封装在 `initiativeModeFor` 里，本 handler
   * 只负责把「谁被突袭 / 谁隐形 / 谁失能」喂进去。
   *
   * ## 红线：只掷骰，不写看板
   *
   * ADR-3-06 规定看板的**写入与推进只有 Host 能做**。所以本 handler 掷完骰后
   * 把结果按降序排好返回给调用方，由 Host 自己录入——服务端既不改 `scene.initiative`，
   * 也不替 Host 决定谁先动。
   *
   * 每条骰都走网关既有的 CSPRNG 通道并 `recordDice` 落审计（CODING_STANDARDS §2.2），
   * 同时投一张骰卡进消息流，让全桌看得见这次掷骰。
   */
  async function handleCombatRollInitiative(
    socket: Socket,
    data: CombatRollInitiativePayload,
    ack: Ack,
  ): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '仅 Host/副 Host 可掷先攻' });
      return;
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }

    let failure: { message: string } | null = null;
    let entriesOut: Array<{ ref: string; label: string; roll: number }> = [];

    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      const session = await readSession(layout, me.roomId, sessionId);
      const rulebook = sessionRuleBook(session);

      // 参战者清单：5e 角色卡 + 桌上怪物（COC 卡不掷 5e 先攻）
      const combatants: Array<{
        ref: string;
        label: string;
        bonus: number;
        conditions: readonly ConditionState[];
        side: CombatSurpriseSide;
      }> = [];

      for (const [key, pc] of Object.entries(board.pcs)) {
        if (pc.sheet.rulebook !== 'dnd5e') continue;
        combatants.push({
          ref: `pc:${key}`,
          label: pc.sheet.playerName,
          bonus: abilityModifier(pc.sheet.abilities.dex),
          conditions: pc.conditions,
          side: 'pc',
        });
      }
      for (const monster of Object.values(board.monsters ?? {})) {
        combatants.push({
          ref: `mon:${monster.id}`,
          label: monster.name,
          bonus: monster.initiativeBonus ?? 0,
          conditions:
            board.map === undefined ? [] : conditionsOf(board, board.map, `mon:${monster.id}`),
          side: 'mon',
        });
      }
      if (combatants.length === 0) {
        failure = { message: '场上没有可掷先攻的角色或怪物' };
        return;
      }

      const entries: Array<{ ref: string; label: string; roll: number }> = [];
      for (const combatant of combatants) {
        const effects = effectsOf(combatant.conditions);
        // 突袭只影响被突袭那一方；隐形/失能则与阵营无关
        const mode = initiativeModeFor({
          surprised: data.surprise === combatant.side,
          invisible: effects.invisible,
          incapacitated: effects.incapacitated,
        });
        const modifierText =
          combatant.bonus === 0
            ? ''
            : combatant.bonus > 0
              ? `+${combatant.bonus}`
              : `${combatant.bonus}`;
        const suffix = mode === 'advantage' ? ' adv' : mode === 'disadvantage' ? ' dis' : '';
        const expr = `1d20${modifierText}${suffix}`;

        const roll = rollDice(expr, { random, rulebook, kind: 'initiative' });
        const dice = await recordDice(me.roomId, sessionId, roll, { hidden: false });
        await persistAndDeliver(me.roomId, sessionId, {
          type: 'dice',
          roll: dice,
          hidden: false,
        });
        entries.push({ ref: combatant.ref, label: combatant.label, roll: roll.total });
      }

      // 降序：Host 照这个顺序录入即可（同分时保持原顺序，稳定排序）
      entries.sort((a, b) => b.roll - a.roll);
      entriesOut = entries;
    });

    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    ack?.({ ok: true, entries: entriesOut, surprise: data.surprise });
  }

  /**
   * KP 战斗回合（M18）：Host 触发，服务端为一只怪物做决策并执行。
   *
   * 分工（这是整个模型的关键）：
   * - **代码**：态势评估、候选生成、打分、位置解析、命中与伤害掷骰
   * - **LLM**：只负责把结果写成画面（它拿不到「自己选坐标」的权力）
   * - **Host**：可以用 optionId 改选，最终裁决权仍在人手里
   */
  async function handleCombatKpTurn(
    socket: Socket,
    data: CombatKpTurnPayload,
    ack: Ack,
  ): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '仅 Host/副 Host 可驱动怪物回合' });
      return;
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }
    const combatSession = await readSession(layout, me.roomId, sessionId);
    const combatRulebook = sessionRuleBook(combatSession);

    let failure: { message: string } | null = null;
    let planOut: unknown = null;

    await enqueue(me.roomId, async () => {
      let board = await boardFor(me.roomId, sessionId);
      if (board.map === undefined) {
        failure = { message: '当前没有地图，无法进行战术决策' };
        return;
      }

      // 决定谁行动：显式 tokenId → 先攻当前行动者 → 第一只活着的怪物
      // 注意：下面扣动作槽会改写地图（令牌 slots），所以 map 用 let 保持与 board.map 同步。
      let map = board.map;
      let actorId = data.tokenId;
      if (actorId === undefined) {
        const initiative = board.scene.initiative;
        const current = initiative?.order[initiative.currentIdx];
        if (current !== undefined && map.tokens.some((tk) => tk.id === current.ref)) {
          actorId = current.ref;
        } else {
          actorId = map.tokens.find(
            (tk) =>
              tk.id.startsWith('mon:') && (board.monsters?.[tk.id.slice(4)]?.hp.current ?? 0) > 0,
          )?.id;
        }
      }
      if (actorId === undefined) {
        failure = { message: '场上没有可行动的怪物' };
        return;
      }

      const situation = buildCombatSituation(board, map, actorId);
      if (situation === null) {
        failure = { message: `找不到这个棋子：${actorId}` };
        return;
      }
      if (situation.actor.hp.current <= 0) {
        failure = { message: `${situation.actor.name} 已经倒下，无法行动` };
        return;
      }
      const actorCell = map.tokens.find((tk) => tk.id === actorId)!.cell;
      const options = generateOptions({ situation, map, board, actorCell });
      const option =
        data.optionId !== undefined
          ? (options.find((o) => o.id === data.optionId) ?? null)
          : chooseOption(options);
      if (option === null) {
        failure = {
          message:
            data.optionId !== undefined ? `没有这个候选：${data.optionId}` : '没有可执行的战术候选',
        };
        return;
      }
      planOut = {
        actorTokenId: actorId,
        option,
        options,
        // 事前建议（M23 / T-M23-04）：难度与「该用怪群结算表了」。只进 ack 给 Host 看，
        // 不额外广播、不参与裁决（怪群表是期望值，不能当实际伤害落板）。
        notes: buildCombatAdvice({
          board,
          map,
          actor: {
            attackBonus: situation.actor.attackBonus,
            ...(situation.actor.damageExpr !== undefined
              ? { damageExpr: situation.actor.damageExpr }
              : {}),
          },
          ...(option.targetTokenId !== undefined ? { targetTokenId: option.targetTokenId } : {}),
        }),
      };

      // 行动者状态取权威源（T-M20-05）：PC 读状态板、怪物读地图令牌（见 condition-source.ts）。
      const actorConditions = conditionsOf(board, map, actorId);

      // 一回合一个动作（T-M20-05）：需要动作的候选先扣槽位，扣不动就整轮作废（不移动不掷骰）。
      if (option.usesAction === true) {
        const actionKind = actionKindOfOption(option.kind);
        if (actionKind !== null) {
          const actorToken = map.tokens.find((tk) => tk.id === actorId);
          if (actorToken === undefined) {
            failure = { message: `地图上没有这个棋子：${actorId}` };
            return;
          }
          const spent = spendTokenAction(actorToken, actionKind, actorConditions);
          if (!spent.ok) {
            failure = { message: spent.message };
            return;
          }
          const spentMap = {
            ...map,
            tokens: map.tokens.map((tk) => (tk.id === actorId ? spent.token : tk)),
          };
          const nextBoard = await commitBoard(me.roomId, sessionId, board, { map: spentMap });
          if (nextBoard === null) {
            failure = { message: '状态板已被他人更新，请重试' };
            return;
          }
          board = nextBoard;
          map = spentMap;
        }
      }

      const notes: string[] = [];

      // ① 移动（域层已校验预算，这里仍走 moveToken，越界/占位会被拒）
      if (option.toCell !== undefined) {
        const moved = moveToken(map, actorId, option.toCell);
        if (moved.ok) {
          const lock = applyStatePatch(board, { map: moved.map }, board.version);
          if (lock.ok) {
            board = lock.next;
            map = moved.map;
            stateBoards.set(sessionId, board);
            await saveStateBoard(layout, me.roomId, sessionId, board);
            emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: board });
            if (moved.movedFt > 0) {
              notes.push(`移动 ${moved.movedFt} 尺到 (${option.toCell.col},${option.toCell.row})`);
            }
          }
        } else {
          notes.push(`移动被拒（${moved.message}）`);
        }
      }

      // ② 攻击（命中与伤害都由服务端掷，走既有审计通道）
      //
      // 多动作（M19 续作）：怪物卡的 attacksPerTurn 决定这一回合连续攻击几次
      //（规则书「多重攻击」）。**借机攻击不在此循环**——反应每轮只有一次。
      if (
        (option.kind === 'attack-melee' || option.kind === 'attack-ranged') &&
        option.targetTokenId !== undefined
      ) {
        const targetId = option.targetTokenId;
        const targetName = situation.enemies.find((e) => e.tokenId === targetId)?.name ?? targetId;
        const monsterForActor = actorId.startsWith('mon:')
          ? board.monsters?.[actorId.slice('mon:'.length)]
          : undefined;
        const attackTimes = attacksPerTurnOf(monsterForActor);

        // 目标是否已倒下（多次攻击时，目标倒下就停手，补刀没有意义）
        const targetDown = (): boolean => {
          if (targetId.startsWith('pc:')) {
            const s = board.pcs[targetId.slice('pc:'.length)]?.sheet;
            return s !== undefined && s.rulebook === 'dnd5e' && s.hp.current <= 0;
          }
          const m = board.monsters?.[targetId.slice('mon:'.length)];
          return m !== undefined && m.hp.current <= 0;
        };

        for (let attackIdx = 0; attackIdx < attackTimes; attackIdx += 1) {
          if (attackTimes > 1 && attackIdx > 0 && targetDown()) {
            notes.push(`${targetName} 已倒下，剩余 ${attackTimes - attackIdx} 次攻击取消`);
            break;
          }
          const nth = attackTimes > 1 ? `第 ${attackIdx + 1} 击：` : '';
          // 状态影响 / 力竭 / 自动重击都在引擎里算（M19），这里只喂数据。
          // 双方状态统一走 condition-source.ts（PC 读状态板、怪物读令牌），不各自手写前缀判断。
          const defenderConditions = conditionsOf(board, map, targetId);
          const targetToken = map.tokens.find((tk) => tk.id === targetId);
          const actorCellNow = board.map?.tokens.find((tk) => tk.id === actorId)?.cell;
          const targetCellNow = board.map?.tokens.find((tk) => tk.id === targetId)?.cell;
          const distanceFt =
            actorCellNow !== undefined && targetCellNow !== undefined && board.map !== undefined
              ? Math.max(
                  Math.abs(actorCellNow.col - targetCellNow.col),
                  Math.abs(actorCellNow.row - targetCellNow.row),
                ) * board.map.grid.ftPerCell
              : 0;
          const plan = planAttack({
            attacker: { conditions: actorConditions, attackBonus: situation.actor.attackBonus },
            defender: {
              conditions: defenderConditions,
              ac: armorClassOf(board, targetId),
              // 目标本回合执行过「回避」→ 对它的攻击有劣势（来源：令牌 slots.dodging）
              dodging: targetToken?.slots?.dodging === true,
            },
            // 掩体来自目标令牌的 cover 字段（T-M20-12）；没有该字段 = 无掩体
            cover: targetToken?.cover ?? 'none',
            distanceFt,
            reachFt: situation.actor.reachFt,
          });
          if (plan.blocked !== undefined) {
            notes.push(`无法攻击 ${targetName}：${plan.blocked}`);
            break;
          }
          const attack = rollDice(plan.expr, {
            random,
            rulebook: combatRulebook,
            kind: 'attack',
          });
          const attackDice = await recordDice(me.roomId, sessionId, attack, { hidden: false });
          await persistAndDeliver(me.roomId, sessionId, {
            type: 'dice',
            roll: attackDice,
            hidden: false,
          });
          const outcome = attack.check?.outcome;
          const hit = outcome === 'success' || outcome === 'critical';
          const isCrit = outcome === 'critical' || plan.autoCritical;
          const verb = isCrit ? '重击' : hit ? '命中' : '未命中';
          const modeText =
            plan.mode === 'advantage' ? '（优势）' : plan.mode === 'disadvantage' ? '（劣势）' : '';
          notes.push(
            `${nth}攻击 ${targetName} ${verb}${modeText}（${attack.total} vs AC ${plan.effectiveAc}）` +
              (plan.reasons.length > 0 ? `［${plan.reasons.join('、')}］` : ''),
          );

          if (hit && situation.actor.damageExpr !== undefined) {
            // 重击：伤害骰翻倍、调整值只加一次（规则书「重击命中」）
            const dmgExpr = isCrit
              ? critDamageExpr(situation.actor.damageExpr)
              : situation.actor.damageExpr;
            const dmgRoll = rollDice(dmgExpr, {
              random,
              rulebook: combatRulebook,
            });
            // 抗性/免疫/易伤（M19）：按规则书顺序结算后再落板
            const defenderMon = targetId.startsWith('mon:')
              ? board.monsters?.[targetId.slice('mon:'.length)]
              : undefined;
            const rules = applyDamageRules({
              total: dmgRoll.total,
              // 攻击者的伤害类型（怪物卡可带）→ 才能命中目标的抗性/免疫/易伤分支
              ...(monsterForActor?.damageType !== undefined
                ? { damageType: monsterForActor.damageType }
                : {}),
              ...(defenderMon?.resistances !== undefined
                ? { resistances: defenderMon.resistances }
                : {}),
              ...(defenderMon?.immunities !== undefined
                ? { immunities: defenderMon.immunities }
                : {}),
              ...(defenderMon?.vulnerabilities !== undefined
                ? { vulnerabilities: defenderMon.vulnerabilities }
                : {}),
            });
            const dmg = { ...dmgRoll, total: rules.hpDamage };
            const dmgDice = await recordDice(me.roomId, sessionId, dmgRoll, { hidden: false });
            await persistAndDeliver(me.roomId, sessionId, {
              type: 'dice',
              roll: dmgDice,
              hidden: false,
            });
            // 掉血统一走 planDamage（PC/怪物分流）+ commitBoard（乐观锁+落盘+广播）。
            const planned = planDamage(board, targetId, 'damage', dmg);
            if (planned.ok) {
              const nextBoard = await commitBoard(me.roomId, sessionId, board, planned.patch);
              if (nextBoard !== null) {
                board = nextBoard;
                notes.push(
                  planned.target === 'pc'
                    ? `造成 ${planned.applied} 点伤害（剩余 ${planned.after}）`
                    : `造成 ${dmg.total} 点伤害（${planned.before}→${planned.after}）`,
                );
                // 受伤维持专注（规则书：体质豁免 DC = max(10, 伤害一半)，上限 30）。
                // 这条必须接在这里：KP 回合的怪物攻击是玩家最常受伤的路径，
                // 漏了它会让「专注被打断」在实战中几乎永不发生（实测踩过）。
                const mapNow = board.map;
                if (mapNow !== undefined) {
                  const conc = await rollConcentrationOnDamage({
                    roomId: me.roomId,
                    sessionId,
                    board,
                    map: mapNow,
                    tokenId: targetId,
                    damageTaken: planned.applied,
                    rulebook: combatRulebook,
                  });
                  board = conc.board;
                  if (conc.note !== undefined) notes.push(conc.note);
                }
              }
            }
          }
        }
      }

      if (notes.length > 0) {
        await persistAndDeliver(me.roomId, sessionId, {
          type: 'system',
          subtype: 'notice',
          content: `${situation.actor.name}：${option.label}——${notes.join('；')}`,
        });
      }

      // 机制跑完后让 KP 把它写成画面（M18 续作）。
      // 只在这一轮确实发生了什么时触发：原地戒备且无机械结果时不必花一次调用。
      const shouldNarrate = notes.length > 0 || option.kind !== 'hold';
      if (shouldNarrate && deps.llm !== undefined && deps.chat !== undefined) {
        scheduleAiTurn(me.roomId, sessionId, seqCounters.get(sessionId) ?? 0, {
          alwaysFinish: true,
          combatCue: {
            actorName: situation.actor.name,
            actionLabel: option.label,
            rationale: option.rationale,
            notes,
            ...(option.risk !== undefined ? { risk: option.risk } : {}),
          },
        });
      }
    });

    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    ack?.({ ok: true, plan: planOut });
  }

  /**
   * 切换地图（M17 续作）：Host only。
   *
   * 把当前地图（连同陷阱/地点标记）归档进会话地图库，再载入目标图并重建棋子。
   * 切回已存图时标记还在，但棋子重新摆位——换图本来就是重新布阵。
   */
  async function handleMapSwitch(socket: Socket, data: MapSwitchPayload, ack: Ack): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '仅 Host/副 Host 可切换地图' });
      return;
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }
    const switchSession = await readSession(layout, me.roomId, sessionId);
    if (!switchSession) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '会话不存在' });
      return;
    }

    let failure: { message: string } | null = null;
    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);

      // 目标图：预设 或 会话地图库
      let target: Parameters<typeof rebuildTokens>[0] | null = null;
      if (data.presetId !== undefined) {
        const presets = await loadBattleMapPresets(layout, switchSession.moduleRef);
        const preset = presets.find((p) => p.id === data.presetId);
        if (!preset) {
          failure = { message: `模组里没有这个地图预设：${data.presetId}` };
          return;
        }
        target = initMap({
          name: preset.name,
          asset: preset.asset,
          grid: { cols: preset.cols, rows: preset.rows, ftPerCell: preset.ftPerCell },
          pcs: [],
          monsters: [],
          hazards: preset.hazards ?? [],
          pois: preset.pois ?? [],
        });
        target = {
          ...target,
          id: preset.id,
          ...(switchSession ? { moduleId: switchSession.moduleRef } : {}),
        };
      } else {
        const found = mapFromLibrary(board.mapLibrary ?? [], data.libraryId!);
        if (!found) {
          failure = { message: `地图库里没有这张图：${data.libraryId}` };
          return;
        }
        target = found;
      }

      // 归档当前图（有才归档；没有就只切过去）
      let library = board.mapLibrary ?? [];
      if (board.map !== undefined) {
        library = archiveMap(library, board.map).library;
      }

      const rebuilt = rebuildTokens(
        target,
        Object.keys(board.pcs).map((id) => ({ id })),
        Object.values(board.monsters ?? {}).map((m) => ({
          id: m.id,
          ...(m.speedFt !== undefined ? { speedFt: m.speedFt } : {}),
        })),
      );
      const lock = applyStatePatch(board, { map: rebuilt, mapLibrary: library }, board.version);
      if (!lock.ok) {
        emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.current });
        return;
      }
      stateBoards.set(sessionId, lock.next);
      await saveStateBoard(layout, me.roomId, sessionId, lock.next);
      emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.next });
      await persistAndDeliver(me.roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        content: `地图切换：${rebuilt.name}`,
      });
    });
    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      return;
    }
    ack?.({ ok: true });
  }

  async function handleMapAddMark(
    socket: Socket,
    data: AddMapMarkPayload,
    ack: Ack,
  ): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '仅 Host/副 Host 可编辑地图标记' });
      return;
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }
    let failure: { message: string } | null = null;
    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      if (!board.map) {
        failure = { message: '当前没有地图' };
        return;
      }
      const cell = data.cell;
      const inBounds =
        cell.col >= 0 &&
        cell.row >= 0 &&
        cell.col < board.map.grid.cols &&
        cell.row < board.map.grid.rows;
      if (!inBounds) {
        failure = { message: '坐标超出地图范围' };
        return;
      }
      const suffix = Date.now().toString(36).slice(-4);
      const next =
        data.kind === 'hazard'
          ? {
              ...board.map,
              hazards: [
                ...board.map.hazards,
                {
                  id: `h-${suffix}`,
                  name: data.name,
                  kind: 'trap' as const,
                  cell,
                  ...(data.dc !== undefined ? { dc: data.dc } : {}),
                  ...(data.saveAbility !== undefined ? { saveAbility: data.saveAbility } : {}),
                  ...(data.damageExpr !== undefined ? { damageExpr: data.damageExpr } : {}),
                  ...(data.halfOnSuccess !== undefined
                    ? { halfOnSuccess: data.halfOnSuccess }
                    : {}),
                  revealed: false,
                  spent: false,
                },
              ],
            }
          : {
              ...board.map,
              pois: [
                ...board.map.pois,
                {
                  id: `p-${suffix}`,
                  name: data.name,
                  kind: 'location' as const,
                  cell,
                  acts: [],
                  ...(data.sceneName !== undefined ? { sceneName: data.sceneName } : {}),
                  ...(data.hint !== undefined ? { hint: data.hint } : {}),
                },
              ],
            };
      const lock = applyStatePatch(board, { map: next }, board.version);
      if (!lock.ok) {
        emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.current });
        return;
      }
      stateBoards.set(sessionId, lock.next);
      await saveStateBoard(layout, me.roomId, sessionId, lock.next);
      emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.next });
    });
    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      return;
    }
    ack?.({ ok: true });
  }

  async function handleMapTravel(socket: Socket, data: MapTravelPayload, ack: Ack): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '仅 Host/副 Host 可切换地点' });
      return;
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }
    let failure: { message: string } | null = null;
    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      const poi = board.map?.pois.find((p) => p.id === data.poiId);
      if (!poi) {
        failure = { message: '地图上没有这个地点' };
        return;
      }
      const sceneName = poi.sceneName ?? poi.name;
      const fact = `队伍前往${poi.name}`;
      const facts = board.facts.includes(fact) ? board.facts : [...board.facts, fact];
      const lock = applyStatePatch(
        board,
        { scene: { ...board.scene, name: sceneName }, facts },
        board.version,
      );
      if (!lock.ok) {
        emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.current });
        return;
      }
      stateBoards.set(sessionId, lock.next);
      await saveStateBoard(layout, me.roomId, sessionId, lock.next);
      emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.next });
      await persistAndDeliver(me.roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        content: `队伍前往「${poi.name}」${poi.hint !== undefined ? `——${poi.hint}` : ''}`,
      });
    });
    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      return;
    }
    ack?.({ ok: true });
  }

  /**
   * 结算借机攻击（M17）。
   *
   * 攻击与伤害都由服务端掷（与玩家掷骰同一条审计通道）。已倒下的敌人不再出手；
   * 命中后走 planDamage（按令牌前缀分流 PC/怪物）扣血。
   */
  async function resolveOpportunityAttacks(
    roomId: string,
    sessionId: string,
    board: StateBoard,
    attackers: OpportunityAttacker[],
    moverId: string,
    rulebook: ReturnType<typeof sessionRuleBook>,
  ): Promise<string[]> {
    const notes: string[] = [];
    let current = board;
    const defenderAc = armorClassOf(current, moverId);
    const defenderDown = ((): boolean => {
      if (moverId.startsWith('mon:')) {
        return (current.monsters?.[moverId.slice('mon:'.length)]?.hp.current ?? 1) <= 0;
      }
      const sheet = current.pcs[moverId.slice('pc:'.length)]?.sheet;
      if (sheet === undefined || sheet.rulebook !== 'dnd5e') return false;
      return sheet.hp.current <= 0;
    })();

    for (const attacker of attackers) {
      // 倒下的敌人不再出手
      if (attacker.tokenId.startsWith('mon:')) {
        const mon = current.monsters?.[attacker.tokenId.slice('mon:'.length)];
        if (mon !== undefined && mon.hp.current <= 0) continue;
      }
      // 反应每轮一次（T-M20-09）：借机攻击属于反应，出手前先扣攻击者的反应槽。
      // 反应写在令牌 slots 上——这里只在内存里的 current 上改，**不**落盘广播，
      // 整轮结束后仍统一落盘广播一次（保持既有「一次广播」行为）。
      // 没有地图/令牌时（理论上不会发生）跳过扣反应，保持旧行为。
      const mapNow = current.map;
      if (mapNow !== undefined) {
        const attackerToken = mapNow.tokens.find((tk) => tk.id === attacker.tokenId);
        if (attackerToken !== undefined) {
          const attackerConditions = conditionsOf(current, mapNow, attacker.tokenId);
          const spent = spendTokenReaction(attackerToken, attackerConditions);
          if (!spent.ok) {
            notes.push(`${attacker.name} 的反应已用完，本轮不能再借机`);
            continue;
          }
          const reactedMap = {
            ...mapNow,
            tokens: mapNow.tokens.map((tk) => (tk.id === attacker.tokenId ? spent.token : tk)),
          };
          const lock = applyStatePatch(current, { map: reactedMap }, current.version);
          if (lock.ok) current = lock.next;
        }
      }
      const attack = rollDice(
        `1d20${attacker.attackBonus >= 0 ? `+${attacker.attackBonus}` : attacker.attackBonus}>=${defenderAc}`,
        {
          random,
          rulebook,
          kind: 'attack',
        },
      );
      const attackDice = await recordDice(roomId, sessionId, attack, { hidden: false });
      await persistAndDeliver(roomId, sessionId, {
        type: 'dice',
        roll: attackDice,
        hidden: false,
      });
      const hit = attack.check?.outcome === 'success' || attack.check?.outcome === 'critical';
      const verb = attack.check?.outcome === 'critical' ? '重击命中' : hit ? '命中' : '未命中';
      notes.push(`${attacker.name} 借机攻击 ${verb}（${attack.total} vs AC ${defenderAc}）`);
      if (!hit || attacker.damageExpr === undefined || defenderDown) continue;

      const dmg = rollDice(attacker.damageExpr, { random, rulebook });
      const dmgDice = await recordDice(roomId, sessionId, dmg, { hidden: false });
      await persistAndDeliver(roomId, sessionId, {
        type: 'dice',
        roll: dmgDice,
        hidden: false,
      });

      // 掉血统一走 planDamage（PC/怪物分流）。借机攻击沿用原行为：循环内只在内存里
      // 累加（不落盘不广播），整轮结束后统一落盘广播一次——所以这里不调 commitBoard，
      // 否则 N 次攻击会变成 N 次落盘/广播（广播次数会变）。
      const planned = planDamage(current, moverId, 'damage', dmg);
      if (planned.ok) {
        const lock = applyStatePatch(current, planned.patch, current.version);
        if (lock.ok) {
          current = lock.next;
          notes.push(
            planned.target === 'monster'
              ? `受到 ${dmg.total} 点伤害（${planned.before}→${planned.after}）`
              : `受到 ${planned.applied} 点伤害（剩余 ${planned.after}）`,
          );
        }
      }
    }

    if (current !== board && notes.length > 0) {
      stateBoards.set(sessionId, current);
      await saveStateBoard(layout, roomId, sessionId, current);
      emitChecked(io.to(`room:${roomId}`), 'state:broadcast', { stateBoard: current });
    }
    return notes;
  }

  async function handleMapReveal(socket: Socket, data: MapRevealPayload, ack: Ack): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '仅 Host/副 Host 可揭示陷阱' });
      return;
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return;
    }
    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      if (!board.map) return;
      const next = revealHazard(board.map, data.hazardId, data.revealed);
      const lock = applyStatePatch(board, { map: next }, board.version);
      if (!lock.ok) return;
      stateBoards.set(sessionId, lock.next);
      await saveStateBoard(layout, me.roomId, sessionId, lock.next);
      emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: lock.next });
    });
    ack?.({ ok: true });
  }

  async function handleNarrativeRevert(socket: Socket): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      emitError(socket, 'E-ROOM-01', '尚未加入房间');
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      emitError(socket, 'E-ROOM-01', '仅 Host/副 Host 可回滚叙事推进');
      return;
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      emitError(socket, 'E-ROOM-01', '尚未开团，没有可回滚的叙事状态');
      return;
    }
    const snaps = narrativeSnapshots.get(sessionId);
    const snap = snaps?.pop();
    if (!snap) {
      emitError(socket, 'E-ST-01', '没有可回滚的叙事推进（尚未发生过 KP 状态写入）');
      return;
    }

    await enqueue(me.roomId, async () => {
      // 版本号保持单调递增（乐观锁语义不变），内容回落到快照
      const current = await boardFor(me.roomId, sessionId);
      const restored = StateBoardSchema.parse({
        ...snap.board,
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
      });
      await saveStateBoard(layout, me.roomId, sessionId, restored);
      stateBoards.set(sessionId, restored);
      emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: restored });
      if (snap.progress !== undefined) {
        await updateNarrativeProgress(layout, me.roomId, sessionId, {
          ...snap.progress,
          updatedBy: 'host',
        });
      }
      await persistAndDeliver(me.roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        content: 'Host 撤销了最近一次叙事推进（状态板与剧情进度已回退一步）',
      });
    });
  }

  /**
   * AI 梗概确认（v3 T-M11-04，FR-36 / D-01）：Host only——确认（可手改）后写回
   * session.synopsis。D-01 的 Host 权威保留：唯一写入口是这里，AI 只产提案。
   */
  async function handleSynopsisConfirm(
    socket: Socket,
    data: SynopsisConfirmPayload,
    ack: Ack,
  ): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    if (me.role !== 'host') {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '仅 Host 可确认梗概' });
      return;
    }
    const session = await readSession(layout, me.roomId, data.sessionId);
    if (!session || session.roomId !== me.roomId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '会话不存在' });
      return;
    }
    const updated = await updateSynopsis(layout, me.roomId, data.sessionId, data.text);
    if (!updated) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '会话不存在' });
      return;
    }
    dismissProposal(data.sessionId);
    ack?.({ ok: true, synopsis: updated.synopsis });
  }

  /** 丢弃梗概提案（Host only）：提案不入盘，直接清内存态 */
  async function handleSynopsisDismiss(
    socket: Socket,
    data: SynopsisDismissPayload,
    ack: Ack,
  ): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return;
    }
    if (me.role !== 'host') {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '仅 Host 可处理梗概提案' });
      return;
    }
    dismissProposal(data.sessionId);
    ack?.({ ok: true });
  }

  /**
   * 指令失败块留档（T-M3-07，测试文档 §12.4）：解析失败 / 白名单拒绝的原始文本
   * 追加到 `data/logs/ai-directive.jsonl`，供回归分析「KP 到底吐错了什么」。
   * 留档失败不影响回合（可观测旁路，绝不能反过来打断跑团）。
   */
  function recordDirectiveFailure(roomId: string, sessionId: string, ev: DirectiveScanEvent): void {
    if (ev.kind !== 'parse-error' && ev.kind !== 'rejected') return;
    const line = `${JSON.stringify({
      ts: new Date().toISOString(),
      roomId,
      sessionId,
      kind: ev.kind,
      block: ev.block,
      reason: ev.reason,
      raw: ev.raw,
    })}\n`;
    void mkdir(layout.logsDir, { recursive: true })
      .then(() => appendFile(layout.directiveLogFile, line, 'utf8'))
      .catch((err: unknown) => {
        console.error('[gateway] 指令留档失败：', err);
      });
  }

  /**
   * 回合收尾兜底（2026-10-22 P0）：落一条玩家可见的系统提示 + 广播 narration:done。
   *
   * 用于「玩家触发的 AI 回合没有可见输出」的三种情形：整轮零可见叙事（空回包 /
   * 指令块被拒）、回合内部错误、AI 未接入。两条口径同时满足：
   * - **不落叙事气泡**（2026-10-08 模拟实团回归：空气泡 + 空 done 看着像消息卡在缓存里）；
   * - **必须给信号**（narration:done）——前端流式占位要收掉，否则界面一直挂着。
   *
   * 提示只说人话，不带内部失败原因/指令块原文（E-AI-01 玩家无感，细节只走 KP 端）。
   * 落盘失败也不能抛：catch 分支里抛会把 AI 队列的 promise 变成 unhandled rejection。
   */
  async function finishTurnWithNotice(
    roomId: string,
    sessionId: string,
    content: string,
  ): Promise<void> {
    let seq: number;
    try {
      seq = await enqueue(roomId, () =>
        persistAndDeliver(roomId, sessionId, {
          type: 'system',
          subtype: 'notice',
          content,
        }),
      );
    } catch (err) {
      console.error('[gateway] 回合收尾提示落盘失败：', err);
      // 落盘失败也要给收尾信号（前端占位不能一直挂着）：用会话当前 seq 兜底
      seq = seqCounters.get(sessionId) ?? 0;
    }
    emitChecked(io.to(`room:${roomId}`), 'narration:done', { seq });
  }

  /**
   * LLM 埋点包装（T-M6-03，R-02 / TDD §9）：在原适配器外套一层，按会话记录
   * 调用耗时、usage 的输入输出 token 与失败次数。失败同样记耗时——用户体感到的
   * 等待真实发生了；失败不记 token（provider 没回 usage）。
   *
   * 为什么不改 loop.ts：埋点是网关关切，领域层保持纯编排；包一层即可覆盖
   * 一个回合内的全部续写请求，不改 runAiTurn 的端口契约。
   */
  function instrumentLlm(inner: LlmAdapter, sessionId: string): LlmAdapter {
    return {
      id: inner.id,
      async chat(req, onDelta) {
        const startedAt = Date.now();
        try {
          const response = await inner.chat(req, onDelta);
          metrics.recordLlmCall(sessionId, Date.now() - startedAt, response.usage);
          return response;
        } catch (err) {
          metrics.recordLlmFailure(sessionId, Date.now() - startedAt);
          throw err;
        }
      },
    };
  }

  /**
   * 排程一个 AI 回合（T-M3-06，D-07）：进入房间级 AI 串行队列；回合完成后开启新「轮」。
   * 触发源：玩家 IC 消息（triggerSeq=该消息 seq）或 ai:invoke（triggerSeq=当前 lastSeq）。
   * alwaysFinish：ai:invoke 是 KP 主动要回应，空回包也要给 narration:done 信号
   * （2026-10-08 模拟实团回归：守卫过宽会让等 done 的调用方永久挂住）。
   * AI 未接入/未配置：玩家触发的回合不能沉默——回一条玩家可见提示 + 收尾信号
   * （2026-10-22 P0）。
   */
  function scheduleAiTurn(
    roomId: string,
    sessionId: string,
    triggerSeq: number,
    options: { alwaysFinish?: boolean; combatCue?: CombatCue } = {},
  ): void {
    // 战斗叙述提示：本轮是「怪物刚做了一个动作」，要求只叙述这一个动作。
    // 与 few-shot / 收尾提示同一手法：作为一条 system 消息追加到请求里，
    // 不改管线契约（loop.ts 保持纯编排）。
    const combatCueText =
      options.combatCue === undefined ? undefined : renderCombatCue(options.combatCue);
    if (!deps.llm || !deps.chat) {
      // AI 未接入/未配置（2026-10-22 P0）：玩家发言不能石沉大海——
      // 给一条玩家可见的提示 + 收尾信号（不落叙事气泡）。
      void finishTurnWithNotice(
        roomId,
        sessionId,
        'AI 未接入，KP 暂时无法回应（尚未配置模型密钥）',
      );
      return;
    }
    const llm = deps.llm;
    const baseChat = deps.chat;
    void enqueueAi(roomId, async () => {
      const tracker = trackers.get(sessionId) ?? new DirectiveSuccessTracker();
      trackers.set(sessionId, tracker);
      // KP 侧告警目标（T-M8-06）：副 Host 在线 sockets——掉线代行场景副 Host 也须知情。
      // 作用域在 try 外：catch 侧同样要用；读盘失败时按无副 Host 兜底。
      let coHostIds: string | null | undefined;
      try {
        coHostIds = (await readRoomFile(layout, roomId))?.coHostMemberId;
      } catch {
        coHostIds = undefined;
      }
      const alertTargets = (): string[] => [
        ...(roomHostSockets.get(roomId) ?? []),
        ...(coHostIds ? (memberSockets.get(coHostIds) ?? []) : []),
      ];
      try {
        // 预热状态板懒加载（T-M5-04）：AI 回合可能先于任何 state:update 发生，
        // 不预热则名册查无 PC，检定全落 E-AI-01。读盘走 JsonStore 文件锁，无竞态损坏。
        await boardFor(roomId, sessionId);
        // 会话级设置优先（T-M6-04）：temperature 取当前会话设置——KP 控制台改完
        // 下一次调用即生效；会话读不到时回退装配常量（缺省 0.7）。
        const session = await readSession(layout, roomId, sessionId);
        const chat = session
          ? { ...baseChat, temperature: session.settings.temperature }
          : baseChat;
        // 规则书随会话（T-M7-04）：AI 检定骰、玩家骰与引擎写路径的损失表共用同一套判定
        const sessionRulebook = sessionRuleBook(session);
        // 梗概提案（T-M11-04）：捕获本轮管线 trace，回合结束后链外判断是否生成
        let turnTrace: import('../pipeline/types.js').PipelineTrace | undefined;
        await runAiTurn(
          triggerSeq,
          {
            llm: instrumentLlm(llm, sessionId),
            chat,
            // 真实名册（T-M5-04）：按本会话状态板取技能值（含 roster 声明装配的初始板）
            roster: createStateBoardRoster(stateBoards.get(sessionId)),
            // 数值效果（T-M8-03/04）：取值源与写板目标
            getBoard: () => stateBoards.get(sessionId),
            // 引擎写板在房间队列内对**当前板**现算（同一轮多条效果依次累加，不吃过期快照）；
            // 乐观锁冲突（Host 编辑抢先）→ 广播最新版对齐 + KP 告警，效果丢弃
            applyHpEffect: async (key, kind, roll) => {
              let applied: { before: number; after: number } | null = null;
              await enqueue(roomId, async () => {
                const board = await boardFor(roomId, sessionId);
                // 落血统一走 planDamage（PC/怪物分流）+ commitBoard（乐观锁+落盘+广播）。
                const planned = planDamage(board, key, kind, roll);
                if (!planned.ok) return;
                const next = await commitBoard(roomId, sessionId, board, planned.patch);
                if (next === null) {
                  // 版本冲突：PC 掉血要告警副 Host（原怪物分支只广播不告警，这里保持一致）。
                  if (planned.target === 'pc') {
                    for (const socketId of alertTargets()) {
                      emitError(
                        io.to(socketId),
                        'E-ST-01',
                        '引擎写状态板时版本冲突，本次效果未落盘',
                      );
                    }
                  }
                  return;
                }
                applied = { before: planned.before, after: planned.after };
              });
              return applied;
            },
            applySanityEffect: async (key, sanRoll, lossHint, random) => {
              let applied: {
                lossRoll: ParsedRoll;
                loss: number;
                before: number;
                after: number;
                desc: string;
              } | null = null;
              await enqueue(roomId, async () => {
                const board = await boardFor(roomId, sessionId);
                const pc = board.pcs[key];
                if (!pc || pc.sheet.rulebook !== 'coc7' || !sessionRulebook.sanityRule) return;
                // 损失表档位以**当前 SAN** 为判定目标（同一轮多次理智检定逐条基于最新值）
                const tier = sessionRulebook.sanityRule(sanRoll, pc.sheet.san);
                const lossExpr = lossHint ?? tier.loss;
                const lossRoll = rollDice(lossExpr, {
                  random: random ?? createCsprngRandom(),
                  rulebook: sessionRulebook,
                });
                const produced = sanityLossPatch(board, key, sanRoll, lossRoll, sessionRulebook);
                if (!produced.ok) return;
                // 损失骰 DiceMsg：审计先行（已在队列内，直接 recordDice，不再嵌套入队）
                const diceRoll = await recordDice(roomId, sessionId, lossRoll, { hidden: false });
                const lock = applyStatePatch(board, produced.patch, board.version);
                if (!lock.ok) {
                  for (const socketId of alertTargets()) {
                    emitError(io.to(socketId), 'E-ST-01', '引擎写状态板时版本冲突，本次效果未落盘');
                  }
                  emitChecked(io.to(`room:${roomId}`), 'state:broadcast', {
                    stateBoard: lock.current,
                  });
                  return;
                }
                const before = pc.sheet.san;
                stateBoards.set(sessionId, lock.next);
                await saveStateBoard(layout, roomId, sessionId, lock.next);
                await persistAndDeliver(roomId, sessionId, {
                  type: 'dice',
                  roll: diceRoll,
                  hidden: false,
                });
                emitChecked(io.to(`room:${roomId}`), 'state:broadcast', { stateBoard: lock.next });
                const after = lock.next.pcs[key]?.sheet;
                if (!after || after.rulebook !== 'coc7') return;
                applied = {
                  lossRoll,
                  loss: produced.loss,
                  before,
                  after: after.san,
                  desc: lossHint ? `KP 指定损失 ${lossExpr}` : tier.desc,
                };
              });
              return applied;
            },
            // 资源计数器（T-M12-02，FR-38）：不掷骰，队列内 clamp 后乐观锁落盘广播
            applyResourceEffect: async (key, name, delta) => {
              let applied: { before: number; after: number } | null = null;
              await enqueue(roomId, async () => {
                const board = await boardFor(roomId, sessionId);
                const produced = resourcePatch(board, key, name, delta);
                if (!produced.ok) return;
                const lock = applyStatePatch(board, produced.patch, board.version);
                if (!lock.ok) {
                  for (const socketId of alertTargets()) {
                    emitError(
                      io.to(socketId),
                      'E-ST-01',
                      '引擎写状态板时版本冲突，本次资源变动未落盘',
                    );
                  }
                  emitChecked(io.to(`room:${roomId}`), 'state:broadcast', {
                    stateBoard: lock.current,
                  });
                  return;
                }
                stateBoards.set(sessionId, lock.next);
                await saveStateBoard(layout, roomId, sessionId, lock.next);
                emitChecked(io.to(`room:${roomId}`), 'state:broadcast', { stateBoard: lock.next });
                applied = { before: produced.before, after: produced.after };
              });
              return applied;
            },
            // 叙事状态（M14 / T-M14-05）：scene/facts 直落板 + 全员广播，不掷骰。
            // 决议 2：默认直落板（Host 每轮确认在实团里会退化成「什么都不做」）；
            // settings.autoApplyFacts===false 时降级为「只记录不入板」。
            // 落板前把上一版板子存进 narrativeSnapshots，供 Host 一键回滚（也回滚进度）。
            applyNarrativeEffect: async (input) => {
              const sessionNow = await readSession(layout, roomId, sessionId);
              const autoApply = sessionNow?.settings.autoApplyFacts !== false;
              let outcome: NarrativeEffectOutcome = { ok: true, note: '', applied: false };
              await enqueue(roomId, async () => {
                const board = await boardFor(roomId, sessionId);
                const prevProgress = sessionNow?.narrativeProgress;

                // 进度先算：beatId 可直接推，actId 给了就用，否则由 beat 的 actId 推导
                const modLoaded = sessionNow
                  ? await loadModule(layout, sessionNow.moduleRef).catch(() => null)
                  : null;
                const guidance = narrativeGuidanceOf(
                  modLoaded?.ok ? modLoaded.module.kpCard : DEFAULT_KP_CARD,
                );
                const beat = input.beatId
                  ? guidance?.beats.find((b) => b.id === input.beatId)
                  : undefined;
                const nextActId = input.actId ?? beat?.actId ?? prevProgress?.actId ?? null;
                const nextBeatId = input.beatId ?? prevProgress?.beatId ?? null;
                const visited = [...(prevProgress?.visited ?? [])];
                // 切到新节点时，把上一个节点记为已完成（KP 声明「推进了」的语义）
                const prevBeat = prevProgress?.beatId;
                if (prevBeat && prevBeat !== nextBeatId && !visited.includes(prevBeat)) {
                  visited.push(prevBeat);
                }

                const patch = narrativePatch(board, input.scene, input.facts);
                if (!patch.ok && nextBeatId === (prevProgress?.beatId ?? null)) {
                  // 什么都没变：不写板、不播报（避免噪声），也不算「已执行」
                  outcome = { ok: true, note: '', applied: false };
                  return;
                }

                if (patch.ok) {
                  if (!autoApply) {
                    outcome = {
                      ok: true,
                      note: '（本轮状态变更未写入状态板：autoApplyFacts 已关闭）',
                      applied: false,
                    };
                    return;
                  }
                  // 回滚快照：只留最近 20 次，避免内存无界
                  const snaps = narrativeSnapshots.get(sessionId) ?? [];
                  snaps.push({ board, progress: prevProgress });
                  if (snaps.length > 20) snaps.shift();
                  narrativeSnapshots.set(sessionId, snaps);

                  const lock = applyStatePatch(board, patch.patch, board.version);
                  if (!lock.ok) {
                    for (const socketId of alertTargets()) {
                      emitError(
                        io.to(socketId),
                        'E-ST-01',
                        'KP 写状态板时版本冲突，本次叙事状态未落盘',
                      );
                    }
                    emitChecked(io.to(`room:${roomId}`), 'state:broadcast', {
                      stateBoard: lock.current,
                    });
                    outcome = { ok: false, reason: '状态板版本冲突' };
                    return;
                  }
                  stateBoards.set(sessionId, lock.next);
                  await saveStateBoard(layout, roomId, sessionId, lock.next);
                  emitChecked(io.to(`room:${roomId}`), 'state:broadcast', {
                    stateBoard: lock.next,
                  });
                }

                if (
                  nextActId !== (prevProgress?.actId ?? null) ||
                  nextBeatId !== (prevProgress?.beatId ?? null) ||
                  visited.length !== (prevProgress?.visited?.length ?? 0)
                ) {
                  await updateNarrativeProgress(layout, roomId, sessionId, {
                    actId: nextActId,
                    beatId: nextBeatId,
                    visited,
                    updatedBy: 'kp',
                  });
                }

                // 给玩家的一行播报（不泄露 kpOnly 真相，只说发生的事实）
                const bits: string[] = [];
                if (patch.ok && patch.sceneChanged && input.scene?.name) {
                  bits.push(`场景推进：${input.scene.name}`);
                }
                if (patch.ok && patch.addedFacts.length > 0) {
                  bits.push(`记下：${patch.addedFacts.join('；')}`);
                }
                outcome = { ok: true, note: bits.join('｜'), applied: true };
              });
              return outcome;
            },
            // 规则书随会话（T-M7-04）：AI 检定骰与玩家骰走同一套判定
            rulebook: sessionRulebook,
            tracker,
            buildMessages: async () => {
              const trace = await buildPreviewTrace(layout, roomId, sessionId, {}, deps.recall);
              turnTrace = trace;
              const messages = trace.messages;
              // 战斗回合：追加一条「只叙述这个动作」的指令（M18 续作）
              if (combatCueText !== undefined) {
                messages.push({ role: 'system', content: combatCueText });
              }
              return messages;
            },
            emitDice: async (roll) => {
              await enqueue(roomId, async () => {
                const diceRoll = await recordDice(roomId, sessionId, roll, { hidden: false });
                await persistAndDeliver(roomId, sessionId, {
                  type: 'dice',
                  roll: diceRoll,
                  hidden: false,
                });
              });
            },
            emitDirectiveResult: async (content) => {
              await enqueue(roomId, () =>
                persistAndDeliver(roomId, sessionId, {
                  type: 'system',
                  subtype: 'ai_directive_result',
                  content,
                }),
              );
            },
            emitNarrationDelta: (seq, delta) => {
              emitChecked(io.to(`room:${roomId}`), 'narration:delta', { seq, delta });
            },
            finishNarration: async (_triggerSeq, content) => {
              const seq = await enqueue(roomId, () =>
                persistAndDeliver(roomId, sessionId, { type: 'narration', content }),
              );
              emitChecked(io.to(`room:${roomId}`), 'narration:done', { seq });
            },
            alertKp: (code, message) => {
              // E-AI-01 玩家无感：告警只定向 Host/副 Host（TDD §11；T-M8-06 副 Host 代行）
              for (const socketId of alertTargets()) {
                emitError(io.to(socketId), code, message);
              }
            },
            recordDirective: (ev) => {
              recordDirectiveFailure(roomId, sessionId, ev);
            },
            notifyFallback: async () => {
              await enqueue(roomId, () =>
                persistAndDeliver(roomId, sessionId, {
                  type: 'system',
                  subtype: 'notice',
                  content: 'KP 指令协议本轮停用，请玩家使用 .r 手动掷骰',
                }),
              );
            },
            // 整轮零可见叙事（2026-10-22 P0）：落玩家可见提示 + 收尾信号，不落空气泡。
            // 提示只说人话，不带内部失败原因/指令块原文（E-AI-01 玩家无感）。
            notifyEmptyTurn: async () => {
              await finishTurnWithNotice(roomId, sessionId, 'KP 暂未回应，请稍后再试');
            },
          },
          options,
        );
        // AI 梗概提案（T-M11-04，ADR-3-09 链外）：回合完成后判断，不占主叙事循环。
        // 开关 settings.aiSynopsis（默认关）；trim>0 才生成；失败静默回退无提案。
        if (session?.settings.aiSynopsis === true && turnTrace) {
          const s5 = turnTrace.stages.find((s) => s.name === 'S5-history-trim');
          const detail = s5?.detail as { total?: number; kept?: number } | undefined;
          if (detail && (detail.total ?? 0) > (detail.kept ?? 0)) {
            void proposeSynopsis({
              layout,
              roomId,
              sessionId,
              totalMessages: detail.total ?? 0,
              keptMessages: detail.kept ?? 0,
              keepCount: session.settings.maxHistoryMessages,
              llm,
              chat,
              recordLlmCall: (latencyMs, usage) =>
                metrics.recordLlmCall(sessionId, latencyMs, usage),
              recordLlmFailure: (latencyMs) => metrics.recordLlmFailure(sessionId, latencyMs),
            })
              .then((proposal) => {
                if (!proposal) return;
                for (const socketId of alertTargets()) {
                  emitChecked(io.to(socketId), 'synopsis:proposed', {
                    sessionId,
                    proposal: proposal.proposal,
                    createdAt: proposal.createdAt,
                  });
                }
              })
              .catch(() => undefined); // 链外尽力而为
          }
        }
      } catch (err) {
        // buildMessages/持久化侧未预期失败：回合终止（消息主链路不受影响）
        console.error('[gateway] AI 回合失败：', err);
        // 内部错误细节只给 Host/副 Host（玩家无感）
        for (const socketId of alertTargets()) {
          emitError(io.to(socketId), 'E-SRV-01', 'AI 回合内部错误');
        }
        // 房间内所有人：收尾信号 + 一条玩家可见的失败提示（2026-10-22 P0：
        // 玩家触发的回合绝不允许「发出去的消息石沉大海」）
        await finishTurnWithNotice(roomId, sessionId, 'KP 回应失败，请稍后再试');
      } finally {
        aiRounds.set(roomId, (aiRounds.get(roomId) ?? 0) + 1);
      }
    });
  }

  /** ai:invoke 显式触发（TDD §4.1）：player+，每人每轮 1 次（D-07 轮定义） */
  async function handleAiInvoke(socket: Socket): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      emitError(socket, 'E-ROOM-01', '尚未加入房间');
      return;
    }
    if (me.role === 'observer') {
      emitError(socket, 'E-ROOM-01', '观察者不能请求 KP 响应');
      return;
    }
    if (!deps.llm || !deps.chat) {
      emitError(socket, 'E-ROOM-01', 'AI 功能未启用');
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      emitError(socket, 'E-ROOM-01', '尚未开团，KP 无法响应');
      return;
    }
    const round = aiRounds.get(me.roomId) ?? 0;
    const invoked = memberInvokeRound.get(me.roomId) ?? new Map<string, number>();
    if (invoked.get(me.memberId) === round) {
      emitError(socket, 'E-ROOM-01', '每人每轮只能请求一次 KP 响应');
      return;
    }
    invoked.set(me.memberId, round);
    memberInvokeRound.set(me.roomId, invoked);

    const lastSeq = seqCounters.get(sessionId) ?? 0;
    scheduleAiTurn(me.roomId, sessionId, lastSeq, { alwaysFinish: true });
  }

  /** KP prompt 预览（T-M2-05，FR-13）：host only，trace 定向回请求 socket；seq 语义见 PreviewOptions */
  async function handlePreviewPrompt(socket: Socket, data: KpPreviewPromptPayload): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      emitError(socket, 'E-ROOM-01', '尚未加入房间');
      return;
    }
    if (me.role !== 'host') {
      emitError(socket, 'E-ROOM-01', '仅 Host 可预览 prompt');
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    if (!room?.activeSessionId) {
      emitError(socket, 'E-ROOM-01', '尚未开团，暂无 prompt 可预览');
      return;
    }
    const trace = await buildPreviewTrace(
      layout,
      me.roomId,
      room.activeSessionId,
      { seq: data.seq },
      deps.recall,
    );
    emitChecked(socket, 'kp:promptPreview', { pipeline: trace });
  }

  /**
   * 房内实时指标（T-M6-03/05，FR-13 / R-01 / R-02）：host only，会话级口径，
   * 定向回请求 socket（不广播——其他成员不该看到本团的 token/成本与暗骰计数）。
   *
   * 为什么房内要再开一条：`GET /metrics` 走管理面令牌，前端不带 X-Admin-Token，
   * 且它给的是全局数、不带会话维度。控制台要的是「本会话现在烧了多少钱」。
   * 指令成功率直接取本会话 tracker（R-01 唯一口径，不另起一套统计）。
   */
  async function handleMetrics(socket: Socket, data: KpMetricsPayload): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) {
      emitError(socket, 'E-ROOM-01', '尚未加入房间');
      return;
    }
    if (me.role !== 'host') {
      emitError(socket, 'E-ROOM-01', '仅 Host 可查看实时指标');
      return;
    }
    const room = await readRoomFile(layout, me.roomId);
    const sessionId = data.sessionId ?? room?.activeSessionId;
    if (!sessionId) {
      emitError(socket, 'E-ROOM-01', '尚未开团，暂无指标可看');
      return;
    }
    // 显式指定会话时必须属于本房：房内事件不得跨房读指标（只比默认路径多一次读盘）
    if (
      data.sessionId !== undefined &&
      (await readSession(layout, me.roomId, sessionId)) === null
    ) {
      emitError(socket, 'E-ROOM-01', '会话不存在');
      return;
    }
    const tracker = trackers.get(sessionId);
    const directives = tracker
      ? { attempts: tracker.totals.attempts, successes: tracker.totals.successes }
      : { attempts: 0, successes: 0 };
    emitChecked(socket, 'kp:metricsResult', metrics.sessionSnapshot(sessionId, directives));
  }

  async function handleDisconnect(socket: Socket): Promise<void> {
    const me = presence.get(socket.id);
    if (!me) return;
    presence.delete(socket.id);

    const sockets = memberSockets.get(me.memberId);
    if (sockets) {
      sockets.delete(socket.id);
      if (sockets.size === 0) memberSockets.delete(me.memberId);
      else return; // 同一成员还有其他连接在线，不算离开
    }

    const online = roomMembers.get(me.roomId);
    if (online) {
      online.delete(me.memberId);
      if (online.size === 0) roomMembers.delete(me.roomId);
    }
    // ai:invoke 配额记录随成员离开清理，防 Map<memberId, round> 长期驻留内存
    const invoked = memberInvokeRound.get(me.roomId);
    if (invoked) {
      invoked.delete(me.memberId);
      if (invoked.size === 0) memberInvokeRound.delete(me.roomId);
    }
    const hosts = roomHostSockets.get(me.roomId);
    if (hosts) {
      hosts.delete(socket.id);
      if (hosts.size === 0) roomHostSockets.delete(me.roomId);
    }

    const room = await readRoomFile(layout, me.roomId);
    const sessionId = room?.activeSessionId;
    if (sessionId) {
      const name = me.name;
      await enqueue(me.roomId, () =>
        persistAndDeliver(me.roomId, sessionId, {
          type: 'system',
          subtype: 'leave',
          content: `${name} 离开了房间`,
        }),
      );
    }
    // room:sync：离线者必须从其余成员的成员栏消失（成员名映射失效会退回 memberId 直显）
    await emitRoomSync(me.roomId);
  }

  /**
   * Host 转让（T-M8-06，FR-26，设计 §5.5）：当前 Host 出示 hostToken，把 Host 身份
   * 让给同房间另一名**在线**成员。效果链：members.json 角色换位 → 在线 presence 升降级 →
   * hostToken 轮换（旧 token 立即失效，防离任 Host 凭旧凭据回收）→ room.hostAuth='member'
   * （新 Host 重连凭成员角色标记 + memberId 恢复，无需再持 token）→ 全房 notice 广播。
   * 目标若原为副 Host，副 Host 标记顺带清空（一身不二职）。
   */
  async function transferHost(
    roomId: string,
    hostToken: string,
    toMemberId: string,
  ): Promise<{ ok: true; memberId: string } | { ok: false; code: ErrorCode; message: string }> {
    return enqueue(roomId, async () => {
      const room = await readRoomFile(layout, roomId);
      if (!room) return { ok: false, code: 'E-ROOM-01' as const, message: '房间不存在' };
      if (hostToken !== room.hostToken) {
        return { ok: false, code: 'E-ROOM-01' as const, message: 'hostToken 不匹配' };
      }
      const members = await readMembers(layout, roomId);
      const target = members.find((m) => m.id === toMemberId);
      if (!target) return { ok: false, code: 'E-ROOM-01' as const, message: '目标成员不存在' };
      if (target.role === 'host') {
        return { ok: false, code: 'E-ROOM-01' as const, message: '目标已是 Host' };
      }
      if (target.role === 'observer') {
        return { ok: false, code: 'E-ROOM-01' as const, message: '观察者不能接任 Host' };
      }
      if (!roomMembers.get(roomId)?.has(toMemberId)) {
        return { ok: false, code: 'E-ROOM-01' as const, message: '目标成员不在线' };
      }

      // 角色换位（先记住离任 Host，members.json 更新后用于 presence 降级）
      const formerHostIds = members.filter((m) => m.role === 'host').map((m) => m.id);
      for (const id of formerHostIds) await updateMemberRole(layout, roomId, id, 'player');
      await updateMemberRole(layout, roomId, toMemberId, 'host');
      for (const id of formerHostIds) setPresenceRole(roomId, id, 'player');
      setPresenceRole(roomId, toMemberId, 'host');

      await saveRoomFile(layout, {
        ...room,
        hostToken: generateHostToken(),
        hostAuth: 'member',
        ...(room.coHostMemberId === toMemberId ? { coHostMemberId: null } : {}),
      });
      const sessionId = room.activeSessionId;
      if (sessionId) {
        await persistAndDeliver(roomId, sessionId, {
          type: 'system',
          subtype: 'notice',
          content: `Host 已转让给 ${target.name}`,
        });
      }
      // room:sync：角色换位必须到达全员成员栏（原 Host 降为玩家、新 Host 标记）
      await emitRoomSync(roomId);
      return { ok: true, memberId: toMemberId };
    });
  }

  /**
   * 副 Host 设置/撤销（T-M8-06，FR-26）：房间级角色标记（coHostMemberId），不发新 token。
   * 权限面 = 快照 + 状态编辑（canModerateState）；Host 在线与否不影响（掉线代行即此）。
   */
  async function setCoHost(
    roomId: string,
    hostToken: string,
    memberId: string | null,
  ): Promise<{ ok: true } | { ok: false; code: ErrorCode; message: string }> {
    return enqueue(roomId, async () => {
      const room = await readRoomFile(layout, roomId);
      if (!room) return { ok: false, code: 'E-ROOM-01' as const, message: '房间不存在' };
      if (hostToken !== room.hostToken) {
        return { ok: false, code: 'E-ROOM-01' as const, message: 'hostToken 不匹配' };
      }
      if (memberId !== null) {
        const target = (await readMembers(layout, roomId)).find((m) => m.id === memberId);
        if (!target) return { ok: false, code: 'E-ROOM-01' as const, message: '目标成员不存在' };
        if (target.role === 'host') {
          return { ok: false, code: 'E-ROOM-01' as const, message: 'Host 无需副 Host 标记' };
        }
        if (target.role === 'observer') {
          return { ok: false, code: 'E-ROOM-01' as const, message: '观察者不能任副 Host' };
        }
        if (!roomMembers.get(roomId)?.has(memberId)) {
          return { ok: false, code: 'E-ROOM-01' as const, message: '目标成员不在线' };
        }
      }
      const previous = room.coHostMemberId ?? null;
      await saveRoomFile(layout, { ...room, coHostMemberId: memberId });
      const sessionId = room.activeSessionId;
      if (sessionId && previous !== memberId) {
        const nameOf = async (id: string): Promise<string> =>
          (await readMembers(layout, roomId)).find((m) => m.id === id)?.name ?? id;
        const content =
          memberId === null
            ? previous === null
              ? '副 Host 状态未变化'
              : `副 Host（${await nameOf(previous)}）已撤销`
            : `${await nameOf(memberId)} 已任副 Host`;
        if (content !== '副 Host 状态未变化') {
          await persistAndDeliver(roomId, sessionId, {
            type: 'system',
            subtype: 'notice',
            content,
          });
        }
      }
      return { ok: true };
    });
  }

  /** 在线成员的 presence 角色升降级（T-M8-06 转让）：该成员的全部连接 + Host socket 表同步 */
  function setPresenceRole(roomId: string, memberId: string, role: MemberRole): void {
    const sockets = memberSockets.get(memberId);
    if (!sockets) return;
    for (const socketId of sockets) {
      const p = presence.get(socketId);
      if (p && p.roomId === roomId) p.role = role;
    }
    const hosts = roomHostSockets.get(roomId) ?? new Set<string>();
    if (role === 'host') {
      for (const socketId of sockets) hosts.add(socketId);
    } else {
      for (const socketId of sockets) hosts.delete(socketId);
    }
    if (hosts.size > 0) roomHostSockets.set(roomId, hosts);
    else roomHostSockets.delete(roomId);
  }

  return {
    async close(): Promise<void> {
      io.disconnectSockets(true);
      io.removeAllListeners();
    },
    transferHost,
    setCoHost,
    directiveStats(): { attempts: number; successes: number; rate: number } {
      let attempts = 0;
      let successes = 0;
      for (const tracker of trackers.values()) {
        const totals = tracker.totals;
        attempts += totals.attempts;
        successes += totals.successes;
      }
      return { attempts, successes, rate: attempts === 0 ? 1 : successes / attempts };
    },
  };
}
