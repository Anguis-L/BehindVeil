#!/usr/bin/env node
/**
 * 把 `examples/pc-cards/` 的 PC 卡导出成**卡库卡**（`data/cards/`），供界面「用卡声明」一键装载。
 *
 * ## 为什么需要这个脚本
 * 仓库里有**两本卡库**，长得不一样：
 * - `examples/pc-cards/` + `data/pc-cards/`：**PC 卡库**（`PcCardSchema`：`{id,name,sheet,createdAt,updatedAt}`），
 *   由 `/pc-cards` 暴露给管理面；
 * - `data/cards/`：**卡库**（chara_card_v3，玩家卡靠 `extensions.aidle.pcSheet` 被认成 `kind:'pc'`），
 *   界面上的「选择玩家卡 / 用卡声明」只认这一本。
 *
 * 于是「PC 卡库里有卡、界面上选不到」——这个脚本把前者导出成后者。
 *
 * ## 铁律：**不许手写第二份**
 * `data/cards/` 下的这些文件**只能由本脚本生成**：卡面数值的真源是 `examples/pc-cards/`，
 * 这里只做形状转换（`toLibraryCard`）。手写一份就是「同一张卡两处真源」——
 * 改了一边忘了另一边，界面上就会装载到过期数值。
 * `tests/pc-cards-library-sync.test.ts` 会核对「`data/cards/` 与现算结果逐字节一致」，
 * 改了 PC 卡而没重跑本脚本 → **红灯**。
 *
 * 用法：
 * - `node scripts/export-pc-cards-to-library.mjs`          导出（写盘；同名覆盖）
 * - `node scripts/export-pc-cards-to-library.mjs --check`  只校验是否同步（不写盘，不同步则退出码 1）
 *
 * ## 写到哪：**两处**（照仓库既有约定）
 * - `examples/cards/`：**种子目录**（入库、随仓库分发）；
 * - `data/cards/`：**运行目录**（`data/` 整体 gitignore，界面读的是它）。
 *
 * ## ⚠️ 给用户的一句话（**这条是写给用的人看的，不是给代码看的**）
 * **`data/cards/` 里的文件由本脚本生成**：**手改会在下一次 `pnpm seed` 时被覆盖**
 * （而且 `tests/pc-cards-library-sync.test.ts` 会因此变红）。
 * **想自定义一张卡 → 请「另存为一张新卡」**（新文件名），**不要修改这里的文件** ——
 * **本脚本只会写它自己产出的那些文件名，用户自建的其他文件一律不碰、不删。**
 *
 * 与 `examples/pc-cards/` ↔ `data/pc-cards/`、`examples/monster-cards/` ↔ `data/monster-cards/`
 * 同一套约定：`examples` 是源、`data` 是运行时，**两者逐字节相同**。
 * 新部署要「开箱即用」，跑一次本脚本（或把 `examples/cards/` 拷进 `data/cards/`）即可；
 * 将来若做成「一键装载示例卡」（像 `POST /modules/samples` 那样），把这条拷步接进去就行。
 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import prettier from 'prettier';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PC_CARDS_DIR = path.join(ROOT, 'examples', 'pc-cards');
/** 种子目录（入库）：与运行目录（`data/cards`，界面读它）两处都写，且逐字节一致 */
const SEED_DIR = path.join(ROOT, 'examples', 'cards');

/**
 * PC 卡（`PcCardSchema`）→ 卡库卡（chara_card_v3）。
 *
 * 只有**形状转换**，不产生任何新内容：`pcSheet` 原样搬过去，卡名/说明也从 PC 卡里取。
 * `data.description` 用 `sheet.occupation`——那里面本来就写着「非官方 + 身份 + 数值推导」，
 * 界面上展开这张卡就能看见，不必再编一段描述。
 */
export function toLibraryCard(pcCard) {
  const sheet = pcCard.sheet;
  return {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: pcCard.name,
      description: typeof sheet.occupation === 'string' ? sheet.occupation : '',
      scenario: `龙与地下城的失落矿坑（LMoP）起始角色：${sheet.playerName ?? ''}。身份照模组 assets.json，数值由本平台按 5e 2024 规则生成（非官方）。`,
      first_mes: '',
      mes_example: '',
      extensions: {
        aidle: {
          rulebook: sheet.rulebook,
          pcSheet: sheet,
        },
      },
    },
  };
}

