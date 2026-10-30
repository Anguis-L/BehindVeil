import { describe, expect, it } from 'vitest';
import { COVER_KINDS, COVER_LABELS, type BattleMapState } from '@behindveil/shared';
import {
  attackCandidates,
  cellFromPoint,
  cellStyle,
  COVER_OPTIONS,
  distanceList,
  formatAttackResult,
  gridBackground,
  isDifficultCell,
  mapImageUrl,
  mapVisibleToPlayer,
  movePreview,
  toggleDifficultCell,
  tokenViews,
  visibleHazardCells,
  withTokenCover,
} from './battlemap.js';

/**
 * 地图界面几何与读数（M17 前端）。
 *
 * 换算错一位，玩家就会点到隔壁格——这类 bug 在界面上很难肉眼发现，
 * 所以像素/格的换算必须逐条钉住。
 */

const MAP: BattleMapState = {
  name: '特里博尔小径',
  asset: 'maps/road.webp',
  moduleId: 'lost-mine-of-phandelver-5e',
  grid: { cols: 12, rows: 8, ftPerCell: 5 },
  tokens: [
    { id: 'pc:m1', cell: { col: 0, row: 0 }, size: 1, speedFt: 30, movedFt: 0 },
    { id: 'pc:m2', cell: { col: 1, row: 0 }, size: 1, speedFt: 25, movedFt: 10 },
    { id: 'mon:g1', cell: { col: 10, row: 4 }, size: 1, speedFt: 30, movedFt: 0 },
  ],
  hazards: [
    {
      id: 'h1',
      name: '绊网',
      kind: 'trap',
      cell: { col: 5, row: 5 },
      revealed: false,
      spent: false,
    },
    {
      id: 'h2',
      name: '毒气',
      kind: 'hazard',
      cell: { col: 6, row: 5 },
      revealed: true,
      spent: false,
    },
    {
      id: 'h3',
      name: '旧陷阱',
      kind: 'trap',
      cell: { col: 7, row: 5 },
      revealed: false,
      spent: true,
    },
  ],
  pois: [{ id: 'p1', name: '石山旅店', kind: 'town', cell: { col: 3, row: 3 }, acts: [] }],
  playerVisible: true,
};

const BOARD = {
  pcs: {
    m1: { sheet: { playerName: '阿尔德里克', hp: { current: 20, max: 28 } } },
    m2: { sheet: { playerName: '莉亚', hp: { current: 0, max: 9 } } },
  },
  monsters: {
    g1: { name: '地精', hp: { current: 3, max: 7 } },
  },
};

describe('cellStyle', () => {
  it('12×8 网格：一格宽 1/12、高一格 1/8', () => {
    const s = cellStyle({ col: 3, row: 2 }, MAP.grid);
    expect(s.left).toBe(`${(3 * 100) / 12}%`);
    expect(s.top).toBe(`${(2 * 100) / 8}%`);
    expect(s.width).toBe(`${100 / 12}%`);
    expect(s.height).toBe(`${100 / 8}%`);
  });

  it('大型令牌按格数放大', () => {
    const s = cellStyle({ col: 0, row: 0 }, MAP.grid, 2);
    expect(s.width).toBe(`${200 / 12}%`);
  });
});

describe('cellFromPoint', () => {
  it('落在某格内部换算正确', () => {
    const rect = { width: 1200, height: 800 }; // 每格 100×100 px
    expect(cellFromPoint({ x: 10, y: 10 }, rect, MAP.grid)).toEqual({ col: 0, row: 0 });
    expect(cellFromPoint({ x: 350, y: 250 }, rect, MAP.grid)).toEqual({ col: 3, row: 2 });
  });

  it('格子右/下边界仍属该格（闭区间）', () => {
    const rect = { width: 1200, height: 800 };
    expect(cellFromPoint({ x: 99, y: 99 }, rect, MAP.grid)).toEqual({ col: 0, row: 0 });
  });

  it('超出地图返回 null（不产生越界坐标）', () => {
    const rect = { width: 1200, height: 800 };
    expect(cellFromPoint({ x: 1200, y: 10 }, rect, MAP.grid)).toBeNull();
    expect(cellFromPoint({ x: -1, y: 10 }, rect, MAP.grid)).toBeNull();
  });

  it('容器尺寸为 0 时返回 null（避免除零）', () => {
    expect(cellFromPoint({ x: 1, y: 1 }, { width: 0, height: 0 }, MAP.grid)).toBeNull();
  });
});

