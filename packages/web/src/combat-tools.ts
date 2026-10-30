import {
  ACTION_KINDS,
  ACTION_SPECS,
  availableActionKinds,
  COMBAT_SURPRISE_SIDES,
  ENCOUNTER_DIFFICULTY_LABELS,
} from '@behindveil/shared';
import type {
  ActionKind,
  CombatSurpriseSide,
  EncounterAssessment,
  EncounterDifficulty,
  EncounterInput,
  MobMode,
  MobResolveInput,
  MobResolveResult,
  TurnSlots,
} from '@behindveil/shared';
import type { ApiResult, FetchDeps } from './dnd2024.js';

/**
 * 战斗工具的数据层（M19 续作前端）。
 *
 * 按 web 包约定：可测逻辑放 .ts，.vue 只做渲染。这里只做三件事：
 * 1. 把「回合资源槽 + 失能」翻译成界面按钮（可用/不可用/为什么不可用）；
 * 2. 把角色卡上的死亡豁免记录翻译成可读状态；
 * 3. 把遭遇/怪群两个服务端接口的请求体拼好、把响应拼成人话。
 *
 * **这里不做任何规则计算**：预算、命中数、预计伤害全由服务端算好返回，
 * 前端只负责搬运与排版（项目铁律：界面只渲染，规则在服务端/共享包）。
 */

/** 失能时的统一提示（5e 2024：失能不能执行动作、附赠动作与反应） */
export const INCAPACITATED_HINT = '失能：不能执行动作、附赠动作与反应';

/** 一个动作按钮的展示数据 */
export interface ActionButtonView {
  kind: ActionKind;
  label: string;
  /** 效果要点（来自 shared ACTION_SPECS，界面与 prompt 同一套文案） */
  effect: string;
  enabled: boolean;
  /** 不可用的原因；可用时为空串 */
  hint: string;
}

/**
 * 本回合可用的动作按钮。
 *
 * `slots` 缺省表示「这一回合的资源没被追踪」（例如地图上没有该棋子），
 * 此时不拦人——全部给可用，避免界面比服务端更严把人挡住。
 */
/**
 * 这些动作**不由 `combat:action` 结算**，因此不该出现在动作按钮里。
 *
 * `cast-bonus`（附赠动作施法）：真正施法走 `combat:cast`（它要选法术、环阶、目标）。
 * 若把这一项也渲染成按钮，玩家点它会「扣掉附赠动作却什么也没发生」——
 * 这类假按钮比没有按钮更糟，它会让玩家以为功能坏了。
 * 附赠动作施法的入口在施法面板里（法术按自己的施法时间扣对应的槽）。
 */
const NOT_ACTION_BUTTONS: ReadonlySet<ActionKind> = new Set<ActionKind>(['cast-bonus']);

export function actionButtons(
  slots?: TurnSlots,
  options: { incapacitated?: boolean } = {},
): ActionButtonView[] {
  const all = ACTION_KINDS.filter((kind) => !NOT_ACTION_BUTTONS.has(kind));
  if (options.incapacitated === true) {
    return all.map((kind) => ({
      kind,
      label: ACTION_SPECS[kind].label,
      effect: ACTION_SPECS[kind].effect,
      enabled: false,
      hint: INCAPACITATED_HINT,
    }));
  }
  const usable =
    slots === undefined ? new Set<ActionKind>(all) : new Set(availableActionKinds(slots));
  return all.map((kind) => {
    const enabled = usable.has(kind);
    return {
      kind,
      label: ACTION_SPECS[kind].label,
      effect: ACTION_SPECS[kind].effect,
      enabled,
      hint: enabled ? '' : usedHint(kind),
    };
  });
}

/** 动作被用掉时的提示（按消耗类型区分：动作 vs 附赠动作） */
function usedHint(kind: ActionKind): string {
  return ACTION_SPECS[kind].cost === 'bonus' ? '本回合附赠动作已用完' : '本回合动作已用完';
}

/**
 * 这些状态在 2024 规则里都包含「失能」：麻痹 / 震慑 / 石化 / 昏迷。
 * 只做展示层的灰显判断；真正的动作拒绝由服务端按权威状态判定。
 */
const INCAPACITATING_IDS: ReadonlySet<string> = new Set([
  'incapacitated',
  'paralyzed',
  'stunned',
  'petrified',
  'unconscious',
]);

