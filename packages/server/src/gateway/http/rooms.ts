import {
  NAT20_RULES,
  SessionSettingsSchema,
  type Message,
  type Room,
  type Session,
} from '@behindveil/shared';
import { makeRequireAdmin } from './admin-gate.js';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { DataLayout } from '../../adapters/storage/layout.js';
import {
  createRoom,
  deleteRoom,
  listRoomFiles,
  readRoomFile,
  resetInviteCode,
  toPublicRoom,
  updateRoomSettings,
} from '../../domain/session/rooms.js';
import {
  listSessions,
  endSession,
  readSession,
  setActiveSession,
  updateSessionSettings,
} from '../../domain/session/sessions.js';
import { readMessagesPage } from '../../domain/session/messages.js';
import { readStateBoard } from '../../domain/stateboard/board.js';

/**
 * 管理面 REST（T-M1-02/09，决议 D-03 + docs/openapi.yaml + 2026-09-25 四项拍板）。
 *
 * 鉴权（决议 ② + 2026-09-25 代码审查修复）：环境变量 AIDLE_ADMIN_TOKEN 设置后，
 * **管理类接口**必须携带 `X-Admin-Token` 头（缺失/错误 → 401）；未设置则不启用
 * （零配置，依托网络边界）。
 *
 * 路由分离（本次修复的要点）：管理端点与玩家所需端点原本挂在同一批路由上、共用一把门禁，
 * 导致「设了令牌 → 前端两个免令牌调用直接 401」。现拆成两组：
 * - 管理组（建房/列房/改配置/重置邀请码/会话管理/历史之外的一切）：需令牌；
 * - 玩家组（`GET /rooms/:roomId/public`、`GET /rooms/:roomId/messages`）：不带令牌，
 *   且**不返回邀请码**——玩家拿到房间名与活跃会话即可，邀请码只经建房响应给 Host。
 *
 * hostToken（决议 ①）只随建房响应下发一次、进房时证明 Host 身份，不参与管理面鉴权，
 * 且任何其他响应不得回带。响应体统一 AppError 形状 { code, message }。
 */

export interface RestDeps {
  layout: DataLayout;
  /** 决议 ②：来自 AIDLE_ADMIN_TOKEN；undefined 表示管理面不启用门禁 */
  adminToken: string | undefined;
}

const CreateRoomSchema = z.object({
  name: z.string().min(1).max(50),
  memberLimit: z.number().int().min(2).max(64).optional(),
  defaultSessionSettings: SessionSettingsSchema.optional(),
});

const SettingsPatchSchema = z.object({
  name: z.string().min(1).max(50).optional(),
  memberLimit: z.number().int().min(2).max(64).optional(),
  defaultSessionSettings: SessionSettingsSchema.optional(),
});

const ActiveSessionSchema = z.object({ sessionId: z.string().min(1) });

/**
 * 会话运行时设置局部更新（T-M6-04 支撑端点，FR-13）。
 *
 * 与上面的 RoomSettingsPatch（defaultSessionSettings）不是一个东西：
 * 那个改房间默认、只影响之后新建的会话；这个改**当前会话**并写回 session.json，
 * 下一次 LLM 调用就用新值。全字段可选，但至少要给一项（空对象 → 400）。
 */
const SessionSettingsPatchSchema = z
  .object({
    temperature: z.number().min(0).max(2),
    maxHistoryMessages: z.number().int().positive(),
    worldBookBudgetTokens: z.number().int().nonnegative(),
    scanDepth: z.number().int().positive(),
    contextWindowTokens: z.number().int().positive(),
    outputReserveTokens: z.number().int().positive(),
    /** nat20/nat1 适用面（v2 FR-22，5e 消费） */
    nat20Rule: z.enum(NAT20_RULES),
  })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, { message: '至少提供一项设置' });

function firstIssueMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  const path = issue ? issue.path.join('.') : '';
  return issue ? `${path || '(根)'}: ${issue.message}` : '请求体不合法';
}

