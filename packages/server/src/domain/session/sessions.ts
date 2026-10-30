import {
  SessionSchema,
  SessionSettingsSchema,
  StateBoardSchema,
  type Dnd2024ClassId,
  type GenericRule,
  type InitState,
  type NarrativeProgress,
  type Resource,
  type RuleBookId,
  type Session,
  type SessionSettings,
} from '@behindveil/shared';
import { readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { ArchiveJsonStore } from '../../adapters/storage/archive-store.js';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { loadSpellSlots } from '../dnd2024/spells.js';
import { slotResourcesFrom } from '../dnd2024/spellcasting.js';
import { readRoomRoster } from '../stateboard/declare.js';
import { readRoomFile, saveRoomFile } from './rooms.js';
import { generateSessionId } from './ids.js';

/**
 * Session 仓库（T-M1-01/07，TDD §3.1/§6）：session.json + state.json 初始化。
 * 一房多会话（FR-11）：开新会话自动结束当前活跃会话；activeSessionId 指向唯一活跃会话。
 */

export interface CreateSessionInput {
  moduleId: string;
  settings: SessionSettings;
  /** 模组 init-state（T-M5-05，TC-FR-10-003）：scene/facts 合入状态板初始值 */
  initState?: InitState;
  /** 规则书（v2 FR-20）：开团时由模组 KP 卡/manifest 定，缺省 coc7 */
  rulebook?: RuleBookId;
  /** generic 判定配置快照（v3 FR-40）：开团时自 KP 卡冻结；仅 rulebook='generic' 携带 */
  genericRule?: GenericRule;
}

async function saveSession(layout: DataLayout, roomId: string, session: Session): Promise<void> {
  await new ArchiveJsonStore(layout.sessionFile(roomId, session.id), 'session').write(session);
}

/**
 * 开新会话：自动结束当前活跃会话（endedAt 落今），写 session.json + 初始 state.json，
 * 并把 room.activeSessionId 指向新会话。
 * 初始 pcs 装自房间级 PC 声明（T-M5-04，SDD §5.1：声明 → 开团 → pcSheet 进状态板初始）。
 */
export async function createSession(
  layout: DataLayout,
  roomId: string,
  input: CreateSessionInput,
): Promise<Session> {
  const room = await readRoomFile(layout, roomId);
  if (!room) throw new Error(`房间不存在：${roomId}`);

  const now = new Date().toISOString();
  if (room.activeSessionId) {
    const previous = await readSession(layout, roomId, room.activeSessionId);
    if (previous && previous.endedAt === null) {
      previous.endedAt = now;
      await saveSession(layout, roomId, previous);
    }
  }

  const session: Session = SessionSchema.parse({
    id: generateSessionId(),
    roomId,
    moduleRef: input.moduleId,
    startedAt: now,
    endedAt: null,
    rulebook: input.rulebook ?? 'coc7',
    ...(input.genericRule ? { genericRule: input.genericRule } : {}),
    stateBoardVersion: 0,
    settings: input.settings,
  });
  await saveSession(layout, roomId, session);

  const roster = await readRoomRoster(layout, roomId);
  // 施法者的法术位初始化（M24）：开团时按规则书法术位表把 `resources` 铺好。
  //
  // 不铺的话，法师/术士等施法角色进桌后 `resources` 是空的，
  // 施法面板只会显示「没有可用的三环法术位」——玩家会以为功能坏了。
  // 规则数据缺失时静默跳过（返回空数组），不影响开团。
  const slotTable = await loadSpellSlots(layout).catch(() => null);
  const initialResourcesOf = (sheet: unknown): Resource[] => {
    const s = sheet as { rulebook?: string; classId?: string; level?: number };
    if (s.rulebook !== 'dnd5e' || s.classId === undefined) return [];
    return slotResourcesFrom(slotTable, s.classId as Dnd2024ClassId, s.level ?? 1);
  };
  const stateBoard = StateBoardSchema.parse({
    version: 0,
    pcs: Object.fromEntries(
      Object.entries(roster.pcs).map(([memberId, declared]) => [
        memberId,
        {
          sheet: declared.sheet,
          conditions: [],
          resources: initialResourcesOf(declared.sheet),
        },
      ]),
    ),
    // 模组 init-state（T-M5-05，TC-FR-10-003）：scene/facts 为模组定义的初始值
    scene: input.initState?.scene ?? { name: '', time: '', publicDesc: '' },
    facts: input.initState?.facts ?? [],
    updatedAt: now,
  });
  await new ArchiveJsonStore(layout.stateFile(roomId, session.id), 'state').write(stateBoard);

  room.activeSessionId = session.id;
  await saveRoomFile(layout, room);
  return session;
}

export async function readSession(
  layout: DataLayout,
  roomId: string,
  sessionId: string,
): Promise<Session | null> {
  const json = await new ArchiveJsonStore(layout.sessionFile(roomId, sessionId), 'session').read();
  if (json === null) return null;
  const parsed = SessionSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export async function listSessions(layout: DataLayout, roomId: string): Promise<Session[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(layout.sessionsDir(roomId), { withFileTypes: true });
  } catch {
    return [];
  }
  const sessions: Session[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const session = await readSession(layout, roomId, entry.name);
    if (session) sessions.push(session);
  }
  return sessions.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

/** 结束会话（T-M1-07）：endedAt 落今；若它是活跃会话则同时清空 activeSessionId */
export async function endSession(
  layout: DataLayout,
  roomId: string,
  sessionId: string,
): Promise<Session | null> {
  const session = await readSession(layout, roomId, sessionId);
  if (!session) return null;
  if (session.endedAt === null) {
    session.endedAt = new Date().toISOString();
    await saveSession(layout, roomId, session);
  }
  const room = await readRoomFile(layout, roomId);
  if (room && room.activeSessionId === sessionId) {
    room.activeSessionId = null;
    await saveRoomFile(layout, room);
  }
  return session;
}

/**
 * 会话级设置局部更新（T-M6-04 支撑端点，FR-13）。
 *
 * 与 `PATCH /rooms/{id}/settings` 的区别要分清：后者改的是房间**默认**设置，只影响
 * 之后新建的会话；本函数改的是**当前会话**的运行时设置，写回 session.json，
 * 下一次 LLM 调用即生效（temperature 取自会话设置、管线预算同读本字段）。
 *
 * 覆盖式合并后整体过 SessionSettingsSchema：contextWindowTokens / outputReserveTokens
 * 有默认值，老会话缺这两个字段时一并补齐。
 */
export async function updateSessionSettings(
  layout: DataLayout,
  roomId: string,
  sessionId: string,
  patch: Partial<SessionSettings>,
): Promise<Session | null> {
  const session = await readSession(layout, roomId, sessionId);
  if (!session) return null;
  const settings = SessionSettingsSchema.parse({ ...session.settings, ...patch });
  const updated: Session = { ...session, settings };
  await saveSession(layout, roomId, updated);
  return updated;
}

/** 切换活跃会话（T-M1-07）：仅允许指向本房已存在的会话（如复播旧团） */
export async function setActiveSession(
  layout: DataLayout,
  roomId: string,
  sessionId: string,
): Promise<Session | null> {
  const session = await readSession(layout, roomId, sessionId);
  if (!session) return null;
  const room = await readRoomFile(layout, roomId);
  if (!room) return null;
  room.activeSessionId = sessionId;
  await saveRoomFile(layout, room);
  return session;
}

/**
 * 梗概写回（v3 T-M11-04，FR-36 / D-01）：Host 确认后的 AI 梗概（或 Host 手编）落
 * session.synopsis。Host 权威保留——唯一写入口在这里，AI 只产提案不落盘。
 */
export async function updateSynopsis(
  layout: DataLayout,
  roomId: string,
  sessionId: string,
  synopsis: string,
): Promise<Session | null> {
  const session = await readSession(layout, roomId, sessionId);
  if (!session) return null;
  const updated: Session = { ...session, synopsis };
  await saveSession(layout, roomId, updated);
  return updated;
}

/**
 * 叙事进度写回（M14 / T-M14-03，决议 1：KP 声明推进，服务端记账，Host 可覆盖）。
 *
 * 与 synopsis 的差别在于**写者**：synopsis 只能 Host 写（AI 只产提案），
 * 而 narrativeProgress 由 KP 的 `narrative` op 直接推进——决议 1 明确否决了
 * 「Host 手动点」（真团里 Host 全程没动过状态板，E-06）。Host 的权威体现在
 * **可覆盖**：`updatedBy='host'` 的写入同样走这里，且回滚由 gateway 层负责。
 */
export async function updateNarrativeProgress(
  layout: DataLayout,
  roomId: string,
  sessionId: string,
  progress: NarrativeProgress,
): Promise<Session | null> {
  const session = await readSession(layout, roomId, sessionId);
  if (!session) return null;
  const updated: Session = { ...session, narrativeProgress: progress };
  await saveSession(layout, roomId, updated);
  return updated;
}
