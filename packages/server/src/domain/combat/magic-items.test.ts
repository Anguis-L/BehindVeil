import {
  Dnd5eSheetSchema,
  MagicItemSchema,
  PcWeaponSchema,
  type MagicItem,
  type PcWeapon,
} from '@behindveil/shared';
import { describe, expect, it } from 'vitest';
import {
  equippedItemAcBonus,
  isMagicalWeapon,
  weaponAttackBonus,
  weaponDamageExpr,
} from './magic-items.js';

/**
 * 魔法物品的加值来源（M25 / P1-2）。
 *
 * 这一层的职责：把「角色卡上写了什么魔法物品」翻译成**服务端结算要用的几个数**。
 * 它不读状态板、不掷骰、不认路径——`attackBonusOf` / `armorClassOf` / `damageExprOf`
 * 调它就是全部接线。分层理由与 `map.ts` / `rest.ts` 一致：域层纯函数、骰在网关。
 */

const sword: PcWeapon = { name: '塔隆', damageExpr: '1d8+3', damageType: 'slashing' };
const talon: PcWeapon = { ...sword, magicBonus: 1 };

const armor = (over: Partial<MagicItem> = {}): MagicItem => ({
  name: '龙卫',
  equipped: true,
  acBonus: 1,
  ...over,
});

describe('weaponAttackBonus：+N 武器的攻击加值', () => {
  it('没有武器（老卡兜底口径）→ 0', () => {
    expect(weaponAttackBonus(undefined)).toBe(0);
  });

  it('普通武器 → 0（旧卡零迁移）', () => {
    expect(weaponAttackBonus(sword)).toBe(0);
  });

  it('+1 武器 → 1', () => {
    expect(weaponAttackBonus(talon)).toBe(1);
  });

  it('+2 / +3 武器按字段取值（DMG 通例）', () => {
    expect(weaponAttackBonus({ ...sword, magicBonus: 2 })).toBe(2);
    expect(weaponAttackBonus({ ...sword, magicBonus: 3 })).toBe(3);
  });
});

describe('isMagicalWeapon：魔法武器判定（封在一处）', () => {
  it('没有武器 → 不是魔法武器', () => {
    expect(isMagicalWeapon(undefined)).toBe(false);
  });

  it('普通武器 → false', () => {
    expect(isMagicalWeapon(sword)).toBe(false);
  });

  it('+N 武器 → true', () => {
    expect(isMagicalWeapon(talon)).toBe(true);
  });
});

describe('weaponDamageExpr：把 +N 并进伤害骰式', () => {
  it('普通武器原样返回（一个字符都不动）', () => {
    expect(weaponDamageExpr('1d8+3', sword)).toBe('1d8+3');
  });

  it('没有武器时原样返回', () => {
    expect(weaponDamageExpr('1d8+3', undefined)).toBe('1d8+3');
  });

  it('+1 武器追加 `+1`（保留「哪来的加值」可读）', () => {
    expect(weaponDamageExpr('1d8+3', talon)).toBe('1d8+3+1');
  });

  it('负调整值也拼得对（骰式引擎支持分段相加）', () => {
    expect(weaponDamageExpr('1d6-1', { ...sword, damageExpr: '1d6-1', magicBonus: 1 })).toBe(
      '1d6-1+1',
    );
  });
});

describe('equippedItemAcBonus：已装备物品的 AC 加值', () => {
  it('没有物品清单（旧卡）→ 0', () => {
    expect(equippedItemAcBonus(undefined)).toBe(0);
  });

  it('空清单 → 0', () => {
    expect(equippedItemAcBonus([])).toBe(0);
  });

  it('装备中的 +1 胸甲 → 1', () => {
    expect(equippedItemAcBonus([armor()])).toBe(1);
  });

  it('未装备（捡到但没穿）→ 0', () => {
    expect(equippedItemAcBonus([armor({ equipped: false })])).toBe(0);
  });

  it('多件叠加（龙卫 + 防护戒指）', () => {
    expect(equippedItemAcBonus([armor(), { name: '防护戒指', equipped: true, acBonus: 1 }])).toBe(
      2,
    );
  });

  it('没有 acBonus 的物品（药水之类）→ 0', () => {
    expect(equippedItemAcBonus([{ name: '治疗药水', equipped: true }])).toBe(0);
  });
});

describe('schema 守卫：字段形状与旧数据兼容', () => {
  it('普通武器仍合法（magicBonus 可选）', () => {
    expect(PcWeaponSchema.safeParse(sword).success).toBe(true);
  });

  it('magicBonus=0 被拒（要么普通、要么至少 +1）', () => {
    expect(PcWeaponSchema.safeParse({ ...sword, magicBonus: 0 }).success).toBe(false);
  });

  it('magicBonus=4 被拒（超过 DMG 通例）', () => {
    expect(PcWeaponSchema.safeParse({ ...sword, magicBonus: 4 }).success).toBe(false);
  });

  it('物品必须显式写 equipped（不给 default，捡到 ≠ 戴上）', () => {
    expect(MagicItemSchema.safeParse({ name: '龙卫', acBonus: 1 }).success).toBe(false);
    expect(MagicItemSchema.safeParse(armor({ equipped: false })).success).toBe(true);
  });

  it('旧角色卡（无 items）照常解析，且读回不带 items 字段', () => {
    const sheet = {
      rulebook: 'dnd5e',
      playerName: '甲',
      abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 10, cha: 10 },
      proficiencyBonus: 2,
      ac: 16,
      hp: { max: 20, current: 20 },
    };
    const parsed = Dnd5eSheetSchema.safeParse(sheet);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).not.toHaveProperty('items');
  });

  it('带 items 的角色卡解析通过', () => {
    const parsed = Dnd5eSheetSchema.safeParse({
      rulebook: 'dnd5e',
      playerName: '甲',
      abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 10, cha: 10 },
      proficiencyBonus: 2,
      ac: 16,
      hp: { max: 20, current: 20 },
      weapons: [talon],
      items: [armor()],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.items?.length).toBe(1);
    expect(parsed.success && parsed.data.weapons?.[0]?.magicBonus).toBe(1);
  });
});
