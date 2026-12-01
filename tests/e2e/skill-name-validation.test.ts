import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { io, type Socket } from 'socket.io-client';
import { afterAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@behindveil/shared';

/**
 * 技能名写错时**响亮拒绝**（M25 / P0-10）的端到端。
 *
 * 背景：`proficientSkills` 里写一个引擎认不出的名字时，旧行为是**当成没有这个熟练项，
 * 静默不生效**——玩家花了熟练位却拿不到加值，页面上一个字都没有。本用例走**页面会发的请求**
 * 钉住「现在会拒并给人话」：
 * - `PUT /rooms/:id/pcs/:memberId`（用卡声明/速建表）；
 * - `POST /pc-cards`（存人物卡）。
 *
 * 文案要求：**含那个名字**，并在能判断时**给出建议写法**（`戏法` → `巧手`，
 * 正是本仓历史上的错译）。
 *
 * 与 tests/ 其他文件同口径：从**构建产物**取服务端模块，需先 `pnpm build`。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER_DIST = path.join(ROOT, 'packages/server/dist');

const { createServer } = (await import(pathToFileURL(path.join(SERVER_DIST, 'index.js')).href)) as {
  createServer(opts: Record<string, unknown>): Promise<AppLike>;
};
const { createMockLlm } = (await import(
  pathToFileURL(path.join(SERVER_DIST, 'adapters/llm/mock.js')).href
)) as { createMockLlm(opts: { script: Array<Record<string, unknown>> }): unknown };

interface AppLike {
  listen(opts: { port: number; host: string }): Promise<unknown>;
  close(): Promise<void>;
  server: { address(): { port: number } | null };
}

const sockets: Socket[] = [];
const closers: Array<() => Promise<void>> = [];
const temps: string[] = [];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

afterAll(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const close of closers.splice(0)) await close();
  for (const dir of temps.splice(0)) {
    await Promise.race([rm(dir, { recursive: true, force: true }), sleep(2000)]);
  }
});

async function api(base: string, p: string, method = 'GET', body?: unknown): Promise<Response> {
  return fetch(`${base}${p}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function connect(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(`http://127.0.0.1:${port}`, {
      auth: { protocol: PROTOCOL_VERSION },
      transports: ['websocket'],
      reconnection: false,
    });
    sockets.push(socket);
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', (err) => reject(new Error(err.message)));
  });
}

function emitAck(
  socket: Socket,
  event: string,
  payload: unknown,
): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (ack: unknown) => resolve((ack ?? {}) as Record<string, unknown>));
    setTimeout(() => resolve({ ok: false, message: `${event} 超时` }), 10_000);
  });
}

/** 一张最小可用的 5e 卡；只换 `proficientSkills` 来对照片子 */
function sheetWith(skills: string[]): Record<string, unknown> {
  return {
    rulebook: 'dnd5e',
    playerName: '技能验收',
    occupation: '验收用',
    abilities: { str: 10, dex: 16, con: 12, int: 14, wis: 13, cha: 8 },
    proficiencyBonus: 2,
    ac: 13,
    hp: { max: 10, current: 10 },
    proficientSkills: skills,
    proficientSaves: ['dex'],
    classId: 'rogue',
    level: 1,
    xp: 0,
  };
}

describe('技能名校验：写错了要拒，不能静默', () => {
  it('PUT 声明与存卡两条路径都拒绝未知技能名，并给人话 + 建议', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'bv-skill-'));
    temps.push(dataDir);
    await writeFile(
      path.join(dataDir, 'config.yaml'),
      ['host: 127.0.0.1', 'port: 8787', 'llm:', '  provider: mock', '  model: mock-1'].join('\n'),
      'utf8',
    );
    const llm = createMockLlm({ script: [{ delta: '（开场）\n' }, { stop: true }] });
    const app = await createServer({ dataDir, logger: false, llm });
    closers.push(async () => app.close());
    await app.listen({ port: 0, host: '127.0.0.1' });
    await sleep(150);
    const port = (app.server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    const room = (await (
      await api(base, '/rooms', 'POST', { name: '技能校验验收', memberLimit: 4 })
    ).json()) as { id: string; inviteCode: string; hostToken: string };
    const host = await connect(port);
    const joined = await emitAck(host, 'room:join', {
      inviteCode: room.inviteCode,
      hostToken: room.hostToken,
      name: '守秘人',
    });
    expect(joined.ok).toBe(true);
    const memberId = String(joined.memberId);

    // ① 错名字：`戏法` 不是技能（那是 cantrip 的说法），必须拒绝并建议「巧手」
    const bad = await api(base, `/rooms/${room.id}/pcs/${memberId}`, 'PUT', {
      sheet: sheetWith(['隐匿', '戏法']),
    });
    const badBody = (await bad.json()) as { code?: string; message?: string };
    expect(bad.status, JSON.stringify(badBody)).toBe(400);
    expect(badBody.message).toContain('戏法');
    expect(badBody.message).toContain('巧手');
    expect(badBody.message).toContain('18 个技能');

    // ② 同一个入口，正确写法（巧手）必须被接受——否则「拒」就没有意义
    const good = await api(base, `/rooms/${room.id}/pcs/${memberId}`, 'PUT', {
      sheet: sheetWith(['隐匿', '巧手', 'sleightofhand']),
    });
    expect(good.status, await good.clone().text()).toBe(201);

    // ③ 存人物卡（另一条写入路径）同样拒
    const badCard = await api(base, '/pc-cards', 'POST', {
      name: '技能坏卡',
      sheet: sheetWith(['飞行']),
    });
    const cardBody = (await badCard.json()) as { message?: string };
    expect(badCard.status).toBe(400);
    expect(cardBody.message).toContain('飞行');
  }, 60_000);
});
