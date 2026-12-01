import { defineStore } from 'pinia';
import { io, type Socket } from 'socket.io-client';
import {
  PROTOCOL_VERSION,
  type CombatConditionPayload,
  type CombatSurpriseSide,
  type KpMetricsPayload,
  type KpMetricsResultPayload,
  type Member,
  type CardEntry,
  type MemberRole,
  type Message,
  type ModuleInfo,
  type MsgSendPayload,
  type PCSheet,
  type PipelineTracePayload,
  type RoomJoinPayload,
  type Session,
  type StateBoard,
  type StatePatch,
} from '@behindveil/shared';
import { readAdminToken, writeAdminToken } from '../admin-token.js';
import { ADMIN_TOKEN_HINT } from '../admin-hint.js';
import { adminRequestOrThrow } from '../http.js';
import { clearSeat, readSeat, writeSeat } from '../seat.js';
import type { SessionSettingsPatch } from '../kp-console.js';

/**
 * 会话状态（T-M1-10）：进房 → 消息流 → 断线重连。
 * Socket 实例不进 Pinia state（不可序列化），挂在模块级变量上。
 */

interface JoinAck {
  ok: boolean;
  roomId?: string;
  memberId?: string;
  role?: MemberRole;
  activeSessionId?: string | null;
  lastSeq?: number;
  /** 副 Host 的 memberId（M25 / P2-3）：`canHost` 的来源之一 */
  coHostMemberId?: string | null;
  /** 提案增量：进房即带回名册 */
  members?: Member[];
  code?: string;
  message?: string;
}

interface ServerToClientEvents {
  'msg:broadcast': (payload: { msg: Message }) => void;
  'narration:delta': (payload: { seq: number; delta: string }) => void;
  'narration:done': (payload: { seq: number }) => void;
  'error:app': (payload: { code: string; message: string }) => void;
  'kp:promptPreview': (payload: { pipeline: PromptPreview }) => void;
  'kp:metricsResult': (payload: KpMetricsResultPayload) => void;
  /** 状态板广播（T-M5-06/10，FR-09）：变更后全员一致 */
  'state:broadcast': (payload: { stateBoard: StateBoard }) => void;
  /** 房间状态快照（2026-10-07）：成员进离/开团后全员对齐成员栏与活跃会话 */
  'room:sync': (payload: {
    /** **持久化名册**：离开不会把人删掉（与下面的在线集合是两层，别混） */
    members: Member[];
    /**
     * **在线成员**（M25 / P2-20）：最后一条连接断开就移除。
     * `undefined` = 旧服务端没带这个字段 → **未知**（不许假装知道，也不许因此写「在线」字样）。
     */
    onlineMemberIds?: string[];
    activeSessionId: string | null;
    /** 副 Host 身份（M25 / P2-3）：设/撤副 Host 与 Host 转让都会推它 */
    coHostMemberId?: string | null;
  }) => void;
}

/** kp:promptPreview 承载的管线 trace（T-M2-05/09，FR-13）：类型直接取 shared 契约 */
export type PromptPreview = PipelineTracePayload;

/**
 * LLM 运行时配置快照（2026-10-08 可用性改造）：与服务端 LlmRuntimeSnapshot 对齐。
 * 前端**永远拿不到明文密钥**——只有 hasApiKey 与打码串 apiKeyHint（NFR-03）。
 */
export interface LlmSnapshot {
  provider: string;
  model: string;
  baseUrl: string;
  timeoutMs: number;
  maxTokens: number;
  hasApiKey: boolean;
  apiKeyHint: string;
  ready: boolean;
  adapterId: string | undefined;
  error: string | undefined;
  source: 'env' | 'runtime';
  locked: boolean;
}

/** PATCH /llm 的局部字段：只传要改的；apiKey 空串 = 清除 */
export interface LlmConfigPatch {
  provider?: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxTokens?: number;
  apiKey?: string;
}

export interface LlmTestResult {
  ok: boolean;
  latencyMs: number;
  model: string;
  message?: string;
}

interface SessionStartAck {
  ok: boolean;
  session?: { id: string };
  code?: string;
  message?: string;
}

