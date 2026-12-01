import {
  DEFAULT_NAT20_RULE,
  type GlobalIndexEntry,
  type Member,
  type Nat20Rule,
  type PipelineTracePayload,
  type Session,
  type SessionSettings,
} from '@behindveil/shared';

/**
 * KP 控制台纯逻辑（T-M6-04/05，FR-13 / R-02）。
 *
 * 抽成 .ts 是为了可测：trace 结构整理、数值/成本格式化、参数校验都不碰 DOM，
 * 组件只负责渲染。数值口径一律来自服务端（指标与 trace 都是服务端下发的）。
 */

// ---- 「在线」候选（M25 / P2-20）：修掉「把持久化名册当在线名单」的层次混用 ----
//
// 病史：Host 转让 / 副 Host 两处下拉标着「（在线）」，选项却直接取自 `members`
// （`members.json` 的**持久化名册**——**离开不删人**）⇒ 离线成员也列在里面，
// 点了被服务端 400「该成员不在线」，玩家以为系统坏了。
// 现在候选 = 名册 ∩ **服务端下发的在线集合**；**未知（旧服务端没带该字段）时不假装知道**。

/**
 * 可接任 Host / 可任副 Host 的候选：玩家、非本人、**且在线的**。
 *
 * @param members 持久化名册（`room:sync.members`）
 * @param meId 我自己（不能转让给自己）
 * @param onlineMemberIds 服务端下发的在线集合；**`null` = 未知**（旧服务端）
 *
 * 未知时**不过滤**（信息不足，宁多勿错杀），但调用方必须同时用
 * {@link candidateHintOf} 的措辞——**未知时不许出现「在线」字样**。
 */
export function candidateMembers(
  members: readonly Member[],
  meId: string | null,
  onlineMemberIds: readonly string[] | null,
): Member[] {
  const online = onlineMemberIds === null ? null : new Set(onlineMemberIds);
  return members.filter(
    (m) => m.role === 'player' && m.id !== meId && (online === null || online.has(m.id)),
  );
}

/**
 * 空态/占位文案。
 *
 * **已知**在线态时说「没有…**的在线**成员」；**未知**时只敢说「没有其他成员…」
 * ——「不确定就不许写『在线』」是这次修的缺陷的正面表述。
 *
 * ⚠️ **空态句要短**（Lead 2026-11-01 裁决）：下拉宽度有限，长句会被截成
 * 「当前没有其他在线成员可」，**看着像坏了**。完整解释放在下拉下面的提示行里
 * ——**一个位置只说一件事，长的那个去该去的地方**。
 */
export function candidateHintOf(
  onlineMemberIds: readonly string[] | null,
  action: 'transfer' | 'cohost',
  empty: boolean,
  /** `true` = 下拉**下面那行提示**用的完整句（空间够）；缺省 = 下拉占位用的短句 */
  long = false,
): string {
  const known = onlineMemberIds !== null;
  const isTransfer = action === 'transfer';
  if (empty) {
    if (long) {
      // 完整句（提示行）：说清**为什么**与**下一步**。
      // 注意未知分支**一个字都不提「在线」**（不是怕字面，而是**不许对用户断言谁知道在线**；
      // 「旧服务端没带这个字段」是实现细节，留在代码注释里，不往界面塞）。
      return known
        ? isTransfer
          ? '当前没有其他在线成员可接任——等对方上线后再试'
          : '当前没有其他在线成员可设副 Host——等对方上线后再试'
        : isTransfer
          ? '当前没有其他成员可接任——等对方进房后再试'
          : '当前没有其他成员可设副 Host——等对方进房后再试';
    }
    // 短句（下拉占位）：**中英文之间留空格**，别拼成「Host的」
    return known
      ? isTransfer
        ? '没有可接任的在线成员'
        : '没有可设副 Host 的在线成员'
      : isTransfer
        ? '没有其他成员可接任'
        : '没有其他成员可设副 Host';
  }
  const label = isTransfer ? '选择接任成员' : '选择副 Host';
  return known ? `${label}（在线）` : label;
}

