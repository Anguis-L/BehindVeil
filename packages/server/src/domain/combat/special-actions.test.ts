import { describe, expect, it } from 'vitest';
import type {
  BattleMapState,
  ConditionState,
  Monster,
  MonsterAction,
  StateBoard,
} from '@behindveil/shared';
import {
  applyRechargeRolls,
  applySpecialActionRolls,
  describeSpecialAction,
  mergeTacticalOptions,
  planSpecialAction,
  readyActions,
  SPECIAL_ACTION_SCORE_CAP,
  specialActionOptions,
  specialActionStatusPatch,
} from './special-actions.js';
import { MAX_IN_REACH_ATTACK_SCORE, SCORE } from './tactics.js';

/**
 * 怪物特殊动作（M25 / P1-1）。
 *
 * 这里钉的是**引擎口径**：锥形覆盖与方向、区域型只掷一次伤害、成功半伤与抗性的先后、
 * 充能门槛、以及「吐息替代整个攻击动作」。数据侧的数值回核在 `monster-cards.test.ts`。
 *
 * 数值与怪物卡同源（LMoP 原文回核）：
 * - 毒牙毒息：30 尺锥、DC 14 体质、12d6 毒素、成功半伤、充能 5–6；
 * - 诺西克腐化凝视：30 尺单体、DC 12 体质、3d6 黯蚀、**不附中毒**；
 * - 旁观者眼波：90 尺、每回合至多 2 道、DC 13、麻痹/恐惧各 1 分钟；
 * - 怨灵生命汲取：+5 命中 3d8+3 黯蚀，命中后 DC 13 体质，失败则生命上限降低。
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

const PC_A = {
  rulebook: 'dnd5e' as const,
  playerName: '爱丽丝',
  occupation: '',
  abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
  proficiencyBonus: 2,
  ac: 15,
  hp: { max: 20, current: 20 },
  proficientSkills: [],
  proficientSaves: [],
};

const PC_B = { ...PC_A, playerName: '鲍勃', hp: { max: 8, current: 8 } };

function boardWith(over: Partial<StateBoard> = {}): StateBoard {
  return {
    version: 1,
    pcs: {
      m1: { sheet: PC_A, conditions: [], resources: [] },
      m2: { sheet: PC_B, conditions: [], resources: [] },
    },
    scene: { name: '', time: '', publicDesc: '' },
    facts: [],
    monsters: { dragon: dragon() },
    updatedAt: '2026-10-31T00:00:00.000Z',
    ...over,
  };
}

// ---- 卡数据（与 monster-cards 的同源数值）----

const POISON_BREATH: MonsterAction = {
  id: 'poison-breath',
  name: '毒息',
  kind: 'save',
  area: { shape: 'cone', ft: 30, widthFt: 30, originIncluded: false },
  save: { ability: 'con', dc: 14 },
  damage: { expr: '12d6', type: 'poison', halfOnSuccess: true },
  recharge: { min: 5 },
  consumesTurn: true,
};

const ROTTING_GAZE: MonsterAction = {
  id: 'rotting-gaze',
  name: '腐化凝视',
  kind: 'save',
  rangeFt: 30,
  save: { ability: 'con', dc: 12 },
  damage: { expr: '3d6', type: 'necrotic' },
  consumesTurn: true,
};

const EYE_RAYS: MonsterAction = {
  id: 'eye-rays',
  name: '眼波射线',
  kind: 'rays',
  rangeFt: 90,
  raysPerTurn: 2,
  rays: [
    {
      id: 'wounding',
      name: '致伤射线',
      save: { ability: 'con', dc: 13 },
      damage: { expr: '3d10', type: 'necrotic', halfOnSuccess: true },
    },
    {
      id: 'paralyzing',
      name: '麻痹射线',
      save: { ability: 'con', dc: 13 },
      condition: { id: 'paralyzed', rounds: 10, note: '每回合结束可重掷 DC 13 体质' },
    },
    {
      id: 'fear',
      name: '恐惧射线',
      save: { ability: 'wis', dc: 13 },
      condition: { id: 'frightened', rounds: 10, note: '旁观者可见时重掷有劣势' },
    },
    { id: 'confusion', name: '困惑射线', save: { ability: 'wis', dc: 13 } },
  ],
  consumesTurn: true,
};

const LIFE_DRAIN: MonsterAction = {
  id: 'life-drain',
  name: '生命汲取',
  kind: 'attack',
  attackBonus: 5,
  damage: { expr: '3d8+3', type: 'necrotic' },
  rider: { save: { ability: 'con', dc: 13 }, effect: 'reduce-hp-max' },
  consumesTurn: true,
};

function dragon(over: Partial<Monster> = {}): Monster {
  return {
    id: 'dragon',
    name: '青年青龙（毒牙）',
    ac: 18,
    hp: { max: 136, current: 136 },
    attackBonus: 7,
    damageExpr: '2d10+4',
    damageType: 'piercing',
    attacksPerTurn: 3,
    reachFt: 10,
    immunities: ['poison'],
    actions: [POISON_BREATH],
    ...over,
  };
}

function nothic(over: Partial<Monster> = {}): Monster {
  return {
    id: 'nothic',
    name: '诺西克',
    ac: 15,
    hp: { max: 45, current: 45 },
    attackBonus: 4,
    actions: [ROTTING_GAZE],
    ...over,
  };
}

describe('毒牙毒息（区域型强制豁免）', () => {
  const board = boardWith();
  const actor = 'mon:dragon';

  it('锥形覆盖按方向算：正面 30 尺内命中，背后与 35 尺外不命中', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 3, row: 0 }, // 15 尺正东 → 锥内
      { id: 'pc:m2', col: 0, row: 3 }, // 15 尺正南 → 与东向夹角 90° → 锥外
    ]);
    const r = planSpecialAction({
      action: POISON_BREATH,
      actorTokenId: actor,
      board,
      map,
      targetTokenIds: ['pc:m1'],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.targets.map((t) => t.tokenId)).toEqual(['pc:m1']);
  });

  it('35 尺外的目标不在 30 尺锥内', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 7, row: 0 },
    ]);
    const r = planSpecialAction({
      action: POISON_BREATH,
      actorTokenId: actor,
      board,
      map,
      targetTokenIds: ['pc:m1'],
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('no-target');
  });

  it('每个被覆盖者各掷一次豁免，伤害骰**只掷一次**（区域共享）', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 2, row: 0 },
      { id: 'pc:m2', col: 3, row: 0 },
    ]);
    const r = planSpecialAction({
      action: POISON_BREATH,
      actorTokenId: actor,
      board,
      map,
      targetTokenIds: ['pc:m1'],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.targets).toHaveLength(2);
    expect(r.plan.rolls.filter((x) => x.purpose === 'save')).toHaveLength(2);
    expect(r.plan.rolls.filter((x) => x.purpose === 'damage')).toHaveLength(1);
    // 豁免 DC 与目标修正进骰式：CON 14（+2）、无熟练 → 1d20+2>=14
    expect(r.plan.rolls[0]?.expr).toBe('1d20+2>=14');
  });

  it('祝福术：被祝福的目标吃吐息 → 豁免骰式**多一条 1d4**（P2-10，怪物特殊动作那条路）', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 2, row: 0 },
    ]);
    // 「被祝福」= 状态板上那条 PC 带上了 `attackSaveBonusExpr: '1d4'` 的持续效果
    const blessed = {
      ...board,
      pcs: {
        ...board.pcs,
        m1: {
          ...board.pcs['m1']!,
          spellEffects: [
            {
              id: 'bless',
              label: '祝福术',
              attackSaveBonusExpr: '1d4',
              expiresOn: 'concentration' as const,
            },
          ],
        },
      },
    };
    const blessPlan = planSpecialAction({
      action: POISON_BREATH,
      actorTokenId: actor,
      board: blessed,
      map,
      targetTokenIds: ['pc:m1'],
    });
    if (!blessPlan.ok) throw new Error('计划失败');
    // 未被祝福时是 `1d20+2>=14`（上一条用例）→ 祝福后**多一条独立骰**，不是把 +2 改成 +2.5
    expect(blessPlan.plan.rolls[0]?.expr).toBe('1d20+2+1d4>=14');
  });

  it('成功半伤向下取整，再套抗性（顺序不能反）', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 2, row: 0 }, // 成功 → 21
      { id: 'pc:m2', col: 3, row: 0 }, // 失败 → 42
    ]);
    const plan = planSpecialAction({
      action: POISON_BREATH,
      actorTokenId: actor,
      board,
      map,
      targetTokenIds: ['pc:m1'],
    });
    if (!plan.ok) throw new Error('计划失败');
    const r = applySpecialActionRolls({
      plan: plan.plan,
      board,
      rolled: [
        { total: 20, success: true },
        { total: 3, success: false },
        { total: 42 }, // 12d6 掷出 42
      ],
    });
    const a = r.outcomes.find((o) => o.tokenId === 'pc:m1');
    const b = r.outcomes.find((o) => o.tokenId === 'pc:m2');
    expect(a?.rawDamage).toBe(42);
    expect(a?.halved).toBe(true);
    expect(a?.finalDamage).toBe(21); // 42 → 半伤 21（向下取整）
    expect(b?.finalDamage).toBe(42);
    expect(r.summary).toContain('毒息');
  });

  it('目标免疫毒素时最终伤害为 0（半伤之后才套免疫）', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'mon:grunt', col: 2, row: 0 },
    ]);
    const poisoned = {
      ...dragon({ id: 'grunt', name: '绿龙幼崽', immunities: ['poison'], actions: [] }),
    };
    const board2 = boardWith({ monsters: { dragon: dragon(), grunt: poisoned } });
    const plan = planSpecialAction({
      action: POISON_BREATH,
      actorTokenId: actor,
      board: board2,
      map,
      targetTokenIds: ['mon:grunt'],
    });
    if (!plan.ok) throw new Error('计划失败');
    const r = applySpecialActionRolls({
      plan: plan.plan,
      board: board2,
      rolled: [{ total: 20, success: true }, { total: 42 }],
    });
    expect(r.outcomes[0]?.finalDamage).toBe(0);
  });

  it('充能：用掉后不再可用，d6 掷出 ≥5 才恢复', () => {
    const spent: Monster = { ...dragon(), rechargeSpent: ['poison-breath'] };
    expect(readyActions(spent)).toHaveLength(0);
    const low = applyRechargeRolls(spent, [{ actionId: 'poison-breath', face: 4 }]);
    expect(low.recovered).toEqual([]);
    expect(low.spent).toEqual(['poison-breath']);
    const high = applyRechargeRolls(spent, [{ actionId: 'poison-breath', face: 5 }]);
    expect(high.recovered).toEqual(['poison-breath']);
    expect(high.spent).toEqual([]);
  });

  it('充能中的动作不生成候选（KP 看不到用不了的招）', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 2, row: 0 },
    ]);
    const ready = specialActionOptions({
      monster: dragon(),
      actorTokenId: actor,
      board: boardWith(),
      map,
      enemies: [{ tokenId: 'pc:m1' }],
    });
    expect(ready).toHaveLength(1);
    expect(ready[0]?.kind).toBe('special');
    expect(ready[0]?.actionId).toBe('poison-breath');
    // 单目标时与「原地攻击」同分（70 + 12×0）：按既有「同分取先生成」的规则，
    // 这一回合会选普通攻击。⚠️ 若希望 KP 单目标也优先吐息，改基准即可（见交付说明）。
    expect(ready[0]?.score).toBe(70);
    const recharging = specialActionOptions({
      monster: { ...dragon(), rechargeSpent: ['poison-breath'] },
      actorTokenId: actor,
      board: boardWith(),
      map,
      enemies: [{ tokenId: 'pc:m1' }],
    });
    expect(recharging).toEqual([]);
  });

  it('锥内还有友军时写进 risk 并扣分', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 2, row: 0 },
      { id: 'mon:grunt', col: 3, row: 0 }, // 站在锥内的友军
    ]);
    const board2 = boardWith({
      monsters: { dragon: dragon(), grunt: dragon({ id: 'grunt', actions: [] }) },
    });
    const options = specialActionOptions({
      monster: dragon(),
      actorTokenId: actor,
      board: board2,
      map,
      enemies: [{ tokenId: 'pc:m1' }],
    });
    expect(options[0]?.risk).toContain('友军');
    // 70 + 12×0 − 20 = 50：低于「原地攻击」的 70，KP 会宁愿普通攻击也不烧自己人
    expect(options[0]?.score).toBe(50);
  });
});

describe('诺西克腐化凝视（单体豁免，原文不附中毒）', () => {
  const board = boardWith({ monsters: { nothic: nothic() } });
  const actor = 'mon:nothic';

  it('30 尺内单体：一次豁免 + 一次伤害，DC 12 体质', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 4, row: 0 }, // 20 尺
    ]);
    const r = planSpecialAction({
      action: ROTTING_GAZE,
      actorTokenId: actor,
      board,
      map,
      targetTokenIds: ['pc:m1'],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.rolls.map((x) => x.purpose)).toEqual(['save', 'damage']);
    expect(r.plan.rolls[0]?.expr).toBe('1d20+2>=12');
    expect(r.plan.rolls[1]?.expr).toBe('3d6');
  });

  it('超出 30 尺射程 → 拒绝（不静默改成近战）', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 7, row: 0 }, // 35 尺
    ]);
    const r = planSpecialAction({
      action: ROTTING_GAZE,
      actorTokenId: actor,
      board,
      map,
      targetTokenIds: ['pc:m1'],
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('target-out-of-range');
  });

  it('失败**不**附加中毒状态（原文只说伤害，没有状态）', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 4, row: 0 },
    ]);
    const plan = planSpecialAction({
      action: ROTTING_GAZE,
      actorTokenId: actor,
      board,
      map,
      targetTokenIds: ['pc:m1'],
    });
    if (!plan.ok) throw new Error('计划失败');
    const r = applySpecialActionRolls({
      plan: plan.plan,
      board,
      rolled: [{ total: 5, success: false }, { total: 10 }],
    });
    expect(r.outcomes[0]?.finalDamage).toBe(10);
    expect(r.outcomes[0]?.condition).toBeUndefined();
  });

  /**
   * **P0-14 核心**：原文「目标必须成功通过一次 DC 12 的体质豁免检定以抵抗此魔法，
   * **否则**受到 10（3d6）死灵伤害。」⇒ **成功 = 抵抗住 = 0 伤害** ✓。
   * 修之前这里打**全额** ✗（实测探针：`finalDamage = 10`）。
   */
  it('【P0-14】豁免成功 ⇒ **未受伤害**（0），不是全额', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 4, row: 0 },
    ]);
    const plan = planSpecialAction({
      action: ROTTING_GAZE,
      actorTokenId: actor,
      board,
      map,
      targetTokenIds: ['pc:m1'],
    });
    if (!plan.ok) throw new Error('计划失败');
    const r = applySpecialActionRolls({
      plan: plan.plan,
      board,
      rolled: [{ total: 20, success: true }, { total: 10 }],
    });
    expect(r.outcomes[0]?.finalDamage, '成功豁免即免伤').toBe(0);
    expect(r.outcomes[0]?.halved).toBe(false);
    expect(r.outcomes[0]?.steps.join()).toContain('未受伤害');
  });

  /** 防回归：毒息（`halfOnSuccess: true`）成功仍是**半伤**，不是 0、不是全额 */
  it('【P0-14 防回归】`halfOnSuccess:true` 的毒息 ⇒ 成功半伤（向下取整）', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 2, row: 0 },
    ]);
    const plan = planSpecialAction({
      action: POISON_BREATH,
      actorTokenId: actor,
      board,
      map,
      targetTokenIds: ['pc:m1'],
    });
    if (!plan.ok) throw new Error('计划失败');
    const r = applySpecialActionRolls({
      plan: plan.plan,
      board,
      rolled: [{ total: 20, success: true }, { total: 21 }],
    });
    expect(r.outcomes[0]?.finalDamage).toBe(10);
    expect(r.outcomes[0]?.halved).toBe(true);
    expect(r.outcomes[0]?.steps.join()).toContain('伤害减半');
  });

  /** 防回归：失败 ⇒ 全额 ✓ */
  it('【P0-14 防回归】豁免失败 ⇒ 全额', () => {
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 4, row: 0 },
    ]);
    const plan = planSpecialAction({
      action: ROTTING_GAZE,
      actorTokenId: actor,
      board,
      map,
      targetTokenIds: ['pc:m1'],
    });
    if (!plan.ok) throw new Error('计划失败');
    const r = applySpecialActionRolls({
      plan: plan.plan,
      board,
      rolled: [{ total: 3, success: false }, { total: 10 }],
    });
    expect(r.outcomes[0]?.finalDamage).toBe(10);
  });
});

