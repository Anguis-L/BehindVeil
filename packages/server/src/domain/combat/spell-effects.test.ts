import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Dnd5eSheet, SpellEffect, StateBoardPc, StateBoard } from '@behindveil/shared';
import {
  applySpellAc,
  applySpellEffects,
  clearSpellEffects,
  NUMERIC_NOT_MODELED,
  planSpellEffects,
  SPELL_EFFECTS,
  spellModelStatus,
  spellModelStatusOf,
} from './spell-effects.js';
import { armorClassOf } from '../battlemap/opportunity.js';

/**
 * P2-9：让「效果本身是数字/状态」的法术真的生效（5 项）+ 「无模型」两种提示分开 + AC 守卫。
 *
 * 数值口径：本仓法术数据是 `dnd2024` 一套。虔诚护盾 **AC +2**、法师护甲
 * **AC = 13 + 敏捷调整值**、援助术**生命上限与当前各 +5**、定身类人 → **麻痹**、
 * 目盲/耳聋 → **目盲**（施法者选一）。**本轮不做** `shield`（需反应窗口）与
 * `bless`（要给每个攻击/豁免入口加「附加骰式」，落点含本轮不可改的 `special-actions.ts`）。
 */

const sheetWith = (parts: Partial<Dnd5eSheet> = {}): Dnd5eSheet =>
  ({
    rulebook: 'dnd5e',
    playerName: '布伦娜',
    occupation: '牧师',
    abilities: { str: 12, dex: 14, con: 14, int: 10, wis: 16, cha: 12 },
    proficiencyBonus: 2,
    ac: 16,
    hp: { max: 24, current: 24 },
    proficientSkills: [],
    proficientSaves: ['wis', 'con'],
    ...parts,
  }) as Dnd5eSheet;

const pcWith = (sheet: Dnd5eSheet, extra: Partial<StateBoardPc> = {}): StateBoardPc =>
  ({ sheet, conditions: [], resources: [], ...extra }) as StateBoardPc;

const boardFor = (pc: StateBoardPc): StateBoard =>
  ({ version: 1, pcs: { br: pc }, monsters: {} }) as unknown as StateBoard;

describe('逐法术：效果真的落到 PC 上', () => {
  it('定身类人：豁免失败 → conditions 出现「麻痹」（成功则什么都不发生）', () => {
    const failed = planSpellEffects({ spellId: 'hold-person', saveFailed: true, casterDexMod: 2 });
    expect(failed?.conditions.map((c) => c.id)).toEqual(['paralyzed']);
    const after = applySpellEffects(pcWith(sheetWith()), failed!);
    expect(after.conditions.map((c) => c.id)).toContain('paralyzed');

    const succeeded = planSpellEffects({
      spellId: 'hold-person',
      saveFailed: false,
      casterDexMod: 2,
    });
    expect(succeeded?.conditions).toEqual([]);
    expect(applySpellEffects(pcWith(sheetWith()), succeeded!).conditions).toEqual([]);
  });

  it('目盲术/耳聋术：豁免失败 → 目盲；给 `effectChoice` 就听施法者的（耳聋）', () => {
    const blind = planSpellEffects({
      spellId: 'blindness-deafness',
      saveFailed: true,
      casterDexMod: 2,
    });
    expect(blind?.conditions.map((c) => c.id)).toEqual(['blinded']);

    const deaf = planSpellEffects({
      spellId: 'blindness-deafness',
      saveFailed: true,
      effectChoice: 'deafened',
      casterDexMod: 2,
    });
    expect(deaf?.conditions.map((c) => c.id)).toEqual(['deafened']);
  });

  it('虔诚护盾：AC **+2**（加值），且有效 AC 从 armorClassOf 读出来', () => {
    const plan = planSpellEffects({
      spellId: 'shield-of-faith',
      saveFailed: false,
      casterDexMod: 2,
    });
    expect(plan?.effect).toMatchObject({ acBonus: 2, expiresOn: 'concentration' });
    const after = applySpellEffects(pcWith(sheetWith()), plan!);
    expect(after.spellEffects?.[0]?.acBonus).toBe(2);
    expect(armorClassOf(boardFor(after), 'pc:br')).toBe(18); // 16 + 2
  });

  it('法师护甲：AC **设为 13 + 敏捷**（当前敏捷 14 → 15）；不是加值', () => {
    const plan = planSpellEffects({ spellId: 'mage-armor', saveFailed: false, casterDexMod: 2 });
    expect(plan?.effect).toMatchObject({ acSet: 15, expiresOn: 'long_rest' });
    const after = applySpellEffects(pcWith(sheetWith({ ac: 10 })), plan!);
    // 无甲（AC 10）→ 15
    expect(armorClassOf(boardFor(after), 'pc:br')).toBe(15);
  });

  it('援助术：生命上限**与当前值**各 +5；长休时按 `clearedHpMaxBonus` 回退', () => {
    const plan = planSpellEffects({ spellId: 'aid', saveFailed: false, casterDexMod: 2 });
    expect(plan?.effect).toMatchObject({ hpMaxBonus: 5, expiresOn: 'long_rest' });
    const after = applySpellEffects(pcWith(sheetWith({ hp: { max: 24, current: 20 } })), plan!);
    expect(after.sheet.rulebook === 'dnd5e' ? after.sheet.hp : undefined).toEqual({
      max: 29,
      current: 25,
    });
    const cleared = clearSpellEffects(after.spellEffects, 'long_rest');
    expect(cleared.spellEffects).toBeUndefined();
    expect(cleared.clearedHpMaxBonus).toBe(5);
  });

  it('重施同名法术不叠加（同 id 替换）；连放两次定身类人不会出现两条麻痹', () => {
    const plan = planSpellEffects({
      spellId: 'shield-of-faith',
      saveFailed: false,
      casterDexMod: 2,
    });
    const once = applySpellEffects(pcWith(sheetWith()), plan!);
    const twice = applySpellEffects(once, plan!);
    expect(twice.spellEffects).toHaveLength(1);
    expect(armorClassOf(boardFor(twice), 'pc:br')).toBe(18); // 仍然只 +2

    const hold = planSpellEffects({ spellId: 'hold-person', saveFailed: true, casterDexMod: 2 })!;
    const held = applySpellEffects(applySpellEffects(pcWith(sheetWith()), hold), hold);
    expect(held.conditions.filter((c) => c.id === 'paralyzed')).toHaveLength(1);
  });
});