describe('mapImageUrl', () => {
  it('拼出模组资源地址', () => {
    expect(mapImageUrl(MAP)).toBe('/modules/lost-mine-of-phandelver-5e/assets/maps/road.webp');
  });

  it('缺 moduleId 时返回 null（不猜模组）', () => {
    expect(mapImageUrl({ ...MAP, moduleId: undefined })).toBeNull();
  });

  it('路径分段做编码（含空格/中文安全）', () => {
    const map = { ...MAP, asset: 'maps/Cragmaw Castle.webp' };
    expect(mapImageUrl(map)).toContain('Cragmaw%20Castle.webp');
  });
});

describe('gridBackground', () => {
  it('两条渐变 + 格子尺寸', () => {
    const bg = gridBackground(MAP.grid);
    expect(bg.backgroundImage).toContain('linear-gradient(to right');
    expect(bg.backgroundImage).toContain('linear-gradient(to bottom');
    expect(bg.backgroundSize).toBe(`${100 / 12}% ${100 / 8}%`);
  });
});

describe('movePreview', () => {
  it('同格为原地不动', () => {
    expect(movePreview({ col: 1, row: 1 }, { col: 1, row: 1 }, MAP.grid, 30).label).toBe(
      '原地不动',
    );
  });

  it('对角按一格算', () => {
    const p = movePreview({ col: 0, row: 0 }, { col: 3, row: 3 }, MAP.grid, 30);
    expect(p.ft).toBe(15);
    expect(p.ok).toBe(true);
    expect(p.band).toBe('中距');
  });

  it('超预算时给提示（服务端仍会拒）', () => {
    const p = movePreview({ col: 0, row: 0 }, { col: 10, row: 0 }, MAP.grid, 30);
    expect(p.ft).toBe(50);
    expect(p.ok).toBe(false);
    expect(p.label).toContain('超出剩余移动');
  });
});

describe('tokenViews', () => {
  it('PC 与怪物都带名字、血量比例与倒地标记', () => {
    const views = tokenViews(MAP, BOARD, 'm1');
    const fighter = views.find((v) => v.id === 'pc:m1');
    expect(fighter?.label).toBe('阿尔德里克');
    expect(fighter?.hpRatio).toBeCloseTo(20 / 28, 5);
    expect(fighter?.mine).toBe(true);

    const cleric = views.find((v) => v.id === 'pc:m2');
    expect(cleric?.down).toBe(true); // 0 血
    expect(cleric?.mine).toBe(false);

    const goblin = views.find((v) => v.id === 'mon:g1');
    expect(goblin?.isPc).toBe(false);
    expect(goblin?.hpRatio).toBeCloseTo(3 / 7, 5);
  });

  it('状态板缺数据时不崩（名字退回 id）', () => {
    const views = tokenViews(MAP, null, 'm1');
    expect(views.find((v) => v.id === 'pc:m1')?.label).toBe('m1');
    expect(views.find((v) => v.id === 'mon:g1')?.hpRatio).toBeNull();
  });
});

describe('distanceList', () => {
  it('按远近排序并给语义档位', () => {
    const list = distanceList(MAP, 'pc:m1', { 'pc:m2': '莉亚', 'mon:g1': '地精' });
    expect(list.map((d) => d.label)).toEqual(['莉亚', '地精']);
    expect(list[0]?.ft).toBe(5);
    expect(list[0]?.band).toBe('近身');
    expect(list[1]?.band).toBe('远距离');
  });

  it('未知令牌返回空', () => {
    expect(distanceList(MAP, 'pc:x', {})).toEqual([]);
  });
});

