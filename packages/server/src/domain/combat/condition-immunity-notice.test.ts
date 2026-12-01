import type { ConditionState, Monster, StatePatch } from '@behindveil/shared';
import { monsterImmunityNotices } from './condition-immunity-notice.js';
import { describe, expect, it } from 'vitest';

/**
 * `state:update` 的免疫提醒（P1-11 第二处接线）。
 *
 * 守的是那条**裁决**：「**不拦，但必须说**」——
 * Host 手改状态板是显式覆盖（免疫是规则、不是权限），所以**不许拦**；
 * 但「规则被覆盖」这件事必须**在界面上可见**（不是 console），所以**必须提醒**。
 *
 * ⚠️ 本文件同时钉住一个易错事实：**怪物的状态挂在「地图令牌」上，不在怪物实例上**
 * （`map.tokens[].conditions`；见 `condition-source.ts` 的两处来源注释）。
 * 我第一版就是照 `monster.conditions` 写的 —— 那个字段**根本不存在**（typecheck 当场抓住）。
 */

const flameskull: Monster = {
  id: 'flameskull-1',
  name: '火焰头骨',
  ac: 13,
  hp: { max: 40, current: 40 },
  attackBonus: 5,
  conditionImmunities: ['charmed', 'frightened', 'paralyzed', 'poisoned', 'prone'],
};

function boardWith(monsters: Record<string, Monster>): {
  monsters: Record<string, Monster>;
} {
  return { monsters };
}

function tokenPatch(conditions: readonly ConditionState[], id = 'mon:flameskull-1'): StatePatch {
  return { map: { tokens: [{ id, conditions }] } as never };
}

describe('Host 手改状态板时的免疫提醒（不拦、但必须说）', () => {
  it('给免疫的怪手加一个它免疫的状态 ⇒ 产出人话提醒', () => {
    const notes = monsterImmunityNotices(
      boardWith({ 'flameskull-1': flameskull }),
      { tokens: [] },
      tokenPatch([{ id: 'charmed', label: '魅惑' }]),
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('火焰头骨');
    expect(notes[0]).toContain('魅惑');
    expect(notes[0]).toContain('免疫');
  });

  it('不免疫的状态 ⇒ 不提醒（否则每次手改都被唠叨）', () => {
    const notes = monsterImmunityNotices(
      boardWith({ 'flameskull-1': flameskull }),
      { tokens: [] },
      tokenPatch([{ id: 'blinded', label: '目盲' }]),
    );
    expect(notes).toEqual([]);
  });

  it('已经挂着的状态不重复提醒（只提醒「这次新加上去的」）', () => {
    const notes = monsterImmunityNotices(
      boardWith({ 'flameskull-1': flameskull }),
      { tokens: [{ id: 'mon:flameskull-1', conditions: [{ id: 'charmed', label: '魅惑' }] }] },
      tokenPatch([
        { id: 'charmed', label: '魅惑' }, // 旧状态，重提交
        { id: 'poisoned', label: '中毒' }, // 新加
      ]),
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('中毒');
  });

  it('没有免疫的怪 ⇒ 一律不提醒（零迁移）', () => {
    const plain: Monster = {
      id: 'ogre-1',
      name: '食人魔',
      ac: 11,
      hp: { max: 59, current: 59 },
      attackBonus: 6,
    };
    const notes = monsterImmunityNotices(
      boardWith({ 'ogre-1': plain }),
      { tokens: [] },
      tokenPatch([{ id: 'prone', label: '倒地' }], 'mon:ogre-1'),
    );
    expect(notes).toEqual([]);
  });

  it('PC 令牌（pc: 前缀）不参与免疫提醒（PC 没有这个字段）', () => {
    const notes = monsterImmunityNotices(
      boardWith({ 'flameskull-1': flameskull }),
      { tokens: [] },
      tokenPatch([{ id: 'charmed', label: '魅惑' }], 'pc:m1'),
    );
    expect(notes).toEqual([]);
  });
});
