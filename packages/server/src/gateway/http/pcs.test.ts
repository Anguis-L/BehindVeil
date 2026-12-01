import Fastify, { type FastifyInstance } from 'fastify';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Member, PCSheet, Room, SessionSettings, StateBoardPc } from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../../adapters/storage/layout.js';
import { saveCard } from '../../domain/character/library.js';
import { clearSpellCache } from '../../domain/dnd2024/spells.js';
import { addMember } from '../../domain/session/members.js';
import { createRoom } from '../../domain/session/rooms.js';
import { createSession, endSession } from '../../domain/session/sessions.js';
import { readStateBoard, saveStateBoard } from '../../domain/stateboard/board.js';
import { declarePc, readRoomRoster } from '../../domain/stateboard/declare.js';
import { createStateBoardRoster } from '../../domain/stateboard/roster.js';
import { registerPcRoutes } from './pcs.js';

/**
 * T-M5-04：PC 声明 REST。沿用 cards.test.ts 写法（open 实例 + secured 实例对拍门禁）。
 * 覆盖两条声明路径（卡库 pcSheet / 速建表）与非 PC 卡、未知成员/房间等失败分支。
 */

const created: string[] = [];
let layout: DataLayout;
let app: FastifyInstance;
let secured: FastifyInstance;
const ADMIN_TOKEN = 'secret-admin-456';

let roomId: string;
let memberId: string;

const SHEET = {
  playerName: '爱丽丝',
  occupation: '记者',
  str: 50,
  con: 60,
  siz: 55,
  dex: 70,
  app: 50,
  int: 75,
  pow: 55,
  edu: 80,
  luck: 40,
  hp: 11,
  mp: 11,
  san: 55,
  db: '0',
  build: '0',
  skills: { 侦查: 60 },
};

const pcCard = {
  spec: 'chara_card_v3',
  data: {
    name: '爱丽丝',
    description: '记者，眼神锐利。',
    scenario: '',
    first_mes: '',
    mes_example: '',
    extensions: { aidle: { rulebook: 'coc7', pcSheet: SHEET } },
  },
};

const kpCard = {
  spec: 'chara_card_v3',
  data: {
    name: '守秘人',
    description: '只叙述，不宣告判定。',
    scenario: '',
    first_mes: '',
    mes_example: '',
    extensions: { aidle: { rulebook: 'coc7' } },
  },
};

beforeAll(async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'bv-http-pcs-'));
  created.push(dataDir);
  layout = createDataLayout(dataDir);

  app = Fastify({ logger: false });
  registerPcRoutes(app, { layout, adminToken: undefined });
  await app.ready();

  secured = Fastify({ logger: false });
  registerPcRoutes(secured, { layout, adminToken: ADMIN_TOKEN });
  await secured.ready();

  const room: Room = await createRoom(layout, { name: '测试团' });
  roomId = room.id;
  const member: Member = await addMember(layout, roomId, { name: '玩家甲', role: 'player' });
  memberId = member.id;
});

afterAll(async () => {
  await Promise.all([app.close(), secured.close()]);
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}, 120_000);

