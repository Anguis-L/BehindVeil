import { describe, expect, it } from 'vitest';
import type { StateBoardPc } from '@behindveil/shared';
import { cardSheetOf, sheetDriftOf } from './card-sheet.js';

/**
 * 「卡 = 角色模板」的字段边界（2026-11-05）。
 *
 * ## 这条边界在防什么
 *
 * `save-to-card` 现在读**当前会话的状态板**（升级/装备/物品只写在那儿，
 * 名册那份是开团时的旧快照）⇒ 但状态板的 sheet **混着会话态**：
 * 当前 HP、临时生命、死亡豁免、法术带来的生命上限加成、生命上限削减。
 *
 * ⇒ 这些**不该**进卡：卡是「下一场开局的角色模板」，不是「这一场的存档」。
 *
 * ## 判据
 *
 * ① **模板字段照抄**：六维、等级、熟练、装备、物品；
 * ② **开局即满**：`hp.current` 拉满（由 `normalizeSheetForCard` 做）；
 * ③ **会话态还原**：援助术的 `hp.max` 加成、生命上限削减 ⇒ 还原成**模板值**。
 */

function sheetOf(over: Record<string, unknown> = {}): StateBoardPc['sheet'] {
  return {
    rulebook: 'dnd5e',
    playerName: '阿尔德里克',
    occupation: '战士',
    abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
    proficiencyBonus: 2,
    ac: 18,
    hp: { max: 28, current: 28 },
    level: 3,
    ...over,
  } as StateBoardPc['sheet'];
}

function pcOf(over: Partial<StateBoardPc> = {}): StateBoardPc {
  return {
    sheet: sheetOf(),
    conditions: [],
    resources: [],
    ...over,
  };
}

describe('sheetDriftOf：这一场把生命上限改了多少', () => {
  it('没有法术效果也没有削减 ⇒ 漂移 0', () => {
    expect(sheetDriftOf(pcOf()).hpMaxDelta).toBe(0);
  });

  it('援助术（hpMaxBonus=5）⇒ +5', () => {
    const pc = pcOf({
      spellEffects: [{ id: 'aid', label: '援助术', hpMaxBonus: 5, expiresOn: 'long_rest' }],
    });
    expect(sheetDriftOf(pc).hpMaxDelta).toBe(5);
  });

  it('生命上限削减（hpMaxReduction=8）⇒ −8', () => {
    expect(sheetDriftOf(pcOf({ hpMaxReduction: 8 })).hpMaxDelta).toBe(-8);
  });

  it('两个来源同时存在 ⇒ 相加（不是取其一）', () => {
    const pc = pcOf({
      hpMaxReduction: 3,
      spellEffects: [{ id: 'aid', label: '援助术', hpMaxBonus: 5, expiresOn: 'long_rest' }],
    });
    expect(sheetDriftOf(pc).hpMaxDelta).toBe(2);
  });
});

describe('cardSheetOf：状态板 → 可存卡的模板', () => {
  it('模板字段照抄（等级/熟练/装备）', () => {
    const pc = pcOf({
      sheet: sheetOf({
        level: 5,
        proficiencyBonus: 3,
        hp: { max: 40, current: 22 },
        weapons: [{ name: '长剑', damage: '1d8' }],
      }),
    });
    const out = cardSheetOf(pc, sheetOf());
    expect(out.rulebook).toBe('dnd5e');
    expect((out as { level?: number }).level).toBe(5);
    expect((out as { proficiencyBonus?: number }).proficiencyBonus).toBe(3);
    expect((out as { hp: { max: number } }).hp.max).toBe(40);
  });

  it('会话态不进卡：临时生命与死亡豁免被清掉', () => {
    const pc = pcOf({
      sheet: sheetOf({
        tempHp: 7,
        deathSaves: { successes: 0, failures: 2, stable: false, dead: false },
      }),
    });
    const out = cardSheetOf(pc, sheetOf()) as Record<string, unknown>;
    expect(out.tempHp).toBeUndefined();
    expect(out.deathSaves).toBeUndefined();
  });

  it('援助术的生命上限加成被还原成模板值', () => {
    // 名册模板：上限 28；这一场被援助术加到 33
    const template = sheetOf({ hp: { max: 28, current: 28 } });
    const pc = pcOf({
      sheet: sheetOf({ hp: { max: 33, current: 30 } }),
      spellEffects: [{ id: 'aid', label: '援助术', hpMaxBonus: 5, expiresOn: 'long_rest' }],
    });
    const out = cardSheetOf(pc, template) as { hp: { max: number; current: number } };
    expect(out.hp.max).toBe(28); // 还原回模板上限
    expect(out.hp.current).toBe(30); // 当前值不动（后面由 normalizeSheetForCard 拉满）
  });

  it('生命上限削减被还原成模板值', () => {
    const template = sheetOf({ hp: { max: 28, current: 28 } });
    const pc = pcOf({
      sheet: sheetOf({ hp: { max: 20, current: 20 } }),
      hpMaxReduction: 8,
    });
    const out = cardSheetOf(pc, template) as { hp: { max: number } };
    expect(out.hp.max).toBe(28);
  });

  it('没有基准（该成员没声明过）⇒ 宁可不动上限，也不凭空造一个错的', () => {
    const pc = pcOf({
      sheet: sheetOf({ hp: { max: 33, current: 30 } }),
      spellEffects: [{ id: 'aid', label: '援助术', hpMaxBonus: 5, expiresOn: 'long_rest' }],
    });
    const out = cardSheetOf(pc, undefined) as { hp: { max: number } };
    expect(out.hp.max).toBe(33); // 不动（不是猜出来的 28）
  });

  it('COC7 卡原样带走（没有 5e 那套上限口径）', () => {
    const coc = {
      rulebook: 'coc7' as const,
      playerName: '记者乙',
      occupation: '记者',
      str: 50,
      con: 50,
      siz: 60,
      dex: 60,
      app: 50,
      int: 60,
      pow: 50,
      edu: 60,
      luck: 50,
      hp: 12,
      mp: 15,
      san: 55,
      db: 'DB',
      build: '0',
      skills: {},
    };
    const pc: StateBoardPc = {
      sheet: coc,
      conditions: [],
      resources: [],
    };
    expect(cardSheetOf(pc, undefined)).toEqual(coc);
  });
});
