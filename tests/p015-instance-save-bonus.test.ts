import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { io, type Socket } from 'socket.io-client';
import { PROTOCOL_VERSION } from '@behindveil/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDataLayout,
  type DataLayout,
} from '../packages/server/src/adapters/storage/layout.js';
import { addMember } from '../packages/server/src/domain/session/members.js';
import { installSampleModules } from '../packages/server/src/domain/module/library.js';
import { createRoom } from '../packages/server/src/domain/session/rooms.js';

/**
 * **P0-15 端到端**：放怪走「卡库那份」，而 `saveBonus` 必须在**实例**上真的存在。
 *
 * ## 为什么这条用例是必要的（它才是「P1-10 真的生效」的证明）
 * 2026-11-01 实测：`saveBonus` 只填在**模组包**那份卡里，而**放怪读的是卡库那份**
 * （`readEffectiveMonsterCards`：全局层先装、模组层只在 `!merged.has(id)` 时兜底）
 * ⇒ 实例上没有 `saveBonus` ⇒ 骰卡显示 `1d20>=13` 而不是 `1d20+2>=13` ✗
 * —— **task-47 的修复在实战里完全不生效**，而所有既有用例都是绿的
 * （它们用 `seedMonsterSaveBonus` **手工**往实例上种值 ⇒ **绕过了这条真实路径**）。
 *
 * ⇒ 本用例坚持走**真实路径**：读卡库的 `goblin.json` → `POST /monster-cards` → `POST /monsters`
 * → 读状态板上的实例。**判据是「实例上有那个字段」**，不是「卡上有」。
 */
const ROOT = path.resolve(import.meta.dirname, '..');

interface AppLike {
  listen(opts: { port: number; host: string }): Promise<unknown>;
  close(): Promise<void>;
  server: { address(): { port: number } | null };
}

const created: string[] = [];
let layout: DataLayout;
let app: AppLike | null = null;
let base = '';
let roomId = '';
let inviteCode = '';
let hostToken = '';
const sockets: Socket[] = [];

/** 开团要带的会话设置（照 `combat-gateway.test.ts` 的 SETTINGS 同口径） */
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

beforeAll(async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bv-p015-'));
  created.push(dir);
  layout = createDataLayout(dir);
  await installSampleModules(layout);

  const mod = (await import(path.join(ROOT, 'packages/server/dist/index.js'))) as {
    createServer(opts: Record<string, unknown>): Promise<AppLike>;
  };
  app = await mod.createServer({ dataDir: dir, logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${String(app.server.address()?.port ?? 0)}`;

  const room = await createRoom(layout, {
    name: 'P015',
    memberLimit: 4,
    hostName: 'Host',
  } as never);
  roomId = room.id;
  inviteCode = room.inviteCode;
  hostToken = room.hostToken;
  await addMember(layout, roomId, { name: 'Host', role: 'host' });
}, 120_000);

afterAll(async () => {
  for (const s of sockets) s.close();
  if (app !== null) await app.close();
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
}, 60_000);

/** 连 socket（放怪/开团要走真实网关） */
async function connect(): Promise<Socket> {
  const sock = io(base, {
    transports: ['websocket'],
    reconnection: false,
    auth: { protocol: PROTOCOL_VERSION },
  });
  sockets.push(sock);
  await new Promise<void>((resolve, reject) => {
    sock.on('connect', () => resolve());
    sock.on('connect_error', (e: Error) => reject(e));
  });
  return sock;
}

/** ack 带超时 —— 不然一步卡住会拖成整个用例超时，看不出卡在哪 */
function ack(
  sock: Socket,
  event: string,
  payload?: unknown,
  ms = 8000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ __timeout: true, __event: event }), ms);
    sock.emit(event, payload ?? {}, (res: Record<string, unknown>) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

describe('P0-15 放怪走卡库那份，实例上必须有 saveBonus', () => {
  it('卡库地精卡放桌后，实例带 saveBonus.dex = 2（骰式 1d20+2 的来源）', async () => {
    // ① 数据侧锚点：卡库那份地精卡有 saveBonus.dex=2
    const libGoblin = JSON.parse(
      readFileSync(path.join(ROOT, 'examples/monster-cards/goblin.json'), 'utf8'),
    ) as { saveBonus?: { dex?: number } };
    expect(libGoblin.saveBonus?.dex, '卡库 goblin.json 应带 saveBonus.dex=2').toBe(2);

    // ② 真实路径：建卡 → 开团 → 建图 → 放桌
    const sock = await connect();
    await ack(sock, 'room:join', { inviteCode, name: 'Host', hostToken });

    const post = await fetch(`${base}/monster-cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(libGoblin),
    });
    const postText = await post.text();
    expect(post.status, `建卡应 201：${postText}`).toBe(201);
    const cardId = (JSON.parse(postText) as { id: string }).id;

    const startAck = await ack(sock, 'session:start', {
      moduleId: 'lost-mine-of-phandelver-5e',
      settings: SETTINGS,
    });
    expect(startAck, `session:start 卡住/失败：${JSON.stringify(startAck)}`).not.toHaveProperty(
      '__timeout',
    );
    const mapAck = await ack(sock, 'map:create', { presetId: 'road' });
    expect(mapAck, `map:create 卡住/失败：${JSON.stringify(mapAck)}`).not.toHaveProperty(
      '__timeout',
    );

    const placed = await fetch(`${base}/rooms/${roomId}/monsters`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cardId, count: 1 }),
    });
    expect(placed.status, `放怪应 201：${await placed.text()}`).toBe(201);

    // ③ 判据：实例上有那个字段（不是「卡上有」）
    const state = (await (await fetch(`${base}/rooms/${roomId}/state`)).json()) as {
      stateBoard: { monsters?: Record<string, { cardId?: string; saveBonus?: { dex?: number } }> };
    };
    const mine = Object.values(state.stateBoard.monsters ?? {}).find((m) => m.cardId === cardId);
    expect(mine, '刚放的怪应在状态板上').toBeDefined();
    expect(
      mine?.saveBonus?.dex,
      '实例上必须有 saveBonus.dex=2 —— 否则豁免骰式是 1d20 而不是 1d20+2（P1-10 在实战里不生效）',
    ).toBe(2);
  }, 90_000);
});
