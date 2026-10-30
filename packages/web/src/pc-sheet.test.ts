import { describe, expect, it } from 'vitest';
import type { Resource, Spell } from '@behindveil/shared';
import {
  abilityModifier,
  mayCastSpells,
  modifierText,
  pcSheetView,
  spellbookGroups,
} from './pc-sheet.js';

/**
 * 人物卡详情（M25）。
 *
 * 起因：状态板上法师只露法术位余额，**看不到自己会哪些法术**。
 * 这一层的职责是把卡摊成可渲染的分组，不做任何规则计算。
 */

const resources = (list: Array<[string, number, number]>): Resource[] =>
  list.map(([name, current, max]) => ({ name, current, max, resetOn: 'long_rest' }));

const wizardSlots = (): Resource[] =>
  resources([
    ['一环法术位', 4, 4],
    ['二环法术位', 3, 3],
    ['三环法术位', 1, 2],
  ]);

const spell = (over: Partial<Spell> & { id: string; name: string }): Spell => ({
  enName: over.name,
  level: 1,
  school: '塑能',
  classes: ['wizard'],
  castingTime: { kind: 'action', text: '动作' },
  range: { kind: 'ranged', ft: 60, text: '60尺' },
  components: { v: true, s: true, m: false },
  duration: { concentration: false, rounds: 0, text: '瞬间' },
  ritual: false,
  resolution: 'save',
  targeting: 'creature',
  reviewed: true,
  ...over,
});

const wizardSheet = {
  rulebook: 'dnd5e',
  playerName: '薇拉',
  occupation: '法师 5',
  classId: 'wizard',
  level: 5,
  subclass: '塑能师',
  xp: 6500,
  proficiencyBonus: 3,
  ac: 12,
  hp: { max: 27, current: 20 },
  abilities: { str: 8, dex: 12, con: 12, int: 16, wis: 13, cha: 10 },
  proficientSkills: ['奥秘', '调查'],
  proficientSaves: ['int', 'wis'],
  weapons: [
    { name: '匕首', damageExpr: '1d4+1', damageType: 'piercing', ability: 'dex' },
    {
      name: '短弓',
      damageExpr: '1d6+1',
      damageType: 'piercing',
      rangeFt: { normalFt: 80, longFt: 320 },
    },
  ],
  equippedWeapon: '匕首',
};

describe('abilityModifier / modifierText', () => {
  it('按规则书同式 floor((score-10)/2)', () => {
    expect(abilityModifier(10)).toBe(0);
    expect(abilityModifier(16)).toBe(3);
    expect(abilityModifier(8)).toBe(-1);
    expect(abilityModifier(1)).toBe(-5);
    expect(abilityModifier(20)).toBe(5);
  });

  it('带符号展示', () => {
    expect(modifierText(3)).toBe('+3');
    expect(modifierText(0)).toBe('+0');
    expect(modifierText(-1)).toBe('-1');
  });
});

describe('mayCastSpells', () => {
  it('六职业都算可能施法（决定要不要拉法术库）', () => {
    for (const c of ['wizard', 'bard', 'sorcerer', 'druid', 'paladin']) {
      expect(mayCastSpells(c)).toBe(true);
    }
  });

  it('战系与未填职业不拉库', () => {
    expect(mayCastSpells('fighter')).toBe(false);
    expect(mayCastSpells(undefined)).toBe(false);
    expect(mayCastSpells('')).toBe(false);
  });
});

