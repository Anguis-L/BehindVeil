import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../adapters/storage/layout.js';
import { createRoom } from '../domain/session/rooms.js';
import { attachGateway, type GatewayHandle } from './socket.js';
import { registerModuleRoutes } from './http/modules.js';
import { registerRoomRoutes } from './http/rooms.js';
import { registerPcRoutes } from './http/pcs.js';

/**
 * 战术地图网关链路（M17 续作）。
 *
 * 只测「网关层」才有的东西：预设建图（服务端读模组 battlemaps.json）、
 * 点格子加标记的权限与落盘。域逻辑（移动/距离/机会攻击）已有纯函数测试，
 * 这里不重复。
 */

const MODULE_ID = 'lmop-mini';
const SETTINGS = {
  provider: 'openai-compat',
  model: 'deepseek-chat',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
  contextWindowTokens: 32_768,
  outputReserveTokens: 2_048,
};

const KP_CARD = {
  spec: 'chara_card_v3',
  data: {
    name: '守秘人',
    description: '只叙述，不宣告判定。',
    scenario: '小径',
    first_mes: '',
    mes_example: '',
    extensions: { aidle: { rulebook: 'dnd5e' } },
  },
};

let dir: string;
let layout: DataLayout;
let app: FastifyInstance;
let gateway: GatewayHandle;
let port: number;

async function writeModule(): Promise<void> {
  const moduleDir = path.join(layout.modulesDir, MODULE_ID);
  await mkdir(moduleDir, { recursive: true });
  await writeFile(
    path.join(moduleDir, 'manifest.json'),
    JSON.stringify({
      id: MODULE_ID,
      name: '迷你矿坑',
      version: '1.0.0',
      rulebook: 'dnd5e',
      apiVersion: '1',
      entry: { kpCard: 'kp-card.json', worldBook: 'worldbook.json', initState: 'init-state.json' },
    }),
    'utf8',
  );
  await writeFile(path.join(moduleDir, 'kp-card.json'), JSON.stringify(KP_CARD), 'utf8');
  await writeFile(path.join(moduleDir, 'worldbook.json'), JSON.stringify({ entries: [] }), 'utf8');
  await writeFile(
    path.join(moduleDir, 'init-state.json'),
    JSON.stringify({
      scene: { name: '小径', time: '午后', publicDesc: '林线很低。' },
      facts: ['押着货车'],
      opening: '从弯道开始。',
    }),
    'utf8',
  );
  await writeFile(
    path.join(moduleDir, 'battlemaps.json'),
    JSON.stringify({
      version: 1,
      maps: [
        {
          id: 'road',
          name: '小径弯道',
          asset: 'maps/road.webp',
          cols: 16,
          rows: 10,
          ftPerCell: 5,
        },
        {
          id: 'castle',
          name: '城堡',
          asset: 'maps/castle.webp',
          cols: 20,
          rows: 14,
          ftPerCell: 5,
        },
      ],
    }),
    'utf8',
  );
}

function connect(): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = io(`http://127.0.0.1:${port}`, {
      auth: { protocol: PROTOCOL_VERSION },
      transports: ['websocket'],
    });
    const timer = setTimeout(() => reject(new Error('socket 超时')), 8000);
    sock.on('connect', () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.on('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function ackOf<T>(sock: Socket, event: string, payload: unknown): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false } as T), 6000);
    (sock as unknown as { emit: (e: string, p: unknown, cb: (r: T) => void) => void }).emit(
      event,
      payload,
      (resp: T) => {
        clearTimeout(timer);
        resolve(resp ?? ({} as T));
      },
    );
  });
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'bv-map-gw-'));
  layout = createDataLayout(dir);
  await writeModule();
  app = Fastify({ logger: false });
  registerModuleRoutes(app, { layout, adminToken: undefined });
  registerRoomRoutes(app, { layout, adminToken: undefined });
  registerPcRoutes(app, { layout, adminToken: undefined });
  gateway = attachGateway(app, { layout, initialSeqs: new Map() });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await gateway.close();
  await app.close();
  await rm(dir, { recursive: true, force: true });
});

interface Created {
  room: { id: string; inviteCode: string; hostToken: string };
  sock: Socket;
  memberId: string;
}