describe('PUT /rooms/:roomId/pcs/:memberId', () => {
  it('cardId 路径：PC 卡 pcSheet 进名册，source=card 并带 cardId', async () => {
    const saved = await saveCard(layout, 'alice.json', Buffer.from(JSON.stringify(pcCard)));
    expect(saved.ok).toBe(true);
    const res = await app.inject({
      method: 'PUT',
      url: `/rooms/${roomId}/pcs/${memberId}`,
      payload: { cardId: 'alice.json' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ memberId, source: 'card', cardId: 'alice.json' });
    expect((res.json() as { sheet: { playerName: string } }).sheet.playerName).toBe('爱丽丝');
  });

  it('KP 卡（无 pcSheet）→ 400 E-CARD-01', async () => {
    await saveCard(layout, 'keeper.json', Buffer.from(JSON.stringify(kpCard)));
    const res = await app.inject({
      method: 'PUT',
      url: `/rooms/${roomId}/pcs/${memberId}`,
      payload: { cardId: 'keeper.json' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'E-CARD-01' });
  });

  it('卡不存在 → 400 E-CARD-01', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: `/rooms/${roomId}/pcs/${memberId}`,
      payload: { cardId: 'ghost.json' },
    });
    expect(res.json()).toMatchObject({ code: 'E-CARD-01' });
  });

  it('sheet 路径：无卡速建表直填，source=manual', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: `/rooms/${roomId}/pcs/${memberId}`,
      payload: { sheet: SHEET },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ memberId, source: 'manual' });
  });

  it.each([
    ['cardId 与 sheet 同给', { cardId: 'alice.json', sheet: SHEET }],
    ['cardId 与 sheet 都缺', {}],
  ])('%s → 400', async (_name, payload) => {
    const res = await app.inject({
      method: 'PUT',
      url: `/rooms/${roomId}/pcs/${memberId}`,
      payload,
    });
    expect(res.statusCode).toBe(400);
  });

  it('未知成员 → 400；未知房间 → 404', async () => {
    const missingMember = await app.inject({
      method: 'PUT',
      url: `/rooms/${roomId}/pcs/ghost-member`,
      payload: { sheet: SHEET },
    });
    expect(missingMember.statusCode).toBe(400);
    const missingRoom = await app.inject({
      method: 'PUT',
      url: '/rooms/ghost-room/pcs/x',
      payload: { sheet: SHEET },
    });
    expect(missingRoom.statusCode).toBe(404);
  });
});

describe('GET /rooms/:roomId/pcs', () => {
  it('列当前声明（memberId + 声明体）', async () => {
    const res = await app.inject({ method: 'GET', url: `/rooms/${roomId}/pcs` });
    expect(res.statusCode).toBe(200);
    const list = res.json() as Array<{ memberId: string; source: string }>;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ memberId, source: 'manual' });
  });

  /**
   * **P2-26 的核心验收**：响应里的 `derived.passivePerception` 必须**与 `dnd5eSkillModifier` 同源**。
   *
   * 判据：**同一个 sheet，服务端响应值 === `10 + skillValue('察觉')`**。
   * 为什么这条最重要：这是本任务**唯一可能「看起来对而其实错」**的地方 ——
   * 若响应里手算了一遍（而不是调 `passivePerceptionOf`），两份实现就会开始漂，
   * 而「同一规则两处真源」正是这个仓杀了一年的病。
   */
  it('derived.passivePerception 与 skillValue 同源（对拍，不是手算第二份）', async () => {
    // ⚠️ 本文件的主夹具是 **COC7 卡**（没有「被动察觉」这个口径 ⇒ 不会出现 `derived`）。
    // 所以这里**自己声明一张 dnd5e 卡**，专门用于对拍。
    const dnd5eSheet = {
      rulebook: 'dnd5e' as const,
      playerName: '察觉测试者',
      occupation: '游侠',
      abilities: { str: 10, dex: 14, con: 12, int: 10, wis: 16, cha: 8 },
      proficiencyBonus: 2,
      ac: 14,
      hp: { max: 20, current: 20 },
      proficientSkills: ['察觉'],
      proficientSaves: [],
      classId: 'fighter' as const,
      level: 1,
      xp: 0,
    };
    const put = await app.inject({
      method: 'PUT',
      url: `/rooms/${roomId}/pcs/${memberId}`,
      payload: { sheet: dnd5eSheet },
    });
    expect(put.statusCode, JSON.stringify(put.json())).toBe(201);

    const res = await app.inject({ method: 'GET', url: `/rooms/${roomId}/pcs` });
    expect(res.statusCode).toBe(200);
    const list = res.json() as Array<{
      memberId: string;
      sheet?: unknown;
      derived?: { passivePerception?: number };
    }>;
    const mine = list.find((x) => x.memberId === memberId);
    expect(mine).toBeDefined();
    expect(mine?.derived?.passivePerception, 'dnd5e 卡应带 derived.passivePerception').toBeTypeOf(
      'number',
    );

    // 对拍基准：用同一张 sheet 走「名册的察觉修正」（服务端唯一推导）
    const roster = createStateBoardRoster({
      version: 0,
      pcs: { [memberId]: { sheet: mine?.sheet, conditions: [], resources: [] } },
      scene: {},
      facts: [],
    } as never);
    const lookup = roster.skillValue(`pc:${memberId}`, '察觉');
    expect(lookup.found, '对拍基准本身必须成立（察觉一定认得）').toBe(true);
    expect(
      mine?.derived?.passivePerception,
      '响应里的被动察觉必须 === 10 + 察觉修正（同源，不是第二份实现）',
    ).toBe(10 + (lookup.found ? lookup.value : 0));
    // 具体数值也钉一下：WIS 16(+3) + 熟练 2 ⇒ 10+5 = 15
    expect(mine?.derived?.passivePerception).toBe(15);
  });

  it('非 dnd5e 卡（COC7）⇒ **不出现** derived（零迁移，没有这个口径）', async () => {
    // ⚠️ 必须用**全新的房间**：上一条用例已把本房间的卡改成了 dnd5e（用例间会污染）
    const other = await createRoom(layout, { name: 'P226-coc7' });
    const otherMember = await addMember(layout, other.id, { name: '调查员', role: 'player' });
    const put = await app.inject({
      method: 'PUT',
      url: `/rooms/${other.id}/pcs/${otherMember.id}`,
      payload: { sheet: { ...SHEET, rulebook: 'coc7' } },
    });
    expect(put.statusCode, JSON.stringify(put.json())).toBe(201);
    const res = await app.inject({ method: 'GET', url: `/rooms/${other.id}/pcs` });
    const list = res.json() as Array<{ derived?: unknown }>;
    expect(list[0]?.derived, 'COC7 卡没有「被动察觉」口径 ⇒ 不该出现 derived').toBeUndefined();
  });

  it('未知房间 → 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/rooms/ghost-room/pcs' });
    expect(res.statusCode).toBe(404);
  });
});

