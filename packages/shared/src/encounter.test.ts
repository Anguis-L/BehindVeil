import { describe, expect, it } from 'vitest';
import {
  CR_XP,
  ENCOUNTER_DIFFICULTIES,
  XP_BUDGET_PER_CHARACTER,
  xpBudget,
  xpBudgetPerCharacter,
  xpForCr,
} from './encounter.js';

describe('人均经验值预算表（城主指南 2024「战斗遭遇」）', () => {
  it('20 个等级都在，且等级字段与下标一一对应', () => {
    expect(XP_BUDGET_PER_CHARACTER).toHaveLength(20);
    XP_BUDGET_PER_CHARACTER.forEach((row, i) => {
      expect(row.level).toBe(i + 1);
    });
  });

  it('抽查几行与规则书原表一致', () => {
    const row1 = XP_BUDGET_PER_CHARACTER[0]!;
    expect([row1.low, row1.moderate, row1.high]).toEqual([50, 75, 100]);

    const row3 = XP_BUDGET_PER_CHARACTER[2]!;
    expect([row3.low, row3.moderate, row3.high]).toEqual([150, 225, 400]);

    const row5 = XP_BUDGET_PER_CHARACTER[4]!;
    expect([row5.low, row5.moderate, row5.high]).toEqual([500, 750, 1100]);

    const row20 = XP_BUDGET_PER_CHARACTER[19]!;
    expect([row20.low, row20.moderate, row20.high]).toEqual([6400, 13200, 22000]);
  });

  it('每档预算都随等级单调不减（写错一位会立刻发现）', () => {
    for (const d of ENCOUNTER_DIFFICULTIES) {
      let prev = -1;
      for (const row of XP_BUDGET_PER_CHARACTER) {
        expect(row[d]).toBeGreaterThanOrEqual(prev);
        prev = row[d];
      }
    }
  });

  it('单人预算：等级夹在 1–20', () => {
    expect(xpBudgetPerCharacter(1, 'low')).toBe(50);
    expect(xpBudgetPerCharacter(0, 'low')).toBe(50);
    expect(xpBudgetPerCharacter(99, 'high')).toBe(22000);
    expect(xpBudgetPerCharacter(3.9, 'moderate')).toBe(225);
  });

  it('整队预算 = 人均之和（规则书「乘以小队中的角色数」）', () => {
    // 规则书范例 1：四名 1 级角色、低难度 → 50×4 = 200
    expect(xpBudget([1, 1, 1, 1], 'low')).toBe(200);
    // 规则书范例 2：五名 3 级角色、中等难度 → 225×5 = 1125
    expect(xpBudget([3, 3, 3, 3, 3], 'moderate')).toBe(1125);
    // 规则书范例 3：六名 15 级角色、高难度 → 7800×6 = 46800
    expect(xpBudget([15, 15, 15, 15, 15, 15], 'high')).toBe(46800);
  });

  it('混级队伍按各自等级分别取预算', () => {
    expect(xpBudget([1, 5], 'low')).toBe(50 + 500);
  });
});

describe('挑战等级 → 经验值（怪物图鉴 2025「数据卡的组成部分」）', () => {
  it('抽查规则书里出现过的几个值', () => {
    expect(xpForCr('0')).toBe(10);
    expect(xpForCr('1/8')).toBe(25);
    expect(xpForCr('1/4')).toBe(50);
    expect(xpForCr('1/2')).toBe(100);
    expect(xpForCr('1')).toBe(200);
    expect(xpForCr('5')).toBe(1800);
    expect(xpForCr('20')).toBe(25000);
  });

  it('登记了 0–30 共 31 档整数 CR，外加 1/8、1/4、1/2 三档', () => {
    expect(Object.keys(CR_XP)).toHaveLength(34);
  });

  it('无法识别的 CR 返回 null（不猜、不当 0）', () => {
    expect(xpForCr('')).toBeNull();
    expect(xpForCr('boss')).toBeNull();
    expect(xpForCr('31')).toBeNull();
  });

  it('去掉首尾空白后仍可识别', () => {
    expect(xpForCr(' 1/4 ')).toBe(50);
  });

  it('经验值随 CR 单调递增', () => {
    const ordered = ['0', '1/8', '1/4', '1/2', '1', '2', '3', '4', '5', '10', '20', '30'];
    const values = ordered.map((cr) => xpForCr(cr)!);
    for (let i = 1; i < values.length; i += 1) {
      expect(values[i]!).toBeGreaterThan(values[i - 1]!);
    }
  });
});
