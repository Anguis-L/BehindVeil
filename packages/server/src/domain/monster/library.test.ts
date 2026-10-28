import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
