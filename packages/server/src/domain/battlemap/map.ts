import {
  cellInBounds,
  cellsOverlap,
  distanceFt,
  type BattleMapState,
  type Cell,
  type Grid,
  type MapHazard,
  type MapPoi,
  type Monster,
  type TokenState,
} from '@behindveil/shared';
import { occupiedCells } from '../combat/area.js';
import { resetTokenTurn } from '../combat/action-economy.js';

/**
 * 战术地图域逻辑（M17）。
 *
 * 全部是**纯函数**：输入当前地图状态，输出新的地图状态或拒绝理由。
 * 路由/网关负责读写状态板与广播，这里不做 IO、不掷骰——掷骰由调用方
 * 用既有 CSPRNG 通道做（陷阱判定走 check 链路）。
 *
 * 边界（ADR-2026-10-28）：只到「格」这一级，不做格内偏移、不做寻路、
 * 不做视线遮挡。移动只校验三件事：出界、占位、移动预算。
 */

export const DEFAULT_SPEED_FT = 30;

/** 令牌 id 规范化：pc:<memberId> / mon:<monsterId> */
export function tokenIdOfPc(memberId: string): string {
  return `pc:${memberId}`;
}
export function tokenIdOfMonster(monsterId: string): string {
  return `mon:${monsterId}`;
}

export type MapMoveResult =
  | { ok: true; map: BattleMapState; token: TokenState; movedFt: number }
  | {
      ok: false;
      reason: 'token-not-found' | 'out-of-bounds' | 'occupied' | 'over-budget' | 'no-map';
      message: string;
    };

/** 在地图里找令牌 */
export function tokenOf(map: BattleMapState, tokenId: string): TokenState | undefined {
  return map.tokens.find((t) => t.id === tokenId);
}

/** 该格是否困难地形；老地图没有 `difficultCells` 字段时一律按普通格（回归口径） */
function isDifficultCell(map: BattleMapState, cell: Cell): boolean {
  return map.difficultCells?.some((c) => c.col === cell.col && c.row === cell.row) ?? false;
}

/**
 * 一次跳格的移动消耗（尺）。
 *
 * 困难地形口径（M22 / T-M22-04）：移动**进入**困难地形格时，该格按 2 倍尺数计入
 * 本步消耗。规则书原文是「每尺移动消耗 2 尺」，这里按格粒度近似。
 *
 * 只对**终点格**判断，是因为本项目移动是**一次跳格**、不做逐格路径模拟
 * （ADR-2026-10-28 明确排除寻路）：不知道实际走了哪条路线，就只能把中间格
 * 按普通格算、起点格不计费。跳 N 格 = (N-1) 个普通格 + 终点格（普通 1 倍 / 困难 2 倍）。
 */
function moveCostFt(map: BattleMapState, from: Cell, to: Cell): number {
  const ftPerCell = map.grid.ftPerCell;
  const cells = distanceFt(from, to, ftPerCell) / ftPerCell;
  // 原地不动：起点格不计费（否则站在困难地形上「不动」也要扣尺）
  if (cells <= 0) return 0;
  const destFactor = isDifficultCell(map, to) ? 2 : 1;
  return (cells - 1 + destFactor) * ftPerCell;
}

/**
 * 初始化地图：把 PC 与怪物摆到默认阵位。
 *
 * 默认阵位刻意可预测：PC 从左边缘竖排，怪物从右边缘竖排，双方相距一格以上——
 * 开局就有「两军对峙」的空间关系，Host/KP 不必手动摆一遍。
 */
