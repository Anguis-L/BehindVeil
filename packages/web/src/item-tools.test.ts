import { MagicItemSchema, PcWeaponSchema, type Dnd5eSheet } from '@behindveil/shared';
import { describe, expect, it } from 'vitest';
import {
  CONSUMABLE_COUNT_MAX,
  ITEM_NAME_MAX,
  WEAPON_EXPR_MAX,
  activeWeaponName,
  consumableRowsOf,
  droppedFieldsMessage,
  effectOf,
  effectOptions,
  effectsFor,
  giveArmor,
  giveConsumable,
  giveWeapon,
  isDamageType,
  itemRowsOf,
  mayUseConsumable,
  normalizeBonus,
  normalizeCount,
  normalizeItemName,
  normalizeWeaponExpr,
  precheckItemEntry,
  precheckSheet,
  precheckWeaponEntry,
  removeItem,
  removeWeapon,
  selfUseBlockedReason,
  setActiveWeapon,
  stateUpdateErrorText,
  toggleItem,
  unequipWeapon,
  weaponFieldDefaults,
  weaponIsActive,
  weaponItemIdOf,
  weaponRowsOf,
  type ItemDraft,
  type ItemEffectId,
} from './item-tools.js';

/**
 * 战利品给与的纯函数层（M25 / P2-1）。
 *
 * 这组用例的重心不是「能不能加进去」，而是三件容易悄悄错的事：
 * ① 武器条目**不能**写 schema 没有的字段（`equipped`/`attackBonus` 会被 Zod 静默剥掉）；
 * ② 武器的「在不在手上」是 `equippedWeapon` **按名字**表达，不是布尔；
 * ③ 同名武器无法区分 → 必须拒绝，且「给了没装备的武器」必须回报可读提示。
 */

const sword: Dnd5eSheet = {
  rulebook: 'dnd5e',
  playerName: '阿尔德里克',
  occupation: '战士',
  abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
  proficiencyBonus: 2,
  ac: 18,
  hp: { max: 28, current: 28 },
  proficientSkills: [],
  proficientSaves: [],
  weapons: [{ name: '长剑', damageExpr: '1d8+3', damageType: 'slashing' }],
  equippedWeapon: '长剑',
};

const draft = (over: Partial<ItemDraft> = {}): ItemDraft => ({
  name: '塔隆',
  kind: 'weapon',
  bonus: 1,
  equip: false,
  damageExpr: '1d8+3',
  damageType: 'slashing',
  effectId: '',
  count: 1,
  ...over,
});

describe('清洗与边界（名称 / 骰式 / 加值 / 类型）', () => {
  it('名称去空白并按 schema 上限裁切', () => {
    expect(normalizeItemName('  塔隆  ')).toBe('塔隆');
    expect(normalizeItemName('x'.repeat(80))).toHaveLength(ITEM_NAME_MAX);
  });

  it('伤害骰式同样裁切', () => {
    expect(normalizeWeaponExpr(' 1d8+3 ')).toBe('1d8+3');
    expect(normalizeWeaponExpr('x'.repeat(60))).toHaveLength(WEAPON_EXPR_MAX);
  });

  it('加值：空串/NaN → 0，其余取整并钳到 0–3', () => {
    expect(normalizeBonus('')).toBe(0);
    expect(normalizeBonus('abc')).toBe(0);
    expect(normalizeBonus(2.7)).toBe(2);
    expect(normalizeBonus(9)).toBe(3);
    expect(normalizeBonus(-4)).toBe(0);
    expect(normalizeBonus('1')).toBe(1);
  });

  it('伤害类型只认规则书枚举（前端不发明类型）', () => {
    expect(isDamageType('slashing')).toBe(true);
    expect(isDamageType('piercing')).toBe(true);
    expect(isDamageType('斩击')).toBe(false);
    expect(isDamageType('')).toBe(false);
  });
});