/** 状态列表里是否含「失能」（含派生状态）；只用来提前灰掉按钮，不替代服务端裁决 */
export interface ConditionLike {
  id?: string;
  label?: string;
}

export function isIncapacitated(conditions: readonly ConditionLike[] | null | undefined): boolean {
  if (conditions === null || conditions === undefined) return false;
  return conditions.some((c) => c.id !== undefined && INCAPACITATING_IDS.has(c.id));
}

/** 回合资源的一行读数（界面右侧小字） */
export interface TurnStatusRow {
  label: string;
  value: string;
  tone: 'ok' | 'used';
}

/** 回合资源读数；`slots` 缺省（未追踪）时返回空数组，界面不渲染这一段 */
export function turnStatusRows(slots?: TurnSlots): TurnStatusRow[] {
  if (slots === undefined) return [];
  const rows: TurnStatusRow[] = [
    {
      label: '动作',
      value: slots.actionUsed ? '已用' : '可用',
      tone: slots.actionUsed ? 'used' : 'ok',
    },
    {
      label: '附赠动作',
      value: slots.bonusUsed ? '已用' : '可用',
      tone: slots.bonusUsed ? 'used' : 'ok',
    },
    {
      label: '反应',
      value: slots.reactionUsed ? '已用' : '可用',
      tone: slots.reactionUsed ? 'used' : 'ok',
    },
  ];
  if (slots.dashBonusFt > 0) {
    rows.push({ label: '疾走加成', value: `${slots.dashBonusFt} 尺`, tone: 'ok' });
  }
  if (slots.disengaged) rows.push({ label: '撤离', value: '生效中', tone: 'ok' });
  if (slots.dodging) rows.push({ label: '回避', value: '生效中', tone: 'ok' });
  return rows;
}

/** 死亡豁免展示数据 */
export interface DeathSaveSummary {
  successes: number;
  failures: number;
  stable: boolean;
  dead: boolean;
  /** 三次成功的方块（界面直接按布尔渲染，不自己数） */
  successPips: boolean[];
  /** 三次失败的方块 */
  failurePips: boolean[];
  /** 一句话状态 */
  status: string;
  tone: 'good' | 'warn' | 'bad' | 'muted';
}

/** 只需要这几个字段：旧卡没有 deathSaves，COC 卡也没有 */
export interface DeathSaveSheetLike {
  rulebook?: string;
  deathSaves?: {
    successes: number;
    failures: number;
    stable: boolean;
    dead: boolean;
  } | null;
}

/** 角色卡 → 死亡豁免展示；不是 5e 卡或没有记录时返回 null（界面不显示这一段） */
export function deathSaveSummary(
  sheet: DeathSaveSheetLike | null | undefined,
): DeathSaveSummary | null {
  if (sheet === null || sheet === undefined) return null;
  if (sheet.rulebook !== 'dnd5e') return null;
  const state = sheet.deathSaves;
  if (state === null || state === undefined) return null;
  const successes = clampPips(state.successes);
  const failures = clampPips(state.failures);
  const summary: DeathSaveSummary = {
    successes,
    failures,
    stable: state.stable,
    dead: state.dead,
    successPips: pipsOf(successes),
    failurePips: pipsOf(failures),
    status: '',
    tone: 'warn',
  };
  if (state.dead) {
    summary.status = '已死亡';
    summary.tone = 'bad';
    return summary;
  }
  if (state.stable) {
    summary.status = '伤势稳定（仍昏迷）';
    summary.tone = 'good';
    return summary;
  }
  summary.status =
    successes + failures === 0
      ? '濒死：尚未掷死亡豁免'
      : `濒死：成功 ${successes} / 失败 ${failures}`;
  return summary;
}

/** 计数钳到 0..3（三次成功稳定、三次失败死亡） */
function clampPips(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(3, Math.trunc(n)));
}

function pipsOf(n: number): boolean[] {
  return [0, 1, 2].map((i) => i < n);
}

// ---- 遭遇构建 / 怪群结算：请求体构造（薄层，只做输入清洗） ----

/** 面板上的一行怪物输入（都是字符串，来自 input 框） */
export interface MonsterDraft {
  cr: string;
  count: string;
  name: string;
}

/**
 * 小队等级输入解析：逗号/斜杠/空白分隔，非法项丢弃，越界钳到 1–20。
 *
 * 等级是「每人一条」，所以保留重复项（3 个 3 级就是三条 3），不去重。
 */
