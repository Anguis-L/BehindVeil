import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DataLayout } from '../../adapters/storage/layout.js';
import {
  deletePcCard,
  listPcCards,
  readPcCard,
  savePcCard,
  PcCardInputSchema,
} from '../../domain/character/pc-cards.js';
import { readRoomFile } from '../../domain/session/rooms.js';
import { readMembers } from '../../domain/session/members.js';
import { readRoomRoster } from '../../domain/stateboard/declare.js';

/**
 * 人物卡库路由（M15）。
 *
 * 三件事：保存当前角色、列出卡库、把卡载入到某个成员。
 * `POST /rooms/:roomId/pcs/:memberId/save-to-card` 直接从桌上角色存卡，
 * 省得玩家手抄一遍六维。
 */
export interface PcCardRouteDeps {
  layout: DataLayout;
  adminToken?: string;
}

function firstIssueMessage(error: z.ZodError): string {
  return error.issues[0]?.message ?? '请求体不合法';
}

export function registerPcCardRoutes(app: FastifyInstance, deps: PcCardRouteDeps): void {
  const { layout, adminToken } = deps;

  const requireAdmin = async (
    req: { headers: Record<string, unknown> },
    reply: { code(statusCode: number): { send(payload: unknown): unknown } },
  ): Promise<unknown> => {
    if (adminToken === undefined) return undefined;
    if (req.headers['x-admin-token'] !== adminToken) {
      return reply.code(401).send({ code: 'E-PC-01', message: '管理面需要 X-Admin-Token 令牌' });
    }
    return undefined;
  };

  app.get('/pc-cards', { preHandler: requireAdmin }, async () => listPcCards(layout));

  app.get('/pc-cards/:cardId', { preHandler: requireAdmin }, async (req, reply) => {
    const { cardId } = req.params as { cardId: string };
    const card = await readPcCard(layout, cardId);
    if (!card) return reply.code(404).send({ code: 'E-PC-01', message: '人物卡不存在' });
    return card;
  });

  app.post('/pc-cards', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = PcCardInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-PC-01', message: firstIssueMessage(parsed.error) });
    }
    const saved = await savePcCard(layout, parsed.data);
    if (!saved.ok) return reply.code(400).send({ code: 'E-PC-01', message: saved.message });
    return reply.code(201).send(saved.card);
  });

  app.delete('/pc-cards/:cardId', { preHandler: requireAdmin }, async (req, reply) => {
    const { cardId } = req.params as { cardId: string };
    if (!(await deletePcCard(layout, cardId))) {
      return reply.code(404).send({ code: 'E-PC-01', message: '人物卡不存在' });
    }
    return reply.code(204).send();
  });

  /**
   * 把桌上某个成员当前的角色存成卡（"保存我的角色"）。
   * 这是玩家最常用的入口：不用自己再填一遍六维。
   */
  app.post(
    '/rooms/:roomId/pcs/:memberId/save-to-card',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { roomId, memberId } = req.params as { roomId: string; memberId: string };
      if (!(await readRoomFile(layout, roomId))) {
        return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
      }
      const roster = await readRoomRoster(layout, roomId);
      const declared = roster.pcs[memberId];
      if (!declared) {
        return reply.code(404).send({ code: 'E-PC-01', message: '该成员尚未声明角色' });
      }
      const body = (req.body ?? {}) as { name?: string; id?: string };
      const saved = await savePcCard(layout, {
        sheet: declared.sheet,
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.id !== undefined ? { id: body.id } : {}),
      });
      if (!saved.ok) return reply.code(400).send({ code: 'E-PC-01', message: saved.message });
      return reply.code(201).send(saved.card);
    },
  );

  /**
   * 把卡载入到成员（"读取我的角色"）：写入房间级 PC 声明，
   * 开团时（或已在团中时下一次装配）生效。
   */
  app.post(
    '/rooms/:roomId/pcs/:memberId/load-from-card',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { roomId, memberId } = req.params as { roomId: string; memberId: string };
      const parsed = z.object({ cardId: z.string().min(1) }).safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ code: 'E-PC-01', message: firstIssueMessage(parsed.error) });
      }
      if (!(await readRoomFile(layout, roomId))) {
        return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
      }
      const members = await readMembers(layout, roomId);
      if (!members.some((m) => m.id === memberId)) {
        return reply.code(400).send({ code: 'E-ROOM-01', message: '成员不存在：先进房再声明 PC' });
      }
      const card = await readPcCard(layout, parsed.data.cardId);
      if (!card) return reply.code(404).send({ code: 'E-PC-01', message: '人物卡不存在' });

      // 复用既有声明写路径（含名册同步），避免两套写盘逻辑
      const { declarePc } = await import('../../domain/stateboard/declare.js');
      const roster = await declarePc(layout, roomId, memberId, {
        sheet: card.sheet,
        source: 'manual',
      });
      return reply.code(201).send({ memberId, ...roster.pcs[memberId], cardId: card.id });
    },
  );
}
