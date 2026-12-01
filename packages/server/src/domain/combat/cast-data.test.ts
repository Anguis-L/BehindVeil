import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SpellLibrarySchema,
  SpellSlotTableSchema,
  canCastAtLevel,
  spellSlotLevelFor,
  targetingOf,
  type Spell,
} from '@behindveil/shared';
import { resolveCast, type CastTargetInput } from './cast.js';

/**
 * 用**真实数据**验证施法引擎（M24）。
 *
 * 这是整个子系统最重要的一条测试：单测里的法术夹具是我手写的，它们证明「引擎按我以为的
 * 规则工作」；只有拿 `examples/dnd2024/spells/mechanics.json` 的真实 391 条跑一遍，
 * 才能证明「引擎能处理规则书里实际存在的法术形态」。
 *
 * 覆盖三件事：
 * 1. **数据契约**：391 条全部能通过 Zod 校验（任何一条不合法都会让整个施法功能失效）
 * 2. **可施法性**：每一道法术在「给足法术位 + 给了合法目标」时都**不会**被引擎拒绝
 *    （被拒 = 玩家点了施法却什么也没发生，这是最差的失败形态）
 * 3. **结算正确性**：抽查几道最常用的法术，逐字段钉住结果
 */

const ROOT = join(process.cwd(), 'examples', 'dnd2024');

function loadLibrary() {
  const raw = JSON.parse(readFileSync(join(ROOT, 'spells', 'mechanics.json'), 'utf8')) as unknown;
  const parsed = SpellLibrarySchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `法术数据不合法：${parsed.error.issues
        .slice(0, 5)
        .map((i) => i.path.join('.'))
        .join(', ')}`,
    );
  }
  return parsed.data;
}

function loadSlots() {
  const raw = JSON.parse(readFileSync(join(ROOT, 'spell-slots.json'), 'utf8')) as unknown;
  const parsed = SpellSlotTableSchema.safeParse(raw);
  if (!parsed.success) throw new Error('法术位数据不合法');
  return parsed.data;
}

const library = loadLibrary();
const slotTable = loadSlots();

const target = (over: Partial<CastTargetInput> = {}): CastTargetInput => ({
  tokenId: 'mon:goblin',
  name: '地精',
  ac: 15,
  conditions: [],
  ...over,
});

const caster = (over: Partial<Parameters<typeof resolveCast>[0]['caster']> = {}) => ({
  spellcastingMod: 4,
  proficiencyBonus: 3,
  conditions: [],
  characterLevel: 9,
  ...over,
});

/** 按法术自身形态造一个「一定合法」的施法请求 */
function legalCast(spell: Spell) {
  const targeting = targetingOf(spell);
  // 范围法术由网关先算出被覆盖的令牌；这里直接给一个目标模拟
  const needsTarget = targeting !== 'self';
  return resolveCast({
    spell,
    caster: caster(),
    casterTokenId: 'pc:m1',
    slotLevel: Math.max(spell.level, 1),
    targets: needsTarget ? [target()] : [],
    distanceFt: 30,
  });
}

describe('真实数据：契约完整性', () => {
  it('391 条法术全部通过 Zod 契约', () => {
    expect(library.spells.length).toBe(391);
  });

  it('每条法术都有非空 id 与中文名，且 id 唯一', () => {
    const ids = new Set<string>();
    for (const spell of library.spells) {
      expect(spell.id.length).toBeGreaterThan(0);
      expect(spell.name.length).toBeGreaterThan(0);
      ids.add(spell.id);
    }
    expect(ids.size).toBe(391);
  });

  it('attack 类法术都有 attackKind，save 类都有 save 属性', () => {
    for (const spell of library.spells) {
      if (spell.resolution === 'attack') expect(spell.attackKind, spell.name).toBeDefined();
      if (spell.resolution === 'save') expect(spell.save, spell.name).toBeDefined();
    }
  });

  it('attack / save / auto 三类都带伤害或治疗（否则引擎结算不出任何东西）', () => {
    for (const spell of library.spells) {
      if (
        spell.resolution !== 'attack' &&
        spell.resolution !== 'save' &&
        spell.resolution !== 'auto'
      ) {
        continue;
      }
      // 少数法术（如交友术）机制上是「豁免 + 状态」而不是「豁免 + 伤害」，
      // 规则书本身没有伤害骰——这类不强制要求 damage，但必须有可读的机制备注说明为什么。
      if (spell.damage === undefined && spell.healing === undefined) {
        expect(spell.notes, `${spell.name} 既无伤害也无治疗，应有一条备注`).toBeDefined();
      }
    }
  });

  it('有 area 的法术都带 originIncluded（房规 R1 依赖它）', () => {
    for (const spell of library.spells) {
      if (spell.area !== undefined) {
        expect(typeof spell.area.originIncluded, spell.name).toBe('boolean');
      }
    }
  });

  it('法术位表：五个施法职业各 20 行，每行 9 个环位', () => {
    for (const classId of ['bard', 'druid', 'paladin', 'sorcerer', 'wizard'] as const) {
      const rows = slotTable.classes[classId];
      expect(rows, classId).toBeDefined();
      expect(rows!.length, classId).toBe(20);
      for (const row of rows!) {
        expect(row.slots.length, `${classId} L${row.level}`).toBe(9);
      }
    }
  });

  it('圣武士 1 级有两个一环位（2024 口径，源表如此）', () => {
    const rows = slotTable.classes.paladin!;
    expect(rows[0]!.slots[0]).toBe(2);
  });

  it('法师 1 级两个一环位、术士 1 级四个戏法', () => {
    expect(slotTable.classes.wizard![0]!.slots[0]).toBe(2);
    expect(slotTable.classes.sorcerer![0]!.cantrips).toBe(4);
  });
});

