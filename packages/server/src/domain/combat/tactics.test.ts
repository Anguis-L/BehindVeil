import { describe, expect, it } from 'vitest';
import type { BattleMapState, ConditionState, Monster, StateBoard } from '@behindveil/shared';
import { buildCombatSituation } from './assessment.js';
import { chooseOption, generateOptions, stepAway, stepToward } from './tactics.js';

/**
 * KP 战术候选与打分（M18）。
 *
 * 这是「KP 决策模型」的本体：候选生成错、打分错，怪物就会做蠢事
 * （站着挨打、放着残血不打、该跑不跑）。每条优先级都要钉住。
 */

const GRID = { cols: 12, rows: 8, ftPerCell: 5 };

function mapWith(
  tokens: Array<{ id: string; col: number; row: number; conditions?: ConditionState[] }>,
): BattleMapState {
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
      ...(t.conditions !== undefined ? { conditions: t.conditions } : {}),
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

function plan(
  map: BattleMapState,
  board: StateBoard,
  actorId = 'mon:g1',
): ReturnType<typeof generateOptions> {
  const situation = buildCombatSituation(board, map, actorId);
  if (situation === null) throw new Error('态势构建失败');
  const actorCell = map.tokens.find((t) => t.id === actorId)!.cell;
  return generateOptions({ situation, map, board, actorCell });
}

describe('stepToward / stepAway', () => {
  it('朝目标直线走满预算', () => {
    const map = mapWith([{ id: 'mon:g1', col: 0, row: 0 }]);
    const r = stepToward(map, { col: 0, row: 0 }, { col: 6, row: 0 }, 6, 'mon:g1');
    expect(r.cell).toEqual({ col: 6, row: 0 });
    expect(r.steps).toBe(6);
  });

  it('被占格挡住就停在前一格', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 3, row: 0 },
    ]);
    const r = stepToward(map, { col: 0, row: 0 }, { col: 6, row: 0 }, 6, 'mon:g1');
    expect(r.cell).toEqual({ col: 2, row: 0 });
    expect(r.steps).toBe(2);
  });

  it('不出界', () => {
    const map = mapWith([{ id: 'mon:g1', col: 10, row: 7 }]);
    const r = stepToward(map, { col: 10, row: 7 }, { col: 99, row: 99 }, 6, 'mon:g1');
    expect(r.cell.col).toBeLessThan(GRID.cols);
    expect(r.cell.row).toBeLessThan(GRID.rows);
  });

  it('背向威胁移动', () => {
    const map = mapWith([{ id: 'mon:g1', col: 5, row: 5 }]);
    const r = stepAway(map, { col: 5, row: 5 }, { col: 6, row: 5 }, 3, 'mon:g1');
    expect(r.cell.col).toBe(2);
  });
});

