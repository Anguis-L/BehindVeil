import { COVER_KINDS, COVER_LABELS, distanceFt } from '@behindveil/shared';
import type { BattleMapState, Cell, CoverKind, TokenState } from '@behindveil/shared';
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

/**
 * 施法候选目标（M25 / P1-6）。
 *
 * 与 `attackCandidates` **同形**（同一个 `AttackCandidate`，距离与档位口径一致），
 * 但**不**复用它的过滤：那一条是「攻击」的语义（敌对且未倒下）。直接拿来当施法目标
 * 会有两个后果——祝福术这类增益只能对盟友施放、倒下的队友被排除（界面再也救不起来）。
 *
 * 这里只做「给定阵营与是否允许倒下，筛出可选令牌」这一层；**阵营、以及倒下该不该允许，
 * 由 `castTargetSideOf` / `castAllowsDowned`（shared，一处真源）决定**。
 *
 * 规则：
 * - `side='enemy'` → 敌对棋子（`isPc` 与施法者不同）；
 * - `side='ally'` → 同阵营棋子 **＋ 施法者自己**（祝福术对自己合法）；
 * - 自己**倒下时**不列入（倒地下无法施法）；其余棋子由 `allowDowned` 决定是否含倒下；
 * - 距离升序、同距离按名字（与 `attackCandidates` 完全一致，两条下拉的顺序不会打架）。
 */
export function castCandidates(
  tokens: readonly TokenView[],
  myTokenId: string,
  opts: { side: 'ally' | 'enemy'; allowDowned: boolean; ftPerCell?: number },
): AttackCandidate[] {
  const me = tokens.find((t) => t.id === myTokenId);
  if (me === undefined) return [];
  const cellFt = (opts.ftPerCell ?? 5) > 0 ? (opts.ftPerCell ?? 5) : 5;
  return tokens
    .filter((t) => {
      const sameSide = t.isPc === me.isPc;
      const isMe = t.id === me.id;
      if (opts.side === 'enemy') {
        // 自己与同阵营都不是敌人
        if (isMe || sameSide) return false;
        return opts.allowDowned || !t.down;
      }
      // ally：施法者自己（未倒下时）＋ 同阵营
      if (isMe) return !t.down;
      if (!sameSide) return false;
      return opts.allowDowned || !t.down;
    })
    .map((t) => {
      const ft = distanceFt(me.cell, t.cell, cellFt);
      return { id: t.id, label: t.label, ft, band: distanceBandOf(ft, cellFt) };
    })
    .sort((a, b) => a.ft - b.ft || a.label.localeCompare(b.label, 'zh-Hans-CN'));
}

/**
 * 施法侧的棋子盘点（给「没有可选目标」那句提示用）。
 *
 * 只说数量，不做判定：`allyTotal` = 同阵营**其他人**（不含施法者自己，因为自己是否
 * 可选由 `castCandidates` 按「有没有倒下」决定），`enemyAlive` = 敌对且未倒下。
 */