async function openRoom(name = '地图房'): Promise<Created> {
  const room = await createRoom(layout, { name, memberLimit: 4, hostName: 'Host' } as never);
  const sock = await connect();
  const syncP = new Promise<{ members: Array<{ id: string; name: string }> }>((r) =>
    sock.once('room:sync', r as never),
  );
  sock.emit('room:join', {
    inviteCode: room.inviteCode,
    name: 'Host',
    hostToken: room.hostToken,
  } as never);
  const sync = await syncP;
  const memberId = sync.members.find((m) => m.name === 'Host')!.id;
  // 声明一个 PC：地图令牌是按状态板里的 PC/怪物摆的，没有 PC 就没有棋子
  await app.inject({
    method: 'PUT',
    url: `/rooms/${room.id}/pcs/${memberId}`,
    payload: {
      sheet: {
        rulebook: 'dnd5e',
        playerName: '阿尔德里克',
        occupation: '战士',
        abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
        proficiencyBonus: 2,
        ac: 18,
        hp: { max: 28, current: 28 },
        proficientSkills: [],
        proficientSaves: ['str', 'con'],
        classId: 'fighter',
        level: 3,
      },
    },
  });
  return { room: room as never, sock, memberId };
}

describe('预设建图与加标记（网关）', () => {
  it('GET /modules/:id/battlemaps 返回预设', async () => {
    const res = await app.inject({ method: 'GET', url: `/modules/${MODULE_ID}/battlemaps` });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { total: number; maps: Array<{ id: string; cols: number }> };
    expect(body.total).toBe(2);
    expect(body.maps[0]?.id).toBe('road');
    expect(body.maps[0]?.cols).toBe(16);
  });

  it('map:create 用预设 → 地图按预设格数建立，棋子自动摆好', async () => {
    const { room, sock } = await openRoom();
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await new Promise((r) => setTimeout(r, 600));

    const created = await ackOf<{ ok?: boolean; message?: string }>(sock, 'map:create', {
      presetId: 'road',
    });
    expect(created.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 500));

    const state = (await app.inject({ method: 'GET', url: `/rooms/${room.id}/state` })).json() as {
      stateBoard: {
        map?: { name: string; grid: { cols: number; rows: number }; moduleId?: string };
      };
    };
    expect(state.stateBoard.map?.name).toBe('小径弯道');
    expect(state.stateBoard.map?.grid.cols).toBe(16);
    expect(state.stateBoard.map?.moduleId).toBe(MODULE_ID);
    sock.close();
  });

  it('不存在的预设 → 拒绝且说明原因', async () => {
    const { sock } = await openRoom('地图房2');
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await new Promise((r) => setTimeout(r, 600));
    const res = await ackOf<{ ok?: boolean; message?: string }>(sock, 'map:create', {
      presetId: 'nope',
    });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('预设');
    sock.close();
  });

  it('map:add-mark 加陷阱 → 状态板出现未揭示的 hazard', async () => {
    const { room, sock } = await openRoom('地图房3');
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await new Promise((r) => setTimeout(r, 600));
    await ackOf(sock, 'map:create', { presetId: 'road' });
    await new Promise((r) => setTimeout(r, 400));

    const res = await ackOf<{ ok?: boolean }>(sock, 'map:add-mark', {
      kind: 'hazard',
      name: '绊网',
      cell: { col: 5, row: 5 },
      dc: 13,
      saveAbility: 'dex',
      damageExpr: '1d6',
    });
    expect(res.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 400));

    const state = (await app.inject({ method: 'GET', url: `/rooms/${room.id}/state` })).json() as {
      stateBoard: {
        map?: { hazards: Array<{ name: string; dc?: number; revealed: boolean }> };
      };
    };
    const hazard = state.stateBoard.map?.hazards.find((h) => h.name === '绊网');
    expect(hazard?.dc).toBe(13);
    expect(hazard?.revealed).toBe(false);
    sock.close();
  });

  it('map:add-mark 加地点 → 出现 poi', async () => {
    const { room, sock } = await openRoom('地图房4');
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await new Promise((r) => setTimeout(r, 600));
    await ackOf(sock, 'map:create', { presetId: 'road' });
    await new Promise((r) => setTimeout(r, 400));
    await ackOf(sock, 'map:add-mark', {
      kind: 'poi',
      name: '石山旅店',
      cell: { col: 2, row: 2 },
      hint: '打听消息',
    });
    await new Promise((r) => setTimeout(r, 400));

    const state = (await app.inject({ method: 'GET', url: `/rooms/${room.id}/state` })).json() as {
      stateBoard: { map?: { pois: Array<{ name: string }> } };
    };
    expect(state.stateBoard.map?.pois.some((p) => p.name === '石山旅店')).toBe(true);
    sock.close();
  });

  it('坐标越界的标记被拒', async () => {
    const { sock } = await openRoom('地图房5');
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await new Promise((r) => setTimeout(r, 600));
    await ackOf(sock, 'map:create', { presetId: 'road' });
    await new Promise((r) => setTimeout(r, 400));
    const res = await ackOf<{ ok?: boolean; message?: string }>(sock, 'map:add-mark', {
      kind: 'hazard',
      name: '越界',
      cell: { col: 99, row: 99 },
    });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('超出');
    sock.close();
  });

  it('没有地图时加标记被拒', async () => {
    const { sock } = await openRoom('地图房6');
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await new Promise((r) => setTimeout(r, 600));
    const res = await ackOf<{ ok?: boolean; message?: string }>(sock, 'map:add-mark', {
      kind: 'poi',
      name: 'x',
      cell: { col: 1, row: 1 },
    });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('地图');
    sock.close();
  });
});

