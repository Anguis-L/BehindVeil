import { describe, expect, it } from 'vitest';
import type { ConditionState, Spell } from '@behindveil/shared';
import { resolveCast, describeTargeting, type CastTargetInput } from './cast.js';

/**
 * 施法编排（M24）。
 *
 * 这里钉的是**法术特有**的那部分：环阶校验、法术位记账、每回合一个法术位、
 * 施法属性公式、戏法强化、升环、范围、专注。攻击/豁免/伤害的规则本身由
 * `resolveAttack` / `resolveSave` / `applyDamageRules` 负责，不在这里重测。
 */

const target = (over: Partial<CastTargetInput> = {}): CastTargetInput => ({
  tokenId: 'mon:goblin',
  name: '地精',
  ac: 15,
  conditions: [],
  ...over,
});

const fireBolt = (): Spell => ({
  id: 'fire-bolt',
  name: '火焰箭',
  enName: 'Fire Bolt',
  level: 0,
  school: '塑能',
  classes: ['sorcerer', 'wizard'],
  castingTime: { kind: 'action', text: '动作' },
  range: { kind: 'ranged', ft: 120, text: '120尺' },
  components: { v: true, s: true, m: false },
  duration: { concentration: false, text: '立即' },
  ritual: false,
  resolution: 'attack',
  attackKind: 'ranged',
  damage: {
    expr: '1d10',
    type: 'fire',
    cantrip: { '5': '2d10', '11': '3d10', '17': '4d10' },
  },
  targeting: 'creature',
  reviewed: true,
});

const fireball = (): Spell => ({
  id: 'fireball',
  name: '火球术',
  enName: 'Fireball',
  level: 3,
  school: '塑能',
  classes: ['sorcerer', 'wizard'],
  castingTime: { kind: 'action', text: '动作' },
  range: { kind: 'ranged', ft: 150, text: '150 尺' },
  components: { v: true, s: true, m: true },
  duration: { concentration: false, text: '立即' },
  ritual: false,
  resolution: 'save',
  save: { ability: 'dex', halfOnSuccess: true },
  damage: { expr: '8d6', type: 'fire', upcastPerLevel: '1d6' },
  area: { shape: 'sphere', ft: 20, originIncluded: true },
  targeting: 'point',
  reviewed: true,
});

const bless = (): Spell => ({
  id: 'bless',
  name: '祝福术',
  enName: 'Bless',
  level: 1,
  school: '惑控',
  classes: ['bard', 'paladin'],
  castingTime: { kind: 'action', text: '动作' },
  range: { kind: 'ranged', ft: 30, text: '30尺' },
  components: { v: true, s: true, m: true },
  duration: { concentration: true, rounds: 10, text: '专注，至多1分钟' },
  ritual: false,
  resolution: 'utility',
  targeting: 'creatures',
  reviewed: true,
});

const magicMissile = (): Spell => ({
  id: 'magic-missile',
  name: '魔法飞弹',
  enName: 'Magic Missile',
  level: 1,
  school: '塑能',
  classes: ['sorcerer', 'wizard'],
  castingTime: { kind: 'action', text: '动作' },
  range: { kind: 'ranged', ft: 120, text: '120尺' },
  components: { v: true, s: true, m: false },
  duration: { concentration: false, text: '立即' },
  ritual: false,
  resolution: 'auto',
  damage: { expr: '1d4+1', type: 'force' },
  targeting: 'creature',
  reviewed: true,
});

const caster = (over: Partial<Parameters<typeof resolveCast>[0]['caster']> = {}) => ({
  spellcastingMod: 3,
  proficiencyBonus: 3,
  conditions: [] as ConditionState[],
  characterLevel: 5,
  ...over,
});

