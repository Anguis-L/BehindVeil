import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ITEM_EFFECT_IDS,
  ITEM_ITEM_EFFECT_IDS,
  WEAPON_ITEM_EFFECT_IDS,
  type Dnd5eSheet,
  type MagicItem,
  type PcWeapon,
  type StateBoard,
  type StateBoardPc,
} from '@behindveil/shared';
import { applyDamageRules } from './attack.js';
import {
  extraDamageOnHit,
  rechargeStavesOnLongRest,
  SPIDER_STAFF_EXTRA,
  STAFF_RECHARGE_EXPR,
  staffChargesToRecharge,
} from './item-effects.js';
import { planLongRest } from './rest.js';
import { armorClassOf } from '../battlemap/opportunity.js';

/**
 * 法杖每日充能 + 最后一项 LMoP 物品效果（M25 / P2-8）。数值回核
 * `00.development/lmop-raw/LMoP-原文-英文.md`（两处原文）：
 *
 * - **蜘蛛法杖**：`It deals 1d6 extra poison damage on a hit when used to make a weapon
 *   attack.` + `10 charges` + `regains 1d6 + 4 expended charges each day at **dusk**`
 *   （`spider climb` 1 发 / `web` 2 发、DC 15）；
 * - **防御法杖**：`While holding the staff, you have a +1 bonus to your Armor Class.` +
 *   `10 charges` + `regains 1d6 + 4 … each day at **dawn**`（`mage armor` 1 发 / `shield` 2 发）。
 *
 * **「从法杖施法」本轮不做**（理由见 `item-effects.ts` 底部注释：三个法术是
 * `resolution:"utility"` 无效果、`web` 的数据把「被火点燃」的 2d4 火焰当成了本体、
 * 且没有反应窗口）；**最后一发 d20 也不实现**（唯一触发点是施法）。
 * 「黎明/黄昏」映射到长休是**已知近似**（蜘蛛法杖严格说差半天）。
 */

const spiderStaff = (current: number, max = 10): PcWeapon => ({
  name: '蜘蛛法杖',
  damageExpr: '1d6+2',
  damageType: 'bludgeoning',
  magicBonus: 1,
  itemId: 'spider-staff',
  charges: { current, max },
});
const defenseStaff = (current: number, max = 10): MagicItem => ({
  name: '防御法杖',
  equipped: true,
  acBonus: 1,
  itemId: 'staff-of-defense',
  charges: { current, max },
});

const sheetWith = (parts: Partial<Dnd5eSheet>): Dnd5eSheet =>
  ({
    rulebook: 'dnd5e',
    playerName: '测试',
    occupation: '',
    abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
    proficiencyBonus: 2,
    ac: 16,
    hp: { max: 40, current: 40 },
    proficientSkills: [],
    proficientSaves: [],
    ...parts,
  }) as Dnd5eSheet;

const bc = (sheet: Dnd5eSheet): StateBoard =>
  ({ pcs: {}, monsters: {}, ...(sheet ? {} : {}) }) as unknown as StateBoard;
const boardFor = (sheet: Dnd5eSheet): StateBoard =>
  ({
    version: 1,
    pcs: { m1: { sheet, conditions: [], resources: [] } },
    monsters: {},
  }) as unknown as StateBoard;
void bc;

describe('蜘蛛法杖：命中额外 1d6 毒（与充能无关）', () => {
  it('用蜘蛛法杖攻击 → 附加一条独立的 `1d6` 毒', () => {
    expect(extraDamageOnHit({ weapon: spiderStaff(10), targetType: 'humanoid' })).toEqual([
      { expr: '1d6', type: 'poison', reason: '蜘蛛法杖：命中额外 1d6 毒' },
    ]);
    expect(SPIDER_STAFF_EXTRA).toEqual({ expr: '1d6', type: 'poison' });
  });

  it('**充能为 0 也照样附加**：原文那句是「武器属性」，不是「消耗充能的能力」', () => {
    expect(extraDamageOnHit({ weapon: spiderStaff(0), targetType: 'undead' })).toHaveLength(1);
  });

  it('别的武器（含 +1 普通杖）不附加', () => {
    expect(
      extraDamageOnHit({
        weapon: {
          name: '短棍',
          damageExpr: '1d6',
          damageType: 'bludgeoning',
          magicBonus: 1,
        } as PcWeapon,
        targetType: 'undead',
      }),
    ).toEqual([]);
  });

  it('毒伤**单独过毒素抗性**：抗毒木桩上本体全额、毒伤减半，合并会算错', () => {
    // 本体：钝击 5，木桩只抗毒 → 不减免
    expect(
      applyDamageRules({ total: 5, damageType: 'bludgeoning', resistances: ['poison'] }),
    ).toMatchObject({ hpDamage: 5 });
    // 毒伤：4 → 抗毒减半 → 2
    expect(
      applyDamageRules({ total: 4, damageType: 'poison', resistances: ['poison'] }),
    ).toMatchObject({ hpDamage: 2 });
    // 若把两者拼成一份「9 点毒」→ 4，**既不等于 5 也不等于 5+2=7**
    const merged = applyDamageRules({ total: 9, damageType: 'poison', resistances: ['poison'] });
    expect(merged.hpDamage).toBe(4);
    expect(merged.hpDamage).not.toBe(5 + 2);
  });
});

