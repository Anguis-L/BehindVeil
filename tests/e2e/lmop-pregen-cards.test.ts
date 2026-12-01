import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { io, type Socket } from 'socket.io-client';
import { afterAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@behindveil/shared';

/**
 * LMoP 起始角色卡「真的能用」的端到端（M25 / P1-7）。
 *
 * 背景：模组 `assets/assets.json` 里有 5 个预生成角色的立绘与身份，但**没有数值卡**——
 * 于是 Host 在界面上看得到这 5 个角色，却没法把任何一个装上桌。本任务补了 5 张
 * **明确标注非官方**的快速起始卡（身份照 assets.json，数值由本平台按 5e 2024 规则生成）。
 *
 * 这个用例走的是**页面会发出的那串请求**（不是直接调领域函数）：
 * ① 卡库目录里放上这 5 张 → `GET /pc-cards` 能列出来（页面「选择玩家卡」读的就是它）；
 * ② `POST /modules/samples` 装内置剧本（页面「一键装载」）；
 * ③ 建房 + 5 名成员进房 → **逐张** `PUT /rooms/:id/pcs/:memberId { cardId }`（页面「用卡声明」）；
 * ④ `session:start` 开团（页面「开始游戏」）→ **逐张**核对：进了状态板、`classId` 对、
 *    **法术位按职业铺好**（牧师/法师有一环位 2，战士/盗贼一个都没有）。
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

/** 5 张卡 + 期望（classId 与是否施法者、HP/AC 来自卡本身，这里做独立复核） */
const CARDS: Array<{
  id: string;
  classId: string;
  caster: boolean;
  hpMax: number;
  ac: number;
}> = [
  { id: 'lmop-pregen-human-fighter-noble', classId: 'fighter', caster: false, hpMax: 12, ac: 18 },
  { id: 'lmop-pregen-dwarf-cleric-soldier', classId: 'cleric', caster: true, hpMax: 10, ac: 16 },
  { id: 'lmop-pregen-halfling-rogue-criminal', classId: 'rogue', caster: false, hpMax: 10, ac: 13 },
  { id: 'lmop-pregen-elf-wizard-acolyte', classId: 'wizard', caster: true, hpMax: 8, ac: 11 },
  {
    id: 'lmop-pregen-human-fighter-folk-hero',
    classId: 'fighter',
    caster: false,
    hpMax: 12,
    ac: 16,
  },
];

const sockets: Socket[] = [];
const closers: Array<() => Promise<void>> = [];
const temps: string[] = [];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 沙箱里 rm 可能挂起（已知环境坑）：加竞速，超时放弃，不拖垮用例 */
async function rmQuietly(dir: string): Promise<void> {
  await Promise.race([rm(dir, { recursive: true, force: true }), sleep(2000)]);
}

afterAll(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const close of closers.splice(0)) await close();
  for (const dir of temps.splice(0)) await rmQuietly(dir);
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
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (ack: unknown) => resolve((ack ?? {}) as Record<string, unknown>));
    setTimeout(() => resolve({ ok: false, message: `${event} 超时` }), timeoutMs);
  });
}

