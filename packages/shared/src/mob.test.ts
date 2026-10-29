import { describe, expect, it } from 'vitest';
import {
  MOB_ROW_FOR_ADVANTAGE,
  MOB_TABLE_SIZES,
  mobRowFor,
  mobSuccessRate,
  requiredRollFor,
  resolveMob,
} from './mob.js';
import type { MobMode } from './mob.js';

/**
 * 官方「怪群结算表」原表（城主指南 2024「怪群」）。
 *
 * 每行：所需骰值（通常）| 4个 | 5个 | 6个 | 8个 | 10个
 * 「优势/劣势」两列不抄在这里——它们给出的是**等价所需骰值**，
 * 由 MOB_ROW_FOR_ADVANTAGE / MOB_ROW_FOR_DISADVANTAGE 单独钉住。
 */
const OFFICIAL: Array<{
  required: number;
  counts: Record<number, [number, number]>; // groupSize -> [successes, total]
}> = [
  { required: 1, counts: { 4: [4, 4], 5: [5, 5], 6: [6, 6], 8: [8, 8], 10: [10, 10] } },
  { required: 2, counts: { 4: [4, 4], 5: [5, 5], 6: [6, 6], 8: [8, 8], 10: [10, 10] } },
  { required: 3, counts: { 4: [4, 4], 5: [5, 5], 6: [5, 6], 8: [7, 8], 10: [9, 10] } },
  { required: 4, counts: { 4: [3, 4], 5: [4, 5], 6: [5, 6], 8: [7, 8], 10: [9, 10] } },
  { required: 5, counts: { 4: [3, 4], 5: [4, 5], 6: [5, 6], 8: [6, 8], 10: [8, 10] } },
  { required: 6, counts: { 4: [3, 4], 5: [4, 5], 6: [5, 6], 8: [6, 8], 10: [8, 10] } },
  { required: 7, counts: { 4: [3, 4], 5: [4, 5], 6: [4, 6], 8: [6, 8], 10: [7, 10] } },
  { required: 8, counts: { 4: [3, 4], 5: [3, 5], 6: [4, 6], 8: [5, 8], 10: [7, 10] } },
  { required: 9, counts: { 4: [2, 4], 5: [3, 5], 6: [4, 6], 8: [5, 8], 10: [6, 10] } },
  { required: 10, counts: { 4: [2, 4], 5: [3, 5], 6: [3, 6], 8: [4, 8], 10: [6, 10] } },
  { required: 11, counts: { 4: [2, 4], 5: [3, 5], 6: [3, 6], 8: [4, 8], 10: [5, 10] } },
  { required: 12, counts: { 4: [2, 4], 5: [2, 5], 6: [3, 6], 8: [4, 8], 10: [5, 10] } },
  { required: 13, counts: { 4: [2, 4], 5: [2, 5], 6: [2, 6], 8: [3, 8], 10: [4, 10] } },
  { required: 14, counts: { 4: [1, 4], 5: [2, 5], 6: [2, 6], 8: [3, 8], 10: [4, 10] } },
  { required: 15, counts: { 4: [1, 4], 5: [2, 5], 6: [2, 6], 8: [2, 8], 10: [3, 10] } },
  { required: 16, counts: { 4: [1, 4], 5: [1, 5], 6: [2, 6], 8: [2, 8], 10: [3, 10] } },
  { required: 17, counts: { 4: [1, 4], 5: [1, 5], 6: [1, 6], 8: [2, 8], 10: [2, 10] } },
  { required: 18, counts: { 4: [1, 4], 5: [1, 5], 6: [1, 6], 8: [1, 8], 10: [2, 10] } },
  { required: 19, counts: { 4: [0, 4], 5: [1, 5], 6: [1, 6], 8: [1, 8], 10: [1, 10] } },
  { required: 20, counts: { 4: [0, 4], 5: [0, 5], 6: [0, 6], 8: [0, 8], 10: [1, 10] } },
];

describe('怪群结算表：逐格核对官方原表（通常列）', () => {
  it('20 行都要在', () => {
    expect(OFFICIAL).toHaveLength(20);
  });

  for (const row of OFFICIAL) {
    for (const size of MOB_TABLE_SIZES) {
      const expected = row.counts[size]!;
      it(`所需骰值 ${row.required} · ${size} 个一组 → ${expected[0]}/${expected[1]}`, () => {
        const r = resolveMob({ requiredRoll: row.required, count: size, mode: 'normal' });
        expect([r.successes, size]).toEqual(expected);
      });
    }
  }
});