describe('防御法杖：持杖 AC +1', () => {
  it('配上 `equipped` 的防御法杖 → AC +1；未装备 → 不加；没 itemId 的旧物品 → 不加', () => {
    const base = sheetWith({});
    expect(armorClassOf(boardFor(base), 'pc:m1')).toBe(16);
    expect(armorClassOf(boardFor(sheetWith({ items: [defenseStaff(10)] })), 'pc:m1')).toBe(17);
    expect(
      armorClassOf(
        boardFor(sheetWith({ items: [{ ...defenseStaff(10), equipped: false }] })),
        'pc:m1',
      ),
    ).toBe(16);
    expect(
      armorClassOf(
        boardFor(sheetWith({ items: [{ name: '无名护符', equipped: true, acBonus: 1 }] })),
        'pc:m1',
      ),
    ).toBe(17); // acBonus 本身与 itemId 无关（既有行为）
  });
});

describe('充能：清单与 clamp（长休恢复 1d6+4）', () => {
  it('只收「有 charges 且未满」的条目；满的/没 charges 的不收', () => {
    const targets = staffChargesToRecharge({
      weapons: [spiderStaff(3), spiderStaff(10)],
      items: [defenseStaff(0), { name: '防护戒指', equipped: true } as MagicItem],
    });
    expect(targets).toEqual([
      { where: 'weapons', index: 0, name: '蜘蛛法杖', current: 3, max: 10 },
      { where: 'items', index: 0, name: '防御法杖', current: 0, max: 10 },
    ]);
  });

  it('3 + 掷值 → 3+掷值；9 + 掷值 → clamp 到 10（不溢出）', () => {
    const a = rechargeStavesOnLongRest({ weapons: [spiderStaff(3)], rolls: [5] });
    expect(a.weapons?.[0]?.charges).toEqual({ current: 8, max: 10 });
    expect(a.restored).toEqual([{ name: '蜘蛛法杖', from: 3, to: 8, roll: 5 }]);

    const b = rechargeStavesOnLongRest({ weapons: [spiderStaff(9)], rolls: [6] });
    expect(b.weapons?.[0]?.charges).toEqual({ current: 10, max: 10 });
    expect(b.restored).toEqual([{ name: '蜘蛛法杖', from: 9, to: 10, roll: 6 }]);
  });

  it('没掷值（调用方没掷）→ 不恢复、也不进 patch', () => {
    const r = rechargeStavesOnLongRest({ weapons: [spiderStaff(3)], rolls: [] });
    expect(r.restored).toEqual([]);
    expect(r.weapons).toBeUndefined();
  });

  it('多把法杖各自独立计充能（掷值按清单顺序一一对应）', () => {
    const r = rechargeStavesOnLongRest({
      weapons: [spiderStaff(3)],
      items: [defenseStaff(2)],
      rolls: [4, 1],
    });
    expect(r.weapons?.[0]?.charges?.current).toBe(7);
    expect(r.items?.[0]?.charges?.current).toBe(3);
    expect(r.restored.map((x) => x.name)).toEqual(['蜘蛛法杖', '防御法杖']);
  });

  it('掷式常量就是原文的 1d6+4', () => {
    expect(STAFF_RECHARGE_EXPR).toBe('1d6+4');
  });
});