describe('多地图切换（网关）', () => {
  it('切到另一张预设：归档当前图，新图重建棋子', async () => {
    const { room, sock } = await openRoom('切图房1');
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await new Promise((r) => setTimeout(r, 600));
    await ackOf(sock, 'map:create', { presetId: 'road' });
    await new Promise((r) => setTimeout(r, 400));

    const res = await ackOf<{ ok?: boolean; message?: string }>(sock, 'map:switch', {
      presetId: 'castle',
    });
    expect(res.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 500));

    const state = (await app.inject({ method: 'GET', url: `/rooms/${room.id}/state` })).json() as {
      stateBoard: {
        map?: { id?: string; name: string; grid: { cols: number } };
        mapLibrary?: Array<{ id?: string; name: string }>;
      };
    };
    expect(state.stateBoard.map?.id).toBe('castle');
    expect(state.stateBoard.map?.name).toBe('城堡');
    expect(state.stateBoard.mapLibrary?.some((m) => m.id === 'road')).toBe(true);
    sock.close();
  });

  it('切回已存地图：陷阱标记保留', async () => {
    const { room, sock } = await openRoom('切图房2');
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await new Promise((r) => setTimeout(r, 600));
    await ackOf(sock, 'map:create', { presetId: 'road' });
    await new Promise((r) => setTimeout(r, 400));
    // 在 road 上加一个陷阱
    await ackOf(sock, 'map:add-mark', {
      kind: 'hazard',
      name: '落石',
      cell: { col: 3, row: 3 },
      dc: 12,
      saveAbility: 'dex',
      damageExpr: '1d6',
    });
    await new Promise((r) => setTimeout(r, 400));
    // 切走再切回
    await ackOf(sock, 'map:switch', { presetId: 'castle' });
    await new Promise((r) => setTimeout(r, 500));
    const back = await ackOf<{ ok?: boolean; message?: string }>(sock, 'map:switch', {
      libraryId: 'road',
    });
    expect(back.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 500));

    const state = (await app.inject({ method: 'GET', url: `/rooms/${room.id}/state` })).json() as {
      stateBoard: { map?: { id?: string; hazards: Array<{ name: string }> } };
    };
    expect(state.stateBoard.map?.id).toBe('road');
    expect(state.stateBoard.map?.hazards.some((h) => h.name === '落石')).toBe(true);
    sock.close();
  });

  it('切到不存在的预设有可读错误', async () => {
    const { sock } = await openRoom('切图房3');
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await new Promise((r) => setTimeout(r, 600));
    await ackOf(sock, 'map:create', { presetId: 'road' });
    await new Promise((r) => setTimeout(r, 400));
    const res = await ackOf<{ ok?: boolean; message?: string }>(sock, 'map:switch', {
      presetId: 'nope',
    });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('预设');
    sock.close();
  });

  it('切到地图库里不存在的图有可读错误', async () => {
    const { sock } = await openRoom('切图房4');
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await new Promise((r) => setTimeout(r, 600));
    await ackOf(sock, 'map:create', { presetId: 'road' });
    await new Promise((r) => setTimeout(r, 400));
    const res = await ackOf<{ ok?: boolean; message?: string }>(sock, 'map:switch', {
      libraryId: 'ghost',
    });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('地图库');
    sock.close();
  });
});

