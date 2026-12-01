import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SETTLED_BY_RESOLUTION } from '../../packages/server/src/domain/combat/spell-effects.js';

/**
 * P1-12：**「引擎会结算哪些法术」的判据必须与网关实际分支一致**。
 *
 * ## 为什么这条守卫存在
 * 分类判据原来错在「**用「在不在某张表里」当结论**」✗ ——
 * 于是 168 条规则上有数值的法术被判成「引擎不产生数值」，
 * 而其中大部分**网关刚刚正确掷骰落了血** ⇒ 同一屏一边落血一边说引擎不管数值 ✗。
 *
 * ⇒ 判据改成**数据字段**（`resolution` + `damage`）之后，必须有一条守卫回答：
 * **「这个集合凭什么等于网关真的会走的分支？」** ✓
 * —— 靠的不是注释，是**把网关源码里那三个分支真的抠出来对一遍** ✓。
 *
 * 手法：扫 `socket.ts` 里 `handleCombatCast` 对 `targetResolution` 的分支
 * （`attack` / `save` / `auto` 三个「`!== undefined`」），断言它们与
 * `SETTLED_BY_RESOLUTION` **逐一对应**。将来有人加第四种 `resolution`、
 * 或删掉一个分支，这里先红 ✓。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

interface SpellRow {
  id?: string;
  resolution?: string;
}

async function mechanicsRows(): Promise<SpellRow[]> {
  const raw = await readFile(path.join(ROOT, 'examples/dnd2024/spells/mechanics.json'), 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  return (
    Array.isArray(parsed) ? parsed : ((parsed as { spells?: unknown[] }).spells ?? [])
  ) as SpellRow[];
}

describe('P1-12 法术分类判据与网关分支一致', () => {
  it('`SETTLED_BY_RESOLUTION` = 网关 `handleCombatCast` 实际处理的那三种', async () => {
    const src = await readFile(path.join(ROOT, 'packages/server/src/gateway/socket.ts'), 'utf8');

    // 网关对每个目标结算时读的三个字段（`targetResolution.<kind> !== undefined`）
    const handled = ['attack', 'save', 'auto'].filter((kind) =>
      new RegExp(`targetResolution\\.${kind} !== undefined`).test(src),
    );
    expect(
      handled.slice().sort(),
      '网关实际处理的分支变了 ⇒ 请同步 SETTLED_BY_RESOLUTION（它不是名单，是网关的事实快照）',
    ).toEqual([...SETTLED_BY_RESOLUTION].sort());
  });

  it('`mechanics.json` 的 `resolution` 取值不许超出「网关会处理」+「utility」', async () => {
    const rows = await mechanicsRows();
    const kinds = [...new Set(rows.map((s) => s.resolution ?? '(缺)'))].sort();
    // 多出任何一种都意味着判据会把它归成叙述性（静默丢掉它的数值）⇒ 必须显式处理
    expect(kinds).toEqual([...SETTLED_BY_RESOLUTION, 'utility'].sort());
  });
});
