import { describe, expect, it } from 'vitest';
import type { NarrativeAct, NarrativeBeat, NarrativeProgress } from '@behindveil/shared';
import {
  currentBeatLabel,
  currentBeatMissing,
  narrativeTabReady,
  narrativeViewFor,
  progressSummary,
} from './narrative-view.js';

/**
 * 叙事进度展示层（J6 / task-58）。
 *
 * 这里只测「怎么把幕表+节点表+进度整理成视图」以及**可见性裁剪**（玩家不许看到剧透），
 * 不测读取路径（真源是 session.narrativeProgress，前端不另存）。
 */

const act = (id: string, title: string, over: Partial<NarrativeAct> = {}): NarrativeAct => ({
  id,
  title,
  goal: `${title}的目标`,
  ...over,
});

const beat = (id: string, actId: string, title: string, over: Partial<NarrativeBeat> = {}) => ({
  id,
  actId,
  title,
  goal: `${title}的目标`,
  triggerHints: [`${title}触发提示`],
  checkHints: [`${title}检定提示`],
  onEnterHint: `${title}进入提示`,
  onResolveHint: `${title}收束提示`,
  adviseCheck: false,
  ...over,
});

const ACTS: NarrativeAct[] = [
  act('act-1', '第一幕·地精之箭', { exitCriteria: '救出西尔达' }),
  act('act-2', '第二幕·凡达林'),
];
const BEATS = [
  beat('b-ambush', 'act-1', '路上的死马与四只地精'),
  beat('b-trail', 'act-1', '地精小径'),
  beat('b-hideout', 'act-1', '鸦爪巢穴'),
  beat('b-town', 'act-2', '抵达凡达林'),
];

const progress = (over: Partial<NarrativeProgress> = {}): NarrativeProgress => ({
  actId: 'act-1',
  beatId: 'b-trail',
  visited: ['b-ambush'],
  updatedBy: 'kp',
  ...over,
});

describe('narrativeViewFor：分组与排序', () => {
  it('按幕分组，组内保持模组里的原始顺序（不按 id/标题重排）', () => {
    const view = narrativeViewFor({
      acts: ACTS,
      beats: BEATS,
      progress: progress(),
      audience: 'kp',
    });
    expect(view.acts.map((a) => a.id)).toEqual(['act-1', 'act-2']);
    expect(view.acts[0]?.beats.map((b) => b.id)).toEqual(['b-ambush', 'b-trail', 'b-hideout']);
    expect(view.acts[1]?.beats.map((b) => b.id)).toEqual(['b-town']);
  });

  it('统计：节点总数、已访问数、每幕已访问数', () => {
    const view = narrativeViewFor({
      acts: ACTS,
      beats: BEATS,
      progress: progress(),
      audience: 'kp',
    });
    expect(view.beatCount).toBe(4);
    expect(view.visitedCount).toBe(1);
    expect(view.acts[0]?.visitedCount).toBe(1);
    expect(view.acts[1]?.visitedCount).toBe(0);
  });

  it('actId 指向不存在的幕的节点被跳过（防御，不崩）', () => {
    const view = narrativeViewFor({
      acts: ACTS,
      beats: [...BEATS, beat('b-orphan', 'act-404', '孤儿节点')],
      progress: progress(),
      audience: 'kp',
    });
    expect(view.beatCount).toBe(4);
    expect(view.acts.flatMap((a) => a.beats.map((b) => b.id))).not.toContain('b-orphan');
  });
});