describe('spellbookGroups（法师能看到自己会什么）', () => {
  const library: Spell[] = [
    spell({
      id: 'fireball',
      name: '火球术',
      level: 3,
      school: '塑能',
      area: { shape: 'sphere', ft: 20, originIncluded: false },
    }),
    spell({ id: 'magic-missile', name: '魔法飞弹', level: 1, school: '塑能', resolution: 'auto' }),
    spell({ id: 'shield', name: '护盾术', level: 1, school: '防护', resolution: 'utility' }),
    spell({ id: 'fire-bolt', name: '火焰箭', level: 0, school: '塑能', resolution: 'attack' }),
    // 不属于法师：不该出现在薇拉的法术书里
    spell({ id: 'cure-wounds', name: '治疗伤口', level: 1, classes: ['bard', 'druid', 'paladin'] }),
    // 无职业（数据未覆盖）：对任何六职业都不可见
    spell({ id: 'eldritch-blast', name: '魔能爆', level: 0, classes: [] }),
  ];

  it('只列本职业法术，按环阶分组并升序', () => {
    const groups = spellbookGroups({
      spells: library,
      classId: 'wizard',
      resources: wizardSlots(),
    });
    expect(groups.map((g) => g.level)).toEqual([0, 1, 3]);
    const names = groups.flatMap((g) => g.spells.map((s) => s.name));
    expect(names).not.toContain('治疗伤口');
    expect(names).not.toContain('魔能爆');
    expect(names).toContain('火球术');
  });

  it('每环带剩余法术位；戏法显示「不耗位」', () => {
    const groups = spellbookGroups({
      spells: library,
      classId: 'wizard',
      resources: wizardSlots(),
    });
    const cantrip = groups.find((g) => g.level === 0);
    expect(cantrip?.slots).toBeNull();
    const third = groups.find((g) => g.level === 3);
    expect(third?.slots).toEqual({ current: 1, max: 2 });
  });

  it('没位的环阶仍列出法术，只标 hasSlot=false（不能整组隐藏）', () => {
    const groups = spellbookGroups({
      spells: library,
      classId: 'wizard',
      resources: resources([['一环法术位', 0, 4]]),
    });
    const first = groups.find((g) => g.level === 1);
    expect(first?.slots).toEqual({ current: 0, max: 4 });
    // 法术还在，只是标成没位——玩家需要看到「我会它，但我没位了」
    // （一环的两道是一环法术；火球术是三环，它自己那组才是「没登记法术位」）
    expect(first?.spells.map((s) => s.name)).toContain('魔法飞弹');
    expect(first?.spells.every((s) => !s.hasSlot)).toBe(true);
    // 三环没有对应资源 → slots 记 0/0，法术仍然列出
    const third = groups.find((g) => g.level === 3);
    expect(third?.slots).toEqual({ current: 0, max: 0 });
    expect(third?.spells.map((s) => s.name)).toContain('火球术');
  });

  it('没有职业信息 → 返回空（不猜）', () => {
    expect(spellbookGroups({ spells: library, classId: undefined, resources: [] })).toEqual([]);
  });

  it('戏法恒为 hasSlot=true（不耗位）', () => {
    const groups = spellbookGroups({
      spells: library,
      classId: 'wizard',
      resources: [],
    });
    const cantrip = groups.find((g) => g.level === 0);
    expect(cantrip?.spells.every((s) => s.hasSlot)).toBe(true);
  });

  it('组内按中文名排序（同样的输入给同样的顺序）', () => {
    const groups = spellbookGroups({
      spells: library,
      classId: 'wizard',
      resources: wizardSlots(),
    });
    const first = groups.find((g) => g.level === 1);
    const names = first?.spells.map((s) => s.name) ?? [];
    expect([...names].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))).toEqual(names);
  });

  it('标记专注与仪式', () => {
    const lib = [
      spell({
        id: 'bless',
        name: '祝福术',
        level: 1,
        duration: { concentration: true, rounds: 10, text: '1分钟' },
      }),
      spell({ id: 'detect', name: '侦测魔法', level: 1, ritual: true }),
    ];
    const groups = spellbookGroups({ spells: lib, classId: 'wizard', resources: wizardSlots() });
    const list = groups.find((g) => g.level === 1)?.spells ?? [];
    expect(list.find((s) => s.name === '祝福术')?.concentration).toBe(true);
    expect(list.find((s) => s.name === '侦测魔法')?.ritual).toBe(true);
  });
});

