import { z } from 'zod';

/**
 * 遭遇构建契约（M19 续作）。
 *
 * 依据 5e 2024《城主指南》「战斗遭遇」：
 * 1. 选难度（低 / 中等 / 高）
 * 2. 查「人均经验值预算表」× 小队人数 = 这场遭遇的 XP 预算
 * 3. 花费预算：每个生物有 XP 价值，花到不超过预算为止
 *
 * 只存**数字与枚举**，不搬规则书散文（项目红线）。表来自中文整合本，
 * 与《怪物图鉴 2025》「数据卡的组成部分」的挑战等级→XP 表配套使用。
 */

export const ENCOUNTER_DIFFICULTIES = ['low', 'moderate', 'high'] as const;
export type EncounterDifficulty = (typeof ENCOUNTER_DIFFICULTIES)[number];

export const ENCOUNTER_DIFFICULTY_LABELS: Record<EncounterDifficulty, string> = {
  low: '低难度',
  moderate: '中等难度',
  high: '高难度',
};

/**
 * 人均经验值预算表（城主指南 2024「战斗遭遇」）。
 * 下标 0 对应 1 级，下标 19 对应 20 级。
 */
export const XP_BUDGET_PER_CHARACTER: ReadonlyArray<{
  level: number;
  low: number;
  moderate: number;
  high: number;
}> = [
  { level: 1, low: 50, moderate: 75, high: 100 },
  { level: 2, low: 100, moderate: 150, high: 200 },
  { level: 3, low: 150, moderate: 225, high: 400 },
  { level: 4, low: 250, moderate: 375, high: 500 },
  { level: 5, low: 500, moderate: 750, high: 1100 },
  { level: 6, low: 600, moderate: 1000, high: 1400 },
  { level: 7, low: 750, moderate: 1300, high: 1700 },
  { level: 8, low: 1000, moderate: 1700, high: 2100 },
  { level: 9, low: 1300, moderate: 2000, high: 2600 },
  { level: 10, low: 1600, moderate: 2300, high: 3100 },
  { level: 11, low: 1900, moderate: 2900, high: 4100 },
  { level: 12, low: 2200, moderate: 3700, high: 4700 },
  { level: 13, low: 2600, moderate: 4200, high: 5400 },
  { level: 14, low: 2900, moderate: 4900, high: 6200 },
  { level: 15, low: 3300, moderate: 5400, high: 7800 },
  { level: 16, low: 3800, moderate: 6100, high: 9800 },
  { level: 17, low: 4500, moderate: 7200, high: 11700 },
  { level: 18, low: 5000, moderate: 8700, high: 14200 },
  { level: 19, low: 5500, moderate: 10700, high: 17200 },
  { level: 20, low: 6400, moderate: 13200, high: 22000 },
];

/** 挑战等级 → 经验值（怪物图鉴 2025「数据卡的组成部分」）。CR 0 有 0 与 10 两档，取 10 */
export const CR_XP: Readonly<Record<string, number>> = {
  '0': 10,
  '1/8': 25,
  '1/4': 50,
  '1/2': 100,
  '1': 200,
  '2': 450,
  '3': 700,
  '4': 1100,
  '5': 1800,
  '6': 2300,
  '7': 2900,
  '8': 3900,
  '9': 5000,
  '10': 5900,
  '11': 7200,
  '12': 8400,
  '13': 10000,
  '14': 11500,
  '15': 13000,
  '16': 15000,
  '17': 18000,
  '18': 20000,
  '19': 22000,
  '20': 25000,
  '21': 33000,
  '22': 41000,
  '23': 50000,
  '24': 62000,
  '25': 75000,
  '26': 90000,
  '27': 105000,
  '28': 120000,
  '29': 135000,
  '30': 155000,
};

/** 某等级的单人预算；等级夹在 1–20 */
export function xpBudgetPerCharacter(level: number, difficulty: EncounterDifficulty): number {
  const lv = Math.max(1, Math.min(20, Math.trunc(level)));
  const row = XP_BUDGET_PER_CHARACTER[lv - 1];
  if (row === undefined) return 0;
  return row[difficulty];
}

/** 整队预算 = 人均预算 × 人数（城主指南「用表中的数字乘以小队中的角色数」） */
export function xpBudget(levels: readonly number[], difficulty: EncounterDifficulty): number {
  return levels.reduce((sum, lv) => sum + xpBudgetPerCharacter(lv, difficulty), 0);
}

/** 挑战等级字符串 → XP；无法识别返回 null（不猜） */
export function xpForCr(cr: string): number | null {
  const key = cr.trim();
  const hit = CR_XP[key];
  return hit === undefined ? null : hit;
}

/** 遭遇评估入参 */
export const EncounterInputSchema = z.object({
  /** 小队等级（每人一条；缺省按同等级处理） */
  partyLevels: z.array(z.number().int().min(1).max(20)).min(1).max(8),
  /** 目标难度 */
  difficulty: z.enum(ENCOUNTER_DIFFICULTIES),
  /** 遭遇里的怪物（挑战等级字符串 + 数量） */
  monsters: z
    .array(
      z.object({
        cr: z.string().min(1).max(6),
        count: z.number().int().min(1).max(50),
        name: z.string().max(60).optional(),
      }),
    )
    .max(30),
});
export type EncounterInput = z.infer<typeof EncounterInputSchema>;

export const EncounterAssessmentSchema = z.object({
  budget: z.number().int().min(0),
  spent: z.number().int().min(0),
  remaining: z.number().int(),
  /** 实际花费 / 预算；预算为 0 时为 null */
  ratio: z.number().nullable(),
  /** 按花费反推的实际难度（花超了按最高档算） */
  actualDifficulty: z.enum(ENCOUNTER_DIFFICULTIES),
  /** 是否超出预算 */
  overBudget: z.boolean(),
  /** 无法识别挑战等级的条目（不静默丢弃） */
  unknownCrs: z.array(z.string().max(6)).max(30),
  /** 可读提示（进界面与 KP prompt） */
  notes: z.array(z.string().max(160)).max(10),
});
export type EncounterAssessment = z.infer<typeof EncounterAssessmentSchema>;
