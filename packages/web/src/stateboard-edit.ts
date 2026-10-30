import { CONDITION_IDS, CONDITION_LABELS } from '@behindveil/shared';
import type { Condition, ConditionId } from '@behindveil/shared';

/**
 * 状态行编辑的归一化（T-M21-09，FR-39/M19）。
 *
 * 背景：状态板编辑界面原先只能填 label/note/expiresHint，填不了结构化 `id`；
 * 而规则侧（effectsOf）只认带 `id` 的状态。于是「攻击优劣势 / 自动重击 /
 * 速度归零 / 自动失败豁免」这些机制在真实操作里根本触发不了。
 *
 * 这里把「界面草稿行 → 落库条件对象」的清洗抽成纯函数：
 * - 下拉选的是 shared 的 15 种 `id`，另留「自由文本（无 id）」；
 * - 数字字段来自 input（可能是空串），空串一律不写，`0` 必须写（0 回合有意义）；
 * - `id: ''` 不能写进对象（zod 的 enum 会拒），归一化时直接丢掉这个键。
 *
 * 放在 .ts 而不是 .vue：web 包只单测 src 下的 *.test.ts，逻辑必须可测。
 */

/** 状态下拉的一个选项（id + 中文名，全部来自 shared，避免界面另写一套词表） */
export interface ConditionOption {
  id: ConditionId;
  label: string;
}

/** 15 种结构化状态的选项表（顺序与 CONDITION_IDS 一致） */
export const CONDITION_OPTIONS: ConditionOption[] = CONDITION_IDS.map((id) => ({
  id,
  label: CONDITION_LABELS[id],
}));

/**
 * 编辑用状态行草稿。
 *
 * 与落库的 `Condition` 差别：`id` 允许空串（= 自由文本），数字字段允许空串
 * （= 不填）。空串只活在这一层，提交前由 `conditionToSubmit` 清掉。
 */
export interface ConditionRow {
  label: string;
  id?: ConditionId | '';
  note?: string;
  expiresHint?: string;
  sourceTokenId?: string;
  rounds?: number | string;
  level?: number | string;
}

/** 落库条件 → 编辑草稿（把 undefined 统一成空串，输入框才好绑定） */
export function toConditionRow(c: Condition): ConditionRow {
  const row: ConditionRow = { label: c.label, id: c.id ?? '' };
  if (c.note !== undefined) row.note = c.note;
  if (c.expiresHint !== undefined) row.expiresHint = c.expiresHint;
  if (c.sourceTokenId !== undefined) row.sourceTokenId = c.sourceTokenId;
  if (c.rounds !== undefined) row.rounds = c.rounds;
  if (c.level !== undefined) row.level = c.level;
  return row;
}

/** 数字输入 → 整数；空串/NaN → null（表示「这个键不写」） */
function clampInt(value: number | string | undefined, min: number, max: number): number | null {
  if (value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

/**
 * 一行草稿 → 落库条件。
 *
 * 返回 null 表示「这行该丢弃」（label 为空——沿用既有语义）。
 * 具体口径：
 * - `id` 为空串/未选 → 不产生 `id` 键（自由文本状态）；选中则保留；
 * - `note` / `expiresHint` / `sourceTokenId` 去空白后为空 → 不写该键；
 * - `rounds` 空串 → 不写；`0` → 写 0（钳到 0–99）；
 * - `level` 只有 `exhaustion` 才保留（钳到 1–6），其它状态即使填了也丢弃。
 */
export function conditionToSubmit(row: ConditionRow): Condition | null {
  const label = row.label.trim();
  if (label === '') return null;

  const out: Condition = { label };

  const id = row.id;
  if (id !== undefined && id !== '') out.id = id;

  const note = row.note?.trim();
  if (note !== undefined && note !== '') out.note = note;

  const expiresHint = row.expiresHint?.trim();
  if (expiresHint !== undefined && expiresHint !== '') out.expiresHint = expiresHint;

  const source = row.sourceTokenId?.trim();
  if (source !== undefined && source !== '') out.sourceTokenId = source;

  const rounds = clampInt(row.rounds, 0, 99);
  if (rounds !== null) out.rounds = rounds;

  // 力竭等级只对 exhaustion 有意义（5e 2024：每级 -2 d20 检定、-5 尺速度，6 级死亡）
  if (out.id === 'exhaustion') {
    const level = clampInt(row.level, 1, 6);
    if (level !== null) out.level = level;
  }

  return out;
}

/** 一批草稿行 → 提交数组（空 label 行被过滤，其余逐行归一化） */
export function conditionsToSubmit(rows: readonly ConditionRow[]): Condition[] {
  const out: Condition[] = [];
  for (const row of rows) {
    const condition = conditionToSubmit(row);
    if (condition !== null) out.push(condition);
  }
  return out;
}

/** 根据 id 取中文名（下拉自动填 label 用；未知 id 原样返回空串） */
export function conditionLabelOf(id: ConditionId | ''): string {
  if (id === '') return '';
  return CONDITION_LABELS[id];
}
