import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MonsterSchema, type MonsterCardInput } from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../../adapters/storage/layout.js';
import {
  deleteMonsterCard,
  listMonsterCards,
  readMonsterCard,
  saveMonsterCard,
  spawnMonsters,
} from './library.js';

/**
 * 怪物卡库（M15）。
 *
 * 卡是模板、桌上是实例：一张「地精」卡可以放出 3 只各自掉血的怪物。
 * 血量必须由服务端掷（卡上写 `2d6`，不是写死 7）。
 */

let root: string;
let layout: DataLayout;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bv-mon-'));
  layout = createDataLayout(root);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const GOBLIN_INPUT = {
  name: '地精',
  cr: '1/4',
  ac: 15,
  hpExpr: '2d6',
  attackBonus: 4,
  damageExpr: '1d6+2',
  notes: '敏捷，喜欢躲藏',
  source: 'LMoP 附录 B',
};

describe('建卡与读写', () => {
  it('建卡后能读回，字段完整', async () => {
    const saved = await saveMonsterCard(layout, GOBLIN_INPUT);
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.card.id).toBeTruthy();
    expect(saved.card.createdAt).toBeTruthy();

    const read = await readMonsterCard(layout, saved.card.id);
    expect(read?.name).toBe('地精');
    expect(read?.ac).toBe(15);
    expect(read?.attackBonus).toBe(4);
  });

  it('列表按名字排序', async () => {
    await saveMonsterCard(layout, { ...GOBLIN_INPUT, name: 'B 熊地精' });
    await saveMonsterCard(layout, { ...GOBLIN_INPUT, name: 'A 地精' });
    const cards = await listMonsterCards(layout);
    expect(cards).toHaveLength(2);
    expect(cards[0]?.name).toBe('A 地精');
  });

  it('仓库不存在时列表返回空数组（不抛错）', async () => {
    const empty = createDataLayout(join(root, 'nope'));
    expect(await listMonsterCards(empty)).toEqual([]);
  });

  it('删卡', async () => {
    const saved = await saveMonsterCard(layout, GOBLIN_INPUT);
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(await deleteMonsterCard(layout, saved.card.id)).toBe(true);
    expect(await readMonsterCard(layout, saved.card.id)).toBeNull();
  });

  it('非法 id 不读文件（防路径穿越）', async () => {
    expect(await readMonsterCard(layout, '../../etc/passwd')).toBeNull();
    expect(await deleteMonsterCard(layout, '../x')).toBe(false);
  });

  it('坏字段被拒（AC 超范围）', async () => {
    const r = await saveMonsterCard(layout, { ...GOBLIN_INPUT, ac: 99 });
    expect(r.ok).toBe(false);
  });

  it('缺伤害骰式也能建卡（靠叙述交代伤害）', async () => {
    const { damageExpr: _drop, ...rest } = GOBLIN_INPUT;
    const r = await saveMonsterCard(layout, rest);
    expect(r.ok).toBe(true);
  });
});

