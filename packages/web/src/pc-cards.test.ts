import { describe, expect, it } from 'vitest';
import type { CardEntry } from '@behindveil/shared';
import { setupPcCards, sortPcCardsByStartingNumber, startingNumber } from './pc-cards.js';

/**
 * 「起始角色」排列（P3 修复）：编号是数据，顺序是展示。
 *
 * 病史：屏幕上是 ② → ④ → ③ → ⑤ → ①（= 文件名首字母序），与卡名里的编号矛盾。
 */

const card = (name: string, kind: 'pc' | 'kp' = 'pc'): CardEntry => ({
  id: name,
  name,
  spec: 'chara_card_v3',
  rulebook: 'dnd5e',
  kind,
  source: 'json',
  updatedAt: '2026-11-01T00:00:00.000Z',
});

describe('startingNumber', () => {
  it('读得出圈号对应的序号', () => {
    expect(startingNumber('LMoP 起始角色 ①：人类·战士（贵族）· 非官方快速卡')).toBe(1);
    expect(startingNumber('LMoP 起始角色 ②：矮人·牧师（士兵）· 非官方快速卡')).toBe(2);
    expect(startingNumber('LMoP 起始角色 ⑤：人类·战士（民间英雄）')).toBe(5);
    expect(startingNumber('⑳ 最后一个')).toBe(20);
  });

  it('没有编号的卡返回 Infinity（排到最后）', () => {
    expect(startingNumber('阿尔德里克·铁誓（3 级战士）')).toBe(Number.POSITIVE_INFINITY);
    expect(startingNumber('验收示范：塔隆 + 龙卫（非官方预生成卡）')).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(startingNumber('')).toBe(Number.POSITIVE_INFINITY);
  });

  it('名字里有多个圈号时取第一个（不做纠正，只排序）', () => {
    expect(startingNumber('③ 与 ① 的混写')).toBe(3);
  });
});

describe('sortPcCardsByStartingNumber', () => {
  it('把 ②④③⑤① 排成 ①②③④⑤', () => {
    const cards = [
      card('LMoP 起始角色 ②：矮人·牧师'),
      card('LMoP 起始角色 ④：精灵·法师'),
      card('LMoP 起始角色 ③：半身人·盗贼'),
      card('LMoP 起始角色 ⑤：人类·战士（民间英雄）'),
      card('LMoP 起始角色 ①：人类·战士（贵族）'),
    ];
    expect(sortPcCardsByStartingNumber(cards).map((c) => startingNumber(c.name))).toEqual([
      1, 2, 3, 4, 5,
    ]);
  });

  it('无编号的排在有编号的后面，并保持原有先后（稳定）', () => {
    const cards = [
      card('验收示范：塔隆 + 龙卫'),
      card('LMoP 起始角色 ②：矮人·牧师'),
      card('阿尔德里克·铁誓（3 级战士）'),
      card('LMoP 起始角色 ①：人类·战士（贵族）'),
      card('薇拉·灰烬（5 级法师）'),
    ];
    expect(sortPcCardsByStartingNumber(cards).map((c) => c.name)).toEqual([
      'LMoP 起始角色 ①：人类·战士（贵族）',
      'LMoP 起始角色 ②：矮人·牧师',
      '验收示范：塔隆 + 龙卫',
      '阿尔德里克·铁誓（3 级战士）',
      '薇拉·灰烬（5 级法师）',
    ]);
  });

  it('全部无编号时不打乱原顺序', () => {
    const cards = [card('乙'), card('甲'), card('丙')];
    expect(sortPcCardsByStartingNumber(cards).map((c) => c.name)).toEqual(['乙', '甲', '丙']);
  });

  it('不改入参（返回新数组）', () => {
    const cards = [card('起始角色 ②'), card('起始角色 ①')];
    const sorted = sortPcCardsByStartingNumber(cards);
    expect(cards.map((c) => c.name)).toEqual(['起始角色 ②', '起始角色 ①']);
    expect(sorted).not.toBe(cards);
  });
});

describe('setupPcCards', () => {
  it('只留 PC 卡（KP 卡不进分配列表），并按编号排', () => {
    const cards = [
      card('起始角色 ②：矮人·牧师'),
      card('某位 KP 的卡', 'kp'),
      card('起始角色 ①：人类·战士'),
    ];
    expect(setupPcCards(cards).map((c) => c.name)).toEqual([
      '起始角色 ①：人类·战士',
      '起始角色 ②：矮人·牧师',
    ]);
  });
});

/**
 * 判据（Lead 指定）：**两个入口排序后的前 5 张编号是 ①②③④⑤**——
 * 而不是「调用了那个函数」（调用 ≠ 生效）。这里用真实服务端返回顺序（= 文件名首字母：
 * dwarf→elf→halfling→human…，即 ②④③⑤①）当夹具，分别跑两个入口的排序函数。
 */
describe('两个入口的顺序都对齐编号（不是「调用了函数」而是「顺序对」）', () => {
  /** 复刻真实卡库返回顺序：验收示范 → ② → ④ → ③ → ⑤ → ① → 两张自制卡 */
  const serverOrder = [
    card('验收示范：塔隆 + 龙卫（非官方预生成卡）'),
    card('LMoP 起始角色 ②：矮人·牧师（士兵）· 非官方快速卡'),
    card('LMoP 起始角色 ④：精灵·法师（侍僧）· 非官方快速卡'),
    card('LMoP 起始角色 ③：半身人·盗贼（罪犯）· 非官方快速卡'),
    card('LMoP 起始角色 ⑤：人类·战士（民间英雄）· 非官方快速卡'),
    card('LMoP 起始角色 ①：人类·战士（贵族）· 非官方快速卡'),
    card('阿尔德里克·铁誓（3 级战士）'),
    card('薇拉·灰烬（5 级法师）'),
  ];

  const firstFiveNumbers = (rows: CardEntry[]): number[] =>
    rows.slice(0, 5).map((c) => startingNumber(c.name));

  it('入口 A｜开局准备（SetupPanel → setupPcCards）：前 5 张编号 = 1,2,3,4,5', () => {
    expect(firstFiveNumbers(setupPcCards(serverOrder))).toEqual([1, 2, 3, 4, 5]);
  });

  it('入口 B｜角色卡页签（CardImportPanel → sortPcCardsByStartingNumber）：前 5 张编号 = 1,2,3,4,5', () => {
    expect(firstFiveNumbers(sortPcCardsByStartingNumber(serverOrder))).toEqual([1, 2, 3, 4, 5]);
  });
});
