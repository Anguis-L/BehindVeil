import type { FastifyInstance } from 'fastify';
import { makeRequireAdmin } from './admin-gate.js';
import { z } from 'zod';
import { rosterEditBlockReason } from '@behindveil/shared';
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
import { readStateBoard } from '../../domain/stateboard/board.js';
import { cardSheetOf } from '../../domain/character/card-sheet.js';
import { skillValidationErrorOfSheet } from '../../domain/rulebook/dnd5e.js';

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

  const requireAdmin = makeRequireAdmin(adminToken);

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
    // 认不出的技能名不许写进卡（M25 / P0-10）：否则它在**别的**入口悄悄生效为「没有这个熟练项」
    const skillError = skillValidationErrorOfSheet(parsed.data.sheet);
    if (skillError !== null) {
      return reply.code(400).send({ code: 'E-PC-01', message: skillError });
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
   *
   * ## 存的是「当前状态」还是「开团时的声明」？（2026-11-05 改）
   *
   * **原来只读名册**（`roster.json`）⇒ 开团后玩家在状态板上做的事
   * ——**升级**（`level-up` 只写 `board.pcs`！）、改装备、加魔法物品——
   * **全都不在名册里** ⇒ 存出来的卡等级/熟练/生命上限**全是旧的**，
   * 而玩家期待的是「我现在的样子」⇒ 同一族病（存的东西与玩家预期不符）。
   *
   * ⇒ 改成：**有当前会话 ⇒ 读状态板上的该成员**（并拿名册当**模板基准**，
   * 把这一场被法术/削减改过的 `hp.max` 还原回去，见 `domain/character/card-sheet.ts`）；
   * **没有会话**（未开团）⇒ 回退读名册。
   */
  app.post(
    '/rooms/:roomId/pcs/:memberId/save-to-card',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { roomId, memberId } = req.params as { roomId: string; memberId: string };
      const room = await readRoomFile(layout, roomId);
      if (!room) {
        return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
      }
      const roster = await readRoomRoster(layout, roomId);
      const declared = roster.pcs[memberId];
      if (!declared) {
        return reply.code(404).send({ code: 'E-PC-01', message: '该成员尚未声明角色' });
      }

      /**
       * 当前会话上的该成员（**有会话才有**）。
       *
       * ⚠️ 为什么要「有会话才读」：状态板是**会话级**的，
       * 会话结束后它就不再代表「这个角色现在的样子」了 ⇒ 那时应当读名册。
       */
      const sessionId = room.activeSessionId ?? null;
      const boardPc =
        sessionId === null
          ? undefined
          : (await readStateBoard(layout, roomId, sessionId)).pcs[memberId];
      /** 卡片素材：会话态优先（当前状态），没有会话时回退名册声明 */
      const sheet = boardPc !== undefined ? cardSheetOf(boardPc, declared.sheet) : declared.sheet;

      const body = (req.body ?? {}) as { name?: string; id?: string };
      const skillError = skillValidationErrorOfSheet(sheet);
      if (skillError !== null) {
        return reply.code(400).send({ code: 'E-PC-01', message: skillError });
      }
      const saved = await savePcCard(layout, {
        sheet,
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

      /**
       * ⚠️ **名册守卫（P2-21 同口径，2026-11-05 修）**。
       *
       * **问题**：`load-from-card` 原来**不走**名册守卫 ⇒ 已开团、且该成员**已经在
       * 当前会话的状态板上**时，它照样回 **201**、名册也真写了 ——
       * 但**本场的角色一点没变**（状态板只在开团那一刻装配一次）。
       * ⇒ 界面显示「已把「X」写入该成员的角色声明」（**报成功**），
       * 而玩家那边**什么都没变** ⇒ **静默无效**（本项目反复在杀的那类病）。
       *
       * **为什么必须拒**：名册与状态板是两层，状态板不在开团后跟着名册走。
       * 这时改名册只能改到「下一场」⇒ 报成功就是骗人。
       *
       * **判据与措辞都复用共享层的唯一口径**
       * （`@behindveil/shared` 的 `rosterEditBlockReason` / `ROSTER_EDIT_BLOCKED_MESSAGE`）——
       * 与 `PUT /rooms/:id/pcs/:memberId`、`DELETE …` 的守卫**同一句话**，
       * 免得又出现「同一件事在不同地方有不同说法」。
       *
       * **放行的两条**（不能为加守卫而把它们关回去）：
       * ① 未开团（`activeSessionId` 为空）——开团那一刻一并装配；
       * ② 开团后、该成员**还没进会话**（中途加入者）——那正是本接口存在的意义。
       */
      const room = await readRoomFile(layout, roomId);
      const activeSessionId = room?.activeSessionId ?? null;
      const board =
        activeSessionId === null ? null : await readStateBoard(layout, roomId, activeSessionId);

      const blockReason = rosterEditBlockReason({
        sessionActive: activeSessionId !== null,
        alreadyOnBoard: board?.pcs[memberId] !== undefined,
      });
      if (blockReason !== null) {
        return reply.code(409).send({ code: 'E-ROOM-01', message: blockReason });
      }

      const card = await readPcCard(layout, parsed.data.cardId);
      if (!card) return reply.code(404).send({ code: 'E-PC-01', message: '人物卡不存在' });
      // 卡库里可能躺着**旧脚本/手写**留下的坏技能名——载入前也拦一次（M25 / P0-10）
      const skillError = skillValidationErrorOfSheet(card.sheet);
      if (skillError !== null) {
        return reply.code(400).send({ code: 'E-PC-01', message: skillError });
      }

      // 复用既有声明写路径（含名册同步），避免两套写盘逻辑
      const { declarePc } = await import('../../domain/stateboard/declare.js');
      const roster = await declarePc(layout, roomId, memberId, {
        sheet: card.sheet,
        /**
         * ⚠️ `source` 与 `cardId` 的语义（2026-11-05 一并理顺）：
         *
         * - `DeclaredPcSchema.source` 的枚举只有 `'card' | 'manual'`，
         *   而 `cardId` 的注释写的是「**社区卡库**文件名（`CardEntry.id`）」。
         * - 本接口载入的是**人物卡库**（`/pc-cards`）的卡，它的 id 与社区卡库
         *   的 `CardEntry.id` **是不同命名空间**（实测两者会撞名，例如都叫 `preset-fighter-l3`）。
         * ⇒ 把人物卡库的 id 写进 `cardId` 会让界面显示「来自卡 <人物卡库 id>」，
         *   而那个 id 在社区卡库里**指的不是同一张卡** ⇒ **语义地雷**。
         *
         * ⇒ 所以这里**不写 `cardId`**（它是「从社区卡库来的」那个字段），
         *   `source` 也仍是 `'manual'`（声明不是从社区卡库来的）。
         *   人物卡库 id 由**回包**单独带回（`cardId: card.id`，回包层的字段，
         *   不落进名册），界面要用就用回包那个。
         */
        source: 'manual',
      });
      return reply.code(201).send({ memberId, ...roster.pcs[memberId], cardId: card.id });
    },
  );
}
