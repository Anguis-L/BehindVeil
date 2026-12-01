import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { io, type Socket } from 'socket.io-client';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * 「开箱即跑」的端到端验证（M25 / P2-23）。
 *
 * ## 这条用例在守什么
 * P2-23 之前：`seed-example-module.mjs` **只**装示例模组 —— 模组自带的 `monster-cards/` 跟着整树拷贝进去了 ✓，
 * **但角色卡库 `data/cards/` 没进去**，而**没有任何一处会告诉用户「还要再跑一个脚本」**
 * （那句话只写在 `export-pc-cards-to-library.mjs` 的注释里）⇒ **「开箱即跑」只成立一半**。
 *
 * ## 判据为什么必须是「从空目录起跑一条命令」
 * 原来的错判来自**文本判据**（`grep monster-cards scripts/...` = 0 命中 ⇒ 断言「卡没进部署」）——
 * 而机制是 **`cp(..., {recursive:true})` 整树拷贝**，**grep 看不见它**。
 * ⇒ 这里一律用**行为判据**：**空 `data/` → 跑 `pnpm seed` 的那条命令 → 断言产物真的在**。
 *
 * 覆盖：① 模组 + 模组自带怪物卡（28 张）落盘；② **角色卡库**（5 张 LMoP 预生成卡）落盘；
 * ③ **用户自建的卡不被覆盖、不被删**；④ **幂等**（连跑两次产物逐字节不变）；
 * ⑤ **e2e**：`GET /cards` / `GET /monster-cards?moduleRef=…` 都查得到，且**真能一键声明一个 PC**。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEED_SCRIPT = path.join(ROOT, 'scripts', 'seed-example-module.mjs');
const SERVER_DIST = path.join(ROOT, 'packages', 'server', 'dist', 'index.js');
const SHARED_DIST = path.join(ROOT, 'packages', 'shared', 'dist', 'index.js');

const MODULE_ID = 'lost-mine-of-phandelver-5e';
/** 用户自建卡（探针残留那种）：seed 之后必须原样还在 */
const USER_MONSTER_ID = 'mon-w1kldm';
const PREGEN = [
  'lmop-pregen-dwarf-cleric-soldier.json',
  'lmop-pregen-elf-wizard-acolyte.json',
  'lmop-pregen-halfling-rogue-criminal.json',
  'lmop-pregen-human-fighter-folk-hero.json',
  'lmop-pregen-human-fighter-noble.json',
];

const created: string[] = [];
const sockets: Socket[] = [];
const apps: Array<{ close(): Promise<void> }> = [];

/** 跑那条「开箱即跑」命令（= `pnpm seed` 指向的同一个脚本），返回退出码与输出 */
function runSeed(dataDir: string): { status: number; output: string } {
  const res = spawnSync(process.execPath, [SEED_SCRIPT, '--data-dir', dataDir], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  return { status: res.status ?? -1, output: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

async function freshDataDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'bv-seed-'));
  created.push(dir);
  return dir;
}

/** 先在空目录里放两张「用户自建」卡：一张怪物卡、一张角色卡 */
async function withUserCards(dataDir: string): Promise<void> {
  await mkdir(path.join(dataDir, 'monster-cards'), { recursive: true });
  await mkdir(path.join(dataDir, 'cards'), { recursive: true });
  await writeFile(
    path.join(dataDir, 'monster-cards', `${USER_MONSTER_ID}.json`),
    JSON.stringify(
      { id: USER_MONSTER_ID, name: '用户自建怪', cr: '1', ac: 12, hpExpr: '2d8' },
      null,
      2,
    ),
    'utf8',
  );
  await writeFile(
    path.join(dataDir, 'cards', 'user-custom.json'),
    JSON.stringify({ spec: 'chara_card_v3', data: { name: '用户自建卡' } }, null, 2),
    'utf8',
  );
}

async function snapshotCards(dataDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const sub of ['cards', 'monster-cards']) {
    const dir = path.join(dataDir, sub);
    for (const f of await readdir(dir).catch(() => [])) {
      out[`${sub}/${f}`] = await readFile(path.join(dir, f), 'utf8');
    }
  }
  return out;
}

interface AppLike {
  listen(opts: { port: number; host: string }): Promise<unknown>;
  close(): Promise<void>;
  server: { address(): { port: number } | null };
}

async function startServer(dataDir: string): Promise<number> {
  const { createServer } = (await import(/* @vite-ignore */ pathToFileURL(SERVER_DIST).href)) as {
    createServer(opts: Record<string, unknown>): Promise<AppLike>;
  };
  const app = await createServer({ dataDir, logger: false });
  apps.push(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  return app.server.address()?.port ?? 0;
}

/** 成员只能靠 socket `room:join` 产生（没有 POST /members 路由） */
async function joinAsPlayer(port: number, inviteCode: string, name: string): Promise<string> {
  const { PROTOCOL_VERSION } = (await import(
    /* @vite-ignore */ pathToFileURL(SHARED_DIST).href
  )) as {
    PROTOCOL_VERSION: string;
  };
  const socket = io(`http://127.0.0.1:${port}`, {
    auth: { protocol: PROTOCOL_VERSION },
    transports: ['websocket'],
    reconnection: false,
  });
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.on('connect', () => resolve());
    socket.on('connect_error', (err: Error) => reject(err));
  });
  const ack = (await new Promise((resolve) =>
    socket.emit('room:join', { inviteCode, name }, resolve),
  )) as { ok: boolean; memberId?: string };
  if (!ack.ok || ack.memberId === undefined) throw new Error('玩家进房失败');
  return ack.memberId;
}

