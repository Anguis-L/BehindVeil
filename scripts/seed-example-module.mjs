#!/usr/bin/env node
/**
 * 开箱即跑种子脚本（T-M9-01 / M25 P2-23）：把**示例模组**与**角色卡库**一次装好，
 * 让自托管部署「跑完这一条命令 → 界面里真的能开团」。
 *
 * 用法：
 *   node scripts/seed-example-module.mjs [--data-dir <路径>] [--force]
 *   （package.json 里也给了入口：`pnpm seed`）
 *   --data-dir  指定运行时数据根目录（默认 <仓库根>/data；发布包部署后即默认值）
 *   --force     模组目录已存在时覆盖（默认跳过，不动用户已改过的内容）
 *
 * ## 它做两件事（**第二件是 P2-23 补上的**）
 * 1. **示例模组**：`examples/modules/<name>` → `<data>/modules/<name>`（**整棵目录树**）。
 *    ⇒ **模组自带的 `monster-cards/` 跟着进去**（LMoP 那 28 张就是这条路），
 *    服务端再经 `domain/monster/library.ts` 的 `moduleCardsDir` 读它。
 * 2. **角色卡库**：调 `export-pc-cards-to-library.mjs` 把 `examples/pc-cards/` 导出到
 *    `examples/cards/`（种子目录）与 `<data>/cards/`（界面读的运行目录）——
 *    界面「选择玩家卡 / 用卡声明」只认这一本。
 *
 * ⚠️ P2-23 之前这里**只做第 1 件**，于是「开箱即跑」只成立一半：**模组进去了、卡库没进去**，
 * 而**没有任何一处会告诉用户「还要再跑一个脚本」**（那句话只写在导出脚本的注释里）。
 * 现在两件事同一条命令覆盖 ✓。
 *
 * ## 幂等
 * - 模组：目标已存在且无 `--force` → 跳过（提示）；
 * - 卡库：内容一致 → 不写盘（提示 `ok`），**只补缺/更新种子集合里的那些文件名**，
 *   `<data>/cards/` 里**用户自建的其他文件绝不动**。
 * 退出码 0 表示全部就位。
 */
import { access, cp, mkdir, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportPcCardsToLibrary } from './export-pc-cards-to-library.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const examplesDir = join(repoRoot, 'examples', 'modules');

const args = process.argv.slice(2);
const dataDirFlag = args.indexOf('--data-dir');
const dataRoot = resolve(
  dataDirFlag !== -1 ? (args[dataDirFlag + 1] ?? '') : join(repoRoot, 'data'),
);
const force = args.includes('--force');

const modulesDir = join(dataRoot, 'modules');
await mkdir(modulesDir, { recursive: true });

const names = (await readdir(examplesDir)).filter((n) => !n.startsWith('.'));
let seeded = 0;
let skipped = 0;
for (const name of names) {
  const dest = join(modulesDir, name);
  const exists = await access(dest)
    .then(() => true)
    .catch(() => false);
  if (exists && !force) {
    console.warn(`[seed] 跳过（已存在）：${name}`);
    skipped += 1;
    continue;
  }
  // 整树拷贝 ⇒ 模组包里的 monster-cards/ 一并落盘（服务端按目录约定读取）
  await cp(join(examplesDir, name), dest, { recursive: true, force: true });
  console.warn(`[seed] 已就位：${name} → ${dest}`);
  seeded += 1;
}

/**
 * 角色卡库（P2-23）：**调用唯一的生成器**，不在这里重写转换逻辑
 * —— `data/cards/` 只能由 `export-pc-cards-to-library.mjs` 生成（它的头部写着这条铁律，
 * 且 `tests/pc-cards-library-sync.test.ts` 会核对逐字节一致）。
 * 这里只把「什么时候跑」接进来：**开箱即跑少一步**。
 */
let cardCount = 0;
try {
  const cards = await exportPcCardsToLibrary({
    dataDir: dataRoot,
    log: (msg) => console.warn(`[seed] ${msg}`),
  });
  cardCount = cards.files;
} catch (err) {
  console.error(`[seed] 角色卡库导出失败：${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}

console.warn(
  `[seed] 完成：${seeded} 个模组复制，${skipped} 个跳过（共 ${names.length} 个示例模组）；` +
    `角色卡库 ${cardCount} 张 → ${join(dataRoot, 'cards')}`,
);
console.warn('[seed] 现在可以起服务：界面里能选模组开团，也能用「选择玩家卡」一键声明预生成角色。');
