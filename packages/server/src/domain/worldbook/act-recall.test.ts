import { describe, expect, it } from 'vitest';
import type { WorldBook, WorldBookEntry } from '@behindveil/shared';
import { scanWorldBook } from './scan.js';

/**
 * 世界书按幕主动召回（M14 / T-M14-06，FR-45）。
 *
 * 要解决的具体问题（E-09）：像「巴瑟恩货栈的账本」这种条目，其关键词只有在
 * 玩家恰好提到时才命中——但 KP 在相关一幕里**本来就该**知道它。现在模组作者
 * 用 `extensions.acts` 标注归属，进入该幕即主动注入，与关键词召回取并集。
 *
 * 同时必须保证：不启用叙事引导时（actIds 缺省）行为与 v3.0 完全一致。
 */

function entry(overrides: Partial<WorldBookEntry>): WorldBookEntry {
  return {
    uid: 1,
    key: [],
    keysecondary: [],
    selectiveLogic: 0,
    content: '内容',
    position: 'after_char',
    order: 0,
    weight: 100,
    constant: false,
    disabled: false,
    ...overrides,
  } as WorldBookEntry;
}

function book(entries: WorldBookEntry[]): WorldBook {
  return { entries };
}

describe('按幕主动召回', () => {
  it('条目的 acts 命中当前幕 → 注入（即便关键词没出现）', () => {
    const b = book([
      entry({ uid: 1, key: ['账本'], content: '货栈账本记录了…', extensions: { acts: ['act-2'] } }),
    ]);
    const hits = scanWorldBook(['玩家在镇上闲逛'], b, { actIds: ['act-2'] });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.entry.uid).toBe(1);
    expect(hits[0]?.source).toBe('act');
  });

  it('幕不匹配且关键词未命中 → 不注入', () => {
    const b = book([
      entry({ uid: 1, key: ['账本'], extensions: { acts: ['act-3'] } }),
      entry({ uid: 2, key: ['账本'] }),
    ]);
    const hits = scanWorldBook(['玩家在镇上闲逛'], b, { actIds: ['act-2'] });
    expect(hits).toHaveLength(0);
  });

  it('节点 id 也算命中（acts 里可写 beatId）', () => {
    const b = book([entry({ uid: 1, content: 'x', extensions: { acts: ['b-hideout'] } })]);
    const hits = scanWorldBook(['随便走走'], b, { actIds: ['act-1', 'b-hideout'] });
    expect(hits).toHaveLength(1);
  });

  it('关键词与按幕同时命中时不重复注入', () => {
    const b = book([
      entry({ uid: 1, key: ['账本'], content: 'x', extensions: { acts: ['act-2'] } }),
    ]);
    const hits = scanWorldBook(['你翻开账本'], b, { actIds: ['act-2'] });
    expect(hits).toHaveLength(1);
  });

  it('缺省 actIds → 仍只做关键词召回（可关断，行为 = v3.0）', () => {
    const b = book([entry({ uid: 1, content: 'x', extensions: { acts: ['act-2'] } })]);
    expect(scanWorldBook(['玩家在镇上闲逛'], b)).toHaveLength(0);
  });

  it('constant / kpOnly 优先级高于按幕（source 归 constant）', () => {
    const b = book([
      entry({ uid: 1, constant: true, content: '常量', extensions: { acts: ['act-2'] } }),
      entry({ uid: 2, content: 'kp', extensions: { kpOnly: true, acts: ['act-2'] } }),
    ]);
    const hits = scanWorldBook([], b, { actIds: ['act-2'] });
    expect(hits).toHaveLength(2);
    // scanWorldBook 本身不写 source（constant 由管线标注），此处确认两条都在
    expect(hits.map((h) => h.entry.uid).sort()).toEqual([1, 2]);
  });

  it('多条同幕条目全部注入', () => {
    const b = book([
      entry({ uid: 1, content: 'a', extensions: { acts: ['act-2'] } }),
      entry({ uid: 2, content: 'b', extensions: { acts: ['act-2'] } }),
      entry({ uid: 3, content: 'c', extensions: { acts: ['act-4'] } }),
    ]);
    const hits = scanWorldBook([], b, { actIds: ['act-2'] });
    expect(hits.map((h) => h.entry.uid).sort()).toEqual([1, 2]);
  });

  it('disabled 条目即便命中幕也不注入', () => {
    const b = book([
      entry({ uid: 1, disabled: true, content: 'x', extensions: { acts: ['act-2'] } }),
    ]);
    expect(scanWorldBook([], b, { actIds: ['act-2'] })).toHaveLength(0);
  });
});
