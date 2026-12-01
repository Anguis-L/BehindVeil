import { describe, expect, it } from 'vitest';
import type { NarrativeProgress } from '@behindveil/shared';
import {
  revertConfirmLines,
  revertFailureHint,
  revertFailureText,
  revertTargetOf,
} from './narrative-revert.js';

/**
 * 叙事进度回滚的纯逻辑（J6 / task-61）。
 *
 * 服务端语义（只读核过）：pop 最近一次快照，把**状态板 + 进度**一起回退到那次写入之前。
 * 这里钉住三件事：推断目标、确认文案（必须说清会改什么）、失败不静默。
 */

const ACTS = [{ id: 'act-1', title: '第一幕·地精之箭' }];
const BEATS = [
  { id: 'b-ambush', actId: 'act-1', title: '路上的死马与四只地精' },
  { id: 'b-trail', actId: 'act-1', title: '追踪地精小径' },
  { id: 'b-outer', actId: 'act-1', title: '巢穴外围：洞口、盲哨、兽栏' },
];

const progress = (over: Partial<NarrativeProgress> = {}): NarrativeProgress => ({
  actId: 'act-1',
  beatId: 'b-outer',
  visited: ['b-trail'],
  updatedBy: 'kp',
  ...over,
});

describe('revertTargetOf：回滚会落到哪个节点（推断）', () => {
  it('visited 末项就是上一个节点 ⇒ 推断得出', () => {
    const target = revertTargetOf({ acts: ACTS, beats: BEATS, progress: progress() });
    expect(target).toEqual({ beatId: 'b-trail', title: '追踪地精小径' });
  });

  it('visited 有多项时取**最后完成**的那个（不是最早、也不是模组顺序）', () => {
    const target = revertTargetOf({
      acts: ACTS,
      beats: BEATS,
      progress: progress({ beatId: 'b-outer', visited: ['b-ambush', 'b-trail'] }),
    });
    expect(target?.beatId).toBe('b-trail');
  });

  it('visited 为空 ⇒ 推断不出（返回 null，界面就说「由服务端快照决定」）', () => {
    expect(revertTargetOf({ acts: ACTS, beats: BEATS, progress: progress({ visited: [] }) })).toBe(
      null,
    );
  });

  it('末项等于当前节点（那次写入只改场景没改节点）⇒ 推断不出', () => {
    expect(
      revertTargetOf({
        acts: ACTS,
        beats: BEATS,
        progress: progress({ beatId: 'b-trail', visited: ['b-trail'] }),
      }),
    ).toBeNull();
  });

  it('没有进度 / visited 指向不存在的节点 ⇒ null（不猜）', () => {
    expect(revertTargetOf({ acts: ACTS, beats: BEATS, progress: null })).toBeNull();
    expect(
      revertTargetOf({ acts: ACTS, beats: BEATS, progress: progress({ visited: ['b-gone'] }) }),
    ).toBeNull();
  });
});

describe('revertConfirmLines：确认文案必须说清「会改什么」', () => {
  it('有推断目标：写明当前 → 预计回到哪里', () => {
    const lines = revertConfirmLines({
      currentLabel: '第一幕·地精之箭 › 巢穴外围：洞口、盲哨、兽栏',
      target: { beatId: 'b-trail', title: '追踪地精小径' },
    });
    expect(lines[0]).toBe('确认回滚最近一次 KP 叙事推进？');
    expect(lines[1]).toContain('当前：第一幕·地精之箭 › 巢穴外围');
    // 关键：要说明状态板也会退（不只退进度）
    expect(lines.join('')).toContain('状态板回退一次');
    expect(lines.join('')).toContain('回滚后应回到：追踪地精小径');
  });

  it('推断不出：不编造节点名，老实说由服务端快照决定', () => {
    const text = revertConfirmLines({ currentLabel: '第一幕·地精之箭', target: null }).join('');
    expect(text).toContain('由服务端快照决定');
    expect(text).not.toContain('应回到：');
  });
});

describe('revertFailureText / revertFailureHint：失败不静默', () => {
  it('服务端原文原样透出（没有快照 / 无权限都是人话）', () => {
    expect(revertFailureText('[E-ST-01] 没有可回滚的叙事推进（尚未发生过 KP 状态写入）')).toContain(
      '没有可回滚',
    );
    expect(revertFailureText('[E-ROOM-01] 仅 Host/副 Host 可回滚叙事推进')).toContain('仅 Host');
  });

  it('没有报文时给兜底，不返回空串', () => {
    expect(revertFailureText(undefined)).toContain('回滚失败');
    expect(revertFailureText('   ')).toContain('回滚失败');
  });

  it('「没有可回滚」时补一句「什么时候才有得退」；其它错误不硬塞', () => {
    expect(revertFailureHint('[E-ST-01] 没有可回滚的叙事推进')).toContain('推进过节点');
    expect(revertFailureHint('[E-ROOM-01] 仅 Host/副 Host 可回滚叙事推进')).toBe('');
  });
});
