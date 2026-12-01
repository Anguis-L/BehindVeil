import type { FastifyInstance } from 'fastify';
import { makeRequireAdmin } from './admin-gate.js';
import { AddMonstersSchema, MonsterCardInputSchema, type Monster } from '@behindveil/shared';
import type { DataLayout } from '../../adapters/storage/layout.js';
import {
  deleteMonsterCard,
  findEffectiveMonsterCard,
  readEffectiveMonsterCards,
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

  const requireAdmin = makeRequireAdmin(adminToken);

  // ---- 卡库 ----

  /**
   * 卡库列表 = **全局卡库 ∪ 模组自带卡的有效视图**（M25 / P2-5）。
   *
   * 缺省即「全部已装载模组」——**不是**「只有全局」：全新部署（`data/` 里只有模组包、
   * 全局卡库为空）下这里必须能直接看到模组自带的卡，否则 Host 又看到
   * 「卡库还没有怪物卡片」，而**这次连报错都没有**。
   * `?moduleRef=X` 只做收窄（将来「只想看本模组」的界面用）。
   */
  app.get('/monster-cards', { preHandler: requireAdmin }, async (req) => {
    const query = req.query as { moduleRef?: string } | undefined;
    return readEffectiveMonsterCards(layout, query?.moduleRef);
  });

  app.get('/monster-cards/:cardId', { preHandler: requireAdmin }, async (req, reply) => {
    const { cardId } = req.params as { cardId: string };
    // 详情也走有效视图：列表里看得见的卡，详情页不该 404
    const card = await findEffectiveMonsterCard(layout, undefined, cardId);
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

    // 放桌解析与列表**共用同一个函数**（单一真源）：列表里看得见的，这里一定放得下。
    // 会话有 moduleRef 时它只是限定符——缺省路径本就包含全部模组，所以不会 404。
    const card = await findEffectiveMonsterCard(layout, session.moduleRef, parsed.data.cardId);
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
              // 体型（M25 / P1-9）：与板面同步同一口径，否则放桌后仍占 1 格
              ...(m.size !== undefined ? { size: m.size } : {}),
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

  /**
   * 清场：移除全部怪物（新遭遇开始前用）。
   *
   * **必须同时把地图上的怪物棋子摘掉**（2026-10-31 试跑发现）：此前只清状态板
   * 的 `monsters`，没像 POST 那样调 `syncTokens`，于是怪物没了、棋子还在——
   * 表现为地图上留着几个没有 HP、标签退化成 id 的「幽灵棋子」，要等切图或移动
   * 才消失。与 POST 侧「放桌顺手摆棋子」是同一条对称性要求。
   */
  app.delete('/rooms/:roomId/monsters', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const room = await readRoomFile(layout, roomId);
    if (!room?.activeSessionId) {
      return reply.code(404).send({ code: 'E-ROOM-01', message: '尚未开团' });
    }
    const board = await readStateBoard(layout, roomId, room.activeSessionId);
    // 地图存在时把怪物棋子一并摘掉（syncTokens 只保留传进去的 PC 棋子）
    const syncedMap =
      board.map === undefined
        ? undefined
        : syncTokens(
            board.map,
            Object.keys(board.pcs).map((id) => ({ id })),
            [],
          );
    const cleared = { monsters: {} as Record<string, Monster> };
    const lock = applyStatePatch(
      board,
      syncedMap === undefined ? cleared : { ...cleared, map: syncedMap },
      board.version,
    );
    if (!lock.ok) {
      return reply.code(409).send({ code: 'E-ST-01', message: '状态板版本冲突，请重试' });
    }
    await saveStateBoard(layout, roomId, room.activeSessionId, lock.next);
    return reply.code(204).send();
  });
}