describe('武器的「在不在手上」= equippedWeapon 按名字匹配（与 weaponOf 同口径）', () => {
  it('没有武器清单 → 没有当前武器', () => {
    expect(activeWeaponName({ ...sword, weapons: [] })).toBeUndefined();
  });

  it('equippedWeapon 指名 → 就是它', () => {
    const sheet = {
      ...sword,
      weapons: [
        { name: '长剑', damageExpr: '1d8+3', damageType: 'slashing' as const },
        { name: '塔隆', damageExpr: '1d8+3', damageType: 'slashing' as const },
      ],
      equippedWeapon: '塔隆',
    };
    expect(activeWeaponName(sheet)).toBe('塔隆');
    expect(weaponIsActive(sheet, '塔隆')).toBe(true);
    expect(weaponIsActive(sheet, '长剑')).toBe(false);
  });

  it('equippedWeapon 指了不存在的名字 → 退回清单第一件（服务端口径）', () => {
    const sheet = { ...sword, equippedWeapon: '不存在' };
    expect(activeWeaponName(sheet)).toBe('长剑');
  });

  it('没有 equippedWeapon → 也是清单第一件', () => {
    const sheet = { ...sword, equippedWeapon: undefined };
    expect(activeWeaponName(sheet)).toBe('长剑');
  });

  it('表单预填从当前武器抄（抄数据，不做规则计算）', () => {
    expect(weaponFieldDefaults(sword)).toEqual({ damageExpr: '1d8+3', damageType: 'slashing' });
    expect(weaponFieldDefaults({ ...sword, weapons: undefined })).toEqual({
      damageExpr: '1d8',
      damageType: 'slashing',
    });
  });
});