describe('narrativeViewFor：当前节点与已访问', () => {
  it('当前幕/节点被标出，已访问的节点标 visited', () => {
    const view = narrativeViewFor({
      acts: ACTS,
      beats: BEATS,
      progress: progress(),
      audience: 'kp',
    });
    expect(view.currentActId).toBe('act-1');
    expect(view.currentBeatId).toBe('b-trail');
    expect(view.acts[0]?.current).toBe(true);
    expect(view.acts[1]?.current).toBe(false);
    const flat = view.acts.flatMap((a) => a.beats);
    expect(flat.filter((b) => b.current).map((b) => b.id)).toEqual(['b-trail']);
    expect(flat.filter((b) => b.visited).map((b) => b.id)).toEqual(['b-ambush']);
  });

  it('没有进度（undefined）：全部不 current，hasProgress=false，updatedBy=null', () => {
    const view = narrativeViewFor({ acts: ACTS, beats: BEATS, audience: 'kp' });
    expect(view.hasProgress).toBe(false);
    expect(view.updatedBy).toBeNull();
    expect(view.currentActId).toBeNull();
    expect(view.acts.every((a) => !a.current)).toBe(true);
    expect(view.acts.flatMap((a) => a.beats).every((b) => !b.current)).toBe(true);
  });

  it('空进度（actId/beatId 都是 null）：有进度记录但没有当前节点', () => {
    const view = narrativeViewFor({
      acts: ACTS,
      beats: BEATS,
      progress: { actId: null, beatId: null, visited: [], updatedBy: 'kp' },
      audience: 'kp',
    });
    expect(view.hasProgress).toBe(true);
    expect(view.currentBeatId).toBeNull();
    expect(view.acts.flatMap((a) => a.beats).some((b) => b.current)).toBe(false);
  });

  it('beatId 指向不存在的节点：不崩、没有当前节点（不猜）', () => {
    const view = narrativeViewFor({
      acts: ACTS,
      beats: BEATS,
      progress: progress({ beatId: 'b-nope' }),
      audience: 'kp',
    });
    expect(view.currentBeatId).toBe('b-nope');
    expect(view.acts.flatMap((a) => a.beats).some((b) => b.current)).toBe(false);
  });

  it('updatedBy=host（Host 手动纠正）原样透出', () => {
    const view = narrativeViewFor({
      acts: ACTS,
      beats: BEATS,
      progress: progress({ updatedBy: 'host' }),
      audience: 'kp',
    });
    expect(view.updatedBy).toBe('host');
  });
});

describe('可见性：玩家不许看到剧透', () => {
  const view = narrativeViewFor({
    acts: ACTS,
    beats: BEATS,
    progress: progress(),
    audience: 'player',
  });

  it('玩家侧节点只有标题/当前/已访问，goal 与各类提示都不存在', () => {
    const b = view.acts[0]?.beats[0];
    expect(b?.title).toBe('路上的死马与四只地精');
    expect(b?.goal).toBeUndefined();
    expect(b?.triggerHints).toBeUndefined();
    expect(b?.checkHints).toBeUndefined();
    expect(b?.onEnterHint).toBeUndefined();
    expect(b?.onResolveHint).toBeUndefined();
    // 连键都不该有（不是值被清空——避免渲染层误判「有但为空」）
    expect(b !== undefined && 'goal' in b).toBe(false);
    expect(b !== undefined && 'triggerHints' in b).toBe(false);
  });

  it('玩家侧幕只有标题，goal / exitCriteria 都不存在', () => {
    const a = view.acts[0];
    expect(a?.title).toBe('第一幕·地精之箭');
    expect(a?.goal).toBeUndefined();
    expect(a?.exitCriteria).toBeUndefined();
    expect(a !== undefined && 'goal' in a).toBe(false);
  });

  it('玩家侧仍然看得到「当前是哪一幕哪一节」——这不是剧透', () => {
    expect(view.acts[0]?.current).toBe(true);
    expect(view.acts[0]?.beats.find((b) => b.current)?.title).toBe('地精小径');
    expect(currentBeatLabel(view)).toBe('第一幕·地精之箭 › 地精小径');
  });

  it('KP 侧保留全部细节（与玩家侧同一份数据，只是裁剪口径不同）', () => {
    const kp = narrativeViewFor({ acts: ACTS, beats: BEATS, progress: progress(), audience: 'kp' });
    expect(kp.acts[0]?.goal).toBe('第一幕·地精之箭的目标');
    expect(kp.acts[0]?.exitCriteria).toBe('救出西尔达');
    expect(kp.acts[0]?.beats[1]?.goal).toBe('地精小径的目标');
    expect(kp.acts[0]?.beats[1]?.checkHints).toEqual(['地精小径检定提示']);
    expect(kp.acts[0]?.beats[1]?.onEnterHint).toBe('地精小径进入提示');
  });

  it('KP 侧不会把数组共享给入参（改视图不污染模组数据）', () => {
    const kp = narrativeViewFor({ acts: ACTS, beats: BEATS, progress: progress(), audience: 'kp' });
    kp.acts[0]?.beats[0]?.triggerHints?.push('被改过');
    expect(BEATS[0]?.triggerHints).toEqual(['路上的死马与四只地精触发提示']);
  });
});

