import { z } from 'zod';
import { COVER_KINDS, ConditionStateSchema, SpellEffectSchema } from './combat-rules.js';
import { TurnSlotsSchema } from './combat-actions.js';
import { ConcentrationStateSchema } from './spells.js';

/**
 * 战术地图契约（M17）。
 *
 * 边界（见 ADR-2026-10-28）：地图是**静态底图 + 方格 + 令牌 + 距离**，
 * 不做光照、视线遮挡、3D。位置与距离全部服务端权威——AI 只能声明意图，
 * 不能自己决定坐标。
 *
 * 坐标口径：`col`/`row` 从 0 开始，一格 = `ftPerCell` 尺（默认 5，即 2024 规则口径）。
 * 距离用**方格的对角线也按一格算**（5e 简化口径，不做 1.5 倍对角）。
 */

export const GridSchema = z.object({
  cols: z.number().int().min(1).max(200),
  rows: z.number().int().min(1).max(200),
  /** 一格多少尺；5 为 5e 标准 */
  ftPerCell: z.number().int().min(1).max(50).default(5),
});
export type Grid = z.infer<typeof GridSchema>;

/** 令牌在其所在格内的位置（只到格，不做格内偏移） */
export const CellSchema = z.object({
  col: z.number().int().nonnegative(),
  row: z.number().int().nonnegative(),
});
export type Cell = z.infer<typeof CellSchema>;

/** 令牌：PC 用 `pc:<memberId>`，怪物用 `mon:<monsterId>` */
export const TOKEN_PC_PREFIX = 'pc:';
export const TOKEN_MON_PREFIX = 'mon:';

export const TokenStateSchema = z.object({
  /** 与状态板的 key 同源：pc 用 memberId、mon 用怪物实例 id */
  id: z.string().min(1).max(80),
  cell: CellSchema,
  /** 占几格（大型生物 2×2），缺省 1 */
  size: z.number().int().min(1).max(4).default(1),
  /** 本回合剩余可移动尺数（服务端记账；缺省等于速度） */
  speedFt: z.number().int().min(0).max(200).default(30),
  /** 本回合已移动尺数 */
  movedFt: z.number().int().min(0).default(0),
  /**
   * 行动经济（M19 续作）：动作/附赠/反应/疾走/撤离/回避。
   * 全部可选并带默认——v3 存量地图没有这些字段，读回时补默认即可。
   */
  slots: TurnSlotsSchema.optional(),
  /** 伤害抗性（PC 走角色卡，怪物走怪物卡；这里只给令牌级覆盖用，缺省不覆盖） */
  conditions: z.array(ConditionStateSchema).max(20).optional(),
  /**
   * **怪物身上的法术效果**（P2-12）：`bane`（灾祸术）这类「挂在**敌人**身上」的持续效果。
   *
   * 与状态同一口径（见 `condition-source.ts` 的模块注释）：PC 的数值权威在状态板
   * （`board.pcs[key].spellEffects`），**怪物没有角色卡**，所以只能挂在它的令牌上。
   * 读写**唯一入口**是 `condition-source.ts` 的 `spellEffectsOf` / `withSpellEffects`——
   * 不要手写 `pc:` / `mon:` 前缀判断（历史上正是那样漏掉了状态）。
   * 刻意**不加 default**：老存档没有这个字段，读回 `undefined` 即「没有效果」，行为不变。
   */
  spellEffects: z.array(SpellEffectSchema).max(20).optional(),
  /**
   * 该令牌当前所处的掩体档位（T-M20-12），由 Host 在界面上设置，缺失=无掩体。
   * 刻意**不加 default**：老存档没有这个字段，读回 undefined 即可，行为与改造前一致。
   */
  cover: z.enum(COVER_KINDS).optional(),
  /**
   * 正在维持的专注（M24）。
   *
   * 规则书：同时只能维持一个；受伤需体质豁免 DC = max(10, floor(伤害/2))（上限 30）；
   * 失能或死亡立即终止。挂在令牌而非角色卡——专注是战斗态，会随伤害/失能/换图失效。
   *
   * 刻意**不加 default**：老令牌没有该字段即「未专注」，行为与改造前一致。
   */
  concentration: ConcentrationStateSchema.optional(),
});
export type TokenState = z.infer<typeof TokenStateSchema>;

/** 陷阱/危险：格子级 */
export const HAZARD_KINDS = ['trap', 'hazard', 'secret'] as const;
export type HazardKind = (typeof HAZARD_KINDS)[number];

export const MapHazardSchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().min(1).max(60),
  kind: z.enum(HAZARD_KINDS).default('trap'),
  cell: CellSchema,
  /** 踩到时的察觉/豁免 DC（缺省则只叙事不掷骰） */
  dc: z.number().int().min(1).max(30).optional(),
  /** 触发时要求哪种豁免（2024：力量/敏捷/体质/智力/感知/魅力） */
  saveAbility: z.enum(['str', 'dex', 'con', 'int', 'wis', 'cha']).optional(),
  /** 失败时的伤害骰式（服务端掷） */
  damageExpr: z.string().max(40).optional(),
  /**
   * 豁免成功时伤害减半（规则书多数陷阱：失败全额、成功半伤，向下取整）。
   * 缺省/undefined = 成功则完全躲开（保持既有陷阱行为不变）。
   */
  halfOnSuccess: z.boolean().optional(),
  /** 是否已对玩家揭示（Host 控制；未揭示时玩家端不显示） */
  revealed: z.boolean().default(false),
  /** 一次性陷阱：触发后失效 */
  spent: z.boolean().default(false),
});
export type MapHazard = z.infer<typeof MapHazardSchema>;