describe('`acSet` 与 `acBonus` 语义不同（用例钉住，防后来人当加值用）', () => {
  it('已有**更差**的护甲时：法师护甲按设定值抬高到 13+敏捷', () => {
    expect(applySpellAc({ base: 10, spellEffects: [{ acSet: 15 }], dexMod: 2 })).toBe(15);
  });

  it('已有**更好**的护甲时：法师护甲**不降低** AC（取 max）——当加值用就会算错', () => {
    expect(applySpellAc({ base: 18, spellEffects: [{ acSet: 15 }], dexMod: 2 })).toBe(18);
    // 若误当加值（18 + 3）就会得到 21 —— 这就是它必须走 `max` 的原因
    expect(applySpellAc({ base: 18, spellEffects: [{ acSet: 15 }], dexMod: 2 })).not.toBe(21);
  });

  it('`acSet` 与 `acBonus` 同时存在时：先取 max，再加值（两者可以叠加使用）', () => {
    expect(
      applySpellAc({
        base: 12,
        spellEffects: [{ acSet: 15 }, { acBonus: 2 }],
        dexMod: 2,
      }),
    ).toBe(17);
  });

  it('没有 spellEffects 的旧卡 → 逐字段不变（零迁移）', () => {
    expect(applySpellAc({ base: 16, spellEffects: undefined, dexMod: 2 })).toBe(16);
    expect(armorClassOf(boardFor(pcWith(sheetWith())), 'pc:br')).toBe(16);
    expect(armorClassOf(boardFor(pcWith(sheetWith())), 'pc:br')).toBe(
      sheetWith().ac, // 与「没有法术效果」时的旧口径一致（无物品加值时就是卡面 AC）
    );
  });
});

