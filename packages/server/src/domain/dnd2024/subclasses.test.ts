import { describe, expect, it } from 'vitest';
import { subclassFeaturesAt, subclassLevelOf, type Subclass } from './subclasses.js';

/**
 * 子职数据（M16 续作）。
 *
 * 这里的关键判断是「3 级该给候选清单、之后给该级特性」——判断错了会在
 * 玩家已经选过子职时还催他选，或者在第一次该选时一言不发。
 */

function sub(id: string, name: string, feats: Array<[number, string]>): Subclass {
  return {
    id,
    classId: 'fighter',
    name,
    features: feats.map(([level, n]) => ({ level, name: n })),
    source: 'test',
  };
}

const CHAMPION = sub('champion', '勇士', [
  [3, '精通重击'],
  [3, '卓越运动员'],
  [7, '额外战斗风格'],
  [10, '英勇战士'],
  [15, '卓越重击'],
  [18, '生还者'],
]);
const BATTLE_MASTER = sub('battle-master', '战斗大师', [
  [3, '战技'],
  [3, '卓越战技'],
  [7, '知己知彼'],
  [10, '战术多变'],
  [15, '战技精进'],
  [18, '无懈可击'],
]);

describe('subclassLevelOf', () => {
  it('取最早出现的子职特性等级（战士 3 级）', () => {
    expect(subclassLevelOf([CHAMPION, BATTLE_MASTER])).toBe(3);
  });

  it('空列表返回 null', () => {
    expect(subclassLevelOf([])).toBeNull();
  });

  it('不同子职的最早等级不同时取最小', () => {
    const late = sub('late', '迟到者', [[7, '某特性']]);
    expect(subclassLevelOf([late, CHAMPION])).toBe(3);
  });
});

describe('subclassFeaturesAt', () => {
  it('按 id 查该等级特性', () => {
    expect(subclassFeaturesAt([CHAMPION], 'champion', 3)).toEqual(['精通重击', '卓越运动员']);
  });

  it('也支持按中文名查（卡上存的是名字）', () => {
    expect(subclassFeaturesAt([CHAMPION], '勇士', 7)).toEqual(['额外战斗风格']);
  });

  it('没有该等级特性返回空数组', () => {
    expect(subclassFeaturesAt([CHAMPION], 'champion', 4)).toEqual([]);
  });

  it('未知子职返回空数组（不抛错）', () => {
    expect(subclassFeaturesAt([CHAMPION], '不存在', 3)).toEqual([]);
  });
});