/**
 * 落盘文本。
 *
 * **过 prettier**（用仓库自己的配置）：生成的文件也要满足 `format:check`，
 * 而「手工对齐 prettier 的 JSON 风格」是必输的仗（它会按宽度折叠小对象）。
 * 约定：磁盘上那份 = `await libraryCardText(pcCard)`，同步用例就按这条断言。
 */
export async function libraryCardText(pcCard, targetFile) {
  const json = JSON.stringify(toLibraryCard(pcCard));
  const config = (await prettier.resolveConfig(targetFile ?? ROOT)) ?? {};
  return prettier.format(json, { ...config, parser: 'json' });
}

/** 要导出的 PC 卡文件名（目录驱动：新增一张卡不用改这里） */
export async function pcCardFiles() {
  const names = await readdir(PC_CARDS_DIR).catch(() => []);
  return names.filter((n) => n.endsWith('.json')).sort();
}

/**
 * **可调用的导出入口**（P2-23）：把 PC 卡导出到**种子目录**与**指定的运行目录**。
 *
 * 为什么要有这个函数（而不是只有 CLI）：`scripts/seed-example-module.mjs` 要把它**接进「开箱即跑」那一条命令**里
 * —— 但**生成逻辑必须仍然只有这一处**（本文件头部那条铁律：`data/cards/` 只能由本脚本生成），
 * 所以 seed **import 调用**它，而不是另写一份转换、也不是 shell 里再调一次。
 *
 * @param {{ dataDir?: string, check?: boolean, log?: (msg: string) => void }} [opts]
 *   `dataDir` = 运行数据根目录（默认仓库 `data/`）；`check` = 只校验不写盘。
 * @returns 计数（`files` 源卡数 / `written` 实写盘数 / `synced` 已一致 / `drifted` 不同步数）
 */
export async function exportPcCardsToLibrary(opts = {}) {
  const dataDir = opts.dataDir ?? path.join(ROOT, 'data');
  const check = opts.check ?? false;
  const log = opts.log ?? console.log;
  const libraryDir = path.join(dataDir, 'cards');
  const files = await pcCardFiles();
  if (files.length === 0) {
    throw new Error(`没有找到任何 PC 卡：${PC_CARDS_DIR}`);
  }
  await mkdir(SEED_DIR, { recursive: true });
  await mkdir(libraryDir, { recursive: true });

  let written = 0;
  let synced = 0;
  let drifted = 0;
  for (const file of files) {
    const pcCard = JSON.parse(await readFile(path.join(PC_CARDS_DIR, file), 'utf8'));
    // 两处都要一致：种子目录（入库）与运行目录（界面读它）
    const targets = [path.join(SEED_DIR, file), path.join(libraryDir, file)];
    const want = await libraryCardText(pcCard, targets[0]);
    const currents = await Promise.all(targets.map((t) => readFile(t, 'utf8').catch(() => null)));
    if (currents.every((c) => c === want)) {
      log(`ok       ${file}`);
      synced += 1;
      continue;
    }
    if (check) {
      drifted += 1;
      log(`不同步   ${file}（改了 examples/pc-cards 就要重跑本脚本）`);
      continue;
    }
    // ⚠️ 只写**本脚本产出的这些文件名**：`data/cards/` 里用户自建的其他文件**不动**（P2-23 的「只补缺」）
    await Promise.all(targets.map((t) => writeFile(t, want, 'utf8')));
    log(`${currents.every((c) => c === null) ? '新增' : '更新'}     ${file}`);
    written += 1;
  }
  log(`种子目录：${SEED_DIR}`);
  log(`运行目录：${libraryDir}（共 ${files.length} 张）${check ? ' · 校验通过' : ''}`);
  return { files: files.length, written, synced, drifted, libraryDir };
}

async function main() {
  const check = process.argv.includes('--check');
  const dataDirFlag = process.argv.indexOf('--data-dir');
  const dataDir =
    dataDirFlag !== -1
      ? path.resolve(process.argv[dataDirFlag + 1] ?? '')
      : path.join(ROOT, 'data');
  const result = await exportPcCardsToLibrary({ dataDir, check });
  if (check && result.drifted > 0) {
    console.error(
      `\n${result.drifted} 张卡与 PC 卡库不同步——跑一次 node scripts/export-pc-cards-to-library.mjs`,
    );
    process.exitCode = 1;
  }
}

// 仅在被直接执行时跑 CLI（被 import 时只导出上面几个函数）
if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