export function initMap(input: {
  name: string;
  asset: string;
  grid: Grid;
  pcs: Array<{ id: string; speedFt?: number; size?: number }>;
  monsters: Array<{ id: string; speedFt?: number; size?: number }>;
  hazards?: MapHazard[];
  pois?: MapPoi[];
  playerVisible?: boolean;
}): BattleMapState {
  const { grid } = input;
  const tokens: TokenState[] = [];
  const pcCol = Math.min(1, grid.cols - 1);
  const monCol = Math.max(0, grid.cols - 2);

  /**
   * 摆一只棋子的第一个可用位置（先在本列往下找）。
   *
   * `size` 必须参与**两件事**（M25 / P1-9）——这是本函数原先的错：
   * - **落点**：写死了 `size: 1` ✗ ⇒ 新地图上的青龙/枭熊仍是 1 格；
   * - **占位判定**：原来只用一个 `used` 的「锚格」集合去重 ✗ ⇒ 两只 2×2 的怪会被摆在
   *   相邻两行而**互相压住**（footprint 重叠）✗。现在复用 `cellsOverlap`（与 `placeToken` 同一判据 ✓）。
   *
   * 本列放不下时（例如窄图上大怪的 2×2 挤不进那一列）**退到整图找第一个空位**，
   * 复用 `firstFreeCell` —— 否则会**静默不创建令牌**（那比「占 1 格」更糟：棋子直接不见了）。
   */
  const place = (id: string, startCol: number, speedFt: number | undefined, size: number): void => {
    const rowOf = (col: number, row: number): Cell => ({ col, row });
    for (let row = 0; row < grid.rows; row += 1) {
      const cell = rowOf(startCol, row);
      if (!cellInBounds(cell, grid, size)) break; // 整块必须界内（否则 placeToken 会拒绝）
      if (tokens.some((t) => cellsOverlap({ cell, size }, t))) continue;
      tokens.push({ id, cell, size, speedFt: speedFt ?? DEFAULT_SPEED_FT, movedFt: 0 });
      return;
    }
    const probe: BattleMapState = {
      name: input.name,
      asset: input.asset,
      grid,
      tokens,
      hazards: input.hazards ?? [],
      pois: input.pois ?? [],
      playerVisible: input.playerVisible ?? true,
    };
    const fallback = firstFreeCell(probe, 'right', size);
    if (
      cellInBounds(fallback, grid, size) &&
      !tokens.some((t) => cellsOverlap({ cell: fallback, size }, t))
    ) {
      tokens.push({
        id,
        cell: fallback,
        size,
        speedFt: speedFt ?? DEFAULT_SPEED_FT,
        movedFt: 0,
      });
    }
  };

  for (const pc of input.pcs) place(tokenIdOfPc(pc.id), pcCol, pc.speedFt, pc.size ?? 1);
  for (const mon of input.monsters)
    place(tokenIdOfMonster(mon.id), monCol, mon.speedFt, mon.size ?? 1);

  return {
    name: input.name,
    asset: input.asset,
    grid,
    tokens,
    hazards: input.hazards ?? [],
    pois: input.pois ?? [],
    playerVisible: input.playerVisible ?? true,
  };
}

/**
 * 移动令牌。
 *
 * 校验顺序刻意固定：先「有没有」再「能不能站」最后「够不够走」——
 * 这样错误信息对玩家最有用（先告诉他这只棋子不存在，而不是先报移动力不足）。
 *
 * `force` 只用于 Host 临场裁决（抬开规则），仍会校验出界与占位——
 * 让棋子叠在一起或飘到图外没有任何正当理由。
 */
export function moveToken(
  map: BattleMapState,
  tokenId: string,
  to: Cell,
  opts: { force?: boolean } = {},
): MapMoveResult {
  const token = tokenOf(map, tokenId);
  if (!token) {
    return { ok: false, reason: 'token-not-found', message: `地图上没有这个棋子：${tokenId}` };
  }
  if (!cellInBounds(to, map.grid, token.size)) {
    return { ok: false, reason: 'out-of-bounds', message: '目标格超出地图范围' };
  }
  const blocked = map.tokens.some(
    (t) => t.id !== tokenId && cellsOverlap({ cell: to, size: token.size }, t),
  );
  if (blocked) {
    return { ok: false, reason: 'occupied', message: '目标格已被其他棋子占据' };
  }

  // 本步消耗（M22 / T-M22-04）：进入困难地形格时该格按 2 倍计费。
  // 只对**终点格**判断——本项目移动是一次跳格、不做逐格路径模拟（ADR 已排除寻路），
  // 中间格按普通格算、起点格不计费（见 moveCostFt 的注释）。
  const ft = moveCostFt(map, token.cell, to);
  // 疾走加成（M20 / T-M20-06）：行动经济把额外移动力记在令牌的 `slots.dashBonusFt` 上，
  // 但这块逻辑从落地起就没被读过——「疾走」只消耗了动作，一步也没多走（实测）。
  // 老存档的令牌没有 slots 字段，缺省为 0，行为与改造前一致。
  const dashBonusFt = token.slots?.dashBonusFt ?? 0;
  const remaining = Math.max(0, token.speedFt + dashBonusFt - token.movedFt);
  const overBudget = ft > remaining;
  if (!opts.force && overBudget) {
    return {
      ok: false,
      reason: 'over-budget',
      message: `移动超预算：这一步 ${ft} 尺，本回合只剩 ${remaining} 尺`,
    };
  }

  const moved: TokenState = {
    ...token,
    cell: to,
    // force 越过预算 = Host 摆位，不是生物自己走过去的：不记已移动量。
    // 否则「摆到 PC 旁边」会把它的移动力扣光，KP 决策直接退化成「原地戒备」
    // （2026-10-29 实测：地精被摆到 15 格远后，候选只剩 hold）。
    movedFt: overBudget && opts.force === true ? 0 : token.movedFt + ft,
  };
  return {
    ok: true,
    map: { ...map, tokens: map.tokens.map((t) => (t.id === tokenId ? moved : t)) },
    token: moved,
    movedFt: ft,
  };
}