describe('旁观者眼波（多道射线，各自豁免）', () => {
  const actor = 'mon:spectator';
  const spectator: Monster = {
    id: 'spectator',
    name: '旁观者',
    ac: 14,
    hp: { max: 39, current: 39 },
    attackBonus: 1,
    actions: [EYE_RAYS],
  };

  it('每回合至多 2 道、每道各自豁免与伤害，每道只能用一次', () => {
    const board = boardWith({ monsters: { spectator } });
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 4, row: 0 },
      { id: 'pc:m2', col: 5, row: 0 },
    ]);
    const r = planSpecialAction({
      action: EYE_RAYS,
      actorTokenId: actor,
      board,
      map,
      targetTokenIds: ['pc:m1', 'pc:m2'],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.rays).toHaveLength(2);
    expect(new Set(r.plan.rays.map((x) => x.rayId)).size).toBe(2); // 每道只能用一次
    // 第 1 道致伤（豁免 + 伤害）、第 2 道麻痹（只有豁免）
    expect(r.plan.rolls.map((x) => x.purpose)).toEqual(['save', 'damage', 'save']);
  });

  it('麻痹射线失败附加「麻痹 1 分钟」（rounds=10，不建计时器）', () => {
    const board = boardWith({ monsters: { spectator } });
    const map = mapWith([
      { id: actor, col: 0, row: 0 },
      { id: 'pc:m1', col: 4, row: 0 },
      { id: 'pc:m2', col: 5, row: 0 },
    ]);
    const plan = planSpecialAction({
      action: EYE_RAYS,
      actorTokenId: actor,
      board,
      map,
      targetTokenIds: ['pc:m1', 'pc:m2'],
    });
    if (!plan.ok) throw new Error('计划失败');
    const r = applySpecialActionRolls({
      plan: plan.plan,
      board,
      rolled: [
        { total: 20, success: true }, // 致伤射线：成功 → 半伤
        { total: 30 },
        { total: 3, success: false }, // 麻痹射线：失败 → 麻痹
      ],
    });
    const a = r.outcomes.find((o) => o.tokenId === 'pc:m1');
    const b = r.outcomes.find((o) => o.tokenId === 'pc:m2');
    expect(a?.finalDamage).toBe(15); // 3d10 掷 30 → 半伤 15
    expect(b?.condition?.id).toBe('paralyzed');
    expect(b?.condition?.rounds).toBe(10);
    expect(b?.condition?.note).toContain('重掷');
  });

  it('状态补丁把状态落到 PC（rounds 记数字，长休之外不自动消失）', () => {
    const board = boardWith({ monsters: { spectator } });
    const patch = specialActionStatusPatch(board, [
      { tokenId: 'pc:m1', condition: { id: 'paralyzed', rounds: 10, note: '每回合结束可重掷' } },
    ]);
    const pc = patch.pcs?.['m1'];
    expect(pc?.conditions.at(-1)).toEqual({
      label: '每回合结束可重掷',
      id: 'paralyzed',
      rounds: 10,
    });
  });
});