export function parsePartyLevels(text: string): number[] {
  const parts = text
    .split(/[,，、/\s]+/)
    .map((p) => p.trim())
    .filter((p) => p !== '');
  const out: number[] = [];
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isFinite(n)) continue;
    out.push(Math.max(1, Math.min(20, Math.trunc(n))));
  }
  return out;
}

/**
 * 怪物行 → 请求体条目。
 *
 * 挑战等级空着的行是「还没填的输入框」，直接跳过（不是静默丢弃规则数据——
 * 真填了但拼错的 CR 会原样发给服务端，由服务端记进 unknownCrs）。
 */
export function parseMonsterDrafts(drafts: readonly MonsterDraft[]): Array<{
  cr: string;
  count: number;
  name?: string;
}> {
  const out: Array<{ cr: string; count: number; name?: string }> = [];
  for (const draft of drafts) {
    const cr = draft.cr.trim();
    if (cr === '') continue;
    const name = draft.name.trim();
    const count = Math.max(1, Math.min(50, Math.trunc(Number(draft.count)) || 1));
    out.push(name === '' ? { cr, count } : { cr, count, name });
  }
  return out;
}

/** 遭遇评估请求体（POST /combat/encounter/assess） */
export function assessEncounterRequest(
  levels: readonly number[],
  difficulty: EncounterDifficulty,
  monsters: ReadonlyArray<{ cr: string; count: number; name?: string }>,
): EncounterInput {
  return {
    partyLevels: levels.map((lv) => Math.max(1, Math.min(20, Math.trunc(lv)))).slice(0, 8),
    difficulty,
    monsters: monsters.slice(0, 30),
  };
}

/** 怪群结算请求体（POST /combat/mob/resolve） */
export function mobResolveRequest(input: {
  target: number;
  bonus: number;
  count: number;
  mode?: MobMode;
  damageExpr?: string;
}): MobResolveInput {
  const damageExpr = (input.damageExpr ?? '').trim();
  return {
    target: Math.trunc(input.target),
    bonus: Math.trunc(input.bonus),
    count: Math.trunc(input.count),
    mode: input.mode ?? 'normal',
    ...(damageExpr === '' ? {} : { damageExpr }),
  };
}

// ---- 响应 → 可渲染文本（纯函数） ----

/** 遭遇评估 → 几行中文（预算/花费/实际难度/提示） */
export function formatEncounterAssessment(a: EncounterAssessment): string[] {
  const lines: string[] = [];
  lines.push(`预算 ${a.budget} XP · 已花 ${a.spent} XP · 结余 ${a.remaining} XP`);
  if (a.ratio !== null) lines.push(`预算使用 ${Math.round(a.ratio * 100)}%`);
  lines.push(
    `实际难度：${ENCOUNTER_DIFFICULTY_LABELS[a.actualDifficulty]}${
      a.overBudget ? '（超出预算）' : ''
    }`,
  );
  if (a.unknownCrs.length > 0) {
    lines.push(`无法识别的挑战等级：${a.unknownCrs.join('、')}`);
  }
  for (const note of a.notes) lines.push(note);
  return lines;
}

/** 怪群结算 → 几行中文（所需骰值/命中数/预计伤害/说明） */
export function formatMobResult(r: MobResolveResult): string[] {
  const lines: string[] = [];
  lines.push(
    r.row === null
      ? `需要骰值 ${r.requiredRoll}（该模式下没有对应行，按不命中处理）`
      : `需要骰值 ${r.requiredRoll}（结算表第 ${r.row} 行）`,
  );
  lines.push(`命中 ${r.successes}/${r.count}（约 ${Math.round(r.rate * 100)}%）`);
  if (r.estimatedDamage !== null) lines.push(`预计伤害 ${r.estimatedDamage} 点`);
  if (r.note !== '') lines.push(r.note);
  return lines;
}

// ---- HTTP 调用（面板用；错误统一转成人话） ----
// 与 dnd2024.ts 的 callJson 同形：管理令牌只进 X-Admin-Token 头，401 翻译成人话。

function headersOf(adminToken: string): Record<string, string> {
  return adminToken === ''
    ? { 'Content-Type': 'application/json' }
    : { 'Content-Type': 'application/json', 'X-Admin-Token': adminToken };
}

