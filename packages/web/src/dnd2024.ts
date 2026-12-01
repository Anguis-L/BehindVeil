import type { CombatAdvice, LevelUpAdvice, LevelUpSuggestion } from '@behindveil/shared';

/**
 * D&D 2024 规则辅助面板的数据层（M16 前端）。
 *
 * 按 web 包约定：可测逻辑放 .ts，.vue 只做渲染。这里的职责是
 * 1. 调规则接口（升级建议 / 战斗建议）；
 * 2. 把返回结构转成**直接可渲染的行**（含分组、徽标、空态文案）。
 *
 * 为什么要在前端再转一层：接口给的是结构化数据（priority/kind/danger），
 * 界面需要的是「标签 + 颜色 + 排序」。把这层放在 .ts 里能被单测覆盖，
 * 塞进 .vue 就只能靠肉眼验证。
 */

/** 从状态板里挑出「有职业信息」的 PC（没有 classId 的旧卡不参与规则辅助） */
export interface AdviseSubject {
  /** 状态板 key（memberId） */
  key: string;
  name: string;
  classId: string;
  level: number;
  /** 展示用：职业名 + 等级 */
  label: string;
}

interface RawPc {
  sheet: {
    rulebook: string;
    playerName?: string;
    occupation?: string;
    classId?: string;
    level?: number;
    abilities?: Record<string, number>;
  };
}

/** 规则职业 id → 中文名（与 2024 职业表对齐；含 M25 补的牧师/游荡者） */
export const CLASS_LABELS: Record<string, string> = {
  fighter: '战士',
  bard: '吟游诗人',
  wizard: '法师',
  sorcerer: '术士',
  druid: '德鲁伊',
  paladin: '圣武士',
  cleric: '牧师',
  rogue: '游荡者',
};

/**
 * 从状态板挑出可以做规则辅助的角色。
 *
 * 只收 5e 且带 classId 的卡：战系旧卡（只有 occupation 自由文本）没有等级信息，
 * 硬给建议只会误导。
 */
