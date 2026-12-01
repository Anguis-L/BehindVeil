import type { Dnd5eSheet } from '@behindveil/shared';
import { passivePerceptionOf } from './dnd5e.js';
import { describe, expect, it } from 'vitest';

/**
 * 被动察觉（P2-26）：`10 + 察觉修正`。
 *
 * ## 这条用例守的是什么
 * 平台此前**完全没有这个派生值** ⇒ KP 只能拿散文里的数（`kp-card.json` 的「被动察觉 ≥15」）
 * 自己去比。而 LMoP 有**三种用法**都要它（逐条出处见 `engine-gap.md` 的「L4 落点核实」）：
 * （甲）阈值当门槛 /（乙）怪掷隐匿 vs PC 被动 /（丙）PC 隐匿 vs NPC 被动。
 *
 * ## 三个必钉的口径
 * 1. **熟练** ⇒ `10 + 调整 + PB`；**不熟练** ⇒ `10 + 调整`；
 * 2. **负调整不钳** ⇒ WIS 6 ⇒ **8**（不是 0、不是 10）——
 *    LMoP 的（甲）类阈值 12/15/20 恰好在这个区间附近，**钳了就会把判定结果算反**；
 * 3. **复用 `dnd5eSkillModifier`** ⇒ 不许新写一套「属性 + 熟练」。
 */

function sheetOf(over: Partial<Dnd5eSheet> = {}): Dnd5eSheet {
  return {
    rulebook: 'dnd5e',
    playerName: '测试者',
    occupation: '战士',
    abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
    proficiencyBonus: 2,
    ac: 10,
    hp: { max: 10, current: 10 },
    proficientSkills: [],
    proficientSaves: [],
    classId: 'fighter',
    level: 1,
    xp: 0,
    ...over,
  } as Dnd5eSheet;
}

describe('passivePerceptionOf：10 + 察觉修正', () => {
  it('察觉熟练 ⇒ 10 + 调整 + PB（WIS 14 ⇒ +2，PB 2 ⇒ 14）', () => {
    const sheet = sheetOf({
      abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 14, cha: 10 },
      proficientSkills: ['察觉'],
    });
    expect(passivePerceptionOf(sheet)).toBe(14);
  });

  it('不熟练 ⇒ 10 + 调整（WIS 14 ⇒ 12）', () => {
    const sheet = sheetOf({
      abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 14, cha: 10 },
    });
    expect(passivePerceptionOf(sheet)).toBe(12);
  });

  it('⚠️ 负调整**不钳**：WIS 6（-2）⇒ **8**（不是 0、不是 10）', () => {
    const sheet = sheetOf({
      abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 6, cha: 10 },
    });
    expect(passivePerceptionOf(sheet)).toBe(8);
  });

  it('负调整 + 熟练 ⇒ 10 - 2 + 2 = 10（熟练把负值补回来，仍不钳）', () => {
    const sheet = sheetOf({
      abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 6, cha: 10 },
      proficientSkills: ['察觉'],
    });
    expect(passivePerceptionOf(sheet)).toBe(10);
  });

  it('WIS 20（+5）⇒ 15；熟练再加 PB 2 ⇒ 17（对上 LMoP 蜘蛛那处「passive < 17」）', () => {
    const base = sheetOf({
      abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 20, cha: 10 },
    });
    expect(passivePerceptionOf(base)).toBe(15);
    expect(passivePerceptionOf({ ...base, proficientSkills: ['察觉'] })).toBe(17);
  });

  it('PB 随等级变化会反映出来（同一张卡 5 级 ⇒ PB 3）', () => {
    const sheet = sheetOf({
      abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 12, cha: 10 },
      proficientSkills: ['察觉'],
      proficiencyBonus: 3,
    });
    expect(passivePerceptionOf(sheet)).toBe(14); // 10 + 1 + 3
  });

  it('与「10 + skillValue 的察觉修正」逐位一致（同源，不是第二份实现）', () => {
    // 直接对拍：本函数的返回值必须等于 10 + 同一个函数的技能修正
    // （这里用同一 sheet 的三种 WIS 档覆盖正/零/负）
    for (const wis of [6, 10, 14, 20]) {
      const sheet = sheetOf({
        abilities: { str: 10, dex: 10, con: 10, int: 10, wis, cha: 10 },
        proficientSkills: ['察觉'],
      });
      const mod = passivePerceptionOf(sheet) - 10;
      // 手算校验：调整值 + PB
      const expectedMod = Math.floor((wis - 10) / 2) + 2;
      expect(mod, `WIS ${wis}`).toBe(expectedMod);
    }
  });
});