describe('generateOptions（决策优先级）', () => {
  it('敌人在触及内 → 直接攻击，分数最高', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const options = plan(map, boardWith());
    const best = chooseOption(options);
    expect(best?.kind).toBe('attack-melee');
    expect(best?.targetTokenId).toBe('pc:m1');
    expect(best?.moveFt).toBe(0);
    expect(best?.rationale).toContain('触及');
  });

  it('优先打残血目标（战果最大）', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
      { id: 'pc:m2', col: 4, row: 5 },
    ]);
    const board = boardWith({
      pcs: {
        m1: { sheet: FIGHTER, conditions: [], resources: [] },
        m2: {
          sheet: { ...FIGHTER, playerName: '莉亚', hp: { max: 28, current: 4 } },
          conditions: [],
          resources: [],
        },
      },
    });
    const best = chooseOption(plan(map, board));
    expect(best?.targetTokenId).toBe('pc:m2');
    expect(best?.rationale).toContain('浴血');
  });

  it('够不着但能走到身边 → 移动 + 攻击', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 4, row: 0 },
    ]);
    const options = plan(map, boardWith());
    const best = chooseOption(options);
    expect(best?.kind).toBe('attack-melee');
    expect(best?.toCell).toBeDefined();
    expect(best?.moveFt).toBeGreaterThan(0);
    // 落点必须贴住目标（相邻格）
    const spot = best!.toCell!;
    expect(Math.max(Math.abs(spot.col - 4), Math.abs(spot.row - 0))).toBe(1);
  });

  it('完全够不着 → 接近或疾走，且不攻击', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 11, row: 7 },
    ]);
    const options = plan(map, boardWith());
    const kinds = options.map((o) => o.kind);
    expect(kinds).toContain('approach');
    expect(kinds).toContain('dash');
    expect(options.some((o) => o.kind === 'attack-melee')).toBe(false);
  });

  it('够不着时优先疾走（疾走能多走一倍，靠近会永远追不上）', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 15, row: 7 },
    ]);
    const options = plan(map, boardWith());
    const dash = options.find((o) => o.kind === 'dash');
    const approach = options.find((o) => o.kind === 'approach');
    expect(dash).toBeDefined();
    if (dash === undefined) return;
    expect(dash.score).toBeGreaterThan(approach?.score ?? 0);
    expect(chooseOption(options)?.kind).toBe('dash');
  });

  it('士气成立 → 逃跑优先于攻击', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'mon:g2', col: 5, row: 6 },
      { id: 'mon:g3', col: 5, row: 4 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const board = boardWith({
      monsters: {
        g1: goblin({ hp: { max: 7, current: 3 } }), // 浴血
        g2: goblin({ id: 'g2', hp: { max: 7, current: 0 } }), // 倒下
        g3: goblin({ id: 'g3', hp: { max: 7, current: 0 } }), // 倒下
      },
    });
    const options = plan(map, board);
    const best = chooseOption(options);
    expect(best?.kind).toBe('flee');
    expect(best?.rationale).toContain('士气');
    expect(options.some((o) => o.kind === 'parley')).toBe(true);
  });

  it('浴血被贴身 → 提供撤离选项', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const board = boardWith({ monsters: { g1: goblin({ hp: { max: 7, current: 3 } }) } });
    const options = plan(map, board);
    const disengage = options.find((o) => o.kind === 'disengage');
    expect(disengage).toBeDefined();
    expect(disengage?.rationale).toContain('借机攻击');
  });

  it('被两人贴身 → 提供回避选项', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
      { id: 'pc:m2', col: 4, row: 5 },
    ]);
    const board = boardWith({
      pcs: {
        m1: { sheet: FIGHTER, conditions: [], resources: [] },
        m2: { sheet: { ...FIGHTER, playerName: '莉亚' }, conditions: [], resources: [] },
      },
    });
    const options = plan(map, board);
    expect(options.some((o) => o.kind === 'dodge')).toBe(true);
  });

  it('移动会离开别人触及范围时标注借机风险并扣分', () => {
    // 地精被两名 PC 夹住，想走去打更远的一个 → 会引发借机
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
      { id: 'pc:m2', col: 0, row: 0 },
    ]);
    const board = boardWith({
      pcs: {
        m1: { sheet: FIGHTER, conditions: [], resources: [] },
        m2: { sheet: { ...FIGHTER, playerName: '莉亚' }, conditions: [], resources: [] },
      },
    });
    const options = plan(map, board);
    const charge = options.find((o) => o.id === 'charge-pc:m2');
    expect(charge).toBeDefined();
    expect(charge?.risk).toContain('借机攻击');
    // 同一个目标若已贴身，分数应高于需要冒险的冲锋
    const inReach = options.find((o) => o.id === 'attack-pc:m1');
    expect(inReach?.score ?? 0).toBeGreaterThan(charge?.score ?? 0);
  });

  it('候选按分数降序排列', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 6, row: 0 },
    ]);
    const options = plan(map, boardWith());
    for (let i = 1; i < options.length; i += 1) {
      expect(options[i - 1]!.score).toBeGreaterThanOrEqual(options[i]!.score);
    }
  });

  it('没有任何敌人时给出兜底候选（候选不能为空）', () => {
    const map = mapWith([{ id: 'mon:g1', col: 5, row: 5 }]);
    const options = plan(map, boardWith({ pcs: {} }));
    expect(options).toHaveLength(1);
    expect(options[0]?.kind).toBe('hold');
  });

  it('倒下的敌人不作为目标', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
      { id: 'pc:m2', col: 4, row: 5 },
    ]);
    const board = boardWith({
      pcs: {
        m1: { sheet: { ...FIGHTER, hp: { max: 28, current: 0 } }, conditions: [], resources: [] },
        m2: { sheet: { ...FIGHTER, playerName: '莉亚' }, conditions: [], resources: [] },
      },
    });
    const options = plan(map, board);
    expect(options.some((o) => o.targetTokenId === 'pc:m1')).toBe(false);
    expect(options.some((o) => o.targetTokenId === 'pc:m2')).toBe(true);
  });
});

