import { describe, expect, it } from 'vitest';
import type { BattleMapState, Monster, StateBoard } from '@behindveil/shared';
import { assessMorale, buildCombatSituation, isBloodied } from './assessment.js';

/**
 * 战斗态势评估（M18）。
 *
 * 这些判定错了，KP 就会做出离谱的决定：残血不跑、无视倒地队友、把死人当目标。
 * 逐条钉住。
 */

const GRID = { cols: 12, rows: 8, ftPerCell: 5 };

function mapWith(tokens: Array<{ id: string; col: number; row: number }>): BattleMapState {
  return {
    name: '测试图',
    asset: 'a.webp',
    grid: GRID,
    tokens: tokens.map((t) => ({
      id: t.id,
      cell: { col: t.col, row: t.row },
      size: 1,
      speedFt: 30,
      movedFt: 0,
    })),
    hazards: [],
    pois: [],
    playerVisible: true,
  };
}

const FIGHTER = {
  rulebook: 'dnd5e' as const,
  playerName: '阿尔德里克',
  occupation: '',
  abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
  proficiencyBonus: 2,
  ac: 18,
  hp: { max: 28, current: 28 },
  proficientSkills: [],
  proficientSaves: [],
};

function goblin(over: Partial<Monster> = {}): Monster {
  return {
    id: 'g1',
    name: '地精',
    ac: 15,
    hp: { max: 7, current: 7 },
    attackBonus: 4,
    damageExpr: '1d6+2',
    ...over,
  };
}

function boardWith(over: Partial<StateBoard> = {}): StateBoard {
  return {
    version: 1,
    pcs: { m1: { sheet: FIGHTER, conditions: [], resources: [] } },
    scene: { name: '', time: '', publicDesc: '' },
    facts: [],
    monsters: { g1: goblin() },
    updatedAt: '2026-10-29T00:00:00.000Z',
    ...over,
  };
}

describe('isBloodied（浴血 = HP ≤ 上限一半）', () => {
  it('满血不算', () => {
    expect(isBloodied({ current: 7, max: 7 })).toBe(false);
  });

  it('正好一半算浴血', () => {
    expect(isBloodied({ current: 3, max: 7 })).toBe(true); // floor(3.5)=3
    expect(isBloodied({ current: 14, max: 28 })).toBe(true);
  });

  it('一半多一点也不算', () => {
    expect(isBloodied({ current: 4, max: 7 })).toBe(false);
  });

  it('0 血是「倒下」不是「浴血」', () => {
    expect(isBloodied({ current: 0, max: 7 })).toBe(false);
  });
});

describe('assessMorale（士气判定）', () => {
  const down = (
    tokenId: string,
  ): {
    tokenId: string;
    name: string;
    isPc: boolean;
    hp: { current: number; max: number };
    ac: number;
    distanceFt: number;
    down: boolean;
    bloodied: boolean;
  } => ({
    tokenId,
    name: tokenId,
    isPc: false,
    hp: { current: 0, max: 7 },
    ac: 15,
    distanceFt: 5,
    down: true,
    bloodied: false,
  });

  const alive = (tokenId: string, distanceFt = 5): ReturnType<typeof down> => ({
    tokenId,
    name: tokenId,
    isPc: false,
    hp: { current: 7, max: 7 },
    ac: 15,
    distanceFt,
    down: false,
    bloodied: false,
  });

  it('满血不跑', () => {
    const m = assessMorale({
      actor: { hp: { current: 7, max: 7 } },
      allies: [],
      enemies: [alive('pc:m1')],
    });
    expect(m.shouldFlee).toBe(false);
    expect(m.rule).toBe('none');
  });

  it('浴血 + 过半盟友倒下 + 对方无人倒下 → 该跑', () => {
    const m = assessMorale({
      actor: { hp: { current: 3, max: 7 } },
      allies: [down('mon:g2'), down('mon:g3'), alive('mon:g4')],
      enemies: [alive('pc:m1')],
    });
    expect(m.shouldFlee).toBe(true);
    expect(m.rule).toBe('bloodied-allies-down');
    expect(m.reason).toContain('盟友倒下');
  });

  it('浴血但盟友还多 → 不跑', () => {
    const m = assessMorale({
      actor: { hp: { current: 3, max: 7 } },
      allies: [alive('mon:g2'), alive('mon:g3'), down('mon:g4')],
      enemies: [alive('pc:m1')],
    });
    expect(m.shouldFlee).toBe(false);
  });

  it('浴血且对方也有人倒下 → 不跑（双方都在流血，还打得下去）', () => {
    const enemyDown = { ...alive('pc:m2'), hp: { current: 0, max: 28 }, down: true };
    const m = assessMorale({
      actor: { hp: { current: 3, max: 7 } },
      allies: [down('mon:g2'), down('mon:g3')],
      enemies: [alive('pc:m1'), enemyDown],
    });
    expect(m.shouldFlee).toBe(false);
  });

  it('浴血 + 无盟友 + 被两人贴身 → 该跑', () => {
    const m = assessMorale({
      actor: { hp: { current: 3, max: 7 } },
      allies: [],
      enemies: [alive('pc:m1', 5), alive('pc:m2', 5)],
    });
    expect(m.shouldFlee).toBe(true);
    expect(m.rule).toBe('outnumbered');
  });

  it('浴血 + 无盟友但敌人都还远 → 不跑', () => {
    const m = assessMorale({
      actor: { hp: { current: 3, max: 7 } },
      allies: [],
      enemies: [alive('pc:m1', 40), alive('pc:m2', 40)],
    });
    expect(m.shouldFlee).toBe(false);
  });
});

describe('buildCombatSituation', () => {
  it('分出敌我、算出距离、带上行动者数据', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 8, row: 5 },
    ]);
    const s = buildCombatSituation(boardWith(), map, 'mon:g1');
    expect(s).not.toBeNull();
    if (s === null) return;
    expect(s.actor.name).toBe('地精');
    expect(s.actor.attackBonus).toBe(4);
    expect(s.actor.damageExpr).toBe('1d6+2');
    expect(s.actor.remainingFt).toBe(30);
    expect(s.enemies).toHaveLength(1);
    expect(s.enemies[0]?.name).toBe('阿尔德里克');
    expect(s.enemies[0]?.distanceFt).toBe(15);
    expect(s.allies).toHaveLength(0);
    expect(s.grid.cols).toBe(12);
  });

  it('倒下的人被标 down，浴血被标 bloodied', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const board = boardWith({
      pcs: {
        m1: {
          sheet: { ...FIGHTER, hp: { max: 28, current: 0 } },
          conditions: [],
          resources: [],
        },
      },
      monsters: { g1: goblin({ hp: { max: 7, current: 3 } }) },
    });
    const s = buildCombatSituation(board, map, 'mon:g1');
    expect(s?.enemies[0]?.down).toBe(true);
    expect(s?.actor.bloodied).toBe(true);
  });

  it('没有地图或令牌不存在时返回 null', () => {
    expect(buildCombatSituation(boardWith(), undefined, 'mon:g1')).toBeNull();
    expect(buildCombatSituation(boardWith(), mapWith([]), 'mon:g1')).toBeNull();
  });

  it('PC 也能作为行动者（双向复用）', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const s = buildCombatSituation(boardWith(), map, 'pc:m1');
    expect(s?.actor.name).toBe('阿尔德里克');
    expect(s?.enemies[0]?.name).toBe('地精');
  });
});
