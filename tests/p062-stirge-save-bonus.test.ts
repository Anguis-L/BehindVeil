import { readFileSync } from 'node:fs';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@behindveil/shared';
import {
  createDataLayout,
  type DataLayout,
} from '../packages/server/src/adapters/storage/layout.js';
import { installSampleModules } from '../packages/server/src/domain/module/library.js';
import { addMember } from '../packages/server/src/domain/session/members.js';
import { createRoom } from '../packages/server/src/domain/session/rooms.js';

/**
 * **P2-29 端到端**：`stirge`（吸血蚊）补了 `saveBonus` 后，**放怪 → 实例有值 → 施豁免法术 → 骰式带 +3**。
 *
 * ## 为什么用 stirge
 * task-62 里只有 3 张卡能在仓库找到数据源（`ochre-jelly` / `stirge` / `wraith`）；
 * `stirge` 的 **DEX = 16 ⇒ 豁免 +3**（附录 `b2.md:241`「蝠翼怪」，块内**无「豁免」行** ⇒ 取属性调整值）。
 * DEX +3 与「无加值」在骰式里一眼可辨（`1d20+3>=` vs `1d20>=`）。
 *
 * ## 这条用例守住什么
 * 只断言「卡上有 saveBonus」是不够的（那是 task-62 的脚本已验）。
 * 这里走**真实路径**：卡库卡 → `POST /monster-cards` → 放桌 → 实例 → **圣火术（DEX 豁免）** ⇒
 * 骰式必须是 `1d20+3>=DC`。**这是「填的数据真的进了骰子」的证明。**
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
let memberId = '';
const sockets: Socket[] = [];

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
  const dir = await mkdtemp(path.join(tmpdir(), 'bv-p062-'));
  created.push(dir);
  layout = createDataLayout(dir);
  // 法术数据（combat:cast 需要 mechanics.json / spell-slots.json / classes）
  await cp(path.join(ROOT, 'examples/dnd2024'), path.join(dir, 'dnd2024'), { recursive: true });
  await installSampleModules(layout);

  const mod = (await import(path.join(ROOT, 'packages/server/dist/index.js'))) as {
    createServer(opts: Record<string, unknown>): Promise<AppLike>;
  };
  app = await mod.createServer({ dataDir: dir, logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${String(app.server.address()?.port ?? 0)}`;

  const room = await createRoom(layout, {
    name: 'P062',
    memberLimit: 4,
    hostName: 'Host',
  } as never);
  roomId = room.id;
  inviteCode = room.inviteCode;
  hostToken = room.hostToken;
  const m = await addMember(layout, roomId, { name: 'Host', role: 'host' });
  memberId = m.id;
}, 120_000);

afterAll(async () => {
  for (const s of sockets) s.close();
  if (app !== null) await app.close();
  await Promise.all(created.splice(0).map((d) => rm(d, { recursive: true, force: true })));
}, 60_000);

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

/** 收集 dice 广播：形如 `1d20+3>=13` */
function collectDice(sock: Socket): Array<{ expr: string }> {
  const out: Array<{ expr: string }> = [];
  sock.on('msg:broadcast', (p: { msg?: { type?: string; roll?: { expr: string } } }) => {
    if (p.msg?.type === 'dice' && p.msg.roll) out.push(p.msg.roll);
  });
  return out;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('P2-29 stirge 的 saveBonus 真的进了骰子', () => {
  it('放 stirge ⇒ 实例 saveBonus.dex=3；对它施圣火术 ⇒ 骰式带 +3', async () => {
    const stirgeCard = JSON.parse(
      readFileSync(path.join(ROOT, 'examples/monster-cards/stirge.json'), 'utf8'),
    ) as { saveBonus?: { dex?: number } };
    expect(stirgeCard.saveBonus?.dex, '卡库 stirge.json 应带 saveBonus.dex=3').toBe(3);

    const sock = await connect();
    await ack(sock, 'room:join', { inviteCode, name: 'Host', hostToken });

    // 声明一个 5 级牧师（圣火术是牧师戏法）
    const putPc = await fetch(`${base}/rooms/${roomId}/pcs/${memberId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sheet: {
          rulebook: 'dnd5e',
          playerName: '牧师',
          occupation: '侍僧',
          abilities: { str: 10, dex: 12, con: 14, int: 10, wis: 16, cha: 8 },
          proficiencyBonus: 3,
          ac: 13,
          hp: { max: 33, current: 33 },
          proficientSkills: [],
          proficientSaves: ['wis', 'cha'],
          classId: 'cleric',
          level: 5,
        },
      }),
    });
    expect(putPc.status, `声明 PC 应 2xx：${await putPc.text()}`).toBeLessThan(300);

    const startAck = await ack(sock, 'session:start', {
      moduleId: 'lost-mine-of-phandelver-5e',
      settings: SETTINGS,
    });
    expect(startAck, `session:start 失败：${JSON.stringify(startAck)}`).not.toHaveProperty(
      '__timeout',
    );
    const mapAck = await ack(sock, 'map:create', { presetId: 'cragmaw-hideout' });
    expect(mapAck, `map:create 失败：${JSON.stringify(mapAck)}`).not.toHaveProperty('__timeout');
    expect(mapAck.ok, `map:create 应成功：${JSON.stringify(mapAck)}`).toBe(true);
    await sleep(300);

    // 放 stirge（走真实卡库卡 → 实例）
    const post = await fetch(`${base}/monster-cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(stirgeCard),
    });
    const postText = await post.text();
    expect(post.status, `建卡应 201：${postText}`).toBe(201);
    const cardId = (JSON.parse(postText) as { id: string }).id;
    const placed = await fetch(`${base}/rooms/${roomId}/monsters`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cardId, count: 1 }),
    });
    expect(placed.status, `放怪应 201：${await placed.text()}`).toBe(201);
    await sleep(300);

    // ① 实例上必须有 saveBonus.dex=3
    const state = (await (await fetch(`${base}/rooms/${roomId}/state`)).json()) as {
      stateBoard: { monsters?: Record<string, { cardId?: string; saveBonus?: { dex?: number } }> };
    };
    const mine = Object.values(state.stateBoard.monsters ?? {}).find((m) => m.cardId === cardId);
    expect(mine, '刚放的 stirge 应在状态板上').toBeDefined();
    expect(mine?.saveBonus?.dex, '实例上必须有 saveBonus.dex=3').toBe(3);
    const monsterTokenId = Object.entries(state.stateBoard.monsters ?? {}).find(
      ([, m]) => m.cardId === cardId,
    )?.[0];
    expect(monsterTokenId, '应能拿到怪物令牌 id').toBeDefined();

    // ② 施圣火术（DEX 豁免）⇒ 骰式带 +3
    const dice = collectDice(sock);
    const castRes = await ack(sock, 'combat:cast', {
      spell: 'sacred-flame',
      casterTokenId: `pc:${memberId}`,
      targetTokenIds: [`mon:${monsterTokenId}`],
    });
    await sleep(600);
    expect(castRes, `combat:cast 失败：${JSON.stringify(castRes)}`).not.toHaveProperty('__timeout');
    const saves = dice.filter((d) => d.expr.includes('>='));
    expect(
      saves.length,
      `圣火术应让 stirge 掷一次豁免。castRes=${JSON.stringify(castRes)}；dice=${JSON.stringify(
        dice.map((d) => d.expr),
      )}`,
    ).toBeGreaterThanOrEqual(1);
    expect(
      saves.some((d) => /1d20\+3>=/.test(d.expr)),
      `stirge DEX+3 ⇒ 骰式应含 1d20+3>=，实际：${saves.map((d) => d.expr).join(' | ')}`,
    ).toBe(true);
  }, 90_000);
});