/** 兴趣点：城镇里的地点、地城入口、可交互对象 */
export const POI_KINDS = ['town', 'location', 'entrance', 'object'] as const;
export type PoiKind = (typeof POI_KINDS)[number];

export const MapPoiSchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().min(1).max(60),
  kind: z.enum(POI_KINDS).default('location'),
  cell: CellSchema,
  /** 点击前往后要切换到的场景名（缺省用 name） */
  sceneName: z.string().max(60).optional(),
  /** 该地点关联的世界书幕/节点（复用 extensions.acts 的召回轴） */
  acts: z.array(z.string().max(64)).max(20).default([]),
  /** 一句话说明（原创，展示用） */
  hint: z.string().max(200).optional(),
});
export type MapPoi = z.infer<typeof MapPoiSchema>;

/**
 * 地图状态（跟着状态板走）。
 *
 * `asset` 是模组包 assets 目录内的相对路径（如 `maps/Cragmaw Castle.webp`），
 * 通过既有 `GET /modules/:id/assets/*` 路由取图——不新开静态文件通道。
 */
export const BattleMapStateSchema = z.object({
  /**
   * 地图 id（M17 续作）：用于「多地图切换」时把地图存进会话地图库并去重。
   * 早期地图没有这个字段，切换时会补发一个。
   */
  id: z.string().min(1).max(40).optional(),
  /** 地图显示名 */
  name: z.string().min(1).max(80),
  /** 模组内资源相对路径 */
  asset: z.string().min(1).max(200),
  /**
   * 该地图属于哪个模组（服务端建图时按会话 moduleRef 填）。
   * 前端据此拼 GET /modules/:id/assets/* 的地址——地图不新开静态通道。
   */
  moduleId: z.string().min(1).max(80).optional(),
  grid: GridSchema,
  tokens: z.array(TokenStateSchema).default([]),
  hazards: z.array(MapHazardSchema).default([]),
  pois: z.array(MapPoiSchema).default([]),
  /**
   * 困难地形格（M22 / T-M22-04）。
   *
   * 一致性口径：移动**进入**困难地形格时，该格按 2 倍尺数计入本步消耗；
   * 规则书写的是「每尺移动消耗 2 尺」，本项目按格粒度近似（ADR 已排除寻路，
   * 一次移动是跳格而不是逐格行走，只能对终点格判断）。
   *
   * 刻意**不用** `.default([])`：老存档读回 `undefined` 就表示「没有困难地形」，
   * 与空数组等价；加了 default 会在每次读盘时给存量地图凭空塞进一个字段，
   * 与 `monsters`、先攻看板等字段的兼容口径也不一致。
   */
  difficultCells: z.array(CellSchema).max(200).optional(),
  /** 当前是否对玩家可见（KP 可在战斗外关掉） */
  playerVisible: z.boolean().default(true),
});
export type BattleMapState = z.infer<typeof BattleMapStateSchema>;

/** 移动请求（玩家点格子 / Host 挪怪物） */
export const MoveTokenSchema = z.object({
  tokenId: z.string().min(1).max(80),
  to: CellSchema,
  /** Host 可越过移动预算（临场裁决） */
  force: z.boolean().optional(),
  /**
   * 撤离（Disengage，M17）：本次移动不触发借机攻击。
   * 5e 里这是一个动作；这里不追踪动作经济，由玩家声明、服务端按声明处理。
   */
  disengage: z.boolean().optional(),
});
export type MoveTokenPayload = z.infer<typeof MoveTokenSchema>;

// ---- 距离口径（纯函数，前后端共用，保证同一套算法） ----

/** 两格之间的尺数（对角按一格算，2024 简化口径） */
export function distanceFt(a: Cell, b: Cell, ftPerCell = 5): number {
  const dx = Math.abs(a.col - b.col);
  const dy = Math.abs(a.row - b.row);
  return Math.max(dx, dy) * ftPerCell;
}

/** 距离语义分档：同格/近身、5–10 尺近、15–30 尺中、>30 尺远 */
export const DISTANCE_BANDS = [
  { key: 'melee', label: '近身', maxFt: 5 },
  { key: 'near', label: '近', maxFt: 10 },
  { key: 'mid', label: '中', maxFt: 30 },
  { key: 'far', label: '远', maxFt: Number.POSITIVE_INFINITY },
] as const;

export function distanceBand(ft: number): {
  key: 'melee' | 'near' | 'mid' | 'far';
  label: string;
} {
  for (const band of DISTANCE_BANDS) {
    if (ft <= band.maxFt) return { key: band.key, label: band.label };
  }
  return { key: 'far', label: '远' };
}

/** 该格是否在地图内（令牌尺寸也纳入判断，避免大怪半个身子出图） */
export function cellInBounds(cell: Cell, grid: Grid, size = 1): boolean {
  return (
    cell.col >= 0 &&
    cell.row >= 0 &&
    cell.col + size - 1 < grid.cols &&
    cell.row + size - 1 < grid.rows
  );
}

/** 两个令牌占据的方格是否重叠（同格或尺寸交叉都算） */
export function cellsOverlap(
  a: { cell: Cell; size: number },
  b: { cell: Cell; size: number },
): boolean {
  return (
    a.cell.col < b.cell.col + b.size &&
    b.cell.col < a.cell.col + a.size &&
    a.cell.row < b.cell.row + b.size &&
    b.cell.row < a.cell.row + a.size
  );
}