describe('放桌（spawnMonsters）', () => {
  it('放 1 只：名字不带序号，HP 由骰式掷出（在 2..12 之间）', async () => {
    const saved = await saveMonsterCard(layout, GOBLIN_INPUT);
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const { added, monsters } = spawnMonsters(saved.card, 1, undefined);
    expect(added).toHaveLength(1);
    const m = added[0]!;
    expect(m.name).toBe('地精');
    expect(m.hp.max).toBeGreaterThanOrEqual(2);
    expect(m.hp.max).toBeLessThanOrEqual(12);
    expect(m.hp.current).toBe(m.hp.max);
    expect(monsters[m.id]).toBeDefined();
  });

  it('放 3 只：id 递增、名字带序号、血量各自独立', async () => {
    const saved = await saveMonsterCard(layout, GOBLIN_INPUT);
    if (!saved.ok) throw new Error('建卡失败');
    const { added } = spawnMonsters(saved.card, 3, undefined);
    expect(added).toHaveLength(3);
    expect(new Set(added.map((m) => m.id)).size).toBe(3);
    expect(added.map((m) => m.name)).toEqual(['地精 1', '地精 2', '地精 3']);
  });

  it('已有怪物时不覆盖，序号跳过占用的 id', async () => {
    const saved = await saveMonsterCard(layout, GOBLIN_INPUT);
    if (!saved.ok) throw new Error('建卡失败');
    const first = spawnMonsters(saved.card, 2, undefined);
    const second = spawnMonsters(saved.card, 1, first.monsters);
    expect(second.added).toHaveLength(1);
    expect(Object.keys(second.monsters)).toHaveLength(3);
    expect(second.added[0]?.id).toBe(`${saved.card.id}-3`);
  });

  it('HP 至少为 1（骰式可能掷出 0）', async () => {
    const saved = await saveMonsterCard(layout, { ...GOBLIN_INPUT, hpExpr: '1d6-1' });
    if (!saved.ok) throw new Error('建卡失败');
    // 固定随机源：int 恒返回 1 → 1d6-1 = 0
    const { added } = spawnMonsters(saved.card, 1, undefined, { int: () => 1 });
    expect(added[0]?.hp.max).toBe(1);
  });

  it('实例带上来源卡 id（便于追溯是哪张卡放出来的）', async () => {
    const saved = await saveMonsterCard(layout, GOBLIN_INPUT);
    if (!saved.ok) throw new Error('建卡失败');
    const { added } = spawnMonsters(saved.card, 1, undefined);
    expect(added[0]?.cardId).toBe(saved.card.id);
  });

  it('卡上的攻击加值与伤害骰带到实例上', async () => {
    const saved = await saveMonsterCard(layout, GOBLIN_INPUT);
    if (!saved.ok) throw new Error('建卡失败');
    const { added } = spawnMonsters(saved.card, 1, undefined);
    expect(added[0]?.attackBonus).toBe(4);
    expect(added[0]?.damageExpr).toBe('1d6+2');
  });
});

/**
 * T-M20-11：伤害类型与 CR 必须从卡拷到实例。
 *
 * `spawnMonsters` 用的是**手写白名单**（逐字段展开），漏一个字段不会报错、
 * 只会让下游（`applyDamageRules` 的抗性/免疫/易伤分支、遭遇难度反推）
 * 永远拿不到数据——所以这里逐字段钉住。
 */
describe('放桌时拷贝伤害类型与 CR（T-M20-11）', () => {
  const TYPED_INPUT = { ...GOBLIN_INPUT, damageType: 'slashing' as const };

  it('放 3 只时每只都带卡上的 damageType 与 cr', async () => {
    const saved = await saveMonsterCard(layout, TYPED_INPUT);
    if (!saved.ok) throw new Error('建卡失败');
    const { added } = spawnMonsters(saved.card, 3, undefined);
    expect(added).toHaveLength(3);
    for (const m of added) {
      expect(m.damageType).toBe('slashing');
      expect(m.cr).toBe('1/4');
    }
  });

  it('卡上没有这两个字段时，实例上也没有（回归钉）', async () => {
    // GOBLIN_INPUT 本身就没有 damageType；这里再去掉 cr，得到「老卡」形态
    const { cr: _cr, ...rest } = GOBLIN_INPUT;
    const saved = await saveMonsterCard(layout, rest);
    if (!saved.ok) throw new Error('建卡失败');
    const { added } = spawnMonsters(saved.card, 3, undefined);
    expect(added).toHaveLength(3);
    for (const m of added) {
      expect(m).not.toHaveProperty('damageType');
      expect(m).not.toHaveProperty('cr');
    }
  });

  it('拷到实例的伤害类型能通过 MonsterSchema 校验（不是随手拼的字符串）', async () => {
    const saved = await saveMonsterCard(layout, { ...TYPED_INPUT, damageType: 'fire' });
    if (!saved.ok) throw new Error('建卡失败');
    const { added } = spawnMonsters(saved.card, 1, undefined);
    const m = added[0]!;
    expect(m.damageType).toBe('fire');
    // 枚举校验：实例上的值必须是 13 种伤害类型之一
    expect(MonsterSchema.safeParse(m).success).toBe(true);
  });
});

/**
 * T-M22-05：把一张「全字段卡」（等价于规则书里一张真实数据卡）放到桌上。
 *
 * `spawnMonsters` 的拷贝是**逐字段手写**的，漏一个字段不会编译报错、只会让
 * 下游拿不到数据（多重攻击的怪只打一下、带抗性的怪抗性失效、远程怪没有射程）。
 * 所以这里用一个全字段卡把九个字段逐个钉死，再用 `toEqual` 做子集断言，
 * 确保「拷的是卡上的值」而不是碰巧相等的默认值。
 */
