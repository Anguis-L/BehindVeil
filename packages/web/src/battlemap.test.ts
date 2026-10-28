import { describe, expect, it } from 'vitest';
import type { BattleMapState } from '@behindveil/shared';
import {
  cellFromPoint,
  cellStyle,
  distanceList,
  gridBackground,
  mapImageUrl,
  mapVisibleToPlayer,
  movePreview,
  tokenViews,
  visibleHazardCells,
} from './battlemap.js';

/**
 * 地图界面几何与读数（M17 前端）。
 *
 * 换算错一位，玩家就会点到隔壁格——这类 bug 在界面上很难肉眼发现，
 * 所以像素/格的换算必须逐条钉住。
 */

const MAP: BattleMapState = {
  name: '特里博尔小径',
  asset: 'maps/road.webp',
  moduleId: 'lost-mine-of-phandelver-5e',
  grid: { cols: 12, rows: 8, ftPerCell: 5 },
  tokens: [
    { id: 'pc:m1', cell: { col: 0, row: 0 }, size: 1, speedFt: 30, movedFt: 0 },
    { id: 'pc:m2', cell: { col: 1, row: 0 }, size: 1, speedFt: 25, movedFt: 10 },
    { id: 'mon:g1', cell: { col: 10, row: 4 }, size: 1, speedFt: 30, movedFt: 0 },
  ],
  hazards: [
    {
      id: 'h1',
      name: '绊网',
      kind: 'trap',
      cell: { col: 5, row: 5 },
      revealed: false,
      spent: false,
    },
    {
      id: 'h2',
      name: '毒气',
      kind: 'hazard',
      cell: { col: 6, row: 5 },
      revealed: true,
      spent: false,
    },
    {
      id: 'h3',
      name: '旧陷阱',
      kind: 'trap',
      cell: { col: 7, row: 5 },
      revealed: false,
      spent: true,
    },
  ],
  pois: [{ id: 'p1', name: '石山旅店', kind: 'town', cell: { col: 3, row: 3 }, acts: [] }],
  playerVisible: true,
};

const BOARD = {
  pcs: {
    m1: { sheet: { playerName: '阿尔德里克', hp: { current: 20, max: 28 } } },
    m2: { sheet: { playerName: '莉亚', hp: { current: 0, max: 9 } } },
  },
  monsters: {
    g1: { name: '地精', hp: { current: 3, max: 7 } },
  },
};

describe('cellStyle', () => {
  it('12×8 网格：一格宽 1/12、高一格 1/8', () => {
    const s = cellStyle({ col: 3, row: 2 }, MAP.grid);
    expect(s.left).toBe(`${(3 * 100) / 12}%`);
    expect(s.top).toBe(`${(2 * 100) / 8}%`);
    expect(s.width).toBe(`${100 / 12}%`);
    expect(s.height).toBe(`${100 / 8}%`);
  });

  it('大型令牌按格数放大', () => {
    const s = cellStyle({ col: 0, row: 0 }, MAP.grid, 2);
    expect(s.width).toBe(`${200 / 12}%`);
  });
});

describe('cellFromPoint', () => {
  it('落在某格内部换算正确', () => {
    const rect = { width: 1200, height: 800 }; // 每格 100×100 px
    expect(cellFromPoint({ x: 10, y: 10 }, rect, MAP.grid)).toEqual({ col: 0, row: 0 });
    expect(cellFromPoint({ x: 350, y: 250 }, rect, MAP.grid)).toEqual({ col: 3, row: 2 });
  });

  it('格子右/下边界仍属该格（闭区间）', () => {
    const rect = { width: 1200, height: 800 };
    expect(cellFromPoint({ x: 99, y: 99 }, rect, MAP.grid)).toEqual({ col: 0, row: 0 });
  });

  it('超出地图返回 null（不产生越界坐标）', () => {
    const rect = { width: 1200, height: 800 };
    expect(cellFromPoint({ x: 1200, y: 10 }, rect, MAP.grid)).toBeNull();
    expect(cellFromPoint({ x: -1, y: 10 }, rect, MAP.grid)).toBeNull();
  });

  it('容器尺寸为 0 时返回 null（避免除零）', () => {
    expect(cellFromPoint({ x: 1, y: 1 }, { width: 0, height: 0 }, MAP.grid)).toBeNull();
  });
});

