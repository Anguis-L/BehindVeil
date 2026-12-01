import { describe, expect, it } from 'vitest';
import type { AbilityKey, ClassDefinition, ProgressionTable } from '@behindveil/shared';
import { primaryAbilitiesOf, recommendLevelUp, xpProgress } from './recommend.js';

/**
 * 升级推荐（M16）。
 *
 * 用户诉求是「升级加点要有推荐」，所以这里重点验证**推荐会不会指错方向**：
 * 主属性没满 20 必须推主属性、满了要改推专长、体质太低要提醒补体质、
 * 施法者要提醒法术选择。每条推荐都必须带理由（空理由等于没推荐）。
 */

const table: ProgressionTable = {
  source: 'test',
  xpThresholds: Array.from({ length: 20 }, (_, i) => ({
    level: i + 1,
    xp: [
      0, 300, 900, 2700, 6500, 14000, 23000, 34000, 48000, 64000, 85000, 100000, 120000, 140000,
      165000, 195000, 225000, 265000, 305000, 355000,
    ][i]!,
    pb: i + 1 <= 4 ? 2 : i + 1 <= 8 ? 3 : i + 1 <= 12 ? 4 : i + 1 <= 16 ? 5 : 6,
  })),
  fixedHpPerLevel: { fighter: 6, wizard: 4, bard: 5, paladin: 6 },
  abilityNames: ['str', 'dex', 'con', 'int', 'wis', 'cha'],
  abilityLabels: {},
};

function makeClass(over: Partial<ClassDefinition> = {}): ClassDefinition {
  return {
    id: 'fighter',
    name: '战士',
    primaryAbility: '力量或敏捷',
    hitDie: 10,
    savingThrows: '力量与体质',
    skillProficiencies: '',
    armorTraining: '',
    weaponProficiencies: '',
    levels: Array.from({ length: 20 }, (_, i) => ({
      level: i + 1,
      pb: i + 1 <= 4 ? 2 : 3,
      features:
        i + 1 === 1
          ? ['战斗风格', '回气']
          : i + 1 === 2
            ? ['动作如潮（一次）']
            : i + 1 === 4
              ? ['属性值提升']
              : i + 1 === 5
                ? ['额外攻击', '战术转进']
                : [],
      resources: [],
    })),
    resourceLabels: [],
    source: 'test',
    ...over,
  };
}

const ABIL: Record<AbilityKey, number> = { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 };

describe('primaryAbilitiesOf（中文主属性串 → 属性键）', () => {
  it('单主属性', () => {
    expect(primaryAbilitiesOf(makeClass({ primaryAbility: '智力' }))).toEqual(['int']);
  });

  it('「力量或敏捷」→ 两个键', () => {
    expect(primaryAbilitiesOf(makeClass({ primaryAbility: '力量或敏捷' }))).toEqual(['str', 'dex']);
  });

  it('「力量或魅力」→ 力量与魅力', () => {
    expect(
      primaryAbilitiesOf(
        makeClass({ primaryAbility: '力量或魅力', id: 'paladin', name: '圣武士' }),
      ),
    ).toEqual(['str', 'cha']);
  });

  it('空主属性时退回施法属性', () => {
    const c = makeClass({
      primaryAbility: '',
      spellcasting: { ability: '魅力' },
      id: 'bard',
      name: '吟游诗人',
    });
    expect(primaryAbilitiesOf(c)).toEqual(['cha']);
  });

  it('都没有则返回空数组', () => {
    expect(primaryAbilitiesOf(makeClass({ primaryAbility: '' }))).toEqual([]);
  });
});

