import { describe, expect, it } from 'vitest';
import {
  ITEM_EFFECT_IDS,
  ITEM_ITEM_EFFECT_IDS,
  PcWeaponSchema,
  WEAPON_ITEM_EFFECT_IDS,
  type Dnd5eSheet,
  type MagicItem,
  type StateBoard,
} from '@behindveil/shared';
import {
  effectiveStr,
  GAUNTLETS_STR,
  RING_OF_PROTECTION_SAVE_BONUS,
  saveBonusFrom,
} from './item-effects.js';
import { dnd5eSaveModifier, dnd5eSkillModifier } from '../rulebook/dnd5e.js';
import { armorClassOf, attackBonusOf, damageExprOf } from '../battlemap/opportunity.js';

/**
 * 两项被动物品效果（M25 / P2-7）。数值回核 `lmop-raw/items.json`：
 *
 * - **防护戒指**：`You gain a +1 bonus to AC and saving throws while wearing this ring.`
 *   （DMG 直版；PaBTSO 的 *Netherese* 变体那句「防脱手 +4」**LMoP 不用**，不实现）
 * - **力量手套**：`Your Strength score is 19 while you wear these gauntlets. They have no
 *   effect on you if your Strength is already 19 or higher without them.`
 *   → **设为 19**，且**原本 ≥19 时无效**
 */

const ring: MagicItem = {
  name: '防护戒指',
  equipped: true,
  acBonus: 1,
  itemId: 'ring-of-protection',
};
const gauntlets: MagicItem = {
  name: '力量手套',
  equipped: true,
  itemId: 'gauntlets-of-ogre-power',
};

const sheetWith = (items: MagicItem[] | undefined): Dnd5eSheet =>
  ({
    rulebook: 'dnd5e',
    playerName: '测试',
    occupation: '',
    abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
    proficiencyBonus: 2,
    ac: 16,
    hp: { max: 40, current: 40 },
    proficientSkills: ['athletics'],
    proficientSaves: ['str', 'con'],
    items,
  }) as Dnd5eSheet;

/** 只带一张 PC 的最小状态板（这三个推导只读角色卡） */
function boardWith(sheet: Dnd5eSheet): StateBoard {
  return {
    version: 1,
    pcs: { m1: { sheet, conditions: [], resources: [] } },
    monsters: {},
  } as unknown as StateBoard;
}

describe('力量手套：力量设为 19（含条件分支）', () => {
  it('原本 16 → 19；原本 19 → 19；原本 20 → 20（**原本 ≥19 时无效**）；不戴 → 原值', () => {
    expect(effectiveStr([gauntlets], 16)).toBe(19);
    expect(effectiveStr([gauntlets], 19)).toBe(19);
    expect(effectiveStr([gauntlets], 20)).toBe(20);
    expect(effectiveStr([], 16)).toBe(16);
    expect(effectiveStr(undefined, 16)).toBe(16);
    expect(effectiveStr([{ ...gauntlets, equipped: false }], 16)).toBe(16);
    expect(effectiveStr([{ equipped: true }], 16)).toBe(16); // 没有 itemId 的旧物品
    expect(GAUNTLETS_STR).toBe(19);
  });

  it('四项推导一次全变 19 的结果：攻击加值 / 伤害加值 / 力量豁免 / 力量检定', () => {
    const bare = sheetWith(undefined);
    const worn = sheetWith([gauntlets]);
    const bareBoard = boardWith(bare);
    const wornBoard = boardWith(worn);

    // ① 攻击加值（无武器清单 → 力/敏取高 + 熟练）：16 的力量 +3 → 19 的力量 +4
    expect(attackBonusOf(bareBoard, 'pc:m1')).toBe(3 + 2);
    expect(attackBonusOf(wornBoard, 'pc:m1')).toBe(4 + 2);

    // ② 伤害加值（无武器清单时的兜底式 = 1d8 + 力量修正）
    expect(damageExprOf(bareBoard, 'pc:m1')).toBe('1d8+3');
    expect(damageExprOf(wornBoard, 'pc:m1')).toBe('1d8+4');

    // ③ 力量豁免（熟练力量：调整值 + 熟练加值）
    expect(dnd5eSaveModifier(bare, 'str')).toBe(3 + 2);
    expect(dnd5eSaveModifier(worn, 'str')).toBe(4 + 2);

    // ④ 力量检定 / 运动技能（熟练运动：调整值 + 熟练加值）
    expect(dnd5eSkillModifier(bare, 'athletics')).toBe(3 + 2);
    expect(dnd5eSkillModifier(worn, 'athletics')).toBe(4 + 2);
  });

  it('摘下复原（有效值只影响取值，不改角色卡：`sheet.abilities.str` 始终是 16）', () => {
    const sheet = sheetWith([gauntlets]);
    const wornBoard = boardWith(sheet);
    expect(attackBonusOf(wornBoard, 'pc:m1')).toBe(6);
    const afterUnequip = sheetWith([{ ...gauntlets, equipped: false }]);
    expect(attackBonusOf(boardWith(afterUnequip), 'pc:m1')).toBe(5);
    // 角色卡本身没被改写
    expect(sheet.abilities.str).toBe(16);
  });
});

