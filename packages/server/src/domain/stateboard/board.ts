import { StateBoardSchema, type StateBoard, type StatePatch } from '@behindveil/shared';
import { ArchiveJsonStore } from '../../adapters/storage/archive-store.js';
import type { DataLayout } from '../../adapters/storage/layout.js';

/**
 * 状态板仓库（T-M5-06，TDD §3.7/§5.5 / SDD §3.7）。
 *
 * 读：state.json 缺失或损坏时以空板兜底（预览与写路径都不因状态板挂掉）；
 * 写：JsonStore 原子写（tmp+rename，CODING_STANDARDS §2.3）。
 * 乐观锁（E-ST-01）：version 比对收在纯函数 applyStatePatch 内；
 * 并发安全由网关房间串行队列保证（v1 单进程，与消息主链路同一把队）。
 */

const EMPTY_UPDATED_AT = '1970-01-01T00:00:00.000Z';

/** 空板兜底（预览 T-M2-05 同款哨兵时间；写路径兜底后首个 patch 会刷新 updatedAt） */
export function emptyStateBoard(): StateBoard {
  return {
    version: 0,
    pcs: {},
    scene: { name: '', time: '', publicDesc: '' },
    facts: [],
    updatedAt: EMPTY_UPDATED_AT,
  };
}

export async function readStateBoard(
  layout: DataLayout,
  roomId: string,
  sessionId: string,
): Promise<StateBoard> {
  // 版本不符/损坏 JSON 抛错（由调用方降级）：状态板挂掉不该挡预览与写路径，空板兜底
  const raw = await new ArchiveJsonStore(layout.stateFile(roomId, sessionId), 'state')
    .read()
    .catch(() => null);
  const parsed = StateBoardSchema.safeParse(raw);
  return parsed.success ? parsed.data : emptyStateBoard();
}

export async function saveStateBoard(
  layout: DataLayout,
  roomId: string,
  sessionId: string,
  board: StateBoard,
): Promise<void> {
  await new ArchiveJsonStore(layout.stateFile(roomId, sessionId), 'state').write(board);
}

export type StatePatchResult =
  { ok: true; next: StateBoard } | { ok: false; code: 'E-ST-01'; current: StateBoard };

/**
 * 乐观锁补丁（TC-FR-09-001）：expectedVersion 落后即拒绝（E-ST-01），返回当前板
 * 供调用方广播最新版；命中则整字段覆盖并 version+1。patch 缺省字段保留原值。
 */
export function applyStatePatch(
  board: StateBoard,
  patch: StatePatch,
  expectedVersion: number,
): StatePatchResult {
  if (board.version !== expectedVersion) {
    return { ok: false, code: 'E-ST-01', current: board };
  }
  // patch.pcs 是「按键合并」：引擎补丁（sanity/hp/resource）只携带目标 PC 一条，
  // 整表替换会把同板其他 PC 静默抹掉（模拟实团回归 TC：board.test.ts 多 PC 用例）。
  // 同键条目仍按整体覆盖语义替换（不深合并），patch 缺省 pcs 时保留原表。
  const next = StateBoardSchema.parse({
    version: board.version + 1,
    pcs: patch.pcs ? { ...board.pcs, ...patch.pcs } : board.pcs,
    scene: patch.scene ?? board.scene,
    facts: patch.facts ?? board.facts,
    // 怪物集合（M15）：整表替换语义（Host 增删改都走这里）
    monsters: patch.monsters ?? board.monsters,
    // 战术地图（M17）：整表替换（建图/移动/揭示都走这里）
    map: patch.map ?? board.map,
    // 会话地图库（M17 续作）：整表替换。漏了这一行会导致「切图后地图库丢失」——
    // 表现为切走再切回找不到已存地图（与 map 当初漏合并同一个坑）。
    mapLibrary: patch.mapLibrary ?? board.mapLibrary,
    updatedAt: new Date().toISOString(),
  });
  return { ok: true, next };
}