describe('给一件武器', () => {
  it('不勾装备：只追加清单，equippedWeapon 一个字段都不动', () => {
    const r = giveWeapon(sword, draft());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sheet.weapons).toHaveLength(2);
    expect(r.sheet.equippedWeapon).toBe('长剑');
    expect(activeWeaponName(r.sheet)).toBe('长剑');
  });

  it('不勾装备且角色已有别的武器：回报「现在不生效 + 当前持有谁」', () => {
    const r = giveWeapon(sword, draft());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.notice).toContain('不生效');
    expect(r.notice).toContain('长剑');
    // 面板是**纯文本**节点：markdown 的 `**` 会原样露给用户
    // （2026-10-31 真实 UI 试跑发现：提示里带着字面星号）→ 钉住不许再出现
    expect(r.notice).not.toContain('**');
  });

  it('勾了装备：写 equippedWeapon，且加值真的写进条目', () => {
    const r = giveWeapon(sword, draft({ equip: true }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sheet.equippedWeapon).toBe('塔隆');
    expect(activeWeaponName(r.sheet)).toBe('塔隆');
    const talon = r.sheet.weapons?.find((w) => w.name === '塔隆');
    expect(talon?.magicBonus).toBe(1);
  });

  it('武器条目里**不含** schema 没有的字段（写了会被 Zod 静默剥掉）', () => {
    const r = giveWeapon(sword, draft({ equip: true }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const talon = r.sheet.weapons?.find((w) => w.name === '塔隆') as Record<string, unknown>;
    expect(talon).not.toHaveProperty('equipped');
    expect(talon).not.toHaveProperty('attackBonus');
    expect(Object.keys(talon).sort()).toEqual(['damageExpr', 'damageType', 'magicBonus', 'name']);
  });

  it('加值 0 = 普通武器：不写 magicBonus', () => {
    const r = giveWeapon(sword, draft({ bonus: 0, equip: true }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const entry = r.sheet.weapons?.find((w) => w.name === '塔隆');
    expect(entry).not.toHaveProperty('magicBonus');
  });

  it('角色原本没有武器：不勾装备也会成为当前武器，且提示说清', () => {
    const bare: Dnd5eSheet = { ...sword, weapons: undefined, equippedWeapon: undefined };
    const r = giveWeapon(bare, draft());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(activeWeaponName(r.sheet)).toBe('塔隆');
    expect(r.notice).toContain('自动成为当前武器');
  });

  it('同名武器被拒（武器按名字识别，无法区分两件同名）', () => {
    const r = giveWeapon(sword, draft({ name: '长剑' }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain('同名');
  });

  it('缺名称 / 缺伤害骰式 / 伤害类型非法都给出可读原因', () => {
    for (const bad of [
      draft({ name: '   ' }),
      draft({ damageExpr: '  ' }),
      draft({ damageType: '斩击' }),
    ]) {
      const r = giveWeapon(sword, bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason.length).toBeGreaterThan(4);
    }
  });

  it('清单满（8 件）被拒', () => {
    const full: Dnd5eSheet = {
      ...sword,
      weapons: Array.from({ length: 8 }, (_, i) => ({
        name: `武器${i}`,
        damageExpr: '1d6',
        damageType: 'slashing' as const,
      })),
    };
    const r = giveWeapon(full, draft());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('已满');
  });

  it('构造出来的条目能过真实 schema（不是随手拼的）', () => {
    for (const bonus of [0, 1, 2, 3]) {
      const r = giveWeapon(sword, draft({ bonus, name: `塔隆+${bonus}` }));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const entry = r.sheet.weapons?.at(-1);
      expect(PcWeaponSchema.safeParse(entry).success).toBe(true);
    }
  });
});

describe('给一件护甲/饰品', () => {
  it('不勾穿戴：条目带上 equipped:false，数值不生效', () => {
    const r = giveArmor(sword, draft({ kind: 'armor', name: '龙卫', equip: false }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sheet.items).toEqual([{ name: '龙卫', equipped: false, acBonus: 1 }]);
    expect(r.notice).toContain('未穿戴');
  });

  it('勾了穿戴：equipped:true，提示说清已生效', () => {
    const r = giveArmor(sword, draft({ kind: 'armor', name: '龙卫', equip: true }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sheet.items?.[0]?.equipped).toBe(true);
    expect(r.notice).toContain('穿戴');
  });

  it('加值 0：不写 acBonus（普通物品不该凭空长加值）', () => {
    const r = giveArmor(sword, draft({ kind: 'armor', name: '旧斗篷', bonus: 0 }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sheet.items?.[0]).not.toHaveProperty('acBonus');
  });

  it('同名物品被拒 / 清单满（12 件）被拒', () => {
    const first = giveArmor(sword, draft({ kind: 'armor', name: '龙卫' }));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const dup = giveArmor(first.sheet, draft({ kind: 'armor', name: '龙卫' }));
    expect(dup.ok).toBe(false);

    const full: Dnd5eSheet = {
      ...sword,
      items: Array.from({ length: 12 }, (_, i) => ({ name: `物品${i}`, equipped: false })),
    };
    const r = giveArmor(full, draft({ kind: 'armor', name: '龙卫' }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('已满');
  });

  it('构造出来的条目能过真实 schema', () => {
    const r = giveArmor(sword, draft({ kind: 'armor', name: '龙卫', bonus: 3, equip: true }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(MagicItemSchema.safeParse(r.sheet.items?.[0]).success).toBe(true);
  });
});

describe('换手 / 收起 / 取走', () => {
  const twoWeapons: Dnd5eSheet = {
    ...sword,
    weapons: [
      { name: '长剑', damageExpr: '1d8+3', damageType: 'slashing' },
      { name: '塔隆', damageExpr: '1d8+3', damageType: 'slashing', magicBonus: 1 },
    ],
    equippedWeapon: '长剑',
  };

  it('设为当前武器：写 equippedWeapon 即可', () => {
    const r = setActiveWeapon(twoWeapons, '塔隆');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(activeWeaponName(r.sheet)).toBe('塔隆');
  });

  it('设为当前武器：清单里没有 → 拒绝', () => {
    const r = setActiveWeapon(twoWeapons, '不存在的剑');
    expect(r.ok).toBe(false);
  });

  it('收起武器：改指另一件（当前武器随之变化）', () => {
    const withTalon = { ...twoWeapons, equippedWeapon: '塔隆' };
    const r = unequipWeapon(withTalon, '塔隆');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(activeWeaponName(r.sheet)).toBe('长剑');
  });

  it('收起武器：本来就没在手上 → 拒绝', () => {
    const r = unequipWeapon(twoWeapons, '塔隆');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('本来就没在手上');
  });

  it('收起武器：清单里只有这一件 → 如实拒绝（写什么都没用，list[0] 会兜底）', () => {
    const r = unequipWeapon(sword, '长剑');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('唯一的武器');
  });

  it('取走当前武器：顺位交给剩余第一件；清单空了则删掉 equippedWeapon 键', () => {
    const withTalon = { ...twoWeapons, equippedWeapon: '塔隆' };
    const r = removeWeapon(withTalon, '塔隆');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sheet.weapons?.map((w) => w.name)).toEqual(['长剑']);
    expect(r.sheet.equippedWeapon).toBe('长剑');

    const r2 = removeWeapon(r.sheet, '长剑');
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.sheet.weapons).toEqual([]);
    expect(r2.sheet).not.toHaveProperty('equippedWeapon');
  });

  it('取走不存在的武器 → 拒绝', () => {
    expect(removeWeapon(twoWeapons, '没这把').ok).toBe(false);
  });

  it('穿上/脱下：翻转 equipped（必填布尔）', () => {
    const withItem: Dnd5eSheet = {
      ...sword,
      items: [{ name: '龙卫', equipped: false, acBonus: 1 }],
    };
    const on = toggleItem(withItem, 0);
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(on.sheet.items?.[0]?.equipped).toBe(true);
    const off = toggleItem(on.sheet, 0);
    expect(off.ok).toBe(true);
    if (!off.ok) return;
    expect(off.sheet.items?.[0]?.equipped).toBe(false);
  });

  it('穿上/脱下与取走：索引越界（状态板刚被他人更新）→ 拒绝而不是静默', () => {
    expect(toggleItem(sword, 3).ok).toBe(false);
    expect(removeItem(sword, 3).ok).toBe(false);
  });

  it('取走物品按索引（`MagicItem` 没有 id）', () => {
    const sheet: Dnd5eSheet = {
      ...sword,
      items: [
        { name: '龙卫', equipped: true, acBonus: 1 },
        { name: '防护戒指', equipped: false, acBonus: 1 },
      ],
    };
    const r = removeItem(sheet, 0);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sheet.items?.map((i) => i.name)).toEqual(['防护戒指']);
  });
});

describe('界面用的行视图与失败文案', () => {
  it('武器行标出「是否当前武器」与当前持有者', () => {
    const sheet: Dnd5eSheet = {
      ...sword,
      weapons: [
        { name: '长剑', damageExpr: '1d8+3', damageType: 'slashing' },
        { name: '塔隆', damageExpr: '1d8+3', damageType: 'slashing', magicBonus: 1 },
      ],
      equippedWeapon: '长剑',
    };
    const { rows, activeName } = weaponRowsOf(sheet);
    expect(activeName).toBe('长剑');
    expect(rows[0]).toMatchObject({ name: '长剑', active: true, bonusText: null });
    expect(rows[1]).toMatchObject({ name: '塔隆', active: false, bonusText: '+1' });
  });

  it('物品行标出 equipped 与 AC 加值', () => {
    const sheet: Dnd5eSheet = {
      ...sword,
      items: [
        { name: '龙卫', equipped: true, acBonus: 1 },
        { name: '旧斗篷', equipped: false },
      ],
    };
    expect(itemRowsOf(sheet)).toEqual([
      {
        index: 0,
        name: '龙卫',
        equipped: true,
        bonusText: '+1 AC',
        effectText: null,
        countText: null,
      },
      {
        index: 1,
        name: '旧斗篷',
        equipped: false,
        bonusText: null,
        effectText: null,
        countText: null,
      },
    ]);
  });

  it('E-ST-01 冲突 → 给人看的话；其它错误原样透出（不吞）', () => {
    expect(stateUpdateErrorText(undefined)).toBeUndefined();
    expect(stateUpdateErrorText('  ')).toBeUndefined();
    expect(stateUpdateErrorText('[E-ST-01] 状态板已被他人更新，请以最新版为准重试')).toBe(
      '状态板已被他人更新，请重试（面板已刷新到最新版）',
    );
    expect(stateUpdateErrorText('[E-CARD-01] 名称超长')).toBe('[E-CARD-01] 名称超长');
  });
});

/**
 * 未知字段预检（M25 / P2-3 债 2）。
 *
 * 真实现场：Host 在速建表贴 `weapons:[{…, attackBonus:5, equipped:true}]`，
 * 服务端存下来只剩三个合法字段——**Zod 静默剥掉、界面不提示**，Host 以为设上了。
 * 这组用例钉三件事：① 列得出被剥字段（含数组下标）；② 每条给**替代写法**；
 * ③ 干净输入**不误报**。
 */
describe('未知字段预检：列字段名 + 给替代写法 + 不误报（P2-3）', () => {
  const cleanSheet = {
    rulebook: 'dnd5e',
    playerName: '甲',
    abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 10, cha: 10 },
    proficiencyBonus: 2,
    ac: 16,
    hp: { max: 20, current: 20 },
    weapons: [{ name: '战锤', damageExpr: '1d8+2', damageType: 'bludgeoning' }],
    equippedWeapon: '战锤',
  };

  it('真实现场：attackBonus 与 equipped 都被剥掉，且各给替代写法', () => {
    const input = {
      ...cleanSheet,
      weapons: [
        {
          name: '战锤',
          damageExpr: '1d8+2',
          damageType: 'bludgeoning',
          attackBonus: 5,
          equipped: true,
        },
      ],
    };
    const r = precheckSheet(input);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.dropped.map((d) => d.path)).toEqual(['weapons[0].attackBonus', 'weapons[0].equipped']);
    // 替代写法（不能只说「不支持」）
    expect(r.message).toContain('attackBonus');
    expect(r.message).toContain('不需要手填');
    expect(r.message).toContain('推导');
    expect(r.message).toContain('equippedWeapon');
  });

  it('干净的角色卡：ok，且没有任何误报', () => {
    const r = precheckSheet(cleanSheet);
    expect(r.ok).toBe(true);
  });

  it('旧卡（没有 weapons/items）：ok，不误报', () => {
    const { weapons: _w, equippedWeapon: _e, ...old } = cleanSheet;
    expect(precheckSheet(old).ok).toBe(true);
  });

  it('items[] 里写 saveBonus（本轮未实现）→ 明确说清为什么不会被保存', () => {
    const input = { ...cleanSheet, items: [{ name: '防护戒指', equipped: true, saveBonus: 1 }] };
    const r = precheckSheet(input);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.dropped.map((d) => d.path)).toEqual(['items[0].saveBonus']);
    expect(r.message).toContain('acBonus');
  });

  it('第二个武器带未知键：路径下标准确（不是笼统报 weapons）', () => {
    const input = {
      ...cleanSheet,
      weapons: [
        { name: '战锤', damageExpr: '1d8+2', damageType: 'bludgeoning' },
        { name: '塔隆', damageExpr: '1d8+3', damageType: 'slashing', reachFt: 10 },
      ],
    };
    const r = precheckSheet(input);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.dropped.map((d) => d.path)).toEqual(['weapons[1].reachFt']);
  });

  it('显式写成 undefined 的键不算被剥（否则就是误报）', () => {
    const input = {
      ...cleanSheet,
      weapons: [
        { name: '战锤', damageExpr: '1d8+2', damageType: 'bludgeoning', rangeFt: undefined },
      ],
    };
    expect(precheckSheet(input).ok).toBe(true);
  });

  it('schema 本身不合法 → 给字段路径与原因（不是「字段被剥」）', () => {
    const r = precheckSheet({ rulebook: 'dnd5e', playerName: '甲' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.dropped).toHaveLength(0);
    expect(r.message).toContain('abilities');
  });

  it('武器/物品条目预检：干净 ok；带未知键 → 列出并给层级可用字段', () => {
    const weapon = { name: '战锤', damageExpr: '1d8+2', damageType: 'bludgeoning' };
    expect(precheckWeaponEntry(weapon).ok).toBe(true);
    expect(precheckItemEntry({ name: '龙卫', equipped: true, acBonus: 1 }).ok).toBe(true);

    const dirty = precheckWeaponEntry({ ...weapon, equipped: true });
    expect(dirty.ok).toBe(false);
    if (dirty.ok) return;
    expect(dirty.message).toContain('equippedWeapon');

    const badItem = precheckItemEntry({ name: '龙卫', acBonus: 1 });
    expect(badItem.ok).toBe(false);
    if (badItem.ok) return;
    expect(badItem.dropped).toHaveLength(0);
    expect(badItem.message).toContain('equipped');
  });

  it('不变量：物品（Host）表单构造出的条目必然通过预检', () => {
    const weapon = giveWeapon(sword, draft({ equip: true }));
    const armor = giveArmor(sword, draft({ kind: 'armor', name: '龙卫', equip: false }));
    expect(weapon.ok && armor.ok).toBe(true);
    if (!weapon.ok || !armor.ok) return;
    const lastWeapon = weapon.sheet.weapons?.at(-1);
    const lastItem = armor.sheet.items?.at(-1);
    expect(precheckWeaponEntry(lastWeapon).ok).toBe(true);
    expect(precheckItemEntry(lastItem).ok).toBe(true);
  });

  it('告警正文：先列字段名，再逐条给建议', () => {
    const message = droppedFieldsMessage([
      { path: 'weapons[0].equipped', value: true, hint: '用 equippedWeapon' },
    ]);
    expect(message).toContain('不会被保存');
    expect(message).toContain('weapons[0].equipped');
    expect(message).toContain('用 equippedWeapon');
  });
});

/**
 * 特殊效果下拉（M25 / P2-4）。
 *
 * 背景漏洞：`itemId` 枚举已存在、效果已在引擎里（task-16），但 Host 只能手写
 * JSON —— 牌桌上没人知道要写 `lightbringer`。这组钉三件事（验收三条）：
 * ① 选了效果 → **进对数组 + 带对 id**；② 不选 → 不带 `itemId`；
 * ③ 选武器效果但类型是护甲（或反之）→ **拦住并给可读原因**——挂错数组
 *   效果会静默不生效（`items[]` 只有 `acBonus`），这正是要防的那类静默失效。
 */
describe('特殊效果下拉：进对数组、带对 id、挂错类型拦住（P2-4）', () => {
  it('effectOptions：标签是效果描述（不是 id），且每个效果标明应挂类型', () => {
    const options = effectOptions();
    expect(options[0]).toMatchObject({ id: '', label: '（无）' });
    const lightbringer = options.find((o) => o.id === 'lightbringer');
    expect(lightbringer?.label).toContain('亡灵');
    expect(lightbringer?.label).toContain('1d6');
    expect(lightbringer?.kind).toBe('weapon');
    const dragonguard = options.find((o) => o.id === 'dragonguard');
    expect(dragonguard?.label).toContain('吐息');
    expect(dragonguard?.kind).toBe('armor');
    // 标签里不出现裸 id —— Host 认的是「这物品干什么」
    for (const option of options) expect(option.label).not.toContain('lightbringer');
    for (const option of options) expect(option.label).not.toContain('dragonguard');
  });

  it('effectOf：空串与未知 id 都返回 undefined（调用方别猜）', () => {
    expect(effectOf('')).toBeUndefined();
    expect(effectOf('no-such-effect' as ItemEffectId)).toBeUndefined();
    expect(effectOf('lightbringer')?.kind).toBe('weapon');
  });

  it('验收①：选光明使者 → 进 weapons[]，条目带 itemId 且过真实 schema', () => {
    const r = giveWeapon(sword, draft({ name: '光明使者', effectId: 'lightbringer' }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const weapon = r.sheet.weapons?.find((w) => w.name === '光明使者');
    expect(weapon?.itemId).toBe('lightbringer');
    expect(r.sheet.items ?? []).toHaveLength(0);
    expect(PcWeaponSchema.safeParse(weapon).success).toBe(true);
  });

  it('验收①（镜像）：选龙卫 → 进 items[]，条目带 itemId 且过真实 schema', () => {
    const r = giveArmor(
      sword,
      draft({ kind: 'armor', name: '龙卫', effectId: 'dragonguard', equip: true }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const item = r.sheet.items?.find((i) => i.name === '龙卫');
    expect(item?.itemId).toBe('dragonguard');
    expect(item?.acBonus).toBe(1);
    expect(MagicItemSchema.safeParse(item).success).toBe(true);
  });

  it('验收②：不选效果 → 条目不带 itemId 键（不是 undefined 值）', () => {
    const w = giveWeapon(sword, draft({ name: '战锤' }));
    const a = giveArmor(sword, draft({ kind: 'armor', name: '旧胸甲' }));
    expect(w.ok && a.ok).toBe(true);
    if (!w.ok || !a.ok) return;
    expect(w.sheet.weapons?.find((x) => x.name === '战锤')).not.toHaveProperty('itemId');
    expect(a.sheet.items?.find((x) => x.name === '旧胸甲')).not.toHaveProperty('itemId');
  });

  it('验收③：选光明使者（武器效果）但类型是护甲 → 拦住，理由点明挂错清单后果', () => {
    const r = giveArmor(
      sword,
      draft({ kind: 'armor', name: '光明使者', effectId: 'lightbringer' }),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain('武器');
    expect(r.reason).toContain('不会生效');
    expect(r.reason).toContain('切成');
  });

  it('验收③（镜像）：选龙卫（护甲效果）但类型是武器 → 拦住', () => {
    const r = giveWeapon(sword, draft({ name: '龙卫', effectId: 'dragonguard' }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain('护甲');
    expect(r.reason).toContain('武器');
  });

  it('给了带效果的武器/物品 → 清单行视图显示效果标签（普通物品为 null）', () => {
    const withBoth: Dnd5eSheet = {
      ...sword,
      weapons: [
        {
          name: '光明使者',
          damageExpr: '1d6+3',
          damageType: 'bludgeoning',
          magicBonus: 1,
          itemId: 'lightbringer',
        },
        { name: '长剑', damageExpr: '1d8+3', damageType: 'slashing' },
      ],
      items: [
        { name: '龙卫', equipped: true, acBonus: 1, itemId: 'dragonguard' },
        { name: '旧斗篷', equipped: false },
      ],
    };
    const { rows } = weaponRowsOf(withBoth);
    expect(rows[0]?.effectText).toBe('对亡灵 +1d6 光耀');
    expect(rows[1]?.effectText).toBeNull();
    const itemRows = itemRowsOf(withBoth);
    expect(itemRows[0]?.effectText).toBe('对龙吐息豁免有优势');
    expect(itemRows[1]?.effectText).toBeNull();
  });

  it('给与成功的提示里带效果说明（Host 看得见自己给了什么）', () => {
    const w = giveWeapon(sword, draft({ name: '光明使者', effectId: 'lightbringer', equip: true }));
    const a = giveArmor(
      sword,
      draft({ kind: 'armor', name: '龙卫', effectId: 'dragonguard', equip: true }),
    );
    expect(w.ok && a.ok).toBe(true);
    if (!w.ok || !a.ok) return;
    expect(w.notice).toContain('1d6 光耀');
    expect(a.notice).toContain('优势');
  });
});

/**
 * 消耗品（M25 / P2-6）：给与表单的第三类 + 玩家自助的判据。
 *
 * 这组钉六件事：
 * ① 治疗药水**只能**给成消耗品（进 `items[]` + `count`），类型选错会被拦；
 * ② 数量清洗 1–20（空串按 1）；
 * ③ 行视图给出「×N」与「还能不能用」；
 * ④ 下拉**按类型过滤**（武器类型下不出现治疗药水）；
 * ⑤ 每个武器类型的选项都能过 `PcWeaponSchema`（新加效果忘了同步枚举 → 这里红）；
 * ⑥ 玩家自助判据：本人或 Host 才有按钮；**0 血昏迷的普通玩家没有**（Host 不受限）。
 */
describe('消耗品（P2-6）：给与、数量、使用判据', () => {
  it('① 选治疗药水 → 进 items[]，带 itemId + count，且过真实 schema', () => {
    const r = giveConsumable(
      sword,
      draft({ kind: 'consumable', name: '治疗药水', effectId: 'potion-of-healing', count: 2 }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const item = r.sheet.items?.find((i) => i.name === '治疗药水');
    expect(item).toMatchObject({
      name: '治疗药水',
      equipped: false,
      itemId: 'potion-of-healing',
      count: 2,
    });
    // 消耗品不该进武器清单
    expect((r.sheet.weapons ?? []).some((w) => w.name === '治疗药水')).toBe(false);
    expect(MagicItemSchema.safeParse(item).success).toBe(true);
    expect(r.notice).toContain('×2');
    expect(r.notice).toContain('使用');
  });

  it('① 选武器/护甲效果给成消耗品 → 拦住并给可读原因', () => {
    const light = giveConsumable(
      sword,
      draft({ kind: 'consumable', name: '光明使者', effectId: 'lightbringer' }),
    );
    expect(light.ok).toBe(false);
    if (light.ok) return;
    expect(light.reason).toContain('武器效果');
    expect(light.reason).toContain('不是消耗品');

    // 没选效果 → 也拦住（一瓶没效果的药水喝下去什么都不发生）
    const none = giveConsumable(sword, draft({ kind: 'consumable', name: '神秘药水' }));
    expect(none.ok).toBe(false);
    if (none.ok) return;
    expect(none.reason).toContain('特殊效果');
  });

  it('① 反向：药水 id 不能出现在武器清单（武器侧枚举没有它 → schema 直接拒）', () => {
    const weaponWithPotion = {
      name: '治疗药水',
      damageExpr: '1d8',
      damageType: 'slashing',
      itemId: 'potion-of-healing',
    };
    expect(PcWeaponSchema.safeParse(weaponWithPotion).success).toBe(false);
  });

  it('② 数量清洗：空串 → 1，钳到 1–20', () => {
    expect(normalizeCount('')).toBe(1);
    expect(normalizeCount(0)).toBe(1);
    expect(normalizeCount(3)).toBe(3);
    expect(normalizeCount(99)).toBe(CONSUMABLE_COUNT_MAX);
    expect(normalizeCount('2')).toBe(2);
  });

  it('③ 消耗品行：给出 ×N 与「还能不能用」，0 也列出来（界面要说得出「已用完」）', () => {
    const sheet: Dnd5eSheet = {
      ...sword,
      items: [
        { name: '治疗药水', equipped: false, itemId: 'potion-of-healing', count: 2 },
        { name: '龙卫', equipped: true, acBonus: 1, itemId: 'dragonguard' },
        { name: '空瓶', equipped: false, itemId: 'potion-of-healing', count: 0 },
      ],
    };
    const rows = consumableRowsOf(sheet);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ index: 0, name: '治疗药水', count: 2, usable: true });
    expect(rows[0]?.effectText).toContain('2d4+2');
    expect(rows[1]).toMatchObject({ index: 2, name: '空瓶', count: 0, usable: false });
    // 装备那一栏要知道哪些下标是消耗品（好把「穿上/脱下」摘出去）
    expect(itemRowsOf(sheet)[0]?.countText).toBe('×2');
    expect(itemRowsOf(sheet)[1]?.countText).toBeNull();
  });

  it('④ 下拉按类型过滤：武器类型下没有治疗药水，消耗品类型下只有它', () => {
    const weaponIds = effectsFor('weapon').map((o) => o.id);
    expect(weaponIds).toContain('');
    expect(weaponIds).toContain('lightbringer');
    expect(weaponIds).toContain('spider-staff'); // P2-8：蜘蛛法杖既是武器又记充能
    expect(weaponIds).not.toContain('potion-of-healing');
    expect(weaponIds).not.toContain('staff-of-defense'); // 防御法杖是纯物品
    expect(effectsFor('armor').map((o) => o.id)).toEqual([
      '',
      'dragonguard',
      // P2-7：两项也被动数值效果都挂在 items[]（护甲饰品）
      'ring-of-protection',
      'gauntlets-of-ogre-power',
      // P2-8：防御法杖持杖 AC +1
      'staff-of-defense',
    ]);
    expect(effectsFor('consumable').map((o) => o.id)).toEqual(['', 'potion-of-healing']);
  });

  it('⑤ 每个「武器」类型的选项都必须能过 PcWeaponSchema（忘了同步枚举 → 这里红）', () => {
    for (const option of effectsFor('weapon')) {
      if (option.id === '') continue;
      const weapon = { name: 'x', damageExpr: '1d8', damageType: 'slashing', itemId: option.id };
      expect(PcWeaponSchema.safeParse(weapon).success, `武器选项 ${option.id} 不在武器枚举里`).toBe(
        true,
      );
      expect(weaponItemIdOf(option.id)).toBe(option.id);
    }
    // 非武器效果一律映射不出武器 id（写不进 weapons[]）
    expect(weaponItemIdOf('dragonguard')).toBeUndefined();
    expect(weaponItemIdOf('potion-of-healing')).toBeUndefined();
    expect(weaponItemIdOf('')).toBeUndefined();
  });

  it('⑥ 使用判据：本人或 Host 可以，别人不行；0 血昏迷只卡普通玩家', () => {
    expect(mayUseConsumable({ isSelf: true, canHost: false })).toBe(true);
    expect(mayUseConsumable({ isSelf: false, canHost: true })).toBe(true);
    expect(mayUseConsumable({ isSelf: false, canHost: false })).toBe(false);

    // 健康 → 谁都拦不着
    expect(selfUseBlockedReason({ isSelf: true, canHost: false, hpCurrent: 5 })).toBeNull();
    // 0 血 + 普通玩家 → 拦，并说清要找谁
    const blocked = selfUseBlockedReason({ isSelf: true, canHost: false, hpCurrent: 0 });
    expect(blocked).toContain('昏迷');
    expect(blocked).toContain('Host');
    // 0 血 + Host/副 Host → 不拦（灌药本就是由他人执行；单人开团不能死路）
    expect(selfUseBlockedReason({ isSelf: true, canHost: true, hpCurrent: 0 })).toBeNull();
    // 看别人的卡（isSelf=false）→ 这条判据与他无关
    expect(selfUseBlockedReason({ isSelf: false, canHost: false, hpCurrent: 0 })).toBeNull();
  });
});
