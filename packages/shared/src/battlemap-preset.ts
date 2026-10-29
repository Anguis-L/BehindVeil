import { z } from 'zod';
import { MapHazardSchema, MapPoiSchema } from './battlemap.js';

/**
 * 模组自带的地图预设（M17 续作）。
 *
 * 为什么需要：手动建图要录格数与地名，开团时没人愿意干这活。模组作者
 * 把「用哪张图、多少格」写好一次，Host 选一下就能开。
 *
 * **刻意不预置陷阱/地点的坐标**：坐标必须对着图摆，凭空写会摆错，
 * 摆错的陷阱比没有更糟。所以预设只给网格与底图，地点/陷阱由 Host 在界面
 * 上点着加（见 `map:add-mark`）。
 *
 * 文件位置：模组根目录 `battlemaps.json`（可选）。缺失即视为该模组没有预设，
 * 不影响装载，也不改 MODULE_API_VERSION。
 */

export const BattleMapPresetSchema = z.object({
  /** 预设 id（模组内唯一，建图时引用） */
  id: z.string().min(1).max(40),
  /** 显示名（如「鸦爪巢穴」） */
  name: z.string().min(1).max(60),
  /** 模组内资源相对路径（如 maps/Cragmaw Hideout.webp） */
  asset: z.string().min(1).max(200),
  cols: z.number().int().min(4).max(80),
  rows: z.number().int().min(4).max(60),
  ftPerCell: z.number().int().min(1).max(20).default(5),
  /** 地图用途说明（给 Host 挑图用，原创一句话） */
  hint: z.string().max(200).optional(),
  /** 可选：作者确定坐标时可直接带上（多数留空，由 Host 点加） */
  pois: z.array(MapPoiSchema).max(60).optional(),
  hazards: z.array(MapHazardSchema).max(80).optional(),
});
export type BattleMapPreset = z.infer<typeof BattleMapPresetSchema>;

export const BattleMapPresetFileSchema = z.object({
  version: z.number().int().positive().default(1),
  source: z.string().max(200).optional(),
  maps: z.array(BattleMapPresetSchema).max(40),
});
export type BattleMapPresetFile = z.infer<typeof BattleMapPresetFileSchema>;

/** 在地图上加一个标记（地点或陷阱）：Host 点格子录入 */
export const AddMapMarkSchema = z.object({
  kind: z.enum(['poi', 'hazard']),
  name: z.string().min(1).max(60),
  cell: z.object({ col: z.number().int().nonnegative(), row: z.number().int().nonnegative() }),
  /** hazard 专用：触发 DC / 豁免属性 / 伤害骰 */
  dc: z.number().int().min(1).max(30).optional(),
  saveAbility: z.enum(['str', 'dex', 'con', 'int', 'wis', 'cha']).optional(),
  damageExpr: z.string().max(40).optional(),
  /** hazard 专用：豁免成功时伤害是否减半（规则书多数陷阱） */
  halfOnSuccess: z.boolean().optional(),
  /** poi 专用：前往后的场景名与说明 */
  sceneName: z.string().max(60).optional(),
  hint: z.string().max(200).optional(),
});
export type AddMapMarkPayload = z.infer<typeof AddMapMarkSchema>;