describe('防护戒指：AC +1 与所有豁免 +1', () => {
  it('豁免加值：戴上 +1、脱下 0、没写 itemId 0', () => {
    expect(saveBonusFrom([ring])).toBe(RING_OF_PROTECTION_SAVE_BONUS);
    expect(saveBonusFrom([{ ...ring, equipped: false }])).toBe(0);
    expect(saveBonusFrom([{ equipped: true }])).toBe(0); // 没有 itemId 的旧物品
    expect(saveBonusFrom(undefined)).toBe(0);
  });

  it('AC 仍 +1（不回归）：戴戒指 AC = 卡面 16 + 1', () => {
    expect(armorClassOf(boardWith(sheetWith([ring])), 'pc:m1')).toBe(17);
    expect(armorClassOf(boardWith(sheetWith(undefined)), 'pc:m1')).toBe(16);
    expect(armorClassOf(boardWith(sheetWith([{ ...ring, equipped: false }])), 'pc:m1')).toBe(16);
  });
});

describe('枚举：单一主词表 + 两侧一致（P2-7 收敛）', () => {
  it('两侧的子集都来自主词表，且主词表里每个值至少属于一侧', () => {
    const master = new Set<string>(ITEM_EFFECT_IDS);
    for (const id of WEAPON_ITEM_EFFECT_IDS) expect(master.has(id), id).toBe(true);
    for (const id of ITEM_ITEM_EFFECT_IDS) expect(master.has(id), id).toBe(true);
    for (const id of ITEM_EFFECT_IDS) {
      expect(
        (WEAPON_ITEM_EFFECT_IDS as readonly string[]).includes(id) ||
          (ITEM_ITEM_EFFECT_IDS as readonly string[]).includes(id),
        `主词表里的 ${id} 没有任何一侧使用`,
      ).toBe(true);
    }
  });

  it('武器侧就地列举 == 派生表（shared 构建的 TS2448 让那处只能手写，这里钉死一致性）', () => {
    const weaponIds = (): string[] =>
      // 探针清单直接取主词表（不再手抄一遍——手抄正是这次漂移的来源）
      [...ITEM_EFFECT_IDS].filter(
        (id) =>
          PcWeaponSchema.safeParse({
            name: 'x',
            damageExpr: '1d6',
            damageType: 'slashing',
            itemId: id,
          }).success,
      );
    expect(weaponIds()).toEqual([...WEAPON_ITEM_EFFECT_IDS]);
  });

  it('物品侧是**纯新增**：原有三个值仍全部接受（不改既有语义）', () => {
    for (const id of ['lightbringer', 'dragonguard', 'potion-of-healing']) {
      expect((ITEM_ITEM_EFFECT_IDS as readonly string[]).includes(id), id).toBe(true);
    }
    expect(ITEM_ITEM_EFFECT_IDS.length).toBeGreaterThanOrEqual(5);
    // P2-7 / P2-8 新增的四个值都在物品侧
    for (const id of ['ring-of-protection', 'gauntlets-of-ogre-power', 'staff-of-defense']) {
      expect((ITEM_ITEM_EFFECT_IDS as readonly string[]).includes(id), id).toBe(true);
    }
  });
});
