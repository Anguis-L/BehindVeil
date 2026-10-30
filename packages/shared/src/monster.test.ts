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

/**
 * T-M22-05：把一张卡补到「能描述规则书里一张真实数据卡」的程度。
 *
 * 新增的九个字段全部 optional 且**不用 default**：老卡/老存档读回时不能凭空
 * 长出字段（那会让「缺省」和「显式给了 0/1」无法区分）。缺省语义由下游按
 * 规则书口径补（速度缺省 30、触及缺省 5、攻击次数缺省 1）。
 */
describe('怪物卡：数据卡字段（T-M22-05）', () => {
  const FULL_CARD = {
    ...CARD,
    speedFt: 30,
    attacksPerTurn: 2,
    reachFt: 10,
    size: 2,
    initiativeBonus: 2,
    resistances: ['fire', 'cold'],
    immunities: ['poison'],
    vulnerabilities: ['radiant'],
    ranged: { normalFt: 80, longFt: 320 },
  };

  it('带全部新字段的卡能 parse，字段原样保留', () => {
    const parsed = MonsterCardSchema.parse(FULL_CARD);
    expect(parsed.speedFt).toBe(30);
    expect(parsed.attacksPerTurn).toBe(2);
    expect(parsed.reachFt).toBe(10);
    expect(parsed.size).toBe(2);
    expect(parsed.initiativeBonus).toBe(2);
    expect(parsed.resistances).toEqual(['fire', 'cold']);
    expect(parsed.immunities).toEqual(['poison']);
    expect(parsed.vulnerabilities).toEqual(['radiant']);
    expect(parsed.ranged).toEqual({ normalFt: 80, longFt: 320 });
  });

  it('建卡入参同样接受这些字段', () => {
    const { id: _id, createdAt: _createdAt, ...input } = FULL_CARD;
    const parsed = MonsterCardInputSchema.parse(input);
    expect(parsed.speedFt).toBe(30);
    expect(parsed.ranged?.longFt).toBe(320);
    expect(parsed.resistances).toEqual(['fire', 'cold']);
  });

  it('ranged.normalFt = 0 被拒（常规射程至少 5 尺）', () => {
    const r = MonsterCardSchema.safeParse({ ...FULL_CARD, ranged: { normalFt: 0, longFt: 60 } });
    expect(r.success).toBe(false);
  });

  it('ranged 缺 longFt 被拒（两个射程都是必填）', () => {
    const r = MonsterCardSchema.safeParse({ ...FULL_CARD, ranged: { normalFt: 80 } });
    expect(r.success).toBe(false);
  });

  it('attacksPerTurn = 7 被拒（上限 6）', () => {
    const r = MonsterCardSchema.safeParse({ ...FULL_CARD, attacksPerTurn: 7 });
    expect(r.success).toBe(false);
  });

  it('attacksPerTurn = 0 被拒（至少 1 次）', () => {
    const r = MonsterCardSchema.safeParse({ ...FULL_CARD, attacksPerTurn: 0 });
    expect(r.success).toBe(false);
  });

  it('size = 5 被拒（体型只到 4 = 超巨型）', () => {
    const r = MonsterCardSchema.safeParse({ ...FULL_CARD, size: 5 });
    expect(r.success).toBe(false);
  });

  it('抗性里出现非法伤害类型（laser）被拒', () => {
    const r = MonsterCardSchema.safeParse({ ...FULL_CARD, resistances: ['laser'] });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.issues[0]?.path).toEqual(['resistances', 0]);
  });

  it('速度超上限（300）被拒', () => {
    expect(MonsterCardSchema.safeParse({ ...FULL_CARD, speedFt: 300 }).success).toBe(false);
  });

  it('触及超上限（40）被拒', () => {
    expect(MonsterCardSchema.safeParse({ ...FULL_CARD, reachFt: 40 }).success).toBe(false);
  });

  it('不带任何新字段的老卡照常 parse，且不会凭空长出字段（回归钉）', () => {
    const parsed = MonsterCardSchema.parse(CARD);
    expect(parsed.name).toBe('地精');
    for (const key of [
      'speedFt',
      'attacksPerTurn',
      'reachFt',
      'size',
      'initiativeBonus',
      'resistances',
      'immunities',
      'vulnerabilities',
      'ranged',
    ] as const) {
      expect(parsed).not.toHaveProperty(key);
    }
  });
});

describe('怪物实例：数据卡字段（T-M22-05）', () => {
  const FULL_MONSTER = {
    ...MONSTER,
    speedFt: 30,
    attacksPerTurn: 2,
    reachFt: 10,
    size: 2,
    initiativeBonus: 2,
    resistances: ['fire', 'cold'],
    immunities: ['poison'],
    vulnerabilities: ['radiant'],
    ranged: { normalFt: 80, longFt: 320 },
  };

  it('带全部新字段的实例能 parse，字段原样保留', () => {
    const parsed = MonsterSchema.parse(FULL_MONSTER);
    expect(parsed.reachFt).toBe(10);
    expect(parsed.size).toBe(2);
    expect(parsed.initiativeBonus).toBe(2);
    expect(parsed.ranged).toEqual({ normalFt: 80, longFt: 320 });
    expect(parsed.speedFt).toBe(30);
    expect(parsed.attacksPerTurn).toBe(2);
  });

  it('实例的射程非法值同样被拒（卡与实例共用形状，不会两处写岔）', () => {
    expect(
      MonsterSchema.safeParse({ ...FULL_MONSTER, ranged: { normalFt: 0, longFt: 60 } }).success,
    ).toBe(false);
  });

  it('实例的 size = 5 被拒', () => {
    expect(MonsterSchema.safeParse({ ...FULL_MONSTER, size: 5 }).success).toBe(false);
  });

  it('不带任何新字段的老实例照常 parse，且不会凭空长出字段（回归钉）', () => {
    const parsed = MonsterSchema.parse(MONSTER);
    expect(parsed.hp).toEqual({ max: 7, current: 7 });
    for (const key of ['reachFt', 'size', 'initiativeBonus', 'ranged'] as const) {
      expect(parsed).not.toHaveProperty(key);
    }
  });
});
