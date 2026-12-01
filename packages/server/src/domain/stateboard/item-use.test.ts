import type { MagicItem } from '@behindveil/shared';
import { describe, expect, it } from 'vitest';
import {
  CONSUMABLE_EFFECTS,
  consumableCountOf,
  consumableEffectOf,
  consumableUseError,
  consumeAt,
  potionNotice,
} from './item-use.js';

/**
 * 消耗品（M25 / P2-6）。
 *
 * 这组用例钉四件事：
 * ① 数值**只此一档**且与 LMoP 原文一致（2d4+2）——扩表必须是有意识的改动；
 * ② 四种拒绝都**给人话**（本仓不许静默失败）：越界 / 不是消耗品 / 用光了 / 角色已死；
 * ③ 用掉一个的递减与「最后一瓶消失」；
 * ④ 播报把**溢出截断**与**最后一瓶**说出来（设计里承诺的兜底上下文，靠断言钉住）。
 */

const potion = (over: Partial<MagicItem> = {}): MagicItem => ({
  name: '治疗药水',
  equipped: false,
  itemId: 'potion-of-healing',
  count: 2,
  ...over,
});

describe('消耗品效果表：数值与原文一致、不做全系列', () => {
  it('治疗药水 = 2d4+2（回核 LMoP-原文-英文.md:2035）', () => {
    expect(CONSUMABLE_EFFECTS['potion-of-healing']?.expr).toBe('2d4+2');
  });

  it('表里**只有** LMoP 真实出现过的那一档（飞行/隐形/活力/高级/超等都不在）', () => {
    expect(Object.keys(CONSUMABLE_EFFECTS)).toEqual(['potion-of-healing']);
  });

  it('effectOf：没有 itemId / 被动效果 / 未知 id → null（不是消耗品，就没有「使用」）', () => {
    expect(consumableEffectOf(undefined)).toBeNull();
    expect(consumableEffectOf('lightbringer')).toBeNull();
    expect(consumableEffectOf('dragonguard')).toBeNull();
    expect(consumableEffectOf('potion-of-greater-healing')).toBeNull();
    expect(consumableEffectOf('potion-of-healing')?.label).toBe('治疗药水');
  });

  it('count 缺省 = 1（手写 JSON 的一瓶不会因为没写数量就变 0 个）', () => {
    expect(consumableCountOf({ count: undefined })).toBe(1);
    expect(consumableCountOf({ count: 0 })).toBe(0);
    expect(consumableCountOf({ count: 3 })).toBe(3);
  });
});

describe('能不能用：四种拒绝都要给人话，可用时返回 null', () => {
  it('下标越界 → 说出来并提示刷新', () => {
    const err = consumableUseError([potion()], 5, { dead: false });
    expect(err?.kind).toBe('no-such-item');
    expect(err?.message).toContain('第 6 项');
    expect(err?.message).toContain('刷新');
  });

  it('不是消耗品（被动装备）→ 点明该用哪个按钮', () => {
    const ring: MagicItem = { name: '龙卫', equipped: true, acBonus: 1, itemId: 'dragonguard' };
    const err = consumableUseError([ring], 0, { dead: false });
    expect(err?.kind).toBe('not-consumable');
    expect(err?.message).toContain('龙卫');
    expect(err?.message).toContain('穿上');
  });

  it('count: 0 → 说用完了，并指出怎么补（让 Host 再给一瓶）', () => {
    const err = consumableUseError([potion({ count: 0 })], 0, { dead: false });
    expect(err?.kind).toBe('empty');
    expect(err?.message).toContain('×0');
    expect(err?.message).toContain('Host');
  });

  it('角色已死 → 拒绝，并说清药水救不回来', () => {
    const err = consumableUseError([potion()], 0, { dead: true });
    expect(err?.kind).toBe('dead');
    expect(err?.message).toContain('死亡');
    expect(err?.message).toContain('复活');
  });

  it('优先级：已死是硬停 —— 就算药水也用光了，也先说「死亡」', () => {
    const err = consumableUseError([potion({ count: 0 })], 0, { dead: true });
    expect(err?.kind).toBe('dead');
    const errNoItem = consumableUseError([], 3, { dead: true });
    expect(errNoItem?.kind).toBe('dead');
  });

  it('健康角色 + 有货 → 可用（null）', () => {
    expect(consumableUseError([potion()], 0, { dead: false })).toBeNull();
    // 旧卡（没有 items 字段）也不炸：只是「没有这件东西」
    expect(consumableUseError(undefined, 0, { dead: false })?.kind).toBe('no-such-item');
  });
});

