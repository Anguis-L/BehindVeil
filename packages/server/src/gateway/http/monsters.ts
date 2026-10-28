import type { FastifyInstance } from 'fastify';
import { AddMonstersSchema, MonsterCardInputSchema, type Monster } from '@behindveil/shared';
import type { DataLayout } from '../../adapters/storage/layout.js';
import {
  deleteMonsterCard,
  listMonsterCards,
  readMonsterCard,
  saveMonsterCard,
  spawnMonsters,
} from '../../domain/monster/library.js';
import { readRoomFile } from '../../domain/session/rooms.js';
import { readSession } from '../../domain/session/sessions.js';
import { readStateBoard, saveStateBoard, applyStatePatch } from '../../domain/stateboard/board.js';
import { createCsprngRandom } from '../../domain/dice/random.js';
import { syncTokens } from '../../domain/battlemap/map.js';
import type { z } from 'zod';

/** 取第一条校验错误的人话（与 cards.ts / llm-config.ts 同口径，本文件私有） */
function firstIssueMessage(error: z.ZodError): string {
  return error.issues[0]?.message ?? '请求体不合法';
}

export interface MonsterRouteDeps {
  layout: DataLayout;
  /** 管理面令牌（缺省不校验，自托管单机便利） */
  adminToken?: string;
}

/**
 * 怪物卡库与「放桌」路由（M15）。
 *
 * 建卡 → 放桌 → KP 用 `mon:<id>` 指定目标，这条链路把战斗从「只有叙述」
 * 变成「有血量、有攻击加值、可结算」。
 *
 * 放桌时 HP 由服务端按卡上的 `hpExpr` 现掷（CSPRNG），不接受客户端传血量。
 */
export function registerMonsterRoutes(app: FastifyInstance, deps: MonsterRouteDeps): void {
  const { layout, adminToken } = deps;

  const requireAdmin = async (
    req: { headers: Record<string, unknown> },
    reply: { code(statusCode: number): { send(payload: unknown): unknown } },
  ): Promise<unknown> => {
    if (adminToken === undefined) return undefined;
    if (req.headers['x-admin-token'] !== adminToken) {
      return reply.code(401).send({ code: 'E-MON-01', message: '管理面需要 X-Admin-Token 令牌' });
    }
    return undefined;
  };

  // ---- 卡库 ----

  app.get('/monster-cards', { preHandler: requireAdmin }, async () => listMonsterCards(layout));

  app.get('/monster-cards/:cardId', { preHandler: requireAdmin }, async (req, reply) => {
    const { cardId } = req.params as { cardId: string };
    const card = await readMonsterCard(layout, cardId);
    if (!card) return reply.code(404).send({ code: 'E-MON-01', message: '怪物卡不存在' });
    return card;
  });

  app.post('/monster-cards', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = MonsterCardInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-MON-01', message: firstIssueMessage(parsed.error) });
    }
    const saved = await saveMonsterCard(layout, parsed.data);
    if (!saved.ok) {
      return reply.code(400).send({ code: 'E-MON-01', message: saved.message });
    }
    return reply.code(201).send(saved.card);
  });

  app.delete('/monster-cards/:cardId', { preHandler: requireAdmin }, async (req, reply) => {
    const { cardId } = req.params as { cardId: string };
    if (!(await deleteMonsterCard(layout, cardId))) {
      return reply.code(404).send({ code: 'E-MON-01', message: '怪物卡不存在' });
    }
    return reply.code(204).send();
  });

  // ---- 放桌 / 清场 ----

  /** 把一张卡放出 count 只到当前会话的状态板（返回新增实例） */
  app.post('/rooms/:roomId/monsters', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const parsed = AddMonstersSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-MON-01', message: firstIssueMessage(parsed.error) });
    }
    const room = await readRoomFile(layout, roomId);
    if (!room) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    if (!room.activeSessionId) {
      return reply.code(400).send({ code: 'E-ROOM-01', message: '尚未开团，没有可写入的状态板' });
    }
    const session = await readSession(layout, roomId, room.activeSessionId);
    if (!session) return reply.code(404).send({ code: 'E-ROOM-01', message: '会话不存在' });

    const card = await readMonsterCard(layout, parsed.data.cardId);
    if (!card) return reply.code(404).send({ code: 'E-MON-01', message: '怪物卡不存在' });

    const board = await readStateBoard(layout, roomId, room.activeSessionId);
    const { added, monsters } = spawnMonsters(
      card,
      parsed.data.count,
      board.monsters,
      createCsprngRandom(),
    );
    // 地图已存在时顺手把新怪物的棋子摆上去——否则要等下一次移动才出现
    // （实测：放完怪物看地图是空的，玩家会以为没放上）
    const syncedMap =
      board.map === undefined
        ? undefined
        : syncTokens(
            board.map,
            Object.keys(board.pcs).map((id) => ({ id })),
            Object.values(monsters).map((m) => ({
              id: m.id,
              ...(m.speedFt !== undefined ? { speedFt: m.speedFt } : {}),
            })),
          );
    const lock = applyStatePatch(
      board,
      syncedMap === undefined ? { monsters } : { monsters, map: syncedMap },
      board.version,
    );
    if (!lock.ok) {
      return reply.code(409).send({ code: 'E-ST-01', message: '状态板版本冲突，请重试' });
    }
    await saveStateBoard(layout, roomId, room.activeSessionId, lock.next);
    return reply.code(201).send({ added, stateBoard: lock.next });
  });

  /** 清场：移除全部怪物（新遭遇开始前用） */
  app.delete('/rooms/:roomId/monsters', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const room = await readRoomFile(layout, roomId);
    if (!room?.activeSessionId) {
      return reply.code(404).send({ code: 'E-ROOM-01', message: '尚未开团' });
    }
    const board = await readStateBoard(layout, roomId, room.activeSessionId);
    const lock = applyStatePatch(board, { monsters: {} as Record<string, Monster> }, board.version);
    if (!lock.ok) {
      return reply.code(409).send({ code: 'E-ST-01', message: '状态板版本冲突，请重试' });
    }
    await saveStateBoard(layout, roomId, room.activeSessionId, lock.next);
    return reply.code(204).send();
  });
}
