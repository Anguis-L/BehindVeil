import type { NarrativeProgress } from '@behindveil/shared';

/**
 * 叙事进度的**纯展示层**（J6 / task-58）。
 *
 * 为什么单独一层：进度的真源是 `session.narrativeProgress`（服务端记账），
 * 节点树来自模组 `kp-card.json` 的 `extensions.aidle.narrative`。**前端不另存一份进度**
 * ——本文件只做「把既有两份数据整理成可渲染的视图」，不持有、不缓存、不派生持久状态。
 *
 * 可见性（Lead 定）：**KP 看全部**（幕目标 / 节点目标 / 触发提示 / 检定提示 / 进入与收束提示）；
 * **玩家只看幕与节点标题**——`goal` / `*Hints` 是给 KP 用的，对玩家就是剧透。
 * 因此 `audience: 'player'` 时这些字段在视图里**不存在**（不是隐藏，是不下发到渲染层）。
 */

/** 谁在看：kp = Host/副 Host；player = 其余成员 */
export type NarrativeAudience = 'kp' | 'player';

/**
 * 视图需要的**幕**形状（比 shared 的 `NarrativeAct` 更宽松）。
 *
 * 为什么不用 shared 的原类型：玩家侧从公开接口拿到的只有 `id/title`
 * （goal/exitCriteria 在服务端就被裁掉了），而 `NarrativeAct` 的 `goal` 是必填，套不上。
 * 这里声明「视图真正需要的字段」——shared 的完整类型与玩家侧的裁剪类型都满足它。
 */
export interface NarrativeActInput {
  id: string;
  title: string;
  goal?: string;
  exitCriteria?: string;
}

/** 视图需要的**节点**形状（同上：KP 侧有提示，玩家侧只有标题） */
export interface NarrativeBeatInput {
  id: string;
  actId: string;
  title: string;
  goal?: string;
  triggerHints?: string[];
  checkHints?: string[];
  onEnterHint?: string;
  onResolveHint?: string;
}

/** 一个节点在界面上的样子 */
export interface NarrativeBeatView {
  id: string;
  title: string;
  /** 当前所在节点（高亮） */
  current: boolean;
  /** 已完成的节点（可折叠区） */
  visited: boolean;
  /** 以下四项仅 KP 可见；玩家侧为 undefined */
  goal?: string;
  triggerHints?: string[];
  checkHints?: string[];
  onEnterHint?: string;
  onResolveHint?: string;
}

/** 一幕在界面上的样子 */
export interface NarrativeActView {
  id: string;
  title: string;
  /** 当前幕 */
  current: boolean;
  beats: NarrativeBeatView[];
  /** 本幕已访问节点数 */
  visitedCount: number;
  /** 以下仅 KP 可见 */
  goal?: string;
  exitCriteria?: string;
}

/** 整个进度视图 */
export interface NarrativeView {
  acts: NarrativeActView[];
  /** 当前幕 / 节点（null = 尚未进入） */
  currentActId: string | null;
  currentBeatId: string | null;
  /** 是否有进度记录（无 = 模组没写 narrative 或还没开始） */
  hasProgress: boolean;
  /** 最后更新者（kp / host），无进度为 null */
  updatedBy: 'kp' | 'host' | null;
  /** 已访问节点总数 */
  visitedCount: number;
  /** 节点总数 */
  beatCount: number;
}

/**
 * 把「幕表 + 节点表 + 进度」整理成渲染视图。
 *
 * 排序：**按模组里 acts / beats 的原始顺序**（作者写的顺序就是推进顺序），
 * 不按 id 或标题排——那是数据，不是展示能改的。
 *
 * 容错：
 * - `progress` 缺省 / actId、beatId 为 null ⇒ 全部 `current: false`，`hasProgress: false`；
 * - `beatId` 指向不存在的节点 ⇒ 没有当前节点（不崩、不猜）；
 * - `beat.actId` 指向不存在的幕 ⇒ 该节点跳过（Schema 层已校验，这里只是防御）。
 */
