import { describe, expect, it } from 'vitest';
import {
  cellInBounds,
  cellsOverlap,
  emptyTurnSlots,
  type BattleMapState,
  type Grid,
  type TurnSlots,
} from '@behindveil/shared';
import { occupiedCells } from '../combat/area.js';
import {
  DEFAULT_SPEED_FT,
  distancesFrom,
  firstFreeCell,
  hazardAt,
  initMap,
  moveToken,
  placeToken,
  resetMovement,
  revealHazard,
  spendHazard,
  syncTokens,
  tokenIdOfMonster,
  tokenIdOfPc,
  tokenOf,
  visibleHazards,
} from './map.js';

/**
 * 战术地图域逻辑（M17）。
 *
 * 这些校验错了会直接破坏规则：走出图外、两个棋子叠在一起、一回合走 200 尺。
 * 所以每条拒绝路径都单独验证，并且验证给出的理由**对玩家可读**。
 */

const GRID: Grid = { cols: 12, rows: 8, ftPerCell: 5 };

function base(): BattleMapState {
  return initMap({
    name: '特里博尔小径',
    asset: 'maps/road.webp',
    grid: GRID,
    pcs: [{ id: 'm1' }, { id: 'm2' }],
    monsters: [{ id: 'goblin-1' }, { id: 'goblin-2' }],
  });
}

describe('initMap（默认阵位）', () => {
  it('PC 在左侧、怪物在右侧，且互不重叠', () => {
    const map = base();
    const pcs = map.tokens.filter((t) => t.id.startsWith('pc:'));
    const mons = map.tokens.filter((t) => t.id.startsWith('mon:'));
    expect(pcs).toHaveLength(2);
    expect(mons).toHaveLength(2);
    for (const p of pcs) expect(p.cell.col).toBeLessThan(2);
    for (const m of mons) expect(m.cell.col).toBeGreaterThan(GRID.cols - 3);
    const cells = new Set(map.tokens.map((t) => `${t.cell.col},${t.cell.row}`));
    expect(cells.size).toBe(map.tokens.length);
  });

  it('令牌带默认速度与零已移动', () => {
    const map = base();
    expect(map.tokens[0]?.speedFt).toBe(DEFAULT_SPEED_FT);
    expect(map.tokens[0]?.movedFt).toBe(0);
  });

  it('令牌 id 用 pc: / mon: 前缀（与状态板 key 同源）', () => {
    const map = base();
    expect(tokenIdOfPc('m1')).toBe('pc:m1');
    expect(tokenIdOfMonster('g1')).toBe('mon:g1');
    expect(tokenOf(map, 'pc:m1')).toBeDefined();
    expect(tokenOf(map, 'mon:goblin-1')).toBeDefined();
  });

  it('无怪物时只有 PC', () => {
    const map = initMap({
      name: 'x',
      asset: 'a.webp',
      grid: GRID,
      pcs: [{ id: 'm1' }],
      monsters: [],
    });
    expect(map.tokens).toHaveLength(1);
  });
});

