import { describe, expect, it } from 'vitest';
import type { Monster, StateBoard } from '@behindveil/shared';
import { MonsterSchema, StatePatchSchema, StateBoardSchema } from '@behindveil/shared';
import { monsterHpPatch } from './engine-writes.js';

/**
 * 怪物实体与血量（M15 战斗闭环）。
 *
 * 这组测试锁住三件在实测里出错的事：
 * 1. 怪物要有合法 schema（AC/HP/攻击加值），且旧存档（无 monsters 字段）照常解析；
 * 2. Host 能通过 state:update 增删改怪物；
 * 3. 怪物掉血 clamp 到 [0, max]，且 0 血不自动移除（尸体还在场上）。
 */

const GOBLIN: Monster = {
  id: 'goblin-1',
  name: '地精',
  ac: 15,
  hp: { max: 7, current: 7 },
  attackBonus: 4,
  damageExpr: '1d6+2',
  notes: '敏捷，喜欢躲藏；被围时会逃',
};

function board(monsters?: Record<string, Monster>): StateBoard {
  return {
    version: 1,
    pcs: {},
    scene: { name: '小路', time: '午后', publicDesc: '' },
    facts: [],
    ...(monsters !== undefined ? { monsters } : {}),
    updatedAt: '2026-10-28T00:00:00.000Z',
  };
}

describe('MonsterSchema', () => {
  it('合法怪物', () => {
    expect(MonsterSchema.safeParse(GOBLIN).success).toBe(true);
  });

  it('缺攻击加值被拒（否则怪物无法掷攻击）', () => {
    const { attackBonus: _drop, ...rest } = GOBLIN;
    expect(MonsterSchema.safeParse(rest).success).toBe(false);
  });

  it('AC 超出合理范围被拒', () => {
    expect(MonsterSchema.safeParse({ ...GOBLIN, ac: 0 }).success).toBe(false);
    expect(MonsterSchema.safeParse({ ...GOBLIN, ac: 99 }).success).toBe(false);
  });

  it('HP current 可以为 0（倒地但仍在场上）', () => {
    expect(MonsterSchema.safeParse({ ...GOBLIN, hp: { max: 7, current: 0 } }).success).toBe(true);
  });
});

describe('向后兼容', () => {
  it('旧状态板（无 monsters 字段）照常解析', () => {
    const r = StateBoardSchema.safeParse(board());
    expect(r.success).toBe(true);
    expect(r.success ? r.data.monsters : 'x').toBeUndefined();
  });

  it('StatePatch 允许 monsters（Host 可增删改）', () => {
    const r = StatePatchSchema.safeParse({ monsters: { 'goblin-1': GOBLIN } });
    expect(r.success).toBe(true);
  });

  it('StatePatch 允许 monsters 为空对象（清场）', () => {
    expect(StatePatchSchema.safeParse({ monsters: {} }).success).toBe(true);
  });
});

describe('monsterHpPatch', () => {
  const roll = (total: number) =>
    ({ expr: '1d6+2', total, raw: 4, dice: [4] }) as unknown as Parameters<
      typeof monsterHpPatch
    >[3];

  it('扣血：7 → 3', () => {
    const r = monsterHpPatch(board({ 'goblin-1': GOBLIN }), 'mon:goblin-1', 'damage', roll(4));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.before).toBe(7);
    expect(r.after).toBe(3);
    expect(r.patch.monsters?.['goblin-1']?.hp).toEqual({ max: 7, current: 3 });
  });

  it('伤害超过剩余血量时 clamp 到 0（不出现负血）', () => {
    const r = monsterHpPatch(board({ 'goblin-1': GOBLIN }), 'mon:goblin-1', 'damage', roll(50));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.after).toBe(0);
  });

  it('已倒地的怪物继续受伤仍是 0', () => {
    const down = { ...GOBLIN, hp: { max: 7, current: 0 } };
    const r = monsterHpPatch(board({ 'goblin-1': down }), 'mon:goblin-1', 'damage', roll(3));
    expect(r.ok && r.after).toBe(0);
  });

  it('治疗对怪物无效（怪物不该回血）', () => {
    const r = monsterHpPatch(board({ 'goblin-1': GOBLIN }), 'mon:goblin-1', 'heal', roll(3));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('heal-on-monster');
  });

  it('目标不存在时报 monster-not-found', () => {
    const r = monsterHpPatch(board({}), 'mon:ghost', 'damage', roll(3));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('monster-not-found');
  });

  it('patch 只带 monsters，不碰 pcs（数值通道分离）', () => {
    const r = monsterHpPatch(board({ 'goblin-1': GOBLIN }), 'mon:goblin-1', 'damage', roll(2));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.patch.pcs).toBeUndefined();
  });

  it('多只怪物只改命中的那只', () => {
    const b = board({ 'goblin-1': GOBLIN, 'goblin-2': { ...GOBLIN, id: 'goblin-2' } });
    const r = monsterHpPatch(b, 'mon:goblin-2', 'damage', roll(5));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.patch.monsters?.['goblin-2']?.hp.current).toBe(2);
    expect(r.patch.monsters?.['goblin-1']?.hp.current).toBe(7);
  });
});
