import { describe, expect, it } from 'vitest';
import type { BattleMapState, Monster, PcWeapon, StateBoard } from '@behindveil/shared';
import { critDamageExpr } from '../combat/attack.js';
import {
  DEFAULT_REACH_FT,
  armorClassOf,
  attackBonusOf,
  damageExprOf,
  opportunityAttackers,
  opportunityPreview,
  weaponOf,
} from './opportunity.js';

/**
 * 机会攻击判定（M17 续作）。
 *
 * 这是最容易「判错就打错人」的一块：离开近身范围才触发、撤离动作不触发、
 * 同阵营不触发、已经贴着走出去也不再重复触发。逐条钉住。
 */

const GRID = { cols: 12, rows: 8, ftPerCell: 5 };

function mapWith(tokens: Array<{ id: string; col: number; row: number }>): BattleMapState {
  return {
    name: '测试图',
    asset: 'a.webp',
    grid: GRID,
    tokens: tokens.map((t) => ({
      id: t.id,
      cell: { col: t.col, row: t.row },
      size: 1,
      speedFt: 30,
      movedFt: 0,
    })),
    hazards: [],
    pois: [],
    playerVisible: true,
  };
}

const FIGHTER = {
  rulebook: 'dnd5e' as const,
  playerName: '阿尔德里克',
  occupation: '',
  abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
  proficiencyBonus: 2,
  ac: 18,
  hp: { max: 28, current: 28 },
  proficientSkills: [],
  proficientSaves: [],
};

const GOBLIN: Monster = {
  id: 'g1',
  name: '地精',
  ac: 15,
  hp: { max: 7, current: 7 },
  attackBonus: 4,
  damageExpr: '1d6+2',
};

function boardWith(over: Partial<StateBoard> = {}): StateBoard {
  return {
    version: 1,
    pcs: {
      m1: { sheet: FIGHTER, conditions: [], resources: [] },
    },
    scene: { name: '', time: '', publicDesc: '' },
    facts: [],
    monsters: { g1: GOBLIN },
    updatedAt: '2026-10-29T00:00:00.000Z',
    ...over,
  };
}

describe('attackBonusOf / armorClassOf / damageExprOf', () => {
  it('怪物用卡上的攻击加值与伤害骰', () => {
    const b = boardWith();
    expect(attackBonusOf(b, 'mon:g1')).toBe(4);
    expect(damageExprOf(b, 'mon:g1')).toBe('1d6+2');
    expect(armorClassOf(b, 'mon:g1')).toBe(15);
  });

  it('PC 攻击加值 = 力量/敏捷取高 + 熟练', () => {
    const b = boardWith();
    // str16 → +3，dex12 → +1，取 +3，熟练 +2 → +5
    expect(attackBonusOf(b, 'pc:m1')).toBe(5);
  });

  it('PC 伤害骰带力量修正', () => {
    expect(damageExprOf(boardWith(), 'pc:m1')).toBe('1d8+3');
  });

  it('力量为负时伤害骰用减号（骰式文法不接受 +-）', () => {
    const weak = {
      ...FIGHTER,
      abilities: { ...FIGHTER.abilities, str: 8 },
    };
    const b = boardWith({ pcs: { m1: { sheet: weak, conditions: [], resources: [] } } });
    expect(damageExprOf(b, 'pc:m1')).toBe('1d8-1');
  });

  it('缺数据的令牌给保守默认（AC 10 / 无伤害）', () => {
    const b = boardWith({ monsters: {} });
    expect(armorClassOf(b, 'mon:ghost')).toBe(10);
    expect(damageExprOf(b, 'mon:ghost')).toBeUndefined();
  });
});

