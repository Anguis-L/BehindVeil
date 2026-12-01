import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MonsterCardSchema } from '@behindveil/shared';
import { spawnMonsters } from './library.js';

/**
 * 「卡 → 实例」必须带上特殊动作（M25 / P1-1）。
 *
 * 这条用例补的是一个**真实漏拷**：`actions` 加进 `MonsterSchema` / `MonsterCardSchema`
 * 之后，`copyCardFields` 的白名单漏了它，于是 `spawnMonsters` 出来的实例没有动作，
 * KP 回合的 `specialActionOptions` 拿不到任何招——**特殊动作在真实路径上永不触发，
 * 而且不报错**（与 T-M20-11 / T-M22-05 同一类静默失效）。
 *
 * 为什么之前没红：网关用例是直接给状态板实例打 `actions` 补丁（绕过了放桌），
 * 而 `library.test.ts` 的「自动覆盖」夹具里没有 `actions` 这个键。**验执行分支 ≠ 验数据到位**。
 *
 * 第二个要求是**引用独立**：`actions` 是对象数组（内嵌 area/save/damage/rider/rays），
 * 浅拷会让同卡放出的多只怪共用同一份嵌套对象（T-M22-06 那类污染）。
 */

const CARDS_DIR = join(process.cwd(), 'examples', 'monster-cards');

function realCard(id: string) {
  return MonsterCardSchema.parse(
    JSON.parse(readFileSync(join(CARDS_DIR, `${id}.json`), 'utf8')) as unknown,
  );
}

describe('放桌时把特殊动作拷进实例', () => {
  it('真卡：毒牙放桌后实例带毒息，且逐字段等于卡上值', () => {
    const card = realCard('young-green-dragon');
    const { added } = spawnMonsters(card, 1, undefined);
    const monster = added[0]!;
    expect(monster.actions).toHaveLength(1);
    expect(monster.actions![0]).toEqual(card.actions![0]);
    expect(monster.actions![0]!.id).toBe('poison-breath');
    expect(monster.actions![0]!.recharge).toEqual({ min: 5 });
    // 放桌时 HP 由服务端掷出——实例不该把卡的 hpExpr 带进来（既有口径）
    expect(monster).not.toHaveProperty('hpExpr');
  });

  it('同卡两只实例：嵌套结构互不共享引用，改一只不动另一只与卡', () => {
    const card = realCard('young-green-dragon');
    const { added } = spawnMonsters(card, 2, undefined);
    const [first, second] = added as [(typeof added)[0], (typeof added)[0]];

    // 逐层都要是新对象（浅拷只保证最外层数组时，这两条会挂）
    expect(first.actions).not.toBe(second.actions);
    expect(first.actions![0]).not.toBe(second.actions![0]);
    expect(first.actions![0]!.area).not.toBe(second.actions![0]!.area);
    expect(first.actions![0]!.damage).not.toBe(second.actions![0]!.damage);
    expect(first.actions![0]!.recharge).not.toBe(second.actions![0]!.recharge);

    first.actions![0]!.recharge!.min = 2;
    first.actions![0]!.area!.ft = 15;
    expect(second.actions![0]!.recharge!.min).toBe(5);
    expect(second.actions![0]!.area!.ft).toBe(30);
    expect(card.actions![0]!.recharge!.min).toBe(5);
    expect(card.actions![0]!.area!.ft).toBe(30);
  });

  it('射线型的嵌套也能各自独立（旁观者：rays[].save / condition）', () => {
    const card = realCard('spectator');
    const { added } = spawnMonsters(card, 2, undefined);
    const [first, second] = added as [(typeof added)[0], (typeof added)[0]];
    const raysA = first.actions![0]!.rays!;
    const raysB = second.actions![0]!.rays!;
    expect(raysA[0]).not.toBe(raysB[0]);
    expect(raysA[0]!.save).not.toBe(raysB[0]!.save);
    expect(raysA[1]!.condition).not.toBe(raysB[1]!.condition);

    raysA[0]!.damage!.expr = '1d4';
    raysA[1]!.condition!.rounds = 1;
    expect(raysB[0]!.damage!.expr).toBe('3d10');
    expect(raysB[1]!.condition!.rounds).toBe(10);
    expect(card.actions![0]!.rays![0]!.damage!.expr).toBe('3d10');
  });

  it('老卡（没有 actions）放桌后实例上也不出现这个字段（零迁移口径）', () => {
    const card = realCard('goblin');
    const { added } = spawnMonsters(card, 1, undefined);
    expect(added[0]).not.toHaveProperty('actions');
  });

  it('实例已有的其他卡字段照旧（回归钉：拷贝白名单没被我的改动挤掉）', () => {
    const card = realCard('wraith');
    const monster = spawnMonsters(card, 1, undefined).added[0]!;
    expect(monster.damageType).toBe(card.damageType);
    expect(monster.resistances).toEqual(card.resistances);
    expect(monster.cardId).toBe('wraith');
    expect(monster.attacksPerTurn).toBe(card.attacksPerTurn);
  });
});