/** 放置/覆盖令牌位置（Host 摆位；不校验预算，仍校验范围与占位） */
export function placeToken(
  map: BattleMapState,
  tokenId: string,
  cell: Cell,
  opts: { size?: number; speedFt?: number } = {},
): MapMoveResult {
  const size = opts.size ?? tokenOf(map, tokenId)?.size ?? 1;
  if (!cellInBounds(cell, map.grid, size)) {
    return { ok: false, reason: 'out-of-bounds', message: '目标格超出地图范围' };
  }
  const blocked = map.tokens.some((t) => t.id !== tokenId && cellsOverlap({ cell, size }, t));
  if (blocked) {
    return { ok: false, reason: 'occupied', message: '目标格已被其他棋子占据' };
  }
  const existing = tokenOf(map, tokenId);
  const token: TokenState = {
    id: tokenId,
    cell,
    size,
    speedFt: opts.speedFt ?? existing?.speedFt ?? DEFAULT_SPEED_FT,
    movedFt: 0,
  };
  const tokens = existing
    ? map.tokens.map((t) => (t.id === tokenId ? token : t))
    : [...map.tokens, token];
  return { ok: true, map: { ...map, tokens }, token, movedFt: 0 };
}

/**
 * 从状态板同步令牌：新增角色补位、删除已离场的。
 *
 * ## `size` 必须跟着进来（M25 / P1-9）
 *
 * 体型在**卡 → 实例**这一段是通的（`domain/monster/library.ts` 拷了 `card.size`），
 * 但**实例 → 令牌**这一段曾经断在这里：本函数的怪物参数**根本收不下 `size`** ✗
 * ⇒ LMoP 的青龙/枭熊/食人魔/巨蜘蛛在板上**只占 1 格** ⇒ 距离与掩体全错。
 * 现在参数收 `size` 并交给 `placeToken`（它本来就支持 ✓）。
 *
 * ## ⚠️ 只对「新放桌」生效 —— **这是有意为之，不是漏做**
 *
 * 下面 `present.has(id) → continue` ⇒ **已存在的令牌一律不动** ✓。所以：
 * - **不做迁移**：本仓的既定不变量是「旧数据零迁移」✓；
 * - **且它天然合法**：`TokenSize` 的默认值就是 `1`（`shared/src/battlemap.ts`）⇒
 *   旧数据在新代码下**依然有效**，只是**显示如旧** ✓；
 * - Host 想把一只旧棋子纠正成 2×2 → **重新放一次**（可接受路径）✓。
 *
 * 别为此加迁移：那会破掉上面那条不变量，而旧数据本身并没有坏掉 ✓。
 */
export function syncTokens(
  map: BattleMapState,
  pcs: Array<{ id: string }>,
  monsters: Array<{ id: string; speedFt?: number; size?: number }>,
): BattleMapState {
  const want = new Set<string>([
    ...pcs.map((p) => tokenIdOfPc(p.id)),
    ...monsters.map((m) => tokenIdOfMonster(m.id)),
  ]);
  let next: BattleMapState = { ...map, tokens: map.tokens.filter((t) => want.has(t.id)) };
  const present = new Set(next.tokens.map((t) => t.id));
  for (const pc of pcs) {
    const id = tokenIdOfPc(pc.id);
    if (present.has(id)) continue;
    const placed = placeToken(next, id, firstFreeCell(next));
    if (placed.ok) next = placed.map;
  }
  for (const mon of monsters) {
    const id = tokenIdOfMonster(mon.id);
    if (present.has(id)) continue;
    const size = mon.size ?? 1;
    // 落点必须**按它的 size** 找（否则会给大怪选一个会压到相邻已占格的位置 ⇒ 见 firstFreeCell）
    const placed = placeToken(next, id, firstFreeCell(next, 'right', size), {
      size,
      ...(mon.speedFt !== undefined ? { speedFt: mon.speedFt } : {}),
    });
    if (placed.ok) next = placed.map;
  }
  return next;
}

