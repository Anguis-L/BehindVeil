import { z } from 'zod';

/**
 * 怪群批量结算契约（M19 续作）。
 *
 * 依据 5e 2024《城主指南》「怪群」：为大量相同怪物做多次 D20 检定时，
 * 用「怪群结算表」免掷骰直接确定成功次数。
 *
 * 官方步骤：
 * 1. 所需骰值 = 目标数值 − 怪物的加值
 * 2. 按优/劣势选列，在表里找到该所需骰值
 * 3. 横向读出这组怪物的成功比例
 *
 * 实现口径（这一点很重要）：表里的「具有优势 / 具有劣势」两列给出的是
 * **等价的通常所需骰值区间**——例如「需要 6，但全组有优势」与「需要 2，通常情况」
 * 命中率相同，所以两者落在同一行。因此本模块只存**这张等价映射表**，
 * 成功数由「等价行的通常成功率 × 数量，四舍五入」算出。
 *
 * 这样任意数量都能算（官方表只列 4/5/6/8/10 组），且与官方表逐格一致
 * （tests 里对着全部 100 个格子钉住了）。
 */

/** 通常情况：所需骰值直接就是行号 */
export const MOB_ROW_FOR_NORMAL: Readonly<Record<number, number>> = Object.fromEntries(
  Array.from({ length: 20 }, (_, i) => [i + 1, i + 1]),
);

/**
 * 具有优势：所需骰值 → 等价的通常所需骰值（行号）。
 * 优势让检定更容易，所以等价行号更小。
 */
export const MOB_ROW_FOR_ADVANTAGE: Readonly<Record<number, number>> = {
  1: 1,
  2: 1,
  3: 1,
  4: 1,
  5: 2,
  6: 2,
  7: 3,
  8: 3,
  9: 4,
  10: 5,
  11: 6,
  12: 7,
  13: 8,
  14: 9,
  15: 11,
  16: 12,
  17: 14,
  18: 15,
  19: 17,
  20: 19,
};

/**
 * 具有劣势：所需骰值 → 等价的通常所需骰值（行号）。
 * 劣势让检定更难，所以等价行号更大；18–20 已无对应行（成功率不足半个成功，记 0）。
 */
export const MOB_ROW_FOR_DISADVANTAGE: Readonly<Record<number, number>> = {
  1: 1,
  2: 3,
  3: 5,
  4: 7,
  5: 8,
  6: 10,
  7: 11,
  8: 13,
  9: 14,
  10: 15,
  11: 16,
  12: 17,
  13: 18,
  14: 19,
  15: 19,
  16: 20,
  17: 20,
};

export const MOB_MODES = ['normal', 'advantage', 'disadvantage'] as const;
export type MobMode = (typeof MOB_MODES)[number];

/**
 * 官方表列出的成组数量。**不是限制**——任意数量都能算，
 * 这几个值只是官方表格里逐格可核对的那几列（测试对着它们钉）。
 */
export const MOB_TABLE_SIZES = [4, 5, 6, 8, 10] as const;

/** 行号 → 通常成功率（行号 1 表示「掷 1 以上」即 100%） */
export function mobSuccessRate(row: number): number {
  const r = Math.max(1, Math.min(20, Math.trunc(row)));
  return (21 - r) / 20;
}

/** 所需骰值 + 模式 → 等价行号；劣势且所需骰值 ≥18 时返回 null（无对应行） */
export function mobRowFor(requiredRoll: number, mode: MobMode): number | null {
  const roll = Math.max(1, Math.min(20, Math.trunc(requiredRoll)));
  if (mode === 'normal') return roll;
  if (mode === 'advantage') return MOB_ROW_FOR_ADVANTAGE[roll] ?? null;
  return MOB_ROW_FOR_DISADVANTAGE[roll] ?? null;
}

/** 四舍五入（.5 向上）——官方表用的就是这个口径 */
function roundHalfUp(value: number): number {
  return Math.floor(value + 0.5);
}

/**
 * 怪群结算：给定所需骰值、模式与数量，返回成功（命中/豁免失败）的怪物数。
 *
 * 输入不合法（数量 ≤0、所需骰值越界）时夹到合法区间而不是抛错——
 * 这是给 KP 与界面用的辅助函数，宁可给出一个保守结果也不要中断一次战斗。
 */
export function resolveMob(input: { requiredRoll: number; mode?: MobMode; count: number }): {
  successes: number;
  rate: number;
  row: number | null;
  count: number;
} {
  const count = Math.max(0, Math.min(200, Math.trunc(input.count)));
  const row = mobRowFor(input.requiredRoll, input.mode ?? 'normal');
  if (row === null || count === 0) return { successes: 0, rate: 0, row, count };
  const rate = mobSuccessRate(row);
  const successes = Math.min(count, Math.max(0, roundHalfUp(rate * count)));
  return { successes, rate, row, count };
}

/** 所需骰值 = 目标数值 − 怪物的加值（官方公式；加值可为负） */
export function requiredRollFor(target: number, bonus: number): number {
  return Math.trunc(target) - Math.trunc(bonus);
}

export const MobResolveInputSchema = z.object({
  /** 目标数值：攻击时是 AC，豁免时是 DC */
  target: z.number().int().min(1).max(40),
  /** 怪物这一组的加值（攻击加值 / 豁免加值，可为负） */
  bonus: z.number().int().min(-10).max(30),
  /** 成组数量 */
  count: z.number().int().min(1).max(200),
  mode: z.enum(MOB_MODES).default('normal'),
  /** 命中后的伤害骰式（可选；填了就把「成功数 × 均值」一并算出来） */
  damageExpr: z.string().max(40).optional(),
});
export type MobResolveInput = z.infer<typeof MobResolveInputSchema>;

export const MobResolveResultSchema = z.object({
  requiredRoll: z.number().int(),
  row: z.number().int().nullable(),
  successes: z.number().int().min(0),
  count: z.number().int().min(0),
  rate: z.number(),
  /** 成功数 × 伤害均值；没有伤害骰式时为 null */
  estimatedDamage: z.number().int().nullable(),
  /** 可读说明（进界面 / prompt） */
  note: z.string().max(160),
});
export type MobResolveResult = z.infer<typeof MobResolveResultSchema>;