describe('generateOptions（吃行动者状态，T-M22-07）', () => {
  it('失能的怪：只返回一条 hold（kind=hold），不生成任何动作类候选', () => {
    // 怪物状态在令牌上（见 condition-source.ts）；即便敌人就在触及内也不能攻击
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5, conditions: [{ id: 'incapacitated', label: '失能' }] },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const options = plan(map, boardWith());
    expect(options).toHaveLength(1);
    expect(options[0]?.kind).toBe('hold');
    expect(options[0]?.rationale).toContain('失能');
  });

  it('失能压过士气：该跑的怪也得留在原地（只一条 hold）', () => {
    // 与「士气成立 → 逃跑优先」同一夹具，只给行动者加失能：逃跑必须被压掉
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5, conditions: [{ id: 'incapacitated', label: '失能' }] },
      { id: 'mon:g2', col: 5, row: 6 },
      { id: 'mon:g3', col: 5, row: 4 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const board = boardWith({
      monsters: {
        g1: goblin({ hp: { max: 7, current: 3 } }), // 浴血，本会触发士气逃跑
        g2: goblin({ id: 'g2', hp: { max: 7, current: 0 } }),
        g3: goblin({ id: 'g3', hp: { max: 7, current: 0 } }),
      },
    });
    const options = plan(map, board);
    expect(options).toHaveLength(1);
    expect(options[0]?.kind).toBe('hold');
  });

  it('PC 行动者的状态从状态板读：失能的 PC 也只剩 hold', () => {
    // 与怪物相反，PC 的状态在状态板上（condition-source.ts 的两处来源口径）
    const map = mapWith([
      { id: 'pc:m1', col: 5, row: 5 },
      { id: 'mon:g1', col: 6, row: 5 },
    ]);
    const board = boardWith({
      pcs: {
        m1: { sheet: FIGHTER, conditions: [{ id: 'incapacitated', label: '失能' }], resources: [] },
      },
      monsters: { g1: goblin() },
    });
    const options = plan(map, board, 'pc:m1');
    expect(options).toHaveLength(1);
    expect(options[0]?.kind).toBe('hold');
  });

  it('被擒抱（速度 0）：不生成任何移动类候选，目标在触及内仍可近战攻击', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5, conditions: [{ id: 'grappled', label: '受擒' }] },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const options = plan(map, boardWith());
    const ids = options.map((o) => o.id);
    expect(ids).not.toContain('approach-pc:m1');
    expect(ids).not.toContain('dash-pc:m1');
    expect(ids).not.toContain('charge-pc:m1');
    expect(ids).toContain('attack-pc:m1');
  });

  it('被擒抱（速度 0）且目标够不着：没有任何移动候选，只剩 hold', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0, conditions: [{ id: 'grappled', label: '受擒' }] },
      { id: 'pc:m1', col: 11, row: 7 },
    ]);
    const options = plan(map, boardWith());
    expect(options).toHaveLength(1);
    expect(options[0]?.kind).toBe('hold');
  });

  it('被束缚（restrained，速度 0）同样不移动，但贴身仍能攻击', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5, conditions: [{ id: 'restrained', label: '束缚' }] },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const options = plan(map, boardWith());
    const ids = options.map((o) => o.id);
    expect(ids).not.toContain('approach-pc:m1');
    expect(ids).not.toContain('dash-pc:m1');
    expect(ids).not.toContain('charge-pc:m1');
    expect(ids).toContain('attack-pc:m1');
  });
});