describe('opportunityAttackers', () => {
  it('离开相邻格 → 触发', () => {
    const map = mapWith([
      { id: 'pc:m1', col: 5, row: 5 },
      { id: 'mon:g1', col: 6, row: 5 },
    ]);
    const list = opportunityAttackers({
      map,
      board: boardWith(),
      moverId: 'pc:m1',
      from: { col: 5, row: 5 },
      to: { col: 8, row: 5 },
    });
    expect(list).toHaveLength(1);
    expect(list[0]?.tokenId).toBe('mon:g1');
    expect(list[0]?.name).toBe('地精');
    expect(list[0]?.attackBonus).toBe(4);
  });

  it('仍在范围内（相邻格内挪动）→ 不触发', () => {
    const map = mapWith([
      { id: 'pc:m1', col: 5, row: 5 },
      { id: 'mon:g1', col: 6, row: 5 },
    ]);
    const list = opportunityAttackers({
      map,
      board: boardWith(),
      moverId: 'pc:m1',
      from: { col: 5, row: 5 },
      to: { col: 5, row: 6 }, // 仍与 g1(6,5) 对角相邻 = 5 尺
    });
    expect(list).toHaveLength(0);
  });

  it('撤离（Disengage）→ 一律不触发', () => {
    const map = mapWith([
      { id: 'pc:m1', col: 5, row: 5 },
      { id: 'mon:g1', col: 6, row: 5 },
    ]);
    const list = opportunityAttackers({
      map,
      board: boardWith(),
      moverId: 'pc:m1',
      from: { col: 5, row: 5 },
      to: { col: 10, row: 5 },
      disengage: true,
    });
    expect(list).toHaveLength(0);
  });

  it('原本就不在范围内 → 不触发（不是「离开」）', () => {
    const map = mapWith([
      { id: 'pc:m1', col: 0, row: 0 },
      { id: 'mon:g1', col: 6, row: 5 },
    ]);
    const list = opportunityAttackers({
      map,
      board: boardWith(),
      moverId: 'pc:m1',
      from: { col: 0, row: 0 },
      to: { col: 0, row: 3 },
    });
    expect(list).toHaveLength(0);
  });

  it('同阵营不触发（两个 PC 之间）', () => {
    const map = mapWith([
      { id: 'pc:m1', col: 5, row: 5 },
      { id: 'pc:m2', col: 6, row: 5 },
    ]);
    const b = boardWith({
      pcs: {
        m1: { sheet: FIGHTER, conditions: [], resources: [] },
        m2: { sheet: { ...FIGHTER, playerName: '莉亚' }, conditions: [], resources: [] },
      },
    });
    const list = opportunityAttackers({
      map,
      board: b,
      moverId: 'pc:m1',
      from: { col: 5, row: 5 },
      to: { col: 9, row: 5 },
    });
    expect(list).toHaveLength(0);
  });

  it('怪物离开 PC 近身 → PC 反击（双向）', () => {
    const map = mapWith([
      { id: 'pc:m1', col: 5, row: 5 },
      { id: 'mon:g1', col: 6, row: 5 },
    ]);
    const list = opportunityAttackers({
      map,
      board: boardWith(),
      moverId: 'mon:g1',
      from: { col: 6, row: 5 },
      to: { col: 10, row: 5 },
    });
    expect(list).toHaveLength(1);
    expect(list[0]?.tokenId).toBe('pc:m1');
    expect(list[0]?.attackBonus).toBe(5);
  });

  it('多个相邻敌人都会触发', () => {
    const map = mapWith([
      { id: 'pc:m1', col: 5, row: 5 },
      { id: 'mon:g1', col: 6, row: 5 },
      { id: 'mon:g2', col: 5, row: 6 },
    ]);
    const b = boardWith({
      monsters: { g1: GOBLIN, g2: { ...GOBLIN, id: 'g2' } },
    });
    const list = opportunityAttackers({
      map,
      board: b,
      moverId: 'pc:m1',
      from: { col: 5, row: 5 },
      to: { col: 5, row: 0 },
    });
    expect(list).toHaveLength(2);
  });

  it('已经被打倒的敌人仍会触发？（按当前数据：会，因为没做存活判断）', () => {
    // 这里记录一个已知边界：状态板里 0 血的怪物还会做借机攻击。
    // 网关层在掷骰前会跳过 0 血目标（见 socket 里 hp<=0 判断）。
    const map = mapWith([
      { id: 'pc:m1', col: 5, row: 5 },
      { id: 'mon:g1', col: 6, row: 5 },
    ]);
    const b = boardWith({ monsters: { g1: { ...GOBLIN, hp: { max: 7, current: 0 } } } });
    const list = opportunityAttackers({
      map,
      board: b,
      moverId: 'pc:m1',
      from: { col: 5, row: 5 },
      to: { col: 9, row: 5 },
    });
    expect(list).toHaveLength(1);
    expect(list[0]?.tokenId).toBe('mon:g1');
  });

  it('触及范围可配置（长触及 10 尺）', () => {
    const map = mapWith([
      { id: 'pc:m1', col: 5, row: 5 },
      { id: 'mon:g1', col: 7, row: 5 }, // 10 尺
    ]);
    const near5 = opportunityAttackers({
      map,
      board: boardWith(),
      moverId: 'pc:m1',
      from: { col: 5, row: 5 },
      to: { col: 0, row: 5 },
    });
    expect(near5).toHaveLength(0); // 默认 5 尺触及，10 尺外不触发
    const near10 = opportunityAttackers({
      map,
      board: boardWith(),
      moverId: 'pc:m1',
      from: { col: 5, row: 5 },
      to: { col: 0, row: 5 },
      reachFt: 10,
    });
    expect(near10).toHaveLength(1);
  });

  it('默认触及为 5 尺', () => {
    expect(DEFAULT_REACH_FT).toBe(5);
  });
});

