import { describe, expect, it } from 'vitest';
import type { BattleMapState, ConditionState, StateBoard } from '@behindveil/shared';
import { conditionsOf } from './condition-source.js';

/**
 * 状态来源唯一口径（T-M22-07）。
 *
 * 两处来源是历史原因：PC 的状态在状态板、怪物的状态在令牌上。
 * 收敛点必须两家都读对——读错了，战术候选就会拿不到「失能/被擒抱」这些关键状态。
 */

const GRID = { cols: 12, rows: 8, ftPerCell: 5 };

/** 一张只放一个令牌的地图；令牌可带状态 */
function mapWithToken(id: string, conditions?: ConditionState[]): BattleMapState {
  return {
    name: '测试图',
    asset: 'a.webp',
    grid: GRID,
    tokens: [
      {
        id,
        cell: { col: 2, row: 2 },
        size: 1,
        speedFt: 30,
        movedFt: 0,
        ...(conditions !== undefined ? { conditions } : {}),
      },
    ],
    hazards: [],
    pois: [],
    playerVisible: true,
  };
}

/** 只含一个 PC 条目的状态板；该 PC 可带状态 */
function boardWithPc(memberId: string, conditions: ConditionState[]): StateBoard {
  return {
    version: 1,
    pcs: {
      [memberId]: {
        sheet: {
          rulebook: 'dnd5e' as const,
          playerName: '阿尔德里克',
          occupation: '',
          abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
          proficiencyBonus: 2,
          ac: 18,
          hp: { max: 28, current: 28 },
          proficientSkills: [],
          proficientSaves: [],
        },
        conditions,
        resources: [],
      },
    },
    scene: { name: '', time: '', publicDesc: '' },
    facts: [],
    updatedAt: '2026-10-30T00:00:00.000Z',
  };
}

describe('conditionsOf', () => {
  it('PC 令牌读状态板上的状态（不是令牌上的）', () => {
    const board = boardWithPc('m1', [{ id: 'grappled', label: '受擒' }]);
    const map = mapWithToken('pc:m1');
    expect(conditionsOf(board, map, 'pc:m1')).toEqual([{ id: 'grappled', label: '受擒' }]);
  });

  it('怪物令牌读令牌自己的状态（不是状态板）', () => {
    const board = boardWithPc('m1', []);
    const map = mapWithToken('mon:g1', [{ id: 'stunned', label: '震慑' }]);
    expect(conditionsOf(board, map, 'mon:g1')).toEqual([{ id: 'stunned', label: '震慑' }]);
  });

  it('PC 无状态板条目时返回空数组（防御）', () => {
    const board = boardWithPc('m1', []);
    const map = mapWithToken('pc:m2');
    expect(conditionsOf(board, map, 'pc:m2')).toEqual([]);
  });

  it('令牌不存在时返回空数组（防御）', () => {
    const board = boardWithPc('m1', []);
    const map = mapWithToken('pc:m1');
    expect(conditionsOf(board, map, 'mon:nope')).toEqual([]);
  });

  it('令牌没有 conditions 字段时返回空数组（旧存档）', () => {
    const board = boardWithPc('m1', []);
    const map = mapWithToken('mon:g1');
    expect(conditionsOf(board, map, 'mon:g1')).toEqual([]);
  });
});
