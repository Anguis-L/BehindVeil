import Fastify from 'fastify';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  cellsOverlap,
  type Monster,
  type SessionSettings,
  type StateBoard,
  type TokenState,
} from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../../adapters/storage/layout.js';
import { occupiedCells } from '../../domain/combat/area.js';
import { saveMonsterCard } from '../../domain/monster/library.js';
import { createRoom } from '../../domain/session/rooms.js';
import { createSession } from '../../domain/session/sessions.js';
import { readStateBoard, saveStateBoard } from '../../domain/stateboard/board.js';
import { registerMonsterRoutes } from './monsters.js';

/**
 * P1-9：**放桌后，令牌必须带着卡上的体型 `size`**。
 *
 * ## 这条链原来断在哪（四环只断一环）
 *
 * schema 有 `size` ✓ → 卡库 28 张卡全填了 ✓ → 卡→实例 `library.ts` 拷了 ✓ →
 * **实例 → 令牌** ✗：`syncTokens` 的怪物参数**根本收不下 `size`**（类型层面就关了门），
 * 且落点选择 `firstFreeCell` 硬编码 `size: 1`。
 * ⇒ LMoP 的青龙/枭熊/食人魔/巨蜘蛛在板上**只占 1 格** ⇒ **距离与掩体全错**。
 *
 * ## 本用例走**真 REST**（`POST /rooms/:id/monsters`）
 *
 * 这是页面「放桌」按钮打的那条路 ✓：卡 → 实例（`spawnMonsters`）→ `syncTokens` → 状态板。
 * 断言读到的是**落盘后的状态板**（不是函数返回值），所以「接线断了」这类回归会被抓住 ✓
 * ——**只测 `syncTokens` 自由函数是抓不住的**（那正是本缺陷发生的位置：调用方与类型，不是函数内部）。
 */

const ROOT = fileURLToPath(new URL('../../../../..', import.meta.url));

const created: string[] = [];
let layout: DataLayout;

const SETTINGS: SessionSettings = {
  provider: 'mock',
  model: 'mock',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
  contextWindowTokens: 32768,
  outputReserveTokens: 2048,
};

afterAll(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** 起一台只有怪物路由的实例 + 一份空数据目录（会话与房间用域函数直接建，见下） */
async function setup(): Promise<{
  app: ReturnType<typeof Fastify>;
  roomId: string;
  sessionId: string;
}> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'bv-mon-size-'));
  created.push(dataDir);
  layout = createDataLayout(dataDir);

  const app = Fastify({ logger: false });
  registerMonsterRoutes(app, { layout });
  await app.ready();

  const room = await createRoom(layout, { name: '体型验收房' });
  const session = await createSession(layout, room.id, {
    moduleId: 'test-module',
    settings: SETTINGS,
    rulebook: 'dnd5e',
  });
  // 一块空地图：`syncTokens` 只在有地图时才摆棋子（无图 = 放桌不摆位 ✓ 既有口径）
  await saveStateBoard(layout, room.id, session.id, {
    version: 0,
    pcs: {},
    scene: { name: '', time: '', publicDesc: '' },
    facts: [],
    map: {
      name: '洞穴',
      asset: 'maps/cave.webp',
      grid: { cols: 10, rows: 8, ftPerCell: 5 },
      tokens: [],
      hazards: [],
      pois: [],
      playerVisible: true,
    },
    updatedAt: new Date().toISOString(),
  });
  return { app, roomId: room.id, sessionId: session.id };
}

/** 用**真卡文件**建卡（不手抄 fixture：卡 schema 改了这里会立刻红，不会静默漂） */
async function seedOwlbear(): Promise<void> {
  const raw = JSON.parse(
    await readFile(path.join(ROOT, 'examples/monster-cards/owlbear.json'), 'utf8'),
  ) as Record<string, unknown>;
  delete raw['id'];
  delete raw['createdAt'];
  const saved = await saveMonsterCard(layout, raw as Parameters<typeof saveMonsterCard>[1], {
    id: 'owlbear',
  });
  expect(saved.ok, '枭熊卡没建起来').toBe(true);
  // 前置断言：这张卡**确实**是 size 2 —— 否则后面的断言在测空气
  expect((saved as { card: { size?: number } }).card.size).toBe(2);
}

describe('POST /rooms/:roomId/monsters：放桌后令牌带着卡上的 size（P1-9）', () => {
  it('放两只枭熊（size 2）→ 令牌 size = 2、各占 4 格、**两块占地不重叠**', async () => {
    const { app, roomId, sessionId } = await setup();
    await seedOwlbear();

    const res = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/monsters`,
      payload: { cardId: 'owlbear', count: 2 },
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as { added: Monster[] };
    expect(body.added).toHaveLength(2);

    // 读到的是**落盘后**的状态板：接线断了这里就是 1 ✗
    const board: StateBoard = await readStateBoard(layout, roomId, sessionId);
    const tokens = (board.map?.tokens ?? []).filter((t: TokenState) => t.id.startsWith('mon:'));
    expect(tokens, '两只枭熊都该有棋子').toHaveLength(2);
    for (const t of tokens) {
      expect(t.size, '令牌必须带着卡上的体型（这正是原来断掉的那一环）').toBe(2);
      expect(occupiedCells(t), '2×2 = 四格').toHaveLength(4);
    }
    // 落点选择也按 size：两只 2×2 **不许互相压住**（第一半 + 第二半一起验）
    expect(cellsOverlap(tokens[0]!, tokens[1]!), '两只枭熊的占地不许重叠').toBe(false);
  });

  it('size 1 的怪物与既有行为一致（不回归）', async () => {
    const { app, roomId, sessionId } = await setup();
    // 一张 size 1 的卡（同一个真卡文件的其它字段，只把 size 改成 1）
    const raw = JSON.parse(
      await readFile(path.join(ROOT, 'examples/monster-cards/goblin.json'), 'utf8'),
    ) as Record<string, unknown>;
    delete raw['id'];
    delete raw['createdAt'];
    await saveMonsterCard(layout, raw as Parameters<typeof saveMonsterCard>[1], { id: 'goblin' });

    const res = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/monsters`,
      payload: { cardId: 'goblin', count: 1 },
    });
    expect(res.statusCode, res.body).toBe(201);

    const board = await readStateBoard(layout, roomId, sessionId);
    const token = (board.map?.tokens ?? []).find((t: TokenState) => t.id.startsWith('mon:'));
    expect(token?.size ?? 1, 'size 1 的怪照旧占 1 格').toBe(1);
    expect(occupiedCells(token!)).toEqual([token!.cell]);
  });
});