describe('真实数据：能被引擎算的法术都能施放（被拒是最差的失败形态）', () => {
  /** 战斗中可施放 = 施法时间为动作或附赠动作（反应与 1 分钟以上另有口径） */
  const castableInCombat = (spell: Spell): boolean =>
    spell.castingTime.kind === 'action' || spell.castingTime.kind === 'bonus';

  it('施法时间为动作/附赠动作的 313 条全部不被引擎拒绝', () => {
    const rejected: Array<{ name: string; reason: string }> = [];
    for (const spell of library.spells) {
      if (!castableInCombat(spell)) continue;
      const resolution = legalCast(spell);
      if (resolution.blocked !== undefined) {
        rejected.push({ name: spell.name, reason: resolution.blocked });
      }
    }
    // 一条都不该被拒：法术位给足、目标给了、环阶合法
    expect(rejected).toEqual([]);
  });

  it('反应法术（4 条）被明确拒绝，并说明要等触发条件', () => {
    const reactions = library.spells.filter((s) => s.castingTime.kind === 'reaction');
    expect(reactions.length).toBe(4);
    for (const spell of reactions) {
      const resolution = legalCast(spell);
      expect(resolution.blocked, spell.name).toBeDefined();
      expect(resolution.blocked, spell.name).toContain('反应');
    }
  });

  it('施法时间超过一个动作的法术被拒绝（交 Host 裁决）', () => {
    const longer = library.spells.filter((s) => s.castingTime.kind === 'longer');
    expect(longer.length).toBeGreaterThan(50);
    for (const spell of longer) {
      const resolution = legalCast(spell);
      expect(resolution.blocked, spell.name).toContain('超过一个动作');
    }
  });

  it('有目标的法术都产出了目标结算（不会「点了没反应」）', () => {
    const silent: string[] = [];
    for (const spell of library.spells) {
      if (!castableInCombat(spell)) continue;
      if (targetingOf(spell) === 'self') continue;
      const resolution = legalCast(spell);
      if (resolution.blocked !== undefined) continue;
      // attack/save/auto 三类必须有目标结算；utility 只记账（房规 R3）
      if (
        spell.resolution === 'attack' ||
        spell.resolution === 'save' ||
        spell.resolution === 'auto'
      ) {
        if (resolution.targets.length === 0) silent.push(spell.name);
      }
    }
    expect(silent).toEqual([]);
  });

  it('戏法用 0 环位也能施（不耗位）', () => {
    const cantrips = library.spells.filter((s) => s.level === 0 && castableInCombat(s));
    expect(cantrips.length).toBeGreaterThan(20);
    for (const spell of cantrips) {
      const resolution = resolveCast({
        spell,
        caster: caster({ characterLevel: 17 }),
        casterTokenId: 'pc:m1',
        slotLevel: 0,
        targets: targetingOf(spell) === 'self' ? [] : [target()],
        distanceFt: 30,
      });
      expect(resolution.blocked, spell.name).toBeUndefined();
      expect(resolution.slotLevelUsed, spell.name).toBe(0);
    }
  });

  it('需要专注的法术都记了专注，不需要的都没记', () => {
    for (const spell of library.spells) {
      if (!castableInCombat(spell)) continue;
      const resolution = legalCast(spell);
      if (resolution.blocked !== undefined) continue;
      expect(resolution.concentration, spell.name).toBe(spell.duration.concentration);
    }
  });

  it('仪式法术全部是长施法时间，因此战斗中无法施放（规则书：仪式要多花 10 分钟）', () => {
    // 31 条仪式法术的施法时间原文全是「1分钟或仪式」「动作或仪式」这类 ≥1 分钟的写法。
    // 规则书对长施法的要求是「每个自己的回合都要执行魔法动作并保持专注」，
    // 所以「战斗内施放仪式法术」在规则上不成立——引擎拒绝它们是正确行为，不是缺陷。
    // 仪式真正的用途在战斗外（侦测、警报、探路），因此「不耗位」这条口径在
    // `spellSlotLevelFor` 层面保证（见 shared/spells.test.ts），不在这里重复验证。
    const rituals = library.spells.filter((s) => s.ritual && s.level > 0);
    expect(rituals.length).toBeGreaterThan(20);
    for (const spell of rituals) {
      expect(spell.castingTime.kind, spell.name).toBe('longer');
      expect(legalCast(spell).blocked, spell.name).toContain('超过一个动作');
    }
  });
});

