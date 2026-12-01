import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SCHEMA_VERSION, type WorldBookEntry } from '@behindveil/shared';
import { createDataLayout } from '../../adapters/storage/layout.js';
import { readEffectiveWorldBook, readRoomWorldBook, writeRoomWorldBook } from './store.js';

/**
 * 世界书编辑器读写（v3 T-M11-06，FR-35）。
 *
 * 编辑器让服务端第一次握有世界书写路径，因此这里守住三件事：
 * ① roundtrip（写进去能原样读回来）；② 落盘是带版本信封的，且**手编的裸
 * `{entries}` 仍然读得进**（不能因为编辑器落地就把手编用户挡在门外）；
 * ③ D-08 不变——结构错误拒绝落盘，语义隐患只告警。
 */

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'bv-wb-store-'));
  dirs.push(dir);
  return dir;
}

/** 清理带超时竞速（沙箱 rm 会挂起，见 global-index.test.ts 同款说明） */
async function rmQuietly(dir: string): Promise<void> {
  await Promise.race([
    rm(dir, { recursive: true, force: true }).catch(() => undefined),
    new Promise((r) => setTimeout(r, 2_000)),
  ]);
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rmQuietly(dir);
});

/** 手编世界书是用户直接放文件：写测试夹具要自己建目录 */
async function writeFileAt(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
}

const entry: WorldBookEntry = {
  uid: 1,
  key: ['灯塔'],
  keysecondary: ['雾'],
  selectiveLogic: 0,
  content: '泊位边的长明灯。',
  position: 'before_char',
  order: 100,
  weight: 100,
  constant: false,
  disabled: false,
};

