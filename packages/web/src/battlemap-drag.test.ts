import { describe, expect, it } from 'vitest';
import {
  DRAG_THRESHOLD_PX,
  canDragToken,
  clampCell,
  dragCellAt,
  dragGhostStyle,
  exceededDragThreshold,
} from './battlemap-drag.js';

/**
 * 拖拽令牌的几何与权限（M17 续作）。
 *
 * 拖拽最容易出的三类 bug：手抖被当成移动、拖到图外丢位置、拖了别人的棋子。
 * 逐条钉住。
 */

const GRID = { cols: 12, rows: 8 };

describe('exceededDragThreshold', () => {
  it('小幅抖动不算拖拽（按点击处理）', () => {
    expect(exceededDragThreshold({ x: 100, y: 100 }, { x: 102, y: 101 })).toBe(false);
  });

  it('超过阈值算拖拽', () => {
    expect(exceededDragThreshold({ x: 100, y: 100 }, { x: 110, y: 100 })).toBe(true);
  });

  it('斜向移动按直线距离算', () => {
    // 5,5 → 距离约 7.07 > 6
    expect(exceededDragThreshold({ x: 0, y: 0 }, { x: 5, y: 5 })).toBe(true);
  });

  it('阈值为 6px', () => {
    expect(DRAG_THRESHOLD_PX).toBe(6);
  });
});

describe('clampCell', () => {
  it('范围内的格子原样返回', () => {
    expect(clampCell({ col: 3, row: 4 }, GRID)).toEqual({ col: 3, row: 4 });
  });

  it('负数钳到 0', () => {
    expect(clampCell({ col: -2, row: -1 }, GRID)).toEqual({ col: 0, row: 0 });
  });

  it('超出右下钳到边界', () => {
    expect(clampCell({ col: 99, row: 99 }, GRID)).toEqual({ col: 11, row: 7 });
  });

  it('大令牌按尺寸留边（2×2 不能顶到最后一列）', () => {
    expect(clampCell({ col: 11, row: 7 }, GRID, 2)).toEqual({ col: 10, row: 6 });
  });

  it('小数坐标向下取整（不会产生半格）', () => {
    expect(clampCell({ col: 2.9, row: 1.2 }, GRID)).toEqual({ col: 2, row: 1 });
  });
});

describe('dragCellAt', () => {
  const rect = { width: 1200, height: 800 }; // 每格 100×100

  it('指针落在格内换算正确', () => {
    expect(dragCellAt({ x: 350, y: 250 }, rect, GRID)).toEqual({ col: 3, row: 2 });
  });

  it('拖到图外钳进边界（不丢这次拖动）', () => {
    expect(dragCellAt({ x: 5000, y: 5000 }, rect, GRID)).toEqual({ col: 11, row: 7 });
    expect(dragCellAt({ x: -50, y: -50 }, rect, GRID)).toEqual({ col: 0, row: 0 });
  });

  it('容器尺寸为 0 返回 null（避免除零）', () => {
    expect(dragCellAt({ x: 1, y: 1 }, { width: 0, height: 0 }, GRID)).toBeNull();
  });
});

describe('dragGhostStyle', () => {
  it('换算成百分比并钳在 0..100', () => {
    expect(dragGhostStyle({ x: 600, y: 400 }, { width: 1200, height: 800 })).toEqual({
      left: '50%',
      top: '50%',
    });
    expect(dragGhostStyle({ x: -100, y: 900 }, { width: 1200, height: 800 })).toEqual({
      left: '0%',
      top: '100%',
    });
  });
});

describe('canDragToken', () => {
  it('玩家只能拖自己的棋子', () => {
    expect(canDragToken({ mine: true }, false)).toBe(true);
    expect(canDragToken({ mine: false }, false)).toBe(false);
  });

  it('Host 可拖任意棋子', () => {
    expect(canDragToken({ mine: false }, true)).toBe(true);
  });
});