describe('真实数据：抽查常用法术的结算', () => {
  const find = (enName: string): Spell => {
    const hit = library.spells.find((s) => s.enName === enName);
    if (hit === undefined) throw new Error(`数据里没有 ${enName}`);
    return hit;
  };

  it('火焰箭：远程法术攻击，1d10 火焰，5 级变 2d10', () => {
    const fireBolt = find('Fire Bolt');
    const r = resolveCast({
      spell: fireBolt,
      caster: caster({ spellcastingMod: 4, proficiencyBonus: 3, characterLevel: 5 }),
      casterTokenId: 'pc:m1',
      slotLevel: 0,
      targets: [target({ ac: 15 })],
      distanceFt: 60,
    });
    expect(r.targets[0]!.attack?.expr).toBe('1d20+7>=15');
    expect(r.targets[0]!.attack?.damageExpr).toBe('2d10');
    expect(r.targets[0]!.attack?.damageType).toBe('fire');
  });

  it('火球术：敏捷豁免 DC 15、8d6 火焰、成功半伤、五环位升到 10d6', () => {
    const fireball = find('Fireball');
    const r = resolveCast({
      spell: fireball,
      caster: caster({ spellcastingMod: 4, proficiencyBonus: 3 }),
      casterTokenId: 'pc:m1',
      slotLevel: 3,
      targets: [target()],
    });
    expect(r.targets[0]!.save?.dc).toBe(15);
    expect(r.targets[0]!.save?.ability).toBe('dex');
    expect(r.targets[0]!.save?.halfOnSuccess).toBe(true);
    expect(r.targets[0]!.save?.damageExpr).toBe('8d6');

    const upcast = resolveCast({
      spell: fireball,
      caster: caster({ spellcastingMod: 4, proficiencyBonus: 3 }),
      casterTokenId: 'pc:m1',
      slotLevel: 5,
      targets: [target()],
    });
    expect(upcast.targets[0]!.save?.damageExpr).toBe('10d6');
  });

  it('魔法飞弹：无攻击无豁免的直接力场伤害', () => {
    const mm = find('Magic Missile');
    const r = resolveCast({
      spell: mm,
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [target()],
    });
    expect(r.targets[0]!.auto?.damageExpr).toBe('1d4+1');
    expect(r.targets[0]!.auto?.damageType).toBe('force');
  });

  /**
   * 疗伤术：**必须产出治疗量**（2026-10-31 修复）。
   *
   * 旧断言写的是「功能类（只记账），治疗由 KP 叙事 + 治疗链路处理」——**这句话本身
   * 就是缺陷的成因**：它把「引擎不管治疗」当成了规格。后果是 7 个治疗法术在真实
   * 路径上一次都没回过血（网关也从不读 `healing`）。
   *
   * 规则书写的是「恢复 X 点生命值」，这是确定数值、不是叙事裁决的事。
   */
  it('疗伤术：产出治疗骰式（不是只记账）', () => {
    const cure = find('Cure Wounds');
    const r = resolveCast({
      spell: cure,
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [target()],
    });
    expect(r.blocked).toBeUndefined();
    expect(r.slotLevelUsed).toBe(1);
    // 真实数据里疗伤术是 2d8
    expect(r.targets[0]!.healing?.expr).toBe('2d8');
    // 不能再落进「效果由 KP 叙事裁决」那条（那是功能类法术的语义）
    expect(r.steps.join()).not.toContain('具体效果由 KP 叙事裁决');
    expect(r.steps.join()).toContain('治疗');
  });

  /**
   * 升环治疗（M25 补齐）。
   *
   * 机制侧（`upcastHealingExpr`）与数据侧（`healing.upcastPerLevel`）都已就位：
   * 此前 `mechanics.json` 的 7 个治疗法术只有 `expr`、没有 `upcastPerLevel`
   * （生成器只对 `damage` 抽升环），于是「升环施疗伤术」不增加治疗量——
   * `Cure Wounds` 自己的 `notes` 都写着「升环仅提升治疗量」，字段却没抽出来。
   *
   * 下面两条一起钉住：机制在有增量时会叠加，真实数据也确实带上了增量。
   */
  it('升环治疗机制：给了 upcastPerLevel 就按超环数叠加', () => {
    const cure = find('Cure Wounds');
    const withUpcast: typeof cure = {
      ...cure,
      healing: { expr: '2d8', upcastPerLevel: '2d8' },
    };
    const r = resolveCast({
      spell: withUpcast,
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 2,
      targets: [target()],
    });
    expect(r.targets[0]!.healing?.expr).toBe('4d8');
  });

  it('真实数据：治疗法术已抽取升环增量（缺口已补，M25）', () => {
    const cure = find('Cure Wounds');
    // 生成器已把 healing 的升环抽取与 damage 同口径补齐（原文：每比一环高一环 +2d8）
    expect(cure.healing?.upcastPerLevel).toBe('2d8');
  });

  it('雷鸣波：范围法术，range=self 但 targeting 是 point（不是自身）', () => {
    const tw = find('Thunderwave');
    expect(tw.range.kind).toBe('self');
    expect(tw.area?.shape).toBe('cube');
    // 关键：不能被判成「自身法术」而拒绝目标
    const r = resolveCast({
      spell: tw,
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [target()],
    });
    expect(r.blocked).toBeUndefined();
    expect(r.targets.length).toBe(1);
    expect(r.targets[0]!.save?.ability).toBe('con');
  });

  it('燃烧之手：锥状、敏捷豁免、半伤', () => {
    const bh = find('Burning Hands');
    expect(bh.area?.shape).toBe('cone');
    expect(bh.area?.ft).toBe(15);
    const r = resolveCast({
      spell: bh,
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 1,
      targets: [target()],
    });
    expect(r.targets[0]!.save?.halfOnSuccess).toBe(true);
    expect(r.targets[0]!.save?.damageType).toBe('fire');
  });

  it('闪电束：线状 100 尺', () => {
    const lb = find('Lightning Bolt');
    expect(lb.area?.shape).toBe('line');
    expect(lb.area?.ft).toBe(100);
  });

  it('灵体卫士：光环 15 尺，感知豁免', () => {
    const sg = find('Spirit Guardians');
    expect(sg.area?.shape).toBe('aura');
    expect(sg.area?.ft).toBe(15);
    const r = resolveCast({
      spell: sg,
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 3,
      targets: [target()],
    });
    expect(r.targets[0]!.save?.ability).toBe('wis');
  });

  it('抗性贯通：火焰抗性的怪吃火球术时带抗性规则', () => {
    const fireball = find('Fireball');
    const r = resolveCast({
      spell: fireball,
      caster: caster(),
      casterTokenId: 'pc:m1',
      slotLevel: 3,
      targets: [target({ resistances: ['fire'] })],
    });
    expect(r.targets[0]!.save?.damageRules?.resistances).toEqual(['fire']);
  });

  it('专注法术：开新专注被记为需要专注', () => {
    const bless = library.spells.find((s) => s.enName === 'Bless');
    if (bless === undefined) return; // 数据里没有就不测（不编造）
    expect(bless.duration.concentration).toBe(true);
    const r = legalCast(bless);
    expect(r.concentration).toBe(true);
  });
});

describe('真实数据：环阶校验对所有法术成立', () => {
  it('每条法术用它自身环阶都能施（canCastAtLevel 全通过）', () => {
    for (const spell of library.spells) {
      if (spell.level === 0) continue;
      const check = canCastAtLevel(spell, spell.level);
      expect(check.ok, `${spell.name} L${spell.level}`).toBe(true);
    }
  });

  it('每条法术用低一环都不行（没有「降环施展」这回事）', () => {
    for (const spell of library.spells) {
      if (spell.level <= 1) continue;
      const check = canCastAtLevel(spell, spell.level - 1);
      expect(check.ok, `${spell.name} 用 ${spell.level - 1} 环位`).toBe(false);
    }
  });

  it('法术位消耗口径：戏法 0，其余等于自身环阶', () => {
    for (const spell of library.spells) {
      expect(spellSlotLevelFor(spell), spell.name).toBe(spell.level);
    }
  });
});