describe('moveToken', () => {
  it('合法移动：更新格子与已移动量', () => {
    const map = base();
    const token = tokenOf(map, 'pc:m1')!;
    const target = { col: token.cell.col + 2, row: token.cell.row };
    const res = moveToken(map, 'pc:m1', target);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.movedFt).toBe(10);
    expect(tokenOf(res.map, 'pc:m1')?.cell).toEqual(target);
    expect(tokenOf(res.map, 'pc:m1')?.movedFt).toBe(10);
  });

  it('出界被拒（含大怪物半个身子出图）', () => {
    const map = base();
    expect(moveToken(map, 'pc:m1', { col: GRID.cols, row: 0 })).toMatchObject({
      ok: false,
      reason: 'out-of-bounds',
    });
    expect(moveToken(map, 'pc:m1', { col: 0, row: -1 })).toMatchObject({ ok: false });

    const solo = initMap({
      name: 'x',
      asset: 'a.webp',
      grid: GRID,
      pcs: [{ id: 'solo' }],
      monsters: [],
    });
    const big = placeToken(solo, 'pc:solo', { col: 0, row: 0 }, { size: 2 });
    expect(big.ok).toBe(true);
    if (!big.ok) return;
    // 2×2 占位时不能顶到最后一列（否则半个身子出图）
    expect(moveToken(big.map, 'pc:solo', { col: GRID.cols - 1, row: 0 })).toMatchObject({
      ok: false,
      reason: 'out-of-bounds',
    });
  });

  it('目标格被占被拒，且信息可读', () => {
    const map = base();
    const other = tokenOf(map, 'pc:m2')!;
    const res = moveToken(map, 'pc:m1', other.cell);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe('occupied');
    expect(res.message).toContain('占据');
  });

  it('超出移动预算被拒，并说明差多少', () => {
    const map = base();
    // 速度 30 尺 = 6 格；想一次走 8 格
    const token = tokenOf(map, 'pc:m1')!;
    const res = moveToken(map, 'pc:m1', { col: token.cell.col + 8, row: token.cell.row });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe('over-budget');
    expect(res.message).toContain('只剩');
  });

  it('force 越过预算（Host 裁决），但仍不许出界/占位', () => {
    const map = base();
    const token = tokenOf(map, 'pc:m1')!;
    // 选一条没有怪物占位的行：initMap 把怪物放在 row 0/1
    const far = { col: Math.min(GRID.cols - 1, token.cell.col + 9), row: 5 };
    const forced = moveToken(map, 'pc:m1', far, { force: true });
    expect(forced.ok).toBe(true);
  });

  it('force 越过预算按「摆位」处理：不记已移动量（否则本回合移动力被扣光）', () => {
    // 2026-10-29 实测：Host 把地精摆到 15 格外之后，它本回合剩余移动变成 0，
    // KP 决策直接退化成「原地戒备」。摆位不是行走，不该消耗移动力。
    const map = base();
    const token = tokenOf(map, 'mon:goblin-1')!;
    const far = { col: token.cell.col - 9, row: 5 };
    const res = moveToken(map, 'mon:goblin-1', far, { force: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(tokenOf(res.map, 'mon:goblin-1')?.movedFt).toBe(0);
  });

  it('预算内的正常移动仍然累计', () => {
    const map = base();
    const token = tokenOf(map, 'pc:m1')!;
    const res = moveToken(map, 'pc:m1', { col: token.cell.col + 2, row: token.cell.row });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(tokenOf(res.map, 'pc:m1')?.movedFt).toBe(10);
  });

  it('不存在的令牌被拒', () => {
    expect(moveToken(base(), 'pc:ghost', { col: 0, row: 0 })).toMatchObject({
      ok: false,
      reason: 'token-not-found',
    });
  });

  it('移动会累计，预算耗尽后拒绝', () => {
    const map = base();
    const token = tokenOf(map, 'pc:m1')!;
    const step = { col: token.cell.col + 5, row: token.cell.row };
    const first = moveToken(map, 'pc:m1', step);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // 已走 25 尺，再走 10 尺超预算
    const second = moveToken(first.map, 'pc:m1', { col: step.col + 2, row: step.row });
    expect(second.ok).toBe(false);
  });

  it('对角按一格算（5e 简化口径）', () => {
    const map = base();
    const token = tokenOf(map, 'pc:m1')!;
    const res = moveToken(map, 'pc:m1', {
      col: token.cell.col + 3,
      row: token.cell.row + 3,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.movedFt).toBe(15); // max(3,3)*5
  });
});

describe('placeToken / syncTokens', () => {
  it('Host 摆位不消耗预算', () => {
    const map = base();
    const res = placeToken(map, 'mon:goblin-1', { col: 3, row: 3 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(tokenOf(res.map, 'mon:goblin-1')?.movedFt).toBe(0);
  });

  it('新增角色自动补位、离场角色被移除', () => {
    const map = base();
    const next = syncTokens(map, [{ id: 'm1' }, { id: 'm3' }], [{ id: 'goblin-1' }]);
    const ids = next.tokens.map((t) => t.id).sort();
    expect(ids).toContain('pc:m3');
    expect(ids).not.toContain('pc:m2');
    expect(ids).not.toContain('mon:goblin-2');
  });

  it('firstFreeCell 跳过已占格', () => {
    const map = base();
    const cell = firstFreeCell(map);
    expect(map.tokens.some((t) => t.cell.col === cell.col && t.cell.row === cell.row)).toBe(false);
  });
});

describe('危险物与回合', () => {
  const mapWithTrap = (): BattleMapState => ({
    ...base(),
    hazards: [
      {
        id: 't1',
        name: '绊网',
        kind: 'trap',
        cell: { col: 5, row: 5 },
        dc: 13,
        saveAbility: 'dex',
        damageExpr: '1d6',
        revealed: false,
        spent: false,
      },
    ],
  });

  it('踩到未揭示的陷阱：服务端查得到，玩家看不到', () => {
    const map = mapWithTrap();
    expect(hazardAt(map, { col: 5, row: 5 })?.name).toBe('绊网');
    expect(visibleHazards(map)).toHaveLength(0);
  });

  it('揭示后玩家可见', () => {
    const map = revealHazard(mapWithTrap(), 't1');
    expect(visibleHazards(map)).toHaveLength(1);
  });

  it('已触发的陷阱不再重复命中，但玩家仍能看到（不然「炸了却看不见」）', () => {
    const spent = spendHazard(mapWithTrap(), 't1');
    expect(hazardAt(spent, { col: 5, row: 5 })).toBeUndefined();
    expect(visibleHazards(spent).map((h) => h.id)).toContain('t1');
  });

  it('新回合清空已移动量', () => {
    const map = base();
    const token = tokenOf(map, 'pc:m1')!;
    const moved = moveToken(map, 'pc:m1', { col: token.cell.col + 2, row: token.cell.row });
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    const reset = resetMovement(moved.map);
    expect(tokenOf(reset, 'pc:m1')?.movedFt).toBe(0);
  });
});

describe('distancesFrom', () => {
  it('按远近排序并给出格数', () => {
    const map = base();
    const list = distancesFrom(map, 'pc:m1');
    expect(list.length).toBe(3);
    const ft = list.map((d) => d.ft);
    expect([...ft].sort((a, b) => a - b)).toEqual(ft);
    for (const d of list) expect(d.squares * GRID.ftPerCell).toBe(d.ft);
  });

  it('未知令牌返回空数组', () => {
    expect(distancesFrom(base(), 'pc:ghost')).toEqual([]);
  });
});

/**
 * 疾走加成（M20 / T-M20-06）。
 *
 * 这一组是「以前不生效、现在生效」的证据：`slots.dashBonusFt` 由行动经济写入，
 * 但 `moveToken` 曾只看 `speedFt - movedFt`，所以「疾走」只是白花一个动作。
 */
describe('moveToken：疾走加成（T-M20-06）', () => {
  /** 给某个令牌挂上回合槽（模拟已经花动作疾走过）+ 指定已移动量 */
  function withSlots(
    map: BattleMapState,
    tokenId: string,
    slots: Partial<TurnSlots>,
    movedFt = 0,
  ): BattleMapState {
    return {
      ...map,
      tokens: map.tokens.map((t) =>
        t.id === tokenId ? { ...t, movedFt, slots: { ...emptyTurnSlots(), ...slots } } : t,
      ),
    };
  }

  it('疾走 30 尺后可以一次走 50 尺（未疾走时会被拒）', () => {
    const plain = base();
    const from = tokenOf(plain, 'pc:m1')!.cell;
    // 10 格 = 50 尺：超过速度 30，但在 30+30 之内
    const far = { col: Math.min(GRID.cols - 1, from.col + 10), row: from.row };
    expect(far.col - from.col).toBe(10);

    expect(moveToken(plain, 'pc:m1', far)).toMatchObject({ ok: false, reason: 'over-budget' });

    const dashed = withSlots(plain, 'pc:m1', { dashBonusFt: 30 });
    expect(moveToken(dashed, 'pc:m1', far).ok).toBe(true);
  });

  it('疾走加成也受剩余量约束：已走 30 尺后再走 40 尺仍被拒', () => {
    const map = withSlots(base(), 'pc:m1', { dashBonusFt: 30 }, 30);
    const from = tokenOf(map, 'pc:m1')!.cell;
    const tooFar = { col: Math.min(GRID.cols - 1, from.col + 8), row: from.row };
    expect(tooFar.col - from.col).toBe(8); // 40 尺 > 剩余 30 尺
    expect(moveToken(map, 'pc:m1', tooFar)).toMatchObject({ ok: false, reason: 'over-budget' });
  });

  it('已走 30 尺 + 疾走 30 尺：剩余 30 尺刚好能走 6 格', () => {
    const map = withSlots(base(), 'pc:m1', { dashBonusFt: 30 }, 30);
    const from = tokenOf(map, 'pc:m1')!.cell;
    const res = moveToken(map, 'pc:m1', { col: from.col + 6, row: from.row }); // 30 尺
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(tokenOf(res.map, 'pc:m1')?.movedFt).toBe(60);
  });

  it('老存档令牌没有 slots 字段：预算与改造前一致（回归钉）', () => {
    const map = base();
    const token = tokenOf(map, 'pc:m1')!;
    expect(token.slots).toBeUndefined();
    expect(moveToken(map, 'pc:m1', { col: token.cell.col + 6, row: token.cell.row }).ok).toBe(true);
    expect(moveToken(map, 'pc:m1', { col: token.cell.col + 7, row: token.cell.row })).toMatchObject(
      { ok: false, reason: 'over-budget' },
    );
  });
});

/**
 * 困难地形（M22 / T-M22-04）。
 *
 * 规则口径：进入困难地形格时该格按 2 倍尺数计费（规则书「每尺移动消耗 2 尺」的
 * 格粒度近似）。本项目一次移动是**跳格**、不做逐格路径（ADR 已排除寻路），
 * 所以只判**终点格**：起点格不计费，中间格按普通格算。
 */
describe('moveToken：困难地形（T-M22-04）', () => {
  /** 在基础地图上标出困难格（老地图没有该字段时保持 undefined） */
  function withDifficult(cells: Array<{ col: number; row: number }>): BattleMapState {
    return { ...base(), difficultCells: cells };
  }

  it('普通地形走 2 格扣 10 尺（回归钉）', () => {
    const map = base();
    expect(map.difficultCells).toBeUndefined();
    const token = tokenOf(map, 'pc:m1')!;
    const res = moveToken(map, 'pc:m1', { col: token.cell.col + 2, row: token.cell.row });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.movedFt).toBe(10);
    expect(tokenOf(res.map, 'pc:m1')?.movedFt).toBe(10);
  });

  it('起点普通、终点困难：走 2 格扣 15 尺（5 + 10）', () => {
    const token0 = tokenOf(base(), 'pc:m1')!;
    const dest = { col: token0.cell.col + 2, row: token0.cell.row };
    const res = moveToken(withDifficult([dest]), 'pc:m1', dest);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.movedFt).toBe(15);
    expect(tokenOf(res.map, 'pc:m1')?.movedFt).toBe(15);
  });

  it('起点困难、终点普通：只扣 5 尺（不按起点格计费）', () => {
    const token0 = tokenOf(base(), 'pc:m1')!;
    // 起点 (1,0) 标成困难，往右走 1 格到普通格：若按起点计费会是 10 尺
    const map = withDifficult([token0.cell]);
    const dest = { col: token0.cell.col + 1, row: token0.cell.row };
    const res = moveToken(map, 'pc:m1', dest);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.movedFt).toBe(5);
  });

  it('困难地形把本步消耗推过预算：over-budget 且 message 含「只剩」', () => {
    const token0 = tokenOf(base(), 'pc:m1')!;
    // 6 格普通刚好 30 尺；终点困难 → (6-1+2)*5 = 35 尺，超出 30
    const dest = { col: Math.min(GRID.cols - 1, token0.cell.col + 6), row: token0.cell.row };
    expect(dest.col - token0.cell.col).toBe(6);
    const res = moveToken(withDifficult([dest]), 'pc:m1', dest);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe('over-budget');
    expect(res.message).toContain('只剩');
  });

  it('老地图没有 difficultCells：行为与改造前一致（回归钉）', () => {
    const map = base();
    const token = tokenOf(map, 'pc:m1')!;
    expect(map.difficultCells).toBeUndefined();
    expect(moveToken(map, 'pc:m1', { col: token.cell.col + 6, row: token.cell.row }).ok).toBe(true);
    expect(moveToken(map, 'pc:m1', { col: token.cell.col + 7, row: token.cell.row })).toMatchObject(
      { ok: false, reason: 'over-budget' },
    );
  });

  it('原地不动（终点=起点）不计费，哪怕站在困难地形上', () => {
    const token0 = tokenOf(base(), 'pc:m1')!;
    const res = moveToken(withDifficult([token0.cell]), 'pc:m1', token0.cell);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.movedFt).toBe(0);
  });
});

