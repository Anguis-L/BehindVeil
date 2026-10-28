import { describe, expect, it } from 'vitest';
import type { ClassDefinition, Monster, StateBoard } from '@behindveil/shared';
import {
  adviseCombat,
  aliveMonsters,
  dangerOf,
  hitChanceHint,
  pickFocusTarget,
} from './combat-advisor.js';

/**
 * 战斗辅助建议（M16）。
 *
 * 用户诉求是「战斗过程要有辅助建议」。这些建议会直接影响玩家怎么打，
 * 所以关键是**不能给错方向**：残血时先保命、有残血敌人先减员、
 * 高 AC 目标别硬砍、被围攻时提醒站位。
 */

function pc(hp: { max: number; current: number }, ac = 16): StateBoard['pcs'][string] {
  return {
    sheet: {
      rulebook: 'dnd5e',
      playerName: '阿尔德里克',
      occupation: '',
      abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
      proficiencyBonus: 2,
      ac,
      hp,
      proficientSkills: [],
      proficientSaves: [],
      classId: 'fighter',
      level: 3,
    },
    conditions: [],
    resources: [],
  } as StateBoard['pcs'][string];
}

function monster(over: Partial<Monster>): Monster {
  return {
    id: 'goblin-1',
    name: '地精',
    ac: 15,
    hp: { max: 7, current: 7 },
    attackBonus: 4,
    ...over,
  };
}

function board(pcs: StateBoard['pcs'], monsters: Record<string, Monster>): StateBoard {
  return {
    version: 1,
    pcs,
    scene: { name: '小路', time: '午后', publicDesc: '' },
    facts: [],
    monsters,
    updatedAt: '2026-10-28T00:00:00.000Z',
  };
}

const FIGHTER_CLASS: ClassDefinition = {
  id: 'fighter',
  name: '战士',
  primaryAbility: '力量或敏捷',
  hitDie: 10,
  savingThrows: '',
  skillProficiencies: '',
  armorTraining: '',
  weaponProficiencies: '',
  levels: Array.from({ length: 20 }, (_, i) => ({
    level: i + 1,
    pb: 2,
    features: [],
    resources: [],
  })),
  source: 'test',
};

const WIZARD_CLASS: ClassDefinition = {
  ...FIGHTER_CLASS,
  id: 'wizard',
  name: '法师',
  primaryAbility: '智力',
  hitDie: 6,
  spellcasting: { ability: '智力' },
};

describe('aliveMonsters / pickFocusTarget', () => {
  it('过滤掉已倒地的怪物', () => {
    const b = board(
      { m1: pc({ max: 12, current: 12 }) },
      {
        a: monster({ id: 'a', hp: { max: 7, current: 0 } }),
        b: monster({ id: 'b', hp: { max: 7, current: 4 } }),
      },
    );
    expect(aliveMonsters(b).map((m) => m.id)).toEqual(['b']);
  });

  it('优先残血目标（一击必杀优先）', () => {
    const focus = pickFocusTarget([
      monster({ id: 'tank', hp: { max: 30, current: 28 }, ac: 18 }),
      monster({ id: 'weak', hp: { max: 7, current: 2 }, ac: 15 }),
    ]);
    expect(focus?.id).toBe('weak');
  });

  it('同样残血时选 AC 更低的（更好命中）', () => {
    const focus = pickFocusTarget([
      monster({ id: 'high-ac', hp: { max: 7, current: 3 }, ac: 18 }),
      monster({ id: 'low-ac', hp: { max: 7, current: 3 }, ac: 12 }),
    ]);
    expect(focus?.id).toBe('low-ac');
  });

  it('空场返回 null', () => {
    expect(pickFocusTarget([])).toBeNull();
  });
});

describe('dangerOf', () => {
  it('血量分档', () => {
    expect(dangerOf(1, 1, 1)).toBe('safe');
    expect(dangerOf(0.7, 1, 1)).toBe('cautious');
    expect(dangerOf(0.4, 1, 1)).toBe('dangerous');
    expect(dangerOf(0.2, 1, 1)).toBe('critical');
  });

  it('敌众我寡时提升危险度', () => {
    expect(dangerOf(1, 6, 1)).toBe('cautious');
  });
});