describe('世界书读写 roundtrip', () => {
  it('未写过世界书：读到空条目而不是报错（手编可选，D-08）', async () => {
    const dir = await tempDir();
    const layout = createDataLayout(dir);
    const result = await readRoomWorldBook(layout, 'r_1');
    expect(result.book.entries).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('写入后读回等价，落盘带 schemaVersion 信封（迁移管辖内）', async () => {
    const dir = await tempDir();
    const layout = createDataLayout(dir);

    const written = await writeRoomWorldBook(layout, 'r_1', { entries: [entry] });
    expect(written.warnings).toEqual([]);

    const raw = JSON.parse(await readFile(layout.worldbookFile('r_1'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(raw['schemaVersion']).toBe(SCHEMA_VERSION);
    expect(raw['entries']).toEqual([entry]);

    const read = await readRoomWorldBook(layout, 'r_1');
    expect(read.book.entries).toEqual([entry]);
  });

  it('手编的裸 {entries}（无版本字段）照样读得进——不强制先跑迁移', async () => {
    const dir = await tempDir();
    const layout = createDataLayout(dir);
    await writeFileAt(layout.worldbookFile('r_1'), JSON.stringify({ entries: [entry] }));

    const read = await readRoomWorldBook(layout, 'r_1');
    expect(read.book.entries).toEqual([entry]);
  });

  it('再次写入是覆盖而非追加（编辑器保存 = 全量替换）', async () => {
    const dir = await tempDir();
    const layout = createDataLayout(dir);
    await writeRoomWorldBook(layout, 'r_1', { entries: [entry, { ...entry, uid: 2 }] });
    await writeRoomWorldBook(layout, 'r_1', { entries: [entry] });

    const read = await readRoomWorldBook(layout, 'r_1');
    expect(read.book.entries).toHaveLength(1);
  });
});

describe('写入校验（D-08：结构拒绝，语义告警）', () => {
  it('uid 重复 → 拒绝落盘，且原文件不动', async () => {
    const dir = await tempDir();
    const layout = createDataLayout(dir);
    await writeRoomWorldBook(layout, 'r_1', { entries: [entry] });

    await expect(
      writeRoomWorldBook(layout, 'r_1', { entries: [entry, { ...entry, key: ['雾号'] }] }),
    ).rejects.toThrow(/uid 重复/);

    // 拒绝后磁盘内容仍是上一次保存的结果
    const read = await readRoomWorldBook(layout, 'r_1');
    expect(read.book.entries).toHaveLength(1);
  });

  it('at_depth 缺 depth → 拒绝落盘', async () => {
    const dir = await tempDir();
    const layout = createDataLayout(dir);
    await expect(
      writeRoomWorldBook(layout, 'r_1', {
        entries: [{ ...entry, position: 'at_depth', depth: undefined }],
      }),
    ).rejects.toThrow(/at_depth 必须提供 depth/);
  });

  it('非常驻且无关键词 → 放行但告警（扫描时永不命中，KP 自己判断）', async () => {
    const dir = await tempDir();
    const layout = createDataLayout(dir);
    const result = await writeRoomWorldBook(layout, 'r_1', {
      entries: [{ ...entry, key: [] }],
    });
    expect(result.warnings.join('\n')).toContain('永远不会命中');
  });

  it('读到的世界书结构不合法 → 载入时抛错（与 v1/v2 口径一致）', async () => {
    const dir = await tempDir();
    const layout = createDataLayout(dir);
    await writeFileAt(
      layout.worldbookFile('r_1'),
      JSON.stringify({ schemaVersion: SCHEMA_VERSION, entries: [{ uid: 1 }] }),
    );
    await expect(readRoomWorldBook(layout, 'r_1')).rejects.toThrow(/世界书校验未通过/);
  });
});

/**
 * 房间层 ∪ 模组层的合并视图（2026-10-31 修复）。
 *
 * 修的是什么：M11 把模组层定为「只读、要改就复制到房间层」，但管线 S3 只读
 * `data/rooms/<id>/worldbook.json`——**没有任何代码把模组自带的世界书送进 prompt**。
 * 实测 LMoP：S3 trace `entryCount: 0`，33 条世界书（含 27 条 kpOnly 模组真相）
 * 一条也进不了上下文；而「复制到房间层」是手工操作，没人点过就等于没有。
 */
describe('readEffectiveWorldBook（房间层 ∪ 模组层）', () => {
  /** 落一个最小可装载模组，带若干世界书条目 */
  async function seedModule(
    dir: string,
    moduleId: string,
    moduleEntries: WorldBookEntry[],
  ): Promise<void> {
    const modDir = join(dir, 'modules', moduleId);
    await mkdir(modDir, { recursive: true });
    await writeFile(
      join(modDir, 'manifest.json'),
      JSON.stringify({
        id: moduleId,
        name: '合并测试模组',
        version: '1.0.0',
        rulebook: 'dnd5e',
        apiVersion: '1',
        entry: {
          kpCard: 'kp-card.json',
          worldBook: 'worldbook.json',
          initState: 'init-state.json',
        },
      }),
      'utf8',
    );
    await writeFile(
      join(modDir, 'kp-card.json'),
      JSON.stringify({
        spec: 'chara_card_v3',
        data: {
          name: 'KP',
          description: '测试用守秘人',
          scenario: '',
          first_mes: '',
          mes_example: '',
          extensions: { aidle: { rulebook: 'dnd5e' } },
        },
      }),
      'utf8',
    );
    await writeFile(
      join(modDir, 'worldbook.json'),
      JSON.stringify({ entries: moduleEntries }),
      'utf8',
    );
    await writeFile(
      join(modDir, 'init-state.json'),
      JSON.stringify({ scene: { name: '', time: '', publicDesc: '' }, facts: [], opening: '' }),
      'utf8',
    );
  }

  it('房间层没有世界书时，模组层条目照样进管线（修前是空世界书）', async () => {
    const dir = await tempDir();
    const layout = createDataLayout(dir);
    await seedModule(dir, 'mod-x', [entry]);

    const result = await readEffectiveWorldBook(layout, 'r_1', 'mod-x');
    expect(result.book.entries.map((e) => e.uid)).toEqual([1]);
    expect(result.book.entries[0]?.content).toBe('泊位边的长明灯。');
  });

  it('同 uid 时房间层整条覆盖模组层（玩家改过的版本才是真相）', async () => {
    const dir = await tempDir();
    const layout = createDataLayout(dir);
    await seedModule(dir, 'mod-x', [entry]);
    await writeRoomWorldBook(layout, 'r_1', {
      entries: [{ ...entry, content: '房间层改过的版本。' }],
    });

    const result = await readEffectiveWorldBook(layout, 'r_1', 'mod-x');
    expect(result.book.entries).toHaveLength(1);
    expect(result.book.entries[0]?.content).toBe('房间层改过的版本。');
  });

  it('两层互不相同的条目全部保留，按 uid 升序', async () => {
    const dir = await tempDir();
    const layout = createDataLayout(dir);
    await seedModule(dir, 'mod-x', [entry, { ...entry, uid: 3, content: '模组条目 3' }]);
    await writeRoomWorldBook(layout, 'r_1', {
      entries: [{ ...entry, uid: 2, content: '房间条目 2' }],
    });

    const result = await readEffectiveWorldBook(layout, 'r_1', 'mod-x');
    expect(result.book.entries.map((e) => e.uid)).toEqual([1, 2, 3]);
  });

  it('模组不存在 / 装载失败 → 退回房间层，不抛错（世界书缺席不该让整轮失败）', async () => {
    const dir = await tempDir();
    const layout = createDataLayout(dir);
    await writeRoomWorldBook(layout, 'r_1', { entries: [entry] });

    const result = await readEffectiveWorldBook(layout, 'r_1', 'mod-does-not-exist');
    expect(result.book.entries).toHaveLength(1);
  });

  it('moduleId 缺省（无活跃会话）→ 只读房间层', async () => {
    const dir = await tempDir();
    const layout = createDataLayout(dir);
    await writeRoomWorldBook(layout, 'r_1', { entries: [entry] });

    const result = await readEffectiveWorldBook(layout, 'r_1', undefined);
    expect(result.book.entries).toHaveLength(1);
  });
});