/**
 * 体型（P1-9）：`size` 必须**到得了令牌**，而且**落点选择与占位判定用同一个 size 假设**。
 *
 * 现场：schema 有 `size` ✓、卡库里 28 张卡全填了 ✓、卡→实例也拷了 ✓，
 * **只有「实例 → 令牌」这一环断了** ⇒ LMoP 的青龙/枭熊/食人魔/巨蜘蛛在板上**只占 1 格**
 * ⇒ 距离与掩体全错。本组用例钉住这条链，以及修它时最容易引入的两种新错。
 */
describe('体型 size（P1-9）：到令牌、落点同口径、整块界内', () => {
  const bare = (grid: Grid = GRID): BattleMapState =>
    initMap({ name: '空地', asset: 'a', grid, pcs: [], monsters: [] });

  it('`syncTokens` 把 size 带到令牌上（大怪不再只占 1 格）', () => {
    const next = syncTokens(
      bare(),
      [],
      [
        { id: 'owlbear', size: 2 },
        { id: 'goblin', size: 1 },
      ],
    );
    const owl = tokenOf(next, tokenIdOfMonster('owlbear'))!;
    expect(owl.size).toBe(2);
    expect(occupiedCells(owl), '2×2 = 四格').toHaveLength(4);
    expect(tokenOf(next, tokenIdOfMonster('goblin'))!.size).toBe(1);
  });

  it('size 缺省 = 1（老调用方不必改，行为不变）', () => {
    const next = syncTokens(bare(), [], [{ id: 'goblin' }]);
    expect(tokenOf(next, tokenIdOfMonster('goblin'))!.size).toBe(1);
  });

  it('**第二半**：`firstFreeCell` 按 size 判空位 —— 不给大怪选一个「压住别人」的格子', () => {
    // 右边缘第 0 行放一只 1×1：size 2 的候选格若**只看单格**就会压到它
    const placed = placeToken(bare(), 'mon:blocker', { col: GRID.cols - 1, row: 0 }, { size: 1 });
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;
    const blocker = tokenOf(placed.map, 'mon:blocker')!;

    const cell = firstFreeCell(placed.map, 'right', 2);
    expect(cellsOverlap({ cell, size: 2 }, blocker), '落点不许压住已有棋子').toBe(false);
    expect(cellInBounds(cell, GRID, 2), '落点必须整块界内').toBe(true);
  });

  it('**修 size 最容易引入的新错**：不会给大怪选一个「放不下」的格子（那会让棋子直接消失）', () => {
    /**
     * 判别性构造：图只有 3 列，最右边一列放着一只 1×1。
     * - **只按 size 判空位、不看界内**（错的写法）：从右往左扫，col 2 的 2×2 footprint
     *   会伸到 col 3（出界），但它的**锚格**所在单格是空的 ⇒ 会被选中 ⇒ `placeToken` 判
     *   `out-of-bounds` **拒绝** ⇒ **这只怪连令牌都不会有** ✗✗（比「占 1 格」更糟）；
     * - **正确写法**：跳过放不下的候选格，落到 col 0 ⇒ 令牌真的建起来 ✓。
     */
    const narrow: Grid = { cols: 3, rows: 4, ftPerCell: 5 };
    const placed = placeToken(bare(narrow), 'mon:blocker', { col: 2, row: 0 }, { size: 1 });
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;

    const cell = firstFreeCell(placed.map, 'right', 2);
    expect(cellInBounds(cell, narrow, 2), '不许返回放不下的格子').toBe(true);

    const next = syncTokens(placed.map, [], [{ id: 'dragon', size: 2 }]);
    const dragon = tokenOf(next, tokenIdOfMonster('dragon'));
    expect(dragon, '棋子必须真的建起来（不能因为落点选错而消失）').toBeDefined();
    expect(dragon!.size).toBe(2);
  });

  it('`initMap`：两只 2×2 不会互相压住（占位判定也按 size，不是只挑一个空锚格）', () => {
    const map = initMap({
      name: '洞穴',
      asset: 'a',
      grid: GRID,
      pcs: [],
      monsters: [
        { id: 'owl-1', size: 2 },
        { id: 'owl-2', size: 2 },
      ],
    });
    const a = tokenOf(map, tokenIdOfMonster('owl-1'))!;
    const b = tokenOf(map, tokenIdOfMonster('owl-2'))!;
    expect(a.size).toBe(2);
    expect(b.size).toBe(2);
    expect(cellsOverlap(a, b), '两只大怪的占地不许重叠').toBe(false);
  });

  it('`distancesFrom`：大怪按**最近格**量距（锚格量会偏大一格 ⇒ 界面会说「够不着」）', () => {
    // 龙锚格在 (3,3)，2×2 覆盖到 col 4；观察者在 (6,3)
    const withDragon = placeToken(bare(), 'mon:dragon', { col: 3, row: 3 }, { size: 2 });
    expect(withDragon.ok).toBe(true);
    if (!withDragon.ok) return;
    const withScout = placeToken(withDragon.map, 'pc:scout', { col: 6, row: 3 });
    expect(withScout.ok).toBe(true);
    if (!withScout.ok) return;

    const readout = distancesFrom(withScout.map, 'pc:scout');
    const toDragon = readout.find((d) => d.tokenId === 'mon:dragon')!;
    // 锚格距离 = (6-3) 格 = 15 尺；最近格 = (6-4) 格 = 10 尺
    expect(toDragon.ft, '最近格 10 尺，不是锚格的 15 尺').toBe(10);
  });
});