describe('visibleHazardCells', () => {
  it('Host 看到全部（含未揭示）', () => {
    expect(visibleHazardCells(MAP, true)).toHaveLength(3);
  });

  it('玩家只看到已揭示或已触发的', () => {
    const ids = visibleHazardCells(MAP, false).map((h) => h.id);
    expect(ids).toContain('h2'); // revealed
    expect(ids).toContain('h3'); // spent
    expect(ids).not.toContain('h1'); // 未揭示
  });
});

describe('mapVisibleToPlayer', () => {
  it('没有地图时双方都看不到', () => {
    expect(mapVisibleToPlayer(undefined, true)).toBe(false);
    expect(mapVisibleToPlayer(undefined, false)).toBe(false);
  });

  it('Host 总能看；玩家看 playerVisible', () => {
    expect(mapVisibleToPlayer(MAP, true)).toBe(true);
    expect(mapVisibleToPlayer(MAP, false)).toBe(true);
    expect(mapVisibleToPlayer({ ...MAP, playerVisible: false }, false)).toBe(false);
  });
});

// ---- 攻击（T-M23-06a）----
// 目标候选与结果文案：界面只负责「选谁」与「把服务端结果读出来」，
// 命中/伤害/AC 一律不在这里算。

const FIGHT: BattleMapState = {
  name: '遭遇',
  asset: 'maps/fight.webp',
  grid: { cols: 12, rows: 8, ftPerCell: 5 },
  tokens: [
    { id: 'pc:m1', cell: { col: 0, row: 0 }, size: 1, speedFt: 30, movedFt: 0 },
    { id: 'pc:m2', cell: { col: 1, row: 1 }, size: 1, speedFt: 30, movedFt: 0 },
    { id: 'mon:near', cell: { col: 1, row: 0 }, size: 1, speedFt: 30, movedFt: 0 },
    { id: 'mon:mid', cell: { col: 3, row: 0 }, size: 1, speedFt: 30, movedFt: 0 },
    { id: 'mon:far', cell: { col: 6, row: 0 }, size: 1, speedFt: 30, movedFt: 0 },
    { id: 'mon:down', cell: { col: 0, row: 1 }, size: 1, speedFt: 30, movedFt: 0 },
  ],
  hazards: [],
  pois: [],
  playerVisible: true,
};

const FIGHT_BOARD = {
  pcs: {
    m1: { sheet: { playerName: '阿尔德里克', hp: { current: 20, max: 28 } } },
    m2: { sheet: { playerName: '莉亚', hp: { current: 9, max: 9 } } },
  },
  monsters: {
    near: { name: '近处地精', hp: { current: 7, max: 7 } },
    mid: { name: '中距地精', hp: { current: 7, max: 7 } },
    far: { name: '远处地精', hp: { current: 7, max: 7 } },
    down: { name: '倒地地精', hp: { current: 0, max: 7 } },
  },
};

const FIGHT_VIEWS = tokenViews(FIGHT, FIGHT_BOARD, 'm1');