describe('opportunityPreview', () => {
  it('给出可读的预警文案', () => {
    const map = mapWith([
      { id: 'pc:m1', col: 5, row: 5 },
      { id: 'mon:g1', col: 6, row: 5 },
    ]);
    const lines = opportunityPreview({
      map,
      board: boardWith(),
      moverId: 'pc:m1',
      from: { col: 5, row: 5 },
      to: { col: 9, row: 5 },
    });
    expect(lines[0]).toContain('地精');
    expect(lines[0]).toContain('攻击 +4');
  });
});

/**
 * 武器数据（M20 / T-M20-13）。
 *
 * 没有武器清单时沿用旧口径（力/敏取高 + 熟练、伤害 `1d8`+力量）——这组回归钉保证旧卡零变化；
 * 有清单时射程与伤害类型才有来源，抗性与「远程超程劣势」才可能被触发。
 */
describe('weaponOf / 武器驱动的攻击数据（T-M20-13）', () => {
  const melee: PcWeapon = { name: '长剑', damageExpr: '1d8+3', damageType: 'slashing' };
  const bow: PcWeapon = {
    name: '短弓',
    damageExpr: '1d6+1',
    damageType: 'piercing',
    rangeFt: { normalFt: 20, longFt: 80 },
  };

  function withWeapons(weapons: PcWeapon[], equippedWeapon?: string): StateBoard {
    return boardWith({
      pcs: {
        m1: {
          sheet: {
            ...FIGHTER,
            weapons,
            ...(equippedWeapon !== undefined ? { equippedWeapon } : {}),
          },
          conditions: [],
          resources: [],
        },
      },
    });
  }

  it('没有武器清单时 weaponOf 返回 undefined（旧卡零迁移）', () => {
    expect(weaponOf(boardWith(), 'pc:m1')).toBeUndefined();
  });

  it('怪物没有武器', () => {
    expect(weaponOf(boardWith(), 'mon:g1')).toBeUndefined();
  });

  it('近战武器用力量：攻击 +5，伤害取武器骰式', () => {
    const b = withWeapons([melee]);
    expect(weaponOf(b, 'pc:m1')?.name).toBe('长剑');
    expect(attackBonusOf(b, 'pc:m1')).toBe(5); // 力量 +3 + 熟练 2
    expect(damageExprOf(b, 'pc:m1')).toBe('1d8+3');
  });

  it('远程武器默认用敏捷：攻击 +3', () => {
    const b = withWeapons([bow]);
    expect(attackBonusOf(b, 'pc:m1')).toBe(3); // 敏捷 +1 + 熟练 2
    expect(damageExprOf(b, 'pc:m1')).toBe('1d6+1');
  });

  it('equippedWeapon 按名字选中（两件武器时）', () => {
    const b = withWeapons([melee, bow], '短弓');
    expect(weaponOf(b, 'pc:m1')?.name).toBe('短弓');
    expect(attackBonusOf(b, 'pc:m1')).toBe(3);
  });

  it('equippedWeapon 指向不存在的武器时回落到第一件', () => {
    expect(weaponOf(withWeapons([melee, bow], '不存在的武器'), 'pc:m1')?.name).toBe('长剑');
  });

  it('ability 显式覆盖（灵巧武器用敏捷）', () => {
    const dagger: PcWeapon = {
      name: '匕首',
      damageExpr: '1d4+1',
      damageType: 'piercing',
      ability: 'dex',
    };
    expect(attackBonusOf(withWeapons([dagger]), 'pc:m1')).toBe(3);
  });

  it('旧口径在无清单时仍是「力/敏取高」，不是只用力量', () => {
    const dexier = { ...FIGHTER, abilities: { ...FIGHTER.abilities, str: 8, dex: 18 } };
    const b = boardWith({ pcs: { m1: { sheet: dexier, conditions: [], resources: [] } } });
    // 敏捷 18 → +4，熟练 +2 → +6
    expect(attackBonusOf(b, 'pc:m1')).toBe(6);
  });
});

