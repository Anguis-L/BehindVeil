import { describe, expect, it } from 'vitest';
import { attackLabel, attacksPerTurnOf } from './tactics.js';

/** 多动作（M19 续作）：怪物数据卡的「多重攻击」用次数表达。 */
describe('attacksPerTurnOf', () => {
  it('缺省 1 次', () => {
    expect(attacksPerTurnOf(undefined)).toBe(1);
    expect(attacksPerTurnOf({})).toBe(1);
  });

  it('按卡面次数', () => {
    expect(attacksPerTurnOf({ attacksPerTurn: 3 })).toBe(3);
  });

  it('夹在 1-6 之间', () => {
    expect(attacksPerTurnOf({ attacksPerTurn: 0 })).toBe(1);
    expect(attacksPerTurnOf({ attacksPerTurn: 99 })).toBe(6);
  });
});

describe('attackLabel', () => {
  it('单次不带次数', () => {
    expect(attackLabel('近战攻击 地精', 1)).toBe('近战攻击 地精');
  });

  it('多次带次数', () => {
    expect(attackLabel('近战攻击 地精', 2)).toBe('近战攻击 地精 ×2');
  });
});