describe('怨灵生命汲取（命中 + 附带豁免 → 生命上限降低）', () => {
  const actor = 'mon:wraith';
  const wraith: Monster = {
    id: 'wraith',
    name: '怨灵',
    ac: 13,
    hp: { max: 67, current: 67 },
    attackBonus: 5,
    damageExpr: '3d8+3',
    damageType: 'necrotic',
    actions: [LIFE_DRAIN],
  };
  const board = boardWith({ monsters: { wraith } });
  const map = mapWith([
    { id: actor, col: 0, row: 0 },
    { id: 'pc:m1', col: 1, row: 0 },
  ]);
  const plan = () => {
    const r = planSpecialAction({
      action: LIFE_DRAIN,
      actorTokenId: actor,
      board,
      map,
      targetTokenIds: ['pc:m1'],
    });
    if (!r.ok) throw new Error(`计划失败：${r.reason}`);
    return r.plan;
  };

  it('计划是「攻击 → 伤害 → 命中后豁免」三步', () => {
    expect(plan().rolls.map((x) => x.purpose)).toEqual(['attack', 'damage', 'rider-save']);
    expect(plan().rolls[0]?.expr).toBe('1d20+5>=15');
    expect(plan().rolls[1]?.expr).toBe('3d8+3');
    expect(plan().rolls[2]?.expr).toBe('1d20+2>=13');
  });

  it('命中 + 豁免失败 → 上限降低量等于本次伤害', () => {
    const r = applySpecialActionRolls({
      plan: plan(),
      board,
      rolled: [{ total: 18, success: true }, { total: 16 }, { total: 5, success: false }],
    });
    expect(r.outcomes[0]?.finalDamage).toBe(16);
    expect(r.outcomes[0]?.hpMaxReduction).toBe(16);
  });

  it('命中 + 豁免成功 → 伤害照旧（全额），但**不**降低上限', () => {
    const r = applySpecialActionRolls({
      plan: plan(),
      board,
      rolled: [{ total: 18, success: true }, { total: 16 }, { total: 20, success: true }],
    });
    expect(r.outcomes[0]?.finalDamage).toBe(16);
    expect(r.outcomes[0]?.hpMaxReduction).toBeUndefined();
  });

  it('未命中 → 既无伤害也无上限降低（rider 不生效）', () => {
    const r = applySpecialActionRolls({
      plan: plan(),
      board,
      rolled: [{ total: 3, success: false }, { total: 16 }, { total: 5, success: false }],
    });
    expect(r.outcomes[0]?.hit).toBe(false);
    expect(r.outcomes[0]?.finalDamage).toBeUndefined();
    expect(r.outcomes[0]?.hpMaxReduction).toBeUndefined();
  });

  it('上限削减的补丁：真的减在 hp.max 上、累加进 hpMaxReduction、当前值跟着压下去', () => {
    const patch = specialActionStatusPatch(board, [{ tokenId: 'pc:m1', hpMaxReduction: 16 }]);
    const pc = patch.pcs?.['m1'];
    expect(pc?.sheet.rulebook === 'dnd5e' && pc.sheet.hp).toEqual({ max: 4, current: 4 });
    expect(pc?.hpMaxReduction).toBe(16);
  });
});

