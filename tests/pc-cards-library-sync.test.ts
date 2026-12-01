import { cp, mkdtemp, rm } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { CharacterCardV3Schema, readCardExtensions } from '@behindveil/shared';

/**
 * 卡库导出同步（M25 / P1-7 续，(i) 的守卫）。
 *
 * ## 背景
 * 仓库有**两本卡库**：`examples/pc-cards/`（PC 卡库，`PcCardSchema`）与 `data/cards/`
 * （卡库，chara_card_v3；界面「选择玩家卡 / 用卡声明」只认这一本）。LMoP 的 5 张起始角色
 * 一开始只落在 PC 卡库里 → **服务端能用、界面选不到**。修法是把前者**导出**成后者，
 * 由 `scripts/export-pc-cards-to-library.mjs` 生成。
 *
 * ## 这个用例守什么
 * **不许手写第二份**：`data/cards/` 里那些从 PC 卡导出的文件，必须与「现算结果逐字节一致」。
 * 于是——改了 `examples/pc-cards/` 却忘了重跑导出脚本 → **这里红**，而不是等玩家在界面上
 * 装载到一份过期数值。
 *
 * 注意：`data/cards/` 里也允许有**手工维护**的卡（例如既有的 `preset-wizard-l5.json`），
 * 它们不由本脚本生成，也不在本用例的断言范围内。
 *
 * 与 tests/ 其他文件同口径：从**构建产物**取服务端模块，需先 `pnpm build`。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_DIST = path.join(ROOT, 'packages/server/dist');
const PC_CARDS_DIR = path.join(ROOT, 'examples', 'pc-cards');
/** 种子目录（入库）与运行目录（`data/` 整体 gitignore、界面读它）——两处都要同步 */
const SEED_DIR = path.join(ROOT, 'examples', 'cards');
const LIBRARY_DIR = path.join(ROOT, 'data', 'cards');

const { libraryCardText, pcCardFiles } = (await import(
  pathToFileURL(path.join(ROOT, 'scripts/export-pc-cards-to-library.mjs')).href
)) as {
  libraryCardText(pcCard: unknown, targetFile?: string): Promise<string>;
  pcCardFiles(): Promise<string[]>;
};

/** 真卡库装载器（界面读的那本）：`GET /cards` → `listCards`；`PUT … {cardId}` → `readCard` */
const { listCards, readCard } = (await import(
  pathToFileURL(path.join(SERVER_DIST, 'domain/character/library.js')).href
)) as {
  listCards(
    layout: unknown,
  ): Promise<
    Array<{ entry: { id: string; kind: string; rulebook: string | null }; card: unknown }>
  >;
  readCard(layout: unknown, cardId: string): Promise<{ card: unknown } | null>;
};
const { createDataLayout } = (await import(
  pathToFileURL(path.join(SERVER_DIST, 'adapters/storage/layout.js')).href
)) as { createDataLayout(root: string): unknown };

const temps: string[] = [];
afterAll(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('卡库导出与 PC 卡库同步', () => {
  it('「选择玩家卡」能看到这 5 张 LMoP 起始角色（导出文件存在且形状是玩家卡）', async () => {
    const files = await pcCardFiles();
    const pregens = files.filter((f) => f.startsWith('lmop-pregen-'));
    expect(pregens.length).toBe(5);

    for (const file of pregens) {
      // 读种子目录：那是**入库**的那份（运行目录那份由下面「逐字节一致」用例守）
      const raw = readFileSync(path.join(SEED_DIR, file), 'utf8');
      const card = JSON.parse(raw) as unknown;
      const parsed = CharacterCardV3Schema.safeParse(card);
      expect(parsed.success, `${file} 不是合法 chara_card_v3`).toBe(true);
      // 带 pcSheet 才会被认成 kind='pc'（界面「选择玩家卡」只列这一种）
      const ext = readCardExtensions(card);
      expect(ext.pcSheet, `${file} 没有 pcSheet → 界面上会被当成 KP 卡`).not.toBeNull();
    }
  });

  it('每张 PC 卡都有一份**逐字节一致**的卡库导出（改了 PC 卡没重跑脚本 → 红）', async () => {
    const files = await pcCardFiles();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const pcCard = JSON.parse(readFileSync(path.join(PC_CARDS_DIR, file), 'utf8'));
      const want = await libraryCardText(pcCard, path.join(SEED_DIR, file));
      // 两处都要一致：种子目录（入库、随仓库分发）与运行目录（界面读它）
      for (const [where, dir] of [
        ['examples/cards', SEED_DIR],
        ['data/cards', LIBRARY_DIR],
      ] as const) {
        let got: string | null = null;
        try {
          got = readFileSync(path.join(dir, file), 'utf8');
        } catch {
          got = null;
        }
        expect(
          got,
          `${file} 在 ${where} 里缺失或与 PC 卡不同步（跑 scripts/export-pc-cards-to-library.mjs）`,
        ).toBe(want);
      }
    }
  });

  it('导出卡的 pcSheet 与 PC 卡里的 sheet **逐字段相同**（转换不加工内容）', async () => {
    const files = await pcCardFiles();
    for (const file of files) {
      const pcCard = JSON.parse(readFileSync(path.join(PC_CARDS_DIR, file), 'utf8')) as {
        sheet: unknown;
      };
      const card = JSON.parse(readFileSync(path.join(SEED_DIR, file), 'utf8')) as unknown;
      expect(readCardExtensions(card).pcSheet, file).toEqual(pcCard.sheet);
    }
  });

  it('种子目录与运行目录里都有这批卡（少一处就是「部署后会选不到」）', async () => {
    const files = await pcCardFiles();
    const seedNames = readdirSync(SEED_DIR);
    const libNames = readdirSync(LIBRARY_DIR);
    for (const file of files) {
      expect(seedNames, `${file} 没进种子目录`).toContain(file);
      expect(libNames, `${file} 没进运行目录`).toContain(file);
    }
  });

  it('真卡库装载器把它们列成**玩家卡**，且 readCard 能取到 pcSheet（= 用卡声明那一步）', async () => {
    // 用真装载器 + 临时 data 目录：不依赖浏览器，也不需要起网关
    const dataDir = await mkdtemp(path.join(tmpdir(), 'bv-cards-'));
    temps.push(dataDir);
    await cp(SEED_DIR, path.join(dataDir, 'cards'), { recursive: true });
    const layout = createDataLayout(dataDir);

    const cards = await listCards(layout);
    const pregens = cards.filter((c) => c.entry.id.startsWith('lmop-pregen-'));
    expect(pregens).toHaveLength(5);
    // kind='pc' 才会出现在界面「选择玩家卡」里（否则被当成 KP 卡）
    for (const c of pregens) {
      expect(c.entry.kind, `${c.entry.id} 不是玩家卡`).toBe('pc');
      expect(c.entry.rulebook, `${c.entry.id} 规则书`).toBe('dnd5e');
    }

    // 「用卡声明」= readCard(cardId) → readCardExtensions().pcSheet
    const found = await readCard(layout, 'lmop-pregen-dwarf-cleric-soldier.json');
    expect(found).not.toBeNull();
    const sheet = readCardExtensions(found!.card).pcSheet as { classId?: string } | null;
    expect(sheet?.classId).toBe('cleric');
  });
});
