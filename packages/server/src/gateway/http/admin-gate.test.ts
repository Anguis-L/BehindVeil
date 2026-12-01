import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDataLayout } from '../../adapters/storage/layout.js';
import { registerCardRoutes } from './cards.js';

/**
 * 管理面门禁的**行为**（M25 / P2-15）：唯一实现 `admin-gate.ts` 的三种情形。
 *
 * 结构与 `cards.test.ts` 一致（open / secured 两个真实例 + inject），
 * 只测一条代表性路由（`GET /cards`），其余路由由 `tests/admin-gate.test.ts` 的
 * 「所有路由都挂了门」守卫覆盖。
 *
 * 口径（决议 ②）：
 * - `AIDLE_ADMIN_TOKEN` **未设** → 放行（零配置自托管）；
 * - 设了 + 带对 → 放行；
 * - 设了 + 不带/带错 → **401 `E-ROOM-01` + 「管理面需要 X-Admin-Token 令牌」**（文案逐字不变，
 *   UI 的 `admin-hint.ts` 认它）。
 */
const ADMIN_TOKEN = '{{SECRET_h9a7cp39}}';

const temps: string[] = [];
const apps: Array<{ close(): Promise<void> }> = [];

async function makeApp(adminToken: string | undefined) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bv-admin-gate-'));
  temps.push(dir);
  const app = Fastify({ logger: false });
  registerCardRoutes(app, { layout: createDataLayout(dir), adminToken });
  await app.ready();
  apps.push(app);
  return app;
}

afterAll(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}, 60_000);

describe('管理面门禁：三种情形', () => {
  it('① 未设令牌 → 管理接口放行', async () => {
    const app = await makeApp(undefined);
    const res = await app.inject({ method: 'GET', url: '/cards' });
    expect(res.statusCode).toBe(200);
  });

  it('② 设了令牌 + 带对 → 放行', async () => {
    const app = await makeApp(ADMIN_TOKEN);
    const res = await app.inject({
      method: 'GET',
      url: '/cards',
      headers: { 'x-admin-token': ADMIN_TOKEN },
    });
    expect(res.statusCode).toBe(200);
  });

  it('③ 设了令牌 + 不带或带错 → 401，code 与文案逐字不变', async () => {
    const app = await makeApp(ADMIN_TOKEN);
    for (const headers of [{}, { 'x-admin-token': 'wrong' }]) {
      const res = await app.inject({ method: 'GET', url: '/cards', headers });
      expect(res.statusCode, JSON.stringify(headers)).toBe(401);
      expect(res.json()).toEqual({
        code: 'E-ROOM-01',
        message: '管理面需要 X-Admin-Token 令牌',
      });
    }
  });
});