export function castCounts(
  tokens: readonly TokenView[],
  myTokenId: string,
): { allyTotal: number; enemyTotal: number; enemyAlive: number } {
  const me = tokens.find((t) => t.id === myTokenId);
  if (me === undefined) return { allyTotal: 0, enemyTotal: 0, enemyAlive: 0 };
  let allyTotal = 0;
  let enemyTotal = 0;
  let enemyAlive = 0;
  for (const t of tokens) {
    if (t.id === me.id) continue;
    if (t.isPc === me.isPc) {
      allyTotal += 1;
    } else {
      enemyTotal += 1;
      if (!t.down) enemyAlive += 1;
    }
  }
  return { allyTotal, enemyTotal, enemyAlive };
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

/**
 * 攻击被拒时的可读文案（P3-④）：把「动作已用」翻译成「该改什么」。
 *
 * 病史（2026-11-01 Lead 实测）：动作栏里曾有一个同名「攻击」按钮，点下去只扣动作、
 * 不掷骰；再去点右侧攻击面板的真按钮就被拒「本回合的动作已经用过了」——而提示
 * **没有告诉玩家攻击该走哪个入口**。动作栏那个假按钮已删除；这里补上文案：
 * 被拒「动作已用」**且场上有可攻击目标**时，指向正确入口，并说明这是标准动作、要等下回合。
 *
 * 不做任何规则计算：只按服务端回来的原文加一句人话；原文不含「动作已经用过了」就原样返回。
 */
export function attackRejectMessage(raw: string, options: { hasAttackTargets: boolean }): string {
  if (!raw.includes('动作已经用过了')) return raw;
  if (!options.hasAttackTargets) return raw;
  return `${raw}——攻击是标准动作，本回合不能再攻击；攻击请用右侧「攻击」面板（点「攻击」掷骰）。`;
}

// ---- 掩体与困难地形（T-M23-06b）：界面编辑用的不可变更新 ----
//
// 这两个字段（TokenState.cover、BattleMapState.difficultCells）服务端真的在读：
// planAttack 吃 cover（半掩体 +2 AC、四分之三 +5、全掩体不可瞄准），
// moveToken 按「进入困难地形格算 2 倍」计费。界面此前无法设置，实战里它们永远
// 是 undefined —— 等于规则写了但没人能用。这里只做「构造 patch.map」的纯变换，
// 一律**返回新对象**（状态板 patch 是整表替换语义，直接改原对象会污染本地缓存）。

/** 掩体下拉的一项（4 档 + 中文名，全部取自 shared，界面不另写一套词表） */
export interface CoverOption {
  kind: CoverKind;
  label: string;
}

/** 4 档掩体的选项表（顺序与 shared COVER_KINDS 一致） */
export const COVER_OPTIONS: CoverOption[] = COVER_KINDS.map((kind) => ({
  kind,
  label: COVER_LABELS[kind],
}));

/**
 * 设置某个令牌的掩体档位，返回**新的地图**（不改入参）。
 *
 * `cover === 'none'` 时删除该键而不是写 `'none'`：契约里 cover 是 optional，
 * 缺省即「无掩体」；写 undefined 会在 JSON 里消失，与存量地图的口径一致。
 * 找不到该令牌时原样返回同一个 map 引用（调用方据此判断「没变化」）。
 */
export function withTokenCover(
  map: BattleMapState,
  tokenId: string,
  cover: CoverKind,
): BattleMapState {
  const index = map.tokens.findIndex((t) => t.id === tokenId);
  if (index < 0) return map;
  const nextTokens = map.tokens.map((t, i): TokenState => {
    if (i !== index) return t;
    if (cover === 'none') {
      const rest: TokenState = { ...t };
      delete rest.cover;
      return rest;
    }
    return { ...t, cover };
  });
  return { ...map, tokens: nextTokens };
}

/** 两格是否是同一格（困难地形去重/查询的口径） */
export function sameCell(a: Cell, b: Cell): boolean {
  return a.col === b.col && a.row === b.row;
}

/** 该格是否困难地形（difficultCells 缺省 undefined = 没有困难地形） */
export function isDifficultCell(map: BattleMapState, cell: Cell): boolean {
  return (map.difficultCells ?? []).some((c) => sameCell(c, cell));
}

/**
 * 切换某格是否为困难地形，返回**新的地图**（不改入参）。
 *
 * 已有 → 删掉；没有 → 追加到末尾（**保序**：界面按顺序渲染标记，顺序变了
 * 只是抖动，但保留原顺序更好排查）。去重靠 `isDifficultCell` 判定，
 * 不会因为存量数据里已有重复而叠加。
 */
export function toggleDifficultCell(map: BattleMapState, cell: Cell): BattleMapState {
  const current = map.difficultCells ?? [];
  const exists = current.some((c) => sameCell(c, cell));
  const next = exists
    ? current.filter((c) => !sameCell(c, cell))
    : [...current, { col: cell.col, row: cell.row }];
  return { ...map, difficultCells: next };
}