describe('generateOptions（回归钉：无状态时候选 id 与改造前一致）', () => {
  it('贴身 → 直接攻击', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    expect(plan(map, boardWith()).map((o) => o.id)).toEqual(['attack-pc:m1']);
  });

  it('够得着（需移动一步）→ 冲上去打', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 6, row: 0 },
    ]);
    expect(plan(map, boardWith()).map((o) => o.id)).toEqual(['charge-pc:m1']);
  });

  it('完全够不着 → 疾走 + 接近', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 11, row: 7 },
    ]);
    expect(plan(map, boardWith()).map((o) => o.id)).toEqual(['dash-pc:m1', 'approach-pc:m1']);
  });

  it('士气成立 → 逃跑优先（flee/parley/攻击/撤离）', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'mon:g2', col: 5, row: 6 },
      { id: 'mon:g3', col: 5, row: 4 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const board = boardWith({
      monsters: {
        g1: goblin({ hp: { max: 7, current: 3 } }),
        g2: goblin({ id: 'g2', hp: { max: 7, current: 0 } }),
        g3: goblin({ id: 'g3', hp: { max: 7, current: 0 } }),
      },
    });
    expect(plan(map, board).map((o) => o.id)).toEqual([
      'flee',
      'parley',
      'attack-pc:m1',
      'disengage',
    ]);
  });
});

/**
 * 远程攻击候选（M22 / T-M22-08）。
 *
 * 以前 `attack-ranged` 这个 kind 只声明、永不产生，带弓的怪一律冲脸。
 * 口径：超过触及、仍在长射程内 → 直接射击，不再生成冲锋类候选；
 * 超过长射程 → 只能靠近/疾走；没有 ranged 数据 → 行为与改造前一致。
 */
describe('generateOptions：远程攻击候选（T-M22-08）', () => {
  /** 大图：12×8 的默认图放不下 80 尺的射程用例（最大对角 55 尺） */
  const BIG_GRID = { cols: 20, rows: 16, ftPerCell: 5 };

  function bigMapWith(tokens: Array<{ id: string; col: number; row: number }>): BattleMapState {
    return {
      name: '测试图',
      asset: 'a.webp',
      grid: BIG_GRID,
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

  /** 带弓的地精：常规 20 尺 / 长射程 60 尺 */
  function archerBoard(): StateBoard {
    return boardWith({ monsters: { g1: goblin({ ranged: { normalFt: 20, longFt: 60 } }) } });
  }

  it('40 尺（>触及、<=长射程）→ 生成 attack-ranged，且不再生成冲锋/疾走', () => {
    const map = bigMapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 8, row: 0 }, // 8 格 = 40 尺
    ]);
    const options = plan(map, archerBoard());
    expect(options.some((o) => o.kind === 'attack-ranged')).toBe(true);
    const ids = options.map((o) => o.id);
    expect(ids.some((id) => id.startsWith('charge-'))).toBe(false);
    expect(ids).not.toContain('dash-pc:m1');
    expect(ids).not.toContain('approach-pc:m1');
  });

  it('15 尺（常规射程内）→ attack-ranged，rationale 说「常规射程内」', () => {
    const map = bigMapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 3, row: 0 }, // 15 尺
    ]);
    const options = plan(map, archerBoard());
    const shot = options.find((o) => o.kind === 'attack-ranged');
    expect(shot).toBeDefined();
    expect(shot?.rationale).toContain('常规射程内');
    expect(shot?.moveFt).toBe(0);
    expect(chooseOption(options)?.kind).toBe('attack-ranged');
  });

  it('80 尺（>长射程）→ 不生成 attack-ranged，仍生成 approach/dash', () => {
    const map = bigMapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 16, row: 0 }, // 16 格 = 80 尺
    ]);
    const options = plan(map, archerBoard());
    expect(options.some((o) => o.kind === 'attack-ranged')).toBe(false);
    const kinds = options.map((o) => o.kind);
    expect(kinds).toContain('approach');
    expect(kinds).toContain('dash');
  });

  it('没有 ranged 字段 → 候选 id 与改造前一致（回归钉）', () => {
    // 同一 40 尺夹具，换成普通地精（无 ranged）：仍走「够不着就疾走/接近」
    const map = bigMapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 8, row: 0 },
    ]);
    expect(plan(map, boardWith()).map((o) => o.id)).toEqual(['dash-pc:m1', 'approach-pc:m1']);
    // 既有小图夹具（与 T-M22-07 回归钉同口径）
    const small = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 11, row: 7 },
    ]);
    expect(plan(small, boardWith()).map((o) => o.id)).toEqual(['dash-pc:m1', 'approach-pc:m1']);
  });

  it('目标贴身（<=触及）→ 远程怪也走 attack-melee（回归钉）', () => {
    const map = bigMapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const options = plan(map, archerBoard());
    expect(options.map((o) => o.kind)).toContain('attack-melee');
    expect(options.some((o) => o.kind === 'attack-ranged')).toBe(false);
  });
});