describe('adviseCombat', () => {
  it('健康状态：优先集中火力打残血敌人', () => {
    const b = board(
      { m1: pc({ max: 28, current: 24 }) },
      {
        'goblin-1': monster({ id: 'goblin-1', hp: { max: 7, current: 2 } }),
        'goblin-2': monster({ id: 'goblin-2', hp: { max: 7, current: 7 } }),
      },
    );
    const advice = adviseCombat({ board: b, pcKey: 'm1', cls: FIGHTER_CLASS, inInitiative: true });
    expect(advice.assessment.danger).toBe('safe');
    expect(advice.assessment.focusTarget).toBe('goblin-1');
    const focus = advice.suggestions.find((s) => s.title.includes('集中火力'));
    expect(focus).toBeDefined();
    expect(focus?.priority).toBe('high');
  });

  it('濒死：第一条建议必须是脱离接触/保命', () => {
    const b = board(
      { m1: pc({ max: 28, current: 5 }) },
      {
        'goblin-1': monster({ id: 'goblin-1' }),
      },
    );
    const advice = adviseCombat({ board: b, pcKey: 'm1', cls: FIGHTER_CLASS });
    expect(advice.assessment.danger).toBe('critical');
    expect(advice.suggestions[0]?.title).toContain('脱离接触');
    expect(advice.headline).toContain('危险');
  });

  it('吃紧：建议用附赠动作回血', () => {
    const b = board(
      { m1: pc({ max: 28, current: 12 }) },
      {
        'goblin-1': monster({ id: 'goblin-1' }),
      },
    );
    const advice = adviseCombat({ board: b, pcKey: 'm1', cls: FIGHTER_CLASS });
    expect(advice.assessment.danger).toBe('dangerous');
    expect(advice.suggestions.some((s) => s.title.includes('回血'))).toBe(true);
  });

  it('高 AC 目标：提醒换策略而不是硬砍', () => {
    const b = board(
      { m1: pc({ max: 28, current: 24 }) },
      {
        knight: monster({ id: 'knight', name: '重甲骑士', ac: 20, hp: { max: 20, current: 20 } }),
      },
    );
    const advice = adviseCombat({ board: b, pcKey: 'm1', cls: FIGHTER_CLASS });
    expect(advice.suggestions.some((s) => s.title.includes('高 AC'))).toBe(true);
  });

  it('被围攻：提醒站位', () => {
    const b = board(
      { m1: pc({ max: 28, current: 24 }) },
      {
        a: monster({ id: 'a' }),
        b: monster({ id: 'b' }),
        c: monster({ id: 'c' }),
      },
    );
    const advice = adviseCombat({ board: b, pcKey: 'm1', cls: FIGHTER_CLASS });
    expect(advice.suggestions.some((s) => s.title.includes('包围'))).toBe(true);
  });

  it('施法者面对多个敌人：建议范围/控制', () => {
    const b = board(
      { m1: pc({ max: 17, current: 17 }) },
      {
        a: monster({ id: 'a' }),
        b: monster({ id: 'b' }),
        c: monster({ id: 'c' }),
      },
    );
    const advice = adviseCombat({ board: b, pcKey: 'm1', cls: WIZARD_CLASS });
    expect(advice.suggestions.some((s) => s.title.includes('范围'))).toBe(true);
  });

  it('先攻中才提醒附赠动作与移动拆分', () => {
    const b = board({ m1: pc({ max: 28, current: 24 }) }, { a: monster({ id: 'a' }) });
    const inInit = adviseCombat({ board: b, pcKey: 'm1', cls: FIGHTER_CLASS, inInitiative: true });
    const outInit = adviseCombat({ board: b, pcKey: 'm1', cls: FIGHTER_CLASS });
    expect(inInit.suggestions.some((s) => s.title.includes('附赠动作'))).toBe(true);
    expect(outInit.suggestions.some((s) => s.title.includes('附赠动作'))).toBe(false);
  });

  it('无敌人时给出「战斗结束」而不是空建议', () => {
    const b = board({ m1: pc({ max: 28, current: 24 }) }, {});
    const advice = adviseCombat({ board: b, pcKey: 'm1', cls: FIGHTER_CLASS });
    expect(advice.headline).toBe('战斗已结束');
    expect(advice.suggestions.length).toBeGreaterThan(0);
    expect(advice.assessment.focusTarget).toBeNull();
  });

  it('建议都带理由', () => {
    const b = board(
      { m1: pc({ max: 28, current: 10 }) },
      {
        a: monster({ id: 'a' }),
        b: monster({ id: 'b' }),
      },
    );
    const advice = adviseCombat({ board: b, pcKey: 'm1', cls: FIGHTER_CLASS, inInitiative: true });
    for (const s of advice.suggestions) expect(s.reason.length).toBeGreaterThan(4);
  });
});

describe('hitChanceHint', () => {
  it('加值高时提示几乎必中', () => {
    expect(hitChanceHint(9, 10)).toBe('几乎必中');
  });

  it('AC 远超加值时提示换策略', () => {
    expect(hitChanceHint(3, 20)).toContain('很难命中');
  });
});