describe('mapImageUrl', () => {
  it('拼出模组资源地址', () => {
    expect(mapImageUrl(MAP)).toBe('/modules/lost-mine-of-phandelver-5e/assets/maps/road.webp');
  });

  it('缺 moduleId 时返回 null（不猜模组）', () => {
    expect(mapImageUrl({ ...MAP, moduleId: undefined })).toBeNull();
  });

  it('路径分段做编码（含空格/中文安全）', () => {
    const map = { ...MAP, asset: 'maps/Cragmaw Castle.webp' };
    expect(mapImageUrl(map)).toContain('Cragmaw%20Castle.webp');
  });
});

describe('gridBackground', () => {
  it('两条渐变 + 格子尺寸', () => {
    const bg = gridBackground(MAP.grid);
    expect(bg.backgroundImage).toContain('linear-gradient(to right');
    expect(bg.backgroundImage).toContain('linear-gradient(to bottom');
    expect(bg.backgroundSize).toBe(`${100 / 12}% ${100 / 8}%`);
  });
});

describe('movePreview', () => {
  it('同格为原地不动', () => {
    expect(movePreview({ col: 1, row: 1 }, { col: 1, row: 1 }, MAP.grid, 30).label).toBe(
      '原地不动',
    );
  });

  it('对角按一格算', () => {
    const p = movePreview({ col: 0, row: 0 }, { col: 3, row: 3 }, MAP.grid, 30);
    expect(p.ft).toBe(15);
    expect(p.ok).toBe(true);
    expect(p.band).toBe('中距');
  });

  it('超预算时给提示（服务端仍会拒）', () => {
    const p = movePreview({ col: 0, row: 0 }, { col: 10, row: 0 }, MAP.grid, 30);
    expect(p.ft).toBe(50);
    expect(p.ok).toBe(false);
    expect(p.label).toContain('超出剩余移动');
  });
});

describe('tokenViews', () => {
  it('PC 与怪物都带名字、血量比例与倒地标记', () => {
    const views = tokenViews(MAP, BOARD, 'm1');
    const fighter = views.find((v) => v.id === 'pc:m1');
    expect(fighter?.label).toBe('阿尔德里克');
    expect(fighter?.hpRatio).toBeCloseTo(20 / 28, 5);
    expect(fighter?.mine).toBe(true);

    const cleric = views.find((v) => v.id === 'pc:m2');
    expect(cleric?.down).toBe(true); // 0 血
    expect(cleric?.mine).toBe(false);

    const goblin = views.find((v) => v.id === 'mon:g1');
    expect(goblin?.isPc).toBe(false);
    expect(goblin?.hpRatio).toBeCloseTo(3 / 7, 5);
  });

  it('状态板缺数据时不崩（名字退回 id）', () => {
    const views = tokenViews(MAP, null, 'm1');
    expect(views.find((v) => v.id === 'pc:m1')?.label).toBe('m1');
    expect(views.find((v) => v.id === 'mon:g1')?.hpRatio).toBeNull();
  });
});

describe('distanceList', () => {
  it('按远近排序并给语义档位', () => {
    const list = distanceList(MAP, 'pc:m1', { 'pc:m2': '莉亚', 'mon:g1': '地精' });
    expect(list.map((d) => d.label)).toEqual(['莉亚', '地精']);
    expect(list[0]?.ft).toBe(5);
    expect(list[0]?.band).toBe('近身');
    expect(list[1]?.band).toBe('远距离');
  });

  it('未知令牌返回空', () => {
    expect(distanceList(MAP, 'pc:x', {})).toEqual([]);
  });
});

describe('visibleHazardCells', () => {
  it('Host 看到全部（含未揭示）', () => {
    expect(visibleHazardCells(MAP, true)).toHaveLength(3);
  });

  it('玩家只看到已揭示或已触发的', () => {
    const ids = visibleHazardCells(MAP, false).map((h) => h.id);
    expect(ids).toContain('h2'); // revealed
    expect(ids).toContain('h3'); // spent
    expect(ids).not.toContain('h1'); // 未揭示
  });
});

describe('mapVisibleToPlayer', () => {
  it('没有地图时双方都看不到', () => {
    expect(mapVisibleToPlayer(undefined, true)).toBe(false);
    expect(mapVisibleToPlayer(undefined, false)).toBe(false);
  });

  it('Host 总能看；玩家看 playerVisible', () => {
    expect(mapVisibleToPlayer(MAP, true)).toBe(true);
    expect(mapVisibleToPlayer(MAP, false)).toBe(true);
    expect(mapVisibleToPlayer({ ...MAP, playerVisible: false }, false)).toBe(false);
  });
});
