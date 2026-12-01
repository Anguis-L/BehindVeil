import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MonsterCardSchema } from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../../adapters/storage/layout.js';
import { createCsprngRandom } from '../dice/random.js';
import {
  findEffectiveMonsterCard,
  listMonsterCards,
  readEffectiveMonsterCards,
  spawnMonsters,
} from './library.js';

/**
 * 模组自带怪物卡：**全新部署**（全局卡库为空、只有一份模组包）的有效视图（M25 / P2-5）。
 *
 * 这修的是什么：`data/` 在 `.gitignore` 里（运行期卡库不入库），而模组包从来不带怪物卡 →
 * 别人 clone 下来装好 LMoP，Host 打开战术地图看到「卡库还没有怪物卡片」，
 * 第一幕的地精 / 第三幕的毒牙 / 第四幕的全部遭遇都开不了。
 *
 * ⚠️ 本文件的布局**刻意不是** `data/`（本机那 44 张历轮攒的卡）：每个用例都用
 * `mkdtempSync` + 只放模组包的临时目录，否则测出来的正是「本机恰好有卡」的假象。
 */

const ROOT = process.cwd();
const MODULE_DIR = 'lost-mine-of-phandelver-5e';
const MODULE_SRC = join(ROOT, 'examples', 'modules', MODULE_DIR);

/** 全新部署：全局卡库为空，只放一份模组包 */
function freshLayout(): DataLayout {
  const root = mkdtempSync(join(tmpdir(), 'bv-fresh-deploy-'));
  temps.push(root); // 只记我们建的临时根：清理绝不删到系统 Temp
  const layout = createDataLayout(root);
  mkdirSync(layout.modulesDir, { recursive: true });
  cpSync(MODULE_SRC, join(layout.modulesDir, MODULE_DIR), { recursive: true });
  return layout;
}

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

function makeFresh(): DataLayout {
  return freshLayout();
}

describe('全新部署：模组自带的怪物卡让卡库非空（P2-5）', () => {
  it('全局卡库确实为空（否则这条测试没有意义）', async () => {
    const layout = makeFresh();
    expect(await listMonsterCards(layout)).toEqual([]);
    expect(existsSync(layout.monsterCardsDir)).toBe(false);
  });

  it('有效视图非空，且含 LMoP 剧情关键怪（地精 / 毒牙）', async () => {
    const layout = makeFresh();
    const cards = await readEffectiveMonsterCards(layout);
    const ids = cards.map((c) => c.id);
    expect(ids).toContain('goblin');
    expect(ids).toContain('young-green-dragon');
    // §4 的 28 种：模组包只带这些，不多不少
    expect(ids).toHaveLength(28);
  });

  it('模组卡与全局卡同 schema（能被 MonsterCardSchema 校验通过）', async () => {
    const layout = makeFresh();
    for (const card of await readEffectiveMonsterCards(layout)) {
      expect(MonsterCardSchema.safeParse(card).success, card.id).toBe(true);
    }
  });

  it('模组卡也带 type / actions（毒息要靠它，P2-2 的链路在模组层同样成立）', async () => {
    const layout = makeFresh();
    const dragon = await findEffectiveMonsterCard(layout, undefined, 'young-green-dragon');
    expect(dragon?.type).toBe('dragon');
    const breath = dragon?.actions?.find((a) => a.id === 'poison-breath');
    expect(breath?.breath).toBe(true);
    expect(breath?.damage?.expr).toBe('12d6');
  });

  it('放桌：模组自带的卡也能生成实例，且实例带 actions/type/damageType（copyCardFields 全套）', async () => {
    const layout = makeFresh();
    const card = await findEffectiveMonsterCard(layout, undefined, 'goblin');
    if (card === null) throw new Error('模组层没有地精卡');
    const { added, monsters } = spawnMonsters(card, 2, {}, createCsprngRandom());
    expect(added).toHaveLength(2);
    const first = monsters[added[0]!.id];
    expect(first?.type).toBe(card.type);
    expect(first?.actions).toEqual(card.actions);
    // damageType 是「卡上有 → 实例上必须读得到」的字段（抗性判定要用）
    expect(first?.damageType).toBe(card.damageType);
    expect(first?.cardId).toBe('goblin');
  });

  it('同一解析函数：列表里看得见的卡，findEffectiveMonsterCard 一定找得到', async () => {
    const layout = makeFresh();
    for (const card of await readEffectiveMonsterCards(layout)) {
      const found = await findEffectiveMonsterCard(layout, undefined, card.id);
      expect(found?.id, card.id).toBe(card.id);
    }
  });

  it('`?moduleRef=` 只做收窄：指向不存在的模组 → 只剩全局层（这里为空）', async () => {
    const layout = makeFresh();
    expect(await readEffectiveMonsterCards(layout, 'another-module')).toEqual([]);
    expect(await readEffectiveMonsterCards(layout, MODULE_DIR)).toHaveLength(28);
  });
});

describe('合并口径：可写层赢；模组层缺失/坏卡不抛错（P2-5）', () => {
  it('同 cardId → 全局卡库（可写层）覆盖模组层（Host 改过的卡不能被模组同步顶掉）', async () => {
    const layout = makeFresh();
    mkdirSync(layout.monsterCardsDir, { recursive: true });
    const fromModule = await findEffectiveMonsterCard(layout, undefined, 'goblin');
    if (fromModule === null) throw new Error('模组层没有地精卡');
    writeFileSync(
      join(layout.monsterCardsDir, 'goblin.json'),
      `${JSON.stringify({ ...fromModule, name: '我家桌上改过的地精' }, null, 2)}\n`,
      'utf8',
    );
    const merged = await readEffectiveMonsterCards(layout);
    expect(merged).toHaveLength(28); // 同 id 合并，不是变成 29
    expect(merged.find((c) => c.id === 'goblin')?.name).toBe('我家桌上改过的地精');
  });

  it('模组连目录都没有（可选目录）→ 不抛错，退回全局层', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bv-nomodule-'));
    temps.push(root);
    const layout = createDataLayout(root);
    await expect(readEffectiveMonsterCards(layout)).resolves.toEqual([]);
    await expect(findEffectiveMonsterCard(layout, undefined, 'goblin')).resolves.toBeNull();
  });

  it('模组里某张卡 JSON 坏 → 跳过那一张，其余照常（不拖垮整个卡库）', async () => {
    const layout = makeFresh();
    const dir = join(layout.modulesDir, MODULE_DIR, 'monster-cards');
    writeFileSync(join(dir, 'broken.json'), '{ 这不是 JSON', 'utf8');
    const cards = await readEffectiveMonsterCards(layout);
    expect(cards).toHaveLength(28); // 坏卡被跳过
    expect(cards.map((c) => c.id)).toContain('goblin');
  });
});
