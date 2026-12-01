import type { NarrativeProgress } from '@behindveil/shared';
import type { NarrativeActInput, NarrativeBeatInput } from './narrative-view.js';

/**
 * 叙事进度「回滚一步」的纯逻辑（J6 / task-61）。
 *
 * 为什么要单独一层：本仓没有组件挂载工具（不装 @vue/test-utils），组件的模板没法直接断言；
 * 所以把「这一下会回滚到什么」「确认文案」「失败怎么念」抽成纯函数，用 vitest 钉住。
 * 组件只负责把它们渲染出来 + 发一次 `narrative:revert`。
 *
 * 服务端语义（`socket.ts` 的 `handleNarrativeRevert`，只读核过、没改）：
 * 从 `narrativeSnapshots` 里 **pop 最近一次**快照，把**状态板 + 进度**一起回退到那次写入之前。
 * ⇒ 所以 UI 不能说「回滚到某个节点」，只能说「回退到上一次推进之前」，能推断就补一句「预计」。
 */

export interface RevertTarget {
  beatId: string;
  title: string;
}

/**
 * 推断「回滚一步」会落到哪个节点：**进度里最后完成的那个节点**。
 *
 * 依据（服务端写路径的语义）：KP 推进到新节点时，会把**上一个**节点 push 进 `visited`；
 * 而快照保存的是**写入前**的进度（`beatId` 就是上一个节点）⇒ 正常情况下
 * `visited` 末项 = 回滚后的当前节点。
 *
 * ⚠ 这只是**推断**，两种情况会推断不出来（返回 null，界面就老实说「由服务端快照决定」）：
 * - `visited` 为空（还没完成过任何节点）；
 * - 末项恰好等于当前节点（那次写入没改节点，只改了场景/事实）。
 */
export function revertTargetOf(input: {
  acts: readonly NarrativeActInput[];
  beats: readonly NarrativeBeatInput[];
  progress: NarrativeProgress | null | undefined;
}): RevertTarget | null {
  void input.acts; // 幕不参与推断（节点 id 全模组唯一），保留入参是为了调用方只传一份数据
  const visited = input.progress?.visited ?? [];
  const lastId = visited.at(-1);
  if (lastId === undefined) return null;
  if (lastId === (input.progress?.beatId ?? null)) return null;
  const beat = input.beats.find((candidate) => candidate.id === lastId);
  if (beat === undefined) return null;
  return { beatId: beat.id, title: beat.title };
}

/**
 * 内联确认的文案（**本仓惯例：确认不给二次弹窗**，照 level-up 的先例就地展开）。
 *
 * 必须写明「会改什么」：节点退回 + 状态板也退一次（很多人以为只退进度）。
 */
export function revertConfirmLines(input: {
  currentLabel: string;
  target: RevertTarget | null;
}): string[] {
  const lines = [
    '确认回滚最近一次 KP 叙事推进？',
    `当前：${input.currentLabel}`,
    '这一步会同时把状态板回退一次（场景与已确立事实一并回到推进前）。',
  ];
  if (input.target !== null) {
    lines.push(`按进度记录推断，回滚后应回到：${input.target.title}`);
  } else {
    lines.push('回滚后回到上一次推进之前（具体落到哪个节点由服务端快照决定）。');
  }
  return lines;
}

/**
 * 回滚失败时的可读文案。
 *
 * 服务端这个事件**没有 ack**，失败只走 `error:app`（→ `store.error`，形如
 * `[E-ST-01] 没有可回滚的叙事推进（尚未发生过 KP 状态写入）`）。这里把 store 里那条
 * 报文提出来：有就原样给人看（服务端文案已经是人话），没有就给兜底，**不许静默**。
 */
export function revertFailureText(message: string | undefined): string {
  const trimmed = (message ?? '').trim();
  if (trimmed === '') return '回滚失败：服务端没有给出原因，请刷新后再试';
  return trimmed;
}

/** 「没有可回滚的一步」这类提示要不要额外解释一句（帮 KP 知道什么时候才有得退） */
export function revertFailureHint(message: string | undefined): string {
  const trimmed = (message ?? '').trim();
  if (trimmed.includes('没有可回滚')) {
    return '只有 KP 推进过节点（产生过一次叙事写入）之后，才有可回滚的一步。';
  }
  return '';
}