export function registerRoomRoutes(app: FastifyInstance, deps: RestDeps): void {
  const { layout, adminToken } = deps;

  // 决议 ②：AIDLE_ADMIN_TOKEN 设置时，除 /healthz 外的全部管理接口要求 X-Admin-Token
  const requireAdmin = makeRequireAdmin(adminToken);

  app.post('/rooms', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = CreateRoomSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-ROOM-01', message: firstIssueMessage(parsed.error) });
    }
    const room = await createRoom(layout, parsed.data);
    // 决议 ①：hostToken 仅此一次下发
    return reply.code(201).send({ ...toPublicRoom(room), hostToken: room.hostToken });
  });

  app.get('/rooms', { preHandler: requireAdmin }, async () => {
    const files = await listRoomFiles(layout);
    const rooms: Room[] = files.map(toPublicRoom);
    return rooms;
  });

  app.get('/rooms/:roomId', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const room = await readRoomFile(layout, roomId);
    if (!room) {
      return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    }
    return toPublicRoom(room);
  });

  app.post('/rooms/:roomId/invite-reset', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const room = await readRoomFile(layout, roomId);
    if (!room) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    const inviteCode = await resetInviteCode(layout, roomId);
    return { inviteCode };
  });

  /**
   * **删除房间**（P2-31）：`DELETE /rooms/:roomId` → 204。
   *
   * 权限与其它 DELETE 同口径（`requireAdmin` ✓）：`GET /rooms` 本身就是管理面，
   * 删房是同一信任级的管理动作；**不引入「Host 也能删」**（`hostToken` 不进管理面鉴权）。
   *
   * `roomId` 的合法性与路径穿越防护在 `deleteRoom` 内部（白名单正则），这里只做 404。
   * 房内其他成员**拿不到主动推送**（HTTP 层没有 socket.io）⇒ 他们下次请求会得到
   * 404「房间不存在」，前端据此提示「房间已被删除」（见 stores/session.ts）。
   */
  app.delete('/rooms/:roomId', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const deleted = await deleteRoom(layout, roomId);
    if (!deleted) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    // 删就直接删（不备份）—— 但**日志记一笔**，事后可追「谁在什么时候删了哪个团」
    req.log.info({ roomId, roomName: deleted.name }, '已删除房间（含全部会话与消息）');
    return reply.code(204).send();
  });

  app.patch('/rooms/:roomId/settings', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const parsed = SettingsPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-ROOM-01', message: firstIssueMessage(parsed.error) });
    }
    const updated = await updateRoomSettings(layout, roomId, parsed.data);
    if (!updated) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    return toPublicRoom(updated);
  });

  app.get('/rooms/:roomId/sessions', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const room = await readRoomFile(layout, roomId);
    if (!room) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    const sessions: Session[] = await listSessions(layout, roomId);
    return sessions;
  });

  // ---- 以下为玩家组：免令牌（前端不带 X-Admin-Token），且不泄露邀请码 ----

  /**
   * 玩家侧房间信息（2026-09-25 路由分离新增）：只给 id/name/memberLimit/activeSessionId。
   * 前端刷新活跃会话走这里；邀请码与 hostToken 一律不给。
   */
  app.get('/rooms/:roomId/public', async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const room = await readRoomFile(layout, roomId);
    if (!room) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    // moduleRef 供前端拼模组资源地址（地图底图、地图预设）——不是敏感信息，
    // 消息流里本来就能看到模组名。
    const session = room.activeSessionId
      ? await readSession(layout, roomId, room.activeSessionId)
      : null;
    return {
      id: room.id,
      name: room.name,
      memberLimit: room.memberLimit,
      activeSessionId: room.activeSessionId,
      moduleRef: session?.moduleRef ?? null,
    };
  });

  // 状态板拉取（T-M5-10，FR-09）：进房/刷新后取当前板，之后靠 state:broadcast 增量维护。
  // 全房可见（状态板本就是全员共识），未开团回 null 而非 404——前端据此显示「尚未开团」。
  app.get('/rooms/:roomId/state', async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const room = await readRoomFile(layout, roomId);
    if (!room) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    if (!room.activeSessionId) return { stateBoard: null };
    return { stateBoard: await readStateBoard(layout, roomId, room.activeSessionId) };
  });

  // 历史拉取（决议 ④：走 REST，T-M1-09；与 Socket 补发互补——
  // 断线重连的缺口走 room:join 的 lastSeq 补发，本接口用于主动翻历史）
  app.get('/rooms/:roomId/messages', async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const query = req.query as { sessionId?: string; beforeSeq?: string; limit?: string };
    const beforeSeq = query.beforeSeq !== undefined ? Number(query.beforeSeq) : undefined;
    const limit = query.limit !== undefined ? Number(query.limit) : undefined;
    if (
      (beforeSeq !== undefined && (!Number.isInteger(beforeSeq) || beforeSeq < 0)) ||
      (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200))
    ) {
      return reply.code(400).send({ code: 'E-ROOM-01', message: 'beforeSeq/limit 不合法' });
    }
    const room = await readRoomFile(layout, roomId);
    if (!room) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    const sessionId = query.sessionId ?? room.activeSessionId;
    if (!sessionId) return []; // 尚未开团：空历史
    const page = await readMessagesPage(layout, roomId, sessionId, {
      beforeSeq,
      limit: limit ?? 50,
      excludeHidden: true,
    });
    const messages: Message[] = page.messages;
    return messages;
  });

  // 会话结束（T-M1-07；openapi 未列出，属提案端点，待契约文档回补）
  app.post(
    '/rooms/:roomId/sessions/:sessionId/end',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { roomId, sessionId } = req.params as { roomId: string; sessionId: string };
      const session = await endSession(layout, roomId, sessionId);
      if (!session) return reply.code(404).send({ code: 'E-ROOM-01', message: '会话不存在' });
      return session;
    },
  );

  /**
   * 会话运行时设置（T-M6-04 支撑端点，FR-13）：改当前会话、写回 session.json，
   * 与 PATCH /rooms/:roomId/settings（房间默认、只影响新建会话）分工不同。
   */
  app.patch(
    '/rooms/:roomId/sessions/:sessionId/settings',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { roomId, sessionId } = req.params as { roomId: string; sessionId: string };
      const parsed = SessionSettingsPatchSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ code: 'E-ROOM-01', message: firstIssueMessage(parsed.error) });
      }
      const updated = await updateSessionSettings(layout, roomId, sessionId, parsed.data);
      if (!updated) return reply.code(404).send({ code: 'E-ROOM-01', message: '会话不存在' });
      return updated;
    },
  );

  // 活跃会话切换（T-M1-07，FR-11 连载复播；提案端点）
  app.put('/rooms/:roomId/active-session', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const parsed = ActiveSessionSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-ROOM-01', message: firstIssueMessage(parsed.error) });
    }
    const session = await setActiveSession(layout, roomId, parsed.data.sessionId);
    if (!session) return reply.code(404).send({ code: 'E-ROOM-01', message: '会话不存在' });
    return session;
  });
}
