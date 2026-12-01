import type { FastifyInstance } from 'fastify';
import type { NarrativeProgress } from '@behindveil/shared';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { makeRequireAdmin } from './admin-gate.js';
import { loadModule } from '../../domain/module/library.js';
import { narrativeGuidanceOf } from '../../domain/narrative/input.js';
import { readRoomFile } from '../../domain/session/rooms.js';
import { readSession } from '../../domain/session/sessions.js';

/**
 * 叙事进度的**只读**出口（J6 / task-58）。
 *
 * 解决的问题（2026-11-01 实测）：模组写了 4 幕 25 节点、引擎也在写
 * `session.narrativeProgress`，但**前端没有任何读取路径**——「手记」标签一直挂着
 * 「（建设中）」，全桌没人看得到进度。
 *
 * 两条路由，**按可见性拆开**（这是本文件的核心取舍）：
 *
 * 1. `GET /rooms/:roomId/narrative` —— **公开**（玩家侧）。只回
 *    `progress` + 幕/节点的 **id 与 title**；`goal` / `triggerHints` / `checkHints` /
 *    `onEnterHint` / `onResolveHint` **一律不下发**。
 *    ⚠ 剧透必须在**服务端**裁掉，不能靠前端隐藏——否则这些文本照样躺在玩家浏览器的
 *    网络响应里，等于没裁。本路由是**显式白名单**构造返回体（不是把模组对象过滤后直接吐出去），
 *    将来模组加字段也不会意外泄露。
 *
 * 2. `GET /modules/:moduleId/narrative` —— **管理面**（`requireAdmin`，KP 侧）。
 *    回全量节点树（含 goal 与各类提示），供 KP 排下一步。
 *
 * 只读、不写盘：进度的**写入**仍由 socket 侧那条既有路径负责（本文件不碰）。
 * 复用 `loadModule` + `narrativeGuidanceOf`，不新造读取路径。
 */
export interface NarrativeRouteDeps {
  layout: DataLayout;
  /** 管理面令牌（缺省不校验，自托管单机便利） */
  adminToken?: string;
}

/** 玩家侧：一幕（只有标题） */
export interface NarrativeActBrief {
  id: string;
  title: string;
}

/** 玩家侧：一个节点（只有标题；不含任何提示） */
export interface NarrativeBeatBrief {
  id: string;
  actId: string;
  title: string;
}

/** 玩家侧返回体 */
export interface RoomNarrativeResponse {
  sessionId: string | null;
  /** 当前会话的模组 id；KP 用它去拉 `/modules/:id/narrative` 的全量树 */
  moduleId: string | null;
  progress: NarrativeProgress | null;
  acts: NarrativeActBrief[];
  beats: NarrativeBeatBrief[];
}

export function registerNarrativeRoutes(app: FastifyInstance, deps: NarrativeRouteDeps): void {
  const { layout, adminToken } = deps;

  // 门禁用全仓唯一实现（admin-gate.ts）：别在这里再抄一份 —— `tests/architecture/admin-gate.test.ts`
  // 会直接红（本轮就是它逮住我的：我先写了一份本地 requireAdmin）。
  const requireAdmin = makeRequireAdmin(adminToken);

  /** 幕/节点树（只取 id 与 title——这是玩家也能看的全部内容） */
  const briefTree = async (
    moduleId: string,
  ): Promise<{ acts: NarrativeActBrief[]; beats: NarrativeBeatBrief[] }> => {
    const loaded = await loadModule(layout, moduleId).catch(() => null);
    if (loaded === null || !loaded.ok) return { acts: [], beats: [] };
    const guidance = narrativeGuidanceOf(loaded.module.kpCard);
    if (guidance === undefined) return { acts: [], beats: [] };
    return {
      // 显式白名单：只挑 id/title，模组将来加字段也不会漏出去
      acts: guidance.acts.map((act) => ({ id: act.id, title: act.title })),
      beats: guidance.beats.map((beat) => ({
        id: beat.id,
        actId: beat.actId,
        title: beat.title,
      })),
    };
  };

  app.get('/rooms/:roomId/narrative', async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const room = await readRoomFile(layout, roomId);
    if (!room) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    // 未开团：200 + 空（前端据此显示「尚未开团」，与 /state 同口径，不用 404 制造歧义）
    if (!room.activeSessionId) {
      return {
        sessionId: null,
        moduleId: null,
        progress: null,
        acts: [],
        beats: [],
      } satisfies RoomNarrativeResponse;
    }
    const session = await readSession(layout, roomId, room.activeSessionId);
    if (!session) {
      return {
        sessionId: null,
        moduleId: null,
        progress: null,
        acts: [],
        beats: [],
      } satisfies RoomNarrativeResponse;
    }
    const tree = await briefTree(session.moduleRef);
    return {
      sessionId: session.id,
      moduleId: session.moduleRef,
      progress: session.narrativeProgress ?? null,
      acts: tree.acts,
      beats: tree.beats,
    } satisfies RoomNarrativeResponse;
  });

  app.get('/modules/:moduleId/narrative', { preHandler: requireAdmin }, async (req, reply) => {
    const { moduleId } = req.params as { moduleId: string };
    const loaded = await loadModule(layout, moduleId).catch(() => null);
    if (loaded === null || !loaded.ok) {
      return reply.code(404).send({ code: 'E-MOD-01', message: '模组不存在或无法装载' });
    }
    const guidance = narrativeGuidanceOf(loaded.module.kpCard);
    if (guidance === undefined) {
      // 没有叙事字段 = 老模组：行为等同 v3.0（不注入、也没节点可看）
      return { moduleId, duties: [], acts: [], beats: [] };
    }
    return {
      moduleId,
      duties: [...guidance.duties],
      acts: guidance.acts.map((act) => ({ ...act })),
      beats: guidance.beats.map((beat) => ({
        ...beat,
        triggerHints: [...beat.triggerHints],
        checkHints: [...beat.checkHints],
      })),
    };
  });
}