describe('升级推荐', () => {
  it('主属性没满 20：优先推主属性，且带理由', () => {
    const advice = recommendLevelUp({
      cls: makeClass(),
      table,
      build: { classId: 'fighter', level: 3, xp: 900, feats: [] },
      abilities: ABIL,
    });
    expect(advice.plan.grantsAbilityScoreIncrease).toBe(true);
    const top = advice.abilitySuggestions[0];
    expect(top?.ability).toBe('str'); // 力量 16 是最高的主属性
    expect(top?.primary).toBe(true);
    expect(top?.reason.length).toBeGreaterThan(0);
    expect(advice.headline).toContain('属性点');
  });

  it('主属性已满 20：改推专长（不再浪费属性点）', () => {
    const maxed = { ...ABIL, str: 20 };
    const advice = recommendLevelUp({
      cls: makeClass(),
      table,
      build: { classId: 'fighter', level: 7, xp: 23000, feats: [] },
      abilities: maxed,
    });
    expect(advice.abilitySuggestions).toHaveLength(0);
    const feat = advice.suggestions.find((s) => s.kind === 'feat');
    expect(feat).toBeDefined();
    expect(feat?.title).toContain('专长');
  });

  it('体质偏低时提醒补体质（生命值与专注都受影响）', () => {
    const squishy = { ...ABIL, con: 10 };
    const advice = recommendLevelUp({
      cls: makeClass(),
      table,
      build: { classId: 'fighter', level: 3, xp: 900, feats: [] },
      abilities: squishy,
    });
    const con = advice.abilitySuggestions.find((s) => s.ability === 'con');
    expect(con).toBeDefined();
    expect(con?.reason).toContain('体质');
  });

  it('两个奇数主属性时给出 +1/+1 更划算的建议', () => {
    const odd = { ...ABIL, str: 17, dex: 15 };
    const advice = recommendLevelUp({
      cls: makeClass(),
      table,
      build: { classId: 'fighter', level: 3, xp: 900, feats: [] },
      abilities: odd,
    });
    const dual = advice.abilitySuggestions.find((s) => s.label.includes('+1'));
    expect(dual).toBeDefined();
  });

  it('非 ASI 等级：不推属性点，但给出新特性与生命值', () => {
    const advice = recommendLevelUp({
      cls: makeClass(),
      table,
      build: { classId: 'fighter', level: 1, xp: 0, feats: [] },
      abilities: ABIL,
    });
    expect(advice.plan.grantsAbilityScoreIncrease).toBe(false);
    expect(advice.abilitySuggestions).toHaveLength(0);
    expect(advice.headline).toContain('生命值 +8');
    expect(advice.suggestions.some((s) => s.kind === 'feature')).toBe(true);
  });

  it('施法者会得到法术选择建议', () => {
    const wiz = makeClass({
      id: 'wizard',
      name: '法师',
      primaryAbility: '智力',
      hitDie: 6,
      spellcasting: { ability: '智力' },
    });
    const advice = recommendLevelUp({
      cls: wiz,
      table,
      build: { classId: 'wizard', level: 2, xp: 300, feats: [] },
      abilities: ABIL,
    });
    const spell = advice.suggestions.find((s) => s.kind === 'spell');
    expect(spell).toBeDefined();
    expect(spell?.reason).toContain('法术');
  });

  it('所有建议都必须带理由（空理由等于没建议）', () => {
    const advice = recommendLevelUp({
      cls: makeClass(),
      table,
      build: { classId: 'fighter', level: 3, xp: 900, feats: [] },
      abilities: ABIL,
    });
    for (const s of advice.suggestions) expect(s.reason.length).toBeGreaterThan(4);
    for (const a of advice.abilitySuggestions) expect(a.reason.length).toBeGreaterThan(4);
  });
});

describe('xpProgress', () => {
  it('1 级 150 XP：已进 150，还需 150', () => {
    const p = xpProgress(150, table);
    expect(p.level).toBe(1);
    expect(p.intoLevel).toBe(150);
    expect(p.needed).toBe(300);
  });

  it('满级时 needed 为 null', () => {
    expect(xpProgress(400000, table).needed).toBeNull();
  });
});

describe('子职建议（M16 续作）', () => {
  const SUBS = [
    {
      id: 'champion',
      classId: 'fighter' as const,
      name: '勇士',
      features: [
        { level: 3, name: '精通重击' },
        { level: 7, name: '额外战斗风格' },
      ],
      source: 'test',
    },
    {
      id: 'battle-master',
      classId: 'fighter' as const,
      name: '战斗大师',
      features: [
        { level: 3, name: '战技' },
        { level: 7, name: '知己知彼' },
      ],
      source: 'test',
    },
  ];

  it('3 级还没选子职：给出候选清单（high 优先级）', () => {
    const advice = recommendLevelUp({
      cls: makeClass(),
      table,
      build: { classId: 'fighter', level: 2, xp: 300, feats: [] },
      abilities: ABIL,
      subclasses: SUBS,
    });
    // makeClass 的 3 级特性为空，所以这里用 2→3 验证「到 3 级该选」
    const pick = advice.suggestions.find((s) => s.title.includes('选子职'));
    expect(pick).toBeDefined();
    expect(pick?.priority).toBe('high');
    expect(pick?.reason).toContain('勇士');
    expect(pick?.reason).toContain('战斗大师');
  });

  it('已选子职：给该等级子职特性而不是催选', () => {
    const advice = recommendLevelUp({
      cls: makeClass(),
      table,
      build: { classId: 'fighter', level: 6, xp: 14000, feats: [], subclass: 'champion' },
      abilities: ABIL,
      subclasses: SUBS,
    });
    expect(advice.suggestions.some((s) => s.title.includes('选子职'))).toBe(false);
    const feat = advice.suggestions.find((s) => s.title.includes('勇士'));
    expect(feat).toBeDefined();
    expect(feat?.title).toContain('额外战斗风格');
  });

  it('给了具体候选后不再重复泛泛的「子职」提示', () => {
    // 法师 3 级特性名就叫「法师子职」，若不抑制会出现两条几乎一样的建议
    const advice = recommendLevelUp({
      cls: makeClass(),
      table,
      build: { classId: 'fighter', level: 2, xp: 300, feats: [] },
      abilities: ABIL,
      subclasses: SUBS,
    });
    const subclassish = advice.suggestions.filter((s) => s.title.includes('子职'));
    expect(subclassish.length).toBe(1);
  });

  it('没有子职数据时不产生子职建议', () => {
    const advice = recommendLevelUp({
      cls: makeClass(),
      table,
      build: { classId: 'fighter', level: 2, xp: 300, feats: [] },
      abilities: ABIL,
    });
    expect(advice.suggestions.some((s) => s.title.includes('选子职'))).toBe(false);
  });
});