describe('玩家侧真实数据形状（只有 id/title，goal/hints 根本不在响应里）', () => {
  // 公开接口 `GET /rooms/:id/narrative` 回的树就是这个形状：没有 goal、没有 hints。
  // 视图函数必须能吃下它（而不是要求 shared 的完整 NarrativeAct/NarrativeBeat）。
  const briefActs = [
    { id: 'act-1', title: '第一幕·地精之箭' },
    { id: 'act-2', title: '第二幕·凡达林' },
  ];
  const briefBeats = [
    { id: 'b-ambush', actId: 'act-1', title: '路上的死马与四只地精' },
    { id: 'b-trail', actId: 'act-1', title: '地精小径' },
    { id: 'b-town', actId: 'act-2', title: '抵达凡达林' },
  ];

  it('能直接渲染：分组、当前节点高亮都正常', () => {
    const view = narrativeViewFor({
      acts: briefActs,
      beats: briefBeats,
      progress: progress({ beatId: 'b-trail' }),
      audience: 'player',
    });
    expect(view.acts).toHaveLength(2);
    expect(view.beatCount).toBe(3);
    expect(currentBeatLabel(view)).toBe('第一幕·地精之箭 › 地精小径');
  });

  it('即便误按 KP 口径渲染，缺字段也只是 undefined（不崩）', () => {
    const view = narrativeViewFor({
      acts: briefActs,
      beats: briefBeats,
      progress: progress(),
      audience: 'kp',
    });
    const beat = view.acts[0]?.beats[0];
    expect(beat?.goal).toBeUndefined();
    expect(beat?.triggerHints).toEqual([]);
    expect(beat?.checkHints).toEqual([]);
    expect(view.acts[0]?.goal).toBeUndefined();
  });
});

describe('摘要与标签', () => {
  it('currentBeatLabel：幕 › 节点', () => {
    const view = narrativeViewFor({
      acts: ACTS,
      beats: BEATS,
      progress: progress(),
      audience: 'kp',
    });
    expect(currentBeatLabel(view)).toBe('第一幕·地精之箭 › 地精小径');
  });

  it('currentBeatLabel：只有幕、没有节点时只显示幕名', () => {
    const view = narrativeViewFor({
      acts: ACTS,
      beats: BEATS,
      progress: progress({ beatId: null }),
      audience: 'kp',
    });
    expect(currentBeatLabel(view)).toBe('第一幕·地精之箭');
  });

  it('currentBeatLabel：完全没有进度时给可读一句，不返回空串', () => {
    const view = narrativeViewFor({ acts: ACTS, beats: BEATS, audience: 'kp' });
    expect(currentBeatLabel(view)).toBe('尚未进入任何幕');
  });

  it('progressSummary：已推进 N/M 节点', () => {
    const view = narrativeViewFor({
      acts: ACTS,
      beats: BEATS,
      progress: progress(),
      audience: 'kp',
    });
    expect(progressSummary(view)).toBe('已推进 1/4 节点');
  });

  it('narrativeTabReady：有幕或节点就可用了（标签不该再写「建设中」）', () => {
    const view = narrativeViewFor({ acts: ACTS, beats: BEATS, audience: 'kp' });
    expect(narrativeTabReady(view)).toBe(true);
    expect(narrativeTabReady(narrativeViewFor({ acts: [], beats: [], audience: 'kp' }))).toBe(
      false,
    );
  });
});

describe('currentBeatMissing：进度里的 beatId 在节点表里不存在', () => {
  // 2026-11-01 实测：AI 指令的 beatId 服务端不做存在性校验，照写不误。
  // 于是界面只能显示到「幕」——这时必须明说，别让 Host 以为面板坏了。
  it('指向真实节点 ⇒ false', () => {
    const view = narrativeViewFor({
      acts: ACTS,
      beats: BEATS,
      progress: progress({ beatId: 'b-trail' }),
      audience: 'kp',
    });
    expect(currentBeatMissing(view)).toBe(false);
  });

  it('指向不存在的节点 ⇒ true（界面要提示，而不是静默只显示幕）', () => {
    const view = narrativeViewFor({
      acts: ACTS,
      beats: BEATS,
      // 真实事故：模组里节点叫 b-hideout-outer / b-hideout-inner，
      // 而 AI 指令写了 `b-hideout`（不存在），服务端照写进进度。
      progress: progress({ beatId: 'b-hallucinated' }),
      audience: 'kp',
    });
    expect(currentBeatMissing(view)).toBe(true);
  });

  it('没有当前节点（beatId 为 null）⇒ false（不是「缺失」，是还没进节点）', () => {
    const view = narrativeViewFor({
      acts: ACTS,
      beats: BEATS,
      progress: progress({ beatId: null }),
      audience: 'kp',
    });
    expect(currentBeatMissing(view)).toBe(false);
  });
});