afterAll(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const app of apps.splice(0)) await app.close();
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('开箱即跑：空 data/ 跑一条命令（P2-23）', () => {
  it('① 模组 + 模组自带怪物卡 + 角色卡库都落盘；② 用户自建卡不动；③ 连跑两次幂等', async () => {
    const dataDir = await freshDataDir();
    await withUserCards(dataDir);

    const first = runSeed(dataDir);
    expect(first.status, `seed 退出码应为 0；输出：\n${first.output}`).toBe(0);

    // ---- ① 模组与它自带的怪物卡（整树拷贝，grep 看不见的那条路）----
    const moduleCards = await readdir(
      path.join(dataDir, 'modules', MODULE_ID, 'monster-cards'),
    ).catch(() => []);
    expect(moduleCards.length, '模组自带的怪物卡应随整树拷贝落盘（LMoP 28 张）').toBe(28);
    expect(moduleCards).toContain('ash-zombie.json'); // 第四幕那批
    expect(moduleCards).toContain('flameskull.json');

    // ---- ② 角色卡库（**这是 P2-23 修的那一半**）----
    const cards = await readdir(path.join(dataDir, 'cards'));
    for (const f of PREGEN) expect(cards, `角色卡库应含 ${f}`).toContain(f);

    // ---- ③ 用户自建卡原样还在（seed 只补缺）----
    const userMonster = await readFile(
      path.join(dataDir, 'monster-cards', `${USER_MONSTER_ID}.json`),
      'utf8',
    );
    expect(JSON.parse(userMonster).name).toBe('用户自建怪');
    const userCard = await readFile(path.join(dataDir, 'cards', 'user-custom.json'), 'utf8');
    expect(JSON.parse(userCard).data.name).toBe('用户自建卡');

    // ---- ④ 幂等：再跑一次，退出码 0 且产物逐字节不变 ----
    const before = await snapshotCards(dataDir);
    const second = runSeed(dataDir);
    expect(second.status, `第二次 seed 也应退出码 0；输出：\n${second.output}`).toBe(0);
    expect(await snapshotCards(dataDir)).toEqual(before);
  });

  it('⑤ e2e：两张卡库都查得到，且**真能一键声明**一个 PC', async () => {
    const dataDir = await freshDataDir();
    expect(runSeed(dataDir).status).toBe(0);
    const port = await startServer(dataDir);
    const base = `http://127.0.0.1:${port}`;

    // ---- 角色卡库：GET /cards 有那 5 张预生成卡 ----
    // ⚠️ `CardEntry.id` **就是文件名（含 `.json`）**（`domain/character/library.ts` `id: fileName`），
    //    声明时用的也是它 —— 这条口径在 test 里钉住，免得下一个人再猜一次。
    const cardsBody = (await (await fetch(`${base}/cards`)).json()) as Array<{ id?: string }>;
    const cardIds = cardsBody.map((c) => c.id ?? '');
    for (const f of PREGEN) expect(cardIds, `GET /cards 应含 ${f}`).toContain(f);

    // ---- 怪物卡库：带 moduleRef 时，模组自带的 28 张经「有效视图」可见 ----
    const monstersBody = (await (
      await fetch(`${base}/monster-cards?moduleRef=${MODULE_ID}`)
    ).json()) as Array<{ id: string }>;
    expect(monstersBody.length, '模组自带怪物卡应经有效视图可见').toBe(28);
    expect(monstersBody.map((m) => m.id)).toContain('flameskull');

    // ---- 「一键声明」：建房 → socket 进房拿 memberId → 用卡声明 → 板上真的有这张卡 ----
    const room = (await (
      await fetch(`${base}/rooms`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '开箱即跑验收房' }),
      })
    ).json()) as { id: string; inviteCode: string };
    const memberId = await joinAsPlayer(port, room.inviteCode, '验收玩家');

    const declared = await fetch(`${base}/rooms/${room.id}/pcs/${memberId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cardId: 'lmop-pregen-dwarf-cleric-soldier.json' }),
    });
    const declaredBody = (await declared.json().catch(() => null)) as { message?: string } | null;
    expect(
      declared.status,
      `用卡声明应成功（这就是「列表里有」与「能用」的区别）；服务端说：${
        declaredBody?.message ?? '(无正文)'
      }`,
    ).toBe(201);

    // 声明落在**房间名册**（`GET /rooms/:roomId/pcs`）——不是会话状态板：
    // 状态板是**每场会话**的，没开团时那边自然是空的（这正是「声明」与「上板」两件事的分界）。
    const roster = (await (await fetch(`${base}/rooms/${room.id}/pcs`)).json()) as Array<{
      memberId: string;
      sheet?: { classId?: string };
    }>;
    const mine = roster.find((r) => r.memberId === memberId);
    expect(mine, '名册里应出现刚声明的 PC').toBeDefined();
    expect(mine?.sheet?.classId, '声明出来的应是矮人牧师（cleric）').toBe('cleric');
  });
});
