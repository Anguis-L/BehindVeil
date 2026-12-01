import { describe, expect, it } from 'vitest';
import {
  extraDamageOnHit,
  isDragon,
  isDragonBreath,
  isUndead,
  LIGHTBRINGER_EXTRA,
  saveAdvantageAgainst,
  wearsItem,
} from './item-effects.js';

/**
 * 两项 LMoP 物品效果（M25 / P2-2）。
 *
 * 数值回核 `00.development/lmop-raw/items.json`（LMoP p48）：
 * - 光明使者：对**亡灵**额外 `1d6` **光耀**；
 * - 龙卫：对**龙的吐息武器**的豁免有**优势**（原文比「对龙」窄）。
 *
 * 两条都要覆盖「满足 / 不满足 / 没有 type（旧卡）」三态——缺省必须是「不触发」。
 */
describe('光明使者：对亡灵额外 1d6 光耀', () => {
  it('武器是光明使者 + 目标是亡灵 → 附加一条 1d6 光耀', () => {
    expect(extraDamageOnHit({ weapon: { itemId: 'lightbringer' }, targetType: 'undead' })).toEqual([
      { expr: '1d6', type: 'radiant', reason: '光明使者：对亡灵额外 1d6 光耀' },
    ]);
  });

  it('打非亡灵 → 不附加（龙/人形/异怪都试一遍）', () => {
    for (const type of ['dragon', 'humanoid', 'aberration', 'ooze'] as const) {
      expect(extraDamageOnHit({ weapon: { itemId: 'lightbringer' }, targetType: type })).toEqual(
        [],
      );
    }
  });

  it('目标没有 type（旧卡）→ 不附加（零迁移）', () => {
    expect(extraDamageOnHit({ weapon: { itemId: 'lightbringer' }, targetType: undefined })).toEqual(
      [],
    );
  });

  it('武器不是光明使者（普通 +1 钉头锤 / 没武器）→ 不附加', () => {
    expect(extraDamageOnHit({ weapon: { itemId: undefined }, targetType: 'undead' })).toEqual([]);
    expect(extraDamageOnHit({ weapon: undefined, targetType: 'undead' })).toEqual([]);
  });

  it('额外伤害的骰式与类型就是原文那两个（1d6 光耀），且不混进武器本体伤害', () => {
    expect(LIGHTBRINGER_EXTRA).toEqual({ expr: '1d6', type: 'radiant' });
  });
});

describe('龙卫：对龙的吐息武器豁免有优势（原文比「对龙」窄）', () => {
  const dragon = { type: 'dragon' as const };
  const breath = { breath: true };
  const gaze = { breath: false };
  const undeadNonBreath = { type: 'undead' as const };

  it('穿龙卫 + 来源是龙 + 动作是吐息武器 → 有优势', () => {
    expect(
      saveAdvantageAgainst({
        saverItems: [{ itemId: 'dragonguard', equipped: true }],
        source: dragon,
        action: breath,
      }),
    ).toBe(true);
  });

  it('龙的非吐息能力（凝视/爪击）→ **不**给优势', () => {
    expect(
      saveAdvantageAgainst({
        saverItems: [{ itemId: 'dragonguard', equipped: true }],
        source: dragon,
        action: gaze,
      }),
    ).toBe(false);
  });

  it('非龙的吐息（比如亡灵吐息）→ 不给优势', () => {
    expect(
      saveAdvantageAgainst({
        saverItems: [{ itemId: 'dragonguard', equipped: true }],
        source: undeadNonBreath,
        action: breath,
      }),
    ).toBe(false);
  });

  it('没穿 / 捡到但没装备 → 不给优势', () => {
    expect(saveAdvantageAgainst({ saverItems: [], source: dragon, action: breath })).toBe(false);
    expect(
      saveAdvantageAgainst({
        saverItems: [{ itemId: 'dragonguard', equipped: false }],
        source: dragon,
        action: breath,
      }),
    ).toBe(false);
  });

  it('来源没有 type（旧卡怪物）→ 不给优势（零迁移）；动作没声明 breath → 不给优势', () => {
    expect(
      saveAdvantageAgainst({
        saverItems: [{ itemId: 'dragonguard', equipped: true }],
        source: undefined,
        action: breath,
      }),
    ).toBe(false);
    expect(
      saveAdvantageAgainst({
        saverItems: [{ itemId: 'dragonguard', equipped: true }],
        source: dragon,
        action: {},
      }),
    ).toBe(false);
  });

  it('isDragonBreath 是唯一判定入口：两个条件必须同时成立', () => {
    expect(isDragonBreath(dragon, breath)).toBe(true);
    expect(isDragonBreath(dragon, gaze)).toBe(false);
    expect(isDragonBreath(undeadNonBreath, breath)).toBe(false);
    expect(isDragonBreath(undefined, breath)).toBe(false);
  });

  it('wearsItem 只看已装备的（捡到 ≠ 穿上）', () => {
    expect(wearsItem([{ itemId: 'dragonguard', equipped: true }], 'dragonguard')).toBe(true);
    expect(wearsItem([{ itemId: 'dragonguard', equipped: false }], 'dragonguard')).toBe(false);
    expect(wearsItem(undefined, 'dragonguard')).toBe(false);
  });

  it('类型判定只认精确值（不做字符串包含）', () => {
    expect(isUndead('undead')).toBe(true);
    expect(isUndead('undeadish' as never)).toBe(false);
    expect(isDragon('dragon')).toBe(true);
    expect(isDragon('dragonborn' as never)).toBe(false);
    expect(isUndead(undefined)).toBe(false);
    expect(isDragon(undefined)).toBe(false);
  });
});
