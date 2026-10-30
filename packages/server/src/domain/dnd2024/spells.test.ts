import { describe, expect, it } from 'vitest';
import { maxSpellLevelFor, SCHOOL_ROLE, suggestSpells, type ClassSpellList } from './spells.js';

/**
 * 法术表与法术推荐（M16 续作）。
 *
 * 两件事错了会直接坑玩家：
 * 1. 环阶解锁算错 → 推荐了根本还不能用的法术；
 * 2. 推荐理由缺失或乱来 → 玩家不知道该法术干什么。
 */

function spell(
  level: number,
  name: string,
  school: string,
  over: Partial<{ concentration: boolean; ritual: boolean }> = {},
) {
  return {
    level,
    name,
    enName: name,
    school,
    concentration: over.concentration ?? false,
    ritual: over.ritual ?? false,
    material: false,
  };
}

function list(spells: ReturnType<typeof spell>[]): ClassSpellList {
  return { classId: 'wizard', name: '法师', source: 'test', spells };
}

describe('maxSpellLevelFor（环阶解锁）', () => {
  it('全施法者在奇数等级解锁新环', () => {
    expect(maxSpellLevelFor('wizard', 1)).toBe(1);
    expect(maxSpellLevelFor('wizard', 2)).toBe(1);
    expect(maxSpellLevelFor('wizard', 3)).toBe(2);
    expect(maxSpellLevelFor('wizard', 5)).toBe(3);
    expect(maxSpellLevelFor('wizard', 7)).toBe(4);
    expect(maxSpellLevelFor('wizard', 9)).toBe(5);
    expect(maxSpellLevelFor('wizard', 17)).toBe(9);
    expect(maxSpellLevelFor('wizard', 20)).toBe(9);
  });

  it('半施法者（圣武士）1 级就有两个一环位，且封顶 5 环', () => {
    // 2024 口径：圣武士 1 级就获得「施法」特性并有 2 个一环位（源表
    // `角色职业/圣武士/圣武士.htm` 第 1 级行「一环」列写的就是 2）。
    // 2014 口径才是 2 级才施法——这里曾按 2014 记忆写成 0，被源表纠正。
    expect(maxSpellLevelFor('paladin', 1)).toBe(1);
    expect(maxSpellLevelFor('paladin', 2)).toBe(1);
    expect(maxSpellLevelFor('paladin', 5)).toBe(2);
    expect(maxSpellLevelFor('paladin', 9)).toBe(3);
    expect(maxSpellLevelFor('paladin', 13)).toBe(4);
    expect(maxSpellLevelFor('paladin', 17)).toBe(5);
    expect(maxSpellLevelFor('paladin', 20)).toBe(5);
  });
});

describe('SCHOOL_ROLE', () => {
  it('八个学派都有用途说明（缺一个就有一条推荐没理由）', () => {
    for (const s of ['塑能', '防护', '死灵', '幻术', '变化', '惑控', '咒法', '预言']) {
      expect(SCHOOL_ROLE[s], s).toBeDefined();
      expect(SCHOOL_ROLE[s]!.why.length, s).toBeGreaterThan(8);
    }
  });
});

describe('suggestSpells', () => {
  it('优先给控制/保命/伤害三类各一', () => {
    const out = suggestSpells(
      list([
        spell(1, '护盾术', '防护'),
        spell(1, '魅惑人类', '惑控'),
        spell(1, '燃烧之手', '塑能'),
        spell(1, '侦测魔法', '预言'),
      ]),
      1,
    );
    const roles = out.map((s) => s.role);
    expect(roles).toContain('控制');
    expect(roles).toContain('保命');
    expect(roles).toContain('伤害');
  });

  it('不会推荐还没解锁的环阶', () => {
    const out = suggestSpells(list([spell(1, '护盾术', '防护'), spell(5, '火球术', '塑能')]), 1);
    expect(out.every((s) => s.level <= 1)).toBe(true);
  });

  it('优先推荐刚好新解锁的那一环', () => {
    const out = suggestSpells(
      list([spell(1, '护盾术', '防护'), spell(2, '蛛网术', '惑控'), spell(2, '灼热射线', '塑能')]),
      3, // 3 级 → 解锁 2 环
    );
    expect(out.some((s) => s.level === 2)).toBe(true);
  });

  it('不在同一次推荐里重复学派', () => {
    const out = suggestSpells(
      list([
        spell(1, '燃烧之手', '塑能'),
        spell(1, '雷鸣波', '塑能'),
        spell(1, '魔法飞弹', '塑能'),
      ]),
      1,
    );
    expect(out.length).toBeLessThanOrEqual(1);
  });

  it('专注法术在理由里提醒（被打断就没了）', () => {
    const out = suggestSpells(list([spell(1, '魅惑人类', '惑控', { concentration: true })]), 1);
    expect(out[0]?.why).toContain('专注');
  });

  it('圣武士 1 级就能拿到一环推荐（2024 口径：1 级即施法）', () => {
    const paladin = { ...list([spell(1, '祝福术', '防护')]), classId: 'paladin' };
    // 2024 版圣武士 1 级就有 2 个一环位（源表如此），因此 1 级就该有推荐。
    // 2014 口径才是「2 级才施法」——这里曾按 2014 记忆写成返回空，被源表纠正。
    expect(suggestSpells(paladin, 1).length).toBeGreaterThan(0);
    expect(suggestSpells(paladin, 2).length).toBeGreaterThan(0);
  });

  it('空表返回空数组（不报错）', () => {
    expect(suggestSpells(list([]), 5)).toEqual([]);
  });

  it('每条推荐都带 role 与 why', () => {
    const out = suggestSpells(list([spell(1, '护盾术', '防护'), spell(1, '魅惑人类', '惑控')]), 1);
    for (const s of out) {
      expect(s.role.length).toBeGreaterThan(0);
      expect(s.why.length).toBeGreaterThan(8);
      expect(s.name.length).toBeGreaterThan(0);
    }
  });
});