describe('回合推进重置移动力（网关）', () => {
  it('走完预算 → 推进先攻 → 可以再走', async () => {
    const { room, sock } = await openRoom('回合房1');
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await new Promise((r) => setTimeout(r, 600));
    await ackOf(sock, 'map:create', { presetId: 'road' });
    await new Promise((r) => setTimeout(r, 400));

    const read = async (): Promise<{
      version: number;
      map: { tokens: Array<{ id: string; cell: { col: number; row: number }; movedFt: number }> };
      scene: { initiative: { round: number; currentIdx: number; order: unknown[] } | null };
    }> => {
      const body = (await app.inject({ method: 'GET', url: `/rooms/${room.id}/state` })).json() as {
        stateBoard: never;
      };
      return body.stateBoard as never;
    };

    let board = await read();
    const pcToken = board.map.tokens.find((t) => t.id.startsWith('pc:'))!;

    // 走满预算（30 尺 = 6 格，PC 默认在 col 1）
    const far = { col: pcToken.cell.col + 6, row: pcToken.cell.row };
    const first = await ackOf<{ ok?: boolean; message?: string }>(sock, 'map:move', {
      tokenId: pcToken.id,
      to: far,
    });
    expect(first.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 500));
    board = await read();
    expect(board.map.tokens.find((t) => t.id === pcToken.id)?.movedFt).toBe(30);

    // 再走一格 → 被拒（预算用完）
    const blocked = await ackOf<{ ok?: boolean; message?: string }>(sock, 'map:move', {
      tokenId: pcToken.id,
      to: { col: far.col + 1, row: far.row },
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toContain('预算');

    // Host 推进先攻（round 1 → 2）
    sock.emit('state:update', {
      patch: { scene: { ...board.scene, initiative: { round: 2, currentIdx: 0, order: [] } } },
      expectedVersion: board.version,
    });
    await new Promise((r) => setTimeout(r, 700));
    board = await read();
    // 推进后所有令牌的已移动量清零
    expect(board.map.tokens.find((t) => t.id === pcToken.id)?.movedFt).toBe(0);

    const again = await ackOf<{ ok?: boolean; message?: string }>(sock, 'map:move', {
      tokenId: pcToken.id,
      to: { col: far.col + 1, row: far.row },
    });
    expect(again.ok).toBe(true);
    sock.close();
  });

  it('只改场景名不重置移动力（不白送移动）', async () => {
    const { room, sock } = await openRoom('回合房2');
    await ackOf(sock, 'session:start', { moduleId: MODULE_ID, settings: SETTINGS });
    await new Promise((r) => setTimeout(r, 600));
    await ackOf(sock, 'map:create', { presetId: 'road' });
    await new Promise((r) => setTimeout(r, 400));

    const read = async (): Promise<{
      version: number;
      map: { tokens: Array<{ id: string; movedFt: number; cell: { col: number; row: number } }> };
      scene: { name: string; initiative: { round: number; currentIdx: number } | null };
    }> => {
      const body = (await app.inject({ method: 'GET', url: `/rooms/${room.id}/state` })).json() as {
        stateBoard: never;
      };
      return body.stateBoard as never;
    };

    let board = await read();
    const pcToken = board.map.tokens.find((t) => t.id.startsWith('pc:'))!;
    await ackOf(sock, 'map:move', {
      tokenId: pcToken.id,
      to: { col: pcToken.cell.col + 2, row: pcToken.cell.row },
    });
    await new Promise((r) => setTimeout(r, 500));
    board = await read();
    const movedBefore = board.map.tokens.find((t) => t.id === pcToken.id)?.movedFt;
    expect(movedBefore).toBe(10);

    sock.emit('state:update', {
      patch: { scene: { ...board.scene, name: '换个名字' } },
      expectedVersion: board.version,
    });
    await new Promise((r) => setTimeout(r, 700));
    board = await read();
    expect(board.map.tokens.find((t) => t.id === pcToken.id)?.movedFt).toBe(movedBefore);
    sock.close();
  });
});
