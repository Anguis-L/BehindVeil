import { describe, expect, it } from 'vitest';
import type { Cell, Grid, SpellArea, TokenState } from '@behindveil/shared';
import { cellInArea, cellsInArea, tokensInArea, occupiedCells, describeArea } from './area.js';

/**
 * 效应区域覆盖判定（M24）。
 *
 * **房规声明**：规则书没有「效应区域如何覆盖格子」的条文，本项目按 ADR-2026-10-30 R1
 * 采用「格子中心落在区域内即覆盖」。本文件钉住这条房规的每个形状。
 */

const grid = (cols = 20, rows = 20, ftPerCell = 5): Grid => ({ cols, rows, ftPerCell });

const origin: Cell = { col: 10, row: 10 };

const sphere = (ft: number, originIncluded = true): SpellArea => ({
  shape: 'sphere',
  ft,
  originIncluded,
});

describe('球状', () => {
  it('半径内的格被覆盖，半径外不覆盖', () => {
    const area = sphere(20);
    // 20 尺 = 4 格（ftPerCell 5，切比雪夫口径）
    expect(cellInArea({ col: 14, row: 10 }, { area, origin }, 5)).toBe(true);
    expect(cellInArea({ col: 14, row: 14 }, { area, origin }, 5)).toBe(true);
    expect(cellInArea({ col: 15, row: 10 }, { area, origin }, 5)).toBe(false);
  });

  it('源点格按 originIncluded 决定（规则书：球状包含）', () => {
    expect(cellInArea(origin, { area: sphere(20, true), origin }, 5)).toBe(true);
    expect(cellInArea(origin, { area: sphere(20, false), origin }, 5)).toBe(false);
  });

  it('对角按一格算（与地图移动口径一致）', () => {
    // (13,13) 与源点差 3 格 = 15 尺，球半径 15 恰好覆盖
    expect(cellInArea({ col: 13, row: 13 }, { area: sphere(15), origin }, 5)).toBe(true);
    expect(cellInArea({ col: 14, row: 14 }, { area: sphere(15), origin }, 5)).toBe(false);
  });
});

describe('立方', () => {
  it('以源点为中心按切比雪夫方形覆盖', () => {
    const area: SpellArea = { shape: 'cube', ft: 15, originIncluded: false };
    // 边长 15 → half = floor(15/5/2) = 1，故 ±1 格
    expect(cellInArea({ col: 11, row: 11 }, { area, origin }, 5)).toBe(true);
    expect(cellInArea({ col: 12, row: 10 }, { area, origin }, 5)).toBe(false);
    // 源点不包含（规则书立方源点不包含）
    expect(cellInArea(origin, { area, origin }, 5)).toBe(false);
  });
});

describe('锥状', () => {
  const area: SpellArea = { shape: 'cone', ft: 15, originIncluded: false };

  it('沿方向张开：规则书「15 尺处宽 15 尺」→ 半张角 arctan(0.5)', () => {
    // 向右（0 弧度）正前方 3 格（15 尺）在锥内
    expect(cellInArea({ col: 13, row: 10 }, { area, origin, directionRad: 0 }, 5)).toBe(true);
    // 同一距离但偏离 3 格（夹角约 45°）超出 26.57° 半张角
    expect(cellInArea({ col: 13, row: 13 }, { area, origin, directionRad: 0 }, 5)).toBe(false);
  });

  it('超出长度不覆盖', () => {
    expect(cellInArea({ col: 14, row: 10 }, { area, origin, directionRad: 0 }, 5)).toBe(false);
  });

  it('反方向不覆盖', () => {
    expect(cellInArea({ col: 7, row: 10 }, { area, origin, directionRad: 0 }, 5)).toBe(false);
  });

  it('源点不包含', () => {
    expect(cellInArea(origin, { area, origin, directionRad: 0 }, 5)).toBe(false);
  });

  it('方向变化时覆盖随之旋转', () => {
    // 朝下（π/2）时，下方格在锥内、右方格不在
    expect(cellInArea({ col: 10, row: 13 }, { area, origin, directionRad: Math.PI / 2 }, 5)).toBe(
      true,
    );
    expect(cellInArea({ col: 13, row: 10 }, { area, origin, directionRad: Math.PI / 2 }, 5)).toBe(
      false,
    );
  });

  it('缺方向时按 0 弧度（向右）处理，不崩', () => {
    expect(cellInArea({ col: 13, row: 10 }, { area, origin }, 5)).toBe(true);
  });
});

describe('线状', () => {
  const area: SpellArea = { shape: 'line', ft: 30, widthFt: 5, originIncluded: false };

  it('沿方向的一条带', () => {
    expect(cellInArea({ col: 13, row: 10 }, { area, origin, directionRad: 0 }, 5)).toBe(true);
    // 偏离一格（5 尺）刚好在半宽 2.5 之外
    expect(cellInArea({ col: 13, row: 11 }, { area, origin, directionRad: 0 }, 5)).toBe(false);
  });

  it('超出长度不覆盖', () => {
    expect(cellInArea({ col: 17, row: 10 }, { area, origin, directionRad: 0 }, 5)).toBe(false);
  });

  it('反方向不覆盖', () => {
    expect(cellInArea({ col: 9, row: 10 }, { area, origin, directionRad: 0 }, 5)).toBe(false);
  });
});

