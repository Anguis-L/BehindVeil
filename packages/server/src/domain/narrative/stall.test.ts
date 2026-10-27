import { describe, expect, it } from 'vitest';
import type { Message } from '@behindveil/shared';
import {
  detectStall,
  isWaitUtterance,
  keywordsOf,
  similarity,
  STALL_ROUNDS_THRESHOLD,
} from './stall.js';

/**
 * 停滞检测（T-M14-08）。
 *
 * 边界要点：
 * 1. 判定必须**保守**——错判会让 KP 在玩家正常探索时强行推剧情，比不推更糟；
 * 2. 只算玩家 IC 发言（KP 叙述与系统消息不参与）；
 * 3. 决议 3：本模块只输出「该催了」这一事实，不自己触发回合。
 */

let seq = 0;
function ic(content: string): Message {
  seq += 1;
  return {
    seq,
    ts: '2026-10-27T00:00:00.000Z',
    sessionId: 's1',
    type: 'ic',
    senderId: 'm1',
    content,
  };
}

function narration(content: string): Message {
  seq += 1;
  return {
    seq,
    ts: '2026-10-27T00:00:00.000Z',
    sessionId: 's1',
    type: 'narration',
    streaming: false,
    content,
  };
}

describe('isWaitUtterance', () => {
  it('裸「等」是等待', () => {
    expect(isWaitUtterance('等')).toBe(true);
    expect(isWaitUtterance('等等')).toBe(true);
    expect(isWaitUtterance('等一下')).toBe(true);
    expect(isWaitUtterance('继续')).toBe(true);
    expect(isWaitUtterance('看着')).toBe(true);
  });

  it('带标点也算', () => {
    expect(isWaitUtterance('等等……')).toBe(true);
    expect(isWaitUtterance('继续。')).toBe(true);
  });

  it('带具体动作的发言不是等待', () => {
    expect(isWaitUtterance('我拔剑砍向最近的地精')).toBe(false);
    expect(isWaitUtterance('我走进洞口，举着火把四处看')).toBe(false);
  });

  it('过长的句子即使以「等」开头也不算（多半后面有动作）', () => {
    expect(isWaitUtterance('等他们靠近一点再一起冲上去砍他')).toBe(false);
  });
});

describe('similarity', () => {
  it('完全相同为 1', () => {
    expect(similarity('我检查那两匹死马', '我检查那两匹死马')).toBe(1);
  });

  it('完全无关接近 0', () => {
    expect(similarity('我拔剑砍向地精', '天色怎么样')).toBeLessThan(0.2);
  });

  it('空文本为 0（无证据不判相似）', () => {
    expect(similarity('', '我检查死马')).toBe(0);
  });

  it('关键词提取对中文按二元组', () => {
    const k = keywordsOf('检查死马');
    expect(k.has('检查')).toBe(true);
    expect(k.has('死马')).toBe(true);
  });
});

describe('detectStall', () => {
  it('没有玩家发言 → 不判停滞', () => {
    expect(detectStall([narration('夜很深。')]).stalled).toBe(false);
  });

  it('单轮「等」→ 停滞 1 轮（等待词最强信号）', () => {
    const r = detectStall([ic('我检查死马'), ic('等')]);
    expect(r.stalled).toBe(true);
    expect(r.reason).toBe('wait-word');
    expect(r.rounds).toBeGreaterThanOrEqual(1);
  });

  it('连续三条「等」→ 累计轮数', () => {
    const r = detectStall([ic('等'), ic('等等'), ic('继续')]);
    expect(r.stalled).toBe(true);
    expect(r.rounds).toBe(3);
  });

  it('正常推进的动作不判停滞', () => {
    const r = detectStall([ic('我拔剑砍向地精'), ic('我躲到货车后面')]);
    expect(r.stalled).toBe(false);
  });

  it('连续两轮高度重复的发言 → 判相似停滞', () => {
    const same = '我继续观察灌木丛里的动静';
    const r = detectStall([ic('前面那句'), ic(same), ic(same)]);
    expect(r.stalled).toBe(true);
    expect(r.reason).toBe('similar-utterance');
    expect(r.rounds).toBeGreaterThanOrEqual(STALL_ROUNDS_THRESHOLD);
  });

  it('KP 叙述与系统消息不参与判定', () => {
    const r = detectStall([
      ic('我检查死马'),
      narration('等'),
      narration('继续'),
      ic('我拔剑砍向地精'),
    ]);
    expect(r.stalled).toBe(false);
  });

  it('只看最近若干条：陈旧停滞不会永久粘住', () => {
    const r = detectStall([
      ic('等'),
      ic('等'),
      ic('我拔剑砍向地精，并喊同伴绕后'),
      ic('我推开车门查看货物'),
    ]);
    expect(r.stalled).toBe(false);
  });

  it('轮数上限被钳制（防提示词写进夸张数字）', () => {
    const msgs = Array.from({ length: 20 }, () => ic('等'));
    const r = detectStall(msgs);
    expect(r.rounds).toBeLessThanOrEqual(9);
  });
});
