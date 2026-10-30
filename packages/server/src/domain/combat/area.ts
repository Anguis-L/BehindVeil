import {
  distanceFt,
  type AreaShape,
  type Cell,
  type Grid,
  type SpellArea,
  type TokenState,
} from '@behindveil/shared';

/**
 * 效应区域 → 方格地图的覆盖判定（M24）。
 *
 * ## 房规声明（必读）
 *
 * 规则书（`玩家手册2024/术语汇编/效应区域.htm`）定义了六种形状与源点规则，
 * 但**没有任何「效应区域如何覆盖格子」的换算条文**——已逐文件核对，见
 * `00.development/refs/施法规则摘录.md` §5.2 的「⚠未在文件中找到」。
 *
 * 本项目按 **ADR-2026-10-30 R1**：**格子中心落在效应区域内，即视为该格被覆盖。**
 *
 * 这是**房规**，不是规则书条文。所有面向玩家的提示与代码注释都必须标明。
 *
 * ## 规则书里确实有条文的部分（照抄，不改）
 *
 * - 源点是否属于区域：球状/柱状**包含**；锥/线/立方/光环**不包含**（除创造者选择包含）。
 *   由数据文件的 `area.originIncluded` 声明，本模块只读不推断。
 * - 距离口径沿用 `distanceFt`：**对角按一格算**（5e 简化口径，与地图移动一致）。
 * - 不做「源点到区域内某点是否被障碍物阻挡」判定：那需要视线，ADR-2026-10-28 已排除
 *   逐格视线与遮挡渲染。全掩体仍会挡住**直接瞄准**（`planAttack` 已实现），
 *   但不会挡住范围效应——这是有意的简化，写在这里以免被当成 bug。
 */

/** 一格的覆盖结果（供界面高亮与提示） */
export interface CoveredCell {
  cell: Cell;
  /** 该格到源点的尺数 */
  ft: number;
  /** 该格是否含被覆盖的令牌 */
  tokenIds: string[];
}

/** 区域判定的入参 */
export interface AreaInput {
  area: SpellArea;
  /** 源点格（球/立方/柱/锥/线的起源；光环以施法者所在格为源） */
  origin: Cell;
  /**
   * 方向（弧度，0 = 向右/东，顺时针为正——屏幕坐标 row 向下增长）。
   * 锥状/线状必须有；球/柱/立方/光环忽略。
   */
  directionRad?: number;
}

/**
 * 某格是否被效应区域覆盖。
 *
 * 判据按形状分（全部以「格中心」为被测点，距离用切比雪夫口径）：
 * - `sphere`：`距离 <= 半径`；源点格按 `originIncluded` 决定。
 * - `cylinder`：同球状（本项目不建模高度维，柱=平面圆）。
 * - `aura`：`距离 <= 扩散距离`；**无源点概念**，但同格距离 0 ≤ 半径，故按几何算覆盖。
 * - `cube`：`|dx| <= 边长/2` 且 `|dy| <= 边长/2`（切比雪夫方形）。
 * - `cone`：`距离 <= 长度` 且 `与方向夹角 <= 半张角`（半张角按规则书：锥在任意一点的
 *   截面直径等于该点到源点的距离 → 张角 = 2 × arctan(0.5) ≈ 53.13°，即半张角 ≈ 26.57°）。
 * - `line`：`到线段（沿方向、长 = ft）的距离 <= 半宽`。
 */
export function cellInArea(cell: Cell, input: AreaInput, ftPerCell: number): boolean {
  const { area, origin } = input;
  const dist = distanceFt(cell, origin, ftPerCell);
  const isOrigin = cell.col === origin.col && cell.row === origin.row;

  if (isOrigin && !area.originIncluded) return false;

  switch (area.shape) {
    case 'sphere':
    case 'cylinder':
    case 'aura':
      return dist <= area.ft;
    case 'cube': {
      // 立方以源点为中心（边长 ft）；格中心落在方形内即覆盖
      const half = Math.floor(area.ft / ftPerCell / 2);
      const dx = Math.abs(cell.col - origin.col);
      const dy = Math.abs(cell.row - origin.row);
      return dx <= half && dy <= half;
    }
    case 'cone':
      return inCone(cell, origin, area, input.directionRad, ftPerCell);
    case 'line':
      return inLine(cell, origin, area, input.directionRad, ftPerCell);
  }
}

/** 锥状：距离 ≤ 长度 且 与方向夹角 ≤ 半张角（张角由规则书「截面直径 = 距离」推得） */
function inCone(
  cell: Cell,
  origin: Cell,
  area: SpellArea,
  directionRad: number | undefined,
  ftPerCell: number,
): boolean {
  const dist = distanceFt(cell, origin, ftPerCell);
  if (dist > area.ft) return false;
  if (dist === 0) return false; // 源点本身按 originIncluded 处理，锥状默认不包含
  const dir = directionRad ?? 0;
  const dx = (cell.col - origin.col) * ftPerCell;
  const dy = (cell.row - origin.row) * ftPerCell;
  const angle = Math.atan2(dy, dx);
  // 角度差归一化到 [-π, π]
  let delta = angle - dir;
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  // 规则书：锥在 15 尺处宽 15 尺 → 半张角 = arctan(0.5) ≈ 26.565°
  const halfAngle = Math.atan(0.5);
  return Math.abs(delta) <= halfAngle;
}

