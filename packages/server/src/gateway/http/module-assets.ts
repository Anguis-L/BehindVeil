import { createReadStream } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { readAssetManifest, resolveAssetFile } from '../../domain/module/assets.js';

/**
 * 模组美术素材 REST（只读）。
 *
 * - `GET /modules/:moduleId/assets`        素材索引（前端据此渲染「模组图册」）
 * - `GET /modules/:moduleId/assets/*`      素材文件本体（带正确的 Content-Type 与缓存头）
 *
 * 鉴权沿用只读口径：不挂 admin 门禁——读图不需要管理权限，且素材本身是
 * 随模组分发的公开内容。真正的安全边界在 resolveAssetFile（路径穿越 + 类型白名单），
 * 与本项目「文件系统即真相、只读出口不设门」的一贯做法一致。
 */

export interface ModuleAssetRouteDeps {
  layout: DataLayout;
}

export function registerModuleAssetRoutes(app: FastifyInstance, deps: ModuleAssetRouteDeps): void {
  const { layout } = deps;

  app.get('/modules/:moduleId/assets', async (req, reply) => {
    const { moduleId } = req.params as { moduleId: string };
    const result = await readAssetManifest(layout, moduleId);
    if (!result.ok) {
      const status = result.reason === 'module' ? 404 : 404;
      return reply.code(status).send({ code: 'E-MOD-ASSET', message: result.message });
    }
    return result.manifest;
  });

  /**
   * 素材文件。Fastify 的通配路由把 `*` 后的部分放进 params['*']，
   * 注意其值已由框架做过一层 URL 解码，但仍要交给 resolveAssetFile 严格校验。
   */
  app.get('/modules/:moduleId/assets/*', async (req, reply) => {
    const params = req.params as { moduleId: string; '*': string };
    const result = await resolveAssetFile(layout, params.moduleId, params['*'] ?? '');
    if (!result.ok) {
      const status = result.reason === 'not-found' ? 404 : 400;
      return reply.code(status).send({ code: 'E-MOD-ASSET', message: result.message });
    }
    // 素材随版本走，内容不变；给个长缓存减少重复拉大图
    reply.header('Cache-Control', 'public, max-age=86400');
    reply.type(result.contentType);
    return reply.send(createReadStream(result.absolutePath));
  });
}
