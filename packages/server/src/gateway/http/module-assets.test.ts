import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDataLayout, type DataLayout } from '../../adapters/storage/layout.js';
import { registerModuleAssetRoutes } from './module-assets.js';

/**
 * 模组素材只读出口。
 *
 * 边界重点在 resolveAssetFile：路径穿越（..、绝对路径、盘符、UNC）与类型白名单
 * 必须全部拒绝——素材目录是唯一允许读的区域，越界即 400 且不吐文件内容。
 */

const created: string[] = [];
let layout: DataLayout;
let app: FastifyInstance;
let bare: FastifyInstance;

/** 1x1 的 webp 最小字节（只需 Content-Type 与长度对得上，不求可解码） */
const TINY_WEBP = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

async function writeModule(dirName: string): Promise<void> {
  const dir = path.join(layout.modulesDir, dirName);
  await mkdir(path.join(dir, 'assets', 'maps'), { recursive: true });
  await writeFile(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: dirName,
      name: '凡达林的失落矿坑',
      version: '1.0.0',
      rulebook: 'dnd5e',
      apiVersion: '1',
      entry: { kpCard: 'kp-card.json', worldBook: 'worldbook.json', initState: 'init-state.json' },
    }),
  );
  await writeFile(
    path.join(dir, 'kp-card.json'),
    JSON.stringify({
      spec: 'chara_card_v3',
      data: {
        name: '守秘人',
        description: '只叙述，不宣告判定。',
        scenario: '',
        first_mes: '',
        mes_example: '',
        extensions: { aidle: { rulebook: 'dnd5e' } },
      },
    }),
  );
  await writeFile(path.join(dir, 'worldbook.json'), JSON.stringify({ entries: [] }));
  await writeFile(
    path.join(dir, 'init-state.json'),
    JSON.stringify({ scene: { name: '高路', time: '仲夏', publicDesc: '货车在路上。' } }),
  );

  // 素材索引 + 一张图
  await writeFile(
    path.join(dir, 'assets', 'assets.json'),
    JSON.stringify({
      version: 1,
      groups: [
        {
          id: 'maps',
          title: '地图集',
          kind: 'map',
          items: [{ id: 'phandalin', title: '凡达林城镇图', dm: 'maps/Phandalin.webp' }],
        },
      ],
    }),
  );
  await writeFile(path.join(dir, 'assets', 'maps', 'Phandalin.webp'), TINY_WEBP);

  // 故意放一个非白名单类型的文件，验证不会被服务出去
  await writeFile(path.join(dir, 'assets', 'secret.txt'), '不该被读到');
  // 模组目录内的敏感文件（assets 之外）
  await writeFile(path.join(dir, 'manifest.json.bak'), '{}');
}

beforeAll(async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'bv-module-assets-'));
  created.push(dataDir);
  layout = createDataLayout(dataDir);

  app = Fastify({ logger: false });
  registerModuleAssetRoutes(app, { layout });
  await app.ready();

  bare = Fastify({ logger: false });
  registerModuleAssetRoutes(bare, { layout });
  await bare.ready();

  await writeModule('lmop');
  await writeModule('no-assets');
  // no-assets 删掉素材目录，验证「没有素材」与「模组不存在」都被正确区分
  await rm(path.join(layout.modulesDir, 'no-assets', 'assets'), { recursive: true, force: true });
});

afterAll(async () => {
  await Promise.all([app.close(), bare.close()]);
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}, 120_000);

describe('GET /modules/:id/assets（索引）', () => {
  it('返回素材索引', async () => {
    const res = await app.inject({ method: 'GET', url: '/modules/lmop/assets' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { groups: Array<{ id: string; items: unknown[] }> };
    expect(body.groups).toHaveLength(1);
    expect(body.groups[0]?.id).toBe('maps');
    expect(body.groups[0]?.items).toHaveLength(1);
  });

  it('没有 assets 目录 → 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/modules/no-assets/assets' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'E-MOD-ASSET' });
  });

  it('模组不存在 → 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/modules/nope/assets' });
    expect(res.statusCode).toBe(404);
  });
});

describe('GET /modules/:id/assets/*（文件）', () => {
  it('正常读取地图，带 webp Content-Type', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/modules/lmop/assets/maps/Phandalin.webp',
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('image/webp');
    expect(res.rawPayload.length).toBe(TINY_WEBP.length);
  });

  it('文件名带空格（官方地图命名）可读取', async () => {
    await writeFile(
      path.join(layout.modulesDir, 'lmop', 'assets', 'maps', 'The Sword Coast.webp'),
      TINY_WEBP,
    );
    const res = await app.inject({
      method: 'GET',
      url: '/modules/lmop/assets/maps/The%20Sword%20Coast.webp',
    });
    expect(res.statusCode).toBe(200);
  });

  it('文件不存在 → 404', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/modules/lmop/assets/maps/Nope.webp',
    });
    expect(res.statusCode).toBe(404);
  });

  it('非白名单类型（.txt）→ 400 且不吐内容', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/modules/lmop/assets/secret.txt',
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('不该被读到');
  });

  it('路径穿越 .. → 400', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/modules/lmop/assets/../manifest.json',
    });
    // Fastify 会先规范化 URL，因此这里可能落在 404；两者都算「拒绝」
    expect([400, 404]).toContain(res.statusCode);
    expect(res.body).not.toContain('凡达林的失落矿坑');
  });

  it('编码后的路径穿越 → 400/404 且不泄露', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/modules/lmop/assets/%2e%2e/manifest.json',
    });
    expect([400, 404]).toContain(res.statusCode);
    expect(res.body).not.toContain('"id"');
  });
});