describe('用掉一个：递减，最后一瓶消失', () => {
  it('count 2 → 1：条目还在，位置不变，只剩的数量写回去', () => {
    const items = [potion({ count: 2 }), { name: '长剑', equipped: true }];
    const r = consumeAt(items, 0);
    expect(r.countAfter).toBe(1);
    expect(r.vanished).toBe(false);
    expect(r.items).toHaveLength(2);
    expect(r.items[0]).toMatchObject({ name: '治疗药水', itemId: 'potion-of-healing', count: 1 });
    expect(r.items[1]).toMatchObject({ name: '长剑' });
  });

  it('count 1 → 条目**从清单消失**（清单语义是「身上有什么」）', () => {
    const items = [potion({ count: 1 }), { name: '旧斗篷', equipped: false }];
    const r = consumeAt(items, 0);
    expect(r.countAfter).toBe(0);
    expect(r.vanished).toBe(true);
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ name: '旧斗篷' });
  });

  it('count 缺省（手写 JSON 的一瓶）→ 视为 1，用掉即消失', () => {
    const r = consumeAt([potion({ count: undefined })], 0);
    expect(r.vanished).toBe(true);
    expect(r.items).toHaveLength(0);
  });

  it('不改原数组（纯函数：调用方的旧引用不动）', () => {
    const items = [potion({ count: 3 })];
    consumeAt(items, 0);
    expect(items[0]?.count).toBe(3);
  });
});

describe('播报文案：骰面 / 溢出截断 / 最后一瓶', () => {
  it('正常：骰面 + 固定加值 + HP 变化 + 还剩几瓶', () => {
    const line = potionNotice({
      who: '薇拉',
      itemName: '治疗药水',
      faces: [3, 4],
      rollTotal: 9,
      hpBefore: 3,
      hpAfter: 12,
      hpMax: 20,
      countAfter: 1,
      vanished: false,
    });
    expect(line).toContain('薇拉 喝下治疗药水');
    expect(line).toContain('恢复 9 HP');
    expect(line).toContain('3+4+2 = 9');
    expect(line).toContain('HP 3→12/20');
    expect(line).toContain('还剩 1 瓶');
  });

  it('喝到上限：clamp 生效，且**点明**溢出多少点被截断（不静默丢）', () => {
    const line = potionNotice({
      who: '薇拉',
      itemName: '治疗药水',
      faces: [4, 3],
      rollTotal: 9,
      hpBefore: 18,
      hpAfter: 20,
      hpMax: 20,
      countAfter: 2,
      vanished: false,
    });
    expect(line).toContain('恢复 2 HP');
    expect(line).toContain('HP 18→20/20');
    expect(line).toContain('7 点治疗量被截断');
  });

  it('最后一瓶：出现「最后一瓶已用尽」（设计承诺的兜底上下文，靠断言钉住）', () => {
    const line = potionNotice({
      who: '薇拉',
      itemName: '治疗药水',
      faces: [1, 1],
      rollTotal: 4,
      hpBefore: 0,
      hpAfter: 4,
      hpMax: 12,
      countAfter: 0,
      vanished: true,
    });
    expect(line).toContain('最后一瓶已用尽');
    expect(line).not.toContain('还剩');
  });
});