/**
 * 找第一个空格（默认从左上，`right` 时从右上）。
 *
 * `size` 必须传：**占位判定与落点选择要用同一个 size 假设** ✓。
 * 此处曾硬编码 `size: 1` ✗ ⇒ 给一只 2×2 的龙找位置时只看**单格**是否被占
 * ⇒ 「占 4 格，但落点可能压到相邻已占格」的半修复。
 *
 * 另外**候选格必须整块在界内**：否则会在右/下边缘给大怪选中一个放不下的格子 ⇒
 * `placeToken` 判 `out-of-bounds` **拒绝** ⇒ **这只怪连令牌都不会有** ✗
 * （那比「占 1 格」更糟）。**这是修 size 时最容易引入的新回归**。
 *
 * 判据一律复用 `cellsOverlap` / `cellInBounds`，不新写一套 ✓。
 */
export function firstFreeCell(
  map: BattleMapState,
  from: 'left' | 'right' = 'left',
  size = 1,
): Cell {
  const cols = [...Array(map.grid.cols).keys()];
  const order = from === 'left' ? cols : cols.reverse();
  for (const col of order) {
    for (let row = 0; row < map.grid.rows; row += 1) {
      const cell = { col, row };
      if (!cellInBounds(cell, map.grid, size)) continue;
      if (!map.tokens.some((t) => cellsOverlap({ cell, size }, t))) return cell;
    }
  }
  return { col: 0, row: 0 };
}

/** 该格上的（未失效）危险物 */
export function hazardAt(map: BattleMapState, cell: Cell): MapHazard | undefined {
  return map.hazards.find((h) => !h.spent && h.cell.col === cell.col && h.cell.row === cell.row);
}

/** 标记陷阱已触发（一次性） */
export function spendHazard(map: BattleMapState, hazardId: string): BattleMapState {
  return {
    ...map,
    hazards: map.hazards.map((h) => (h.id === hazardId ? { ...h, spent: true } : h)),
  };
}

/** 揭示/隐藏危险（Host 控制玩家可见性） */
export function revealHazard(
  map: BattleMapState,
  hazardId: string,
  revealed = true,
): BattleMapState {
  return {
    ...map,
    hazards: map.hazards.map((h) => (h.id === hazardId ? { ...h, revealed } : h)),
  };
}

/** 新回合：清空所有令牌的已移动量**与动作槽**（M19：行动经济接入） */
export function resetMovement(map: BattleMapState): BattleMapState {
  return { ...map, tokens: map.tokens.map((t) => resetTokenTurn(t)) };
}

export interface DistanceInfo {
  tokenId: string;
  name: string;
  ft: number;
  band: string;
}

/**
 * 计算某令牌到其它所有令牌的距离（界面「距离读数」用）。
 *
 * 只给**活着的怪物与 PC** 的 id，名字由调用方补——本函数保持纯粹。
 */
export function distancesFrom(
  map: BattleMapState,
  tokenId: string,
): Array<{ tokenId: string; ft: number; squares: number }> {
  const from = tokenOf(map, tokenId);
  if (!from) return [];
  /**
   * 距离是**两块占地之间的最近格距**，不是两个锚格之间的距离（M25 / P1-9）。
   *
   * 为什么这对玩家可见：一只 2×2 的龙**锚格**在它的左上角 ⇒ 用锚格量会**偏大一格**，
   * 界面于是告诉你「够不着」，而其实够得着 ✗。LMoP 里有巨龙（远距离交战）⇒ 不是理论问题。
   * 判据复用 `occupiedCells`（`combat/area.ts`，与区域波及同一处）+ `distanceFt`，不新写几何 ✓。
   */
  const fromCells = occupiedCells(from);
  return map.tokens
    .filter((t) => t.id !== tokenId)
    .map((t) => {
      const ft = nearestFtBetween(fromCells, occupiedCells(t), map.grid.ftPerCell);
      return { tokenId: t.id, ft, squares: ft / map.grid.ftPerCell };
    })
    .sort((a, b) => a.ft - b.ft);
}

