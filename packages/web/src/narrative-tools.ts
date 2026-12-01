import type { NarrativeProgress } from '@behindveil/shared';
import { adminRequestJson, type ApiResult, type FetchDeps } from './http.js';

/**
 * 叙事进度的**取数层**（J6 / task-58）。
 *
 * 两条只读出口，按可见性分开（真源在服务端，前端不另存进度）：
 * - `GET /rooms/:roomId/narrative`（公开）：进度 + 幕/节点**标题**。玩家与 KP 都用它；
 * - `GET /modules/:moduleId/narrative`（管理面）：全量节点树（含 goal 与各类提示），仅 KP。
 *
 * ⚠ 这里**不自己拼请求头、不自己翻译 401**：全仓只有一个管理面 HTTP 实现
 * （`http.ts` 的 `adminRequestJson`）和一处 401 文案（`admin-hint.ts` 的 `ADMIN_TOKEN_HINT`）。
 * 再抄一份就是「第二处真源」——`tests/architecture/web-http-guard.test.ts` 会直接红
 * （本轮就是被它逮住的：我先写了一份私有 `headersOf` + `=== 401` 分支）。
 */
export interface NarrativeActBrief {
  id: string;
  title: string;
}

export interface NarrativeBeatBrief {
  id: string;
  actId: string;
  title: string;
}

/** 玩家侧回包（不含任何剧透字段） */
export interface RoomNarrative {
  sessionId: string | null;
  moduleId: string | null;
  progress: NarrativeProgress | null;
  acts: NarrativeActBrief[];
  beats: NarrativeBeatBrief[];
}

/** KP 侧：一幕（含目标与退出条件） */
export interface ModuleNarrativeAct extends NarrativeActBrief {
  goal?: string;
  exitCriteria?: string;
}

/** KP 侧：一个节点（含全部提示） */
export interface ModuleNarrativeBeat extends NarrativeBeatBrief {
  goal?: string;
  triggerHints?: string[];
  checkHints?: string[];
  onEnterHint?: string;
  onResolveHint?: string;
}

/** KP 侧回包（全量节点树） */
export interface ModuleNarrative {
  moduleId: string;
  duties: string[];
  acts: ModuleNarrativeAct[];
  beats: ModuleNarrativeBeat[];
}

/** 拉当前房间的叙事进度 + 标题树（公开接口，玩家也能调） */
export async function fetchRoomNarrative(
  roomId: string,
  deps: FetchDeps,
): Promise<ApiResult<RoomNarrative>> {
  return adminRequestJson<RoomNarrative>(
    `/rooms/${encodeURIComponent(roomId)}/narrative`,
    { method: 'GET' },
    deps,
  );
}

/** 拉模组的全量节点树（管理面，KP 用；缺令牌时 401 → 提示去 KP 控制台填） */
export async function fetchModuleNarrative(
  moduleId: string,
  deps: FetchDeps,
): Promise<ApiResult<ModuleNarrative>> {
  return adminRequestJson<ModuleNarrative>(
    `/modules/${encodeURIComponent(moduleId)}/narrative`,
    { method: 'GET' },
    deps,
  );
}
