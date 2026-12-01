import { describe, expect, it } from 'vitest';
import type { NarrativeGuidance, NarrativeProgress } from '@behindveil/shared';
import { resolveNarrativeProgress } from './progress.js';

/**
 * P1-13：`narrative` 进度的**推进判据**。
 *
 * 现场（ui-harness 在 task-58 实测）：AI 写了 `b-hideout`，而模组里真实的是
 * `b-hideout-outer` / `-inner` / `-upper` / `-pens` / `-crevasse` / `-guards`（6 个）——
 * 服务端**照单全收** ✗ ⇒ 进度指向不存在的节点（界面只能显示到「幕」）✗，
 * 而且「上一个节点记为已完成」还会被触发 ⇒ **一个真节点被误标为已访问** ✗。
 *
 * 本文件名里的 `progress.ts` 是判据的**唯一**落点（网关只接线），所以这些用例就是
 * 「节点 id 是否合法」这条事实的全部定义。
 */

const GUIDANCE: NarrativeGuidance = {
  duties: [],
  acts: [
    { id: 'act-1', title: '第一幕', goal: '抵达洞口' },
    { id: 'act-2', title: '第二幕', goal: '救出人质' },
  ],
  beats: [
    { id: 'b-outer', actId: 'act-1', title: '洞口外围', goal: '进入', checkHints: [] },
    { id: 'b-inner', actId: 'act-1', title: '洞内', goal: '前进', checkHints: [] },
    { id: 'b-pens', actId: 'act-2', title: '牢房', goal: '救人', checkHints: [] },
  ],
  styleGuards: undefined,
  opening: '',
} as unknown as NarrativeGuidance;

const prev = (over: Partial<NarrativeProgress> = {}): NarrativeProgress => ({
  actId: null,
  beatId: null,
  visited: [],
  updatedBy: 'kp',
  ...over,
});

describe('P1-13 合法推进（不回归）', () => {
  it('合法 beatId ⇒ 写节点，幕由节点推出', () => {
    const r = resolveNarrativeProgress({ guidance: GUIDANCE, prev: prev(), beatId: 'b-inner' });
    expect(r).toMatchObject({ actId: 'act-1', beatId: 'b-inner' });
    expect(r.warning).toBeUndefined();
  });

  it('从上一节点换到新节点 ⇒ 上一节点记为已完成', () => {
    const r = resolveNarrativeProgress({
      guidance: GUIDANCE,
      prev: prev({ actId: 'act-1', beatId: 'b-outer' }),
      beatId: 'b-inner',
    });
    expect(r).toMatchObject({ actId: 'act-1', beatId: 'b-inner', visited: ['b-outer'] });
  });

  it('同节点重复声明 ⇒ visited 不重复记', () => {
    const r = resolveNarrativeProgress({
      guidance: GUIDANCE,
      prev: prev({ actId: 'act-1', beatId: 'b-outer', visited: ['b-outer'] }),
      beatId: 'b-outer',
    });
    expect(r.visited).toEqual(['b-outer']);
  });

  it('合法 actId（换幕）⇒ 幕变、节点置 null（不变量：节点必须属于当前幕）', () => {
    const r = resolveNarrativeProgress({
      guidance: GUIDANCE,
      prev: prev({ actId: 'act-1', beatId: 'b-outer', visited: ['b-outer'] }),
      actId: 'act-2',
    });
    expect(r).toMatchObject({ actId: 'act-2', beatId: null });
    expect(r.warning).toBeUndefined();
  });

  it('什么都不给 ⇒ 原样不动', () => {
    const before = prev({ actId: 'act-1', beatId: 'b-inner', visited: ['b-outer'] });
    const r = resolveNarrativeProgress({ guidance: GUIDANCE, prev: before });
    expect(r).toMatchObject({ actId: 'act-1', beatId: 'b-inner', visited: ['b-outer'] });
    expect(r.warning).toBeUndefined();
  });
});

describe('P1-13 核心：不存在的 beatId（实测那条 b-hideout 的形状）', () => {
  it('坏 beatId ⇒ **进度里的 beatId 不变**，且给出可读 warning', () => {
    const r = resolveNarrativeProgress({
      guidance: GUIDANCE,
      prev: prev({ actId: 'act-1', beatId: 'b-outer' }),
      beatId: 'b-hideout',
    });
    expect(r.beatId, '不许把不存在的 id 写进进度').toBe('b-outer');
    expect(r.actId).toBe('act-1');
    expect(r.warning, '要能回注给 AI').toContain('b-hideout');
  });

  it('坏 beatId ⇒ **visited 一个字节都不动**（不许把真节点误标已访问）', () => {
    const r = resolveNarrativeProgress({
      guidance: GUIDANCE,
      prev: prev({ actId: 'act-1', beatId: 'b-outer', visited: [] }),
      beatId: 'b-hideout',
    });
    expect(r.visited, '本次推进被拒 ⇒ visited 不许被改').toEqual([]);
  });

  it('坏 beatId 的 warning 里**列出本幕可用节点**（AI 可自愈的关键）', () => {
    const r = resolveNarrativeProgress({
      guidance: GUIDANCE,
      prev: prev({ actId: 'act-1', beatId: null }),
      beatId: 'b-hideout',
    });
    expect(r.warning).toContain('b-outer');
    expect(r.warning).toContain('b-inner');
    // 不属于本幕的节点不该被列（避免把 AI 引到另一幕）
    expect(r.warning).not.toContain('b-pens');
  });

  it('坏 beatId + **合法 actId** ⇒ 只写幕、节点置 null', () => {
    const r = resolveNarrativeProgress({
      guidance: GUIDANCE,
      prev: prev({ actId: 'act-1', beatId: 'b-outer' }),
      actId: 'act-2',
      beatId: 'b-hideout',
    });
    expect(r, '幕是合法信息，不该被坏节点连累').toMatchObject({ actId: 'act-2', beatId: null });
    expect(r.warning).toBeDefined();
  });
});

describe('P1-13 幕 id 也要校验（同一个错，别只修一半）', () => {
  it('坏 actId ⇒ 进度不变 + warning', () => {
    const r = resolveNarrativeProgress({
      guidance: GUIDANCE,
      prev: prev({ actId: 'act-1', beatId: 'b-outer' }),
      actId: 'act-nope',
    });
    expect(r).toMatchObject({ actId: 'act-1', beatId: 'b-outer' });
    expect(r.warning).toContain('act-nope');
  });

  it('beatId 合法但 actId 与节点所属幕冲突 ⇒ **以节点为准** + 提示', () => {
    const r = resolveNarrativeProgress({
      guidance: GUIDANCE,
      prev: prev(),
      actId: 'act-2',
      beatId: 'b-inner', // 属于 act-1
    });
    expect(r, '节点比幕更具体').toMatchObject({ actId: 'act-1', beatId: 'b-inner' });
    expect(r.warning).toContain('act-2');
  });

  it('模组没有节点表（guidance 缺失）⇒ 任何 id 都不写 + warning', () => {
    const r = resolveNarrativeProgress({
      guidance: undefined,
      prev: prev(),
      beatId: 'b-outer',
      actId: 'act-1',
    });
    expect(r).toMatchObject({ actId: null, beatId: null });
    expect(r.warning).toBeDefined();
  });
});
