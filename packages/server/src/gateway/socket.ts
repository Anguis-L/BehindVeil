import { appendFile, mkdir } from 'node:fs/promises';
import { monsterSaveBonusOf } from '@behindveil/shared';
import { Server, type Socket } from 'socket.io';
import {
  CLIENT_EVENT_SCHEMAS,
  CONDITION_LABELS,
  PROTOCOL_VERSION,
  TOKEN_MON_PREFIX,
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
  emptyNarrativeProgress,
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
import { resolveNarrativeProgress } from '../domain/narrative/progress.js';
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
import { isMagicalWeapon } from '../domain/combat/magic-items.js';
import {
  conditionsOf,
  spellEffectsOf,
  withConditions,
  withSpellEffects,
} from '../domain/combat/condition-source.js';
import { conditionImmunityOf } from '../domain/combat/condition-immunity.js';
import { monsterImmunityNotices } from '../domain/combat/condition-immunity-notice.js';
import { effectsOf, tickConditionRounds } from '../domain/combat/conditions.js';
import {
  burningTick,
  damageOnSuccessfulSave,
  suffocationExhaustionGain,
} from '../domain/combat/hazards.js';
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
import { hitDicePoolOf, planLongRest, planShortRest } from '../domain/combat/rest.js';
import { chooseOption, generateOptions, attacksPerTurnOf } from '../domain/combat/tactics.js';
import {
  applyRechargeRolls,
  applySpecialActionRolls,
  mergeTacticalOptions,
  planSpecialAction,
  specialActionOptions,
  specialActionStatusPatch,
  type RolledResult,
} from '../domain/combat/special-actions.js';
import {
  extraDamageOnHit,
  isDragonBreath,
  saveAdvantageAgainst,
  STAFF_RECHARGE_EXPR,
  staffChargesToRecharge,
  wearsItem,
} from '../domain/combat/item-effects.js';
import { dnd5eSaveModifier, skillValidationErrorOfSheet } from '../domain/rulebook/dnd5e.js';
import {
  applySpellEffects,
  attackBonusExprOf,
  clearSpellEffects,
  conditionExpiresAt,
  mergeConditions,
  planLesserRestoration,
  planSpellEffects,
  saveBonusExprOf,
  spellModelStatusOf,
  spellSaveAdvantageSourcesOf,
} from '../domain/combat/spell-effects.js';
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
import {
  consumableEffectOf,
  consumableUseError,
  consumeAt,
  potionNotice,
} from '../domain/stateboard/item-use.js';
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
  CombatLongRestPayload,
  CombatRollInitiativePayload,
  CombatShortRestPayload,
  CombatStartPayload,
  CombatSurpriseSide,
  ConditionState,
  BattleMapState,
  DiceRollPayload,
  ItemUsePayload,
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

/**
 * P2-30：回滚时**要不要把状态板恢复到快照内容**。
 *
 * - `boardChanged === true` ⇒ 这一步改过板 ⇒ 恢复快照（原行为）；
 * - `boardChanged === false` ⇒ 只改了剧情进度 ⇒ **不恢复板**（否则抹掉快照之后的
 *   非叙事板变化）；
 * - **`undefined`（旧快照没有该字段）⇒ 按 `true`**（零迁移 + 保守：保持原行为）。
 *
 * ⚠️ 它只决定「**板内容取谁**」；`state:broadcast` **无论哪种都照发**（前端靠版本号变化
 * 判定回滚成功并重拉进度）—— 详见 `handleNarrativeRevert` 里的长注释。
 */
export function snapshotRestoresBoard(snap: { boardChanged?: boolean }): boolean {
  return snap.boardChanged !== false;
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
  /**
   * 副 Host 的 memberId（M25 / P2-3）。前端 `canHost` 靠它认出「role 仍是 player、
   * 但服务端已同权」的那种成员——没有这个字段，副 KP 的界面永远拿不到 Host 面板。
   */
  coHostMemberId?: string | null;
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
      /**
       * 这一步**是否改过状态板**（P2-30）。
       *
       * `handleNarrativeRevert` 原来**无条件整板恢复**（`...snap.board`）✗ ⇒
       * 把「快照之后、回滚之前」发生的**非叙事板变化**（Host 改令牌、战斗扣血…）一起抹掉 ✗。
       * 只改进度的推进（`boardChanged:false`）**不该退板** ✓。
       *
       * **optional 且缺省按 `true`**（零迁移 + 保守）：旧快照没有该字段 ⇒ 保持原行为 ✓。
       */
      boardChanged?: boolean;
    }>
  >();
  /**
   * 给 AI 的**一次性**提示（P1-13）：`sessionId → 提示文本`。
   *
   * 为什么不用 `emitDirectiveResult`：那会落一条 `ai_directive_result` SystemMsg ⇒ **玩家看得见** ✗，
   * 而提示里带 `b-hideout-outer` 这类**模组内部 slug**（E-AI-01 细节只走 KP 端，玩家无感 ✓）。
   * 机制与 `combatCueText` 同款：`buildMessages` 里作为一条 system 消息追加，
   * **不落盘**、**用一次即清**（否则它会一直粘在上下文里，变成过时指令 ✗）。
   */
  const narrativeHints = new Map<string, string>();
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
      case 'combat:short-rest':
        await handleCombatShortRest(socket, payload as CombatShortRestPayload, ack);
        return;
      case 'combat:long-rest':
        await handleCombatLongRest(socket, payload as CombatLongRestPayload, ack);
        return;
      case 'combat:condition':
        await handleCombatCondition(socket, payload as CombatConditionPayload, ack);
        return;
      case 'item:use':
        await handleItemUse(socket, payload as ItemUsePayload, ack);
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
   *
   * ⚠️ 两个字段是**两层**，别混（M25 / P2-20 的层次混用缺陷就是混了这两个）：
   * - `members` = **持久化名册**（`members.json`）：**离开不会把人删掉**；
   * - `onlineMemberIds` = **当前有活连接**的成员（内存态 `roomMembers`）：**最后一条连接断开就移除**。
   *   界面曾有「选择接任成员（**在线**）」下拉却列名册 ⇒ 离线者也出现在「在线」列表里、
   *   点了被 400。修法是**服务端把在线态如实下发**（它是权威），前端**只渲染不推断**。
   */
  async function emitRoomSync(roomId: string): Promise<void> {
    const [room, members] = await Promise.all([
      readRoomFile(layout, roomId),
      readMembers(layout, roomId),
    ]);
    emitChecked(io.to(`room:${roomId}`), 'room:sync', {
      members,
      /**
       * 在线成员（M25 / P2-20）：直接来自 `roomMembers` —— 它**语义就是「在线」**，不是近似：
       * 加入即 `add`（见 room:join），断线时**只有该成员最后一条连接关闭**才 `delete`
       * （`handleDisconnect` 里「同一成员还有其他连接在线，不算离开」那条早退），
       * 且**纯内存、不落盘**（进程重启后为空 = 没人在线，符合事实；单进程部署不会分裂）。
       * 服务端本就把它当权威用在：满员判定、Host 转让目标校验、副 Host 目标校验。
       *
       * 注意它与 `coHostMemberId` **不是一回事**：后者是**身份**（落盘 room.json，
       * 副 Host 断线后身份仍在），这里说的是**连接**。
       */
      onlineMemberIds: [...(roomMembers.get(roomId) ?? [])],
      activeSessionId: room?.activeSessionId ?? null,
      // 副 Host 身份（M25 / P2-3）：前端所有 Host 面板都以它判定 `canHost`。
      // 少了这一项，被指定的副 KP 在界面上永远等不到权限（服务端却已经放行）。
      coHostMemberId: room?.coHostMemberId ?? null,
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
      // 副 Host 身份（M25 / P2-3）：进房即带回，前端才谈得上 `canHost`
      coHostMemberId: roomFile.coHostMemberId ?? null,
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

      // P0-10 接线：技能名校验（与其余 5 条写入路径同一口径）。
      // `state:update` 是 Host 在状态板上直接改卡；技能名写错以前会**静默失效**
      // （未知技能被当成「没有这个熟练项」）。这里**给人话、不落板**。
      const sheetSkillReject = Object.values(data.patch.pcs ?? {})
        .map((pc) => (pc.sheet === undefined ? null : skillValidationErrorOfSheet(pc.sheet)))
        .find((msg) => msg !== null);
      if (sheetSkillReject !== null && sheetSkillReject !== undefined) {
        await persistAndDeliver(me.roomId, sessionId, {
          type: 'system',
          subtype: 'notice',
          content: `⚠️ 状态板更新被拒：${sheetSkillReject}`,
        });
        return;
      }

      // **怪物状态免疫提醒（P1-11）——不拦，但必须说** ✓
      //
      // 与上面那条 `sheetSkillReject` 的差别：**技能名写错是错，免疫不是**。
      // `state:update` 是 Host 的**显式覆盖**（整块覆盖语义）；**免疫是规则、不是权限** ——
      // Host 恰恰是那个可以在自己桌面上说「这次算例外」的人，平台不该替他做决定。
      // 但「不拦」≠「不说」：**规则被覆盖这件事必须可见**，否则就是平台装作没这回事。
      // ⇒ 走 `persistAndDeliver` 的 `system/notice`（**界面可见**，不是 console）。
      const immunityNotes = monsterImmunityNotices(board, board.map, data.patch);
      for (const note of immunityNotes) {
        await persistAndDeliver(me.roomId, sessionId, {
          type: 'system',
          subtype: 'notice',
          content: `⚠️ ${note}（已按你的手改落上）`,
        });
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
          // 体型（M25 / P1-9）：实例上有（卡→实例那一环是通的 ✓），必须带进令牌/落点，
          // 否则青龙/枭熊/食人魔在板上只占 1 格 ⇒ 距离与掩体全错。
          // 三处（板面同步 syncTokens / 建图 initMap / 切图 rebuildTokens）**同一口径**。
          ...(m.size !== undefined ? { size: m.size } : {}),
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
          // 体型（M25 / P1-9）：实例上有（卡→实例那一环是通的 ✓），必须带进令牌/落点，
          // 否则青龙/枭熊/食人魔在板上只占 1 格 ⇒ 距离与掩体全错。
          // 三处（板面同步 syncTokens / 建图 initMap / 切图 rebuildTokens）**同一口径**。
          ...(m.size !== undefined ? { size: m.size } : {}),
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
        // 豁免修正走**唯一推导**（`dnd5eSaveModifier`：属性调整 + 熟练 + **物品豁免加值**，
        // 如防护戒指 +1，M25 / P2-7）。这里曾经内联算——内联就是漏掉物品加值的那个口子。
        // 怪物（P1-10）：踩陷阱的也可以是怪 ⇒ 走卡上的豁免加值（缺省仍是 +0 ✓）。
        const trapMonster = data.tokenId.startsWith('mon:')
          ? mapLock.next.monsters?.[data.tokenId.slice('mon:'.length)]
          : undefined;
        const base =
          sheet !== undefined && sheet.rulebook === 'dnd5e'
            ? dnd5eSaveModifier(sheet, trap.saveAbility)
            : (monsterSaveBonusOf(trapMonster, trap.saveAbility) ?? 0);
        const pcConditions = conditionsOf(mapLock.next, mapLock.next.map ?? synced, data.tokenId);
        // 祝福术等：豁免额外一颗骰（P2-10）——踩陷阱的是**防守方**
        const trapBonus = saveBonusExprOf(mapLock.next, mapLock.next.map ?? synced, data.tokenId);
        const savePlan = resolveSave({
          base,
          ability: trap.saveAbility,
          conditions: pcConditions,
          dc: trap.dc,
          cover: 'none',
          ...(trapBonus !== undefined ? { bonusExpr: trapBonus } : {}),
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
        // 一次性效果（神导术/抵抗术，P2-12）：这次豁免**掷了骰**就是把它用掉了 → 清掉 + 播报
        // （自动失败/不可选为目标时没掷骰 → 不算用掉）
        if (autoFailReason === undefined) {
          await consumeUsedSpellEffects(me.roomId, sessionId, [data.tokenId]);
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

      // 祝福术等：**攻击者**身上的效果给攻击检定额外一颗骰（P2-10）
      const attackerBonusExpr = attackBonusExprOf(board, board.map, attackerId);
      const resolution = resolveAttack({
        ...(attackerBonusExpr !== undefined ? { bonusExpr: attackerBonusExpr } : {}),
        attacker: {
          conditions: attackerConditions,
          attackBonus: attackBonusOf(board, attackerId),
          ...(attackerDamageExpr !== undefined ? { damageExpr: attackerDamageExpr } : {}),
          ...(weapon?.damageType !== undefined ? { damageType: weapon.damageType } : {}),
          // 魔法武器（M25 / P1-2）：+1 武器的攻击加值/伤害加值已由
          // attackBonusOf / damageExprOf 带进来（见 battlemap/opportunity.ts），
          // 这里只补「这次攻击算不算魔法攻击」——决定目标「非魔法攻击抗性」是否让路。
          // 怪物拿不到武器 → 非魔法（缺省口径）。
          ...(isMagicalWeapon(weapon) ? { magical: true } : {}),
        },
        defender: {
          conditions: defenderConditions,
          ac: armorClassOf(board, data.targetTokenId),
          // 回避标记在这里接上：T-M20-08 让 planAttack 认识 dodging，这里把令牌上的状态喂进去
          dodging: targetToken.slots?.dodging === true,
          ...(targetMonster?.resistances !== undefined
            ? { resistances: targetMonster.resistances }
            : {}),
          // 「只对非魔法攻击生效」的抗性（M25 / P1-2）：交给 resolveAttack → applyDamageRules，
          // 由它按攻击方 `magical` 决定是否让路（本层不预先剔除，判定只有一处）。
          ...(targetMonster?.nonmagicalResistances !== undefined
            ? { nonmagicalResistances: targetMonster.nonmagicalResistances }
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
        /**
         * **5 = 当前唯一口径**：`PcWeaponSchema`（`shared/src/domain.ts`）**没有 `reachFt`**，
         * `web/src/item-tools.ts` 的武器白名单也不收它（`item-tools.test.ts` 还明确断言
         * 卡上写的 `reachFt` 会被 dropped）⇒ PC 侧今天只可能是 5 尺。
         * **长柄武器（10 尺）将来要加 `PcWeaponSchema.reachFt`**，并在这里改成
         * `weapon?.reachFt ?? 5` —— 不要把长柄静默按 5 处理 ✗。
         */
        reachFt: 5,
        /**
         * 近战武器攻击必须够得着（P0-12）：战锤在 140 尺外点「攻击」曾能照常掷骰并扣动作 ✗。
         * 远程早有 `ranged` 那支；缺的是近战这一支。**法术不受影响** —— `cast.ts` 的
         * `reachFt: 5` 另有语义（5 尺自动重击），它不传这个标志 ✓。
         * ⚠️ 前端**不做**按钮禁用：攻击面板只发「打谁」，武器是服务端 `weaponOf` 选的，
         * 前端要判就得复制这套选择逻辑 = 第二处口径 ✗。⇒ 靠服务端拒绝 + 可读文案（下面
         * `resolution.blocked` 会显示在 `error` 里）。**`blocked` 在 `spendTokenAction` 之前**
         * ⇒ 动作不会被白扣 ✓。
         */
        enforceMeleeReach: true,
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

            /**
             * 光明使者的额外光耀（M25 / P2-2）。
             *
             * **为什么不拼进武器伤害表达式**：拼进去会让这 1d6 光耀跟着本体（钝击/穿刺）
             * 一起过同一次 `applyDamageRules`——骷髅易伤钝击却不动光耀、怨灵免疫黯蚀但
             * 不免疫光耀；合成一份 total 就把两种伤害类型的抗性/免疫/易伤混算了。
             * 所以这里是**第二条独立骰 + 独立抗性结算 + 独立落板**（重击时额外骰同样翻倍，
             * 与「武器伤害骰在重击时翻倍」同一口径）。
             */
            const attackerPc = attackerId.startsWith('pc:')
              ? board.pcs[attackerId.slice('pc:'.length)]
              : undefined;
            const targetMonster = data.targetTokenId.startsWith('mon:')
              ? board.monsters?.[data.targetTokenId.slice('mon:'.length)]
              : undefined;
            const extras = extraDamageOnHit({
              weapon:
                attackerPc !== undefined && attackerPc.sheet.rulebook === 'dnd5e'
                  ? weaponOf(board, attackerId)
                  : undefined,
              targetType: targetMonster?.type,
            });
            for (const extra of extras) {
              const extraExpr = isCrit ? critDamageExpr(extra.expr) : extra.expr;
              const extraRoll = rollDice(extraExpr, { random, rulebook });
              const extraDice = await recordDice(me.roomId, sessionId, extraRoll, {
                hidden: false,
              });
              await persistAndDeliver(me.roomId, sessionId, {
                type: 'dice',
                roll: extraDice,
                hidden: false,
              });
              const extraApplied = applyDamageRules({
                total: extraRoll.total,
                damageType: extra.type,
                ...(targetMonster?.resistances !== undefined
                  ? { resistances: targetMonster.resistances }
                  : {}),
                ...(targetMonster?.immunities !== undefined
                  ? { immunities: targetMonster.immunities }
                  : {}),
                ...(targetMonster?.vulnerabilities !== undefined
                  ? { vulnerabilities: targetMonster.vulnerabilities }
                  : {}),
              });
              const extraPlanned = planDamage(board, data.targetTokenId, 'damage', {
                ...({} as ParsedRoll),
                total: extraApplied.hpDamage,
              });
              if (extraPlanned.ok) {
                const nextExtra = await commitBoard(
                  me.roomId,
                  sessionId,
                  board,
                  extraPlanned.patch,
                );
                if (nextExtra !== null) {
                  board = nextExtra;
                  damageDealt += extraPlanned.applied;
                  notes.push(
                    `${extra.reason}：${extraExpr} = ${extraRoll.total}，造成 ${extraPlanned.applied} 点（${extraPlanned.before}→${extraPlanned.after}）`,
                  );
                }
              }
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
   * 把一次治疗落到状态板（M24 补漏，2026-10-31）。
   *
   * 修的是什么：`cast.ts` 的 `TargetResolution` 早就带 `healing?: { expr }`，
   * 但**网关从来不读它**——`handleCombatCast` 只处理 attack / save / auto 三种结算，
   * 于是 7 个治疗法术（疗伤术/治愈真言/治疗祷言/活力灵光/群体治愈真言/群体疗伤术/
   * 再生术）在真实路径上**一次都没给任何人回过血**。世界书里写着「治疗药水 2d4+2」，
   * 玩家施疗伤术却什么都不发生——这比没有功能更糟，因为它看起来像功能坏了。
   *
   * 与 `landSpellDamage` 同一套落板口径（`planDamage` → `commitBoard`），
   * 只是 kind 是 'heal'：`hpPatch` 会做 clamp 到 max、脱离昏迷、**清零死亡豁免**
   * （`healResetsDeathSaves`）。怪物没有 HP 上限之外的恢复概念，`planDamage`
   * 对 `mon:` + heal 返回 `heal-on-monster`，这里如实报出而不是静默吞掉。
   */
  /**
   * 用掉「一次性」法术效果（神导术/抵抗术，P2-12）：**清掉 + 播报**。
   *
   * 两条路**共用这一处实现**：KP 检定走 `runAiTurn` 的 `consumeSpellEffect` 端口；
   * 豁免这条路（陷阱 / 特殊动作 / 法术豁免 / 专注豁免）走网关侧的四个调用点。
   * 清除一律经 `condition-source.ts` 的 `withSpellEffects`（PC 进状态板、怪物挂令牌），
   * 文案取效果自己的 `label`（**不维护第二张法术名单**）。
   *
   * **清了必须播**：清了却不告诉玩家，下一次检定没加成时会以为引擎坏了（静默失败的另一面）。
   */
  async function consumeUsedSpellEffects(
    roomId: string,
    sessionId: string,
    tokenIds: readonly string[],
  ): Promise<void> {
    let board = stateBoards.get(sessionId);
    for (const tokenId of tokenIds) {
      if (board === undefined) return;
      const currentEffects = spellEffectsOf(board, board.map, tokenId);
      const used = currentEffects.filter((e) => e.expiresOn === 'used');
      if (used.length === 0) continue;
      const patch = withSpellEffects(
        board,
        board.map,
        tokenId,
        clearSpellEffects(currentEffects, 'used').spellEffects ?? [],
      );
      if (patch === null) continue;
      const lock = applyStatePatch(board, patch, board.version);
      if (!lock.ok) continue;
      board = lock.next;
      stateBoards.set(sessionId, board);
      await saveStateBoard(layout, roomId, sessionId, board);
      const labels = used
        .map((e) => {
          const expr = e.checkBonusExpr ?? e.saveBonusExpr ?? e.attackSaveBonusExpr ?? '';
          return `${e.label} 的 ${expr} 已用于本次检定`;
        })
        .join('；');
      await persistAndDeliver(roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        content: `✨ ${labels}`,
      });
    }
  }

  /**
   * P2-19：**到期档统一管住条件**——清掉「按 `spellId` 反查、到期档命中本次 `when`」的条件。
   *
   * 唯一判据是 `conditionExpiresAt`（`spell-effects.ts`）；**短休与长休共用这一个入口**，
   * 不在两支各写一遍。**没有 `spellId` 的旧条件（Host 手写）与 `rounds` 型条件都不动**（零迁移）。
   * 返回清掉的条数（供播报）。
   */
  async function expireSpellConditions(
    roomId: string,
    sessionId: string,
    when: 'short_rest' | 'long_rest',
  ): Promise<number> {
    let board = stateBoards.get(sessionId);
    if (board === undefined) return 0;
    let cleared = 0;
    // 类型取自函数签名本身（`board.map` 是 schema 推断类型，与手写类型不完全同构）
    const mapOf = board.map as Parameters<typeof conditionsOf>[1];
    const tokenIds = [
      ...Object.keys(board.pcs).map((key) => `pc:${key}`),
      ...(board.map?.tokens.map((t) => t.id) ?? []),
    ];
    for (const tokenId of tokenIds) {
      const current = conditionsOf(board, mapOf, tokenId);
      const doomed = current.filter((c) => conditionExpiresAt(c, when));
      if (doomed.length === 0) continue;
      const patch = withConditions(
        board,
        mapOf,
        tokenId,
        current.filter((c) => !doomed.includes(c)),
      );
      if (patch === null) continue;
      const lock = applyStatePatch(board, patch, board.version);
      if (!lock.ok) continue;
      board = lock.next;
      stateBoards.set(sessionId, board);
      await saveStateBoard(layout, roomId, sessionId, board);
      cleared += doomed.length;
    }
    return cleared;
  }

  /**
   * 这个令牌对应的**怪物卡**有没有「不需要睡眠」（P2-19）：**只读数据，不写死生物类型**
   * （亡灵/精灵是「不需要睡眠」，不是引擎里的名单）。PC 侧没有种族字段 → 一律 `false`（本轮不覆盖）。
   */
  function sleepImmuneOf(board: StateBoard, tokenId: string): boolean {
    if (!tokenId.startsWith(TOKEN_MON_PREFIX)) return false;
    return board.monsters?.[tokenId.slice(TOKEN_MON_PREFIX.length)]?.sleepImmune === true;
  }

  async function landSpellHealing(
    roomId: string,
    sessionId: string,
    board: StateBoard,
    targetTokenId: string,
    amount: number,
    notes: string[],
  ): Promise<{ board: StateBoard; applied: number }> {
    if (amount <= 0) {
      notes.push('治疗量为 0，未落板');
      return { board, applied: 0 };
    }
    const planned = planDamage(board, targetTokenId, 'heal', {
      ...({} as ParsedRoll),
      total: amount,
    });
    if (!planned.ok) {
      // heal-on-monster 是真实可能发生的（KP 让怪物「自愈」），要能看出原因
      notes.push(
        planned.reason === 'heal-on-monster'
          ? '怪物没有治疗结算通道，治疗未落板'
          : '目标已不在状态板上，治疗未结算',
      );
      return { board, applied: 0 };
    }
    const next = await commitBoard(roomId, sessionId, board, planned.patch);
    if (next === null) {
      notes.push('状态板冲突，治疗未结算');
      return { board, applied: 0 };
    }
    // 「引擎」这个**定性词**并进落板播报本身（P2-11 裁决）：
    // 每一类提示各一条、且只有一条——`ℹ️ 叙述性` / `⚠️ 尚未实现` 说的是「引擎没应用数值」；
    // 「引擎应用了数值」由这条落板播报承担，不需要再补一条状态播报说同一件事。
    notes.push(`引擎已恢复 ${planned.applied} 点生命值（${planned.before}→${planned.after}）`);
    return { board: next, applied: planned.applied };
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
      // 豁免加值（P1-10）：卡上直写最终值（源头＝LMoP 附录），**透传给法术结算**。
      // `cast.ts` 早就支持这个字段（`saveModifierOf`），只是**从没人传过** ⇒ 怪物一直按 +0 比 ✗。
      // 缺省不传 ⇒ `cast.ts` 按 0（怪物侧旧卡行为不变 ✓）。
      // 豁免加值（P1-10）：卡上直写最终值（源头＝LMoP 附录），**透传给法术结算**。
      // `cast.ts` 早就支持这个字段（`saveModifierOf`），只是**从没人传过** ⇒ 怪物一直按 +0 比 ✗。
      // ⚠️ 这一条**不走 `monsterSaveBonusOf`**（不是判据分叉）：它把**整张** `saveBonus` 交给
      // `cast.ts`，由那个域**原有的** `saveModifierOf` 按能力查表 —— 同一个字段、同一套语义 ✓。
      // 反向验证时要注意：拆 `monsterSaveBonusOf` **不会**让这条路径变红 ✓（要拆就拆这一行）。
      ...(monster?.saveBonus !== undefined ? { saveBonus: monster.saveBonus } : {}),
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
    // 体质豁免修正走**唯一推导**（含物品豁免加值，如防护戒指 +1，M25 / P2-7）；
    // 怪物没有角色卡，按 0 算
    let base = 0;
    if (tokenId.startsWith('pc:')) {
      const sheet = board.pcs[tokenId.slice('pc:'.length)]?.sheet;
      if (sheet !== undefined && sheet.rulebook === 'dnd5e') {
        base = dnd5eSaveModifier(sheet, 'con');
      }
    } else if (tokenId.startsWith('mon:')) {
      // 怪物（P1-10）：卡上直写最终值；缺省仍是 0（旧卡行为不变 ✓）
      base = monsterSaveBonusOf(board.monsters?.[tokenId.slice('mon:'.length)], 'con') ?? 0;
    }

    const dc = concentrationSaveDc(damageTaken);
    // 祝福术等：专注豁免也是「豁免」→ 额外一颗骰（P2-10）
    const conBonusExpr = saveBonusExprOf(board, map, tokenId);
    const plan = resolveSave({
      base,
      ability: 'con',
      conditions,
      dc,
      ...(conBonusExpr !== undefined ? { bonusExpr: conBonusExpr } : {}),
    });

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
    // 一次性豁免效果（抵抗术，P2-12）：专注豁免也是豁免 → 掷过骰就用掉了
    await consumeUsedSpellEffects(roomId, sessionId, [tokenId]);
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
        // 祝福术等（P2-10）：法术攻击的附加骰属于施法者、法术豁免的属于目标——
        // 这里把「唯一读取口径」交给纯函数层，由它按各自令牌取
        bonusExprOf: (tokenId: string, kind: 'attack' | 'save') =>
          kind === 'attack'
            ? attackBonusExprOf(board, board.map, tokenId)
            : saveBonusExprOf(board, board.map, tokenId),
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
      let totalHealing = 0;
      /**
       * 每个目标的豁免结果（M25 / P2-9）：`hold person` / `blindness` 这类法术
       * **只有豁免失败才施加状态**。自动失败/全掩体那条分支不写这里 → 后面按「失败」取默认值 ✓。
       */
      const saveOutcomes = new Map<string, boolean>();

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
          /**
           * P2-19：睡眠术的原文子句——**不需要睡眠的生物（例如精灵）或免疫力竭者自动成功**。
           * 判据来自**卡上的数据** `sleepImmune` ✓（引擎不写死亡灵/精灵这类名单 ✓）；
           * 免疫**优先于**「失能导致自动失败」（规则上它就是自动成功 ✓）。
           */
          const saveStatus = spellModelStatusOf({ id: spell.id, name: spell.name });
          const autoSucceeds =
            saveStatus.kind === 'modeled' &&
            saveStatus.mapping.autoSucceedIf === 'sleep-immune' &&
            sleepImmuneOf(board, targetResolution.tokenId);
          if (autoSucceeds) {
            saveOutcomes.set(targetResolution.tokenId, false);
            // 播报**说明原因**（可读，别静默）：这一句会随 `rolled` 进玩家侧的施法提示
            rolled.push(`${targetName} 自动通过豁免（不需要睡眠）→ ${spell.name} 不生效`);
          } else if (sv.expr === '') {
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
            // P2-9：记下结果，供「豁免失败才施加状态」的法术使用（如定身类人 → 麻痹）
            saveOutcomes.set(targetResolution.tokenId, !succeeded);
            rolled.push(
              `${targetName} 豁免${succeeded ? '成功' : '失败'}（${saveRoll.total} vs DC ${sv.dc}）`,
            );
            /**
             * **P0-14**：豁免成功时的伤害有**三种**结果，而这里原来只写了两支 ✗：
             * ```ts
             * succeeded && sv.halfOnSuccess ? Math.floor(dmgRoll.total / 2) : dmgRoll.total
             * ```
             * ⇒ 「成功且 `halfOnSuccess` 缺省（= **成功即免**）」落进 `else` 打了**全额** ✗
             * （实测：圣火术 3 级牧师打地精，**豁免成功却造成 2 点伤害**）。
             * 判据改为 `damageOnSuccessfulSave`（**与怪物动作那条同一处** ✓，见 `hazards.ts`）。
             *
             * ⚠️ **成功即免时**：**不掷伤害骰、不落骰卡**（按 5e 桌上口径）——
             * 掷了却掉 0 血，玩家会以为结算错了（「看着像 bug 的正确行为」）。
             * 改由一条**可读播报**承担（`rolled` 里那句），不静默 ✓。
             */
            if (sv.damageExpr !== undefined) {
              const immuneBySave = succeeded && sv.halfOnSuccess !== true;
              if (immuneBySave) {
                rolled.push(`${targetName} 豁免成功，未受伤害（${spell.name}）`);
              } else {
                const dmgRoll = rollDice(sv.damageExpr, { random, rulebook });
                const dmgDice = await recordDice(me.roomId, sessionId, dmgRoll, { hidden: false });
                await persistAndDeliver(me.roomId, sessionId, {
                  type: 'dice',
                  roll: dmgDice,
                  hidden: false,
                });
                // 豁免成功 = 三支里的「半伤」；失败 = 全额。**不再有「成功却全额」这一支** ✓
                const rawTotal = succeeded
                  ? damageOnSuccessfulSave(dmgRoll.total, sv.halfOnSuccess === true)
                  : Math.max(0, dmgRoll.total);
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

        // 治疗（疗伤术/治愈真言/治疗祷言/活力灵光/群体治愈真言/群体疗伤术/再生术）
        //
        // 2026-10-31 补漏：`healing` 字段一直存在于 TargetResolution，但此前从未被
        // 这里读取，所以 7 个治疗法术在真实路径上一次都没回过血。治疗量同样是
        // **服务端掷骰**（CSPRNG + 审计流水），客户端不能传数值。
        if (targetResolution.healing !== undefined) {
          const healRoll = rollDice(targetResolution.healing.expr, { random, rulebook });
          const healDice = await recordDice(me.roomId, sessionId, healRoll, { hidden: false });
          await persistAndDeliver(me.roomId, sessionId, {
            type: 'dice',
            roll: healDice,
            hidden: false,
          });
          const landed = await landSpellHealing(
            me.roomId,
            sessionId,
            board,
            targetResolution.tokenId,
            healRoll.total,
            rolled,
          );
          board = landed.board;
          totalHealing += landed.applied;
        }
      }

      /**
       * 法术效果落板（M25 / P2-9）。
       *
       * 为什么在这儿：`cast.ts` 只解析「攻击/豁免/直接伤害/治疗」，**没有**「效果本身是
       * 数字或状态」这一层（房规 R3 把它们交给 KP 叙事）。对 `bless`/`mage armor`/
       * `hold person` 这类**规则上就是数值**的法术，交给 KP 等于要求 LLM 凭空产生数值——
       * 所以由服务端按 `spell-effects.ts` 的映射表落板（表上没有的一律走 R3，行为不变）。
       *
       * 效果落在**目标**身上（虔诚护盾/法师护甲/援助术都是「目标」法术）；`save` 类法术
       * 只有**豁免失败**才施加状态（`saveOutcomes` 里记着，自动失败/全掩体按失败取默认）。
       */
      const spellStatus = spellModelStatusOf(spell);

      /**
       * ③ 专注型效果的**提前结束**（M25 / P2-9）。
       *
       * 重施法术打断原有专注时，**同时清掉那条专注型法术效果**（如虔诚护盾的 AC +2）——
       * 这是 `expiresOn:'concentration'` 目前**唯一被接线**的提前结束路径。
       * 另外两条路（诚实写清，不留「永远清不掉的效果」）：
       * - **长休**：清全部（已接线，`planLongRest` 之前那一段）；
       * - **Host 手动清**：`spellEffects` 在状态板上，Host 用状态板编辑（`state:update`）
       *   把该 pc 的 `spellEffects` 设成 `[]` 或删掉即可。
       * **仍未接线**：受伤打断专注那条（`rollConcentrationOnDamage`，它现在只处理令牌、
       * 不处理 pc 的 patch）——记为 follow-up。
       */
      if (broken !== undefined && casterKey !== '') {
        const brokenPc = board.pcs[casterKey];
        const cleared = clearSpellEffects(brokenPc?.spellEffects, 'concentration');
        if (
          brokenPc !== undefined &&
          cleared.clearedHpMaxBonus === 0 &&
          brokenPc.spellEffects !== undefined
        ) {
          const kept = cleared.spellEffects;
          const lock = applyStatePatch(
            board,
            {
              pcs: {
                [casterKey]: {
                  ...brokenPc,
                  ...(kept === undefined ? { spellEffects: undefined } : { spellEffects: kept }),
                },
              },
            },
            board.version,
          );
          if (lock.ok) {
            board = lock.next;
            stateBoards.set(sessionId, lock.next);
            await saveStateBoard(layout, me.roomId, sessionId, lock.next);
            notes.push(`原有专注${broken.spellName}终止 → 清除了它的专注型法术效果`);
          }
        }
        /**
         * P2-16：**条件型法术**（定身类人 → 麻痹、恐惧术 → 恐慌……）落的是 `conditions`，
         * 上面那一支只清 `spellEffects`（AC / 生命上限 / 附加骰）——于是
         * **「法术已经结束，麻痹还挂着」**（先红后绿的用例 `P2-16` 钉住）。
         *
         * 清法：施加条件时写入 `condition.spellId`（**只新增的字段**），这里按它清。
         * 两个容器都走 `condition-source.ts` 的唯一读写口径（读 `conditionsOf`、写 `withConditions`），
         * **不手写 `pc:`/`mon:` 前缀**。
         */
        if (broken.spellId !== undefined) {
          const stripToken = async (targetId: string): Promise<void> => {
            const current = conditionsOf(board, board.map ?? map, targetId);
            if (!current.some((c) => c.spellId === broken.spellId)) return;
            const patch = withConditions(
              board,
              board.map ?? map,
              targetId,
              current.filter((c) => c.spellId !== broken.spellId),
            );
            if (patch === null) return;
            const lock = applyStatePatch(board, patch, board.version);
            if (!lock.ok) return;
            board = lock.next;
            stateBoards.set(sessionId, lock.next);
            await saveStateBoard(layout, me.roomId, sessionId, lock.next);
          };
          for (const key of Object.keys(board.pcs)) await stripToken(`pc:${key}`);
          for (const token of board.map?.tokens ?? []) await stripToken(token.id);
          notes.push(`原有专注${broken.spellName}终止 → 清除了它落下的状态`);
        }
      }
      const spellExplanations: string[] = [];
      if (spellStatus.kind === 'modeled') {
        const payload = data as {
          targetTokenIds?: string[];
          targetTokenId?: string;
          effectChoice?: string;
        };
        const targetIds =
          resolution.targets.length > 0
            ? resolution.targets.map((t) => t.tokenId)
            : (payload.targetTokenIds ??
              (payload.targetTokenId !== undefined ? [payload.targetTokenId] : [casterId]));
        for (const tokenId of targetIds) {
          /**
           * 施法者（用于法师护甲的 `13 + 敏捷`）与**目标**分开：
           * 目标可能是**怪物**——怪物的状态挂在地图令牌上（`token.conditions`），
           * 而 AC / 生命上限那类效果只有 PC 有角色卡可落。
           *
           * 2026-10-31 修的实测缺陷：这里原本只找 `board.pcs[key]` 并 `continue` 掉非 PC，
           * 于是「对地精放定身类人」**豁免失败也什么都没落**——而 hold person /
           * blindness 恰恰是对敌人施放的法术。落板容器改走 `condition-source.ts` 的
           * `withConditions`（读侧 `conditionsOf` 的孪生），不再手写前缀判断。
           */
          const targetKey = tokenId.startsWith('pc:') ? tokenId.slice('pc:'.length) : '';
          const targetPc = targetKey === '' ? undefined : board.pcs[targetKey];
          const mapNow = board.map ?? map;
          const casterPc = casterKey === '' ? undefined : board.pcs[casterKey];
          const dexMod =
            targetPc !== undefined && targetPc.sheet.rulebook === 'dnd5e'
              ? abilityModifier(targetPc.sheet.abilities.dex)
              : casterPc !== undefined && casterPc.sheet.rulebook === 'dnd5e'
                ? abilityModifier(casterPc.sheet.abilities.dex)
                : 0;
          const plan = planSpellEffects({
            spellId: spell.id,
            spellName: spell.name,
            saveFailed: saveOutcomes.get(tokenId) ?? true,
            ...(payload.effectChoice !== undefined ? { effectChoice: payload.effectChoice } : {}),
            casterDexMod: dexMod,
          });
          if (plan === null) continue;
          /**
           * ⓪ **终止状态**（P2-14：次等复原术 / 防护毒素）——「解哪一个」由
           * `planLesserRestoration` 决定（施法时 `conditionId` 指定 → 否则按**原文列举顺序**兜底，
           * 确定、不随机）；落板走 `withConditions` 这个唯一写入口（PC 进状态板、怪物挂令牌）。
           */
          if (plan.removesConditions !== undefined) {
            const removableIds = plan.removesConditions;
            const currentConditions = conditionsOf(board, mapNow, tokenId);
            /**
             * `'all'` = **全部压制**（安定心神：魅惑与恐慌两种都压制，不是二选一）；
             * 默认 `'one'` = 原文「终止**一种**状态」，由施法者选 / 按原文列举顺序兜底。
             */
            if (plan.removesMode === 'all') {
              const hit = currentConditions.filter((c) => removableIds.includes(c.id as never));
              if (hit.length > 0) {
                const patch = withConditions(
                  board,
                  mapNow,
                  tokenId,
                  currentConditions.filter((c) => !hit.includes(c)),
                );
                if (patch !== null) {
                  const lock = applyStatePatch(board, patch, board.version);
                  if (lock.ok) {
                    board = lock.next;
                    stateBoards.set(sessionId, lock.next);
                    await saveStateBoard(layout, me.roomId, sessionId, lock.next);
                  }
                }
                spellExplanations.push(
                  `压制了目标身上的 ${hit
                    .map((c) => CONDITION_LABELS[c.id as never] ?? c.id)
                    .join('、')} 状态`,
                );
              } else {
                spellExplanations.push(`${spell.name}：目标身上没有可压制的状态`);
              }
              continue;
            }
            const decision = planLesserRestoration(
              currentConditions,
              plan.removesConditions,
              data.conditionId,
            );
            if (decision.rejected !== undefined) {
              // 说清为什么没解（**不静默**）；但**不**因此吞掉整条法术——防护毒素还有效果要落
              spellExplanations.push(`${spell.name}：${decision.rejected}`);
            } else if (decision.removed !== undefined) {
              const patch = withConditions(
                board,
                mapNow,
                tokenId,
                currentConditions.filter((c) => c.id !== decision.removed),
              );
              if (patch !== null) {
                const lock = applyStatePatch(board, patch, board.version);
                if (lock.ok) {
                  board = lock.next;
                  stateBoards.set(sessionId, lock.next);
                  await saveStateBoard(layout, me.roomId, sessionId, lock.next);
                }
              }
              spellExplanations.push(
                `终止了目标身上的 ${CONDITION_LABELS[decision.removed] ?? decision.removed} 状态` +
                  (decision.remaining.length > 0
                    ? `（仍可解：${decision.remaining
                        .map((id) => CONDITION_LABELS[id] ?? id)
                        .join('、')}，可用 conditionId 指定）`
                    : ''),
              );
            } else {
              spellExplanations.push(`${spell.name}：目标身上没有可解除的状态`);
            }
          }

          if (plan.conditions.length === 0 && plan.effect === undefined) {
            // 移除类法术的说明已在上面按「实际解掉了什么」播过，不再重复一笔带过的那句
            if (plan.removesConditions === undefined) spellExplanations.push(plan.explanation);
            continue;
          }

          /** ① 状态：PC 进状态板、怪物进令牌（同一个写入口 `withConditions`） */
          if (plan.conditions.length > 0) {
            const current = conditionsOf(board, mapNow, tokenId);
            /**
             * **怪物状态免疫（P1-11）**：该免疫的状态**不许落**，且**必须给人话**（不许静默）。
             *
             * 判据收敛在 `domain/combat/condition-immunity.ts`（**不在这里手写比对**）——
             * 「施加状态」有三个入口，判据只该有一份。
             * 数据出处：模组卡上的 `conditionImmunities`（`00.development/lmop-zh/b*.md`
             * 的「状态免疫」行，11 块有值）；**缺省 = 无免疫**（不是「未知」）⇒ 旧卡行为逐字不变。
             */
            const monsterOf = tokenId.startsWith('mon:')
              ? board.monsters?.[tokenId.slice('mon:'.length)]
              : undefined;
            const allowed = plan.conditions.filter((c) => {
              const immune = conditionImmunityOf(monsterOf, c.id);
              if (immune !== null) {
                // 不静默：逐条播报「它免疫这个」
                spellExplanations.push(`${spell.name}：${immune}`);
                return false;
              }
              return true;
            });
            if (allowed.length > 0) {
              // P2-16：给落的每条状态打上**来源法术 id**（规范 id）——专注被打断时按它清
              // （见上面 `broken.spellId` 那一支）。只新增字段，老存档读回 undefined 行为不变。
              const tagged = allowed.map((c) => ({ ...c, spellId: spellStatus.mapping.id }));
              const patch = withConditions(
                board,
                mapNow,
                tokenId,
                mergeConditions(current, tagged) as typeof current,
              );
              if (patch !== null) {
                const lock = applyStatePatch(board, patch, board.version);
                if (lock.ok) {
                  board = lock.next;
                  stateBoards.set(sessionId, lock.next);
                  await saveStateBoard(layout, me.roomId, sessionId, lock.next);
                }
              }
            }
          }

          /** ② AC / 生命上限：只有 PC 有角色卡可落（怪物用卡上的 `ac`，本轮不改） */
          if (plan.effect !== undefined && targetPc !== undefined && targetKey !== '') {
            const lock = applyStatePatch(
              board,
              { pcs: { [targetKey]: applySpellEffects(targetPc, plan) } },
              board.version,
            );
            if (lock.ok) {
              board = lock.next;
              stateBoards.set(sessionId, lock.next);
              await saveStateBoard(layout, me.roomId, sessionId, lock.next);
            }
          }
          /**
           * ③ **非 PC** 目标（怪物）身上的持续效果：写到它的**令牌**上（P2-12）。
           *
           * 为什么单开一支：AC / 生命上限只有 PC 有角色卡可落（上一支），
           * 但**附加骰**（`bane` 的 `-1d4`）要挂在**敌人**身上——怪物就挂地图令牌。
           * 容器由 `condition-source.ts` 的 `withSpellEffects` 决定（读 `spellEffectsOf`），
           * **不手写 `pc:` / `mon:` 前缀**（那边注释里写明历史上正是这样漏掉了状态）。
           */
          if (plan.effect !== undefined && (targetPc === undefined || targetKey === '')) {
            const nextEffects = [
              ...spellEffectsOf(board, mapNow, tokenId).filter((e) => e.id !== plan.effect?.id),
              plan.effect,
            ];
            const patch = withSpellEffects(board, mapNow, tokenId, nextEffects);
            if (patch !== null) {
              const lock = applyStatePatch(board, patch, board.version);
              if (lock.ok) {
                board = lock.next;
                stateBoards.set(sessionId, lock.next);
                await saveStateBoard(layout, me.roomId, sessionId, lock.next);
              }
            }
          }

          spellExplanations.push(plan.explanation);
        }
      }

      /**
       * 「引擎没应用数值」必须**可见**（本项目「不许静默失败」的直接推论）。
       * 三种情形要分开播——说成同一句话，等于把「设计如此」「我们没做」「已经做了」
       * 混为一谈：
       * - `narrative-by-design`（detect magic / light）：**由 KP 叙事表达**是正确行为；
       * - `numeric-not-modeled`（shield / guidance）：**规则上有数值，但引擎尚未实现**；
       * - `modeled-healing`（cure wounds 等 7 条）：**已经做了**——模型在 `cast.ts` 的
       *   `healing` 分支。它绝不能落进「叙述性」那一支，否则同一屏会出现
       *   「引擎不产生数值」+「恢复 11 点生命值（0→11）」两句互相矛盾的话（P0-9）。
       */
      if (spellStatus.kind === 'narrative-by-design') {
        await persistAndDeliver(me.roomId, sessionId, {
          type: 'system',
          subtype: 'notice',
          content: `ℹ️ ${spell.name}：叙述性法术——引擎不产生数值，效果由 KP 叙事表达`,
        });
      } else if (spellStatus.kind === 'numeric-not-modeled') {
        await persistAndDeliver(me.roomId, sessionId, {
          type: 'system',
          subtype: 'notice',
          content: `⚠️ ${spell.name}：这个法术在规则上**是有数值的**，但引擎尚未实现——本回合不会改动任何数值，效果由 KP 裁决`,
        });
      } else if (spellStatus.kind === 'modeled-healing') {
        // **不再单独播报**（P2-11）：治疗量由落板播报承担，而那句里已经带了「引擎」这个定性词
        // （见 `landSpellHealing`）。这里保留分支只为**不落进上面「叙述性」那一支**——
        // 否则就是 P0-9 那句「刚回血却说引擎不产生数值」。
      } else if (spellExplanations.length > 0) {
        await persistAndDeliver(me.roomId, sessionId, {
          type: 'system',
          subtype: 'notice',
          content: `✨ ${spell.name}：${spellExplanations.join('；')}`,
        });
      }

      resultOut = {
        spell: spell.name,
        level: spell.level,
        slotLevelUsed: resolution.slotLevelUsed,
        concentration: resolution.concentration,
        targets: resolution.targets.map((t) => t.name),
        damage: totalDamage,
        healing: totalHealing,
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
   * 使用消耗品（M25 / P2-6）：治疗药水（2d4+2）。
   *
   * ## 为什么存在
   * LMoP 全篇反复发放治疗药水（巢穴 8 区 ×2、国王寝居 ×3、伽拉埃尔报酬 ×3……），
   * 而本仓此前**没有任何「使用物品」的路径**——玩家拿着一瓶药水什么都做不了。
   * 1 级团（首战就可能被毒牙的吐息**过量伤害即死**）唯一的即时回血手段就是它。
   *
   * ## 数值（服务端权威）
   * `2d4+2` 回核 `LMoP-原文-英文.md:2035`「You regain 2d4 + 2 hit points when you
   * drink this potion.」；骰子走 `rollDice(createCsprngRandom())` + `recordDice`
   * 落审计流水。**payload 里没有治疗量**（`ItemUseSchema` 只有 tokenId + 下标）——
   * 客户端传不了数值，这是服务端权威的第一条。
   *
   * ## 权限：**角色本人 + Host/副 Host**
   * 玩家自己的药水必须能自己喝（与「休息只能 Host 裁决」不同，这不是桌上裁决，
   * 是角色自己的动作）；Host/副 Host 可以替任何人用（含给昏迷的队友**灌药**）。
   * 普通玩家对**别人**的角色：拒绝并给人话。
   *
   * ## 边界（语义写在这里，别让后来人猜）
   * - **0 血昏迷**：**普通玩家**不能自己喝（昏迷中无法动作），必须由 Host/副 Host 灌；
   *   Host/副 Host 不在此限（灌药本就是「由他人执行」的动作，他们就在替桌上执行——
   *   否则单人开团时 KP 自己倒下那瓶药永远用不出去）。灌下去后 `planDamage(..., 'heal')`
   *   的既有链条会自动**脱离昏迷并清零死亡豁免**（`healResetsDeathSaves`）——正是救命药该有的样子。
   * - **死亡**：拒绝。药水不是复活手段（LMoP 里那是 `revivify` 卷轴那条线）；
   *   而且 `hpPatch` 的 heal 分支**不会**清 `deathSaves.dead`，允许了也只是把血加上去。
   * - **喝到上限**：`planDamage(..., 'heal')` clamp 到 `hp.max`；播报里**点明**溢出多少点
   *   被截断（不静默丢信息）。
   * - **最后一瓶**：条目**从清单消失**（`consumeAt`），并由**系统播报**留一句
   *   「最后一瓶已用尽」——清单语义是「身上有什么」，一排 ×0 的空瓶没有可达操作。
   */
  async function handleItemUse(socket: Socket, data: ItemUsePayload, ack: Ack): Promise<void> {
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
    const wanted = data.tokenId ?? tokenIdOfPc(me.memberId);
    if (!wanted.startsWith('pc:')) {
      const message = '只有角色能使用物品（tokenId 形如 pc:<memberId>）';
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    const key = wanted.slice('pc:'.length);
    if (key === '') {
      ack?.({ ok: false, code: 'E-ROOM-01', message: 'tokenId 缺少角色键' });
      return;
    }
    const isSelf = key === me.memberId;
    const isHostLike = me.role === 'host' || me.memberId === room.coHostMemberId;
    if (!isSelf && !isHostLike) {
      const message = '只能给自己的角色用物品；给他人用药请让 Host / 副 Host 操作';
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }

    const session = await readSession(layout, me.roomId, sessionId);
    const rulebook = sessionRuleBook(session);
    let failure: { message: string } | null = null;
    let done: {
      message: string;
      rollTotal: number;
      healed: number;
      countAfter: number;
      vanished: boolean;
    } | null = null;

    await enqueue(me.roomId, async () => {
      const board = await boardFor(me.roomId, sessionId);
      const pc = board.pcs[key];
      if (pc === undefined) {
        failure = { message: `状态板上找不到角色：pc:${key}` };
        return;
      }
      const sheet = pc.sheet;
      if (sheet.rulebook !== 'dnd5e') {
        failure = { message: '只有 5e 角色卡有 HP，可以使用消耗品' };
        return;
      }
      // 物品与角色状态的门禁（顺序即优先级：**已死** → 没有这件 → 不是消耗品 → 用光了）。
      // **放在昏迷判定之前**：死亡是硬停，比「你昏迷了」更能说明问题。
      const items = sheet.items;
      const err = consumableUseError(items, data.itemIndex, {
        dead: sheet.deathSaves?.dead === true,
      });
      if (err !== null) {
        failure = { message: err.message };
        return;
      }
      // 昏迷：**普通玩家**不能自己喝（要 Host/副 Host 灌药）——语义见函数注释。
      // Host/副 Host 不在此限：灌药本就是「由他人执行」的动作，而他们就在替桌上执行；
      // 否则单人开团（没有副 KP）时，KP 自己手下的人物倒了那瓶药永远用不出去。
      if (sheet.hp.current <= 0 && isSelf && !isHostLike) {
        failure = { message: '你已经昏迷，无法自己喝药——需要 Host / 副 Host 替你灌药' };
        return;
      }
      const effect = consumableEffectOf(items?.[data.itemIndex]?.itemId);
      if (effect === null) {
        // consumableUseError 已经挡住非消耗品；这里只是类型收窄的兜底，仍给人话
        failure = { message: '这件物品没有已实现的「使用」效果' };
        return;
      }

      // ① 掷骰（服务端 CSPRNG + 审计流水；治疗量不进 payload）
      const roll = rollDice(effect.expr, { random, rulebook });
      const dice = await recordDice(me.roomId, sessionId, roll, { hidden: false });
      await persistAndDeliver(me.roomId, sessionId, { type: 'dice', roll: dice, hidden: false });

      // ② 落血 + 消耗**同一次**落板（原子：HP 与数量不会只改一半）
      const planned = planDamage(board, `pc:${key}`, 'heal', {
        ...({} as ParsedRoll),
        total: roll.total,
      });
      if (!planned.ok) {
        failure = {
          message:
            planned.reason === 'heal-on-monster'
              ? '怪物没有「喝药水回复」这条路径'
              : planned.reason === 'rulebook-mismatch'
                ? '只有 5e 角色卡可以使用消耗品'
                : '状态板上找不到这个角色（可能刚被移除）',
        };
        return;
      }
      const consumed = consumeAt(items, data.itemIndex);
      const entry = planned.patch.pcs?.[key];
      if (entry === undefined) {
        failure = { message: '状态板补丁缺少目标角色，未落板' };
        return;
      }
      const nextSheet = { ...entry.sheet, items: consumed.items };
      // planned.ok 已经保证是 5e 卡，这里再窄一次只为读 hp.max（联合类型上 hp 是 number | {max}）
      const hpMax = nextSheet.rulebook === 'dnd5e' ? nextSheet.hp.max : 0;
      const next = await commitBoard(me.roomId, sessionId, board, {
        pcs: { [key]: { ...entry, sheet: nextSheet } },
      });
      if (next === null) {
        failure = { message: '状态板已被他人更新，药水没有用掉——请以最新版为准重试' };
        return;
      }

      // ③ 播报（含溢出截断与「最后一瓶已用尽」两句话）
      const message = potionNotice({
        who: planned.name,
        itemName: consumed.used.name,
        faces: roll.kept,
        rollTotal: roll.total,
        hpBefore: planned.before,
        hpAfter: planned.after,
        hpMax,
        countAfter: consumed.countAfter,
        vanished: consumed.vanished,
      });
      await persistAndDeliver(me.roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        content: message,
      });
      done = {
        message,
        rollTotal: roll.total,
        healed: planned.applied,
        countAfter: consumed.countAfter,
        vanished: consumed.vanished,
      };
    });

    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    const out = done as {
      message: string;
      rollTotal: number;
      healed: number;
      countAfter: number;
      vanished: boolean;
    } | null;
    ack?.({
      ok: out !== null,
      message: out?.message ?? '',
      rollTotal: out?.rollTotal,
      healed: out?.healed,
      countAfter: out?.countAfter,
      vanished: out?.vanished,
    });
  }

  /**
   * 短休 / 长休的公共前置（M25 / P0-1）：在场地权限 + 开团会话 + 目标角色键。
   *
   * 休息是**桌上决定**，不是玩家单方面宣布——权限与 `combat:stabilize` /
   * `combat:start` 同口径（Host 与副 Host）。缺省目标 = 调用者自己的角色。
   * 返回 `{ ok: false }` 表示已经回过包（拒绝），调用方直接 return。
   */
  async function restTargetOf(
    socket: Socket,
    tokenId: string | undefined,
    ack: Ack,
  ): Promise<{ ok: false } | { ok: true; roomId: string; sessionId: string; key: string }> {
    const me = presence.get(socket.id);
    if (!me) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未加入房间' });
      return { ok: false };
    }
    const room = await readRoomFile(layout, me.roomId);
    if (me.role !== 'host' && me.memberId !== room?.coHostMemberId) {
      const message = '仅 Host/副 Host 可裁决休息';
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return { ok: false };
    }
    const sessionId = room?.activeSessionId;
    if (!room || !sessionId) {
      ack?.({ ok: false, code: 'E-ROOM-01', message: '尚未开团' });
      return { ok: false };
    }
    const wanted = tokenId ?? tokenIdOfPc(me.memberId);
    if (!wanted.startsWith('pc:')) {
      const message = '休息只适用于角色（tokenId 形如 pc:<memberId>）';
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return { ok: false };
    }
    const key = wanted.slice('pc:'.length);
    if (key === '') {
      ack?.({ ok: false, code: 'E-ROOM-01', message: 'tokenId 缺少角色键' });
      return { ok: false };
    }
    return { ok: true, roomId: me.roomId, sessionId, key };
  }

  /**
   * 短休（1 小时，M25 / P0-1）：Host / 副 Host only。
   *
   * 客户端**只说花几颗生命骰**；骰面按职业数据（`data/dnd2024/classes/*.json` 的
   * `hitDie`）、CON 调整值、每颗回血量的「最少 1 点」下限、上限截断、以及
   * `resetOn === 'short_rest'` 的资源重置全在服务端算（CODING_STANDARDS §2.2）。
   * 骰子走 `rollDice(..., createCsprngRandom())` 并 `recordDice` 落审计流水，
   * 与其他掷骰同一条链路——没有审计号的骰子进不了消息流。
   */
  async function handleCombatShortRest(
    socket: Socket,
    data: CombatShortRestPayload,
    ack: Ack,
  ): Promise<void> {
    const target = await restTargetOf(socket, data.tokenId, ack);
    if (!target.ok) return;
    const { roomId, sessionId, key } = target;
    const session = await readSession(layout, roomId, sessionId);
    const rulebook = sessionRuleBook(session);

    let failure: { message: string } | null = null;
    let summary = '';
    await enqueue(roomId, async () => {
      const board = await boardFor(roomId, sessionId);
      const pc = board.pcs[key];
      if (pc === undefined) {
        failure = { message: `状态板上找不到角色：pc:${key}` };
        return;
      }
      const sheet = pc.sheet;
      if (sheet.rulebook !== 'dnd5e') {
        failure = { message: '只有 5e 角色卡可以休息' };
        return;
      }

      const level = sheet.level ?? 1;
      const pool = hitDicePoolOf(pc, level);
      const remaining = pool.total - pool.used;
      if (data.hitDice > remaining) {
        failure = { message: `生命骰不足：本次要花 ${data.hitDice} 颗，只剩 ${remaining} 颗` };
        return;
      }

      // 生命骰面只认职业数据（权威源）。解析不到就拒绝花骰，兜底编一个面数等于伪造数值。
      let hitDie: number | null = null;
      if (data.hitDice > 0) {
        const classId = sheet.classId;
        const dnd = await loadDnd2024Data(layout);
        hitDie = classId === undefined ? null : (dnd.classes.get(classId)?.hitDie ?? null);
        if (hitDie === null) {
          failure = { message: '无法确定生命骰面（角色卡缺 classId，或职业数据未装载）' };
          return;
        }
      }

      // `Nd{面}` 一次掷出 N 颗：颗数即骰数，不会出现「声明 3 颗只掷 2 颗」的错配
      let faces: number[] = [];
      if (hitDie !== null) {
        const roll = rollDice(`${data.hitDice}d${hitDie}`, {
          random: createCsprngRandom(),
          rulebook,
        });
        const dice = await recordDice(roomId, sessionId, roll, { hidden: false });
        await persistAndDeliver(roomId, sessionId, { type: 'dice', roll: dice, hidden: false });
        faces = roll.kept;
      }

      const planned = planShortRest({
        key,
        pc,
        level,
        hitDie,
        conMod: abilityModifier(sheet.abilities.con),
        faces,
      });
      if (!planned.ok) {
        failure = { message: planned.message };
        return;
      }
      /**
       * P2-14：**短休**清除 `expiresOn: 'short_rest'` 的效果（防护毒素：原文 1 小时、非专注；
       * 5e 的短休下限就是 1 小时 → 既不假装有秒表（ADR-3-06）、又不比原文多留）。
       * 如实标注：队伍**一直不短休**时它会比原文留得久。
       */
      const shortCleared = clearSpellEffects(pc.spellEffects, 'short_rest');
      const clearedCount =
        (pc.spellEffects?.length ?? 0) - (shortCleared.spellEffects?.length ?? 0);
      const restPatch =
        clearedCount === 0
          ? planned.patch
          : {
              ...planned.patch,
              pcs: {
                ...(planned.patch.pcs ?? {}),
                [key]: {
                  ...(planned.patch.pcs?.[key] ?? pc),
                  ...(shortCleared.spellEffects === undefined
                    ? { spellEffects: undefined }
                    : { spellEffects: shortCleared.spellEffects }),
                },
              },
            };
      const next = await commitBoard(roomId, sessionId, board, restPatch);
      if (next === null) {
        failure = { message: '状态板已被他人更新，请重试' };
        return;
      }
      summary = planned.summary + (clearedCount > 0 ? `；${clearedCount} 个法术效果到期` : '');
      /**
       * P2-19：**到期档也管条件**（`charm-person` 的 1 小时魅惑就在这一档上）。
       *
       * ⚠️ 必须放在**这次休息落板之后**：`expireSpellConditions` 自己读**最新**的板再落板；
       * 放在前面的话，休息自己的 patch（基于旧板）会把它覆盖掉——实测踩到过。
       */
      const expiredConditions = await expireSpellConditions(roomId, sessionId, 'short_rest');
      if (expiredConditions > 0) summary += `；${expiredConditions} 个法术带来的状态到期`;
      await persistAndDeliver(roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        content: `${sheet.playerName}：${summary}`,
      });
    });

    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    ack?.({ ok: true, message: summary });
  }

  /**
   * 长休（8 小时，M25 / P0-1）：Host / 副 Host only。
   *
   * 回满 HP、清临时血与死亡豁免、恢复一半生命骰、力竭 -1、重置
   * `resetOn === 'long_rest'` 的资源（法术位在此回满），并记下长休时间戳。
   * 「24 小时内只能受益一次」是拿该时间戳与 now 比较后拒绝——**没有定时器**，
   * 服务端不会自行推进桌上时间（ADR-3-06）。本事件不掷骰，故不产生审计流水。
   */
  async function handleCombatLongRest(
    socket: Socket,
    data: CombatLongRestPayload,
    ack: Ack,
  ): Promise<void> {
    const target = await restTargetOf(socket, data.tokenId, ack);
    if (!target.ok) return;
    const { roomId, sessionId, key } = target;
    // 规则书用于长休里法杖充能的掷骰（P2-8）；短休那支本来就有，长休这支之前没读
    const session = await readSession(layout, roomId, sessionId);
    const rulebook = sessionRuleBook(session);

    let failure: { message: string } | null = null;
    let summary = '';
    await enqueue(roomId, async () => {
      const board = await boardFor(roomId, sessionId);
      const pc = board.pcs[key];
      if (pc === undefined) {
        failure = { message: `状态板上找不到角色：pc:${key}` };
        return;
      }
      const sheet = pc.sheet;
      if (sheet.rulebook !== 'dnd5e') {
        failure = { message: '只有 5e 角色卡可以休息' };
        return;
      }

      /**
       * 法杖每日充能（M25 / P2-8）：原文是「每日黄昏 / 黎明恢复 **1d6+4** 发」，
       * 本仓无定时器（ADR-3-06）→ **映射到长休**（近似，见 `item-effects.ts` 的说明）。
       *
       * **骰子在这里掷**（服务端 CSPRNG + `recordDice` 审计流水号）——`rest.ts` 的 doctrine
       * 是「只算 patch，骰子由调用方掷」，所以掷完把面值传进去，由它 clamp 到 `max`。
       * 只掷**未满**的法杖（满的掷了也只是噪音）。
       */
      const staffTargets = staffChargesToRecharge({
        ...(sheet.weapons !== undefined ? { weapons: sheet.weapons } : {}),
        ...(sheet.items !== undefined ? { items: sheet.items } : {}),
      });
      const staffRechargeRolls: number[] = [];
      for (const _target of staffTargets) {
        const rolled = rollDice(STAFF_RECHARGE_EXPR, { random, rulebook });
        const dice = await recordDice(roomId, sessionId, rolled, { hidden: false });
        await persistAndDeliver(roomId, sessionId, { type: 'dice', roll: dice, hidden: false });
        staffRechargeRolls.push(rolled.total);
      }

      /**
       * 长休清除法术效果（M25 / P2-9）。
       *
       * `spellEffects` 是会话态，长休是它**唯一已接线的**过期末源（本仓 ADR-3-06 禁定时器）。
       * `clearSpellEffects(..., 'long_rest')` 清掉全部（含专注型那条）。
       *
       * ⚠️ **已知偏离**：专注型效果（虔诚护盾）原文只持续 10 分钟，而「专注结束那一刻」的
       * 清理由专注链路负责——**本轮只接了长休这一条**，所以它最多留到下一次长休，
       * **比原文强**。这是 follow-up（不是漏）：接线点在 `endConcentration` 那条路径上，
       * 需要它同时处理 patch（现在只处理令牌）。
       *
       * 援助术**真的**加过 `hp.max`（与 `hpMaxReduction` 同口径），所以这里先把那几点
       * 退回去，再交给 `planLongRest` 按**退回后的上限**回满——不在补丁上做二次手术。
       */
      const clearedSpells = clearSpellEffects(pc.spellEffects, 'long_rest');
      const rollback = clearedSpells.clearedHpMaxBonus;
      const sheetForRest =
        sheet.rulebook === 'dnd5e' && rollback > 0
          ? {
              ...sheet,
              hp: {
                max: Math.max(1, sheet.hp.max - rollback),
                current: Math.max(0, sheet.hp.current - rollback),
              },
            }
          : sheet;
      const { spellEffects: _droppedSpellEffects, ...pcWithoutSpells } = pc;
      const pcForRest = { ...pcWithoutSpells, sheet: sheetForRest };

      const planned = planLongRest({
        key,
        pc: pcForRest,
        level: sheet.level ?? 1,
        nowMs: Date.now(),
        staffRechargeRolls,
      });
      if (!planned.ok) {
        failure = { message: planned.message };
        return;
      }
      const next = await commitBoard(roomId, sessionId, board, planned.patch);
      if (next === null) {
        failure = { message: '状态板已被他人更新，请重试' };
        return;
      }
      /**
       * P2-19：长休也走**同一个**条件到期入口（不在两支各写一遍清条件）。
       * 放在**落板之后**——与短休同因：它自己读最新板，避免被休息自己的 patch 覆盖。
       */
      const expiredConditions = await expireSpellConditions(roomId, sessionId, 'long_rest');
      summary =
        planned.summary +
        (expiredConditions > 0 ? `；${expiredConditions} 个法术带来的状态到期` : '');
      await persistAndDeliver(roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        content: `${sheet.playerName}：${summary}`,
      });
    });

    if (failure !== null) {
      const message = (failure as { message: string }).message;
      ack?.({ ok: false, code: 'E-ROOM-01', message });
      emitError(socket, 'E-ROOM-01', message);
      return;
    }
    ack?.({ ok: true, message: summary });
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
   * 怪物回合开始时的充能掷骰（M25 / P1-1）。
   *
   * 规则口径：充能动作用掉后，怪物在其**每个回合开始**掷 d6，≥ `recharge.min` 即恢复。
   * 所以这一步必须在**候选生成之前**做——掷出来了这一回合才能用（这正是「毒牙这次
   * 会不会吐息」的悬念所在）。
   *
   * 与其它掷骰同一口径：CSPRNG + `recordDice` 落审计流水 + 广播骰卡；
   * 「已花掉」的清单记在实例的 `rechargeSpent` 上（会话态，**重载不白送**）。
   */
  async function rollRechargeAtTurnStart(
    roomId: string,
    sessionId: string,
    board: StateBoard,
    monsterKey: string,
    rulebook: RuleBook,
  ): Promise<StateBoard> {
    const monster = board.monsters?.[monsterKey];
    const spent = monster?.rechargeSpent ?? [];
    if (monster === undefined || spent.length === 0) return board;

    const faces: Array<{ actionId: string; face: number }> = [];
    for (const actionId of spent) {
      const action = monster.actions?.find((a) => a.id === actionId);
      if (action?.recharge === undefined) continue;
      const roll = rollDice('1d6', { random, rulebook: rulebook, kind: 'ability' });
      const audit = await recordDice(roomId, sessionId, roll, { hidden: false });
      await persistAndDeliver(roomId, sessionId, { type: 'dice', roll: audit, hidden: false });
      faces.push({ actionId, face: roll.total });
    }
    if (faces.length === 0) return board;

    const { spent: nextSpent, recovered } = applyRechargeRolls(monster, faces);
    // 空数组是「没有任何动作在充能」的**正确**表示（不是噪音字段），直接落板
    const nextMonster = { ...monster, rechargeSpent: nextSpent };
    const nextBoard = await commitBoard(roomId, sessionId, board, {
      monsters: { [monsterKey]: nextMonster },
    });
    if (nextBoard === null) return board;

    const detail = faces
      .map(
        (f) =>
          `${monster.actions?.find((a) => a.id === f.actionId)?.name ?? f.actionId} 掷出 ${f.face}`,
      )
      .join('、');
    await persistAndDeliver(roomId, sessionId, {
      type: 'system',
      subtype: 'notice',
      content:
        recovered.length > 0
          ? `${monster.name}：充能恢复（${detail}）——${recovered.length} 个动作本回合可用`
          : `${monster.name}：充能未就绪（${detail}）`,
    });
    return nextBoard;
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

      // 充能掷骰（M25 / P1-1）：怪物回合开始时先掷——掷出来了这一回合才能用那招
      if (actorId.startsWith('mon:')) {
        board = await rollRechargeAtTurnStart(
          me.roomId,
          sessionId,
          board,
          actorId.slice('mon:'.length),
          combatRulebook,
        );
        map = board.map ?? map;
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
      /**
       * 怪物实例（特殊动作的载体）。`actions` 是放桌时从卡拷贝的，所以这里不必回读卡库。
       * 特殊动作候选与普通候选**同一列表、同一打分**——KP 选哪个就是哪个（Host 可用
       * `optionId` 改选，协议不用改）。
       */
      const monsterForTurn = actorId.startsWith('mon:')
        ? board.monsters?.[actorId.slice('mon:'.length)]
        : undefined;
      /**
       * 合并普通候选与特殊动作候选，并**按同一排序口径重排**。
       *
       * 为什么必须重排：`chooseOption` 取的是 `options[0]`（它依赖列表已按分数降序，
       * 见 `tactics.ts` 的「稳定排序」注释）。只把特殊动作**追加**在末尾的话，分数再高
       * 也不会被选中——真实路径实测：82 分的毒息输给 74 分的近战攻击，于是「毒牙会吐息」
       * 这件事在没人点改选时永远不会发生。
       * 排序规则与 `generateOptions` 逐字一致：分数降序、同分保持生成顺序。
       */
      // 排序与「候选最多 8 条」的口径都在 `mergeTacticalOptions` 里（含「同分时特殊动作排后」
      // 的显式规则）——这里不自己再写一遍排序，免得两处口径漂移
      const options = mergeTacticalOptions(
        generateOptions({ situation, map, board, actorCell }),
        monsterForTurn === undefined
          ? []
          : specialActionOptions({
              monster: monsterForTurn,
              actorTokenId: actorId,
              board,
              map,
              enemies: situation.enemies,
            }),
      );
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

      /**
       * ②′ 特殊动作（M25 / P1-1）：吐息 / 凝视 / 眼波 / 生命汲取。
       *
       * **与 ③ 的攻击循环互斥**：`kind==='special'` 走这一支，`attacksPerTurn` 的多次攻击
       * 走下一支，两者不会同时发生——吐息是「替代整个攻击动作」，不是额外一击
       *（毒牙的三次攻击是啮咬 + 两次爪击，与吐息二选一）。
       *
       * 掷骰全部按 `planSpecialAction` 给的顺序走服务端 CSPRNG + 审计流水，
       * 伤害走既有落血路径（`landSpellDamage`：抗性/临时血/昏迷/专注一条龙），
       * 状态与「生命上限削减」走 `specialActionStatusPatch`。
       */
      if (
        option.kind === 'special' &&
        option.actionId !== undefined &&
        monsterForTurn !== undefined
      ) {
        const action = monsterForTurn.actions?.find((a) => a.id === option.actionId);
        if (action === undefined) {
          notes.push(`动作数据缺失：${option.actionId}`);
        } else {
          /**
           * 龙卫的优势（M25 / P2-2）。
           *
           * **原文只覆盖「具有龙类型生物的吐息武器」的豁免**——比「对龙」窄。判定只有
           * 一处入口 `isDragonBreath`（`type==='dragon'` **且** 动作声明 `breath:true`），
           * 这里只负责把「哪些 PC 穿了龙卫」算成 tokenId → 'advantage'，交给纯函数
           * `planSpecialAction` 透传进 `resolveSave`（它本来就有 `mode` 入口）。
           * 用 `adv` 后缀体现在骰式里（`2d20kh1`），**Host 与日志能看见**，不是只置一个标记位。
           */
          const saveModes: Record<string, 'normal' | 'advantage' | 'disadvantage'> = {};
          if (isDragonBreath(monsterForTurn, action)) {
            for (const [key, pc] of Object.entries(board.pcs)) {
              if (pc.sheet.rulebook === 'dnd5e' && wearsItem(pc.sheet.items, 'dragonguard')) {
                saveModes[`pc:${key}`] = 'advantage';
              }
            }
          }
          /**
           * P2-14：**防护毒素**——原文「为**避免陷入或结束中毒状态**所做的豁免具有优势」。
           *
           * `cause` **只由效应来源给出**：这个动作的伤害类型是 `poison` 才算中毒来源
           * （`damageType: 'poison'`）。**不是**「凡毒伤一律给优势」——那比原文强。
           * 判定入口仍是 `saveAdvantageAgainst`（在龙卫那一档**旁边新增的一档**，
           * signed by 你批的 B.1），**不新造第二条判定路径**。
           */
          if (action.damage?.type === 'poison') {
            for (const [key, pc] of Object.entries(board.pcs)) {
              const tokenId = `pc:${key}`;
              if (saveModes[tokenId] !== undefined) continue;
              const sheet = pc.sheet;
              const warded = saveAdvantageAgainst({
                saverItems: sheet.rulebook === 'dnd5e' ? sheet.items : undefined,
                source: monsterForTurn,
                action,
                saverSpellEffects: spellSaveAdvantageSourcesOf(board, map, tokenId),
                cause: 'poison',
              });
              if (warded) saveModes[tokenId] = 'advantage';
            }
          }
          const planned = planSpecialAction({
            action,
            actorTokenId: actorId,
            board,
            map,
            targetTokenIds: option.targetTokenId !== undefined ? [option.targetTokenId] : [],
            saveModes,
          });
          if (!planned.ok) {
            notes.push(`${action.name} 未能执行：${planned.message}`);
          } else {
            const rolled: RolledResult[] = [];
            for (const roll of planned.plan.rolls) {
              const parsed = rollDice(roll.expr, {
                random,
                rulebook: combatRulebook,
                kind:
                  roll.purpose === 'attack'
                    ? 'attack'
                    : roll.purpose === 'save' || roll.purpose === 'rider-save'
                      ? 'save'
                      : undefined,
              });
              const audit = await recordDice(me.roomId, sessionId, parsed, { hidden: false });
              await persistAndDeliver(me.roomId, sessionId, {
                type: 'dice',
                roll: audit,
                hidden: false,
              });
              const check = parsed.check;
              rolled.push({
                total: parsed.total,
                ...(check !== null
                  ? {
                      success: check.outcome === 'success' || check.outcome === 'critical',
                      ...(check.outcome === 'critical' ? { critical: true } : {}),
                    }
                  : {}),
              });
            }

            const resolved = applySpecialActionRolls({ plan: planned.plan, rolled, board });
            notes.push(resolved.summary);
            // 一次性豁免效果（抵抗术，P2-12）：本次**掷过豁免**的目标用掉了它 → 清掉 + 播报
            await consumeUsedSpellEffects(
              me.roomId,
              sessionId,
              resolved.outcomes.map((o) => o.tokenId),
            );

            const statusApplies: Array<{
              tokenId: string;
              condition?: (typeof action)['condition'];
              hpMaxReduction?: number;
            }> = [];
            for (const outcome of resolved.outcomes) {
              // 全角空格用 \u3000 转义：直接写 U+3000 会被 no-irregular-whitespace 判错
              for (const step of outcome.steps) notes.push(`\u3000${step}`);
              // 上限削减按「本次实际受到的伤害」记（含临时血吸收），而不是按掷出的面值
              let damageTaken = outcome.finalDamage ?? 0;
              if (damageTaken > 0) {
                const landed = await landSpellDamage(
                  me.roomId,
                  sessionId,
                  board,
                  outcome.tokenId,
                  damageTaken,
                  notes,
                  combatRulebook,
                );
                board = landed.board;
                damageTaken = landed.applied;
              }
              if (outcome.condition !== undefined || outcome.hpMaxReduction !== undefined) {
                statusApplies.push({
                  tokenId: outcome.tokenId,
                  ...(outcome.condition !== undefined ? { condition: outcome.condition } : {}),
                  ...(outcome.hpMaxReduction !== undefined ? { hpMaxReduction: damageTaken } : {}),
                });
              }
            }
            const statusPatch = specialActionStatusPatch(board, statusApplies);
            if (Object.keys(statusPatch).length > 0) {
              const withStatus = await commitBoard(me.roomId, sessionId, board, statusPatch);
              if (withStatus === null) notes.push('状态板冲突，状态未落板');
              else board = withStatus;
            }

            // 充能动作用掉了：记进 `rechargeSpent`，下一回合开始时掷 d6 才有机会恢复
            if (action.recharge !== undefined) {
              const spentNow = [...(monsterForTurn.rechargeSpent ?? []), action.id];
              const withSpent = await commitBoard(me.roomId, sessionId, board, {
                monsters: {
                  [monsterForTurn.id]: { ...monsterForTurn, rechargeSpent: spentNow },
                },
              });
              if (withSpent !== null) {
                board = withSpent;
                notes.push(
                  `${action.name} 进入充能（回合开始掷 d6，≥${action.recharge.min} 恢复）`,
                );
              }
            }
          }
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
          // 灾祸术等（P2-12）：**攻击者**身上的附加骰——负骰同样**带符号**进骰式，
          // 不是折成一个固定加值（审计里要看得见那颗 d4）
          const actorBonusExpr = attackBonusExprOf(board, map, actorId);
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
            ...(actorBonusExpr !== undefined ? { bonusExpr: actorBonusExpr } : {}),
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
              // 「只对非魔法攻击生效」的抗性（M25 / P1-2）：怪物之间的攻击是非魔法的，
              // 所以这里不需要传 `magical`（缺省即非魔法，条件抗性照常生效）。
              //
              // **法术路径刻意不传这一项**（上方 cast 分支的 applyDamageRules）：
              // 法术不是「非魔法武器攻击」，拿它去比对会给怪物凭空加抗性。
              // 看到「守方有三处传参点却只传两处」时，不要顺手补第三处。
              ...(defenderMon?.nonmagicalResistances !== undefined
                ? { nonmagicalResistances: defenderMon.nonmagicalResistances }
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
          // 体型（M25 / P1-9）：实例上有（卡→实例那一环是通的 ✓），必须带进令牌/落点，
          // 否则青龙/枭熊/食人魔在板上只占 1 格 ⇒ 距离与掩体全错。
          // 三处（板面同步 syncTokens / 建图 initMap / 切图 rebuildTokens）**同一口径**。
          ...(m.size !== undefined ? { size: m.size } : {}),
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

    /**
     * ⚠️ **弹快照必须在房间队列内**（2026-11-03 修）。
     *
     * 原来这里在 `enqueue` **之外**弹（`snaps.pop()`），而 `applyNarrativeEffect`
     * 是**在队列内**压的 ⇒ 两边的时序没有共同的排序依据 ⇒
     * **回滚可能弹到「还没压进来的那一步」之前的快照 ⇒ 退过头一步**。
     *
     * 实测症状（2026-11-03 全量门禁红）：`socket-ai.test.ts`
     * 「广播到达的那一刻快照已就位 ⇒ 立刻回滚只退一步」期望退到 `b-outer`，
     * 实际退到了 `{actId: null, beatId: null}`（退了两步）。
     * 单独重跑必绿、满载时红 ⇒ 典型竞态。
     *
     * ⇒ **压与弹都在同一个房间队列里** ⇒ 顺序由队列保证 ⇒
     * 「弹出来的快照必然对应「最后一次已完成的推进」✓」。
     */
    await enqueue(me.roomId, async () => {
      const snaps = narrativeSnapshots.get(sessionId);
      const snap = snaps?.pop();
      if (!snap) {
        emitError(socket, 'E-ST-01', '没有可回滚的叙事推进（尚未发生过 KP 状态写入）');
        return;
      }
      // 版本号保持单调递增（乐观锁语义不变）；**板内容取谁**由 `boardChanged` 决定（P2-30）。
      const current = await boardFor(me.roomId, sessionId);
      /**
       * P2-30：`boardChanged === false`（这一步只改了剧情进度）⇒ **不恢复板** ——
       * 否则会把「快照之后、回滚之前」的非叙事板变化（Host 改令牌、战斗扣血…）一起抹掉 ✗。
       *
       * ⚠️⚠️ **不能因为「板没变」就省掉 `state:broadcast`** ✗ —— 这条最容易被「优化」掉：
       * > **`state:broadcast` 照发，但「板内容取谁」由 `boardChanged` 决定** ✓ ——
       * > **不是「发不发」由它决定** ✗。
       * `NarrativePanel.vue`（task-61）**靠 `state:broadcast` 的版本号变化**判定「回滚成功」
       * 并重拉进度；这里不广播 ⇒ 版本不变 ⇒ **界面还显示旧节点、确认框也不收起** ✗
       * —— 那就是「**点了没反应**」，比报错更难查（与 task-63 里「写板前压快照留空快照」
       * 是**同一类**失败：静默、无反馈）。
       * ⇒ 所以两种情形都写一条板（`boardChanged=false` 时内容 = `current`，只把 version+1），
       * **内容来源不同，广播照旧** ✓。
       *
       * **旧快照没有 `boardChanged`（`undefined`）⇒ 按 `true` 处理**（零迁移 + 保守：保持原行为）✓。
       */
      const boardChanged = snapshotRestoresBoard(snap);
      const restored = StateBoardSchema.parse({
        ...(boardChanged ? snap.board : current),
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
      });
      await saveStateBoard(layout, me.roomId, sessionId, restored);
      stateBoards.set(sessionId, restored);
      emitChecked(io.to(`room:${me.roomId}`), 'state:broadcast', { stateBoard: restored });
      // 进度：快照里有就写它；**快照里是 undefined（这次是「第一次推进」）⇒ 清回空进度** ✓
      // （否则「第一次推进」这一格永远退不回去 —— 同一个按钮的另一个失效面）
      await updateNarrativeProgress(layout, me.roomId, sessionId, {
        ...(snap.progress ?? emptyNarrativeProgress()),
        updatedBy: 'host',
      });
      await persistAndDeliver(me.roomId, sessionId, {
        type: 'system',
        subtype: 'notice',
        // 文案按「板到底退没退」精确区分 —— 别让玩家以为板也退了 ✗
        content: boardChanged
          ? 'Host 撤销了最近一次叙事推进（状态板与剧情进度已回退一步）'
          : 'Host 撤销了最近一次叙事推进（仅回退了剧情进度）',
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
            /**
             * P2-12：一次性法术效果（神导术/抵抗术）被**用掉**时清除 + 播报。
             * 清除走 `condition-source.ts` 的唯一写入口 `withSpellEffects`
             * （PC 进状态板、怪物挂令牌）；文案取效果自己的 `label`（**不维护法术名单**）。
             */
            consumeSpellEffect: async (consumedTokenId) => {
              await consumeUsedSpellEffects(roomId, sessionId, [consumedTokenId]);
            },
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
              let outcome: NarrativeEffectOutcome = { ok: true, note: '', applied: false };
              await enqueue(roomId, async () => {
                /**
                 * ⚠️ **会话必须在队列内读**（2026-11-03 修）。
                 *
                 * 原来这里在 `enqueue` **之外**读 `sessionNow`，于是两个叙事指令
                 * **并发**进入时（AI 回合会续写，一次请求里可能有多个 narrative op）
                 * 两者读到**同一份陈旧会话** ⇒ 快照里存的 `prevProgress` 是旧的 ⇒
                 * 回滚退到了错误的那一步。
                 *
                 * 实测症状（2026-11-03 全量门禁红一次）：`socket-ai.test.ts`
                 * 「带 scene/facts 的推进照旧能回滚」期望退到 `b-outer`，
                 * 实际退到了 `{actId: null, beatId: null}`（退过头一步）。
                 * 单独重跑必绿、满载时红 ⇒ 典型竞态。
                 *
                 * ⇒ **板与进度都在队列内现读现算**，快照压的就是「这一步之前」的真相 ✓。
                 */
                const sessionNow = await readSession(layout, roomId, sessionId);
                const autoApply = sessionNow?.settings.autoApplyFacts !== false;
                const board = await boardFor(roomId, sessionId);
                const prevProgress = sessionNow?.narrativeProgress;

                // 进度先算（P1-13）：**判据全在 `resolveNarrativeProgress`**，这里只接线。
                // 修之前这里直接照抄 AI 给的 id ⇒ 进度指向不存在的节点，且会把真节点误标已访问。
                const modLoaded = sessionNow
                  ? await loadModule(layout, sessionNow.moduleRef).catch(() => null)
                  : null;
                const guidance = narrativeGuidanceOf(
                  modLoaded?.ok ? modLoaded.module.kpCard : DEFAULT_KP_CARD,
                );
                const progress = resolveNarrativeProgress({
                  guidance,
                  prev: prevProgress,
                  ...(input.actId !== undefined ? { actId: input.actId } : {}),
                  ...(input.beatId !== undefined ? { beatId: input.beatId } : {}),
                });
                const nextActId = progress.actId;
                const nextBeatId = progress.beatId;
                const visited = progress.visited;
                if (progress.warning !== undefined) {
                  /**
                   * 拒写/纠偏时**两件事一起做**（不静默）：
                   * ① 给 KP 一条可读告警（E-AI-01 玩家无感）；
                   * ② 给 AI 一条**只它可见**的提示（`buildMessages` 追加 system，用一次即清）——
                   *    玩家不该看到 `b-hideout-outer` 这类模组内部 slug（那是 E-AI-01 的边界）。
                   * 机制复用 `combatCueText` 同款（per-session 变量 → system 消息），不新造通道。
                   */
                  for (const socketId of alertTargets()) {
                    emitError(io.to(socketId), 'E-AI-01', `叙事进度未写入：${progress.warning}`);
                  }
                  narrativeHints.set(sessionId, `【叙事进度纠正】${progress.warning}`);
                }

                const patch = narrativePatch(board, input.scene, input.facts);
                if (!patch.ok && nextBeatId === (prevProgress?.beatId ?? null)) {
                  // 什么都没变：不写板、不播报（避免噪声），也不算「已执行」
                  outcome = { ok: true, note: '', applied: false };
                  return;
                }

                /**
                 * 回滚快照（P1-14）：**必须在这里压 —— 所有写操作都成功之后、且只在真的写了东西时。**
                 *
                 * ⚠️ **不要挪回 `if (patch.ok)` 里面** ✗：`narrative` op 有两块互相独立的写入 ——
                 * **板面**（scene/facts，受 `patch.ok` 管）与 **进度**（actId/beatId，在下面
                 * `updateNarrativeProgress`，**与 `patch.ok` 无关**）。而「只挪节点、不改场景」
                 * 恰恰是**最常见**的推进 ✗ ⇒ 放在 `if (patch.ok)` 里时，这种推进**不留快照**
                 * ⇒ `narrative:revert` 必报「没有可回滚的叙事推进」✗（task-61 的按钮在最该用时失效）。
                 *
                 * ⚠️ **也不要挪到 `narrativePatch` 之后、写板之前** ✗：写板可能**版本冲突失败**，
                 * 那样会**为一步没落地的改动留下快照** ⇒ 按一次回滚界面毫无反应（比报错更难查）。
                 * 放在这里 ⇒ 版本冲突走失败分支早退、`!autoApply` 早退、`nothing-to-apply` 早退
                 * **都到不了这行** ✓ —— **只有这一步真的写了板或进度才压** ✓。
                 *
                 * `board` 是 `applyStatePatch` 的**入参（旧对象，未被修改）** ✓（它是不可变的，
                 * 返回的是新对象 `lock.next`）⇒ 快照里存的就是「这一步之前」的板 ✓。
                 *
                 * ⚠️ **必须在广播 `state:broadcast` 之前压**（2026-11-03 修）。
                 *
                 * 原来快照压在这步之后 ⇒ 板已经广播出去了、进度也写完了，**快照才进栈**。
                 * 于是存在一个窗口：**广播已到、前端已显示新进度，但快照还没压** ——
                 * Host 在这个窗口里点「回滚」⇒ 弹出的快照是**上一次**的 ⇒ **退过头一步**。
                 *
                 * 实测症状（2026-11-03 全量门禁红一次）：`socket-ai.test.ts`
                 * 「带 scene/facts 的推进照旧能回滚」期望退到 `b-outer`（退一步），
                 * 实际退到了 `{actId: null, beatId: null}`（退了两步）。
                 * 单独重跑必绿、满载时红 ⇒ 典型竞态。
                 *
                 * ⇒ **先压快照，再广播** ⇒ 前端**看得见新状态的那一刻**，快照**一定已经在栈里** ✓
                 * （快照先于「这一步落地」的可见信号，与「快照 = 这一步之前」自洽 ✓）。
                 *
                 * **五种情形（「为什么在这里」的证明 —— 别凭直觉挪回去）**：
                 * | 情形                              | patch.ok | 走到这行？ | 压快照 |
                 * |-----------------------------------|----------|------------|--------|
                 * | 只改板（scene/facts）             | true     | ✓          | ✓      |
                 * | **只改进度（纯 beatId/actId）**   | false    | ✓          | **✓**  |
                 * | 两者都改                          | true     | ✓          | ✓      |
                 * | 什么都没变                        | false    | ✗（早退）  | ✗      |
                 * | `!autoApply` / 写板版本冲突       | —        | ✗（早退）  | ✗      |
                 * —— 只有前三种会到达这里，且它们**都真的写了东西** ✓。
                 *
                 * ⚠️ **回滚语义**：`handleNarrativeRevert` 只在 `boardChanged === true` 时才恢复板
                 * （P2-30）。`boardChanged = patch.ok` —— `narrativePatch` 在「什么都没改」时
                 * 返回 `ok:false` ✓，所以 `patch.ok ⇔ 板内容真的变了` ✓。
                 *
                 * 只留最近 20 次，避免内存无界。
                 *
                 * ⚠️ **压在「写板 + 写进度」都成功之后、且在广播之前**（2026-11-03 修）。
                 *
                 * 原来压在整个写的**最末尾** ⇒ 板已广播、进度已写完，**快照才进栈**。
                 * 于是有一个窗口：**前端已看见新状态，但快照还没进栈** ——
                 * Host 在这个窗口里点「回滚」⇒ 弹出的是**上一次**的快照 ⇒ **退过头一步**。
                 *
                 * 实测症状（2026-11-03 全量门禁红一次）：`socket-ai.test.ts`
                 * 「带 scene/facts 的推进照旧能回滚」期望退到 `b-outer`（退一步），
                 * 实际退到了 `{actId: null, beatId: null}`（退了两步）。
                 * 单独重跑必绿、满载时红 ⇒ 典型竞态。
                 *
                 * ⇒ **先压快照，再广播** ⇒ 前端**看得见新状态的那一刻**，
                 * 快照**一定已经在栈里** ✓（与「快照 = 这一步之前」自洽 ✓）。
                 */
                const snapBoard = board;
                const snapProgress = prevProgress;
                const snapBoardChanged = patch.ok;
                /** 写板成功后的新板（广播用；没写板时为 undefined） */
                let writtenBoard: StateBoard | undefined;

                if (patch.ok) {
                  if (!autoApply) {
                    outcome = {
                      ok: true,
                      note: '（本轮状态变更未写入状态板：autoApplyFacts 已关闭）',
                      applied: false,
                    };
                    return;
                  }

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
                  writtenBoard = lock.next;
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

                /**
                 * 压快照（P1-14）：**写板与写进度都成功之后、广播之前** ✓。
                 *
                 * 顺序的两个理由（都别凭直觉挪）：
                 * ① **必须在写成功之后** —— 版本冲突早退、`!autoApply` 早退、
                 *    「什么都没变」早退 ⇒ 都不会走到这行 ⇒ **不会为没落地的改动留快照** ✓
                 *    （否则按一次回滚界面毫无反应，比报错更难查）。
                 * ② **必须在广播之前** —— 前端**看得见新状态的那一刻**，快照**一定已在栈里** ✓。
                 *    原来压在整个写的最末尾 ⇒ 板已广播、进度已写完，快照才进栈 ⇒
                 *    存在「前端已看见新状态但快照还没压」的窗口 ⇒ Host 此刻点回滚
                 *    会弹出**上一次**的快照 ⇒ **退过头一步**。
                 *    实测症状（2026-11-03 全量门禁红一次）：期望退到 `b-outer`，
                 *    实际退到 `{actId: null, beatId: null}`；单跑必绿、满载必红 ⇒ 竞态。
                 *
                 * `snapBoard` 是 `applyStatePatch` 的**入参（旧对象，未被修改）** ✓
                 * （它是不可变的，返回的是新对象 `lock.next`）⇒ 快照里存的就是
                 * 「这一步之前」的板 ✓。
                 *
                 * 只留最近 20 次，避免内存无界。
                 */
                const snaps = narrativeSnapshots.get(sessionId) ?? [];
                snaps.push({
                  board: snapBoard,
                  progress: snapProgress,
                  boardChanged: snapBoardChanged,
                });
                if (snaps.length > 20) snaps.shift();
                narrativeSnapshots.set(sessionId, snaps);

                // 板广播放在快照之后 ⇒ 前端看到新状态时快照已就位 ✓
                if (writtenBoard !== undefined) {
                  emitChecked(io.to(`room:${roomId}`), 'state:broadcast', {
                    stateBoard: writtenBoard,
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
              /**
               * P1-13 的**一次性**纠正提示（玩家不可见）：上一轮 AI 写了不存在的
               * 节点/幕 id 时，这里把「可用节点」告诉它（**来自本次实际加载的模组** ✓，
               * 由 `resolveNarrativeProgress` 生成 ⇒ 判据与数据同源 ✓）。
               * **用一次即清**（`take`）：下一轮的 prompt 里不会再出现 ✓。
               */
              const hint = narrativeHints.get(sessionId);
              if (hint !== undefined) {
                narrativeHints.delete(sessionId);
                messages.push({ role: 'system', content: hint });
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
    /**
     * ⚠️ **复核在线态**（P2-22，TOCTOU 残留）：上面那两条判据是在 `await` **之前**成立的，
     * 而 `await` 期间**这条连接**可能已经断开（`handleDisconnect` 会 `presence.delete`）。
     *
     * ## 不复核会怎样（实测到的因果链，不是猜想）
     *
     * `handleDisconnect` 的清理本身是**对的**（诊断日志：删前=0、size=1 ⇒ 真的删掉了）。
     * 残留只可能来自**迟到的写入**：
     * ```
     * invoke 进入 → await readRoomFile（这里让出事件循环）
     *              → 断开被处理：清理配额表（此刻还没有这条记录，删了个空）
     *              → invoke 恢复执行 → 把配额写回去   ← 残留
     * ```
     * 后果是**同一轮内重连后再 invoke 被「每人每轮只能请求一次」挡住** ——
     * 症状是「**偶尔被拒**」，**且没有任何可复现步骤** ⇒ 下一个接手的人会把它归到
     * 「并发玄学」，而不是「某处 await 之后少了一次复核」。这正是最该在当下修掉的那类。
     *
     * ## 判据为什么是它
     *
     * 与入口**同一处**（`presence`，按 socket.id）——**不新写第二套** ✓。
     * `still?.memberId !== me.memberId` 一次判掉两种：连接已被移除、以及该 socketId 被接管。
     * （注意措辞：**另一条连接不会「顶掉」这一条** —— `handleDisconnect` 只在**最后一条连接**
     * 断开时才把成员移出在线集合；这里防的是 id 被复用，理论上几乎不可能，但一行成本。）
     *
     * ## 为什么是「直接作废这次请求」而不是「写完再清」
     *
     * 作废是**全有全无**的：**不占配额、也不起这一轮** ⇒ 于是「存活连接上再 invoke」在两种时序下
     * 都恰好产生 **1 个回合**（没断开 ⇒ 第二次被限流；断开 ⇒ 第二次放行且只跑一轮）✓
     * **完全不存在「多跑一轮」的窗口**。若改成「只跳过写配额、仍然起回合」，就会把 bug
     * 从一个窗口搬到另一个窗口（**回合跑了、配额没占 ⇒ 同一轮能跑两轮**）✗。
     * 写一条马上要删的记录也只是再造一个窗口；socket 都没了，`emitError` 也没人收。
     */
    const still = presence.get(socket.id);
    if (still?.memberId !== me.memberId) return;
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
        // 兜底（M25 / P2-20）：界面已只列在线成员，正常路径到不了这里；
        // 但仍要给人话方向，别让玩家以为系统坏了。
        return {
          ok: false,
          code: 'E-ROOM-01' as const,
          message: '该成员当前不在线，请换一位后重试',
        };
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
          // 兜底（M25 / P2-20）：界面已只列在线成员；文案给人话方向
          return {
            ok: false,
            code: 'E-ROOM-01' as const,
            message: '该成员当前不在线，请换一位后重试',
          };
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
      /**
       * 副 Host 身份变更必须走一次 `room:sync`（M25 / P2-3 修复）。
       *
       * 此前这里只发一条 notice：**在线客户端根本收不到身份变化** → 被设为副 Host 的人
       * 界面上看不到任何 Host 面板（服务端却已经放行他能写），撤销后也不会收回。
       * `transferHost` 一直是发 sync 的，这里漏了——补上，且只在真的变了时才发。
       */
      if (previous !== memberId) await emitRoomSync(roomId);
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