export function narrativeViewFor(input: {
  acts: readonly NarrativeActInput[];
  beats: readonly NarrativeBeatInput[];
  progress?: NarrativeProgress | undefined;
  audience: NarrativeAudience;
}): NarrativeView {
  const { acts, beats, progress, audience } = input;
  const kp = audience === 'kp';
  const visited = new Set(progress?.visited ?? []);
  const currentActId = progress?.actId ?? null;
  const currentBeatId = progress?.beatId ?? null;

  const viewActs: NarrativeActView[] = acts.map((act) => {
    const actBeats = beats.filter((beat) => beat.actId === act.id);
    const beatViews: NarrativeBeatView[] = actBeats.map((beat) => {
      const base: NarrativeBeatView = {
        id: beat.id,
        title: beat.title,
        current: currentBeatId !== null && beat.id === currentBeatId,
        visited: visited.has(beat.id),
      };
      if (!kp) return base;
      return {
        ...base,
        ...(beat.goal !== undefined ? { goal: beat.goal } : {}),
        triggerHints: [...(beat.triggerHints ?? [])],
        checkHints: [...(beat.checkHints ?? [])],
        ...(beat.onEnterHint !== undefined ? { onEnterHint: beat.onEnterHint } : {}),
        ...(beat.onResolveHint !== undefined ? { onResolveHint: beat.onResolveHint } : {}),
      };
    });
    const base: NarrativeActView = {
      id: act.id,
      title: act.title,
      current: currentActId !== null && act.id === currentActId,
      beats: beatViews,
      visitedCount: beatViews.filter((b) => b.visited).length,
    };
    if (!kp) return base;
    return {
      ...base,
      ...(act.goal !== undefined ? { goal: act.goal } : {}),
      ...(act.exitCriteria !== undefined ? { exitCriteria: act.exitCriteria } : {}),
    };
  });

  return {
    acts: viewActs,
    currentActId,
    currentBeatId,
    hasProgress: progress !== undefined,
    updatedBy: progress?.updatedBy ?? null,
    visitedCount: visited.size,
    beatCount: viewActs.reduce((sum, act) => sum + act.beats.length, 0),
  };
}

/**
 * 顶部一行摘要：`第一幕·地精之箭 › 路上的死马与四只地精`。
 *
 * 找不到对应标题时退回 id（宁可显示 id，也不要空着让人以为没进度）。
 */
export function currentBeatLabel(view: NarrativeView): string {
  const act = view.acts.find((a) => a.current);
  const beat = act?.beats.find((b) => b.current);
  if (act === undefined) return view.currentActId ?? '尚未进入任何幕';
  if (beat === undefined) return act.title;
  return `${act.title} › ${beat.title}`;
}

/** 进度摘要：`已推进 3/25 节点`（给 KP 与玩家都安全——不含任何剧透） */
export function progressSummary(view: NarrativeView): string {
  return `已推进 ${view.visitedCount}/${view.beatCount} 节点`;
}

/**
 * 「手记」标签该不该继续标「（建设中）」。
 *
 * 判据：**只要有幕或节点可展示，就说明这块已经能用**，标签不能再写「建设中」
 * （把「建设中」留给一个已经能用的东西，等于骗玩家）。
 */
export function narrativeTabReady(view: NarrativeView): boolean {
  return view.beatCount > 0 || view.acts.length > 0;
}

/**
 * 当前进度指向的节点，在模组节点表里**找不到**。
 *
 * 什么时候会发生（2026-11-01 实测）：AI 指令里的 `beatId` **服务端不做存在性校验**
 * （`applyNarrativeEffect` 只按 `guidance.beats.find(...)` 取标题，取不到也照样写进
 * `session.narrativeProgress`）。于是界面只能显示到「幕」，看不到「当前节点」。
 *
 * 这种情况必须**明说**：否则 Host 会以为面板坏了，而真相是进度里存了一个不存在的 id。
 */
export function currentBeatMissing(view: NarrativeView): boolean {
  if (view.currentBeatId === null) return false;
  return !view.acts.some((act) => act.beats.some((beat) => beat.id === view.currentBeatId));
}
