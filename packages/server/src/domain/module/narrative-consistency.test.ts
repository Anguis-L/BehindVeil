import type { NarrativeGuidance } from '@behindveil/shared';
import { NarrativeGuidanceSchema } from '@behindveil/shared';
import { narrativeAdviseCheckErrorOf } from './narrative-consistency.js';
import { describe, expect, it } from 'vitest';

/**
 * `adviseCheck` × `checkHints` 的一致性校验（P3-1）。
 *
 * ## 守什么
 * `adviseCheck` 是**冗余旧字段**（引擎只读 `checkHints`，见 `stages.ts:349-350`/`:423`）。
 * 它一旦与 `checkHints` 漂移，就变成一句**说错话的注释**：写 `false` 而 hints 里躺着 3 条。
 * 所以加载期就要拒，并且**两个方向都要拒**。
 *
 * ## ⚠️ 最容易被「优化掉」的一条
 * `adviseCheck` 的 schema 是 `z.boolean().default(false)` ⇒ **不写 = false** ⇒
 * 「有 checkHints 但没写 adviseCheck」**也会被拒**。这看起来像「误伤」，其实是有意的：
 * 「写了 3 条检定建议却没表态要检定」正是要防的漂移。**下面有一条用例专门钉它。**
 */

/** 用 schema 解析出一个 beat（这样 `default(false)` 才会真的生效，与真实加载路径一致） */
function guidanceOf(beats: unknown[]): NarrativeGuidance {
  return NarrativeGuidanceSchema.parse({
    acts: [{ id: 'act-1', title: '第一幕', goal: '测试幕' }],
    beats,
  });
}

describe('narrativeAdviseCheckErrorOf', () => {
  it('一致（true + 有 hints）⇒ 放行', () => {
    const g = guidanceOf([
      {
        id: 'b1',
        actId: 'act-1',
        title: '节点一',
        goal: 'g',
        checkHints: ['察觉'],
        adviseCheck: true,
      },
    ]);
    expect(narrativeAdviseCheckErrorOf(g)).toBeNull();
  });

  it('一致（false + 无 hints）⇒ 放行', () => {
    const g = guidanceOf([
      { id: 'b1', actId: 'act-1', title: '节点一', goal: 'g', checkHints: [], adviseCheck: false },
    ]);
    expect(narrativeAdviseCheckErrorOf(g)).toBeNull();
  });

  it('方向一：false + 非空 checkHints ⇒ 拒，且信息**可操作**（告诉作者该改成 true 或删 hints）', () => {
    const g = guidanceOf([
      {
        id: 'b-arrive-town',
        actId: 'act-1',
        title: '初到凡达林',
        goal: 'g',
        checkHints: ['被动察觉异样', '说服镇民', 'DC15 历史'],
        adviseCheck: false,
      },
    ]);
    const msg = narrativeAdviseCheckErrorOf(g);
    expect(msg).not.toBeNull();
    // 可定位：带 beat id 与标题
    expect(msg).toContain('b-arrive-town');
    expect(msg).toContain('初到凡达林');
    // 可操作：明确给出两条改法
    expect(msg).toContain('adviseCheck');
    expect(msg).toContain('true');
    expect(msg).toContain('删除这些 checkHints');
  });

  it('方向二：true + 空 checkHints ⇒ 拒，且信息说明该补 hints 或改 false', () => {
    const g = guidanceOf([
      {
        id: 'b-empty',
        actId: 'act-1',
        title: '空节点',
        goal: 'g',
        checkHints: [],
        adviseCheck: true,
      },
    ]);
    const msg = narrativeAdviseCheckErrorOf(g);
    expect(msg).not.toBeNull();
    expect(msg).toContain('b-empty');
    expect(msg).toContain('checkHints 是空的');
    expect(msg).toContain('false');
  });

  it('⚠️ `.default(false)`：**有 checkHints 但完全不写 adviseCheck** ⇒ 必须被拒（最易被「优化掉」的一条）', () => {
    const g = guidanceOf([
      { id: 'b-no-field', actId: 'act-1', title: '没写标记', goal: 'g', checkHints: ['察觉'] },
    ]);
    // schema 缺省把它填成 false —— 与真实加载路径一致
    expect(g.beats[0]?.adviseCheck).toBe(false);
    const msg = narrativeAdviseCheckErrorOf(g);
    expect(msg, '不写 adviseCheck 但给了 hints ⇒ 必须拒（这是有意的，不是误伤）').not.toBeNull();
    expect(msg).toContain('b-no-field');
  });

  it('没有叙事引导（null）⇒ 放行（v3.0 行为）', () => {
    expect(narrativeAdviseCheckErrorOf(null)).toBeNull();
  });

  it('多节点里只要有一个不一致就拒（且报的是那个节点）', () => {
    const g = guidanceOf([
      {
        id: 'ok',
        actId: 'act-1',
        title: '正常的',
        goal: 'g',
        checkHints: ['察觉'],
        adviseCheck: true,
      },
      {
        id: 'bad',
        actId: 'act-1',
        title: '坏掉的',
        goal: 'g',
        checkHints: ['说服'],
        adviseCheck: false,
      },
    ]);
    const msg = narrativeAdviseCheckErrorOf(g);
    expect(msg).toContain('bad');
    expect(msg).not.toContain('正常的');
  });
});
