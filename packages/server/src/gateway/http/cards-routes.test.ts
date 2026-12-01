import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createDataLayout, type DataLayout } from '../../adapters/storage/layout.js';
import { registerMonsterRoutes } from './monsters.js';
import { registerPcCardRoutes } from './pc-cards.js';
import { registerPcRoutes } from './pcs.js';
import { createRoom, readRoomFile, saveRoomFile } from '../../domain/session/rooms.js';
import { createSession } from '../../domain/session/sessions.js';
import { addMember } from '../../domain/session/members.js';
import { readStateBoard, applyStatePatch, saveStateBoard } from '../../domain/stateboard/board.js';
import { readRoomRoster } from '../../domain/stateboard/declare.js';
import { initMap } from '../../domain/battlemap/map.js';
import { ROSTER_EDIT_BLOCKED_MESSAGE, type StateBoardPc } from '@behindveil/shared';

/**
 * 怪物卡 / 人物卡的路由（M15/M16）。
 *
 * 这两个模块之前只有域层测试，HTTP 层几乎没覆盖——但「卡能不能建、能不能放到
 * 桌上、能不能存/读」正是玩家实际点的那几下，所以补上端到端的路由验证。
 */

const SETTINGS = {
  provider: 'openai-compat',
  model: 'x',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
  contextWindowTokens: 32768,
  outputReserveTokens: 2048,
};

const SHEET = {
  rulebook: 'dnd5e' as const,
  playerName: '阿尔德里克',
  occupation: '战士',
  abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
  proficiencyBonus: 2,
  ac: 18,
  hp: { max: 28, current: 28 },
  proficientSkills: [],
  proficientSaves: [],
  classId: 'fighter' as const,
  level: 3,
};

const GOBLIN_CARD = {
  name: '地精',
  cr: '1/4',
  ac: 15,
  hpExpr: '2d6',
  attackBonus: 4,
  damageExpr: '1d6+2',
  notes: '会跑',
};

let dir: string;
let layout: DataLayout;
let app: FastifyInstance;
let roomId: string;
let sessionId: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bv-cards-'));
  layout = createDataLayout(dir);
  app = Fastify({ logger: false });
  registerMonsterRoutes(app, { layout });
  registerPcCardRoutes(app, { layout });
  // 从桌上存卡要先能声明 PC，所以把声明路由也挂上
  registerPcRoutes(app, { layout, adminToken: undefined });
  await app.ready();

  const room = await createRoom(layout, {
    name: '测试房',
    memberLimit: 4,
    hostName: 'Host',
  } as never);
  roomId = room.id;
  const session = await createSession(layout, roomId, {
    moduleId: 'lost-mine-of-phandelver-5e',
    settings: SETTINGS as never,
    initState: undefined,
    rulebook: 'dnd5e',
  } as never);
  sessionId = session.id;
  const rf = await readRoomFile(layout, roomId);
  await saveRoomFile(layout, { ...rf!, activeSessionId: sessionId });
});

afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true });
});

