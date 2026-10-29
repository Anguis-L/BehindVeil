import type { Cell } from '@behindveil/shared';

/**
 * 拖拽令牌的几何逻辑（M17 续作）。
 *
 * 与点击移动的区别：拖拽要处理「按下→移动→抬起」三态、抖动阈值、
 * 以及「拖到图外」的钳制。这些都在这里用纯函数表达，组件只负责事件绑定——
 * 否则像素换算的 bug 只能靠肉眼在浏览器里找。
 */

/** 拖动开始前的抖动阈值（像素）：小于它按「点击」处理，不触发移动 */
export const DRAG_THRESHOLD_PX = 6;

export interface DragPoint {
  x: number;
  y: number;
}

/** 是否已超过抖动阈值（用来区分点击与拖拽） */
export function exceededDragThreshold(start: DragPoint, current: DragPoint): boolean {
  return Math.hypot(current.x - start.x, current.y - start.y) >= DRAG_THRESHOLD_PX;
}

/** 把格子钳到地图范围内（拖到图外时给最近的合法格，而不是丢弃这次拖动） */
export function clampCell(cell: Cell, grid: { cols: number; rows: number }, size = 1): Cell {
  const maxCol = Math.max(0, grid.cols - size);
  const maxRow = Math.max(0, grid.rows - size);
  return {
    col: Math.min(Math.max(0, Math.trunc(cell.col)), maxCol),
    row: Math.min(Math.max(0, Math.trunc(cell.row)), maxRow),
  };
}

/** 像素位置 → 格子（拖拽落点用）：先按容器比例算，再钳进地图 */
export function dragCellAt(
  point: DragPoint,
  rect: { width: number; height: number },
  grid: { cols: number; rows: number },
  size = 1,
): Cell | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const raw = {
    col: Math.floor((point.x / rect.width) * grid.cols),
    row: Math.floor((point.y / rect.height) * grid.rows),
  };
  return clampCell(raw, grid, size);
}

/** 拖动中的实时位置（百分比）：跟随指针，用于渲染「拖影」 */
export function dragGhostStyle(
  point: DragPoint,
  rect: { width: number; height: number },
): { left: string; top: string } {
  const left = rect.width <= 0 ? 0 : (point.x / rect.width) * 100;
  const top = rect.height <= 0 ? 0 : (point.y / rect.height) * 100;
  return {
    left: `${Math.min(100, Math.max(0, left))}%`,
    top: `${Math.min(100, Math.max(0, top))}%`,
  };
}

/**
 * 拖拽是否允许。
 *
 * 规则与服务端的 map:move 权限保持一致：玩家只能拖自己的棋子，Host 可拖任意。
 * 这里提前判断是为了**不发无效请求**（服务端仍会再校验一次）。
 */
export function canDragToken(token: { mine: boolean }, isHost: boolean): boolean {
  return isHost || token.mine;
}