describe('attackCandidates', () => {
  it('只把敌对且未倒下的目标算进候选（排除自己与队友）', () => {
    const ids = attackCandidates(FIGHT_VIEWS, 'pc:m1').map((c) => c.id);
    expect(ids).toEqual(['mon:near', 'mon:mid', 'mon:far']);
    expect(ids).not.toContain('pc:m2'); // 队友
    expect(ids).not.toContain('mon:down'); // 0 血
  });

  it('按距离升序，并给出与距离列表同口径的档位', () => {
    const list = attackCandidates(FIGHT_VIEWS, 'pc:m1');
    expect(list.map((c) => c.ft)).toEqual([5, 15, 30]);
    // 30 尺仍算「中距」（与 distanceList 的 ≤30 口径一致）
    expect(list.map((c) => c.band)).toEqual(['近身', '中距', '中距']);
    expect(list[0]?.label).toBe('近处地精');
  });

  it('怪物视角对称：敌人是 PC，且不含同阵营的怪物', () => {
    const ids = attackCandidates(FIGHT_VIEWS, 'mon:near').map((c) => c.id);
    expect(new Set(ids)).toEqual(new Set(['pc:m1', 'pc:m2']));
    expect(ids).not.toContain('mon:mid');
  });

  it('同距离按名字稳定排序（避免下拉顺序随机）', () => {
    const tieMap: BattleMapState = {
      ...FIGHT,
      tokens: [
        { id: 'pc:m1', cell: { col: 0, row: 0 }, size: 1, speedFt: 30, movedFt: 0 },
        { id: 'mon:yi', cell: { col: 0, row: 1 }, size: 1, speedFt: 30, movedFt: 0 },
        { id: 'mon:jia', cell: { col: 1, row: 0 }, size: 1, speedFt: 30, movedFt: 0 },
      ],
    };
    const tieBoard = {
      pcs: { m1: { sheet: { playerName: '阿尔德里克', hp: { current: 20, max: 28 } } } },
      monsters: {
        yi: { name: '乙怪', hp: { current: 5, max: 5 } },
        jia: { name: '甲怪', hp: { current: 5, max: 5 } },
      },
    };
    const list = attackCandidates(tokenViews(tieMap, tieBoard, 'm1'), 'pc:m1');
    expect(list.map((c) => c.id)).toEqual(['mon:jia', 'mon:yi']);
  });

  it('未知攻击者返回空（不瞎猜）', () => {
    expect(attackCandidates(FIGHT_VIEWS, 'pc:nobody')).toEqual([]);
  });

  it('ftPerCell 可覆盖：一格 10 尺时距离与档位一起变', () => {
    const list = attackCandidates(FIGHT_VIEWS, 'pc:m1', 10);
    expect(list.map((c) => c.ft)).toEqual([10, 30, 60]);
    expect(list.map((c) => c.band)).toEqual(['近身', '中距', '远距离']);
  });
});

describe('formatAttackResult', () => {
  it('未命中：伤害按 0 显示', () => {
    expect(
      formatAttackResult({
        ok: true,
        result: { hit: false, critical: false, effectiveAc: 15, damage: 0 },
      }),
    ).toBe('未命中 · 伤害 0 · AC 15');
  });

  it('命中：带伤害与含掩体的有效 AC', () => {
    expect(
      formatAttackResult({
        ok: true,
        result: { hit: true, critical: false, effectiveAc: 17, damage: 7 },
      }),
    ).toBe('命中 · 伤害 7 · AC 17');
  });

  it('重击：用重击后的伤害', () => {
    expect(
      formatAttackResult({
        ok: true,
        result: { hit: true, critical: true, effectiveAc: 13, damage: 14 },
      }),
    ).toBe('重击 · 伤害 14 · AC 13');
  });

  it('失败：直接显示服务端 message', () => {
    expect(formatAttackResult({ ok: false, message: '目标不在攻击范围' })).toBe('目标不在攻击范围');
  });

  it('失败但没有 message：给兜底文案', () => {
    expect(formatAttackResult({ ok: false })).toBe('攻击失败');
  });

  it('成功但没带 result：优先显示 message', () => {
    expect(formatAttackResult({ ok: true, message: '已结算' })).toBe('已结算');
    expect(formatAttackResult({ ok: true })).toContain('未返回结算结果');
  });

  it('根本没有回包（null/undefined）：不崩，给可读提示', () => {
    expect(formatAttackResult(null)).toBe('攻击未返回结果');
    expect(formatAttackResult(undefined)).toBe('攻击未返回结果');
  });
});

// ---- 掩体与困难地形（T-M23-06b）----
// 这两个字段服务端真的在读（planAttack 吃 cover、moveToken 按进入格计费），
// 界面编辑一旦改到入参对象，本地缓存会被污染、乐观锁 patch 也会带脏数据。

const TERRAIN_MAP: BattleMapState = {
  name: '地城',
  asset: 'maps/dungeon.webp',
  grid: { cols: 8, rows: 6, ftPerCell: 5 },
  tokens: [
    { id: 'pc:m1', cell: { col: 1, row: 1 }, size: 1, speedFt: 30, movedFt: 0 },
    { id: 'mon:g1', cell: { col: 5, row: 2 }, size: 1, speedFt: 30, movedFt: 0, cover: 'half' },
  ],
  hazards: [],
  pois: [],
  playerVisible: true,
};