describe('怪物卡路由', () => {
  it('建卡 → 列表 → 读回 → 删卡', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/monster-cards',
      payload: GOBLIN_CARD,
    });
    expect(created.statusCode).toBe(201);
    const card = created.json() as { id: string; name: string; ac: number };
    expect(card.name).toBe('地精');
    expect(card.ac).toBe(15);

    const list = await app.inject({ method: 'GET', url: '/monster-cards' });
    expect((list.json() as unknown[]).length).toBe(1);

    const read = await app.inject({ method: 'GET', url: `/monster-cards/${card.id}` });
    expect(read.statusCode).toBe(200);

    const del = await app.inject({ method: 'DELETE', url: `/monster-cards/${card.id}` });
    expect(del.statusCode).toBe(204);
    const gone = await app.inject({ method: 'GET', url: `/monster-cards/${card.id}` });
    expect(gone.statusCode).toBe(404);
  });

  it('字段非法时 400 并说明原因', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/monster-cards',
      payload: { ...GOBLIN_CARD, ac: 99 },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message.length).toBeGreaterThan(0);
  });

  it('放桌：按 hpExpr 掷出实际血量并写入状态板', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/monster-cards',
      payload: GOBLIN_CARD,
    });
    const card = created.json() as { id: string };

    const placed = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/monsters`,
      payload: { cardId: card.id, count: 2 },
    });
    expect(placed.statusCode).toBe(201);
    const body = placed.json() as {
      added: Array<{ id: string; hp: { max: number; current: number } }>;
      stateBoard: { monsters: Record<string, unknown> };
    };
    expect(body.added).toHaveLength(2);
    for (const m of body.added) {
      expect(m.hp.max).toBeGreaterThanOrEqual(2);
      expect(m.hp.current).toBe(m.hp.max);
    }
    expect(Object.keys(body.stateBoard.monsters)).toHaveLength(2);
  });

  it('未开团时放桌被拒', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/monster-cards',
      payload: GOBLIN_CARD,
    });
    const card = created.json() as { id: string };
    const rf = await readRoomFile(layout, roomId);
    await saveRoomFile(layout, { ...rf!, activeSessionId: null });
    const res = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/monsters`,
      payload: { cardId: card.id },
    });
    expect(res.statusCode).toBe(400);
  });

  it('卡不存在时放桌 404', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/monsters`,
      payload: { cardId: 'nope' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('清场：怪物从状态板移除', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/monster-cards',
      payload: GOBLIN_CARD,
    });
    const card = created.json() as { id: string };
    await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/monsters`,
      payload: { cardId: card.id, count: 1 },
    });
    const cleared = await app.inject({ method: 'DELETE', url: `/rooms/${roomId}/monsters` });
    expect(cleared.statusCode).toBe(204);
    const board = await readStateBoard(layout, roomId, sessionId);
    expect(Object.keys(board.monsters ?? {})).toHaveLength(0);
  });

  /**
   * 清场必须同时摘掉地图棋子（2026-10-31 试跑发现的幽灵棋子缺陷）。
   *
   * 修的是什么：`DELETE /rooms/:id/monsters` 只清状态板的 `monsters`，没像 POST
   * 那样调 `syncTokens`。后果是怪物没了、棋子还在——地图上留着几个没有 HP、
   * 标签退化成 id 的幽灵棋子，要等切图或移动才消失。
   */
  it('清场同时摘掉地图上的怪物棋子（不留幽灵棋子）', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/monster-cards',
      payload: GOBLIN_CARD,
    });
    const card = created.json() as { id: string };

    // 直接给状态板装一张地图（地图创建走 socket 的 map:create，这里只关心清场的
    // 棋子对称性，用 domain 的 initMap 造一张等价的地图即可）
    const base = await readStateBoard(layout, roomId, sessionId);
    const withMap = applyStatePatch(
      base,
      {
        map: initMap({
          name: '遭遇图',
          // asset 必须非空（StateBoardSchema 的 map.asset 有 min(1)）：
          // 这里用任意占位路径即可，本用例只关心棋子的增删对称性
          asset: 'maps/placeholder.webp',
          grid: { cols: 8, rows: 6, ftPerCell: 5 },
          pcs: Object.keys(base.pcs).map((id) => ({ id })),
          monsters: [],
        }),
      },
      base.version,
    );
    if (withMap.ok) await saveStateBoard(layout, roomId, sessionId, withMap.next);

    const placed = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/monsters`,
      payload: { cardId: card.id, count: 2 },
    });
    expect(placed.statusCode).toBe(201);

    const before = await readStateBoard(layout, roomId, sessionId);
    const monTokensBefore = (before.map?.tokens ?? []).filter((t) => t.id.startsWith('mon:'));
    expect(monTokensBefore.length, '放桌后地图上应有 2 个怪物棋子').toBe(2);

    await app.inject({ method: 'DELETE', url: `/rooms/${roomId}/monsters` });

    const after = await readStateBoard(layout, roomId, sessionId);
    expect(Object.keys(after.monsters ?? {})).toHaveLength(0);
    const monTokensAfter = (after.map?.tokens ?? []).filter((t) => t.id.startsWith('mon:'));
    expect(monTokensAfter.length, '清场后地图上不该再留怪物棋子').toBe(0);
  });
});

describe('人物卡路由', () => {
  let memberId: string;

  beforeEach(async () => {
    const member = await addMember(layout, roomId, { name: '甲', role: 'player' } as never);
    memberId = (member as { id: string }).id;
  });

  it('存卡 → 列表 → 读回 → 载入到成员', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/pc-cards',
      payload: { sheet: { ...SHEET, hp: { max: 28, current: 5 } } },
    });
    expect(created.statusCode).toBe(201);
    const card = created.json() as { id: string; sheet: { hp: { current: number; max: number } } };
    // 存卡时 HP 归满（卡是模板不是存档）
    expect(card.sheet.hp.current).toBe(card.sheet.hp.max);

    const list = await app.inject({ method: 'GET', url: '/pc-cards' });
    expect((list.json() as unknown[]).length).toBe(1);

    const loaded = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/pcs/${memberId}/load-from-card`,
      payload: { cardId: card.id },
    });
    expect(loaded.statusCode).toBe(201);
    expect((loaded.json() as { sheet: { playerName: string } }).sheet.playerName).toBe(
      '阿尔德里克',
    );
  });

  it('从桌上存卡（直接拿成员当前角色）', async () => {
    await app.inject({
      method: 'PUT',
      url: `/rooms/${roomId}/pcs/${memberId}`,
      payload: { sheet: SHEET },
    });
    const saved = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/pcs/${memberId}/save-to-card`,
      payload: { name: '老兵' },
    });
    expect(saved.statusCode).toBe(201);
    expect((saved.json() as { name: string }).name).toBe('老兵');
  });

  it('成员未声明角色时从桌上存卡 404', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/pcs/${memberId}/save-to-card`,
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });

  /**
   * 2026-11-05 回归（真实浏览器试跑实测）：存卡要存「**当前状态**」，不是开团时的旧声明。
   *
   * **问题**：`save-to-card` 原来只读**名册**（`roster.json`）⇒ 开团后玩家在状态板上
   * **升级**（`level-up` **只写 `board.pcs`**！）、改装备、加物品 —— 这些**全都不在名册里**
   * ⇒ 存出来的卡等级/熟练/生命上限**全是旧的**，而玩家期待的是「我现在的样子」。
   *
   * ⇒ 改成读**当前会话的状态板**（会话态字段照旧不进卡）。
   */
  describe('save-to-card 存的是「当前状态」（2026-11-05）', () => {
    /** 先在名册里声明一份（存卡要求「名册里有声明」） */
    async function declareInRoster(): Promise<void> {
      await app.inject({
        method: 'PUT',
        url: `/rooms/${roomId}/pcs/${memberId}`,
        payload: { sheet: SHEET },
      });
    }

    /** 把该成员摆到状态板上，并按 `over` 改他的角色卡 */
    async function putOnBoardWith(over: Record<string, unknown>): Promise<void> {
      await declareInRoster();
      const board = await readStateBoard(layout, roomId, sessionId);
      await saveStateBoard(layout, roomId, sessionId, {
        ...board,
        pcs: {
          ...board.pcs,
          [memberId]: {
            sheet: { ...SHEET, ...over } as StateBoardPc['sheet'],
            conditions: [],
            resources: [],
          },
        },
      });
    }

    it('状态板上升级过 ⇒ 存出来的卡带新等级与新熟练', async () => {
      // 名册里声明的是 3 级（见 SHEET）；状态板上已经升到 5 级
      await putOnBoardWith({
        level: 5,
        proficiencyBonus: 3,
        hp: { max: 40, current: 40 },
      });

      const res = await app.inject({
        method: 'POST',
        url: `/rooms/${roomId}/pcs/${memberId}/save-to-card`,
        payload: { name: '升过级的卡' },
      });
      expect(res.statusCode).toBe(201);
      const card = res.json() as { sheet: { level?: number; proficiencyBonus?: number } };
      expect(card.sheet.level).toBe(5);
      expect(card.sheet.proficiencyBonus).toBe(3);
    });

    it('状态板上换过装备 ⇒ 存出来的卡带新装备', async () => {
      await putOnBoardWith({
        weapons: [{ name: '巨剑', damageExpr: '2d6', damageType: 'slashing' }],
      });

      const res = await app.inject({
        method: 'POST',
        url: `/rooms/${roomId}/pcs/${memberId}/save-to-card`,
        payload: { name: '换过装备的卡' },
      });
      expect(res.statusCode).toBe(201);
      const card = res.json() as { sheet: { weapons?: Array<{ name: string }> } };
      expect(card.sheet.weapons?.[0]?.name).toBe('巨剑');
    });

    it('会话态不进卡：当前 HP 拉满、临时生命与死亡豁免清掉', async () => {
      await putOnBoardWith({
        hp: { max: 28, current: 5 },
        tempHp: 9,
        deathSaves: { successes: 0, failures: 2, stable: false, dead: false },
      });

      const res = await app.inject({
        method: 'POST',
        url: `/rooms/${roomId}/pcs/${memberId}/save-to-card`,
        payload: { name: '残血卡' },
      });
      expect(res.statusCode).toBe(201);
      const card = res.json() as {
        sheet: { hp: { current: number; max: number }; tempHp?: number; deathSaves?: unknown };
      };
      expect(card.sheet.hp.current).toBe(card.sheet.hp.max); // 拉满
      expect(card.sheet.tempHp).toBeUndefined();
      expect(card.sheet.deathSaves).toBeUndefined();
    });

    it('没有当前会话（未开团）⇒ 回退读名册声明', async () => {
      const rf = await readRoomFile(layout, roomId);
      await saveRoomFile(layout, { ...rf!, activeSessionId: null });
      await app.inject({
        method: 'PUT',
        url: `/rooms/${roomId}/pcs/${memberId}`,
        payload: { sheet: SHEET },
      });

      const res = await app.inject({
        method: 'POST',
        url: `/rooms/${roomId}/pcs/${memberId}/save-to-card`,
        payload: { name: '开团前的卡' },
      });
      expect(res.statusCode).toBe(201);
      const card = res.json() as { sheet: { level?: number } };
      expect(card.sheet.level).toBe(SHEET.level);
    });
  });

  it('载入不存在的卡 404；成员不存在 400', async () => {
    const noCard = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/pcs/${memberId}/load-from-card`,
      payload: { cardId: 'ghost' },
    });
    expect(noCard.statusCode).toBe(404);

    const noMember = await app.inject({
      method: 'POST',
      url: `/rooms/${roomId}/pcs/ghost/load-from-card`,
      payload: { cardId: 'x' },
    });
    expect(noMember.statusCode).toBe(400);
  });

  /**
   * 2026-11-05 回归（真实浏览器试跑实测）：`load-from-card` **必须走名册守卫**。
   *
   * **问题**：它原来不走 ⇒ 已开团、且该成员**已在当前会话的状态板上**时，
   * 它照样回 **201**、名册也真写了 —— 但**本场的角色一点没变**
   * （状态板只在开团那一刻按名册装配一次）⇒ 界面显示「已把「X」写入该成员的角色声明」
   * （**报成功**），而玩家那边**什么都没变** ⇒ **静默无效**。
   *
   * **修法**：与 `PUT /rooms/:id/pcs/:memberId`、`DELETE …` **同一口径**回 409
   * （复用共享层的 `rosterEditBlockReason` / `ROSTER_EDIT_BLOCKED_MESSAGE`）。
   */
  describe('load-from-card 的名册守卫（P2-21 同口径）', () => {
    /** 把该成员摆成「已在当前会话板上」的样子（正是 `sync-to-board` 之后的形态） */
    async function putOnBoard(id: string): Promise<void> {
      const board = await readStateBoard(layout, roomId, sessionId);
      await saveStateBoard(layout, roomId, sessionId, {
        ...board,
        pcs: {
          ...board.pcs,
          [id]: { sheet: SHEET, conditions: [], resources: [] },
        },
      });
    }

    it('该成员已在当前会话板上 → 409 拒绝（不报成功、不写名册）', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/pc-cards',
        payload: { sheet: { ...SHEET, playerName: '换的卡' } },
      });
      const card = created.json() as { id: string };
      await putOnBoard(memberId);

      const res = await app.inject({
        method: 'POST',
        url: `/rooms/${roomId}/pcs/${memberId}/load-from-card`,
        payload: { cardId: card.id },
      });
      expect(res.statusCode).toBe(409);
      // 拒绝文案与界面禁用原因**同源**（共享层那一句）
      expect((res.json() as { message: string }).message).toBe(ROSTER_EDIT_BLOCKED_MESSAGE);
      expect((res.json() as { message: string }).message).toContain('重开团');

      // 关键：**名册也没被改**（拒绝必须是无损的）
      const roster = await readRoomRoster(layout, roomId);
      expect(roster.pcs[memberId]).toBeUndefined();
    });

    it('开团后但该成员还没进会话 → 放行（中途加入者那条路不能被关掉）', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/pc-cards',
        payload: { sheet: { ...SHEET, playerName: '后到的卡' } },
      });
      const card = created.json() as { id: string };

      const res = await app.inject({
        method: 'POST',
        url: `/rooms/${roomId}/pcs/${memberId}/load-from-card`,
        payload: { cardId: card.id },
      });
      expect(res.statusCode).toBe(201);
      const roster = await readRoomRoster(layout, roomId);
      expect(roster.pcs[memberId]?.sheet.playerName).toBe('后到的卡');
    });

    it('未开团 → 放行（开团那一刻一并装配）', async () => {
      const rf = await readRoomFile(layout, roomId);
      await saveRoomFile(layout, { ...rf!, activeSessionId: null });
      const created = await app.inject({
        method: 'POST',
        url: '/pc-cards',
        payload: { sheet: { ...SHEET, playerName: '开团前存的卡' } },
      });
      const card = created.json() as { id: string };

      const res = await app.inject({
        method: 'POST',
        url: `/rooms/${roomId}/pcs/${memberId}/load-from-card`,
        payload: { cardId: card.id },
      });
      expect(res.statusCode).toBe(201);
    });

    it('载入不把人物卡库 id 写进名册的 cardId（那是社区卡库的字段，语义地雷）', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/pc-cards',
        payload: { sheet: { ...SHEET, playerName: '语义测试' } },
      });
      const card = created.json() as { id: string };

      const res = await app.inject({
        method: 'POST',
        url: `/rooms/${roomId}/pcs/${memberId}/load-from-card`,
        payload: { cardId: card.id },
      });
      expect(res.statusCode).toBe(201);

      // 名册里**不该**有 cardId（`DeclaredPcSchema.cardId` 的注释写的是「社区卡库文件名」）
      const roster = await readRoomRoster(layout, roomId);
      expect(roster.pcs[memberId]?.cardId).toBeUndefined();
      // 但**回包**要带回人物卡库 id（界面要用它显示是哪张卡）
      expect((res.json() as { cardId: string }).cardId).toBe(card.id);
    });
  });

  it('删卡', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/pc-cards',
      payload: { sheet: SHEET },
    });
    const card = created.json() as { id: string };
    const del = await app.inject({ method: 'DELETE', url: `/pc-cards/${card.id}` });
    expect(del.statusCode).toBe(204);
    const gone = await app.inject({ method: 'GET', url: `/pc-cards/${card.id}` });
    expect(gone.statusCode).toBe(404);
  });
});