describe('环阶与法术位校验', () => {
  it('用低环位施展高环法术 → 拒绝，且不记账', () => {
    const r = resolveCast({
      spell: fireball(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 2,
      targets: [target()],
    });
    expect(r.blocked).toContain('三环法术');
    expect(r.slotLevelUsed).toBe(0);
    expect(r.targets).toEqual([]);
  });

  it('戏法不耗位，且任意环阶参数都能施', () => {
    const r = resolveCast({
      spell: fireBolt(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 0,
      targets: [target()],
      distanceFt: 60,
    });
    expect(r.blocked).toBeUndefined();
    expect(r.slotLevelUsed).toBe(0);
    expect(r.steps.join()).toContain('戏法，不消耗法术位');
  });

  it('仪式施法不耗位', () => {
    const ritual: Spell = {
      ...bless(),
      ritual: true,
      duration: { concentration: false, text: '立即' },
    };
    const r = resolveCast({
      spell: ritual,
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      useRitual: true,
      targets: [target()],
    });
    expect(r.slotLevelUsed).toBe(0);
    expect(r.steps.join()).toContain('仪式版');
  });

  it('每回合至多消耗一个法术位（规则书原文硬限速）', () => {
    const r = resolveCast({
      spell: fireball(),
      caster: caster({ slotUsedThisTurn: 1 }),
      casterTokenId: 'pc:m1',
      slotLevel: 3,
      targets: [target()],
    });
    expect(r.blocked).toContain('每回合至多消耗一个法术位');
    expect(r.slotLevelUsed).toBe(0);
  });

  it('戏法不受「每回合一个法术位」限制（它不耗位）', () => {
    const r = resolveCast({
      spell: fireBolt(),
      caster: caster({ slotUsedThisTurn: 3 }),
      casterTokenId: 'pc:m1',
      slotLevel: 0,
      targets: [target()],
    });
    expect(r.blocked).toBeUndefined();
  });
});

describe('目标合法性', () => {
  it('单体法术没有目标 → 拒绝', () => {
    const r = resolveCast({
      spell: fireBolt(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 0,
      targets: [],
    });
    expect(r.blocked).toContain('需要指定目标');
  });

  it('自身法术指定了其他目标 → 拒绝', () => {
    const selfSpell: Spell = { ...bless(), targeting: 'self' };
    const r = resolveCast({
      spell: selfSpell,
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [target()],
    });
    expect(r.blocked).toContain('目标是自身');
  });

  it('自身法术不带目标 → 合法', () => {
    const selfSpell: Spell = { ...bless(), targeting: 'self' };
    const r = resolveCast({
      spell: selfSpell,
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [],
    });
    expect(r.blocked).toBeUndefined();
  });
});

describe('法术攻击（复用 resolveAttack）', () => {
  it('攻击加值 = 施法属性调整值 + 熟练加值（规则书公式）', () => {
    const r = resolveCast({
      spell: fireBolt(),
      caster: caster({ spellcastingMod: 4, proficiencyBonus: 3 }),
      casterTokenId: 'pc:m1',
      slotLevel: 0,
      targets: [target({ ac: 15 })],
      distanceFt: 60,
    });
    expect(r.targets[0]!.attack?.expr).toBe('1d20+7>=15');
    expect(r.targets[0]!.attack?.effectiveAc).toBe(15);
  });

  it('戏法强化按角色总等级（5 级 → 2d10）', () => {
    const r = resolveCast({
      spell: fireBolt(),
      caster: caster({ characterLevel: 5 }),
      casterTokenId: 'pc:m1',
      slotLevel: 0,
      targets: [target()],
      distanceFt: 60,
    });
    expect(r.targets[0]!.attack?.damageExpr).toBe('2d10');
    // 重击骰式翻倍
    expect(r.targets[0]!.attack?.critExpr).toBe('4d10');
  });

  it('1 级角色仍是基础骰式', () => {
    const r = resolveCast({
      spell: fireBolt(),
      caster: caster({ characterLevel: 1 }),
      casterTokenId: 'pc:m1',
      slotLevel: 0,
      targets: [target()],
      distanceFt: 60,
    });
    expect(r.targets[0]!.attack?.damageExpr).toBe('1d10');
  });

  it('远程法术攻击超出射程 → 拒绝该目标', () => {
    const r = resolveCast({
      spell: fireBolt(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 0,
      targets: [target()],
      distanceFt: 200,
    });
    expect(r.targets[0]!.attack).toBeUndefined();
    expect(r.steps.join()).toContain('无法被攻击');
  });

  it('目标倒地且在 5 尺内 → 攻击有优势（走既有状态引擎）', () => {
    const r = resolveCast({
      spell: fireBolt(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 0,
      targets: [target({ conditions: [{ id: 'prone', label: '倒地' }] })],
      distanceFt: 5,
    });
    expect(r.targets[0]!.attack?.mode).toBe('advantage');
  });

  it('目标有半掩体 → 有效 AC +2（走既有掩体引擎）', () => {
    const r = resolveCast({
      spell: fireBolt(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 0,
      targets: [target({ ac: 15, cover: 'half' })],
      distanceFt: 60,
    });
    expect(r.targets[0]!.attack?.effectiveAc).toBe(17);
  });

  it('法术伤害类型贯通到抗性规则（房规 R3 要求）', () => {
    const r = resolveCast({
      spell: fireBolt(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 0,
      targets: [target({ resistances: ['fire'] })],
      distanceFt: 60,
    });
    expect(r.targets[0]!.attack?.damageType).toBe('fire');
    expect(r.targets[0]!.attack?.damageRules?.resistances).toEqual(['fire']);
  });

  it('目标麻痹且在 5 尺内 → 命中自动重击', () => {
    const r = resolveCast({
      spell: fireBolt(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 0,
      targets: [target({ conditions: [{ id: 'paralyzed', label: '麻痹' }] })],
      distanceFt: 5,
    });
    expect(r.targets[0]!.attack?.autoCritical).toBe(true);
  });

  it('全掩体 → 无法被瞄准', () => {
    const r = resolveCast({
      spell: fireBolt(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 0,
      targets: [target({ cover: 'total' })],
      distanceFt: 60,
    });
    expect(r.targets[0]!.attack).toBeUndefined();
    expect(r.steps.join()).toContain('全掩体');
  });
});

describe('豁免法术（复用 resolveSave）', () => {
  it('豁免 DC = 8 + 施法属性调整值 + 熟练加值', () => {
    const r = resolveCast({
      spell: fireball(),
      caster: caster({ spellcastingMod: 4, proficiencyBonus: 3 }),
      casterTokenId: 'pc:m1',
      slotLevel: 3,
      targets: [target()],
    });
    expect(r.targets[0]!.save?.dc).toBe(15);
    expect(r.targets[0]!.save?.ability).toBe('dex');
  });

  it('豁免成功半伤', () => {
    const r = resolveCast({
      spell: fireball(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 3,
      targets: [target()],
    });
    expect(r.targets[0]!.save?.halfOnSuccess).toBe(true);
  });

  it('伤害骰式与类型进规则（抗性可生效）', () => {
    const r = resolveCast({
      spell: fireball(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 3,
      targets: [target({ immunities: ['fire'] })],
    });
    expect(r.targets[0]!.save?.damageExpr).toBe('8d6');
    expect(r.targets[0]!.save?.damageRules?.immunities).toEqual(['fire']);
  });

  it('目标麻痹 → 敏捷豁免自动失败（走既有状态引擎）', () => {
    const r = resolveCast({
      spell: fireball(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 3,
      targets: [target({ conditions: [{ id: 'paralyzed', label: '麻痹' }] })],
    });
    expect(r.targets[0]!.save?.autoFail).toContain('自动失败');
    // 自动失败时不许掷骰：骰式必须为空串
    expect(r.targets[0]!.save?.expr).toBe('');
  });

  it('目标全掩体 → 不能被直接选为目标', () => {
    const r = resolveCast({
      spell: fireball(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 3,
      targets: [target({ cover: 'total' })],
    });
    expect(r.targets[0]!.save?.blocked).toContain('全掩体');
  });

  it('多目标各自独立结算（规则书：一次掷骰决定所有目标伤害）', () => {
    const r = resolveCast({
      spell: fireball(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 3,
      targets: [
        target({ tokenId: 'mon:a', name: '地精 A' }),
        target({ tokenId: 'mon:b', name: '地精 B' }),
      ],
    });
    expect(r.targets.length).toBe(2);
    expect(r.targets.every((t) => t.save?.dc === 14)).toBe(true);
  });

  it('升环时伤害骰式按增量叠加', () => {
    const r = resolveCast({
      spell: fireball(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 5,
      targets: [target()],
    });
    expect(r.targets[0]!.save?.damageExpr).toBe('10d6');
  });
});

describe('自动伤害法术', () => {
  it('无攻击无豁免，直接给伤害与抗性规则', () => {
    const r = resolveCast({
      spell: magicMissile(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [target({ resistances: ['force'] })],
    });
    expect(r.targets[0]!.auto?.damageExpr).toBe('1d4+1');
    expect(r.targets[0]!.auto?.damageType).toBe('force');
    expect(r.targets[0]!.auto?.damageRules?.resistances).toEqual(['force']);
    expect(r.steps.join()).toContain('无攻击无豁免');
  });
});

describe('功能类法术（房规 R3：只记账）', () => {
  it('不产生任何数值目标，但记录专注', () => {
    const r = resolveCast({
      spell: bless(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [target()],
    });
    expect(r.blocked).toBeUndefined();
    expect(r.slotLevelUsed).toBe(1);
    expect(r.concentration).toBe(true);
    expect(r.concentrationRounds).toBe(10);
    // 功能类不产数值
    expect(
      r.targets.every(
        (t) => t.attack === undefined && t.save === undefined && t.auto === undefined,
      ),
    ).toBe(true);
    expect(r.steps.join()).toContain('具体效果由 KP 叙事裁决');
  });

  it('不专注的功能法术不记 rounds', () => {
    const util: Spell = {
      ...bless(),
      duration: { concentration: false, text: '立即' },
    };
    const r = resolveCast({
      spell: util,
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [target()],
    });
    expect(r.concentration).toBe(false);
    expect(r.concentrationRounds).toBeUndefined();
  });
});

describe('施法时间（M24：动作 / 附赠动作 / 反应）', () => {
  const bonusSpell = (): Spell => ({
    ...bless(),
    id: 'healing-word',
    name: '治愈真言',
    castingTime: { kind: 'bonus', text: '附赠动作' },
  });

  const reactionSpell = (): Spell => ({
    ...fireBolt(),
    id: 'shield',
    name: '护盾术',
    level: 1,
    // 护盾术是自身法术（AC+5 加在自己身上），不是「指定一名生物」
    range: { kind: 'self', text: '自身' },
    targeting: 'self',
    castingTime: {
      kind: 'reaction',
      text: '反应，当你被攻击命中时执行',
      triggerKind: 'hit-by-attack',
    },
    resolution: 'utility',
    damage: undefined,
    attackKind: undefined,
  });

  it('附赠动作法术可以施放', () => {
    const r = resolveCast({
      spell: bonusSpell(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [target()],
    });
    expect(r.blocked).toBeUndefined();
    expect(r.slotLevelUsed).toBe(1);
  });

  it('反应法术不能当普通动作施放（会绕开触发条件）', () => {
    const r = resolveCast({
      spell: reactionSpell(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [],
    });
    expect(r.blocked).toContain('反应');
    expect(r.blocked).toContain('触发条件');
    expect(r.slotLevelUsed).toBe(0);
  });

  it('反应法术：给出匹配的触发事件时**可以**施放', () => {
    const r = resolveCast({
      spell: reactionSpell(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [],
      reactionEvent: { event: 'hit-by-attack' },
    });
    expect(r.blocked).toBeUndefined();
    expect(r.slotLevelUsed).toBe(1);
    expect(r.steps.join()).toContain('反应触发');
  });

  it('反应法术：触发事件不匹配时拒绝', () => {
    const r = resolveCast({
      spell: reactionSpell(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [],
      reactionEvent: { event: 'falling' },
    });
    expect(r.blocked).toContain('只能在');
    expect(r.slotLevelUsed).toBe(0);
  });

  it('反应法术：本轮反应已用则拒绝（每轮只有一个）', () => {
    const r = resolveCast({
      spell: reactionSpell(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [],
      reactionEvent: { event: 'hit-by-attack' },
      reactionUsed: true,
    });
    expect(r.blocked).toContain('每轮只有一个反应');
  });

  it('施法时间超过一个动作的法术在战斗中拒绝（交 Host 裁决）', () => {
    const longSpell: Spell = {
      ...bless(),
      id: 'identify',
      name: '鉴定术',
      castingTime: { kind: 'longer', text: '1分钟' },
    };
    const r = resolveCast({
      spell: longSpell,
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [target()],
    });
    expect(r.blocked).toContain('超过一个动作');
    expect(r.slotLevelUsed).toBe(0);
  });
});

describe('提示文本', () => {
  it('步骤里含环阶、法术位与专注提示', () => {
    const r = resolveCast({
      spell: fireball(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 3,
      targets: [target()],
      area: fireball().area,
      areaTargetCount: 3,
    });
    expect(r.steps[0]).toContain('火球术');
    expect(r.steps[0]).toContain('三环');
    expect(r.steps[0]).toContain('消耗三环法术位');
    expect(r.steps.join()).toContain('波及 3 个令牌');
  });

  it('需要专注的法术在步骤里给出专注时长', () => {
    const r = resolveCast({
      spell: bless(),
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [target()],
    });
    expect(r.steps.join()).toContain('需要专注');
    expect(r.steps.join()).toContain('专注，至多1分钟');
  });

  it('describeTargeting 覆盖五种目标形态', () => {
    expect(describeTargeting('self')).toBe('自身');
    expect(describeTargeting('point')).toBe('一点');
    expect(describeTargeting('creature')).toBe('一名生物');
    expect(describeTargeting('creatures')).toBe('多名生物');
    expect(describeTargeting('object')).toBe('一个物件');
  });
});