/**
 * P1-10：**怪物的豁免不是永远 +0**。
 *
 * 现场：`saveBaseOf` 对怪物**一直** `return { base: 0 }` ✗（并如实标注 ✓）——
 * 而 LMoP 附录的数据块里**有六维与豁免行**（`00.development/lmop-zh/b0.md` 邪恶法师
 * `豁免 INT +5, WIS +3` ✓）⇒ 把源头填进卡就不再需要编 ✓。
 *
 * 本组钉**唯一的判据层**（`saveBaseOf`）：有值用它、没值**逐字保留旧行为** ✓。
 * 另三条结算路径（法术 / 陷阱 / 专注）在网关层各有用例 —— 四条缺一条就是「修一半」✗。
 */
describe('怪物豁免按卡上的 saveBonus（P1-10）', () => {
  const actor = 'mon:dragon';
  const map = mapWith([
    { id: actor, col: 0, row: 0 },
    { id: 'mon:foe', col: 2, row: 0 },
  ]);

  /** 目标是一只**怪**（不是 PC）——这才是原先永远 +0 的那条路 */
  const boardWithFoe = (saveBonus?: Record<string, number>): StateBoard =>
    boardWith({
      monsters: {
        dragon: dragon(),
        foe: {
          ...dragon(),
          id: 'foe',
          name: '目标怪',
          actions: [],
          ...(saveBonus !== undefined ? { saveBonus } : {}),
        },
      },
    } as Partial<StateBoard>);

  const planAtFoe = (saveBonus?: Record<string, number>) =>
    planSpecialAction({
      action: POISON_BREATH,
      actorTokenId: actor,
      board: boardWithFoe(saveBonus),
      map,
      targetTokenIds: ['mon:foe'],
    });

  it('① 卡上有豁免加值 ⇒ 骰式用它（改造前这里会是 1d20>=14 ⇒ +0）', () => {
    const r = planAtFoe({ str: -1, con: 5 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const save = r.plan.rolls.find((x) => x.purpose === 'save');
    expect(save?.expr, '卡上写了 CON +5，就不能还按 +0 掷').toBe('1d20+5>=14');
    expect(save?.label, '要如实标注这个数是从哪来的').toContain('按卡上的 +5');
  });

  it('② 零迁移：**卡上没有** saveBonus ⇒ 仍是 +0，且那条 reason 逐字保留', () => {
    const r = planAtFoe(undefined);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const save = r.plan.rolls.find((x) => x.purpose === 'save');
    expect(save?.expr, '没有来源的卡：与加字段之前逐字一致').toBe('1d20>=14');
    expect(save?.label).toContain('怪物数据卡没有六维，豁免按 +0 计');
  });
});

describe('向后兼容与描述', () => {
  it('没有 actions 的老卡：候选为空、可用动作列表为空（44 张卡逐字段不变）', () => {
    const legacy = dragon({ actions: undefined });
    expect(readyActions(legacy)).toEqual([]);
    const map = mapWith([
      { id: 'mon:dragon', col: 0, row: 0 },
      { id: 'pc:m1', col: 1, row: 0 },
    ]);
    expect(
      specialActionOptions({
        monster: legacy,
        actorTokenId: 'mon:dragon',
        board: boardWith(),
        map,
        enemies: [{ tokenId: 'pc:m1' }],
      }),
    ).toEqual([]);
  });

  it('区域描述与射线描述进文案', () => {
    expect(describeSpecialAction(POISON_BREATH)).toBe('30 尺锥');
    expect(describeSpecialAction(EYE_RAYS)).toBe('90 尺内 2 道射线');
    expect(describeSpecialAction(ROTTING_GAZE)).toBe('30 尺内单体');
  });

  it('整条动作的总结可读（进骰卡与 prompt）', () => {
    const board = boardWith();
    const map = mapWith([
      { id: 'mon:dragon', col: 0, row: 0 },
      { id: 'pc:m1', col: 2, row: 0 },
    ]);
    const p = planSpecialAction({
      action: POISON_BREATH,
      actorTokenId: 'mon:dragon',
      board,
      map,
      targetTokenIds: ['pc:m1'],
    });
    if (!p.ok) throw new Error('计划失败');
    const r = applySpecialActionRolls({
      plan: p.plan,
      board,
      rolled: [{ total: 3, success: false }, { total: 42 }],
    });
    expect(r.summary).toBe('毒息：命中 1 个目标，共 42 点伤害');
  });
});

/**
 * 分数封顶与候选合并（M25 / P1-3）。
 *
 * 要修的两件事：
 * 1. **大招不得压过士气**：`tactics.ts` 声明「士气判定成立时，逃跑优先于一切」，
 *    而没封顶时锥内 3 人 → 毒息 94 > parley 90、4 人 → 106 > flee 100；
 * 2. **「同分优先普通动作」原本靠巧合**：特殊候选恰好追加在末尾，`chooseOption` 取
 *    `options[0]` 才轮到普攻——改成显式规则，免得有人调整合并顺序就静默翻转。
 */
describe('分数封顶与候选合并', () => {
  it('封顶值必须同时「低于 parley/flee」且「高于普通攻击上限」——不是凑出来的', () => {
    // 上界：士气优先（parley 90 与它之上的 flee 100）
    expect(SPECIAL_ACTION_SCORE_CAP).toBeLessThan(SCORE.parley);
    expect(SPECIAL_ACTION_SCORE_CAP).toBeLessThan(SCORE.flee);
    // 下界：大招仍要能赢过「最惨目标身上的一次普攻」（70 + 目标价值上限 18 = 88）
    expect(SPECIAL_ACTION_SCORE_CAP).toBeGreaterThan(MAX_IN_REACH_ATTACK_SCORE);
    // 两条边界之间只有 89 一个整数：调 parley/attackInReach/targetBonus 任一处都会让这条红
    expect(SPECIAL_ACTION_SCORE_CAP).toBe(MAX_IN_REACH_ATTACK_SCORE + 1);
    expect(SPECIAL_ACTION_SCORE_CAP).toBe(SCORE.parley - 1);
  });

  /** 造一条「N 个敌人排在毒牙正东的锥内」的局，返回生成的候选 */
  function breathOptionWith(targetCount: number) {
    const tokens = [
      { id: 'mon:dragon', col: 0, row: 0 },
      ...Array.from({ length: targetCount }, (_, i) => ({
        id: `pc:m${i + 1}`,
        col: i + 1,
        row: 0,
      })),
    ];
    const pcs = Object.fromEntries(
      Array.from({ length: targetCount }, (_, i) => [
        `m${i + 1}`,
        { sheet: { ...PC_A, playerName: `PC${i + 1}` }, conditions: [], resources: [] },
      ]),
    );
    const map = mapWith(tokens);
    const options = specialActionOptions({
      monster: dragon(),
      actorTokenId: 'mon:dragon',
      board: boardWith({ pcs }),
      map,
      enemies: tokens.slice(1).map((t) => ({ tokenId: t.id })),
    });
    return options[0];
  }

  it('锥内 3 人时毒息被压到封顶（89），不再高于 parley', () => {
    const option = breathOptionWith(3);
    expect(option?.label).toContain('3 个目标');
    expect(option?.score).toBe(SPECIAL_ACTION_SCORE_CAP);
    expect(option?.score).toBeLessThanOrEqual(SCORE.parley - 1);
  });

  it('锥内 4 人时同样封顶（不出现 106 > flee 100）', () => {
    expect(breathOptionWith(4)?.score).toBe(SPECIAL_ACTION_SCORE_CAP);
  });

  it('锥内 2 人时**不**封顶（82 仍高于近战攻击的 74）——task-12 的结论不许被弄回去', () => {
    expect(breathOptionWith(2)?.score).toBe(82);
  });

  it('士气优先：flee / parley 永远排在封顶后的毒息前面（`chooseOption` 取第 0 条）', () => {
    const breath = breathOptionWith(4)!;
    const flee = {
      id: 'flee',
      kind: 'flee' as const,
      label: '逃跑',
      rationale: '士气判定成立',
      moveFt: 0,
      usesAction: true,
      score: SCORE.flee,
    };
    const parley = { ...flee, id: 'parley', kind: 'parley' as const, score: SCORE.parley };
    const attack = {
      ...flee,
      id: 'attack-pc:m1',
      kind: 'attack-melee' as const,
      score: SCORE.attackInReach,
    };

    // 该跑就跑：flee 在前，毒息在后
    const withFlee = mergeTacticalOptions([flee, attack], [breath]);
    expect(withFlee[0]?.kind).toBe('flee');
    expect(withFlee.findIndex((o) => o.kind === 'special')).toBeGreaterThan(0);
    // 愿意谈就先谈（parley 90 > 89）
    const withParley = mergeTacticalOptions([parley, attack], [breath]);
    expect(withParley[0]?.kind).toBe('parley');
    // 但封顶后毒息依旧能赢普通攻击（88 以下）与「同分普攻」
    const vsAttack = mergeTacticalOptions([attack], [breath]);
    expect(vsAttack[0]?.kind).toBe('special');
  });

  it('同分时特殊动作排后（显式规则，不再靠追加顺序）', () => {
    const attack = {
      id: 'attack-pc:m1',
      kind: 'attack-melee' as const,
      label: '近战攻击',
      rationale: '',
      moveFt: 0,
      usesAction: true,
      score: 70,
    };
    const gaze = {
      id: 'special:rotting-gaze',
      kind: 'special' as const,
      actionId: 'rotting-gaze',
      label: '腐化凝视',
      rationale: '',
      moveFt: 0,
      usesAction: true,
      score: 70,
    };
    const merged = mergeTacticalOptions([attack], [gaze]);
    expect(merged.map((o) => o.kind)).toEqual(['attack-melee', 'special']);
    // 反向也成立：即使特殊候选被放在前面，同分仍排后
    expect(mergeTacticalOptions([], [gaze]).length).toBe(1);
    const flipped = mergeTacticalOptions([gaze], [attack]);
    expect(flipped.map((o) => o.kind)).toEqual(['attack-melee', 'special']);
  });

  it('合并结果最多 8 条，且留下的必是最高分（协议上限在合并里统一处理）', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({
      id: `a${i}`,
      kind: 'hold' as const,
      label: `a${i}`,
      rationale: '',
      moveFt: 0,
      usesAction: false,
      score: i + 1,
    }));
    const merged = mergeTacticalOptions(many, []);
    expect(merged).toHaveLength(8);
    expect(merged[0]?.score).toBe(10);
    expect(merged.at(-1)?.score).toBe(3);
  });
});