/**
 * 魔法物品的加值（M25 / P1-2）。
 *
 * 这组是「找到塔隆（+1 长剑）」这个正反馈的机器判定：装上 +1、卸下复原。
 * 数值口径回核 `lmop-raw/items.json`（Talon 无独立条目 → 按 +1 longsword）。
 */
describe('魔法物品加值：+N 武器与 +N 护甲（P1-2）', () => {
  const plainSword: PcWeapon = { name: '长剑', damageExpr: '1d8+3', damageType: 'slashing' };
  const talon: PcWeapon = { ...plainSword, name: '塔隆', magicBonus: 1 };

  function pcSheet(over: Record<string, unknown>): StateBoard {
    return boardWith({
      pcs: {
        m1: { sheet: { ...FIGHTER, ...over }, conditions: [], resources: [] },
      },
    });
  }

  it('普通长剑：攻击 +5、伤害 1d8+3（旧卡零迁移）', () => {
    const b = pcSheet({ weapons: [plainSword] });
    expect(attackBonusOf(b, 'pc:m1')).toBe(5); // 力量 +3 + 熟练 2
    expect(damageExprOf(b, 'pc:m1')).toBe('1d8+3');
  });

  it('装上塔隆（+1 长剑）：攻击 +6、伤害 1d8+3+1', () => {
    const b = pcSheet({ weapons: [talon] });
    expect(attackBonusOf(b, 'pc:m1')).toBe(6);
    expect(damageExprOf(b, 'pc:m1')).toBe('1d8+3+1');
  });

  it('卸下复原：magicBonus 缺省即回到 +5 / 1d8+3', () => {
    const b = pcSheet({ weapons: [plainSword] });
    expect(attackBonusOf(b, 'pc:m1')).toBe(5);
    expect(damageExprOf(b, 'pc:m1')).toBe('1d8+3');
  });

  it('+1 武器在重击下也带着那段加值（4d8+3+1，调整值只加一次）', () => {
    const b = pcSheet({ weapons: [talon] });
    const expr = damageExprOf(b, 'pc:m1') ?? '';
    expect(critDamageExpr(expr)).toBe('2d8+3+1');
  });

  it('装备中的 +1 胸甲（龙卫）：AC 18 → 19', () => {
    const b = pcSheet({ items: [{ name: '龙卫', equipped: true, acBonus: 1 }] });
    expect(armorClassOf(b, 'pc:m1')).toBe(19);
  });

  it('捡到但没穿（equipped:false）→ AC 不变', () => {
    const b = pcSheet({ items: [{ name: '龙卫', equipped: false, acBonus: 1 }] });
    expect(armorClassOf(b, 'pc:m1')).toBe(18);
  });

  it('多件已装备物品叠加（龙卫 + 防护戒指）→ AC 20', () => {
    const b = pcSheet({
      items: [
        { name: '龙卫', equipped: true, acBonus: 1 },
        { name: '防护戒指', equipped: true, acBonus: 1 },
      ],
    });
    expect(armorClassOf(b, 'pc:m1')).toBe(20);
  });

  it('没有 items 字段的旧卡：AC 原样 18', () => {
    expect(armorClassOf(boardWith(), 'pc:m1')).toBe(18);
  });

  it('怪物侧不受影响（它是打人的那方，卡上没有魔法物品）', () => {
    const b = boardWith();
    expect(attackBonusOf(b, 'mon:g1')).toBe(4);
    expect(damageExprOf(b, 'mon:g1')).toBe('1d6+2');
    expect(armorClassOf(b, 'mon:g1')).toBe(15);
  });
});