// ---- 阶段名 → 界面文案（管线阶段名是契约，界面另给中文短名）----

const STAGE_LABELS: Record<string, string> = {
  'S1-skeleton': '骨架（人格 + 规则速查）',
  'S2-state': '状态板注入',
  'S3-worldbook-scan': '世界书扫描',
  'S4-budget-cut': '预算裁剪',
  'S5-history-trim': '历史裁剪',
  'S6-assemble': '组装',
  'S7-validate': '硬顶校验',
};

export interface StageView {
  name: string;
  label: string;
  tokenCount: number;
}

/** 世界书命中条目视图（含匹配关键词与被裁标记，FR-13） */
export interface WorldBookHitView {
  uid: number;
  matchedKeys: string[];
  matchedSecondary: string[];
  /** 常驻条目：无需关键词匹配 */
  constant: boolean;
  /** kpOnly = 模组真相，只进 prompt */
  kpOnly: boolean;
  /** 预算内（S4 未裁掉） */
  included: boolean;
}

export interface TraceSummary {
  stages: StageView[];
  /** 最终 prompt 总 token（取 S7，缺失时退回各阶段之和） */
  totalTokens: number;
  scan: { scannedMessages: number; entryCount: number };
  budget: {
    budgetTokens: number;
    usedTokens: number;
    includedUids: number[];
    droppedUids: number[];
  };
  hits: WorldBookHitView[];
  history: {
    total: number;
    kept: number;
    trimmed: number;
    synopsisInjected: boolean;
  };
  validate: {
    totalTokens: number;
    hardCap: number | null;
    overBudget: boolean;
    fallbackRounds: number;
  };
  messages: Array<{ role: string; content: string; charCount: number }>;
}

type JsonRecord = Record<string, unknown>;

/**
 * trace.stages[].detail 在线上契约里是 unknown（z.unknown）：管线各阶段形状不同，
 * 且允许以后加字段。这里只做防御式取值，取不到就退回默认，不因缺字段崩界面。
 */
