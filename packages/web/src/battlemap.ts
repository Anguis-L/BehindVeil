import type { BattleMapState, Cell } from '@behindveil/shared';
import { assetUrl } from './module-gallery.js';

/**
 * 战术地图的界面几何与读数（M17 前端）。
 *
 * 按 web 包约定：可测逻辑放 .ts，组件只负责渲染。这里做的事都是「把格坐标
 * 换算成像素百分比」以及「把点击位置换算回格子」——这类换算错一位，玩家就会
 * 点到隔壁格，是最容易出错又最难肉眼发现的地方，所以必须被单测覆盖。
 */

/** 格子 → 百分比样式（令牌/标记定位用） */
export function cellStyle(
  cell: Cell,
  grid: { cols: number; rows: number },
  size = 1,
): { left: string; top: string; width: string; height: string } {
  const w = 100 / grid.cols;
  const h = 100 / grid.rows;
  return {
    left: `${cell.col * w}%`,
    top: `${cell.row * h}%`,
    width: `${w * size}%`,
    height: `${h * size}%`,
  };
}

/** 点击位置（相对容器像素）→ 格子；超出边界返回 null */
export function cellFromPoint(
  point: { x: number; y: number },
  rect: { width: number; height: number },
  grid: { cols: number; rows: number },
): Cell | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const col = Math.floor((point.x / rect.width) * grid.cols);
  const row = Math.floor((point.y / rect.height) * grid.rows);
  if (col < 0 || row < 0 || col >= grid.cols || row >= grid.rows) return null;
  return { col, row };
}

/** 地图底图地址；缺少 moduleId 时返回 null（不猜模组） */
export function mapImageUrl(map: BattleMapState): string | null {
  if (map.moduleId === undefined || map.moduleId === '') return null;
  return assetUrl(map.moduleId, map.asset);
}

/** 网格线（背景渐变）——用 CSS 变量拼，避免每格渲染一个 DOM 节点 */
export function gridBackground(
  grid: { cols: number; rows: number },
  color = 'rgba(0,0,0,0.12)',
): { backgroundImage: string; backgroundSize: string } {
  const w = 100 / grid.cols;
  const h = 100 / grid.rows;
  return {
    backgroundImage: `linear-gradient(to right, ${color} 1px, transparent 1px), linear-gradient(to bottom, ${color} 1px, transparent 1px)`,
    backgroundSize: `${w}% ${h}%`,
  };
}

/** 令牌是否需要提示「移动力不足」（界面提前给反馈，服务端仍是最终裁决） */
export function movePreview(
  from: Cell,
  to: Cell,
  grid: { ftPerCell: number },
  remainFt: number,
): { ft: number; ok: boolean; band: string; label: string } {
  const ft = Math.max(Math.abs(from.col - to.col), Math.abs(from.row - to.row)) * grid.ftPerCell;
  const ok = ft <= remainFt;
  const band = ft <= grid.ftPerCell ? '近身' : ft <= 30 ? '中距' : '远距离';
  const label = ft === 0 ? '原地不动' : `${ft} 尺 · ${band}${ok ? '' : '（超出剩余移动）'}`;
  return { ft, ok, band, label };
}

export interface TokenView {
  id: string;
  /** 显示名 */
  label: string;
  isPc: boolean;
  cell: Cell;
  size: number;
  /** 血量比例 0..1（怪物用；PC 由状态板另给） */
  hpRatio: number | null;
  /** 是否已倒下（0 血） */
  down: boolean;
  /** 是否是自己能操作的棋子 */
  mine: boolean;
}

/** 把地图状态 + 状态板拼成渲染用的令牌列表 */
export function tokenViews(
  map: BattleMapState,
  board: { pcs?: Record<string, unknown>; monsters?: Record<string, unknown> } | null,
  selfMemberId: string,
): TokenView[] {
  const pcs = (board?.pcs ?? {}) as Record<
    string,
    { sheet?: { playerName?: string; hp?: { current: number; max: number } } }
  >;
  const mons = (board?.monsters ?? {}) as Record<
    string,
    { name?: string; hp?: { current: number; max: number } }
  >;
  return map.tokens.map((token) => {
    if (token.id.startsWith('pc:')) {
      const key = token.id.slice('pc:'.length);
      const sheet = pcs[key]?.sheet;
      const hp = sheet?.hp;
      return {
        id: token.id,
        label: sheet?.playerName ?? key,
        isPc: true,
        cell: token.cell,
        size: token.size,
        hpRatio: hp && hp.max > 0 ? hp.current / hp.max : null,
        down: hp !== undefined && hp.current <= 0,
        mine: key === selfMemberId,
      };
    }
    const monId = token.id.slice('mon:'.length);
    const mon = mons[monId];
    const hp = mon?.hp;
    return {
      id: token.id,
      label: mon?.name ?? monId,
      isPc: false,
      cell: token.cell,
      size: token.size,
      hpRatio: hp && hp.max > 0 ? hp.current / hp.max : null,
      down: hp !== undefined && hp.current <= 0,
      mine: false,
    };
  });
}

/** 从某令牌到其它所有令牌的距离读数（界面右侧列表） */
export function distanceList(
  map: BattleMapState,
  tokenId: string,
  names: Record<string, string>,
): Array<{ id: string; label: string; ft: number; band: string }> {
  const from = map.tokens.find((t) => t.id === tokenId);
  if (!from) return [];
  return map.tokens
    .filter((t) => t.id !== tokenId)
    .map((t) => {
      const ft =
        Math.max(Math.abs(from.cell.col - t.cell.col), Math.abs(from.cell.row - t.cell.row)) *
        map.grid.ftPerCell;
      return {
        id: t.id,
        label: names[t.id] ?? t.id,
        ft,
        band: ft <= map.grid.ftPerCell ? '近身' : ft <= 30 ? '中距' : '远距离',
      };
    })
    .sort((a, b) => a.ft - b.ft);
}

/** 玩家可见的危险格（未揭示且未触发的不显示） */
export function visibleHazardCells(
  map: BattleMapState,
  isHost: boolean,
): Array<{ id: string; name: string; cell: Cell; revealed: boolean; spent: boolean }> {
  return map.hazards
    .filter((h) => isHost || h.revealed || h.spent)
    .map((h) => ({
      id: h.id,
      name: h.name,
      cell: h.cell,
      revealed: h.revealed,
      spent: h.spent,
    }));
}

/** 地图是否能给玩家看 */
export function mapVisibleToPlayer(map: BattleMapState | undefined, isHost: boolean): boolean {
  if (map === undefined) return false;
  return isHost || map.playerVisible;
}