describe('「无模型」两种情形必须分开（不许把设计如此与我们没做混为一谈）', () => {
  it('叙述性（detect magic）：按「由 KP 叙事表达」处理——这是正确行为', () => {
    expect(spellModelStatus('detect-magic').kind).toBe('narrative-by-design');
    expect(
      planSpellEffects({ spellId: 'detect-magic', saveFailed: false, casterDexMod: 2 }),
    ).toBeNull();
  });

  it('规则上有数值但未实现（shield）：单独一类，播报要说明「引擎尚未实现」', () => {
    // bless 已在 P2-10 做完整（→ modeled），这一类现在以 shield 为代表
    expect(spellModelStatus('shield').kind).toBe('numeric-not-modeled');
    expect(spellModelStatus('护盾术').kind).toBe('numeric-not-modeled');
    expect([...NUMERIC_NOT_MODELED]).toContain('shield');
    expect(planSpellEffects({ spellId: 'shield', saveFailed: false, casterDexMod: 2 })).toBeNull();
  });

  it('已实现的六条：状态是 `modeled` 且表里有映射', () => {
    for (const id of [
      'hold-person',
      'blindness-deafness',
      'shield-of-faith',
      'mage-armor',
      'aid',
      'bless',
    ]) {
      const status = spellModelStatus(id);
      expect(status.kind, id).toBe('modeled');
      expect(SPELL_EFFECTS[id], id).toBeDefined();
    }
  });

  it('本轮刻意不做的在「未实现」清单里，且**不在**映射表里（不留半成品）', () => {
    // bless 已由 P2-10 做完整；仍刻意不做的是 shield（要反应窗口，本轮不假装）
    expect(SPELL_EFFECTS['shield']).toBeUndefined();
    expect(SPELL_EFFECTS['bless']).toBeDefined();
  });
});

describe('AC 守卫：不许绕过 `armorClassOf` 另算一份 PC 的 AC', () => {
  const ROOT = path.resolve(process.cwd());
  const files = (() => {
    const out: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          if (['node_modules', 'dist', '.git'].includes(entry.name)) continue;
          walk(rel);
        } else if (entry.name.endsWith('.ts') && !entry.name.includes('.test.')) {
          out.push(rel);
        }
      }
    };
    walk('packages/server/src');
    return out;
  })();

  it('`sheet.ac + 物品加值` 的组合只出现在 `armorClassOf` 里（唯一推导处）', () => {
    const offenders = files.filter((rel) => {
      // `opportunity.ts` 是唯一允许处；`magic-items.ts` 是 `equippedItemAcBonus` 的**定义**处
      if (rel.endsWith('battlemap/opportunity.ts')) return false;
      if (rel.endsWith('combat/magic-items.ts')) return false;
      const text = readFileSync(path.join(ROOT, rel), 'utf8');
      return /equippedItemAcBonus\(/.test(text) || /sheet\.ac\s*[+-]/.test(text);
    });
    expect(
      offenders,
      `这些文件自己算了 PC 的 AC（应改成调用 armorClassOf）：${offenders.join(', ')}`,
    ).toEqual([]);
  });

  it('AC 合成必须经过 `applySpellAc`（新增法术 AC 效果若绕过它，法师护甲就只在部分路径生效）', () => {
    const opportunity = readFileSync(
      path.join(ROOT, 'packages/server/src/domain/battlemap/opportunity.ts'),
      'utf8',
    );
    const fn = opportunity.slice(opportunity.indexOf('export function armorClassOf'));
    expect(fn.slice(0, fn.indexOf('\n}'))).toContain('applySpellAc');
  });
});

describe('长休 / 专注结束两条清除路径都真的存在', () => {
  it('长休清全部（含专注型）；专注结束只清专注型', () => {
    const effects: SpellEffect[] = [
      { id: 'shield-of-faith', label: '虔诚护盾', acBonus: 2, expiresOn: 'concentration' },
      { id: 'mage-armor', label: '法师护甲', acSet: 15, expiresOn: 'long_rest' },
      { id: 'aid', label: '援助术', hpMaxBonus: 5, expiresOn: 'long_rest' },
    ];
    const onConcentrationEnd = clearSpellEffects(effects, 'concentration');
    expect(onConcentrationEnd.spellEffects?.map((e) => e.id)).toEqual(['mage-armor', 'aid']);
    expect(onConcentrationEnd.clearedHpMaxBonus).toBe(0);

    const onLongRest = clearSpellEffects(effects, 'long_rest');
    expect(onLongRest.spellEffects).toBeUndefined();
    expect(onLongRest.clearedHpMaxBonus).toBe(5);
  });

  it('空数组/undefined 不抛错，也不产生改动', () => {
    expect(clearSpellEffects(undefined, 'long_rest')).toEqual({
      spellEffects: undefined,
      clearedHpMaxBonus: 0,
    });
    expect(clearSpellEffects([], 'concentration').spellEffects).toEqual([]);
  });
});

/**
 * P0-9：治疗法术属于**第三种模型**——模型在 `cast.ts` 的 `healing` 分支，不在 `SPELL_EFFECTS` 里。
 * 老分类把 7 条治疗法术全判成 `narrative-by-design`，于是同一屏出现
 * 「引擎不产生数值」+「恢复 11 点生命值（0→11）」两句互相矛盾的话。
 *
 * **判据是数据事实**（`healing` 字段），所以这一组用例**从数据文件里读**，不手写名单：
 * 数据里任何一条带 `healing` 的法术都必须判成 `modeled-healing`；将来加一条治疗法术，
 * 这条用例自动覆盖它（不会像「第二张名单」那样漏掉新条目）。
 */
