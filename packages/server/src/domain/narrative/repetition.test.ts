import { describe, expect, it } from 'vitest';
import type { Message } from '@behindveil/shared';
import {
  COMMON_SUBSTRING_MIN,
  detectRepetition,
  endingOf,
  hasMixedLanguage,
  isPromptEnding,
  longestCommonSubstring,
  repeatedEmoji,
} from './repetition.js';

/**
 * 反模板化检测（T-M14-04）。
 *
 * 这些规则的意义是「可判定」：不判断文笔好坏，只抓机器能确认的复读形态。
 * 抓错了会让 KP 被无端束手束脚，所以每条规则都配了**不应该命中**的反例。
 */

let seq = 0;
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

describe('endingOf', () => {
  it('取最后一行最后一句', () => {
    expect(endingOf('第一段。\n第二段的内容。你要怎么做？')).toBe('你要怎么做？');
  });

  it('单行时取最后一句', () => {
    expect(endingOf('风停了。林子里很安静')).toBe('林子里很安静');
  });
});

describe('longestCommonSubstring', () => {
  it('找出最长公共子串长度', () => {
    expect(longestCommonSubstring('abcdefg', 'xxcdefyy')).toBe(4);
  });

  it('无公共字符为 0', () => {
    expect(longestCommonSubstring('abc', 'xyz')).toBe(0);
  });

  it('空串为 0', () => {
    expect(longestCommonSubstring('', 'abc')).toBe(0);
  });
});

describe('R1：连续两段收尾逐字相同', () => {
  it('命中', () => {
    const same = '你要怎么做？';
    const r = detectRepetition([
      narration(`第一段描述很长很长。${same}`),
      narration(`完全不同的第二段内容。${same}`),
    ]);
    expect(r.repeat).toBe(true);
    expect(r.reasons.join()).toContain('逐字相同');
    expect(r.constraint).toContain('【避免复读】');
  });

  it('收尾不同不命中', () => {
    const r = detectRepetition([
      narration('第一段。你要怎么做？'),
      narration('第二段。地精跳了出来。'),
    ]);
    expect(r.repeat).toBe(false);
    expect(r.constraint).toBe('');
  });
});

describe('R2：长公共子串', () => {
  it('大段照抄命中', () => {
    const common = '这片林地安静得有些不正常，连虫鸣都停了';
    expect(common.length).toBeGreaterThanOrEqual(COMMON_SUBSTRING_MIN);
    const r = detectRepetition([
      narration(`${common}。你握紧了剑。`),
      narration(`${common}。你屏住呼吸。`),
    ]);
    expect(r.reasons.join()).toContain('连续相同');
  });

  it('少量用词重合不命中', () => {
    const r = detectRepetition([
      narration('林子里很安静，只有风声穿过树梢。'),
      narration('远处传来水声，溪流在石头间淌过。'),
    ]);
    expect(r.repeat).toBe(false);
    expect(r.reasons).toEqual([]);
  });
});

describe('R4：疑问式收尾', () => {
  it('识别「你想怎么做？」', () => {
    expect(isPromptEnding('你想怎么做？')).toBe(true);
    expect(isPromptEnding('接下来你要去哪里')).toBe(true);
    expect(isPromptEnding('地精扑了上来')).toBe(false);
  });

  it('连续出现才命中', () => {
    const r = detectRepetition([
      narration('第一段。你想怎么做？'),
      narration('第二段。你要如何应对？'),
    ]);
    expect(r.repeat).toBe(true);
  });
});

describe('R3 / R5：段内问题', () => {
  it('同一 emoji 重复', () => {
    expect(repeatedEmoji('⚔ 你举剑 ⚔ 冲上去')).toBe('⚔');
    expect(repeatedEmoji('⚔ 你举剑冲上去')).toBe(null);
  });

  it('中英夹杂', () => {
    expect(hasMixedLanguage('你感到一股 strange 的寒意')).toBe(true);
    expect(hasMixedLanguage('你感到一股寒意')).toBe(false);
  });

  it('规则缩写不算中英夹杂', () => {
    expect(hasMixedLanguage('你的 HP 还剩 3 点，AC 是 16')).toBe(false);
  });
});

describe('整体行为', () => {
  it('正常多样化叙事不误报', () => {
    const r = detectRepetition([
      narration('灌木晃动，两个绿皮身影探出头来，弓弦已经拉满。'),
      narration('你的盾牌挡住第一支箭，木屑飞溅；第二支擦过肩甲。'),
      narration('坡上传来哨音，更多脚步正在靠近，车厢开始晃动。'),
    ]);
    expect(r.repeat).toBe(false);
  });

  it('玩家发言不参与判定', () => {
    const r = detectRepetition([
      narration('第一段。你想怎么做？'),
      ic('你想怎么做？'),
      ic('你想怎么做？'),
    ]);
    expect(r.repeat).toBe(false);
  });

  it('只有一段时也检查段内问题', () => {
    const r = detectRepetition([narration('⚔ 你举剑 ⚔ 冲上去')]);
    expect(r.repeat).toBe(true);
    expect(r.constraint).toContain('emoji');
  });

  it('约束文本可注入（含最近收尾句，供模型避让）', () => {
    const same = '你要怎么做？';
    const r = detectRepetition([narration(`第一段。${same}`), narration(`第二段。${same}`)]);
    expect(r.constraint).toContain('最近几段收尾句式');
    expect(r.constraint).toContain('不要逐字复用');
  });
});
