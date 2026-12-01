import { describe, expect, it } from 'vitest';
import { snapshotRestoresBoard } from './socket.js';

/**
 * P2-30：回滚时「要不要把状态板恢复到快照」的判据。
 *
 * 关键在**零迁移语义**：旧快照没有 `boardChanged` 字段 ⇒ 必须按 `true`（恢复板）处理，
 * 保持原行为 —— **`undefined` 在这里的含义是「旧快照，按保守处理」，不是「false」** ✗。
 * （这与「`undefined` 有两种含义」那类病同族：同一个 `undefined` 不能既表示「没有该字段」
 *  又表示「该字段的值是 false」。）
 */
describe('P2-30 snapshotRestoresBoard', () => {
  it('boardChanged:true ⇒ 恢复板', () => {
    expect(snapshotRestoresBoard({ boardChanged: true })).toBe(true);
  });

  it('boardChanged:false ⇒ **不**恢复板（只退进度）', () => {
    expect(snapshotRestoresBoard({ boardChanged: false })).toBe(false);
  });

  it('**旧快照没有该字段（undefined）⇒ 按 true**（零迁移 + 保守）', () => {
    expect(snapshotRestoresBoard({})).toBe(true);
    expect(snapshotRestoresBoard({ boardChanged: undefined })).toBe(true);
  });
});
