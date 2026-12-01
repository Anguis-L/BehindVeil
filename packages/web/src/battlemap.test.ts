import { describe, expect, it } from 'vitest';
import {
  COVER_KINDS,
  COVER_LABELS,
  castAllowsDowned,
  castTargetSideOf,
  type BattleMapState,
  type CastTargetSide,
  type Spell,
} from '@behindveil/shared';
import {
  attackCandidates,
  castCandidates,
  castCounts,
  cellFromPoint,
  cellStyle,
  COVER_OPTIONS,
  distanceList,
  formatAttackResult,
  attackRejectMessage,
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

/**
 * 施法候选（M25 / P1-6）。
 *
 * 专用夹具（**不动 FIGHT**，避免扰动攻击候选那几条「只列敌对且未倒下」的回归钉）：
 * 有意放了**倒下的队友**与**倒下的敌人**——正是这次要修的两个盲区。
 */
describe('castCandidates', () => {
  const CAST_MAP: BattleMapState = {
    ...FIGHT,
    grid: { cols: 12, rows: 8, ftPerCell: 5 },
    tokens: [
      { id: 'pc:m1', cell: { col: 0, row: 0 }, size: 1, speedFt: 30, movedFt: 0 },
      { id: 'pc:m2', cell: { col: 1, row: 0 }, size: 1, speedFt: 30, movedFt: 0 },
      { id: 'pc:down', cell: { col: 2, row: 0 }, size: 1, speedFt: 0, movedFt: 0 },
      { id: 'mon:near', cell: { col: 1, row: 1 }, size: 1, speedFt: 30, movedFt: 0 },
      { id: 'mon:down', cell: { col: 2, row: 1 }, size: 1, speedFt: 0, movedFt: 0 },
      { id: 'mon:far', cell: { col: 4, row: 0 }, size: 1, speedFt: 30, movedFt: 0 },
    ],
  };
  const CAST_BOARD = {
    pcs: {
      m1: { sheet: { playerName: '阿尔德里克', hp: { current: 20, max: 28 } } },
      m2: { sheet: { playerName: '莉亚', hp: { current: 9, max: 9 } } },
      down: { sheet: { playerName: '倒地的希尔达', hp: { current: 0, max: 12 } } },
    },
    monsters: {
      near: { name: '近处地精', hp: { current: 7, max: 7 } },
      down: { name: '倒地地精', hp: { current: 0, max: 7 } },
      far: { name: '远处地精', hp: { current: 7, max: 7 } },
    },
  };
  const VIEWS = tokenViews(CAST_MAP, CAST_BOARD, 'm1');

  it('盟友侧：**包含施法者自己**与倒下的队友（祝福术对自己、疗伤术救倒地的人）', () => {
    const ids = castCandidates(VIEWS, 'pc:m1', {
      side: 'ally',
      allowDowned: true,
    }).map((c) => c.id);
    expect(ids).toEqual(['pc:m1', 'pc:m2', 'pc:down']);
    // 敌人一个都不在里面
    expect(ids).not.toContain('mon:near');
  });

  it('盟友侧 + 不允许倒下（enemy 语义的反面）：排除倒地队友', () => {
    const ids = castCandidates(VIEWS, 'pc:m1', {
      side: 'ally',
      allowDowned: false,
    }).map((c) => c.id);
    expect(ids).toEqual(['pc:m1', 'pc:m2']);
  });

  it('敌对侧：**与攻击候选同口径**——只列敌人、不列倒下的敌人', () => {
    const list = castCandidates(VIEWS, 'pc:m1', { side: 'enemy', allowDowned: false });
    expect(list.map((c) => c.id)).toEqual(['mon:near', 'mon:far']);
    // 与 attackCandidates 完全一致（同一套距离/档位/排序）
    expect(list).toEqual(attackCandidates(VIEWS, 'pc:m1'));
  });

  it('敌对侧 + 允许倒下（活化死尸：尸体 = 倒下的棋子）', () => {
    const ids = castCandidates(VIEWS, 'pc:m1', {
      side: 'enemy',
      allowDowned: true,
    }).map((c) => c.id);
    // 近处地精(0,0→1,1)=10 尺、倒地地精(0,0→2,1)=10 尺、远处地精=20 尺
    // 同距离按名字：倒地地精（倒）vs 近处地精（近）——按 zh-Hans-CN 排
    expect(ids).toContain('mon:down');
    expect(ids).toHaveLength(3);
    expect(ids).toContain('mon:near');
    expect(ids).toContain('mon:far');
  });

  it('自己倒下时不进盟友名单（倒地下无法施法）', () => {
    const ids = castCandidates(VIEWS, 'pc:down', { side: 'ally', allowDowned: true }).map(
      (c) => c.id,
    );
    expect(ids).not.toContain('pc:down');
    // 从倒地者所在格 (2,0) 看：莉亚 (1,0)=10 尺在前、阿尔德里克 (0,0)=20 尺在后
    expect(ids).toEqual(['pc:m2', 'pc:m1']);
  });

  it('距离与档位口径同 attackCandidates（ftPerCell 可覆盖）', () => {
    const list = castCandidates(VIEWS, 'pc:m1', {
      side: 'enemy',
      allowDowned: true,
      ftPerCell: 10,
    });
    expect(list.map((c) => c.band)).toEqual(['近身', '中距', '远距离']);
  });

  it('未知施法者返回空（不瞎猜）', () => {
    expect(castCandidates(VIEWS, 'pc:nobody', { side: 'ally', allowDowned: true })).toEqual([]);
  });

  it('castCounts：只说数量（同阵营**不含自己**、敌人含倒地与存活两个数）', () => {
    expect(castCounts(VIEWS, 'pc:m1')).toEqual({ allyTotal: 2, enemyTotal: 3, enemyAlive: 2 });
    expect(castCounts(VIEWS, 'pc:nobody')).toEqual({
      allyTotal: 0,
      enemyTotal: 0,
      enemyAlive: 0,
    });
  });

  /**
   * 6 条**抽取噪声的覆盖**在界面上的**候选列表**（M25 / P1-6）。
   *
   * 为什么这组必须存在：界面**没有别的办法指定目标**（不能手输令牌 id、不能点棋子当
   * 目标），所以「没列出来」= 「施不了」——判错一侧就是把法术拦死。
   * 这里按面板的**同一个调用**（`castTargetSideOf` → `castCandidates`）算候选，
   * 逐条钉住「该选到的令牌在列表里、不该选到的不在」。
   *
   * 覆盖表里那 6 条法术里，`seeming` / `awaken` / `maze` 不在牧师/战士的职业法术表上
   * （分别是吟游诗人/法师、吟游诗人/德鲁伊、法师的法术），沙盒里没有这两种施法者，
   * 所以它们只有这一层的钉子；其余三条另有真实 UI 走查。
   */
  describe('覆盖表的 6 条：候选侧与规则一致', () => {
    /** 只填判据用得到的字段的最小法术（其余字段与数据形状同构，避免测试自己造规则） */
    const spellLike = (over: Partial<Spell> & { id: string }): Spell => {
      const base: Spell = {
        id: over.id,
        name: over.id,
        enName: over.id,
        level: 1,
        school: '防护',
        classes: ['cleric'],
        castingTime: { kind: 'action', text: '动作' },
        range: { kind: 'ranged', ft: 60, text: '60尺' },
        components: { v: true, s: true, m: false },
        duration: { concentration: false, text: '立即' },
        ritual: false,
        resolution: 'save',
        reviewed: true,
      };
      return { ...base, ...over };
    };

    const sideOf = (id: string): CastTargetSide =>
      castTargetSideOf(spellLike({ id, resolution: 'save', targeting: 'creature' }));

    it('sanctuary / seeming / calm-emotions → 盟友侧（含自己，不含敌人）', () => {
      for (const id of ['sanctuary', 'seeming', 'calm-emotions']) {
        expect(sideOf(id)).toBe('ally');
        const ids = castCandidates(VIEWS, 'pc:m1', {
          side: 'ally',
          allowDowned: castAllowsDowned(spellLike({ id })),
        }).map((c) => c.id);
        expect(ids).toContain('pc:m1'); // 自己
        expect(ids).toContain('pc:m2');
        expect(ids).not.toContain('mon:near');
        expect(ids).not.toContain('mon:far');
      }
    });

    it('maze / awaken → 敌对侧（列得到敌人、列不到队友）', () => {
      for (const id of ['maze', 'awaken']) {
        expect(sideOf(id)).toBe('enemy');
        const ids = castCandidates(VIEWS, 'pc:m1', {
          side: 'enemy',
          allowDowned: castAllowsDowned(spellLike({ id })),
        }).map((c) => c.id);
        expect(ids).toContain('mon:near');
        expect(ids).not.toContain('pc:m2');
        expect(ids).not.toContain('mon:down'); // 这两条不允许选尸体
      }
    });

    it('animate-dead → 敌对侧 + **允许倒下的**（尸体 = 倒下的棋子）', () => {
      const animate = spellLike({ id: 'animate-dead' });
      expect(castTargetSideOf(animate)).toBe('enemy');
      const ids = castCandidates(VIEWS, 'pc:m1', {
        side: 'enemy',
        allowDowned: castAllowsDowned(animate),
      }).map((c) => c.id);
      expect(ids).toContain('mon:down'); // 这条**要**尸体
      expect(ids).toContain('mon:near');
      expect(ids).not.toContain('pc:m2');
    });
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

describe('attackRejectMessage（P3-④：被拒时要指向正确入口）', () => {
  const REJECT = '本回合的动作已经用过了';

  it('动作已用 + 有可攻击目标 ⇒ 追加「攻击请用右侧「攻击」面板」并说明是标准动作', () => {
    const msg = attackRejectMessage(REJECT, { hasAttackTargets: true });
    expect(msg).toContain(REJECT);
    expect(msg).toContain('攻击请用右侧「攻击」面板');
    expect(msg).toContain('标准动作');
  });

  it('没有可攻击目标时原样返回（不硬塞一句用不上的指路）', () => {
    expect(attackRejectMessage(REJECT, { hasAttackTargets: false })).toBe(REJECT);
  });

  it('不是「动作已用」的其它拒绝一律原样返回', () => {
    expect(attackRejectMessage('目标不在攻击范围', { hasAttackTargets: true })).toBe(
      '目标不在攻击范围',
    );
    expect(attackRejectMessage('全掩体不可被直接瞄准', { hasAttackTargets: true })).toBe(
      '全掩体不可被直接瞄准',
    );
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