interface ClientToServerEvents {
  'room:join': (payload: RoomJoinPayload, ack: (resp: JoinAck) => void) => void;
  'msg:send': (payload: MsgSendPayload) => void;
  /** 战术地图（M17）：建图（Host）/ 移动棋子 / 揭示陷阱 */
  'map:create': (
    payload: {
      presetId?: string;
      name?: string;
      asset?: string;
      cols?: number;
      rows?: number;
      ftPerCell?: number;
    },
    ack?: (resp: { ok?: boolean; message?: string }) => void,
  ) => void;
  'map:move': (
    payload: { tokenId: string; to: { col: number; row: number }; force?: boolean },
    ack?: (resp: { ok?: boolean; message?: string }) => void,
  ) => void;
  'map:reveal': (payload: { hazardId: string; revealed: boolean }) => void;
  'map:travel': (
    payload: { poiId: string },
    ack?: (resp: { ok?: boolean; message?: string }) => void,
  ) => void;
  'combat:kp-turn': (
    payload: { tokenId?: string; optionId?: string },
    ack?: (resp: {
      ok?: boolean;
      message?: string;
      plan?: {
        actorTokenId: string;
        option: {
          id: string;
          kind: string;
          label: string;
          rationale: string;
          score: number;
          risk?: string;
        };
        options: Array<{
          id: string;
          kind: string;
          label: string;
          rationale: string;
          score: number;
          risk?: string;
        }>;
        /** 事前建议（遭遇难度 / 怪群结算表建议）；纯展示，不参与裁决 */
        notes?: string[];
      };
    }) => void,
  ) => void;
  'combat:death-save': (
    payload: { tokenId?: string },
    ack?: (resp: { ok?: boolean; message?: string }) => void,
  ) => void;
  /**
   * 执行一个标准动作（M19 续作，行动经济）。
   *
   * 服务端按令牌的回合资源槽校验（动作/附赠动作是否已用、是否失能），
   * 把「疾走加移动力 / 撤离免借机 / 回避加劣势」这类效果落到令牌上再广播。
   * 掷骰类动作（攻击/施法）不走这里——那些走既有检定链路。
   */
  'combat:action': (
    payload: { tokenId?: string; action: string },
    ack?: (resp: { ok?: boolean; message?: string }) => void,
  ) => void;
  /** 协助急救（M19 续作）：稳定一个 0 血角色；DC10 医药检定由服务端掷 */
  'combat:stabilize': (
    payload: { tokenId: string },
    ack?: (resp: { ok?: boolean; message?: string }) => void,
  ) => void;
  /**
   * 短休（M25 / P0-1）：Host/副 Host only。
   * 客户端只说「花几颗生命骰」——骰面、CON 调整值、回血量、资源重置全由服务端算。
   */
  'combat:short-rest': (
    payload: { tokenId?: string; hitDice?: number },
    ack?: (resp: { ok?: boolean; message?: string }) => void,
  ) => void;
  /** 长休（M25 / P0-1）：Host/副 Host only；回满 HP/法术位、力竭 -1、24h 一次由服务端把关 */
  'combat:long-rest': (
    payload: { tokenId?: string },
    ack?: (resp: { ok?: boolean; message?: string }) => void,
  ) => void;
  /** 施加/解除结构化状态（M21 / T-M21-07）：Host/副 Host only；写 PC 状态板或怪物令牌由服务端分流 */
  'combat:condition': (
    payload: CombatConditionPayload,
    ack?: (resp: { ok?: boolean; message?: string }) => void,
  ) => void;
  /**
   * 使用消耗品（M25 / P2-6）：治疗药水（2d4+2）。
   *
   * 客户端只说「用谁身上的第几件」——**治疗量与骰值都不传**，服务端
   * `rollDice(createCsprngRandom())` 掷出并落审计；权限（本人或 Host/副 Host）
   * 也由服务端判。
   */
  'item:use': (
    payload: { tokenId?: string; itemIndex: number },
    ack?: (resp: {
      ok?: boolean;
      message?: string;
      rollTotal?: number;
      healed?: number;
      countAfter?: number;
      vanished?: boolean;
    }) => void,
  ) => void;
  /**
   * 攻击（M20 / T-M20-04）：声明「我用这个棋子打那个棋子」。
   *
   * 客户端**只声明打谁**——攻击加值、目标 AC、掩体、状态、距离、伤害类型与射程
   * 全部由服务端从状态板与地图现取，掷骰与落血也在服务端完成。
   */
  'combat:attack': (
    payload: { targetTokenId: string; attackerTokenId?: string },
    ack?: (resp: {
      ok?: boolean;
      message?: string;
      result?: {
        hit: boolean;
        critical: boolean;
        effectiveAc: number;
        damage: number;
        steps: string[];
      };
    }) => void,
  ) => void;
  /**
   * 施法（M24）：声明「我用这个棋子施这道法术，目标是那个棋子」。
   *
   * 客户端**只声明意图**——施法属性、法术豁免 DC、法术攻击加值、伤害骰与类型、
   * 戏法强化、升环增量、范围覆盖了谁、法术位够不够，全部由服务端现算。
   * 范围法术只需给源点目标，服务端自己算出被波及的令牌。
   */
  'combat:cast': (
    payload: {
      spell: string;
      casterTokenId?: string;
      slotLevel?: number;
      useRitual?: boolean;
      targetTokenIds?: string[];
      originCell?: { col: number; row: number };
      directionRad?: number;
    },
    ack?: (resp: {
      ok?: boolean;
      message?: string;
      result?: {
        spell: string;
        level: number;
        slotLevelUsed: number;
        concentration: boolean;
        targets: string[];
        damage: number;
        steps: string[];
        rolls: string[];
      };
    }) => void,
  ) => void;
  /**
   * 宣布遭遇开始（M23 / T-M23-03）：Host/副 Host only。
   *
   * 只做两件事：重置移动账、往事实里记一条「遭遇开始（突袭：X）」。**不掷骰**。
   */
  'combat:start': (
    payload: { surprise?: CombatSurpriseSide },
    ack?: (resp: { ok?: boolean; message?: string; surprise?: CombatSurpriseSide }) => void,
  ) => void;
  /**
   * 结束遭遇（M23 / T-M23-03）：Host/副 Host only。
   *
   * 场上还有活怪会被拒（`message` 说明还剩几只）；全灭后按 CR 结算 XP，
   * `awardXp=false` 时只回建议数值、一个 xp 都不写。
   */
  'combat:end': (
    payload: { awardXp?: boolean },
    ack?: (resp: {
      ok?: boolean;
      message?: string;
      totalXp?: number;
      perPc?: number;
      /** 已发放 XP 的 PC key（未发放时为空数组） */
      awarded?: string[];
      /** 缺 CR 或 CR 无法识别的怪物（不进 XP 总额，但要让 Host 看见） */
      skipped?: string[];
    }) => void,
  ) => void;
  /**
   * 掷先攻（M23 / T-M23-01）：Host/副 Host only。
   *
   * 服务端替全场掷（1d20 + 敏捷调整值，突袭方按 2024 口径吃劣势），
   * 返回降序名单；**不写看板**——录入与推进只有 Host 能做（ADR-3-06）。
   */
  'combat:roll-initiative': (
    payload: { surprise?: CombatSurpriseSide },
    ack?: (resp: {
      ok?: boolean;
      message?: string;
      entries?: Array<{ ref: string; label: string; roll: number }>;
      surprise?: CombatSurpriseSide;
    }) => void,
  ) => void;
  'map:switch': (
    payload: { presetId?: string; libraryId?: string },
    ack?: (resp: { ok?: boolean; message?: string }) => void,
  ) => void;
  'map:add-mark': (
    payload: {
      kind: 'poi' | 'hazard';
      name: string;
      cell: { col: number; row: number };
      dc?: number;
      saveAbility?: 'str' | 'dex' | 'con' | 'int' | 'wis' | 'cha';
      damageExpr?: string;
      sceneName?: string;
      hint?: string;
    },
    ack?: (resp: { ok?: boolean; message?: string }) => void,
  ) => void;
  /** 玩家骰（T-M4-02，FR-06/14）：暗骰结果仅 Host 与自己可见（D-10） */
  'dice:roll': (payload: { expr: string; hidden?: boolean }) => void;
  'session:start': (
    payload: {
      moduleId: string;
      settings: {
        provider: string;
        model: string;
        temperature: number;
        maxHistoryMessages: number;
        worldBookBudgetTokens: number;
        scanDepth: number;
        contextWindowTokens: number;
        outputReserveTokens: number;
      };
    },
    ack: (resp: SessionStartAck) => void,
  ) => void;
  'kp:previewPrompt': (payload: { seq?: number }) => void;
  /** 房内实时指标（T-M6-03/05）：仅 Host，缺省取当前活跃会话 */
  'kp:metrics': (payload: KpMetricsPayload) => void;
  /** 状态板编辑（T-M5-06/10）：仅 Host，乐观锁；过期回 E-ST-01 并广播最新版 */
  'state:update': (payload: { patch: StatePatch; expectedVersion: number }) => void;
  /** 快照生成（T-M5-07/10）：仅 Host，SnapshotMsg 入流 */
  'state:snapshot': (payload: Record<string, never>) => void;
  /**
   * 回滚最近一次叙事推进（J6 / task-61）：Host/副 Host。
   *
   * ⚠ 服务端这个事件**没有 ack**（`handleNarrativeRevert` 只 emitError / 广播），
   * 所以这里也不收回调：成功靠 `state:broadcast`（version+1）反映，失败靠 `error:app`。
   */
  'narrative:revert': (payload: Record<string, never>) => void;
}

/**
 * 管理面 REST 401 提示（前端默认不带 X-Admin-Token，必须让 KP 看得见原因）。
 *
 * 文案**只有一处定义**（`admin-hint.ts`，M25 / P2-15）：以前 `monster-tools.ts` 还抄了一份，
 * 并有测试断言两份「逐字相同」——那是把两处真源制度化。
 */

let socket: Socket<ServerToClientEvents, ClientToServerEvents> | null = null;

