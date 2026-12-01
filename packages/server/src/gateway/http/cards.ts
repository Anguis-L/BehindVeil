import { CardUploadSchema, readCardExtensions, type CardEntry } from '@behindveil/shared';
import { makeRequireAdmin } from './admin-gate.js';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { deleteCard, listCards, readCard, saveCard } from '../../domain/character/library.js';
import { importCardBytes } from '../../domain/character/import.js';
import { skillValidationErrorOfSheet } from '../../domain/rulebook/dnd5e.js';

/**
 * 卡库管理 REST（T-M5-09，FR-08）。
 *
 * 鉴权沿用管理面口径（决议 ②，与 rooms.ts 管理组一致）：AIDLE_ADMIN_TOKEN 设置后
 * 需 `X-Admin-Token` 头。上传走 base64 JSON 而非 multipart——省一个依赖，
 * 且 NFR-08 的许可证门禁不必为 multipart 插件再过一遍。
 *
 * 卡片文件在 `data/cards/` 下原样保存（PNG/JSON 均不重编码），备份 = 复制目录。
 */

export interface CardRouteDeps {
  layout: DataLayout;
  /** 决议 ②：来自 AIDLE_ADMIN_TOKEN；undefined 表示管理面不启用门禁 */
  adminToken: string | undefined;
}

function firstIssueMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  const path = issue ? issue.path.join('.') : '';
  return issue ? `${path || '(根)'}: ${issue.message}` : '请求体不合法';
}

export function registerCardRoutes(app: FastifyInstance, deps: CardRouteDeps): void {
  const { layout, adminToken } = deps;

  const requireAdmin = makeRequireAdmin(adminToken);

  app.post('/cards', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = CardUploadSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-CARD-01', message: firstIssueMessage(parsed.error) });
    }
    /**
     * 先解析再落盘（M25 / P0-10）：带 `pcSheet` 的卡若写了**引擎认不出**的技能名，
     * 直接拒绝，不写进卡库——否则它会在声明到桌上时变成「没有这个熟练项」的静默失效。
     * `saveCard` 会再解析一次（无副作用），这里只是把校验提到写盘之前。
     */
    const bytes = Buffer.from(parsed.data.contentBase64, 'base64');
    const imported = importCardBytes(bytes, parsed.data.fileName);
    if (imported.ok) {
      const pcSheet = readCardExtensions(imported.card).pcSheet;
      const skillError = pcSheet === null ? null : skillValidationErrorOfSheet(pcSheet);
      if (skillError !== null) {
        return reply.code(400).send({ code: 'E-CARD-01', message: skillError });
      }
    }
    const saved = await saveCard(layout, parsed.data.fileName, bytes);
    if (!saved.ok) {
      // 三步流的失败定位（检测/转换/验证）直接透出，便于用户知道卡哪里不对
      return reply.code(400).send({
        code: 'E-CARD-01',
        message: `导入失败（${saved.step}）：${saved.message}`,
      });
    }
    return reply.code(201).send(saved.library.entry);
  });

  app.get('/cards', { preHandler: requireAdmin }, async () => {
    const cards = await listCards(layout);
    const entries: CardEntry[] = cards.map((c) => c.entry);
    return entries;
  });

  app.get('/cards/:cardId', { preHandler: requireAdmin }, async (req, reply) => {
    const { cardId } = req.params as { cardId: string };
    const found = await readCard(layout, cardId);
    if (!found) {
      return reply.code(404).send({ code: 'E-CARD-01', message: '角色卡不存在' });
    }
    return found.card;
  });

  app.delete('/cards/:cardId', { preHandler: requireAdmin }, async (req, reply) => {
    const { cardId } = req.params as { cardId: string };
    const removed = await deleteCard(layout, cardId);
    if (!removed) {
      return reply.code(404).send({ code: 'E-CARD-01', message: '角色卡不存在' });
    }
    return reply.code(204).send();
  });
}