describe('pcSheetView（5e）', () => {
  const lib = [spell({ id: 'fireball', name: '火球术', level: 3 })];

  it('摊出基本信息 / 状态值 / 属性 / 熟练技能 / 武器 / 资源', () => {
    const view = pcSheetView({
      sheet: wizardSheet,
      resources: wizardSlots(),
      spells: lib,
      spellsLoaded: true,
    });
    expect(view.name).toBe('薇拉');
    expect(view.subtitle).toBe('D&D 5e · 法师 5 级');
    expect(view.rulebook).toBe('dnd5e');
    const ids = view.sections.map((s) => s.id);
    expect(ids).toContain('basics');
    expect(ids).toContain('vitals');
    expect(ids).toContain('abilities');
    expect(ids).toContain('weapons');
    expect(ids).toContain('resources');
  });

  it('属性行带调整值，熟练豁免有标记', () => {
    const view = pcSheetView({
      sheet: wizardSheet,
      resources: wizardSlots(),
      spells: lib,
      spellsLoaded: true,
    });
    const abilities = view.sections.find((s) => s.id === 'abilities')?.rows ?? [];
    expect(abilities.find((r) => r.label === '智力')?.value).toBe('16（+3）');
    expect(abilities.find((r) => r.label === '力量')?.value).toBe('8（-1）');
    expect(abilities.find((r) => r.label === '智力')?.note).toBe('豁免熟练');
    expect(abilities.find((r) => r.label === '力量')?.note).toBeUndefined();
  });

  it('生命值偏低标 warn（濒危提示）', () => {
    const low = { ...wizardSheet, hp: { max: 27, current: 5 } };
    const view = pcSheetView({ sheet: low, resources: [], spells: [], spellsLoaded: true });
    const vitals = view.sections.find((s) => s.id === 'vitals')?.rows ?? [];
    expect(vitals.find((r) => r.label === '生命值')?.tone).toBe('warn');
  });

  it('武器行带伤害类型与射程，已装备有标记', () => {
    const view = pcSheetView({
      sheet: wizardSheet,
      resources: wizardSlots(),
      spells: lib,
      spellsLoaded: true,
    });
    const weapons = view.sections.find((s) => s.id === 'weapons')?.rows ?? [];
    const dagger = weapons.find((r) => r.label === '匕首');
    expect(dagger?.value).toBe('1d4+1');
    expect(dagger?.note).toContain('穿刺');
    expect(dagger?.note).toContain('已装备');
    const bow = weapons.find((r) => r.label === '短弓');
    expect(bow?.note).toContain('射程 80/320 尺');
  });

  it('资源行标出长休恢复', () => {
    const view = pcSheetView({
      sheet: wizardSheet,
      resources: wizardSlots(),
      spells: lib,
      spellsLoaded: true,
    });
    const res = view.sections.find((s) => s.id === 'resources')?.rows ?? [];
    expect(res[0]?.label).toBe('一环法术位');
    expect(res[0]?.value).toBe('4/4');
    expect(res[0]?.note).toBe('长休恢复');
  });

  it('法术书按环阶分组（这就是用户要的「法术列表」）', () => {
    const view = pcSheetView({
      sheet: wizardSheet,
      resources: wizardSlots(),
      spells: lib,
      spellsLoaded: true,
    });
    expect(view.spellGroups.length).toBeGreaterThan(0);
    expect(view.spellGroups.flatMap((g) => g.spells.map((s) => s.name)).length).toBeGreaterThan(0);
  });

  it('法术库没加载 → 给出可读原因，不渲染空列表', () => {
    const view = pcSheetView({
      sheet: wizardSheet,
      resources: wizardSlots(),
      spells: [],
      spellsLoaded: false,
    });
    expect(view.spellGroups).toEqual([]);
    expect(view.spellEmptyHint).toContain('法术库还没加载');
  });

  it('没填职业 → 说明无法判断，而不是显示「不会法术」', () => {
    const noClass = { ...wizardSheet, classId: undefined };
    const view = pcSheetView({ sheet: noClass, resources: [], spells: [], spellsLoaded: true });
    expect(view.spellEmptyHint).toContain('没有填职业');
  });

  it('状态行单独列出（有状态才有这一段）', () => {
    const view = pcSheetView({
      sheet: wizardSheet,
      resources: [],
      spells: [],
      spellsLoaded: true,
      conditions: [{ label: '重伤', note: '移速减半' }],
    });
    const cond = view.sections.find((s) => s.id === 'conditions');
    expect(cond?.rows[0]?.label).toBe('重伤');
    expect(cond?.rows[0]?.note).toBe('移速减半');
  });

  it('没有状态时不出现状态分组', () => {
    const view = pcSheetView({
      sheet: wizardSheet,
      resources: [],
      spells: [],
      spellsLoaded: true,
      conditions: [],
    });
    expect(view.sections.some((s) => s.id === 'conditions')).toBe(false);
  });
});

describe('pcSheetView（COC7）', () => {
  const cocSheet = {
    rulebook: 'coc7',
    playerName: '爱丽丝',
    occupation: '记者',
    str: 50,
    con: 60,
    siz: 55,
    dex: 70,
    app: 50,
    int: 75,
    pow: 55,
    edu: 80,
    luck: 40,
    hp: 11,
    mp: 11,
    san: 55,
    db: '0',
    build: '0',
    skills: { 侦查: 60, 图书馆使用: 50, 聆听: 45 },
  };

  it('摊出属性与技能，不出现法术书', () => {
    const view = pcSheetView({ sheet: cocSheet, resources: [], spells: [] });
    expect(view.rulebook).toBe('coc7');
    expect(view.subtitle).toContain('COC7');
    expect(view.sections.some((s) => s.id === 'abilities')).toBe(true);
    expect(view.sections.some((s) => s.id === 'skills')).toBe(true);
    expect(view.spellGroups).toEqual([]);
    // 不能说「他会法术」——COC7 不用法术位体系
    expect(view.spellEmptyHint).toContain('COC7');
  });

  it('技能按数值降序（最有用的先看到）', () => {
    const view = pcSheetView({ sheet: cocSheet, resources: [], spells: [] });
    const skills = view.sections.find((s) => s.id === 'skills')?.rows ?? [];
    expect(skills[0]?.label).toBe('侦查');
    expect(skills[0]?.value).toBe('60');
  });
});

describe('坏数据不炸', () => {
  it('sheet 不是对象 → 返回可读占位', () => {
    const view = pcSheetView({ sheet: null, resources: [], spells: [] });
    expect(view.name).toBe('（无卡）');
    expect(view.sections).toEqual([]);
  });

  it('未知规则书 → 不崩，标 unknown', () => {
    const view = pcSheetView({ sheet: { rulebook: 'xyz' }, resources: [], spells: [] });
    expect(view.rulebook).toBe('unknown');
  });
});
