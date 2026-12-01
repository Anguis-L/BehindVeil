import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDataLayout } from '../../adapters/storage/layout.js';
import { readAssetManifest, resolveAssetFile } from '../../domain/module/assets.js';
import { listModules, loadModule } from '../../domain/module/library.js';

/**
 * 《凡达林的失落矿坑》模组包的落地校验。
 *
 * 这是「第一个实际可玩的 D&D 模组」的验收测试：不构造临时夹具，
 * 直接读仓库自带的 `examples/modules/lost-mine-of-phandelver-5e`——
 * 因为它同时是「一键装载内置示例剧本」的源目录，必须一直保持可装载。
 */

// 用与 library.ts 的 findSampleModulesDir 相同的上溯策略定位仓库根，
// 避免写死层级（dist 与 src 两种运行位置都能命中）。
const EXAMPLES = ((): string => {
  let dir = import.meta.dirname;
  for (let i = 0; i < 8; i += 1) {
    const candidate = join(dir, 'examples', 'modules');
    if (existsSync(candidate)) return join(dir, 'examples');
    dir = join(dir, '..');
  }
  return join(import.meta.dirname, '..', '..', '..', '..', '..', 'examples');
})();
const MODULE_ID = 'lost-mine-of-phandelver-5e';

describe('LMoP 模组包（examples/modules/lost-mine-of-phandelver-5e）', () => {
  it('模组目录存在且四件套齐全', () => {
    const dir = join(EXAMPLES, 'modules', MODULE_ID);
    expect(existsSync(dir)).toBe(true);
    for (const f of ['manifest.json', 'kp-card.json', 'worldbook.json', 'init-state.json']) {
      expect(existsSync(join(dir, f)), `${f} 缺失`).toBe(true);
    }
  });

  it('素材目录含地图与角色卡', () => {
    const assets = join(EXAMPLES, 'modules', MODULE_ID, 'assets');
    expect(existsSync(join(assets, 'assets.json'))).toBe(true);
    expect(existsSync(join(assets, 'maps'))).toBe(true);
    expect(existsSync(join(assets, 'characters'))).toBe(true);
  });

  it('素材索引结构合法', async () => {
    // 直接读文件校验结构（不依赖 modulesDir 布局）
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(
      join(EXAMPLES, 'modules', MODULE_ID, 'assets', 'assets.json'),
      'utf8',
    );
    const parsed = JSON.parse(raw) as {
      groups: Array<{ id: string; kind: string; items: Array<Record<string, unknown>> }>;
    };
    expect(Array.isArray(parsed.groups)).toBe(true);
    const maps = parsed.groups.find((g) => g.kind === 'map');
    const chars = parsed.groups.find((g) => g.kind === 'character');
    expect(maps?.items.length, '地图应为 7 张').toBe(7);
    expect(chars?.items.length, '预生成角色应为 5 个').toBe(5);
    // 每张地图都要有 DM 与玩家两版
    for (const item of maps?.items ?? []) {
      expect(typeof item['dm'], `${String(item['id'])} 缺 dm`).toBe('string');
      expect(typeof item['player'], `${String(item['id'])} 缺 player`).toBe('string');
    }
    // 每个角色两页
    for (const item of chars?.items ?? []) {
      expect((item['pages'] as string[]).length, `${String(item['id'])} 页数`).toBe(2);
    }
  });

  it('素材索引引用的文件全部真实存在', async () => {
    const { readFile } = await import('node:fs/promises');
    const assets = join(EXAMPLES, 'modules', MODULE_ID, 'assets');
    const raw = await readFile(join(assets, 'assets.json'), 'utf8');
    const parsed = JSON.parse(raw) as {
      groups: Array<{ items: Array<Record<string, unknown>> }>;
    };
    const missing: string[] = [];
    for (const g of parsed.groups) {
      for (const item of g.items) {
        const rels: string[] = [];
        if (typeof item['dm'] === 'string') rels.push(item['dm']);
        if (typeof item['player'] === 'string') rels.push(item['player']);
        if (Array.isArray(item['pages'])) rels.push(...(item['pages'] as string[]));
        for (const rel of rels) {
          if (!existsSync(join(assets, rel))) missing.push(rel);
        }
      }
    }
    expect(missing, `缺失素材: ${missing.join(', ')}`).toEqual([]);
  });

  it('世界书含四幕关键条目与机制提示', async () => {
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(join(EXAMPLES, 'modules', MODULE_ID, 'worldbook.json'), 'utf8');
    const book = JSON.parse(raw) as {
      entries: Array<{ content: string; extensions?: { kpOnly?: boolean } }>;
    };
    const all = book.entries.map((e) => e.content).join('\n');
    for (const kw of ['鸦爪巢穴', '红标帮', '鸦爪堡', '潮音洞穴', '内兹纳', '检定', '升级']) {
      expect(all.includes(kw), `世界书缺 ${kw}`).toBe(true);
    }
    const kpOnly = book.entries.filter((e) => e.extensions?.kpOnly === true).length;
    expect(kpOnly, 'kpOnly 条目（不在玩家可见输出里泄露真相）').toBeGreaterThan(0);
  });

  /**
   * 世界书的**预算结构**（2026-10-31 修复的验收）。
   *
   * 修的是什么：`scan.ts:81` 里 kpOnly 条目是**恒命中**（不看关键词），所以每条 kpOnly
   * 都是「无论玩家说什么都要进 prompt」的固定成本。旧版 33 条里有 27 条 kpOnly，
   * 合计 6392 token，而默认预算是 2000 → S4 按 weight 装入后只有 7 条进得去，
   * **uid6 起的 27 条（玻璃手杖/黑蜘蛛/鸦爪堡/雷树镇/潮音洞穴/全部 NPC/升级/陷阱/
   * 野外表）永远进不了 prompt**。这不是「内容少」，是「内容被自己的结构挤掉了」。
   *
   * 所以这条测试钉的不是「kpOnly 越多越好」（旧断言 `>20` 恰恰把缺陷写成了规格），
   * 而是：恒命中成本必须给关键词/幕召回留出足够空间。
   */
  it('世界书预算结构：kpOnly 与 constant 是固定成本，必须给召回留空间', async () => {
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(join(EXAMPLES, 'modules', MODULE_ID, 'worldbook.json'), 'utf8');
    const book = JSON.parse(raw) as {
      entries: Array<{
        uid: number;
        content: string;
        constant: boolean;
        weight: number;
        order: number;
        extensions?: { kpOnly?: boolean; acts?: string[] };
      }>;
    };
    const entries = book.entries;

    /** 与 pipeline/tokenizer.ts 同一套启发式（CJK≈1 token/字，ASCII≈4 字符/token） */
    const tokens = (text: string): number => {
      let ascii = 0;
      let cjk = 0;
      let other = 0;
      for (const ch of text) {
        const cp = ch.codePointAt(0);
        if (cp === undefined) {
          other += 1;
          continue;
        }
        if (cp < 0x80) ascii += 1;
        else if (
          (cp >= 0x3000 && cp <= 0x303f) ||
          (cp >= 0x3040 && cp <= 0x30ff) ||
          (cp >= 0x3400 && cp <= 0x4dbf) ||
          (cp >= 0x4e00 && cp <= 0x9fff) ||
          (cp >= 0xac00 && cp <= 0xd7af) ||
          (cp >= 0xf900 && cp <= 0xfaff) ||
          (cp >= 0xff00 && cp <= 0xffef) ||
          cp >= 0x20000
        )
          cjk += 1;
        else other += 1;
      }
      return Math.ceil(ascii / 4) + cjk + other;
    };

    // ① 体量：80 条量级的模组才撑得起五幕（旧版 33 条）
    expect(entries.length, '世界书条目数应达 60–90 条量级').toBeGreaterThanOrEqual(60);

    // ② kpOnly 收敛：恒命中的真相条目必须少而精
    const kpOnly = entries.filter((e) => e.extensions?.kpOnly === true);
    expect(kpOnly.length, 'kpOnly ≤6（每条都是固定成本）').toBeLessThanOrEqual(6);

    // ③ constant 只留开场一条
    expect(entries.filter((e) => e.constant === true).length, 'constant 只留 1 条').toBe(1);

    // ④ 固定成本占默认预算（3000）的比例：留 40% 以上给召回
    const always = entries.filter((e) => e.constant === true || e.extensions?.kpOnly === true);
    const fixedTokens = always.reduce((sum, e) => sum + tokens(e.content), 0);
    expect(fixedTokens, '恒命中合计应 ≤ 默认预算的 60%').toBeLessThanOrEqual(1800);

    // ⑤ 直接模拟 S4：默认预算下至少要能装进 12 条（旧版只能装 7 条）
    const sorted = [...entries].sort((a, b) => b.weight - a.weight || a.order - b.order);
    let used = 0;
    let included = 0;
    for (const e of sorted) {
      const cost = tokens(e.content);
      if (used + cost <= 3000) {
        included += 1;
        used += cost;
      }
    }
    expect(included, '默认预算 3000 下应能装入 ≥12 条').toBeGreaterThanOrEqual(12);

    // ⑥ 大部分条目走关键词/幕召回，而不是靠恒命中
    const actBound = entries.filter((e) => (e.extensions?.acts?.length ?? 0) > 0);
    expect(actBound.length, '带 acts 的条目应占多数（地点型靠幕召回）').toBeGreaterThanOrEqual(
      Math.floor(entries.length * 0.5),
    );
  });

  it('init-state 有开场场景与引导', async () => {
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(join(EXAMPLES, 'modules', MODULE_ID, 'init-state.json'), 'utf8');
    const st = JSON.parse(raw) as {
      scene: { name: string; publicDesc: string };
      facts: string[];
      opening: string;
    };
    expect(st.scene.name.length).toBeGreaterThan(0);
    expect(st.scene.publicDesc.length).toBeGreaterThan(0);
    expect(st.facts.length).toBeGreaterThanOrEqual(3);
    expect(st.opening.length).toBeGreaterThan(50);
  });

  it('KP 卡带 M14 叙事引导：四幕 + 节点 + 职责（缺少它 S1.5 就无从注入）', async () => {
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(join(EXAMPLES, 'modules', MODULE_ID, 'kp-card.json'), 'utf8');
    const card = JSON.parse(raw) as {
      data: { extensions?: { aidle?: { narrative?: unknown } } };
    };
    const narrative = card.data.extensions?.aidle?.narrative as
      { acts?: unknown[]; beats?: unknown[]; duties?: unknown[]; opening?: string } | undefined;
    expect(narrative, 'LMoP 卡应携带 extensions.aidle.narrative').toBeDefined();
    expect(narrative?.acts?.length, '四幕').toBe(4);
    // 门槛从 10 提到 20（2026-10-31）：13 个节点里「一条 beat 管一整个地城」，
    // 第三幕 3 条要覆盖阿加莎/老枭井/雷树镇 13 区/翼龙岩/鸦爪堡 14 区五个地点群，
    // 必然退化成念资料。现在 25 条（4/8/9/4），每个区域群有自己的节点。
    expect(
      narrative?.beats?.length ?? 0,
      '至少 20 个节点（旧版 13 条覆盖不到 67 个区域）',
    ).toBeGreaterThanOrEqual(20);
    expect(narrative?.duties?.length ?? 0).toBeGreaterThan(0);
    expect((narrative?.opening ?? '').length, '开场引导').toBeGreaterThan(50);
  });

  it('叙事引导能通过 NarrativeGuidanceSchema（beat.actId 引用必须有效）', async () => {
    const { readFile } = await import('node:fs/promises');
    const { NarrativeGuidanceSchema } = await import('@behindveil/shared');
    const raw = await readFile(join(EXAMPLES, 'modules', MODULE_ID, 'kp-card.json'), 'utf8');
    const card = JSON.parse(raw) as {
      data: { extensions?: { aidle?: { narrative?: unknown } } };
    };
    const parsed = NarrativeGuidanceSchema.safeParse(card.data.extensions?.aidle?.narrative);
    expect(
      parsed.success,
      parsed.success ? '' : parsed.error.issues.map((i) => i.message).join('; '),
    ).toBe(true);
  });

  // 下面两个用真实域层：把 examples/modules 复制到临时布局的 modulesDir 再校验，
  // 避免依赖仓库内 data/ 的实际状态（CI 上 data/ 可能不存在）。
  it('能被 loadModule 接受（复制到临时布局）', async () => {
    const { cp, mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const tmp = await mkdtemp(join(tmpdir(), 'bv-lmop-'));
    try {
      await cp(join(EXAMPLES, 'modules', MODULE_ID), join(tmp, 'modules', MODULE_ID), {
        recursive: true,
      });
      const tmpLayout = createDataLayout(tmp);
      expect(tmpLayout.modulesDir).toBeDefined();
      const loaded = await loadModule(tmpLayout, MODULE_ID);
      if (!loaded.ok) {
        throw new Error(`loadModule 失败 (${loaded.reason}): ${loaded.message}`);
      }
      expect(loaded.module.manifest.rulebook).toBe('dnd5e');
      expect(loaded.module.worldBook.entries.length).toBeGreaterThan(20);

      const list = await listModules(tmpLayout);
      expect(list.map((m) => m.id)).toContain(MODULE_ID);

      const man = await readAssetManifest(tmpLayout, MODULE_ID);
      expect(man.ok).toBe(true);

      // 素材路径可解析 + 穿越被拒
      const okRes = await resolveAssetFile(tmpLayout, MODULE_ID, 'maps/Phandalin.webp');
      expect(okRes.ok).toBe(true);
      for (const evil of ['../manifest.json', '../../package.json', '/etc/passwd']) {
        const bad = await resolveAssetFile(tmpLayout, MODULE_ID, evil);
        expect(bad.ok, `穿越应被拒: ${evil}`).toBe(false);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  // 仓库路径可定位（守卫上面所有用例的前提）
  it('examples/modules 可定位', () => {
    expect(existsSync(join(EXAMPLES, 'modules'))).toBe(true);
  });
});