describe('COVER_OPTIONS', () => {
  it('4 档掩体全部来自共享契约，中文名一致', () => {
    expect(COVER_OPTIONS).toHaveLength(4);
    expect(COVER_OPTIONS.map((o) => o.kind)).toEqual([...COVER_KINDS]);
    for (const opt of COVER_OPTIONS) expect(opt.label).toBe(COVER_LABELS[opt.kind]);
  });

  it('顺序是「无 → 半 → 四分之三 → 全」（下拉从轻到重）', () => {
    expect(COVER_OPTIONS.map((o) => o.kind)).toEqual(['none', 'half', 'three-quarters', 'total']);
    expect(COVER_OPTIONS[1]?.label).toBe('半掩体');
    expect(COVER_OPTIONS[3]?.label).toBe('全掩体');
  });
});

describe('withTokenCover', () => {
  it('只改目标令牌的 cover，其它令牌原样保留', () => {
    const next = withTokenCover(TERRAIN_MAP, 'pc:m1', 'three-quarters');
    expect(next.tokens.find((t) => t.id === 'pc:m1')?.cover).toBe('three-quarters');
    expect(next.tokens.find((t) => t.id === 'mon:g1')?.cover).toBe('half');
  });

  it('返回新 map，不改原 map（引用不相等，原对象逐字段不变）', () => {
    const before = JSON.parse(JSON.stringify(TERRAIN_MAP)) as BattleMapState;
    const next = withTokenCover(TERRAIN_MAP, 'pc:m1', 'half');
    expect(next).not.toBe(TERRAIN_MAP);
    expect(next.tokens).not.toBe(TERRAIN_MAP.tokens);
    expect(TERRAIN_MAP.tokens.find((t) => t.id === 'pc:m1')?.cover).toBeUndefined();
    expect(JSON.parse(JSON.stringify(TERRAIN_MAP))).toEqual(before);
    // 未改动的令牌保持同一引用（省得整表深拷贝）
    expect(next.tokens.find((t) => t.id === 'mon:g1')).toBe(
      TERRAIN_MAP.tokens.find((t) => t.id === 'mon:g1'),
    );
  });

  it("cover='none' 时删掉该键（契约 optional，缺省即无掩体）", () => {
    const next = withTokenCover(TERRAIN_MAP, 'mon:g1', 'none');
    const token = next.tokens.find((t) => t.id === 'mon:g1');
    expect(token !== undefined && 'cover' in token).toBe(false);
  });

  it('从无掩体改成有掩体，再改回 none：来回一致', () => {
    const covered = withTokenCover(TERRAIN_MAP, 'pc:m1', 'half');
    expect(covered.tokens.find((t) => t.id === 'pc:m1')?.cover).toBe('half');
    const cleared = withTokenCover(covered, 'pc:m1', 'none');
    const token = cleared.tokens.find((t) => t.id === 'pc:m1');
    expect(token !== undefined && 'cover' in token).toBe(false);
  });

  it('令牌不存在时原样返回同一个引用（调用方可据此判断没变化）', () => {
    expect(withTokenCover(TERRAIN_MAP, 'pc:nobody', 'half')).toBe(TERRAIN_MAP);
  });

  it('保留令牌的其它字段（格子/尺寸/资源槽都不丢）', () => {
    const withSlots: BattleMapState = {
      ...TERRAIN_MAP,
      tokens: [
        {
          id: 'pc:m1',
          cell: { col: 1, row: 1 },
          size: 2,
          speedFt: 25,
          movedFt: 10,
          slots: {
            actionUsed: true,
            bonusUsed: false,
            reactionUsed: false,
            dashBonusFt: 0,
            disengaged: false,
            dodging: false,
            spellSlotUsed: 0,
          },
        },
      ],
    };
    const token = withTokenCover(withSlots, 'pc:m1', 'half').tokens[0];
    expect(token?.size).toBe(2);
    expect(token?.speedFt).toBe(25);
    expect(token?.slots?.actionUsed).toBe(true);
    expect(token?.cover).toBe('half');
  });
});