/** 两组格之间的**最近**格距（一方只有一格时退化为普通距离 ✓） */
function nearestFtBetween(a: Cell[], b: Cell[], ftPerCell: number): number {
  let best = Number.POSITIVE_INFINITY;
  for (const ca of a) {
    for (const cb of b) {
      const d = distanceFt(ca, cb, ftPerCell);
      if (d < best) best = d;
    }
  }
  return Number.isFinite(best) ? best : 0;
}

/** 玩家可见的危险物（未揭示的藏起来——但不能藏已触发的，否则「炸了却看不见」） */
export function visibleHazards(map: BattleMapState): MapHazard[] {
  return map.hazards.filter((h) => h.revealed || h.spent);
}

/** 把怪物卡的速度带进地图（缺省 30） */
export function monsterSpeed(monster: Monster): number {
  return monster.speedFt ?? DEFAULT_SPEED_FT;
}

// ---- 会话地图库（M17 续作：多地图切换）----

/** 地图库上限：再多也没有实战价值，还会把状态板撑大 */
export const MAP_LIBRARY_LIMIT = 10;

/** 给没有 id 的老地图补一个稳定 id（基于名字，冲突时加序号） */
export function ensureMapId(map: BattleMapState, existing: BattleMapState[] = []): string {
  if (map.id !== undefined && map.id !== '') return map.id;
  const base = map.name
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const prefix = base === '' ? 'map' : base;
  const taken = new Set(existing.map((m) => m.id).filter((id): id is string => id !== undefined));
  if (!taken.has(prefix)) return prefix;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${prefix}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${prefix}-${Date.now().toString(36).slice(-4)}`;
}

/**
 * 把当前地图归档进地图库。
 *
 * 去重按 id：同一张图反复切换只留最新版本（标记会更新）。超出上限时丢最旧的，
 * 保留最近的战场——Old 战场很少会再切回去。
 */
export function archiveMap(
  library: BattleMapState[],
  map: BattleMapState,
): { library: BattleMapState[]; archived: BattleMapState } {
  const id = ensureMapId(map, library);
  const archived: BattleMapState = { ...map, id };
  const rest = library.filter((m) => m.id !== id);
  return { library: [archived, ...rest].slice(0, MAP_LIBRARY_LIMIT), archived };
}

/** 从地图库取一张（切回用） */
export function mapFromLibrary(
  library: BattleMapState[],
  libraryId: string,
): BattleMapState | undefined {
  return library.find((m) => m.id === libraryId);
}

/**
 * 切图时重建棋子：新图沿用旧图的棋子集合，但位置重新分配。
 *
 * 刻意**不保留旧坐标**：换图（城镇 → 地城）本来就是重新布阵，硬套旧坐标
 * 会把棋子摆到墙里。移动量清零，等同于新遭遇开始。
 */
export function rebuildTokens(
  target: BattleMapState,
  pcs: Array<{ id: string }>,
  monsters: Array<{ id: string; speedFt?: number; size?: number }>,
): BattleMapState {
  const placed = initMap({
    name: target.name,
    asset: target.asset,
    grid: target.grid,
    pcs,
    monsters,
    hazards: target.hazards,
    pois: target.pois,
    playerVisible: target.playerVisible,
  });
  return {
    ...placed,
    ...(target.id !== undefined ? { id: target.id } : {}),
    ...(target.moduleId !== undefined ? { moduleId: target.moduleId } : {}),
  };
}

// ---- 回合推进（M17 续作）----

/**
 * 先攻表是否推进了（轮次或当前行动者变化）。
 *
 * 为什么需要：`resetMovement` 原本没有任何调用方——玩家移动一次后 `movedFt`
 * 永久保留，本回合剩余移动变 0，**下一回合也走不动**（只有 Host 能用 force 抬开）。
 * 实测发现于切图功能联调：`resetMovement` 只有测试在调用。
 *
 * 判定放在这里而不是网关里，是为了能被单测覆盖：先攻表是 Host 手改的，
 * 「改了什么算推进」必须有明确口径——只有 round 或 currentIdx 变化才算，
 * 改个名字/加个条目不该白送一次移动。
 */
export function initiativeAdvanced(
  current: { round: number; currentIdx: number } | null | undefined,
  next: { round: number; currentIdx: number } | null | undefined,
): boolean {
  // 没有新先攻表 = 没推进（清除先攻不该白送移动）
  if (next === undefined || next === null) return false;
  // 原本没有先攻表、现在建立了 = 遭遇开始，也算推进（否则第一回合走完就卡住）
  if (current === undefined || current === null) return true;
  return next.round !== current.round || next.currentIdx !== current.currentIdx;
}