describe('DELETE /rooms/:roomId/pcs/:memberId', () => {
  it('撤销声明 → 204；再删 → 404', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/rooms/${roomId}/pcs/${memberId}` });
    expect(res.statusCode).toBe(204);
    const again = await app.inject({
      method: 'DELETE',
      url: `/rooms/${roomId}/pcs/${memberId}`,
    });
    expect(again.statusCode).toBe(404);
  });
});

describe('管理面门禁（决议 ②）', () => {
  it('设置令牌后无头 → 401', async () => {
    const res = await secured.inject({ method: 'GET', url: `/rooms/${roomId}/pcs` });
    expect(res.statusCode).toBe(401);
  });
});

/**
 * 逃生门 C：名册卡 → 当前状态板（M25）。
 *
 * 场景就是「中途加入」：开团在**先**，卡绑进名册在**后**。此时状态板里没有这个人，
 * 升级/施法/休息全报「找不到角色」，而名册那边看起来一切正常——本端点把这张卡
 * 真的送进当前会话。策略要点：**已在板上时拒绝**（名册没有会话态数据，覆盖会静默
 * 抹掉血量/法术位/状态）。
 */

type Dnd5eSheetT = Extract<PCSheet, { rulebook: 'dnd5e' }>;

const CLERIC_SHEET: Dnd5eSheetT = {
  rulebook: 'dnd5e',
  playerName: '布伦娜·铁砧',
  occupation: '矮人 · 士兵',
  abilities: { str: 14, dex: 12, con: 16, int: 8, wis: 16, cha: 12 },
  proficiencyBonus: 2,
  ac: 18,
  hp: { max: 11, current: 11 },
  level: 1,
  classId: 'cleric',
  proficientSkills: ['医药'],
  proficientSaves: ['wis', 'cha'],
};

const LATE_SETTINGS: SessionSettings = {
  provider: 'mock',
  model: 'mock',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
  contextWindowTokens: 32768,
  outputReserveTokens: 2048,
};

describe('POST /rooms/:roomId/pcs/:memberId/sync-to-board（名册卡 → 当前会话）', () => {
  let seq = 0;

  beforeAll(async () => {
    // 法术位表要就位，才能验证「同步时按开团口径铺法术位」
    await mkdir(path.join(layout.root, 'dnd2024'), { recursive: true });
    await copyFile(
      path.join(process.cwd(), 'examples', 'dnd2024', 'spell-slots.json'),
      path.join(layout.root, 'dnd2024', 'spell-slots.json'),
    );
    clearSpellCache();
  });

  afterAll(() => {
    clearSpellCache();
  });

  /** 每条用例一个独立房间：开团 → 后人到场（可选：先把卡绑进名册） */
  async function lateRoom(
    sheet: PCSheet,
    opts: { declare?: boolean } = {},
  ): Promise<{ roomId: string; memberId: string; sessionId: string }> {
    seq += 1;
    const room = await createRoom(layout, { name: `中途加入团 ${seq}` });
    const member = await addMember(layout, room.id, { name: `玩家${seq}`, role: 'player' });
    const session = await createSession(layout, room.id, {
      moduleId: 'test-module',
      settings: LATE_SETTINGS,
      rulebook: 'dnd5e',
    });
    if (opts.declare !== false) {
      await declarePc(layout, room.id, member.id, { sheet, source: 'manual' });
    }
    return { roomId: room.id, memberId: member.id, sessionId: session.id };
  }

  function sync(roomId: string, memberId: string, instance: FastifyInstance = app) {
    return instance.inject({
      method: 'POST',
      url: `/rooms/${roomId}/pcs/${memberId}/sync-to-board`,
    });
  }

  it('正常：板上没有这个人 → 按开团口径装配落板（含法术位），并落一条审计事实', async () => {
    const { roomId: r, memberId: m, sessionId: s } = await lateRoom(CLERIC_SHEET);
    const before = await readStateBoard(layout, r, s);

    const res = await sync(r, m);
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ok: boolean;
      playerName: string;
      resources: Array<{ name: string; current: number; max: number }>;
      audit: { appended: boolean; text: string };
      notice: string;
    };
    expect(body.ok).toBe(true);
    expect(body.playerName).toBe('布伦娜·铁砧');
    // 牧师 1 级：一环法术位 2/2（与开团时同一口径）
    expect(body.resources).toEqual([
      { name: '一环法术位', current: 2, max: 2, resetOn: 'long_rest' },
    ]);
    expect(body.audit.appended).toBe(true);
    expect(body.notice).toContain('同步进当前会话');

    const after = await readStateBoard(layout, r, s);
    const pc = after.pcs[m];
    expect(pc?.sheet.rulebook).toBe('dnd5e');
    expect(pc?.resources).toEqual([
      { name: '一环法术位', current: 2, max: 2, resetOn: 'long_rest' },
    ]);
    expect(pc?.conditions).toEqual([]);
    // 乐观锁照常推进一版；审计事实落板（持久化 + 看板可见 + 随 S2 进 prompt）
    expect(after.version).toBe(before.version + 1);
    expect(after.facts.join('\n')).toContain('【名册同步】');
    expect(after.facts.join('\n')).toContain('布伦娜·铁砧');
  });

  /**
   * 2026-11-04 回归（真实浏览器试跑实测）：同步进来的 PC 必须**同时拿到地图棋子**。
   *
   * 现场：Host 开团后把一个玩家的名册卡「同步进当前会话」，接口回 201、玩家**出现在状态板上**，
   * 但**地图上没有他的棋子** ⇒ 这个玩家在战术地图上**看不见、选不中、动不了**，
   * 而状态板里他明明在册 ⇒ **两处事实不一致**（静默的半失败）。
   *
   * 根因：`syncTokens`（板面 PC/怪物 ↔ 地图令牌对齐）只在**移动**那条路径被调
   * （`gateway/socket.ts` 的 `handleMapMove`），`sync-to-board` 从没调过它。
   */
  it('同步进来的 PC 同时拿到地图棋子（板上有名 ⇒ 图上也有）', async () => {
    const { roomId: r, memberId: m, sessionId: s } = await lateRoom(CLERIC_SHEET);
    // 先给板面放一张图（像真实开团后 Host 建了图）
    await saveStateBoard(layout, r, s, {
      version: 0,
      pcs: {},
      scene: { name: '鸦爪巢穴', time: '夜', publicDesc: '' },
      facts: [],
      updatedAt: new Date().toISOString(),
      map: {
        name: '鸦爪巢穴',
        asset: 'maps/cragmaw.webp',
        grid: { cols: 30, rows: 21, ftPerCell: 5 },
        tokens: [],
        hazards: [],
        pois: [],
        playerVisible: true,
      },
    });

    const res = await sync(r, m);
    expect(res.statusCode).toBe(200);

    const after = await readStateBoard(layout, r, s);
    // ① 板上有人
    expect(after.pcs[m]).toBeDefined();
    // ② **图上也必须有他的棋子**（这条是本用例的核心）
    const token = after.map?.tokens.find((t) => t.id === `pc:${m}`);
    expect(token, '同步进来的 PC 在地图上必须有棋子，否则他在图上选不中、动不了').toBeDefined();
    // ③ 棋子落在图内（不是越界坐标）
    expect(token!.cell.col).toBeGreaterThanOrEqual(0);
    expect(token!.cell.col).toBeLessThan(30);
    expect(token!.cell.row).toBeGreaterThanOrEqual(0);
    expect(token!.cell.row).toBeLessThan(21);
  });

  it('没有地图时同步照常成功（不凭空造地图）', async () => {
    const { roomId: r, memberId: m, sessionId: s } = await lateRoom(CLERIC_SHEET);
    const res = await sync(r, m);
    expect(res.statusCode).toBe(200);
    const after = await readStateBoard(layout, r, s);
    expect(after.pcs[m]).toBeDefined();
    expect(after.map).toBeUndefined();
  });

  it('已在板上 → 409，且一个字段都不动（拒绝而非覆盖）', async () => {
    const { roomId: r, memberId: m, sessionId: s } = await lateRoom(CLERIC_SHEET);
    // 摆一个「打到一半」的角色：掉血、法术位花光、带状态、花过生命骰、长休过
    const wounded: StateBoardPc = {
      sheet: { ...CLERIC_SHEET, hp: { max: 11, current: 3 } },
      conditions: [{ label: '中毒', id: 'poisoned' }],
      resources: [{ name: '一环法术位', current: 0, max: 2, resetOn: 'long_rest' }],
      hitDice: { total: 1, used: 1 },
      lastLongRestAt: '2026-10-31T00:00:00.000Z',
    };
    await saveStateBoard(layout, r, s, {
      version: 0,
      pcs: { [m]: wounded },
      scene: { name: '凡达林', time: '夜', publicDesc: '' },
      facts: [],
      updatedAt: new Date().toISOString(),
    });

    const res = await sync(r, m);
    expect(res.statusCode).toBe(409);
    const body = res.json() as { code: string; message: string };
    expect(body.code).toBe('E-ROOM-01');
    expect(body.message).toContain('已经有这个角色');

    // 关键：拒绝是无损的——血量/法术位/状态/生命骰/长休时间/版本 都没被动过
    const after = await readStateBoard(layout, r, s);
    expect(after.version).toBe(0);
    expect(after.pcs[m]).toEqual(wounded);
  });

  it('审计事实满 30 条时：同步照常成功，但不越 facts 上限', async () => {
    const { roomId: r, memberId: m, sessionId: s } = await lateRoom(CLERIC_SHEET);
    const full = Array.from({ length: 30 }, (_, i) => `已有事实 ${i + 1}`);
    await saveStateBoard(layout, r, s, {
      version: 0,
      pcs: {},
      scene: { name: '', time: '', publicDesc: '' },
      facts: full,
      updatedAt: new Date().toISOString(),
    });

    const res = await sync(r, m);
    expect(res.statusCode).toBe(200);
    expect((res.json() as { audit: { appended: boolean } }).audit.appended).toBe(false);
    const after = await readStateBoard(layout, r, s);
    expect(after.pcs[m]).toBeDefined();
    expect(after.facts).toHaveLength(30);
  });

  it('非 5e 的卡（COC7）：同步成功但不铺法术位', async () => {
    const { roomId: r, memberId: m } = await lateRoom({
      rulebook: 'coc7',
      playerName: '记者乙',
      occupation: '',
      str: 50,
      con: 60,
      siz: 55,
      dex: 70,
      app: 50,
      int: 75,
      pow: 55,
      edu: 80,
      luck: 40,
      hp: 11,
      mp: 11,
      san: 55,
      db: '0',
      build: '0',
      skills: {},
    } as unknown as PCSheet);

    const res = await sync(r, m);
    expect(res.statusCode).toBe(200);
    expect((res.json() as { resources: unknown[] }).resources).toEqual([]);
  });

  it('5e 卡但没填 classId：同步成功、不铺法术位（不猜职业）', async () => {
    const noClass = { ...(CLERIC_SHEET as Record<string, unknown>) };
    delete noClass['classId'];
    const { roomId: r, memberId: m } = await lateRoom(noClass as unknown as PCSheet);

    const res = await sync(r, m);
    expect(res.statusCode).toBe(200);
    expect((res.json() as { resources: unknown[] }).resources).toEqual([]);
  });

  it('尚未开团 → 400，说明开团时会自动进板、无需同步', async () => {
    const bare = await createRoom(layout, { name: '未开团' });
    const member = await addMember(layout, bare.id, { name: '玩家丙', role: 'player' });
    await declarePc(layout, bare.id, member.id, { sheet: CLERIC_SHEET, source: 'manual' });

    const res = await sync(bare.id, member.id);
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('尚未开团');
  });

  it('该成员没有声明的角色 → 404，可读原因', async () => {
    const { roomId: r, memberId: m } = await lateRoom(CLERIC_SHEET, { declare: false });
    const res = await sync(r, m);
    expect(res.statusCode).toBe(404);
    expect((res.json() as { message: string }).message).toContain('还没有声明的角色');
  });

  it('房间不存在 → 404', async () => {
    const res = await sync('ghost-room', 'x');
    expect(res.statusCode).toBe(404);
    expect((res.json() as { code: string }).code).toBe('E-ROOM-01');
  });

  it('管理面门禁：设置令牌后无头 → 401', async () => {
    const { roomId: r, memberId: m } = await lateRoom(CLERIC_SHEET);
    const res = await sync(r, m, secured);
    expect(res.statusCode).toBe(401);
  });
});

/**
 * P2-21：名册操作（声明 / 撤销）的**服务端硬守卫**。
 *
 * ## 为什么要有它
 *
 * 这条不变量原先**由两层各自维护**——UI 的成员粒度禁用（P1-8）+ `sync` 的 409 ——
 * **而服务端自己不拦**。任何一层将来被改动（有人放开 UI 禁用、或加第三个入口），
 * 服务端就会照收 **201** ⇒ **名册变了、本场角色仍是旧的、没有任何人报错**。
 * 那就是本项目反复在杀的**静默无效**：「不变量应当落在它该在的层上成立，
 * 而不是靠所有调用方各自记得。」
 *
 * ## 四条用例＝三条不回归 + 一条防锁死
 *
 * ① 未开团 → 照旧 201/204 ✓
 * ② **开团后、该成员还没进会话**（中途加入者）→ **照旧放行** ✓ ← P1-8 刚打开的门，
 *    **专门钉住它，防「为了加守卫而把门关回去」**（这是最容易犯的回归）
 * ③ 开团后、该成员**已在板上** → **409**，且**名册一个字段都没动** ✓
 * ④ **会话结束后**（`activeSessionId` 被清空）→ **自动放行** ✓ ← 没有它能会把人**锁死**
 *    （开团期间连名册都改不了，而 LMoP 是连续多幕，Host 为下一场调整名册是正常路径）
 */
describe('PUT/DELETE /rooms/:roomId/pcs/:memberId 的服务端守卫（P2-21）', () => {
  let seq = 100;
  const GUARD_SHEET: Dnd5eSheetT = { ...CLERIC_SHEET, playerName: '守卫测试·银须' };

  /** 建房 + 一名成员（**不开团**） */
  async function freshRoom(): Promise<{ roomId: string; memberId: string }> {
    seq += 1;
    const room = await createRoom(layout, { name: `守卫房 ${seq}` });
    const member = await addMember(layout, room.id, { name: `守卫${seq}`, role: 'player' });
    return { roomId: room.id, memberId: member.id };
  }

  async function openSession(roomId: string): Promise<string> {
    const session = await createSession(layout, roomId, {
      moduleId: 'test-module',
      settings: LATE_SETTINGS,
      rulebook: 'dnd5e',
    });
    return session.id;
  }

  /** 把这个成员摆成「已在会话里」的样子（正是 `sync-to-board` 之后的形态） */
  async function putOnBoard(roomId: string, sessionId: string, memberId: string): Promise<void> {
    await saveStateBoard(layout, roomId, sessionId, {
      version: 0,
      pcs: {
        [memberId]: {
          sheet: { ...GUARD_SHEET, hp: { max: 11, current: 3 } },
          conditions: [],
          resources: [],
        },
      },
      scene: { name: '', time: '', publicDesc: '' },
      facts: [],
      updatedAt: new Date().toISOString(),
    });
  }

  const put = (roomId: string, memberId: string) =>
    app.inject({
      method: 'PUT',
      url: `/rooms/${roomId}/pcs/${memberId}`,
      payload: { sheet: GUARD_SHEET },
    });
  const del = (roomId: string, memberId: string) =>
    app.inject({ method: 'DELETE', url: `/rooms/${roomId}/pcs/${memberId}` });

  it('① 未开团：声明 201 / 撤销 204（照旧，未开团就该随便改）', async () => {
    const { roomId: r, memberId: m } = await freshRoom();
    expect((await put(r, m)).statusCode).toBe(201);
    expect((await del(r, m)).statusCode).toBe(204);
  });

  it('② 开团后 + **该成员还没进会话**（中途加入者）→ 照旧放行（P1-8 的门不许关回去）', async () => {
    const { roomId: r, memberId: m } = await freshRoom();
    const s = await openSession(r);
    // 开团在先、声明在后 —— 这正是「中途加入」，此时板上**没有**这个人
    expect((await readStateBoard(layout, r, s)).pcs[m]).toBeUndefined();

    expect((await put(r, m)).statusCode, '中途加入者的声明必须仍然放行').toBe(201);
    expect(
      ((await readRoomRoster(layout, r)).pcs[m]?.sheet as { playerName?: string })?.playerName,
    ).toBe(GUARD_SHEET.playerName);
    expect((await del(r, m)).statusCode, '中途加入者的撤销也必须仍然放行').toBe(204);
  });

  it('③ 开团后 + **已在板上** → 声明与撤销都 409，且名册一个字段都没动', async () => {
    const { roomId: r, memberId: m } = await freshRoom();
    const s = await openSession(r);
    await declarePc(layout, r, m, { sheet: GUARD_SHEET, source: 'manual' });
    await putOnBoard(r, s, m);
    const rosterBefore = await readRoomRoster(layout, r);

    const putRes = await put(r, m);
    expect(putRes.statusCode).toBe(409);
    const putBody = putRes.json() as { code: string; message: string };
    expect(putBody.code).toBe('E-ROOM-01');
    // 文案必须说清「为什么拒绝 + 该走哪条路」——只说「不允许」等于又留一个死胡同
    expect(putBody.message).toContain('已在当前会话里');
    expect(putBody.message).toContain('重开团');
    expect(putBody.message).toContain('状态板');

    const delRes = await del(r, m);
    expect(delRes.statusCode).toBe(409);
    expect((delRes.json() as { message: string }).message).toBe(putBody.message);

    // 拒绝是无损的：名册原样（这条守卫要防的就是「名册被改了、本场却没变」）
    expect(await readRoomRoster(layout, r)).toEqual(rosterBefore);
  });

  it('④ 会话结束后（activeSessionId 清空）→ 自动放行（否则守卫会把人锁死）', async () => {
    const { roomId: r, memberId: m } = await freshRoom();
    const s = await openSession(r);
    await declarePc(layout, r, m, { sheet: GUARD_SHEET, source: 'manual' });
    await putOnBoard(r, s, m);
    // 结束会话：`endSession` 会把活跃会话时清空 activeSessionId（domain/session/sessions.ts）
    await endSession(layout, r, s);

    expect((await put(r, m)).statusCode, '会话结束 = 回到准备态，为下一场调整名册必须放行').toBe(
      201,
    );
    expect((await del(r, m)).statusCode).toBe(204);
  });
});