describe('isDifficultCell', () => {
  it('没有 difficultCells 字段（老存档）视为没有困难地形', () => {
    expect(isDifficultCell(TERRAIN_MAP, { col: 2, row: 3 })).toBe(false);
  });

  it('命中已有格返回 true，其它格 false', () => {
    const map: BattleMapState = { ...TERRAIN_MAP, difficultCells: [{ col: 2, row: 3 }] };
    expect(isDifficultCell(map, { col: 2, row: 3 })).toBe(true);
    expect(isDifficultCell(map, { col: 3, row: 2 })).toBe(false);
  });
});

describe('toggleDifficultCell', () => {
  it('没有该格时追加，返回新 map 且不改入参', () => {
    const before = JSON.parse(JSON.stringify(TERRAIN_MAP)) as BattleMapState;
    const next = toggleDifficultCell(TERRAIN_MAP, { col: 2, row: 3 });
    expect(next.difficultCells).toEqual([{ col: 2, row: 3 }]);
    expect(next).not.toBe(TERRAIN_MAP);
    expect(JSON.parse(JSON.stringify(TERRAIN_MAP))).toEqual(before);
    expect(TERRAIN_MAP.difficultCells).toBeUndefined();
  });

  it('已有该格时删除（只删它，别的格保留且保序）', () => {
    const map: BattleMapState = {
      ...TERRAIN_MAP,
      difficultCells: [
        { col: 0, row: 0 },
        { col: 2, row: 3 },
        { col: 6, row: 1 },
      ],
    };
    const next = toggleDifficultCell(map, { col: 2, row: 3 });
    expect(next.difficultCells).toEqual([
      { col: 0, row: 0 },
      { col: 6, row: 1 },
    ]);
    expect(map.difficultCells).toHaveLength(3); // 入参没被改
  });

  it('追加时保持既有顺序（新格在末尾）', () => {
    const map: BattleMapState = {
      ...TERRAIN_MAP,
      difficultCells: [{ col: 0, row: 0 }],
    };
    expect(toggleDifficultCell(map, { col: 1, row: 4 }).difficultCells).toEqual([
      { col: 0, row: 0 },
      { col: 1, row: 4 },
    ]);
  });

  it('连点两次回到原状态（幂等切换）', () => {
    const once = toggleDifficultCell(TERRAIN_MAP, { col: 4, row: 2 });
    const twice = toggleDifficultCell(once, { col: 4, row: 2 });
    expect(twice.difficultCells).toEqual([]);
    expect(isDifficultCell(twice, { col: 4, row: 2 })).toBe(false);
  });

  it('存量数据有重复时，切换一次把重复一并清掉（去重）', () => {
    const map: BattleMapState = {
      ...TERRAIN_MAP,
      difficultCells: [
        { col: 2, row: 3 },
        { col: 2, row: 3 },
        { col: 0, row: 0 },
      ],
    };
    expect(toggleDifficultCell(map, { col: 2, row: 3 }).difficultCells).toEqual([
      { col: 0, row: 0 },
    ]);
  });

  it('新格是拷贝进来的（改返回值不会影响调用方传的 cell 对象）', () => {
    const cell = { col: 3, row: 1 };
    const next = toggleDifficultCell(TERRAIN_MAP, cell);
    expect(next.difficultCells?.[0]).not.toBe(cell);
    expect(next.difficultCells?.[0]).toEqual({ col: 3, row: 1 });
  });

  it('地图其它字段原样保留（令牌/网格/可见性都不动）', () => {
    const next = toggleDifficultCell(TERRAIN_MAP, { col: 0, row: 5 });
    expect(next.tokens).toBe(TERRAIN_MAP.tokens);
    expect(next.grid).toBe(TERRAIN_MAP.grid);
    expect(next.playerVisible).toBe(true);
  });
});