export function adviseSubjectsOf(board: { pcs?: Record<string, RawPc> } | null): AdviseSubject[] {
  const pcs = board?.pcs ?? {};
  const out: AdviseSubject[] = [];
  for (const [key, pc] of Object.entries(pcs)) {
    const sheet = pc.sheet;
    if (!sheet || sheet.rulebook !== 'dnd5e') continue;
    const classId = sheet.classId;
    if (classId === undefined) continue;
    const level = Math.max(1, Math.min(20, sheet.level ?? 1));
    const name = sheet.playerName ?? key;
    const className = CLASS_LABELS[classId] ?? classId;
    out.push({
      key,
      name,
      classId,
      level,
      label: `${name} · ${className} ${level} 级`,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

/** 优先级 → 徽标文案与语义色 */
export function priorityBadge(p: LevelUpSuggestion['priority']): {
  text: string;
  tone: 'strong' | 'normal' | 'muted';
} {
  if (p === 'high') return { text: '优先', tone: 'strong' };
  if (p === 'normal') return { text: '推荐', tone: 'normal' };
  return { text: '可选', tone: 'muted' };
}

/** 建议类别 → 中文标签 */
export function kindLabel(kind: LevelUpSuggestion['kind']): string {
  switch (kind) {
    case 'ability':
      return '属性';
    case 'feat':
      return '专长';
    case 'feature':
      return '特性';
    case 'spell':
      return '法术';
    default:
      return kind;
  }
}

export interface AdviceRow {
  title: string;
  reason: string;
  badge: string;
  tone: 'strong' | 'normal' | 'muted';
  kind: string;
}

/** 升级建议 → 可渲染行（按优先级排序，high 在前） */
export function levelUpRows(advice: LevelUpAdvice): {
  headline: string;
  abilityRows: AdviceRow[];
  otherRows: AdviceRow[];
  derived: Array<{ label: string; value: string }>;
  empty: boolean;
} {
  const order = { high: 0, normal: 1, low: 2 } as const;
  const abilityRows: AdviceRow[] = advice.abilitySuggestions.map((a) => ({
    title:
      a.current !== undefined && a.target !== undefined
        ? `${a.label}：${a.current} → ${a.target}`
        : a.label,
    reason: a.reason,
    badge: a.primary ? '主属性' : '补强',
    tone: a.primary ? 'strong' : 'normal',
    kind: '属性',
  }));
  const otherRows: AdviceRow[] = [...advice.suggestions]
    .sort((x, y) => order[x.priority] - order[y.priority])
    .map((s) => {
      const badge = priorityBadge(s.priority);
      return {
        title: s.title,
        reason: s.reason,
        badge: `${kindLabel(s.kind)} · ${badge.text}`,
        tone: badge.tone,
        kind: kindLabel(s.kind),
      };
    });
  const p = advice.plan;
  const derived = [
    { label: '升到', value: `${p.toLevel} 级` },
    { label: '所需 XP', value: String(p.xpNeeded) },
    { label: '熟练加值', value: `+${p.pb}` },
    { label: '生命值', value: `+${p.recommendedHpGain}` },
  ];
  return {
    headline: advice.headline,
    abilityRows,
    otherRows,
    derived,
    empty: abilityRows.length === 0 && otherRows.length === 0,
  };
}

/** 战斗危险度 → 中文与语义色 */
export function dangerLabel(d: CombatAdvice['assessment']['danger']): {
  text: string;
  tone: 'good' | 'warn' | 'bad';
} {
  switch (d) {
    case 'safe':
      return { text: '安全', tone: 'good' };
    case 'cautious':
      return { text: '谨慎', tone: 'warn' };
    case 'dangerous':
      return { text: '吃紧', tone: 'warn' };
    case 'critical':
      return { text: '危险', tone: 'bad' };
    default:
      return { text: d, tone: 'warn' };
  }
}

/** 战斗建议 → 可渲染行 */
export function combatRows(advice: CombatAdvice): {
  headline: string;
  danger: { text: string; tone: 'good' | 'warn' | 'bad' };
  stats: Array<{ label: string; value: string }>;
  rows: AdviceRow[];
  focusName: string | null;
} {
  const danger = dangerLabel(advice.assessment.danger);
  const stats = [
    { label: '生命值', value: `${Math.round(advice.assessment.hpRatio * 100)}%` },
    { label: '局面', value: advice.assessment.odds },
  ];
  const slotLabel: Record<string, string> = {
    action: '主行动',
    bonus: '附赠',
    reaction: '反应',
    move: '移动',
    resource: '资源',
  };
  const order = { high: 0, normal: 1, low: 2 } as const;
  const rows: AdviceRow[] = [...advice.suggestions]
    .sort((x, y) => order[x.priority] - order[y.priority])
    .map((s) => {
      const badge = priorityBadge(s.priority);
      return {
        title: s.title,
        reason: s.reason,
        badge: `${slotLabel[s.slot] ?? s.slot} · ${badge.text}`,
        tone: badge.tone,
        kind: slotLabel[s.slot] ?? s.slot,
      };
    });
  return {
    headline: advice.headline,
    danger,
    stats,
    rows,
    focusName: advice.assessment.focusTarget,
  };
}

// ---- HTTP 调用（面板用；错误统一转成人话） ----
// ⚠️ 自 M25 / P2-18 起，**头拼装与错误翻译只有一处实现**：`http.ts` 的 `adminRequestJson`。
//    这里保留 `callJson` 这个名字只是为了让既有调用点一行都不用改；
//    **别在本文件再写一份 headersOf / 401 分支**（`tests/web-http-guard.test.ts` 会红）。

/**
 * ⚠️ **兼容出口**：`ApiResult` / `FetchDeps` 的**类型真源在 `http.ts`**
 * （M25 / P2-18 搬过去了——它们原先住在这个**业务**模块里，正是「没有自然落点」那一半病因）。
 * 这里 re-export 只是让既有 import（`from './dnd2024.js'`）一行都不用改；
 * **新代码请直接从 `./http.js` import**，别以为有两份定义。
 */
export type { ApiResult, FetchDeps } from './http.js';

import type { ApiResult, FetchDeps } from './http.js';
import { adminRequestJson } from './http.js';

async function callJson<T>(
  url: string,
  init: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown },
  deps: FetchDeps,
): Promise<ApiResult<T>> {
  return adminRequestJson<T>(url, init, deps);
}

/** 拉取某角色的升级建议 */
export async function fetchLevelUpAdvice(
  body: {
    classId: string;
    level: number;
    xp?: number;
    subclass?: string;
    abilities: Record<string, number>;
  },
  deps: FetchDeps,
): Promise<ApiResult<LevelUpAdvice>> {
  return callJson<LevelUpAdvice>(
    '/dnd2024/level-up/advice',
    {
      method: 'POST',
      body: {
        build: {
          classId: body.classId,
          level: body.level,
          ...(body.xp !== undefined ? { xp: body.xp } : {}),
          ...(body.subclass !== undefined ? { subclass: body.subclass } : {}),
        },
        abilities: body.abilities,
      },
    },
    deps,
  );
}

/** 升级结果（服务端算出来的确定值 + 人读摘要） */
export interface LevelUpApplied {
  ok: boolean;
  memberId: string;
  classId?: string;
  fromLevel: number;
  toLevel: number;
  pb: { from: number; to: number };
  hp: { maxFrom: number; maxTo: number; current: number; gained: number };
  /** 重建后的法术位（非施法职业为空数组） */
  slots: Array<{ name: string; current: number; max: number }>;
  slotsRebuilt: boolean;
  features: string[];
  summary: string;
}

/**
 * 真的把某角色升一级（服务端算数值并写卡）。
 *
 * 与 `fetchLevelUpAdvice` 的分工：那个只回答「该拿什么」，这个**改卡**。
 * 客户端只传「升谁」，不传任何数值——跳级/降级/越界由服务端拒绝。
 */
export async function levelUpPc(
  roomId: string,
  memberId: string,
  deps: FetchDeps,
): Promise<ApiResult<LevelUpApplied>> {
  return callJson<LevelUpApplied>(
    `/rooms/${encodeURIComponent(roomId)}/pcs/${encodeURIComponent(memberId)}/level-up`,
    { method: 'POST', body: {} },
    deps,
  );
}

/** 拉取某角色的战斗建议 */
export async function fetchCombatAdvice(
  roomId: string,
  pcKey: string,
  deps: FetchDeps,
): Promise<ApiResult<CombatAdvice>> {
  return callJson<CombatAdvice>(
    `/rooms/${encodeURIComponent(roomId)}/combat/advice`,
    { method: 'POST', body: { pcKey } },
    deps,
  );
}

/** 从状态板取某 PC 的六维（缺字段时给 10，避免建议接口 400） */
export function abilitiesOf(
  board: { pcs?: Record<string, RawPc> } | null,
  key: string,
): Record<string, number> {
  const raw = board?.pcs?.[key]?.sheet?.abilities ?? {};
  const out: Record<string, number> = {};
  for (const k of ['str', 'dex', 'con', 'int', 'wis', 'cha']) {
    const v = raw[k];
    out[k] = typeof v === 'number' ? v : 10;
  }
  return out;
}
