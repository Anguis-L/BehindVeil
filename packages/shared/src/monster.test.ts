import { describe, expect, it } from 'vitest';
import { MonsterCardInputSchema, MonsterCardSchema, MonsterSchema } from './monster.js';

/**
 * 怪物卡与怪物实例的字段契约（T-M20-11）。
 *
 * 重点：`damageType` 是「该怪物攻击造成的伤害类型」，没有它，服务端
 * `applyDamageRules` 的免疫/抗性/易伤三个分支在真实路径上永远不触发；
 * `cr` 让遭遇难度可以从桌上反推。两者都是可选，老存档必须照常读回。
 */

const CARD = {
  id: 'goblin',
  name: '地精',
  cr: '1/4',
  ac: 15,
  hpExpr: '2d6',
  attackBonus: 4,
  damageExpr: '1d6+2',
  damageType: 'slashing',
  notes: '敏捷，喜欢躲藏',
  source: 'LMoP 附录 B',
  createdAt: '2026-10-01T00:00:00.000Z',
};

const MONSTER = {
  id: 'goblin-1',
  name: '地精 1',
  cr: '1/4',
  ac: 15,
  hp: { max: 7, current: 7 },
  attackBonus: 4,
  damageExpr: '1d6+2',
  damageType: 'slashing',
};

describe('怪物卡：damageType / cr', () => {
  it('带伤害类型与 CR 的卡能 parse，字段原样保留', () => {
    const parsed = MonsterCardSchema.parse(CARD);
    expect(parsed.damageType).toBe('slashing');
    expect(parsed.cr).toBe('1/4');
  });

  it('建卡入参继承了这两个字段（只能靠 optional 省略）', () => {
    const { id: _id, createdAt: _createdAt, ...input } = CARD;
    const parsed = MonsterCardInputSchema.parse(input);
    expect(parsed.damageType).toBe('slashing');
    expect(parsed.cr).toBe('1/4');
  });

  it('非法伤害类型（laser）被拒', () => {
    const r = MonsterCardSchema.safeParse({ ...CARD, damageType: 'laser' });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.issues[0]?.path).toEqual(['damageType']);
  });

  it('老卡没有这两个字段照常 parse（回归钉）', () => {
    const { damageType: _dt, cr: _cr, ...old } = CARD;
    const parsed = MonsterCardSchema.parse(old);
    expect(parsed.name).toBe('地精');
    expect(parsed).not.toHaveProperty('damageType');
    expect(parsed).not.toHaveProperty('cr');
  });

  it('CR 过长被拒（上限 12）', () => {
    const r = MonsterCardSchema.safeParse({ ...CARD, cr: '1'.repeat(13) });
    expect(r.success).toBe(false);
  });
});

describe('怪物实例：damageType / cr', () => {
  it('带伤害类型与 CR 的实例能 parse，字段原样保留', () => {
    const parsed = MonsterSchema.parse(MONSTER);
    expect(parsed.damageType).toBe('slashing');
    expect(parsed.cr).toBe('1/4');
  });

  it('非法伤害类型（laser）被拒', () => {
    const r = MonsterSchema.safeParse({ ...MONSTER, damageType: 'laser' });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.issues[0]?.path).toEqual(['damageType']);
  });

  it('实例没有这两个字段照常 parse（老存档回归钉）', () => {
    const { damageType: _dt, cr: _cr, ...old } = MONSTER;
    const parsed = MonsterSchema.parse(old);
    expect(parsed.hp).toEqual({ max: 7, current: 7 });
    expect(parsed).not.toHaveProperty('damageType');
    expect(parsed).not.toHaveProperty('cr');
  });

  it('13 种伤害类型都能填（枚举没有错字）', () => {
    const types = [
      'bludgeoning',
      'piercing',
      'slashing',
      'acid',
      'cold',
      'fire',
      'force',
      'lightning',
      'necrotic',
      'poison',
      'psychic',
      'radiant',
      'thunder',
    ] as const;
    for (const damageType of types) {
      expect(MonsterSchema.safeParse({ ...MONSTER, damageType }).success).toBe(true);
    }
  });
});