describe('放桌时拷贝数据卡字段（T-M22-05）', () => {
  // 显式标注成建卡入参类型：数组字段才能被上下文推断成 DamageType 枚举，
  // 否则 `['fire','cold']` 只会推成 string[]，过不了类型检查。
  const FULL_CARD_INPUT: MonsterCardInput = {
    ...GOBLIN_INPUT,
    damageType: 'slashing',
    speedFt: 40,
    attacksPerTurn: 2,
    reachFt: 10,
    size: 2,
    initiativeBonus: 3,
    resistances: ['fire', 'cold'],
    immunities: ['poison'],
    vulnerabilities: ['radiant'],
    ranged: { normalFt: 80, longFt: 320 },
  };

  /** 卡上的九个字段 → 期望在实例上出现的形状（逐字段 toEqual 子集断言用） */
  const EXPECTED_SUBSET = {
    speedFt: 40,
    attacksPerTurn: 2,
    reachFt: 10,
    size: 2,
    initiativeBonus: 3,
    resistances: ['fire', 'cold'],
    immunities: ['poison'],
    vulnerabilities: ['radiant'],
    ranged: { normalFt: 80, longFt: 320 },
  };

  it('全字段卡放桌 2 只：每只实例逐字段等于卡上的值', async () => {
    const saved = await saveMonsterCard(layout, FULL_CARD_INPUT);
    if (!saved.ok) throw new Error('建卡失败');
    const { added } = spawnMonsters(saved.card, 2, undefined);
    expect(added).toHaveLength(2);
    for (const m of added) {
      // 子集断言：只比这九个字段，实例还有 id/name/hp 等正常字段
      expect(m).toMatchObject(EXPECTED_SUBSET);
      // 逐字段再钉一次，失败时能直接看出是哪个字段漏拷
      expect(m.speedFt).toBe(40);
      expect(m.attacksPerTurn).toBe(2);
      expect(m.reachFt).toBe(10);
      expect(m.size).toBe(2);
      expect(m.initiativeBonus).toBe(3);
      expect(m.resistances).toEqual(['fire', 'cold']);
      expect(m.immunities).toEqual(['poison']);
      expect(m.vulnerabilities).toEqual(['radiant']);
      expect(m.ranged).toEqual({ normalFt: 80, longFt: 320 });
      // 拷完的实例必须过 schema 校验（不是把卡上乱七八糟的东西塞进来）
      expect(MonsterSchema.safeParse(m).success).toBe(true);
    }
  });

  it('卡上没有这些字段时，实例上也没有（not.toHaveProperty 回归钉）', async () => {
    // GOBLIN_INPUT 只有老字段，等价于改造前建出来的卡
    const saved = await saveMonsterCard(layout, GOBLIN_INPUT);
    if (!saved.ok) throw new Error('建卡失败');
    const { added } = spawnMonsters(saved.card, 2, undefined);
    expect(added).toHaveLength(2);
    for (const m of added) {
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
        expect(m).not.toHaveProperty(key);
      }
    }
  });

  it('整对象展开的反面证据：实例上没有卡专用字段（hpExpr/source/createdAt 不该泄漏）', async () => {
    const saved = await saveMonsterCard(layout, FULL_CARD_INPUT);
    if (!saved.ok) throw new Error('建卡失败');
    const { added } = spawnMonsters(saved.card, 1, undefined);
    const m = added[0]!;
    for (const key of ['hpExpr', 'source', 'createdAt'] as const) {
      expect(m).not.toHaveProperty(key);
    }
    // 卡的 id 只以 cardId 形式出现在实例上，不覆盖实例 id
    expect(m.cardId).toBe(saved.card.id);
    expect(m.id).not.toBe(saved.card.id);
  });

  it('只有部分字段的卡：给了的拷过去，没给的仍不出现（逐字段独立）', async () => {
    const saved = await saveMonsterCard(layout, {
      ...GOBLIN_INPUT,
      speedFt: 60,
      initiativeBonus: -1,
    });
    if (!saved.ok) throw new Error('建卡失败');
    const { added } = spawnMonsters(saved.card, 1, undefined);
    const m = added[0]!;
    expect(m.speedFt).toBe(60);
    expect(m.initiativeBonus).toBe(-1);
    expect(m).not.toHaveProperty('ranged');
    expect(m).not.toHaveProperty('resistances');
  });
});