async function callJson<T>(url: string, body: unknown, deps: FetchDeps): Promise<ApiResult<T>> {
  const doFetch = deps.fetchImpl ?? fetch;
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: headersOf(deps.adminToken),
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = `请求失败（${res.status}）`;
      try {
        const parsed = JSON.parse(text) as { message?: string };
        if (typeof parsed.message === 'string') message = parsed.message;
      } catch {
        // 非 JSON 错误体：保留状态码文案
      }
      return { ok: false, message };
    }
    return { ok: true, data: (text === '' ? null : JSON.parse(text)) as T };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : '网络错误' };
  }
}

/** 遭遇评估（服务端算预算与难度，前端只展示） */
export async function fetchEncounterAssessment(
  body: EncounterInput,
  deps: FetchDeps,
): Promise<ApiResult<EncounterAssessment>> {
  return callJson<EncounterAssessment>('/combat/encounter/assess', body, deps);
}

/** 怪群结算（服务端算命中数与预计伤害） */
export async function fetchMobResolve(
  body: MobResolveInput,
  deps: FetchDeps,
): Promise<ApiResult<MobResolveResult>> {
  return callJson<MobResolveResult>('/combat/mob/resolve', body, deps);
}

// ---- 遭遇开始/结束与掷先攻（M23 / T-M23-06c，含突袭标记 T-M23-02） ----
//
// 三件事全部由服务端裁决（开始与否、XP 怎么算、先攻怎么掷），
// 这里只做「下拉选项」与「把 ack 排版成人话」——不在前端算任何数值。

/** 突袭下拉的一项 */
export interface SurpriseOption {
  side: CombatSurpriseSide;
  label: string;
}

/** 突袭三档的中文名（口径与 shared 的 COMBAT_SURPRISE_SIDES 一一对应） */
const SURPRISE_LABELS: Record<CombatSurpriseSide, string> = {
  none: '无突袭',
  pc: 'PC 方被突袭',
  mon: '怪物方被突袭',
};

/** 突袭下拉选项（顺序取自 shared，避免两处枚举漂移） */
export const SURPRISE_OPTIONS: SurpriseOption[] = COMBAT_SURPRISE_SIDES.map((side) => ({
  side,
  label: SURPRISE_LABELS[side],
}));

/** 先攻名单条目（与服务端 ack 的 entries 对齐） */
export interface InitiativeEntryLike {
  ref: string;
  label: string;
  roll: number;
}

/**
 * 先攻名单 → 可复制的多行文本。
 *
 * 顺序**原样保留**（服务端已按先攻降序排好），前端不重排——重排等于替 Host
 * 决定先手顺序。空名单给一句提示（通常意味着场上没有 5e 角色卡与怪物）。
 */
export function formatInitiativeEntries(
  entries: readonly InitiativeEntryLike[] | null | undefined,
): string {
  if (entries === null || entries === undefined || entries.length === 0) {
    return '场上没有可掷先攻的参战者';
  }
  return entries.map((entry, i) => `${i + 1}. ${entry.label} ${entry.roll}`).join('\n');
}

/** combat:end 的 ack 形状（失败时只有 message） */
export interface CombatEndAckLike {
  ok?: boolean;
  message?: string;
  totalXp?: number;
  perPc?: number;
  /** 已发放 XP 的 PC key；未发放时为空数组 */
  awarded?: string[];
  /** 缺 CR / CR 无法识别的怪物名（未计入 XP 总额） */
  skipped?: string[];
}

/**
 * 结束遭遇结果 → 一行中文。
 *
 * 分支：失败（message）／已发放 XP（人数取 awarded.length）／未发放（awardXp=false）／
 * 有 skipped 时附注几只没计入。**数值全部来自 ack**，前端不做任何计算。
 */
export function formatCombatEnd(resp: CombatEndAckLike | null | undefined): string {
  if (resp === null || resp === undefined) return '结束遭遇未返回结果';
  if (resp.ok === false) return resp.message ?? '结束遭遇失败';
  const totalXp = resp.totalXp ?? 0;
  const perPc = resp.perPc ?? 0;
  const awarded = resp.awarded ?? [];
  const skipped = resp.skipped ?? [];
  const base =
    awarded.length > 0
      ? `共 ${totalXp} XP，每人 ${perPc}（已发放给 ${awarded.length} 人）`
      : `共 ${totalXp} XP（未发放）`;
  return skipped.length > 0 ? `${base}；${skipped.length} 只缺 CR 未计入` : base;
}