describe('LMoP 起始角色卡：5 张逐一上桌', () => {
  it('卡库列出 5 张 → 逐张声明 → 开团进状态板 → 法术位按职业铺好', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'bv-pregen-'));
    temps.push(dataDir);
    // ① 种子目录 → 运行目录（页面的卡库读的是 data/pc-cards）
    await cp(path.join(ROOT, 'examples/pc-cards'), path.join(dataDir, 'pc-cards'), {
      recursive: true,
    });
    // 5e 规则数据也要种子（职业/法术位表）：不拷的话开团时铺不出法术位——
    // 那不是功能坏了，只是部署里缺数据（沙箱脚本用同一套 seed，见 lmop-sandbox.mjs）
    await cp(path.join(ROOT, 'examples/dnd2024'), path.join(dataDir, 'dnd2024'), {
      recursive: true,
    });
    // 一台「刚装好」的机器：LLM 端点是坏的（本用例不压 AI 链路），但要给开团那轮一个 mock
    await writeFile(
      path.join(dataDir, 'config.yaml'),
      ['host: 127.0.0.1', 'port: 8787', 'llm:', '  provider: mock', '  model: mock-1'].join('\n'),
      'utf8',
    );
    const llm = createMockLlm({
      script: [{ delta: '（开场）你们押着货车拐上特里博尔小径。\n' }, { stop: true }],
    });
    const app = await createServer({ dataDir, logger: false, llm });
    closers.push(async () => app.close());
    await app.listen({ port: 0, host: '127.0.0.1' });
    await sleep(150);
    const port = (app.server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    // ② 装内置剧本（页面「一键装载」）——LMoP 在 examples/modules 里
    const installed = await api(base, '/modules/samples', 'POST', {});
    expect(installed.status).toBe(201);
    const modules = (await (await api(base, '/modules')).json()) as Array<{ id: string }>;
    expect(modules.map((m) => m.id)).toContain('lost-mine-of-phandelver-5e');

    // ③ 卡库列表（页面「选择玩家卡」的下拉就是它）
    const library = (await (await api(base, '/pc-cards')).json()) as Array<{ id: string }>;
    for (const card of CARDS) expect(library.map((c) => c.id)).toContain(card.id);

    // ④ 建房 + 5 名成员进房（PUT pcs 要求成员已存在：页面也是先进房再声明）
    const room = (await (
      await api(base, '/rooms', 'POST', { name: 'LMoP 起始角色验收', memberLimit: 6 })
    ).json()) as { id: string; inviteCode: string; hostToken: string };
    const host = await connect(port);
    const hostAck = await emitAck(host, 'room:join', {
      inviteCode: room.inviteCode,
      hostToken: room.hostToken,
      name: '守秘人',
    });
    expect(hostAck.ok).toBe(true);
    const memberIds: string[] = [String(hostAck.memberId)];
    for (const name of ['阿汀', '布伦娜', '希尔达', '莉亚']) {
      const socket = await connect(port);
      const ack = await emitAck(socket, 'room:join', { inviteCode: room.inviteCode, name });
      expect(ack.ok).toBe(true);
      memberIds.push(String(ack.memberId));
    }
    expect(new Set(memberIds).size).toBe(5);

    // ⑤ 逐张声明：先把卡从 PC 卡库读出来（`GET /pc-cards/:id` 就是卡库的装载契约），
    //    再用它的 sheet 声明给成员——页面「用卡声明」走的是 chara_card_v3 卡库（`/cards`），
    //    与这套 PC 卡库不是同一本，所以这里用**卡自己的 sheet** 走 PUT（值逐字段来自卡文件）。
    for (const [i, card] of CARDS.entries()) {
      const loaded = await api(base, `/pc-cards/${card.id}`);
      expect(loaded.status, `${card.id} 读不出来`).toBe(200);
      const stored = (await loaded.json()) as {
        id: string;
        sheet: { classId?: string; hp: { max: number }; ac: number };
      };
      expect(stored.id, card.id).toBe(card.id);

      const res = await api(base, `/rooms/${room.id}/pcs/${memberIds[i]}`, 'PUT', {
        sheet: stored.sheet,
      });
      const raw = await res.text();
      // 声明成功是 201（路由口径）；400/404/409 都算没被接受
      expect([200, 201], `${card.id} 未被服务端接受：${raw}`).toContain(res.status);
      const body = JSON.parse(raw) as {
        sheet: { classId?: string; hp: { max: number }; ac: number };
      };
      expect(body.sheet.classId, card.id).toBe(card.classId);
      expect(body.sheet.hp.max, card.id).toBe(card.hpMax);
      expect(body.sheet.ac, card.id).toBe(card.ac);
    }

    // ⑥ 开团（页面「开始游戏」）
    const started = await emitAck(host, 'session:start', {
      moduleId: 'lost-mine-of-phandelver-5e',
      settings: {
        provider: 'mock',
        model: 'mock-1',
        temperature: 0.7,
        maxHistoryMessages: 40,
        worldBookBudgetTokens: 3000,
        scanDepth: 4,
        contextWindowTokens: 32_768,
        outputReserveTokens: 2_048,
      },
    });
    expect(started.ok, JSON.stringify(started).slice(0, 200)).toBe(true);

    // ⑦ 逐张核对：进了状态板、classId 对、法术位按职业铺好
    const state = (await (await api(base, `/rooms/${room.id}/state`)).json()) as {
      stateBoard: {
        pcs: Record<
          string,
          {
            sheet: { classId?: string; hp: { max: number }; ac: number };
            resources?: Array<{ name: string; current: number; max: number }>;
          }
        >;
      };
    };
    const pcs = state.stateBoard.pcs;
    for (const [i, card] of CARDS.entries()) {
      const pc = pcs[memberIds[i]!];
      expect(pc, `${card.id} 没进状态板`).toBeDefined();
      expect(pc!.sheet.classId, `${card.id} 的 classId`).toBe(card.classId);
      expect(pc!.sheet.hp.max, card.id).toBe(card.hpMax);
      expect(pc!.sheet.ac, card.id).toBe(card.ac);

      const slots = (pc!.resources ?? []).filter((r) => r.name.includes('法术位'));
      if (card.caster) {
        // 牧师/法师 1 级：一环法术位 2（examples/dnd2024/spell-slots.json）
        const slot = slots.find((r) => r.name.includes('一环'));
        expect(slot, `${card.id}（施法者）没有一环法术位`).toBeDefined();
        expect(slot!.max, card.id).toBe(2);
        expect(slot!.current, card.id).toBe(2);
      } else {
        expect(slots, `${card.id} 不是施法者，不该有法术位`).toEqual([]);
      }
    }
  }, 90_000);
});