describe('怪群结算表：优势 / 劣势的等价所需骰值', () => {
  // 官方表「具有优势」列：每一行说「需要这个骰值（且有优势）＝本行的成功率」
  const ADV_RANGES: Array<[number[], number]> = [
    [[1, 2, 3, 4], 1],
    [[5, 6], 2],
    [[7, 8], 3],
    [[9], 4],
    [[10], 5],
    [[11], 6],
    [[12], 7],
    [[13], 8],
    [[14], 9],
    [[15], 11],
    [[16], 12],
    [[17], 14],
    [[18], 15],
    [[19], 17],
    [[20], 19],
  ];

  it('优势映射与官方「具有优势」列一致', () => {
    for (const [rolls, row] of ADV_RANGES) {
      for (const roll of rolls) {
        expect(mobRowFor(roll, 'advantage')).toBe(row);
      }
    }
  });

  it('每种骰值都有优势映射（1–20 全覆盖）', () => {
    expect(Object.keys(MOB_ROW_FOR_ADVANTAGE)).toHaveLength(20);
    for (let roll = 1; roll <= 20; roll += 1) {
      expect(mobRowFor(roll, 'advantage')).not.toBeNull();
    }
  });

  const DIS_RANGES: Array<[number[], number]> = [
    [[1], 1],
    [[2], 3],
    [[3], 5],
    [[4], 7],
    [[5], 8],
    [[6], 10],
    [[7], 11],
    [[8], 13],
    [[9], 14],
    [[10], 15],
    [[11], 16],
    [[12], 17],
    [[13], 18],
    [[14, 15], 19],
    [[16, 17], 20],
  ];

  it('劣势映射与官方「具有劣势」列一致', () => {
    for (const [rolls, row] of DIS_RANGES) {
      for (const roll of rolls) {
        expect(mobRowFor(roll, 'disadvantage')).toBe(row);
      }
    }
  });

  it('劣势所需骰值 18–20 无对应行（成功率不足半个成功，记 0）', () => {
    for (const roll of [18, 19, 20]) {
      expect(mobRowFor(roll, 'disadvantage')).toBeNull();
      expect(resolveMob({ requiredRoll: roll, count: 10, mode: 'disadvantage' }).successes).toBe(0);
    }
  });
});

describe('怪群结算：通用行为', () => {
  it('成功率 = (21 - 行号) / 20', () => {
    expect(mobSuccessRate(1)).toBe(1);
    expect(mobSuccessRate(11)).toBe(0.5);
    expect(mobSuccessRate(20)).toBe(0.05);
    // 越界夹紧
    expect(mobSuccessRate(0)).toBe(1);
    expect(mobSuccessRate(99)).toBe(0.05);
  });

  it('任意数量都能算（官方表只列了 4/5/6/8/10，但 12 只也要给出结果）', () => {
    const r = resolveMob({ requiredRoll: 11, count: 12, mode: 'normal' });
    expect(r.successes).toBe(6); // 0.5 × 12
    expect(r.count).toBe(12);
  });

  it('数量为 0 时成功数为 0', () => {
    expect(resolveMob({ requiredRoll: 5, count: 0, mode: 'normal' }).successes).toBe(0);
  });

  it('负数/超大数量被夹到合法区间而不是抛错', () => {
    expect(resolveMob({ requiredRoll: 5, count: -3, mode: 'normal' }).successes).toBe(0);
    // 99 只夹到上限 200? 不——上限是 200，但成功率 0.8，200×0.8 = 160
    const capped = resolveMob({ requiredRoll: 5, count: 9999, mode: 'normal' });
    expect(capped.count).toBe(200);
    expect(capped.successes).toBe(160);
  });

  it('成功数永远不超过数量（不出现「10 只里命中 11 次」）', () => {
    for (const mode of ['normal', 'advantage', 'disadvantage'] as MobMode[]) {
      for (let count = 1; count <= 20; count += 1) {
        for (let roll = 1; roll <= 20; roll += 1) {
          const r = resolveMob({ requiredRoll: roll, count, mode });
          expect(r.successes).toBeGreaterThanOrEqual(0);
          expect(r.successes).toBeLessThanOrEqual(count);
        }
      }
    }
  });

  it('官方公式：所需骰值 = 目标数值 − 怪物加值', () => {
    // 规则书范例：丧尸 +3 攻击 AC18 的战士 → 所需 15
    expect(requiredRollFor(18, 3)).toBe(15);
    // 8 只这一组 → 表里 15 行 8 个一组 = 2/8
    const r = resolveMob({ requiredRoll: requiredRollFor(18, 3), count: 8, mode: 'normal' });
    expect(r.successes).toBe(2);
    // 规则书范例：丧尸体质豁免 +3 对 DC16 → 所需 13 → 8 个一组 = 3/8
    expect(requiredRollFor(16, 3)).toBe(13);
    expect(resolveMob({ requiredRoll: 13, count: 8, mode: 'normal' }).successes).toBe(3);
  });

  it('负加值时所需骰值变大（-2 敏捷豁免对 DC16 → 18）', () => {
    expect(requiredRollFor(16, -2)).toBe(18);
  });
});
