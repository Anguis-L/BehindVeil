import { describe, expect, it } from 'vitest';
import type { BattleMapState } from '@behindveil/shared';
import {
  MAP_LIBRARY_LIMIT,
  archiveMap,
  ensureMapId,
  mapFromLibrary,
  initiativeAdvanced,
  rebuildTokens,
  tokenOf,
} from './map.js';

/**
 * 会话地图库（M17 续作：多地图切换）。
 *
 * 关键约定：切图时归档当前图（标记保留）、按 id 去重、上限 10 张、
 * 切回时棋子重新摆位（不套用旧坐标，否则会站到墙里）。
 */

function map(over: Partial<BattleMapState> = {}): BattleMapState {
  return {
    name: '鸦爪巢穴',
    asset: 'maps/Cragmaw Hideout.webp',
    grid: { cols: 18, rows: 12, ftPerCell: 5 },
    tokens: [],
    hazards: [],
    pois: [],
    playerVisible: true,
    ...over,
  };
}

describe('ensureMapId', () => {
  it('已有 id 原样返回', () => {
    expect(ensureMapId(map({ id: 'cave' }))).toBe('cave');
  });

  it('没有 id 时按名字生成', () => {
    expect(ensureMapId(map({ name: 'Phandalin' }))).toBe('phandalin');
  });

  it('中文名也能生成（保留汉字）', () => {
    const id = ensureMapId(map({ name: '凡达林镇' }));
    expect(id).toBe('凡达林镇');
  });

  it('与库里已有 id 冲突时加序号', () => {
    const library = [map({ id: 'village' })];
    const id = ensureMapId(map({ name: 'village' }), library);
    expect(id).toBe('village-2');
  });
});

describe('archiveMap', () => {
  it('归档当前图并补 id', () => {
    const { library, archived } = archiveMap([], map({ name: '凡达林镇' }));
    expect(archived.id).toBe('凡达林镇');
    expect(library).toHaveLength(1);
    expect(library[0]?.id).toBe('凡达林镇');
  });

  it('同一 id 再次归档只留最新（标记更新）', () => {
    const first = archiveMap([], map({ id: 'a', name: 'A' }));
    const withTrap = map({
      id: 'a',
      name: 'A',
      hazards: [
        {
          id: 'h1',
          name: '绊网',
          kind: 'trap',
          cell: { col: 1, row: 1 },
          revealed: false,
          spent: false,
        },
      ],
    });
    const second = archiveMap(first.library, withTrap);
    expect(second.library).toHaveLength(1);
    expect(second.library[0]?.hazards).toHaveLength(1);
  });

  it('最新归档排在最前（便于界面按最近使用排序）', () => {
    const a = archiveMap([], map({ id: 'a', name: 'A' })).library;
    const b = archiveMap(a, map({ id: 'b', name: 'B' })).library;
    expect(b.map((m) => m.id)).toEqual(['b', 'a']);
  });

  it('超过上限丢最旧的', () => {
    let library: BattleMapState[] = [];
    for (let i = 0; i < MAP_LIBRARY_LIMIT + 3; i += 1) {
      library = archiveMap(library, map({ id: `m${i}`, name: `M${i}` })).library;
    }
    expect(library).toHaveLength(MAP_LIBRARY_LIMIT);
    expect(library[0]?.id).toBe(`m${MAP_LIBRARY_LIMIT + 2}`);
    expect(library.some((m) => m.id === 'm0')).toBe(false);
  });
});

describe('mapFromLibrary', () => {
  it('按 id 取回', () => {
    const library = archiveMap([], map({ id: 'a', name: 'A' })).library;
    expect(mapFromLibrary(library, 'a')?.name).toBe('A');
  });

  it('取不到返回 undefined', () => {
    expect(mapFromLibrary([], 'nope')).toBeUndefined();
  });
});

describe('rebuildTokens', () => {
  it('按新图重摆 PC 与怪物，且不沿用旧坐标', () => {
    const target = map({ id: 'cave', name: '洞穴', grid: { cols: 10, rows: 6, ftPerCell: 5 } });
    const rebuilt = rebuildTokens(target, [{ id: 'm1' }, { id: 'm2' }], [{ id: 'g1' }]);
    expect(rebuilt.tokens).toHaveLength(3);
    // PC 在左、怪物在右
    const pc = tokenOf(rebuilt, 'pc:m1')!;
    const mon = tokenOf(rebuilt, 'mon:g1')!;
    expect(pc.cell.col).toBeLessThan(mon.cell.col);
    expect(pc.movedFt).toBe(0);
  });

  it('保留目标图的标记与 id/moduleId', () => {
    const target = map({
      id: 'cave',
      moduleId: 'lmop',
      pois: [{ id: 'p1', name: '入口', kind: 'entrance', cell: { col: 1, row: 1 }, acts: [] }],
    });
    const rebuilt = rebuildTokens(target, [{ id: 'm1' }], []);
    expect(rebuilt.id).toBe('cave');
    expect(rebuilt.moduleId).toBe('lmop');
    expect(rebuilt.pois).toHaveLength(1);
  });

  it('新棋盘尺寸生效（切到更大的图不会溢出）', () => {
    const target = map({ grid: { cols: 30, rows: 20, ftPerCell: 5 } });
    const rebuilt = rebuildTokens(target, [{ id: 'm1' }], [{ id: 'g1' }]);
    for (const t of rebuilt.tokens) {
      expect(t.cell.col).toBeLessThan(30);
      expect(t.cell.row).toBeLessThan(20);
    }
  });
});

describe('initiativeAdvanced（回合推进判定）', () => {
  it('轮次变化算推进', () => {
    expect(initiativeAdvanced({ round: 1, currentIdx: 0 }, { round: 2, currentIdx: 0 })).toBe(true);
  });

  it('当前行动者变化算推进', () => {
    expect(initiativeAdvanced({ round: 1, currentIdx: 0 }, { round: 1, currentIdx: 1 })).toBe(true);
  });

  it('没变化不算推进（改名字不该白送一次移动）', () => {
    expect(initiativeAdvanced({ round: 1, currentIdx: 0 }, { round: 1, currentIdx: 0 })).toBe(
      false,
    );
  });

  it('建立先攻表（原本没有）算推进：遭遇开始要重置移动力', () => {
    expect(initiativeAdvanced(undefined, { round: 1, currentIdx: 0 })).toBe(true);
    expect(initiativeAdvanced(null, { round: 1, currentIdx: 0 })).toBe(true);
  });

  it('清除先攻表不算推进（不该白送一次移动）', () => {
    expect(initiativeAdvanced({ round: 1, currentIdx: 0 }, null)).toBe(false);
    expect(initiativeAdvanced(null, null)).toBe(false);
  });
});
