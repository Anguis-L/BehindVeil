import { distanceFt } from '@behindveil/shared';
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

// ---- 攻击（T-M23-06a）：目标候选与结果文案 ----

/** 可攻击的目标（界面下拉用） */
export interface AttackCandidate {
  id: string;
  label: string;
  /** 与攻击者的距离（尺） */
  ft: number;
  /** 距离档位（与距离列表同一口径：近身 / 中距 / 远距离） */
  band: string;
}

/**
 * 攻击候选：**敌对 + 未倒下**，按距离升序（同距离按名字稳定排序）。
 *
 * 「敌对」按阵营判：PC 的敌人是怪物，怪物的敌人是 PC（Host 也能拿怪物当攻击者）。
 * 距离复用共享包的 `distanceFt`（对角按一格算的 2024 简化口径），不另写一套。
 * 这里只是「谁能被选」，命中与否全由服务端裁决。
 */
export function attackCandidates(
  tokens: readonly TokenView[],
  myTokenId: string,
  ftPerCell = 5,
): AttackCandidate[] {
  const me = tokens.find((t) => t.id === myTokenId);
  if (me === undefined) return [];
  const cellFt = ftPerCell > 0 ? ftPerCell : 5;
  return tokens
    .filter((t) => t.id !== me.id && !t.down && t.isPc !== me.isPc)
    .map((t) => {
      const ft = distanceFt(me.cell, t.cell, cellFt);
      return { id: t.id, label: t.label, ft, band: distanceBandOf(ft, cellFt) };
    })
    .sort((a, b) => a.ft - b.ft || a.label.localeCompare(b.label, 'zh-Hans-CN'));
}

/** 距离档位（与 distanceList / movePreview 同一口径，避免界面出现两套说法） */
function distanceBandOf(ft: number, ftPerCell: number): string {
  if (ft <= ftPerCell) return '近身';
  return ft <= 30 ? '中距' : '远距离';
}

/** 攻击结算结果（与服务端 combat:attack ack 的 result 对齐） */
export interface AttackResultLike {
  hit: boolean;
  critical: boolean;
  effectiveAc: number;
  damage: number;
}

/** combat:attack 的 ack 形状（失败时只有 message，成功时带 result） */
export interface AttackAckLike {
  ok?: boolean;
  message?: string;
  result?: AttackResultLike;
}

/**
 * 攻击结果 → 一行中文。
 *
 * 四种分支：重击 / 命中 / 未命中 / 失败（message）。
 * **不在这里判定命中**——hit/critical/damage/effectiveAc 全部来自服务端，
 * 这里只做排版。未命中时服务端给 damage 通常为 0，统一显示成「伤害 0」。
 */
export function formatAttackResult(resp: AttackAckLike | null | undefined): string {
  if (resp === null || resp === undefined) return '攻击未返回结果';
  if (resp.ok === false) return resp.message ?? '攻击失败';
  const result = resp.result;
  if (result === undefined) return resp.message ?? '攻击已提交（未返回结算结果）';
  if (!result.hit) return `未命中 · 伤害 0 · AC ${result.effectiveAc}`;
  if (result.critical) return `重击 · 伤害 ${result.damage} · AC ${result.effectiveAc}`;
  return `命中 · 伤害 ${result.damage} · AC ${result.effectiveAc}`;
}