/**
 * P1-12：**「引擎不产生数值」那句提示，对 168 条有数值的法术是错的**。
 *
 * 修之前：分类的第三支是**兜底**（「其余一律叙述性」）却被当**结论** ⇒
 * 圣火术/火弩术/燃烧之手这类**网关明明会掷骰落血**的法术，同屏告诉全桌「引擎不管数值」✗。
 *
 * ## ⚠️ 数字有两个层次（不写清会害下一个人 ✗）
 * - **原始层**（数据事实，改数据时变）：`resolution` 分布、哪些带 `damage`；
 * - **判据层**（前 3 支吃完之后的结果：`SPELL_EFFECTS` / `healing` / 显式名单，改判据时变）。
 * 两层都钉 ⇒ 以后红的时候能分辨「是数据变了还是判据变了」✓
 * （否则拿原始层的 115 去对判据层的 114，会去「修」一个没坏的东西 ✗）。
 */
describe('法术分类判据（P1-12）', () => {
  interface SpellEntry {
    id: string;
    name: string;
    resolution?: string;
    damage?: unknown;
    healing?: unknown;
  }
  const allSpells: SpellEntry[] = (() => {
    const raw = readFileSync(
      path.resolve(process.cwd(), 'examples/dnd2024/spells/mechanics.json'),
      'utf8',
    );
    const parsed = JSON.parse(raw) as unknown;
    return (
      Array.isArray(parsed) ? parsed : ((parsed as { spells?: unknown[] }).spells ?? [])
    ) as SpellEntry[];
  })();

  const statusOf = (s: SpellEntry) =>
    spellModelStatusOf({
      id: s.id,
      name: s.name,
      healing: s.healing,
      ...(s.resolution !== undefined ? { resolution: s.resolution } : {}),
      ...(s.damage !== undefined ? { damage: s.damage } : {}),
    }).kind;

  // ---- 原始层：数据事实（这四条断言的是 mechanics.json，不是判据）----
  it('【原始层】数据事实：391 条法术，resolution 分布固定', () => {
    expect(allSpells.length).toBe(391);
    const byRes = allSpells.reduce<Record<string, number>>((acc, s) => {
      const k = s.resolution ?? '(缺)';
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {});
    expect(byRes).toEqual({ save: 145, utility: 208, attack: 24, auto: 14 });
  });

  it('【原始层】「utility 法术不带伤害」是数据硬事实（= 0 条）', () => {
    /**
     * 为什么必须钉这条：判据的第 5 支是「`utility` ⇒ 叙述性」。
     * 若哪天有人给一个 `utility` 法术加了 `damage`，第 5 支会把它归成叙述性
     * 而**静默丢掉那份伤害** ✗ —— 正是 P1-12 那个坑的形状。
     * 这条断言让那种数据错误**无法静默** ✓。
     */
    const bad = allSpells.filter((s) => s.resolution === 'utility' && s.damage !== undefined);
    expect(bad.map((s) => s.id)).toEqual([]);
  });

  it('【原始层】`resolution∈save,attack,auto}` 里带 `damage` 的与不带的都记下来', () => {
    const settled = allSpells.filter((s) =>
      ['save', 'attack', 'auto'].includes(s.resolution ?? ''),
    );
    const withDamage = settled.filter((s) => s.damage !== undefined);
    const withoutDamage = settled.filter((s) => s.damage === undefined);
    // 原始层：183 = 115 + 68（**前 3 支还没过滤**）
    expect(settled.length).toBe(183);
    expect(withDamage.length + withoutDamage.length).toBe(183);
    expect(withoutDamage.length).toBeGreaterThan(0); // 它们「掷骰但什么都不落」⇒ 说「尚未实现」才诚实
  });

  // ---- 判据层：前 3 支（表 / healing / 显式名单）吃完之后的结果 ----
  it('【判据层】叙述性**只剩 `utility`**，且恰好 190 条', () => {
    const narrative = allSpells.filter((s) => statusOf(s) === 'narrative-by-design');
    expect(narrative.length, '数量变了 ⇒ 要么数据变了、要么判据变了').toBe(190);
    const notUtility = narrative.filter((s) => s.resolution !== 'utility');
    expect(
      notUtility.map((s) => `${s.id}($s.resolution})`),
      '非 utility 不许判成叙述性',
    ).toEqual([]);
  });

  it('【判据层】网关真的会结算的那批 ⇒ `modeled-by-resolution`（不是叙述性）', () => {
    for (const id of ['sacred-flame', 'fire-bolt', 'burning-hands', 'magic-missile']) {
      const s = allSpells.find((x) => x.id === id);
      expect(s, `数据里应有 ${id}`).toBeDefined();
      expect(statusOf(s!), id).toBe('modeled-by-resolution');
    }
  });

  it('【防一刀切】真 `utility`（侦测魔法/光亮术/法师之手）⇒ 仍是叙述性', () => {
    for (const id of ['detect-magic', 'light', 'mage-hand']) {
      const s = allSpells.find((x) => x.id === id);
      expect(statusOf(s!), id).toBe('narrative-by-design');
    }
  });

  it('【防一刀切】显式名单里的仍是 `numeric-not-modeled`（在 `damage` 判定之前）', () => {
    for (const id of ['shield', 'heroism', 'sanctuary', 'divine-favor']) {
      const s = allSpells.find((x) => x.id === id);
      expect(statusOf(s!), id).toBe('numeric-not-modeled');
    }
  });

  it('【判据层】`resolution∈save,attack,auto}` 但**无** `damage` ⇒ 诚实标注「尚未实现」', () => {
    const held = allSpells.find((s) => s.id === 'hold-monster');
    expect(held, '数据里应有 hold-monster').toBeDefined();
    // 它会掷一次豁免骰，但之后什么都不落 ⇒ 不能假装「引擎会算」
    expect(statusOf(held!)).toBe('numeric-not-modeled');
  });
});

describe('治疗法术（第三种模型，P0-9）', () => {
  interface SpellEntry {
    id: string;
    name: string;
    healing?: unknown;
  }
  const healingSpells: SpellEntry[] = (() => {
    const raw = readFileSync(
      path.resolve(process.cwd(), 'examples/dnd2024/spells/mechanics.json'),
      'utf8',
    );
    const parsed = JSON.parse(raw) as unknown;
    const list = (
      Array.isArray(parsed) ? parsed : ((parsed as { spells?: unknown[] }).spells ?? [])
    ) as SpellEntry[];
    return list.filter((s) => s.healing !== undefined);
  })();

  it('数据里带 `healing` 的**每一条**都判成 `modeled-healing`（不是「叙述性」）', () => {
    expect(healingSpells.length).toBeGreaterThanOrEqual(7);
    const wrong = healingSpells.filter(
      (s) =>
        spellModelStatusOf({ id: s.id, name: s.name, healing: s.healing }).kind !==
        'modeled-healing',
    );
    expect(
      wrong.map((s) => s.id),
      '被判错的治疗法术',
    ).toEqual([]);
  });

  it('7 个治疗法术**逐条**点名（表驱动，不只测一个）', () => {
    const ids = healingSpells.map((s) => s.id);
    for (const id of [
      'cure-wounds',
      'healing-word',
      'prayer-of-healing',
      'aura-of-vitality',
      'mass-healing-word',
      'mass-cure-wounds',
      'regenerate',
    ]) {
      expect(ids, `数据里应有 ${id}`).toContain(id);
      const entry = healingSpells.find((s) => s.id === id)!;
      const status = spellModelStatusOf({ id: entry.id, name: entry.name, healing: entry.healing });
      expect(status.kind, id).toBe('modeled-healing');
      expect(status.kind, `${id} 不许再判成叙述性`).not.toBe('narrative-by-design');
    }
  });

  it('反向不回归：叙述性仍叙述性、未实现仍未实现', () => {
    expect(spellModelStatusOf({ id: 'detect-magic', name: '侦测魔法' }).kind).toBe(
      'narrative-by-design',
    );
    expect(spellModelStatusOf({ id: 'light', name: '光亮术' }).kind).toBe('narrative-by-design');
    expect(spellModelStatusOf({ id: 'shield', name: '护盾术' }).kind).toBe('numeric-not-modeled');
    // P2-12 之后神导术/抵抗术已实现，这一类的代表换成仍未做的 `heroism`
    expect(spellModelStatusOf({ id: 'heroism', name: '英雄气概' }).kind).toBe(
      'numeric-not-modeled',
    );
  });

  it('判据是**字段**不是名字：没有 `healing` 的功能类不会被误判成治疗模型', () => {
    expect(spellModelStatusOf({ id: 'mage-hand', name: '法师之手' }).kind).toBe(
      'narrative-by-design',
    );
  });
});
