import { cp, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { io, type Socket } from 'socket.io-client';

/**
 * P1-8：**开团后才进房的玩家，到底拿不拿得到角色**。
 *
 * ## 这处缺陷的形状
 *
 * 房主已开团，一个玩家**此时才进房**。他需要一张角色卡才能上桌，而界面上四条路全断：
 * 「已声明 PC」里没有他 → 「用卡声明 / 用速建表声明」被 `sessionActive` 禁用 →
 * 而 tooltip 推荐「同步进当前会话」，**那个按钮只渲染在「已声明 PC」的行里**
 * （没声明就没有行、没有行就没有按钮）⇒ **死循环**。
 *
 * ## 本用例钉住的那个事实（整条修法的依据）
 *
 * **服务端本来就是允许的**：`PUT /rooms/:id/pcs/:memberId`（声明）与 `DELETE`（撤销）
 * **都没有 `sessionActive` 检查**，`sync-to-board` 的注释更写着「本端点就是那把钥匙」。
 * ⇒ 这处缺陷**不是缺功能，是 UI 单方面否决了服务端已有的能力**。
 * 下面第 ③ 步（开团后 PUT → 201）就是这条依据的**可执行形式**。
 *
 * ## 三层验证里的第 2 层（真 socket + REST）
 *
 * 剧本：建房 → host/A 进房 → **A 开团前声明**（cleric）→ **开团** → **B 此刻才进房** →
 * ① 名册与状态板都没有 B（复现现场）② **B 自己发起一个需要角色的动作 → 被拒**
 * （证明这个门是真的，不是纸面担心）③ 开团后声明 B → **201**（服务端本来就允许）
 * ④ `sync-to-board` → **200** ⑤ 板上真的有 B + **法术位按职业铺好**（cleric 有 / fighter 无）
 * ⑥ **B 再发起同一个动作 → 成功**（他是**真的能玩**，不只是板上多了一行）
 * ⑦ 已在板上的 B 再同步 → **仍是 409**（P0-7 语义不许悄悄改变）
 * ⑧ 撤销后同步 → 404，且**文案逐字指向界面按钮名**（三分材料同口径）。
 *
 * 为什么用 `item:use`（治疗药水）当「需要角色的动作」：它是**玩家自己发起**的事件，
 * 且服务端在 `board.pcs[key] === undefined` 时**明确拒绝并报「状态板上找不到角色」**
 * —— 它同时是「没角色时玩不了」与「有角色时真能玩」的同一把尺子。
 */

const SERVER_DIST = fileURLToPath(new URL('../../packages/server/dist', import.meta.url));
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const { createServer } = (await import(pathToFileURL(path.join(SERVER_DIST, 'index.js')).href)) as {
  createServer(opts: Record<string, unknown>): Promise<AppLike>;
};
const { createMockLlm } = (await import(
  pathToFileURL(path.join(SERVER_DIST, 'adapters/llm/mock.js')).href
)) as { createMockLlm(options: { script?: unknown[] }): unknown };
const { PROTOCOL_VERSION } = (await import(
  pathToFileURL(path.join(SERVER_DIST, '../../shared/dist/index.js')).href
)) as { PROTOCOL_VERSION: string };

type AnyRecord = Record<string, unknown>;

interface AppLike {
  listen(opts: { port: number; host: string }): Promise<unknown>;
  close(): Promise<void>;
  server: { address(): { port: number } | null };
}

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
  // `content-type: application/json` **只在真有 body 时**才带：无 body 的 POST/DELETE
  // 带上它会被 Fastify 判成「空 JSON 体」直接 400（实测踩到）——与界面同一口径
  // （`http.ts` 也是没有 body 就不塞这个头）。
  return fetch(`${base}${p}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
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
): Promise<AnyRecord> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (ack: unknown) => resolve((ack ?? {}) as AnyRecord));
    setTimeout(() => resolve({ ok: false, message: `${event} 超时` }), timeoutMs);
  });
}

/** 一瓶治疗药水（P2-6 唯一在册的消耗品）：`item:use` 的靶子 */
const POTION = { name: '治疗药水', equipped: false, itemId: 'potion-of-healing', count: 2 };

/**
 * 角色卡：**施法者用 cleric、非施法者用 fighter** —— 验收要求「法术位按职业铺好
 * （施法者有、非施法者无）」，这两种各一个才能把话说满。
 * `hp.current < hp.max` 是为了让 `item:use` 真的回血（满血用药会走另一条分支）。
 */
function sheetOf(playerName: string, classId: string): AnyRecord {
  return {
    rulebook: 'dnd5e',
    playerName,
    classId,
    level: 1,
    xp: 0,
    abilities: { str: 12, dex: 12, con: 14, int: 10, wis: 14, cha: 10 },
    proficiencyBonus: 2,
    ac: 14,
    hp: { max: 12, current: 6 },
    proficientSkills: [],
    proficientSaves: [],
    items: [POTION],
  };
}

/** 模组三件套：本用例只借它把会话开起来（dnd5e 规则书，init-state 不许有 PC） */
async function writeModule(dataDir: string): Promise<void> {
  const dir = path.join(dataDir, 'modules', 'e2e-mid');
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: 'e2e-mid',
      name: '中途加入验收',
      version: '1.0.0',
      rulebook: 'dnd5e',
      apiVersion: '1',
      entry: { kpCard: 'kp-card.json', worldBook: 'worldbook.json', initState: 'init-state.json' },
    }),
  );
  await writeFile(
    path.join(dir, 'kp-card.json'),
    JSON.stringify({
      spec: 'chara_card_v3',
      data: {
        name: '守秘人',
        description: '只叙述，不宣告判定。',
        scenario: '中途加入验收',
        first_mes: '',
        mes_example: '',
        extensions: { aidle: { rulebook: 'dnd5e' } },
      },
    }),
  );
  await writeFile(path.join(dir, 'worldbook.json'), JSON.stringify({ entries: [] }));
  await writeFile(
    path.join(dir, 'init-state.json'),
    JSON.stringify({
      scene: { name: '潮音洞穴入口', time: '黄昏', publicDesc: '洞口窄得只容一人侧身。' },
      facts: ['货车停在路边'],
      opening: '以洞口的凉风开场。',
    }),
  );
}

const SETTINGS = {
  provider: 'openai-compat',
  model: 'mock',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
  contextWindowTokens: 32768,
  outputReserveTokens: 2048,
};

describe('P1-8 开团后才进房的玩家：拿到角色，并且真的能玩', () => {
  it('名册与板上都没有他 → 他自己发起动作被拒 → 开团后声明 201 → 同步 200 → 动作成功 → 再同步 409', async () => {
    // ---- 环境：5e 规则数据必须种子（法术位表），否则铺不出法术位 ----
    const dataDir = await mkdtemp(path.join(tmpdir(), 'bv-mid-'));
    temps.push(dataDir);
    await cp(path.join(ROOT, 'examples/dnd2024'), path.join(dataDir, 'dnd2024'), {
      recursive: true,
    });
    await writeModule(dataDir);

    const llm = createMockLlm({
      script: [{ delta: '（开场）洞口的凉风扑面。\n' }, { stop: true }],
    });
    const app = await createServer({ dataDir, logger: false, llm });
    closers.push(async () => app.close());
    await app.listen({ port: 0, host: '127.0.0.1' });
    await sleep(150);
    const port = (app.server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    const room = (await (
      await api(base, '/rooms', 'POST', { name: '中途加入房', memberLimit: 6 })
    ).json()) as { id: string; inviteCode: string; hostToken: string };

    const host = await connect(port);
    const hostAck = await emitAck(host, 'room:join', {
      inviteCode: room.inviteCode,
      hostToken: room.hostToken,
      name: '守秘人',
    });
    expect(hostAck['ok']).toBe(true);

    // ---- A：**开团前**就进房并声明（对照组：这条路一直是通的） ----
    const aSock = await connect(port);
    const aAck = await emitAck(aSock, 'room:join', { inviteCode: room.inviteCode, name: '阿汀' });
    const memberA = String(aAck['memberId']);
    expect(
      (
        await api(base, `/rooms/${room.id}/pcs/${memberA}`, 'PUT', {
          sheet: sheetOf('阿汀', 'cleric'),
        })
      ).status,
    ).toBe(201);

    // ---- 开团 ----
    const startAck = await emitAck(host, 'session:start', {
      moduleId: 'e2e-mid',
      settings: SETTINGS,
    });
    expect(startAck['ok'], JSON.stringify(startAck)).toBe(true);
    await sleep(200);

    // ---- B：**开团之后**才进房（这就是现场） ----
    const bSock = await connect(port);
    const bAck = await emitAck(bSock, 'room:join', { inviteCode: room.inviteCode, name: '银须' });
    expect(bAck['ok'], JSON.stringify(bAck)).toBe(true);
    const memberB = String(bAck['memberId']);
    const bToken = `pc:${memberB}`;

    // ① 名册（面板「已声明 PC」列表的数据源）与状态板里都**没有** B
    const rosterMid = (await (await api(base, `/rooms/${room.id}/pcs`)).json()) as AnyRecord[];
    expect(rosterMid.map((d) => d['memberId'])).not.toContain(memberB);
    let board = (await (await api(base, `/rooms/${room.id}/state`)).json()) as {
      stateBoard: AnyRecord;
    };
    expect((board.stateBoard['pcs'] as AnyRecord)[memberB]).toBeUndefined();

    // ② **B 自己发起一个需要角色的动作 → 被拒**：
    //    这一条证明「没角色就真的玩不了」，不是纸面担心
    const before = await emitAck(bSock, 'item:use', { tokenId: bToken, itemIndex: 0 });
    expect(before['ok']).toBe(false);
    expect(String(before['message'])).toContain('状态板上找不到角色');

    // ③ **开团后声明 → 201**：服务端本来就允许（UI 曾经单方面否决了这一步）
    const declared = await api(base, `/rooms/${room.id}/pcs/${memberB}`, 'PUT', {
      sheet: sheetOf('银须', 'cleric'),
    });
    expect(declared.status, await declared.clone().text()).toBe(201);

    // ④ 同步进当前会话（逃生门 C）
    const syncRes = await api(base, `/rooms/${room.id}/pcs/${memberB}/sync-to-board`, 'POST', {});
    expect(syncRes.status, await syncRes.clone().text()).toBe(200);
    const syncBody = (await syncRes.json()) as { notice?: string; resources?: AnyRecord[] };
    expect(String(syncBody.notice)).toContain('当前会话');

    // ⑤ 板上真的有 B，且**法术位按职业铺好**
    board = (await (await api(base, `/rooms/${room.id}/state`)).json()) as {
      stateBoard: AnyRecord;
    };
    const pcs = board.stateBoard['pcs'] as Record<string, AnyRecord>;
    expect(pcs[memberB], '同步后状态板上必须真的有这个角色').toBeDefined();
    expect((pcs[memberB]!['sheet'] as AnyRecord)['playerName']).toBe('银须');
    const bResources = (pcs[memberB]!['resources'] ?? []) as AnyRecord[];
    expect(bResources.length, 'cleric 是施法者，同步必须按开团口径铺好法术位').toBeGreaterThan(0);
    expect(bResources.some((r) => Number(r['max'] ?? 0) > 0)).toBe(true);

    // ⑥ **B 再发起同一个动作 → 成功**：他是真的能玩，不只是板上多了一行
    const after = await emitAck(bSock, 'item:use', { tokenId: bToken, itemIndex: 0 });
    expect(after['ok'], JSON.stringify(after)).toBe(true);
    expect(Number(after['healed'] ?? 0)).toBeGreaterThan(0);

    // ⑦ **不许回归**：已在板上的成员再点同步 → 仍是 409（P0-7 语义）
    const again = await api(base, `/rooms/${room.id}/pcs/${memberB}/sync-to-board`, 'POST', {});
    expect(again.status).toBe(409);
    const againBody = (await again.json()) as { message?: string };
    expect(String(againBody.message)).toContain('已经有这个角色');

    // ---- C：非施法者中途加入 → 同步后**没有**法术位（「施法者有、非施法者无」的另一半） ----
    const cSock = await connect(port);
    const cAck = await emitAck(cSock, 'room:join', { inviteCode: room.inviteCode, name: '布伦娜' });
    const memberC = String(cAck['memberId']);
    expect(
      (
        await api(base, `/rooms/${room.id}/pcs/${memberC}`, 'PUT', {
          sheet: sheetOf('布伦娜', 'fighter'),
        })
      ).status,
    ).toBe(201);
    const cSync = await api(base, `/rooms/${room.id}/pcs/${memberC}/sync-to-board`, 'POST', {});
    expect(cSync.status).toBe(200);
    const cBody = (await cSync.json()) as { resources?: AnyRecord[] };
    expect(cBody.resources ?? [], 'fighter 不是施法者，不该铺法术位').toEqual([]);
    board = (await (await api(base, `/rooms/${room.id}/state`)).json()) as {
      stateBoard: AnyRecord;
    };
    expect((board.stateBoard['pcs'] as AnyRecord)[memberC]).toBeDefined();

    // ⑧ 【P2-21】已在会话里的成员：**名册操作由服务端自己拦下（409）**
    //
    // 在 task-40 之前，这条不变量**由两层各自维护**（UI 的成员粒度禁用 + `sync` 的 409），
    // 服务端自己不拦：任何一层将来被改，服务端就会照收 201 ⇒ 名册变了、本场角色仍是旧的、
    // 没有任何人报错。这一条把不变量**钉在它该在的层上**。
    const bPut = await api(base, `/rooms/${room.id}/pcs/${memberB}`, 'PUT', {
      sheet: sheetOf('冒名顶替', 'fighter'),
    });
    expect(bPut.status, '已在板上：服务端必须自己拦住，不能只靠 UI 与 sync 两层').toBe(409);
    const bPutBody = (await bPut.json()) as { message?: string };
    // 文案必须说清「为什么 + 该走哪条路」，且与界面禁用原因同源（共享层常量）
    expect(String(bPutBody.message)).toContain('已在当前会话里');
    expect(String(bPutBody.message)).toContain('重开团');
    expect(String(bPutBody.message)).toContain('状态板');

    const cDel = await api(base, `/rooms/${room.id}/pcs/${memberC}`, 'DELETE');
    expect(cDel.status, '已在板上：撤销同样必须被服务端拦下').toBe(409);

    // 拒绝是**无损的**：名册一个字都没动（守卫要防的正是「名册被改了、本场却没变」）
    const rosterAfter = (await (await api(base, `/rooms/${room.id}/pcs`)).json()) as Array<
      AnyRecord & { memberId: string; sheet: AnyRecord }
    >;
    expect(rosterAfter.find((d) => d['memberId'] === memberB)?.sheet['playerName']).toBe('银须');
    expect(rosterAfter.some((d) => d['memberId'] === memberC)).toBe(true);

    // ⑨ **但开团后、还没进会话的成员必须照旧可声明/可撤销**
    //    （P1-8 刚打开的那条路，专门钉住它：加守卫最容易犯的错就是把这条门关回去）
    const dSock = await connect(port);
    const dAck = await emitAck(dSock, 'room:join', {
      inviteCode: room.inviteCode,
      name: '迟到者丁',
    });
    expect(dAck['ok']).toBe(true);
    const memberD = String(dAck['memberId']);
    expect(
      (
        await api(base, `/rooms/${room.id}/pcs/${memberD}`, 'PUT', {
          sheet: sheetOf('迟到者丁', 'fighter'),
        })
      ).status,
      '开团后、还没进会话的成员：声明必须仍然放行',
    ).toBe(201);
    expect(
      (await api(base, `/rooms/${room.id}/pcs/${memberD}`, 'DELETE')).status,
      '开团后、还没进会话的成员：撤销必须仍然放行',
    ).toBe(204);

    // ⑩ 撤销后同步 → 404，且文案与界面按钮名逐字同口径
    const dSync = await api(base, `/rooms/${room.id}/pcs/${memberD}/sync-to-board`, 'POST', {});
    expect(dSync.status).toBe(404);
    const notDeclared = (await dSync.json()) as { message?: string };
    // 「三分材料说同一件事」：这条 404 必须逐字指向界面上的按钮名
    expect(String(notDeclared.message)).toContain('用卡声明');
    expect(String(notDeclared.message)).toContain('同步进当前会话');
  }, 60_000);
});
