import { RoomSchema, type Room, type SessionSettings } from '@behindveil/shared';
import { z } from 'zod';
import { ArchiveJsonStore } from '../../adapters/storage/archive-store.js';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { readdir, rm } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { generateHostToken, generateInviteCode, generateRoomId } from './ids.js';

/**
 * Room 仓库（T-M1-01，TDD §3.1/§6）：room.json 落盘 + 邀请码/配置管理。
 * room.json 在 Room 之外多存一个 hostToken（开放问题①默认方案）——
 * 它是服务端机密，任何 HTTP 响应 / Socket 广播都必须经 toPublicRoom 剥离。
 */

const RoomFileSchema = RoomSchema.extend({ hostToken: z.string() });
export { RoomFileSchema };
export type RoomFile = z.infer<typeof RoomFileSchema>;

export function toPublicRoom(file: RoomFile): Room {
  const { hostToken: _hostToken, ...room } = file;
  return room;
}

export interface CreateRoomInput {
  name: string;
  memberLimit?: number;
  defaultSessionSettings?: SessionSettings;
}

export async function createRoom(layout: DataLayout, input: CreateRoomInput): Promise<RoomFile> {
  const room: RoomFile = {
    id: generateRoomId(),
    name: input.name,
    createdAt: new Date().toISOString(),
    inviteCode: generateInviteCode(),
    activeSessionId: null,
    memberLimit: input.memberLimit ?? 8,
    ...(input.defaultSessionSettings
      ? { defaultSessionSettings: input.defaultSessionSettings }
      : {}),
    hostToken: generateHostToken(),
  };
  await saveRoomFile(layout, room);
  return room;
}

export async function saveRoomFile(layout: DataLayout, room: RoomFile): Promise<void> {
  await new ArchiveJsonStore(layout.roomFile(room.id), 'room').write(room);
}

/** 缺失或校验失败一律返回 null（损坏文件的告警由启动恢复负责） */
export async function readRoomFile(layout: DataLayout, roomId: string): Promise<RoomFile | null> {
  const json = await new ArchiveJsonStore(layout.roomFile(roomId), 'room').read();
  if (json === null) return null;
  const parsed = RoomFileSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export async function listRoomFiles(layout: DataLayout): Promise<RoomFile[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(layout.roomsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const rooms: RoomFile[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const room = await readRoomFile(layout, entry.name);
    if (room) rooms.push(room);
  }
  return rooms;
}

export async function findByInviteCode(
  layout: DataLayout,
  inviteCode: string,
): Promise<RoomFile | null> {
  const rooms = await listRoomFiles(layout);
  return rooms.find((room) => room.inviteCode === inviteCode) ?? null;
}

export async function resetInviteCode(layout: DataLayout, roomId: string): Promise<string | null> {
  const room = await readRoomFile(layout, roomId);
  if (!room) return null;
  room.inviteCode = generateInviteCode();
  await saveRoomFile(layout, room);
  return room.inviteCode;
}

export interface RoomSettingsPatch {
  name?: string;
  memberLimit?: number;
  defaultSessionSettings?: SessionSettings;
}

export async function updateRoomSettings(
  layout: DataLayout,
  roomId: string,
  patch: RoomSettingsPatch,
): Promise<RoomFile | null> {
  const room = await readRoomFile(layout, roomId);
  if (!room) return null;
  if (patch.name !== undefined) room.name = patch.name;
  if (patch.memberLimit !== undefined) room.memberLimit = patch.memberLimit;
  if (patch.defaultSessionSettings !== undefined) {
    room.defaultSessionSettings = patch.defaultSessionSettings;
  }
  await saveRoomFile(layout, room);
  return room;
}

/**
 * **删除房间**（P2-31）：`data/rooms/<roomId>/` 整个目录（房间文件 + 名册 +
 * 全部会话的 messages/state/世界书/向量缓存）。
 *
 * ## 不做备份（有意）
 * 备份会把「删了」变成「藏起来」✗ —— 用户以为删干净了、其实数据还在。
 * 本仓的备份口径是「用户自己复制 `data/` 目录」（见 AGENTS.md），
 * 所以这里是**真的删** ✓。调用方（路由）负责记一条日志 ✓。
 *
 * ## 跨房间引用（本次**不**清理，理由逐项）
 * - `data/index/global.jsonl`：**派生、append-only**，官方口径是「损坏即 `aidle-reindex` 重建」；
 *   且 Windows 下网关的 `GlobalIndex` 常开该文件句柄，`rm` 会失败 ⇒ 不清（**已知项**，见 docs）。
 * - `data/index/backup-cursor.json`：按文件路径记偏移，热备是「源删→镜像删」，自动收敛 ✓。
 * - `data/logs/audit-dice.jsonl`：骰子审计流水，**有意保留**（删房不抹审计）。
 *
 * @returns 被删除的房间（供调用方记日志）；`null` = 房间不存在或 id 不合法。
 */
export async function deleteRoom(layout: DataLayout, roomId: string): Promise<RoomFile | null> {
  /**
   * **防路径穿越**：`layout.roomDir(roomId)` 是 `join(roomsDir, roomId)` ⇒ 传 `../cards`
   * 会逃出 `rooms/` 去删别的东西 ✗。roomId 由 `generateRoomId()` 产出（字母数字短串），
   * 这里按白名单拒掉任何含 `/`、`\`、`.` 的输入 ✓。
   */
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(roomId)) return null;
  const room = await readRoomFile(layout, roomId);
  if (!room) return null;
  await rm(layout.roomDir(roomId), { recursive: true, force: true });
  return room;
}