export const useSessionStore = defineStore('session', {
  state: () => ({
    view: 'join' as 'join' | 'room',
    inviteCode: '',
    name: '',
    roomId: '',
    memberId: '',
    role: 'player' as MemberRole,
    /**
     * 副 Host 的 memberId（M25 / P2-3）。**房间级**值：它说的是「本房谁是副 Host」，
     * 与 `memberId`（我是谁）配合才能判断「我能不能当 Host 用」——见 `canHost`。
     * 来源：join ack、`room:sync`（设/撤副 Host 与 Host 转让都会推）。
     */
    coHostMemberId: null as string | null,
    activeSessionId: null as string | null,
    members: [] as Member[],
    /**
     * **在线成员 id**（M25 / P2-20）——`null` = **未知**（还没收到过带该字段的 `room:sync`，
     * 例如旧服务端）。与 `members`（持久化名册、离开不删人）是**两层**：
     * 界面凡是要说「在线」的地方，一律以本字段为准；**`null` 时不许说「在线」**。
     */
    onlineMemberIds: null as string[] | null,
    messages: [] as Message[],
    maxSeq: 0,
    /** 本轮进房是否已拉过 REST 历史（join 内部防重入；跨房间重进在 join 开头复位） */
    historyLoaded: false,
    connected: false,
    connectionLost: false,
    error: '',
    /** KP prompt 预览（T-M2-09，FR-13）：kp:promptPreview 回包 */
    preview: null as PromptPreview | null,
    previewLoading: false,
    /** KP 控制台：本会话实时指标（T-M6-05，kp:metricsResult 回包） */
    metrics: null as KpMetricsResultPayload | null,
    metricsLoading: false,
    /** KP 控制台：本房会话列表（管理面 REST，需令牌） */
    sessions: [] as Session[],
    sessionsLoading: false,
    /**
     * 管理令牌**是否已填**——注意这里只有布尔值，**不缓存令牌本身**（M25 / P2-18）。
     *
     * 病史：此前这里是 `adminToken: readAdminToken()`，即**令牌的第二份来源**
     * （另一份是 sessionStorage）。于是有的调用点读这份缓存副本、有的现读 sessionStorage，
     * **只在非正常路径下不一致——而那种不一致最难查**（实测被咬过一次：
     * 直接写 sessionStorage 时缓存副本仍是空 → 世界书/卡库 401）。
     * 现在**唯一的读取口是 `admin-token.ts` 的 `readAdminToken()`**；
     * 这里只留一个**给界面用的布尔**（「填入 / 更新」按钮与提示文案）。
     * 守卫（`tests/web-http-guard.test.ts`）会断言全仓不再出现 `store.adminToken`。
     */
    hasAdminToken: readAdminToken() !== '',
    /**
     * 正在流式的 KP 叙事占位（T-M3-08，FR-05）。seq 为触发消息 seq（服务端
     * narration:delta 的 payload，仅作占位标识）；落盘广播 + narration:done 到达
     * 后清除，完整叙事以 msg:broadcast 进时间线。占位永不入 messages（seq 语义不同）。
     */
    streaming: null as { seq: number; content: string } | null,
    /** 状态板（T-M5-10，FR-09）：GET /rooms/:id/state 拉初始，state:broadcast 增量维护 */
    stateBoard: null as StateBoard | null,
    /**
     * 建房结果（2026-10-08 可用性改造）：邀请码与建房者令牌只在建房响应里回显一次，
     * 存这里给结果页展示；进房后仍以 seat.ts 的座席为准。
     */
    createdRoom: null as {
      roomId: string;
      name: string;
      inviteCode: string;
      hostToken: string;
    } | null,
    /** 剧本/模组列表（管理面 REST GET /modules） */
    modules: [] as ModuleInfo[],
    modulesLoading: false,
    /**
     * 房间列表（P2-31）：`GET /rooms`（管理面）。入口页列出并允许删除陈旧/测试房间。
     * 此前前端**零处**调用 `GET /rooms` ⇒ 界面根本没有「房间列表」（只有建房/加房）✗。
     */
    rooms: [] as Array<{
      id: string;
      name: string;
      memberLimit: number;
      activeSessionId: string | null;
    }>,
    roomsLoading: false,
    /** 本机是否带内置示例剧本（GET /modules/samples） */
    samplesAvailable: false,
    /**
     * 开局准备（2026-10-09）：卡库与名册。角色选择要能「点一下就选中」，
     * 所以这两份数据必须常驻 store，而不是散在面板组件里各自拉一次。
     */
    cards: [] as CardEntry[],
    roster: [] as Array<{
      memberId: string;
      source: string;
      cardId?: string;
      sheet: PCSheet;
      /**
       * **服务端算好的派生只读值**（P2-26）。目前只有被动察觉。
       * ⚠️ **前端不重算它**：唯一实现在服务端 `passivePerceptionOf`（`rulebook/dnd5e.ts`）。
       * 前端复算 = 同一规则两份实现，两份会漂（我们杀了一年的病）。
       * 非 dnd5e 卡（COC7/generic）没有这个口径 ⇒ 服务端不返回该字段。
       */
      derived?: { passivePerception?: number };
    }>,
    rosterLoading: false,
    /** LLM 运行时配置快照（GET /llm；**不含明文密钥**，只有 hasApiKey/apiKeyHint） */
    llm: null as LlmSnapshot | null,
    llmLoading: false,
    llmTesting: false,
  }),

  getters: {
    memberNameMap(state): Map<string, string> {
      return new Map(state.members.map((m) => [m.id, m.name]));
    },

    /**
     * **能不能当 Host 用**——所有 Host 面板的唯一判据（M25 / P2-3）。
     *
     * 与**服务端**口径逐字对应（`packages/server/src/gateway/socket.ts` 的
     * `isHost = me.role === 'host' || me.memberId === room.coHostMemberId`）。
     * 服务端早就允许副 Host 写状态板/放怪/开团准备，但前端此前只有 `role === 'host'`
     * 一个判据 → 被指定的副 KP「服务端能做、界面什么都看不到」。
     *
     * ⚠ **服务端若改了权限口径，这里必须同步改**——这是前端侧唯一的那句话。
     * 另外：`role` 是「我是谁」（还有一个 `observer` 态），`canHost` 才是权限；
     * 展示「谁是 Host」请继续用 `member.role === 'host'`，不要拿 `canHost` 顶替
     * （否则副 Host 会被显示成 Host）。
     */
    canHost(state): boolean {
      return (
        state.role === 'host' || (state.memberId !== '' && state.memberId === state.coHostMemberId)
      );
    },
  },

  actions: {
    async join(inviteCode: string, name: string, hostToken: string): Promise<boolean> {
      this.error = '';
      this.inviteCode = inviteCode;
      this.name = name;
      this.historyLoaded = false; // 每次显式进房都重新拉一轮历史
      /**
       * 在线态（M25 / P2-20）置回**未知**：进房到收到第一条带该字段的 `room:sync` 之间，
       * 界面不许沿用上一个房间的在线名单（那会显示一个**碰巧对得上**的假名单）。
       */
      this.onlineMemberIds = null;

      const payload: RoomJoinPayload = {
        inviteCode,
        name,
        wantRole: 'player',
        ...(hostToken ? { hostToken } : {}),
        // 断线重连：携带原身份与已收 seq，服务端补发缺口（T-M1-08）
        ...(this.memberId ? { memberId: this.memberId } : {}),
        ...(this.memberId && this.maxSeq > 0 ? { lastSeq: this.maxSeq } : {}),
      };

      const ack = await new Promise<JoinAck>((resolve) => {
        getSocket().emit('room:join', payload, (resp) => resolve(resp));
      });

      if (!ack.ok) {
        this.error = ack.message ?? '加入失败';
        socket?.disconnect();
        socket = null;
        // 进房失败的旧座席已失效（房间删除/成员被清），不清会让恢复流程反复撞墙
        clearSeat();
        return false;
      }

      this.roomId = ack.roomId ?? '';
      this.memberId = ack.memberId ?? '';
      this.role = ack.role ?? 'player';
      this.coHostMemberId = ack.coHostMemberId ?? null;
      this.activeSessionId = ack.activeSessionId ?? null;
      this.members = ack.members ?? [];
      this.view = 'room';

      // 座席持久化（2026-10-07）：刷新后凭 memberId 原座重进，不再产生重复成员
      writeSeat({
        inviteCode,
        memberId: this.memberId,
        name: this.name,
        hostToken,
      });

      // 首次进房：REST 拉最近 50 条（决议 ④）；重连缺口由服务端 lastSeq 补发。
      // 不能用 maxSeq===0 当"首次"判据——重进房自身的 join 通知常抢先于 ack 到达，
      // maxSeq 已非 0，历史会被整段跳过（2026-10-08 模拟实团回归）。
      if (!this.historyLoaded) {
        this.historyLoaded = true;
        await this.fetchHistory();
      }
      // 状态板初始拉取（T-M5-10）：之后靠 state:broadcast 增量维护
      await this.fetchState();
      return true;
    },

    /**
     * 座席恢复（2026-10-07）：页面刷新后凭 sessionStorage 里的座席原座重进——
     * 服务端按 memberId 复用成员，不产生重复成员。恢复失败（房间已删/座席被清）
     * 清残据并回填进房表单，不让用户从头猜邀请码。
     */
    async restoreSeat(): Promise<{
      restored: boolean;
      prefill?: { inviteCode: string; name: string };
    }> {
      const seat = readSeat();
      if (!seat) return { restored: false };
      if (this.view === 'room') return { restored: true };
      this.memberId = seat.memberId;
      const ok = await this.join(seat.inviteCode, seat.name, seat.hostToken);
      if (!ok) {
        this.memberId = '';
        this.error = '';
        return { restored: false, prefill: { inviteCode: seat.inviteCode, name: seat.name } };
      }
      return { restored: true };
    },

    /** 状态板当前值（T-M5-10）：进房/开团/刷新后调用；未开团为 null */
    async fetchState(): Promise<void> {
      if (!this.roomId) return;
      try {
        // 玩家侧端点：免管理令牌（路由分离口径，与 /public 一致）
        const res = await fetch(`/rooms/${this.roomId}/state`);
        if (!res.ok) return;
        const body = (await res.json()) as { stateBoard: StateBoard | null };
        this.stateBoard = body.stateBoard;
      } catch {
        // 拉取失败不打断进房；变更广播到达时会覆盖
      }
    },

    /**
     * Host 编辑状态板（T-M5-06/10）：乐观锁，expectedVersion 取本地当前版；
     * 过期回 E-ST-01——服务端冲突时会广播最新版，本地板自动对齐后可重试。
     */
    updateState(patch: StatePatch): void {
      // `canHost`（≠ `role === 'host'`）：副 Host 服务端本就放行，前端不能再挡（M25 / P2-3）
      if (!this.canHost || !this.stateBoard) return;
      getSocket().emit('state:update', { patch, expectedVersion: this.stateBoard.version });
    },

    /** Host 生成快照（T-M5-07/10）：SnapshotMsg 入流 */
    requestSnapshot(): void {
      if (!this.canHost || !this.activeSessionId) return;
      getSocket().emit('state:snapshot', {});
    },

    async fetchHistory(): Promise<void> {
      if (!this.roomId) return;
      const params = new URLSearchParams({ limit: '50' });
      if (this.activeSessionId) params.set('sessionId', this.activeSessionId);
      try {
        const res = await fetch(`/rooms/${this.roomId}/messages?${params.toString()}`);
        if (!res.ok) return;
        const list = (await res.json()) as Message[];
        // 历史与实时流并发到达（重进房自身的 join 通知常常抢先），不能按
        // `seq <= maxSeq` 丢弃——那会把整段历史判成"已收过"（2026-10-08 模拟实团
        // 回归：刷新后时间线只剩新消息）。按 seq 去重合并后重排时间线。
        const bySeq = new Map(this.messages.map((m) => [m.seq, m]));
        for (const msg of list) if (!bySeq.has(msg.seq)) bySeq.set(msg.seq, msg);
        this.messages = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
        const last = this.messages.at(-1);
        if (last && last.seq > this.maxSeq) this.maxSeq = last.seq;
      } catch {
        // 历史拉取失败不打断进房，实时流仍可用
      }
    },

    send(type: 'ic' | 'ooc', content: string): void {
      if (!content.trim()) return;
      getSocket().emit('msg:send', { type, content });
    },

    /**
     * 密语（T-M12-03：玩家「加入先攻」提请走这条既有通道，零新增 socket 事件——
     * 玩家无状态板写权限，改板必须经 Host，密语是最轻的提请方式）。
     */
    whisper(targetId: string, content: string): void {
      if (!content.trim()) return;
      getSocket().emit('msg:send', { type: 'ooc', content, targetId });
    },

    /** 掷骰（T-M4-02）：骰式是否合法由服务端判定，非法回 E-DICE-01 行内提示 */
    roll(expr: string, hidden = false): void {
      if (!expr.trim()) return;
      getSocket().emit('dice:roll', { expr, hidden });
    },

    startSession(moduleId: string): void {
      // settings 全字段必填（SessionSettingsSchema）；web 端 v1 以默认值开团，
      // 细调走管理面 PATCH defaultSessionSettings（M6 控制台完善）
      getSocket().emit(
        'session:start',
        {
          moduleId,
          settings: {
            provider: 'openai-compat',
            model: '',
            temperature: 0.7,
            maxHistoryMessages: 40,
            /**
             * 世界书预算 3000（2026-10-31 从 2000 上调）。
             *
             * 为什么：`scan.ts` 里 kpOnly 条目是**恒命中**（不看关键词），所以它们是
             * 固定成本——一个正经模组（如 LMoP 80 条世界书）的 kpOnly + constant
             * 合计就有 1237 token，2000 预算只剩 763 给真正按关键词/幕命中的条目，
             * 实测只能装入 3 条召回条目；调到 3000 后能装 7 条。
             *
             * 安全性：S7 硬顶是 contextWindowTokens - outputReserveTokens = 30720，
             * 3000 预算下整份 prompt 实测约 5100 token，离硬顶很远，不会挤掉历史。
             */
            worldBookBudgetTokens: 3000,
            scanDepth: 4,
            contextWindowTokens: 32_768,
            outputReserveTokens: 2_048,
          },
        },
        (resp) => {
          if (resp.ok && resp.session) {
            this.activeSessionId = resp.session.id;
            void this.fetchState(); // 开团后拉装配了声明的初始板（T-M5-04/10）
          } else {
            this.error = resp.message ?? '开团失败';
          }
        },
      );
    },

    /** 建图（M17，Host） */
    createMap(
      payload: {
        presetId?: string;
        name?: string;
        asset?: string;
        cols?: number;
        rows?: number;
        ftPerCell?: number;
      },
      cb?: (resp: { ok?: boolean; message?: string }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit('map:create', payload, cb);
    },

    /** 移动棋子（M17）：玩家只能挪自己的，服务端裁决 */
    moveToken(
      payload: { tokenId: string; to: { col: number; row: number }; force?: boolean },
      cb?: (resp: { ok?: boolean; message?: string }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit('map:move', payload, cb);
    },

    /** 揭示/隐藏陷阱（M17，Host） */
    revealHazard(hazardId: string, revealed: boolean): void {
      if (!this.activeSessionId) return;
      getSocket().emit('map:reveal', { hazardId, revealed });
    },

    /**
     * 让 KP 为一只怪物执行战斗回合（M18，Host）。
     *
     * 决策（态势/候选/打分/坐标/掷骰）全在服务端，这里只传「谁行动」与「Host 改选哪条」。
     */
    kpCombatTurn(
      payload: { tokenId?: string; optionId?: string },
      cb?: (resp: {
        ok?: boolean;
        message?: string;
        plan?: {
          actorTokenId: string;
          option: {
            id: string;
            kind: string;
            label: string;
            rationale: string;
            score: number;
            risk?: string;
          };
          options: Array<{
            id: string;
            kind: string;
            label: string;
            rationale: string;
            score: number;
            risk?: string;
          }>;
        };
      }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit('combat:kp-turn', payload, cb);
    },

    /**
     * 掷一次死亡豁免（M19 续作）。角色本人或 Host 可掷；骰子在服务端掷。
     */
    rollDeathSave(tokenId?: string, cb?: (resp: { ok?: boolean; message?: string }) => void): void {
      if (!this.activeSessionId) return;
      getSocket().emit('combat:death-save', tokenId === undefined ? {} : { tokenId }, cb);
    },

    /**
     * 执行一个标准动作（M19 续作，行动经济）。
     *
     * 界面只传「谁的、哪个动作」；能不能做、扣哪个槽、落什么效果全由服务端裁决。
     * `tokenId` 缺省时服务端取调用者自己的令牌。
     */
    useAction(
      tokenId: string | undefined,
      action: string,
      cb?: (resp: { ok?: boolean; message?: string }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit(
        'combat:action',
        tokenId === undefined ? { action } : { tokenId, action },
        cb,
      );
    },

    /** 协助急救（M19 续作）：稳定一个 0 血角色的伤势，医药检定由服务端掷 */
    stabilize(tokenId: string, cb?: (resp: { ok?: boolean; message?: string }) => void): void {
      if (!this.activeSessionId) return;
      getSocket().emit('combat:stabilize', { tokenId }, cb);
    },

    /**
     * 回滚最近一次叙事推进（J6 / task-61）。
     *
     * 服务端把 `narrativeSnapshots` 里最近一次快照 pop 出来，**状态板与进度一起**回退
     * 到那次 KP 写入之前（只留最近 20 次，内存态：重启即失）。
     *
     * 走既有 socket 封装（`getSocket().emit`），**不新造通道**——否则就是第二处真源。
     * 服务端无 ack ⇒ 不收回调：成功由 `state:broadcast` 触发面板重拉，失败由 `error:app`
     * 落到 `store.error`（面板里会念出来）。
     */
    revertNarrative(): void {
      if (!this.activeSessionId) return;
      getSocket().emit('narrative:revert', {});
    },

    /**
     * 短休（M25 / P0-1）：Host/副 Host 专用。
     *
     * 只传「花几颗生命骰」（缺省 0 = 只刷 short_rest 资源）；回血量由服务端
     * 用 CSPRNG 掷 `Nd{职业生命骰}`、加 CON 调整值算出，客户端拿不到也不能传。
     */
    shortRest(
      tokenId: string,
      hitDice = 0,
      cb?: (resp: { ok?: boolean; message?: string }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit('combat:short-rest', { tokenId, hitDice }, cb);
    },

    /**
     * 使用消耗品（M25 / P2-6）：治疗药水（2d4+2）。
     *
     * 只传「用谁身上的第几件」——**治疗量、骰值、新 sheet 都不传**：服务端
     * `rollDice(createCsprngRandom())` 掷出并落审计流水，客户端拿不到也不能传
     * （CODING_STANDARDS §2.2）。权限由服务端判（角色本人或 Host/副 Host）。
     */
    useItem(
      tokenId: string,
      itemIndex: number,
      cb?: (resp: { ok?: boolean; message?: string }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit('item:use', { tokenId, itemIndex }, cb);
    },

    /**
     * 长休（M25 / P0-1）：Host/副 Host 专用。
     *
     * 服务端回满 HP、恢复一半生命骰、重置 long_rest 资源（法术位）、力竭 -1，
     * 并记下时间戳——24 小时内第二次会被拒绝（没有定时器，只是比较时间戳）。
     */
    longRest(tokenId: string, cb?: (resp: { ok?: boolean; message?: string }) => void): void {
      if (!this.activeSessionId) return;
      getSocket().emit('combat:long-rest', { tokenId }, cb);
    },

    /**
     * 施加结构化状态（M21 / T-M21-07）：Host/副 Host 专用。
     *
     * 往哪写由服务端按 `tokenId` 前缀决定（pc → 状态板、mon → 地图令牌）；
     * 同 id 重复施加是替换而不是追加。
     */
    applyCondition(
      tokenId: string,
      condition: CombatConditionPayload['condition'],
      cb?: (resp: { ok?: boolean; message?: string }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit('combat:condition', { op: 'apply', tokenId, condition }, cb);
    },

    /** 解除结构化状态（M21 / T-M21-07）：remove 按 condition.id 优先、否则按 label 匹配 */
    removeCondition(
      tokenId: string,
      condition: CombatConditionPayload['condition'],
      cb?: (resp: { ok?: boolean; message?: string }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit('combat:condition', { op: 'remove', tokenId, condition }, cb);
    },

    /**
     * 攻击（M20 / T-M20-04）：声明打谁，其余全由服务端裁决。
     *
     * `attackerTokenId` 缺省时服务端用调用者自己的角色；玩家只能用自己的棋子攻击。
     */
    attack(
      targetTokenId: string,
      attackerTokenId?: string,
      cb?: (resp: {
        ok?: boolean;
        message?: string;
        result?: {
          hit: boolean;
          critical: boolean;
          effectiveAc: number;
          damage: number;
          steps: string[];
        };
      }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit(
        'combat:attack',
        attackerTokenId === undefined ? { targetTokenId } : { targetTokenId, attackerTokenId },
        cb,
      );
    },

    /**
     * 施法（M24）：声明施哪道法术、打谁、用几环位。
     *
     * 服务端从状态板与规则数据现算施法属性、豁免 DC、伤害、范围覆盖与法术位；
     * 范围法术只需给源点目标，客户端不能声明「谁被炸到」。
     */
    cast(
      payload: {
        spell: string;
        casterTokenId?: string;
        slotLevel?: number;
        useRitual?: boolean;
        targetTokenIds?: string[];
        originCell?: { col: number; row: number };
        directionRad?: number;
      },
      cb?: (resp: {
        ok?: boolean;
        message?: string;
        result?: {
          spell: string;
          level: number;
          slotLevelUsed: number;
          concentration: boolean;
          targets: string[];
          damage: number;
          steps: string[];
          rolls: string[];
        };
      }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit('combat:cast', payload, cb);
    },

    /**
     * 宣布遭遇开始（M23 / T-M23-03）：重置移动账 + 记一条事实，不掷骰。
     * 服务端只认 Host/副 Host（这里不做权限预判，ack 会回一句人话）。
     */
    startCombat(
      surprise: CombatSurpriseSide,
      cb?: (resp: { ok?: boolean; message?: string; surprise?: CombatSurpriseSide }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit('combat:start', { surprise }, cb);
    },

    /**
     * 结束遭遇（M23 / T-M23-03）：场上还有活怪会被拒；全灭后按 CR 结算 XP。
     * `awardXp` 缺省为 true（服务端 schema default），显式传 false 只拿建议值。
     */
    endCombat(
      awardXp: boolean,
      cb?: (resp: {
        ok?: boolean;
        message?: string;
        totalXp?: number;
        perPc?: number;
        awarded?: string[];
        skipped?: string[];
      }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit('combat:end', { awardXp }, cb);
    },

    /**
     * 掷先攻（M23 / T-M23-01）：服务端替全场掷并返回降序名单；
     * **不写看板**——录入与推进只有 Host 能做（ADR-3-06），所以这里只回传给调用方展示。
     */
    rollInitiative(
      surprise: CombatSurpriseSide,
      cb?: (resp: {
        ok?: boolean;
        message?: string;
        entries?: Array<{ ref: string; label: string; roll: number }>;
        surprise?: CombatSurpriseSide;
      }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit('combat:roll-initiative', { surprise }, cb);
    },

    /** 切换地图（M17 续作，Host）：切到模组预设或切回会话地图库 */
    switchMap(
      payload: { presetId?: string; libraryId?: string },
      cb?: (resp: { ok?: boolean; message?: string }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit('map:switch', payload, cb);
    },

    /** 在地图上加标记（M17，Host）：kind='hazard' 加陷阱、'poi' 加地点 */
    addMapMark(
      payload: {
        kind: 'poi' | 'hazard';
        name: string;
        cell: { col: number; row: number };
        dc?: number;
        saveAbility?: 'str' | 'dex' | 'con' | 'int' | 'wis' | 'cha';
        damageExpr?: string;
        sceneName?: string;
        hint?: string;
      },
      cb?: (resp: { ok?: boolean; message?: string }) => void,
    ): void {
      if (!this.activeSessionId) return;
      getSocket().emit('map:add-mark', payload, cb);
    },

    /** 前往地图上的地点（M17，Host）：切场景 + 记一条事实 */
    travelTo(poiId: string, cb?: (resp: { ok?: boolean; message?: string }) => void): void {
      if (!this.activeSessionId) return;
      getSocket().emit('map:travel', { poiId }, cb);
    },

    requestPreview(): void {
      // host only（服务端同校验）；回包走 kp:promptPreview 监听。副 Host 同权（canHost）
      if (!this.canHost || !this.activeSessionId) return;
      this.previewLoading = true;
      getSocket().emit('kp:previewPrompt', {});
    },

    /** 房内实时指标（T-M6-05，FR-13 / R-02）：仅 Host，回包走 kp:metricsResult */
    requestMetrics(sessionId?: string): void {
      if (!this.canHost || !this.activeSessionId) return;
      this.metricsLoading = true;
      getSocket().emit('kp:metrics', sessionId ? { sessionId } : {});
    },

    setAdminToken(token: string): void {
      // 令牌只进 sessionStorage（唯一真源）；store 里只留「填没填」这个给界面看的布尔
      writeAdminToken(token.trim());
      this.hasAdminToken = readAdminToken() !== '';
    },

    // ---- 建房 / 剧本 / AI 模型（2026-10-08 可用性改造）----
    // 三件事此前都只能靠命令行或手改 config.yaml，页面上是「找不到入口」；
    // 这里统一收敛成管理面 REST 调用 + 一句人话错误。

    /**
     * 新建房间（POST /rooms）：建房者令牌只在响应里回一次，落到 createdRoom 给结果页。
     * 建房后由调用方拿 inviteCode/hostToken 直接 join，用户不必手抄。
     */
    async createRoom(name: string, memberLimit: number): Promise<boolean> {
      this.error = '';
      try {
        const room = await adminRequest<{
          id: string;
          name: string;
          inviteCode: string;
          hostToken: string;
        }>(
          '/rooms',
          'POST',
          { name, memberLimit },
          '这台服务器设了管理令牌：请在下方「管理令牌」处填写后再建',
        );
        this.createdRoom = {
          roomId: room.id,
          name: room.name,
          inviteCode: room.inviteCode,
          hostToken: room.hostToken,
        };
        return true;
      } catch (error) {
        this.error = messageOf(error);
        return false;
      }
    },

    /**
     * 房间列表（P2-31）：`GET /rooms`（管理面）。
     * 入口页据此列出房间并支持删除 —— 此前前端**零处**调用它 ⇒ 界面上没有房间列表 ✗。
     */
    async loadRooms(): Promise<void> {
      this.roomsLoading = true;
      this.error = '';
      try {
        this.rooms = await adminRequest<typeof this.rooms>('/rooms', 'GET');
      } catch (error) {
        this.error = messageOf(error);
      } finally {
        this.roomsLoading = false;
      }
    },

    /**
     * 删除房间（P2-31）：`DELETE /rooms/:id` → 204。
     * 服务端删的是整个 `data/rooms/<id>/`（房间文件 + 全部会话/消息/状态板）——**不可恢复**。
     * 成功后从本地列表移除；失败给一句人话（不静默）。
     */
    async deleteRoomById(roomId: string): Promise<boolean> {
      this.error = '';
      try {
        await adminRequest<void>(`/rooms/${encodeURIComponent(roomId)}`, 'DELETE');
        this.rooms = this.rooms.filter((r) => r.id !== roomId);
        return true;
      } catch (error) {
        this.error = messageOf(error);
        return false;
      }
    },

    // ---- 开局准备：角色分配（2026-10-09 可用性改造）----
    // 角色是开局前唯一必须「点选」的东西，所以走的是「选中即落库」，不设确认步骤。

    /** 卡库 + 本房名册一起拉（都走管理面，零配置服务器免令牌） */
    async loadSetupData(): Promise<void> {
      if (!this.roomId) return;
      this.rosterLoading = true;
      try {
        this.cards = await adminRequest<CardEntry[]>('/cards', 'GET');
        this.roster = await adminRequest<typeof this.roster>(`/rooms/${this.roomId}/pcs`, 'GET');
      } catch (error) {
        this.error = messageOf(error);
      } finally {
        this.rosterLoading = false;
      }
    },

    /** 把卡库里的一张玩家卡指派给成员（PUT /rooms/:id/pcs/:memberId） */
    async assignPc(memberId: string, cardId: string): Promise<boolean> {
      if (!this.roomId) return false;
      this.error = '';
      try {
        await adminRequest(`/rooms/${this.roomId}/pcs/${memberId}`, 'PUT', { cardId });
        await this.loadSetupData();
        return true;
      } catch (error) {
        this.error = messageOf(error);
        return false;
      }
    },

    /** 无卡速建：直接给成员建一张空白角色表（名字必填，其余按规则书默认值） */
    async assignBlankPc(
      memberId: string,
      playerName: string,
      rulebook: 'coc7' | 'dnd5e',
    ): Promise<boolean> {
      if (!this.roomId || playerName.trim() === '') return false;
      this.error = '';
      const sheet =
        rulebook === 'coc7'
          ? {
              rulebook: 'coc7' as const,
              playerName: playerName.trim(),
              occupation: '调查员',
              str: 50,
              con: 50,
              siz: 50,
              dex: 50,
              app: 50,
              int: 50,
              pow: 50,
              edu: 50,
              luck: 50,
              hp: 10,
              mp: 10,
              san: 50,
              db: '0',
              build: '0',
              skills: {},
            }
          : {
              rulebook: 'dnd5e' as const,
              playerName: playerName.trim(),
              occupation: '冒险者',
              abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
              proficiencyBonus: 2,
              ac: 10,
              hp: { max: 10, current: 10 },
              proficientSkills: [],
              proficientSaves: [],
            };
      try {
        await adminRequest(`/rooms/${this.roomId}/pcs/${memberId}`, 'PUT', { sheet });
        await this.loadSetupData();
        return true;
      } catch (error) {
        this.error = messageOf(error);
        return false;
      }
    },

    async undeclarePc(memberId: string): Promise<boolean> {
      if (!this.roomId) return false;
      this.error = '';
      try {
        await adminRequest(`/rooms/${this.roomId}/pcs/${memberId}`, 'DELETE');
        await this.loadSetupData();
        return true;
      } catch (error) {
        this.error = messageOf(error);
        return false;
      }
    },

    /** 剧本列表（GET /modules）；顺带探测有没有内置示例可一键装载 */
    async loadModules(): Promise<void> {
      this.modulesLoading = true;
      try {
        this.modules = await adminRequest<ModuleInfo[]>('/modules', 'GET');
        const probe = await adminRequest<{ available: boolean }>(
          '/modules/samples',
          'GET',
          undefined,
          '需要管理令牌',
        ).catch(() => null);
        this.samplesAvailable = probe?.available === true;
      } catch (error) {
        this.error = messageOf(error);
        this.modules = [];
      } finally {
        this.modulesLoading = false;
      }
    },

    /** 一键装载内置示例剧本（POST /modules/samples，幂等）：返回给人看的总结 */
    async installSampleModules(): Promise<string> {
      this.error = '';
      try {
        const results = await adminRequest<
          Array<{
            id: string;
            name?: string;
            status: 'installed' | 'already' | 'skipped';
            message?: string;
          }>
        >('/modules/samples', 'POST');
        const installed = results.filter((r) => r.status === 'installed').length;
        const already = results.filter((r) => r.status === 'already').length;
        const skipped = results.filter((r) => r.status === 'skipped');
        await this.loadModules();
        if (skipped.length > 0) {
          return `装好 ${installed} 个、已有 ${already} 个；${skipped.length} 个校验失败：${skipped[0]?.message ?? ''}`;
        }
        return `已装载 ${installed} 个剧本${already > 0 ? `（另有 ${already} 个之前已装）` : ''}`;
      } catch (error) {
        this.error = messageOf(error);
        return '';
      }
    },

    /** 当前 AI 配置（GET /llm） */
    async loadLlmConfig(): Promise<void> {
      this.llmLoading = true;
      try {
        this.llm = await adminRequest<LlmSnapshot>('/llm', 'GET');
      } catch (error) {
        this.error = messageOf(error);
        this.llm = null;
      } finally {
        this.llmLoading = false;
      }
    },

    /** 保存 AI 配置（PATCH /llm）：下一次 AI 调用即生效，无需重启服务 */
    async saveLlmConfig(patch: LlmConfigPatch): Promise<boolean> {
      this.error = '';
      try {
        this.llm = await adminRequest<LlmSnapshot>('/llm', 'PATCH', patch);
        return true;
      } catch (error) {
        this.error = messageOf(error);
        return false;
      }
    },

    /** 连通性自检（POST /llm/test）：可带一份未保存的配置先试后存 */
    async testLlmConnection(patch?: LlmConfigPatch): Promise<LlmTestResult> {
      this.llmTesting = true;
      try {
        return await adminRequest<LlmTestResult>('/llm/test', 'POST', patch ?? {});
      } catch (error) {
        return { ok: false, latencyMs: 0, model: '', message: messageOf(error) };
      } finally {
        this.llmTesting = false;
      }
    },

    /** 会话列表（GET /rooms/{id}/sessions）：管理面，需令牌 */
    async loadSessions(): Promise<void> {
      if (!this.roomId) return;
      this.sessionsLoading = true;
      try {
        this.sessions = await adminRequest<Session[]>(`/rooms/${this.roomId}/sessions`, 'GET');
      } catch (error) {
        this.error = messageOf(error);
      } finally {
        this.sessionsLoading = false;
      }
    },

    /** 结束会话（POST .../end）；结束的是活跃会话时服务端会清空 activeSessionId */
    async endSession(sessionId: string): Promise<void> {
      if (!this.roomId) return;
      try {
        await adminRequest<Session>(`/rooms/${this.roomId}/sessions/${sessionId}/end`, 'POST');
        if (this.activeSessionId === sessionId) this.activeSessionId = null;
        await this.loadSessions();
      } catch (error) {
        this.error = messageOf(error);
      }
    },

    /** 切换活跃会话（PUT /rooms/{id}/active-session，FR-11 连载复播） */
    async activateSession(sessionId: string): Promise<void> {
      if (!this.roomId) return;
      try {
        await adminRequest<Session>(`/rooms/${this.roomId}/active-session`, 'PUT', { sessionId });
        this.activeSessionId = sessionId;
      } catch (error) {
        this.error = messageOf(error);
      }
    },

    /** 会话运行时设置（PATCH .../settings）：写回 session.json，下一次 AI 调用即生效 */
    async saveSessionSettings(sessionId: string, patch: SessionSettingsPatch): Promise<boolean> {
      if (!this.roomId || Object.keys(patch).length === 0) return false;
      try {
        const updated = await adminRequest<Session>(
          `/rooms/${this.roomId}/sessions/${sessionId}/settings`,
          'PATCH',
          patch,
        );
        const index = this.sessions.findIndex((s) => s.id === updated.id);
        if (index >= 0) this.sessions[index] = updated;
        else this.sessions.push(updated);
        return true;
      } catch (error) {
        this.error = messageOf(error);
        return false;
      }
    },

    /** KP 叙事流式增量（T-M3-08）：同触发源追加，换 seq 重开占位（AI 回合房间级串行，同时至多一段） */
    appendNarrationDelta(seq: number, delta: string): void {
      if (this.streaming?.seq !== seq) {
        this.streaming = { seq, content: delta };
        return;
      }
      this.streaming.content += delta;
    },

    /** 叙事收尾（T-M3-08）：完整消息已随 msg:broadcast 落入时间线，清占位 */
    finishNarration(): void {
      this.streaming = null;
    },

    ingest(list: Message[]): void {
      for (const msg of list) {
        if (msg.seq <= this.maxSeq) continue; // 补发与实时流可能重叠，按 seq 去重
        this.messages.push(msg);
        this.maxSeq = msg.seq;
        if (msg.type === 'system' && msg.subtype === 'join' && !msg.content.startsWith(this.name)) {
          // 名册变更以服务端 join ack 为准，这里仅触发一次轻量刷新
          void this.refreshMembers();
        }
      }
    },

    async refreshMembers(): Promise<void> {
      if (!this.roomId) return;
      try {
        // 玩家侧端点：免管理令牌，且不下发邀请码（2026-09-25 路由分离）
        const res = await fetch(`/rooms/${this.roomId}/public`);
        if (res.status === 404) {
          /**
           * P2-31：房间被管理员删掉了。此前的 `if (!res.ok) return;` 是**静默吞掉** ✗ ——
           * 房内成员会一直停在旧界面上、没有任何解释。现在：**清座席回首页 + 一句可读提示** ✓。
           * ⚠️ 顺序要紧：`leaveRoom()` 会 `$reset()` 把 error 清空 ⇒ 提示必须在它之后设。
           */
          this.leaveRoom();
          this.error = '房间已被删除，已返回首页';
          return;
        }
        if (!res.ok) return;
        const room = (await res.json()) as { activeSessionId?: string | null };
        this.activeSessionId = room.activeSessionId ?? null;
      } catch {
        // 忽略：成员名册以 join ack / 后续提案事件为准
      }
    },

    reset(): void {
      socket?.disconnect();
      socket = null;
      this.$reset();
    },

    /** 迭代 10：离开房间——清座席回首页；不清会让刷新后静默顶回旧座 */
    leaveRoom(): void {
      clearSeat();
      this.reset();
    },
  },
});

/**
 * 管理面 REST 出口（T-M6-04/05）：带上 KP 填的 X-Admin-Token。
 *
 * ⚠️ 自 M25 / P2-18 起这里是 `http.ts` 的**薄包装**——头拼装、无 body 不带 `Content-Type`、
 * 错误翻译（401 → 唯一文案；否则服务端 `message` 优先）**都只有 `adminRequestJson` 一处实现**。
 * **别在这里再写第二份**（`tests/web-http-guard.test.ts` 会红）。
 */
async function adminRequest<T>(
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  body?: unknown,
  /** 401 的人话提示：不同场景的补救动作不同（KP 控制台填 vs 建房面板填） */
  tokenHint: string = ADMIN_TOKEN_HINT,
): Promise<T> {
  return adminRequestOrThrow<T>(
    path,
    {
      method,
      ...(body === undefined ? {} : { body }),
      ...(tokenHint === ADMIN_TOKEN_HINT ? {} : { tokenHint }),
    },
    { adminToken: readAdminToken() },
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '管理面请求失败';
}

/**
 * 开团后能对**名册**做什么（P1-8）——**判据与措辞都不在这里**。
 *
 * ⚠️ 自 P2-21 起，**唯一真源搬进了 `packages/shared/src/roster-edit.ts`**：
 * 这条规则是**三处同说一句话**（界面禁用原因 / 服务端拒绝文案 / `sync-to-board` 的 409），
 * 而**这条缺陷整个就是从「同一件事在不同地方有不同说法」来的**
 * （UI 禁用了它自己 tooltip 推荐的路径、服务端 404 又在教同一条走不通的路）。
 * 所以「同源」现在是**由构造保证**的：三处都 import 同一个函数与同一句 `ROSTER_EDIT_BLOCKED_MESSAGE`，
 * 不再靠各自记得抄对。
 *
 * 这里保留同名 re-export 只是**兼容既有 import**（`CardImportPanel.vue` 与用例都从这里取）——
 * **别在本文件重新实现一遍**；要改判据或措辞，改 shared 那一处。
 */
export { rosterEditBlockReason } from '@behindveil/shared';

/**
 * 未开团返回空串；开团后**允许改**时给一句说明。
 *
 * 与 `rosterEditBlockReason` **刻意分开**：一个是「为什么不能点」，一个是「点了会怎样」，
 * 混成一条 tooltip 会让允许的那一态看不出名册改动不进会话这件事。
 */
export function rosterEditInfoText(sessionActive: boolean): string {
  return sessionActive
    ? '已开团：声明只进名册、不进当前会话；中途加入的角色，声明后点该行的「同步进当前会话」把它装进来。'
    : '';
}

function getSocket(): Socket<ServerToClientEvents, ClientToServerEvents> {
  if (socket) return socket;
  const store = useSessionStore();

  socket = io({ auth: { protocol: PROTOCOL_VERSION } });

  socket.on('connect', () => {
    store.connected = true;
    store.streaming = null; // 重连后 lastSeq 补发带来完整叙事，流式占位作废
    if (store.view === 'room' && store.memberId) {
      // 断线重连：重入房并让服务端补发缺口。
      // hostToken 必须回传（2026-10-08 模拟实团回归）：token-Host 房的重连缺它时，
      // 服务端无法核验 Host 身份 → 原成员被置空并以玩家身份新建重复成员，
      // 且 presence 降级为玩家（预览/状态编辑全部被拒）。座席凭据与首发一致。
      const seat = readSeat();
      const hostToken = seat?.memberId === store.memberId ? (seat?.hostToken ?? '') : '';
      socket?.emit(
        'room:join',
        {
          inviteCode: store.inviteCode,
          name: store.name,
          wantRole: 'player',
          memberId: store.memberId,
          ...(hostToken ? { hostToken } : {}),
          ...(store.maxSeq > 0 ? { lastSeq: store.maxSeq } : {}),
        },
        (resp: JoinAck) => {
          if (resp.ok) {
            store.connectionLost = false;
            store.activeSessionId = resp.activeSessionId ?? null;
            store.members = resp.members ?? [];
            if (resp.role) store.role = resp.role; // 服务端权威角色回写（防降级漂移）
            // 副 Host 身份同权威回写：重连后不能把副 KP 的面板丢掉（M25 / P2-3）
            if (resp.coHostMemberId !== undefined) {
              store.coHostMemberId = resp.coHostMemberId ?? null;
            }
          }
        },
      );
    }
  });

  socket.on('disconnect', () => {
    store.connected = false;
    if (store.view === 'room') store.connectionLost = true;
  });

  socket.on('msg:broadcast', (payload) => {
    store.ingest([payload.msg]);
  });

  socket.on('narration:delta', ({ seq, delta }) => {
    store.appendNarrationDelta(seq, delta);
  });

  socket.on('narration:done', () => {
    store.finishNarration();
  });

  socket.on('error:app', (payload) => {
    store.error = payload.message ? `[${payload.code}] ${payload.message}` : payload.code;
    store.previewLoading = false;
    store.metricsLoading = false;
  });

  socket.on('kp:promptPreview', (payload) => {
    store.preview = payload.pipeline;
    store.previewLoading = false;
  });

  socket.on('kp:metricsResult', (payload) => {
    store.metrics = payload;
    store.metricsLoading = false;
  });

  socket.on('state:broadcast', (payload) => {
    store.stateBoard = payload.stateBoard;
  });

  // 房间状态快照（2026-10-07）：成员进离/开团后全员对齐——此前已连接客户端
  // 只在自己 join ack 时拿过一次名册与活跃会话，之后永远滞后
  socket.on('room:sync', (payload) => {
    store.members = payload.members;
    /**
     * 在线态（M25 / P2-20）：**服务端是权威，前端只渲染不推断**。
     * 旧服务端不带这个字段 → 置回 `null`（未知）：界面据此退回「不说在线」的措辞，
     * **不能**因为「不知道」就默认所有人都算在线（那正是被修的层次混用）。
     * 同样的道理：离开房间时也要清掉，避免下次进房前残留上一个房间的在线态。
     */
    store.onlineMemberIds = payload.onlineMemberIds ?? null;
    store.activeSessionId = payload.activeSessionId;
    /**
     * 副 Host 身份（M25 / P2-3）：设/撤副 Host、Host 转让都会推这一项。
     * `undefined` = 旧服务端没带这个字段 → **保留本地值**，不要清成 null
     * （否则滚动升级窗口里副 KP 的面板会凭空消失）；`null` 才是「明确没有副 Host」。
     */
    if (payload.coHostMemberId !== undefined) {
      store.coHostMemberId = payload.coHostMemberId ?? null;
    }
  });

  return socket;
}