describe('柱状与光环', () => {
  it('柱状按平面圆处理（不建模高度）', () => {
    const area: SpellArea = { shape: 'cylinder', ft: 10, originIncluded: true };
    expect(cellInArea({ col: 12, row: 10 }, { area, origin }, 5)).toBe(true);
    expect(cellInArea({ col: 13, row: 10 }, { area, origin }, 5)).toBe(false);
  });

  it('光环同格距离 0 ≤ 半径，按几何算覆盖', () => {
    const area: SpellArea = { shape: 'aura', ft: 10, originIncluded: false };
    // 源点按 originIncluded=false 排除
    expect(cellInArea(origin, { area, origin }, 5)).toBe(false);
    expect(cellInArea({ col: 12, row: 10 }, { area, origin }, 5)).toBe(true);
  });
});

describe('cellsInArea', () => {
  it('只扫源点附近，不扫全图', () => {
    const area = sphere(10);
    const covered = cellsInArea({ area, origin }, grid(60, 60));
    // 5e 口径对角按一格算（切比雪夫）：半径 10 尺 = 2 格 → 完整的 5×5 方形，共 25 格。
    // 这是规则书的距离口径，不是 bug——对角方向不会因为「看起来更远」而被排除。
    expect(covered.length).toBe(25);
    expect(covered.every((c) => c.ft <= 10)).toBe(true);
  });

  it('越界的格被裁掉（不产生地图外的格）', () => {
    const covered = cellsInArea({ area: sphere(20), origin: { col: 0, row: 0 } }, grid(10, 10));
    expect(covered.every((c) => c.cell.col >= 0 && c.cell.row >= 0)).toBe(true);
  });

  it('大区域在地图上被边界裁剪', () => {
    const covered = cellsInArea({ area: sphere(100), origin: { col: 1, row: 1 } }, grid(5, 5));
    expect(covered.length).toBe(25); // 整张 5×5 图都在半径内
  });
});

describe('tokensInArea', () => {
  const token = (id: string, col: number, row: number, size = 1): TokenState => ({
    id,
    cell: { col, row },
    size,
    speedFt: 30,
    movedFt: 0,
  });

  it('覆盖令牌，按距离升序', () => {
    const tokens = [token('a', 13, 10), token('b', 11, 10), token('c', 30, 30)];
    const hit = tokensInArea(tokens, { area: sphere(15), origin }, grid());
    expect(hit.map((h) => h.token.id)).toEqual(['b', 'a']);
    expect(hit[0]!.ft).toBe(5);
    expect(hit[1]!.ft).toBe(15);
  });

  it('大型令牌只要任意一格被覆盖就算覆盖', () => {
    // size=2 占 (12,12)(13,12)(12,13)(13,13)，源点 (10,10) 半径 15
    const big = token('big', 12, 12, 2);
    const hit = tokensInArea([big], { area: sphere(15), origin }, grid());
    expect(hit.length).toBe(1);
    expect(hit[0]!.ft).toBe(10); // 最近格 (12,12) 差 2 格 = 10 尺
  });

  it('半径外的令牌不命中', () => {
    const far = token('far', 16, 10);
    expect(tokensInArea([far], { area: sphere(20), origin }, grid())).toEqual([]);
  });
});

describe('occupiedCells', () => {
  it('size=1 只有一格', () => {
    expect(
      occupiedCells({ id: 'a', cell: { col: 2, row: 3 }, size: 1, speedFt: 30, movedFt: 0 }),
    ).toEqual([{ col: 2, row: 3 }]);
  });

  it('size=2 展开成 2×2', () => {
    expect(
      occupiedCells({ id: 'a', cell: { col: 2, row: 3 }, size: 2, speedFt: 30, movedFt: 0 }),
    ).toEqual([
      { col: 2, row: 3 },
      { col: 3, row: 3 },
      { col: 2, row: 4 },
      { col: 3, row: 4 },
    ]);
  });
});

describe('describeArea', () => {
  it('各形状给出可读描述', () => {
    expect(describeArea(sphere(20))).toBe('球状（20 尺半径）');
    expect(describeArea({ shape: 'cube', ft: 15, originIncluded: false })).toBe(
      '立方（边长 15 尺）',
    );
    expect(describeArea({ shape: 'line', ft: 30, widthFt: 5, originIncluded: false })).toBe(
      '线状（长 30 尺、宽 5 尺）',
    );
    expect(describeArea({ shape: 'line', ft: 30, originIncluded: false })).toBe('线状（长 30 尺）');
    expect(describeArea({ shape: 'cone', ft: 15, originIncluded: false })).toBe(
      '锥状（15 尺半径）',
    );
  });
});