/** 线状：到「沿方向的线段」的垂直距离 ≤ 半宽 */
function inLine(
  cell: Cell,
  origin: Cell,
  area: SpellArea,
  directionRad: number | undefined,
  ftPerCell: number,
): boolean {
  const dist = distanceFt(cell, origin, ftPerCell);
  if (dist > area.ft) return false;
  if (dist === 0) return false;
  const dir = directionRad ?? 0;
  const dx = (cell.col - origin.col) * ftPerCell;
  const dy = (cell.row - origin.row) * ftPerCell;
  // 投影长度（沿方向）与垂直偏移
  const along = dx * Math.cos(dir) + dy * Math.sin(dir);
  if (along < 0) return false;
  const perp = Math.abs(-dx * Math.sin(dir) + dy * Math.cos(dir));
  const halfWidth = Math.max(ftPerCell / 2, (area.widthFt ?? 5) / 2);
  return perp <= halfWidth;
}

/**
 * 找出效应区域覆盖的所有格（含其中的令牌）。
 *
 * 只遍历**源点周围可能覆盖的方框**，不扫全图——大地图上火球术不该是 O(地图格数)。
 * 半径上限由 `area.ft` 与形状决定（锥/线用长度，立方用对角线）。
 */
export function cellsInArea(input: AreaInput, grid: Grid): CoveredCell[] {
  const ftPerCell = grid.ftPerCell;
  const reachCells =
    Math.ceil(
      (input.area.shape === 'cube'
        ? Math.max(input.area.ft, (input.area.widthFt ?? 0) * 2)
        : Math.max(input.area.ft, input.area.widthFt ?? 0)) / ftPerCell,
    ) + 1;

  const out: CoveredCell[] = [];
  const { origin } = input;
  for (let row = origin.row - reachCells; row <= origin.row + reachCells; row += 1) {
    for (let col = origin.col - reachCells; col <= origin.col + reachCells; col += 1) {
      if (col < 0 || row < 0 || col >= grid.cols || row >= grid.rows) continue;
      const cell = { col, row };
      if (!cellInArea(cell, input, ftPerCell)) continue;
      out.push({
        cell,
        ft: distanceFt(cell, origin, ftPerCell),
        tokenIds: [],
      });
    }
  }
  return out;
}

/**
 * 效应区域命中的令牌。
 *
 * 令牌占多格（大型 2×2）：只要它占据的**任意一格**被覆盖，该令牌就算被覆盖
 * ——这是「格子中心落在区域内」判据的自然延伸，也与「区域覆盖生物」的直觉一致。
 */
export function tokensInArea(
  tokens: readonly TokenState[],
  input: AreaInput,
  grid: Grid,
): Array<{ token: TokenState; ft: number }> {
  const ftPerCell = grid.ftPerCell;
  const out: Array<{ token: TokenState; ft: number }> = [];
  for (const token of tokens) {
    const cells = occupiedCells(token);
    let hit = false;
    let best = Number.POSITIVE_INFINITY;
    for (const cell of cells) {
      if (cellInArea(cell, input, ftPerCell)) {
        hit = true;
        best = Math.min(best, distanceFt(cell, input.origin, ftPerCell));
      }
    }
    if (hit) out.push({ token, ft: best });
  }
  return out.sort((a, b) => a.ft - b.ft);
}

/** 令牌占据的格（size=1 只有一格；大型 2×2 展开成 4 格） */
export function occupiedCells(token: TokenState): Cell[] {
  const size = token.size ?? 1;
  if (size <= 1) return [token.cell];
  const cells: Cell[] = [];
  for (let dr = 0; dr < size; dr += 1) {
    for (let dc = 0; dc < size; dc += 1) {
      cells.push({ col: token.cell.col + dc, row: token.cell.row + dr });
    }
  }
  return cells;
}

/** 形状中文名（提示与界面用，避免两处各写一套） */
export const AREA_SHAPE_LABELS: Record<AreaShape, string> = {
  sphere: '球状',
  cone: '锥状',
  cube: '立方',
  cylinder: '柱状',
  line: '线状',
  aura: '光环',
};

/** 一句可读的区域描述（进系统提示） */
export function describeArea(area: SpellArea): string {
  const shape = AREA_SHAPE_LABELS[area.shape];
  if (area.shape === 'cube') return `${shape}（边长 ${area.ft} 尺）`;
  if (area.shape === 'line') {
    return `${shape}（长 ${area.ft} 尺${area.widthFt !== undefined ? `、宽 ${area.widthFt} 尺` : ''}）`;
  }
  return `${shape}（${area.ft} 尺半径）`;
}