function asRecord(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function num(source: JsonRecord, key: string, fallback: number): number {
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function nullableNum(source: JsonRecord, key: string): number | null {
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function numList(source: JsonRecord, key: string): number[] {
  const value = source[key];
  return Array.isArray(value) ? value.filter((x): x is number => typeof x === 'number') : [];
}

function strList(source: JsonRecord, key: string): string[] {
  const value = source[key];
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
}

function bool(source: JsonRecord, key: string): boolean {
  return source[key] === true;
}

/** PipelineTrace → 界面视图：按阶段名取 detail，命中条目带上「是否被裁」 */
export function summarizeTrace(trace: PipelineTracePayload): TraceSummary {
  const details = new Map<string, JsonRecord>();
  const stages: StageView[] = [];
  for (const stage of trace.stages) {
    const detail = asRecord(stage.detail);
    details.set(stage.name, detail);
    stages.push({
      name: stage.name,
      label: STAGE_LABELS[stage.name] ?? stage.name,
      tokenCount: stage.tokenCount,
    });
  }
  const detailOf = (name: string): JsonRecord => details.get(name) ?? {};

  const scan = detailOf('S3-worldbook-scan');
  const budget = detailOf('S4-budget-cut');
  const history = detailOf('S5-history-trim');
  const validate = detailOf('S7-validate');

  const includedUids = numList(budget, 'includedUids');
  const droppedUids = numList(budget, 'droppedUids');
  const rawHits = scan['hits'];

  return {
    stages,
    totalTokens: num(
      validate,
      'totalTokens',
      stages.reduce((sum, stage) => sum + stage.tokenCount, 0),
    ),
    scan: {
      scannedMessages: num(scan, 'scannedMessageCount', 0),
      entryCount: num(scan, 'entryCount', 0),
    },
    budget: {
      budgetTokens: num(budget, 'budgetTokens', 0),
      usedTokens: num(budget, 'usedTokens', 0),
      includedUids,
      droppedUids,
    },
    hits: Array.isArray(rawHits)
      ? rawHits.map((raw) => {
          const hit = asRecord(raw);
          const uid = num(hit, 'uid', -1);
          return {
            uid,
            matchedKeys: strList(hit, 'matchedKeys'),
            matchedSecondary: strList(hit, 'matchedSecondary'),
            constant: bool(hit, 'constant'),
            kpOnly: bool(hit, 'kpOnly'),
            included: includedUids.includes(uid),
          };
        })
      : [],
    history: {
      total: num(history, 'total', 0),
      kept: num(history, 'kept', 0),
      trimmed: num(history, 'trimmed', 0),
      synopsisInjected: bool(history, 'synopsisInjected'),
    },
    validate: {
      totalTokens: num(validate, 'totalTokens', 0),
      hardCap: nullableNum(validate, 'hardCap'),
      overBudget: bool(validate, 'overBudget'),
      fallbackRounds: num(validate, 'fallbackRounds', 0),
    },
    messages: trace.messages.map((message) => ({
      role: message.role,
      content: message.content,
      charCount: message.content.length,
    })),
  };
}

/** 命中条目命中原因：常驻 / 主关键词 / 二级关键词 */
export function formatHitKeywords(hit: WorldBookHitView): string {
  if (hit.constant) return '常驻条目';
  const primary = hit.matchedKeys.join('、');
  const secondary =
    hit.matchedSecondary.length > 0 ? `（二级：${hit.matchedSecondary.join('、')}）` : '';
  return `${primary}${secondary}`;
}

// ---- 数值 / 成本格式化（R-02 防控：让开销一眼可读）----

/** 千分位；非有限值统一显示破折号，不显示 NaN */
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const digits = Math.round(value).toString();
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 估算费用：小额多给几位小数，避免「¥0.00」把真实开销抹平 */
export function formatCostCny(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const digits = abs === 0 ? 0 : abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
  return `¥${value.toFixed(digits)}`;
}

/** rate 是 0–1 的小数 */
export function formatPercent(rate: number): string {
  if (!Number.isFinite(rate)) return '—';
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatLatency(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  return ms >= 1_000 ? `${(ms / 1_000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

// ---- 会话展示 ----

export function sessionStateLabel(session: Session): string {
  return session.endedAt === null ? '进行中' : '已结束';
}

/** ISO8601（UTC）→ `YYYY-MM-DD HH:mm UTC`，短到能塞进右栏 */
export function formatIsoShort(iso: string): string {
  return iso.length >= 16 ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : iso;
}

// ---- 跨房间检索（v3 T-M11-05，FR-34）----

/** 索引行类型 → 界面短标签（与消息流同一套叫法，避免 KP 认两套词） */
const SEARCH_TYPE_LABELS: Record<GlobalIndexEntry['type'], string> = {
  ic: '扮演',
  ooc: '场外',
  system: '系统',
  dice: '掷骰',
  narration: '叙事',
  state_snapshot: '快照',
};

/**
 * 组装 `GET /search` 查询串。
 * 抽成纯函数是为了可测：roomId/limit 缺省不出现在串里（服务端才用默认值，
 * 前端不该替服务端猜），关键词空串也不该发出请求。
 */
export function buildSearchQuery(q: string, roomId?: string, limit?: number): string | null {
  const trimmed = q.trim();
  if (trimmed === '') return null;
  const params = new URLSearchParams({ q: trimmed });
  if (roomId !== undefined && roomId !== '') params.set('roomId', roomId);
  if (limit !== undefined && Number.isInteger(limit) && limit > 0) {
    params.set('limit', String(limit));
  }
  return `?${params.toString()}`;
}

/** 命中行的来源标签：`扮演 · r_abc/ses_x #12`——跨房间检索要一眼看出是哪一团的 */
export function formatSearchHit(entry: GlobalIndexEntry): string {
  const label = SEARCH_TYPE_LABELS[entry.type] ?? entry.type;
  const room = entry.roomId.length > 12 ? `${entry.roomId.slice(0, 12)}…` : entry.roomId;
  return `${label} · ${room}/${entry.sessionId} #${entry.seq}`;
}

/** 掷骰行与快照行没有正文，界面要有个说法，不能显示成空白 */
export function formatSearchContent(entry: GlobalIndexEntry): string {
  if (entry.content !== '') return entry.content;
  return entry.type === 'state_snapshot' ? '（状态板快照）' : '（无文本）';
}

// ---- LLM 参数校验（PATCH /rooms/{id}/sessions/{sid}/settings）----

export interface SessionSettingsPatch {
  temperature?: number;
  maxHistoryMessages?: number;
  worldBookBudgetTokens?: number;
  nat20Rule?: Nat20Rule;
}

/** 表单值一律是字符串（input value），校验后才成数字；nat20Rule 是下拉选择，直接是枚举值 */
export interface SettingsDraft {
  temperature: string;
  maxHistoryMessages: string;
  worldBookBudgetTokens: string;
  /** nat20/nat1 适用面（v2 FR-22，5e 消费；COC 房改它不改判定） */
  nat20Rule: Nat20Rule;
}

export type SettingsFieldErrors = Partial<Record<keyof SettingsDraft, string>>;

export interface SettingsParseResult {
  /** 只含「合法且与当前值不同」的字段；空对象表示无改动，不该发请求 */
  patch: SessionSettingsPatch;
  errors: SettingsFieldErrors;
  ok: boolean;
}

function toNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/**
 * 校验并对齐服务端口径（rooms.ts 的 SessionSettingsPatchSchema）：
 * temperature 0–2、maxHistoryMessages 正整数、worldBookBudgetTokens 非负整数。
 *
 * 留空 = 不修改该项（2026-10-09 界面体检修复：此前初始空草稿就满屏
 * 「必须是数字」，看起来像报错，真人是懵的）。
 *
 * current 为 null（还没读到会话设置）时不做「是否改动」的比对，照发——
 * KP 在拿不到当前值时也要能把参数写进去。
 */
export function parseSettingsDraft(
  draft: SettingsDraft,
  current: SessionSettings | null,
): SettingsParseResult {
  const errors: SettingsFieldErrors = {};
  const patch: SessionSettingsPatch = {};

  const temperature = toNumber(draft.temperature);
  if (draft.temperature.trim() === '') {
    // 留空 = 不改
  } else if (temperature === null) errors.temperature = 'temperature 必须是数字';
  else if (temperature < 0 || temperature > 2) errors.temperature = 'temperature 需在 0–2 之间';
  else if (current === null || current.temperature !== temperature) patch.temperature = temperature;

  const maxHistoryMessages = toNumber(draft.maxHistoryMessages);
  if (draft.maxHistoryMessages.trim() === '') {
    // 留空 = 不改
  } else if (maxHistoryMessages === null) errors.maxHistoryMessages = '裁剪窗必须是数字';
  else if (!Number.isInteger(maxHistoryMessages) || maxHistoryMessages <= 0)
    errors.maxHistoryMessages = '裁剪窗必须是正整数';
  else if (current === null || current.maxHistoryMessages !== maxHistoryMessages)
    patch.maxHistoryMessages = maxHistoryMessages;

  const worldBookBudgetTokens = toNumber(draft.worldBookBudgetTokens);
  if (draft.worldBookBudgetTokens.trim() === '') {
    // 留空 = 不改
  } else if (worldBookBudgetTokens === null) errors.worldBookBudgetTokens = '世界书预算必须是数字';
  else if (!Number.isInteger(worldBookBudgetTokens) || worldBookBudgetTokens < 0)
    errors.worldBookBudgetTokens = '世界书预算必须是非负整数';
  else if (current === null || current.worldBookBudgetTokens !== worldBookBudgetTokens)
    patch.worldBookBudgetTokens = worldBookBudgetTokens;

  // 下拉选择，值域由 UI 保证；缺省（旧会话无该字段）按官方口径比对，避免产生无意义的 patch
  if (current === null || (current.nat20Rule ?? DEFAULT_NAT20_RULE) !== draft.nat20Rule)
    patch.nat20Rule = draft.nat20Rule;

  return { patch, errors, ok: Object.keys(errors).length === 0 };
}
