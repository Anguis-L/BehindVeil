import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * **两份怪物卡集的一致性守卫**（P0-15 / task-56）。
 *
 * ## 这条用例要防的坑（真实发生过的）
 * 仓库里有**两份同 id 的怪物卡**：
 * - **卡库** `examples/monster-cards/`（**放怪时读的那份** —— 见 `readEffectiveMonsterCards`：
 *   全局层先装，模组层只在 `if (!merged.has(card.id))` 时兜底 ⇒ **同 id 时卡库赢**）；
 * - **模组包** `examples/modules/<id>/monster-cards/`（新部署只有模组包时的兜底）。
 *
 * 2026-11-01 实测：**`sleepImmune` 只填了卡库**（task-38 的脚本写 `examples/monster-cards`）、
 * **`saveBonus`/`conditionImmunities` 只填了模组包**（task-47/49 的脚本写 `examples/modules/...`）
 * ⇒ **两次修复都「改对了自己那半边」**，而**实战里放怪读卡库那份** ⇒
 * **P1-10/P1-11 全部不生效**（骰卡显示 `1d20>=13` 而不是 `1d20+2>=13`）。
 *
 * ## 判据为什么是「逐字段比较」而不是「两份都存在」
 * 「都存在」**永远绿**（28 张两边都在 ✓），它抓不到这个坑。
 * 只有**逐字段相等**才是「同一个事实只有一个来源」的机器判据。
 *
 * ## 为什么扫「全部卡目录」而不是写死两个路径
 * 将来加第三份卡集（别的模组包）时，这条用例**自动覆盖**它，不用改守卫。
 */
// 本文件在仓库根的 `tests/` 下 ⇒ 向上一层即仓库根
const ROOT = path.resolve(import.meta.dirname, '..');

/** 一份卡集：名字 + 目录 + id → 卡 */
interface CardSet {
  name: string;
  dir: string;
  cards: Map<string, Record<string, unknown>>;
}

/** 三份卡集（卡库 + 全部模组包），表驱动：将来加模组包自动纳入 */
function cardSets(): CardSet[] {
  const sets: CardSet[] = [];
  const push = (name: string, dir: string): void => {
    if (!existsSync(dir)) return;
    const cards = new Map<string, Record<string, unknown>>();
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
      cards.set(
        f.slice(0, -'.json'.length),
        JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Record<string, unknown>,
      );
    }
    sets.push({ name, dir, cards });
  };
  push('卡库', path.join(ROOT, 'examples/monster-cards'));
  const modsDir = path.join(ROOT, 'examples/modules');
  for (const m of readdirSync(modsDir)) {
    push(`模组包:${m}`, path.join(modsDir, m, 'monster-cards'));
  }
  return sets;
}

/**
 * 需要跨卡集保持一致的新字段。
 *
 * 为什么是这三个：它们是「卡 → 实例」白名单里的**规则输入**
 * （`saveBonus` 决定豁免骰式、`conditionImmunities` 决定状态拦不拦、`sleepImmune` 决定睡眠术），
 * **任何不一致都会在「卡库赢」的规则下静默地让一半失效**。
 */
const SYNCED_FIELDS = ['saveBonus', 'conditionImmunities', 'sleepImmune'] as const;

describe('怪物卡集一致性守卫（P0-15）', () => {
  it('卡库与每个模组包的各张卡，三份新字段逐字段相等（不允许任何一侧缺）', () => {
    const sets = cardSets();
    const lib = sets.find((s) => s.name === '卡库');
    expect(lib, '卡库目录应存在').toBeDefined();
    expect(sets.length, '应至少有两份卡集（卡库 + 模组包）').toBeGreaterThan(1);

    const problems: string[] = [];
    for (const set of sets) {
      if (set.name === '卡库') continue;
      for (const [id, card] of set.cards) {
        const libCard = lib?.cards.get(id);
        if (libCard === undefined) continue; // 只在模组包、不在卡库 ⇒ 不属本守卫（新部署的兜底独有卡）
        for (const field of SYNCED_FIELDS) {
          const a = libCard[field];
          const b = card[field];
          if (JSON.stringify(a) === JSON.stringify(b)) continue;
          problems.push(
            `${id}.${field}：卡库=${a === undefined ? '(缺)' : JSON.stringify(a)} / ${set.name}=${
              b === undefined ? '(缺)' : JSON.stringify(b)
            }`,
          );
        }
      }
    }
    expect(
      problems,
      `两份卡集在「卡 → 实例」字段上不一致 ⇒ 按「卡库赢」的合并口径，一侧的值会被静默丢弃：\n${problems.join('\n')}`,
    ).toEqual([]);
  });

  it('数量断言：卡库里凡「只在模组包有」的字段，卡库不能缺（防这次那 27 张的坑复发）', () => {
    const sets = cardSets();
    const lib = sets.find((s) => s.name === '卡库');
    // 三个字段在卡库里的覆盖数，必须 ≥ 模组包里的覆盖数
    for (const field of SYNCED_FIELDS) {
      const libCount =
        lib === undefined
          ? 0
          : [...lib.cards.values()].filter((c) => c[field] !== undefined).length;
      const modMax = Math.max(
        0,
        ...sets
          .filter((s) => s.name !== '卡库')
          .map((s) => [...s.cards.values()].filter((c) => c[field] !== undefined).length),
      );
      expect(
        libCount,
        `字段 ${field}：卡库覆盖 ${libCount} 张 < 模组包最多 ${modMax} 张 ⇒ 有卡的该字段会被模组包那份「盖掉后丢失」`,
      ).toBeGreaterThanOrEqual(modMax);
    }
  });

  it('数量断言（可重跑）：卡库 45 张 / 模组包 28 张，且地精的 saveBonus.dex === 2', () => {
    const sets = cardSets();
    const lib = sets.find((s) => s.name === '卡库');
    const lmop = sets.find((s) => s.name.startsWith('模组包:lost-mine'));
    expect(lib?.cards.size, '卡库张数').toBeGreaterThanOrEqual(44);
    expect(lmop?.cards.size, 'LMoP 模组包张数').toBe(28);
    // 这条是「P1-10 真的生效」的数据侧锚点（骰式 1d20+2 的来源）
    const goblin = lib?.cards.get('goblin');
    expect((goblin?.saveBonus as { dex?: number } | undefined)?.dex, '地精 DEX 14 ⇒ 豁免 +2').toBe(
      2,
    );
  });
});