describe('长休结算里接上法杖充能（rest.ts × item-effects.ts）', () => {
  const pcWith = (sheet: Dnd5eSheet): StateBoardPc =>
    ({ sheet, conditions: [], resources: [] }) as StateBoardPc;

  it('长休把掷值写进补丁：3 + 5 → 8，并在 `restoredCharges` 里如实报告', () => {
    const sheet = sheetWith({ weapons: [spiderStaff(3)] });
    const planned = planLongRest({
      key: 'm1',
      pc: pcWith(sheet),
      level: 3,
      nowMs: Date.parse('2026-10-31T22:00:00Z'),
      staffRechargeRolls: [5],
    });
    if (!planned.ok) throw new Error('长休被拒');
    const patched = planned.patch.pcs?.['m1']?.sheet as Dnd5eSheet | undefined;
    expect(patched?.weapons?.[0]?.charges?.current).toBe(8);
    expect(planned.restoredCharges).toEqual([{ name: '蜘蛛法杖', from: 3, to: 8, roll: 5 }]);
    expect(planned.summary).toContain('蜘蛛法杖充能 +5（3 → 8）');
  });

  it('9 + 掷值 → 10 且不溢出；没有掷值 → 充能不动（旧行为零变化）', () => {
    const nine = planLongRest({
      key: 'm1',
      pc: pcWith(sheetWith({ weapons: [spiderStaff(9)] })),
      level: 3,
      nowMs: Date.parse('2026-10-31T22:00:00Z'),
      staffRechargeRolls: [6],
    });
    if (!nine.ok) throw new Error('长休被拒');
    expect((nine.patch.pcs?.['m1']?.sheet as Dnd5eSheet).weapons?.[0]?.charges?.current).toBe(10);

    const noRolls = planLongRest({
      key: 'm1',
      pc: pcWith(sheetWith({ weapons: [spiderStaff(3)] })),
      level: 3,
      nowMs: Date.parse('2026-10-31T22:00:00Z'),
    });
    if (!noRolls.ok) throw new Error('长休被拒');
    expect((noRolls.patch.pcs?.['m1']?.sheet as Dnd5eSheet).weapons?.[0]?.charges?.current).toBe(3);
    expect(noRolls.restoredCharges).toEqual([]);
  });

  it('没有法杖的旧卡：长休补丁里不出现 weapons/items 字段（零迁移）', () => {
    const planned = planLongRest({
      key: 'm1',
      pc: pcWith(sheetWith({})),
      level: 3,
      nowMs: Date.parse('2026-10-31T22:00:00Z'),
      staffRechargeRolls: [],
    });
    if (!planned.ok) throw new Error('长休被拒');
    const patchSheet = planned.patch.pcs?.['m1']?.sheet as Dnd5eSheet;
    expect('weapons' in patchSheet).toBe(false);
    expect('items' in patchSheet).toBe(false);
  });
});

describe('枚举：两把法杖进了各自的侧别（P2-8）', () => {
  it('蜘蛛法杖在武器侧、防御法杖在物品侧、两者都在主词表里', () => {
    expect(WEAPON_ITEM_EFFECT_IDS).toContain('spider-staff');
    expect(ITEM_ITEM_EFFECT_IDS).toContain('staff-of-defense');
    expect(ITEM_EFFECT_IDS).toContain('spider-staff');
    expect(ITEM_EFFECT_IDS).toContain('staff-of-defense');
  });

  it('`web` 的数据仍是 `reviewed:false` + 2d4 fire（我们不发明数字，留作 follow-up 的证据）', () => {
    const raw = JSON.parse(
      readFileSync(join(process.cwd(), 'examples', 'dnd2024', 'spells', 'mechanics.json'), 'utf8'),
    ) as
      | { id?: string; reviewed?: boolean; damage?: { expr?: string; type?: string } }[]
      | { spells?: unknown[]; entries?: unknown[] };
    // 文件是「对象包一层数组」（`spells` / `entries`），也可能是裸数组——两种都认
    const list = (Array.isArray(raw) ? raw : (raw.spells ?? raw.entries ?? [])) as {
      id?: string;
      reviewed?: boolean;
      damage?: { expr?: string; type?: string };
    }[];
    const web = list.find((s) => s.id === 'web');
    expect(web?.reviewed).toBe(false);
    expect(web?.damage).toMatchObject({ expr: '2d4', type: 'fire' });
  });
});
