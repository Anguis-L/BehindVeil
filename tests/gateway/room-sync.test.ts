import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { io, type Socket } from 'socket.io-client';

/**
 * room:sync 房间状态推送（2026-10-07 GUI 真人调试修复）的集成验证：
 * 成员进离/开团此前只以 system 消息入流，已连接客户端的成员栏与「尚未开团」态
 * 不随之刷新（后进成员不可见、玩家端开团后输入仍禁用）。本套件走真实服务端断言：
 *   - 后进成员触发 room:sync，先在线者的成员栏数据随推送更新（P1-A）；
 *   - session:start 触发 room:sync，全员拿到 activeSessionId（P0-B）；
 *   - 成员离线触发 room:sync，离线者从其余客户端的成员栏消失。
 */

const SERVER_DIST = fileURLToPath(new URL('../../packages/server/dist/index.js', import.meta.url));
const SHARED_DIST = fileURLToPath(new URL('../../packages/shared/dist/index.js', import.meta.url));

const SETTINGS = {
  provider: 'openai-compat',
  model: 'mock',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
};

type AnyRecord = Record<string, unknown>;

const created: string[] = [];
const sockets: Socket[] = [];
const apps: Array<{ close(): Promise<void> }> = [];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface AppLike {
  listen(opts: { port: number; host: string }): Promise<unknown>;
  close(): Promise<void>;
  server: { address(): { port: number } | null };
}

async function startServer(): Promise<{ port: number; dataDir: string; protocol: string }> {
  const serverModule = (await import(/* @vite-ignore */ pathToFileURL(SERVER_DIST).href)) as {
    createServer(opts: Record<string, unknown>): Promise<AppLike>;
  };
  const sharedModule = (await import(/* @vite-ignore */ pathToFileURL(SHARED_DIST).href)) as {
    PROTOCOL_VERSION: string;
  };
  const dataDir = await mkdtemp(path.join(tmpdir(), 'bv-roomsync-'));
  created.push(dataDir);
  const app = await serverModule.createServer({ dataDir, logger: false });
  apps.push(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  await sleep(150);
  return {
    port: app.server.address()?.port ?? 0,
    dataDir,
    protocol: sharedModule.PROTOCOL_VERSION,
  };
}

async function connect(port: number, protocol: string): Promise<Socket> {
  const socket = io(`http://127.0.0.1:${port}`, {
    auth: { protocol },
    transports: ['websocket'],
    reconnection: false,
  });
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.on('connect', () => resolve());
    socket.on('connect_error', (err: Error) => reject(err));
  });
  return socket;
}

function emitAck(socket: Socket, event: string, payload: unknown): Promise<AnyRecord> {
  return new Promise((resolve) =>
    socket.emit(event, payload, (resp: unknown) => resolve(resp as AnyRecord)),
  );
}

async function waitUntil(cond: () => boolean, desc: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(25);
  }
  throw new Error(`等待超时：${desc}`);
}

interface SyncPayload {
  members: Array<{ id: string; name: string; role: string }>;
  /** 在线成员（M25 / P2-20）：最后一条连接断开就移除；旧服务端可能不带（视为未知） */
  onlineMemberIds?: string[];
  activeSessionId: string | null;
}

function collectSyncs(socket: Socket): SyncPayload[] {
  const bucket: SyncPayload[] = [];
  socket.on('room:sync', (payload: unknown) => bucket.push(payload as SyncPayload));
  return bucket;
}

async function placeModule(dataDir: string, moduleId: string): Promise<void> {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const dir = path.join(dataDir, 'modules', moduleId);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id: moduleId,
      name: moduleId,
      version: '1.0.0',
      rulebook: 'coc7',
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
        scenario: '',
        first_mes: '',
        mes_example: '',
        extensions: { aidle: { rulebook: 'coc7' } },
      },
    }),
  );
  await writeFile(path.join(dir, 'worldbook.json'), JSON.stringify({ entries: [] }));
  await writeFile(
    path.join(dir, 'init-state.json'),
    JSON.stringify({ scene: { name: '', time: '', publicDesc: '' } }),
  );
}

afterAll(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const app of apps.splice(0)) await app.close();
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('room:sync 房间状态推送（2026-10-07 修复）', () => {
  it('后进成员 / 开团 / 离线三个变更点，先在线客户端均收到推送并对齐', async () => {
    const { port, dataDir, protocol } = await startServer();
    const host = await connect(port, protocol);
    const hostSyncs = collectSyncs(host);

    // ---- P1-A：Host 先进房，玩家后进——Host 收到 room:sync 且名册含两人 ----
    const room = (await (
      await fetch(`http://127.0.0.1:${port}/rooms`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '推送房' }),
      })
    ).json()) as { id: string; inviteCode: string; hostToken: string };
    const hostAck = await emitAck(host, 'room:join', {
      inviteCode: room.inviteCode,
      name: 'KP',
      hostToken: room.hostToken,
    });
    expect(hostAck['ok']).toBe(true);
    const hostMemberId = String(hostAck['memberId']);

    const player = await connect(port, protocol);
    const playerSyncs = collectSyncs(player);
    const playerAck = await emitAck(player, 'room:join', {
      inviteCode: room.inviteCode,
      name: '阿灯',
    });
    expect(playerAck['ok']).toBe(true);
    const playerId = String(playerAck['memberId']);

    await waitUntil(
      () => hostSyncs.some((s) => s.members.length === 2 && s.onlineMemberIds?.length === 2),
      'Host 收到「两人名册 + 两人在线」的推送',
    );
    const joinSync = hostSyncs.find(
      (s) => s.members.length === 2 && s.onlineMemberIds?.length === 2,
    )!;
    expect(joinSync.members.map((m) => m.name).sort()).toEqual(['KP', '阿灯']);
    expect(joinSync.activeSessionId).toBeNull();
    // 在线集合与服务端认识的两名成员一致（顺序无关）
    expect([...joinSync.onlineMemberIds!].sort()).toEqual([hostMemberId, playerId].sort());

    // ---- P0-B：开团后全员（含先在线的 Host）收到 activeSessionId ----
    await placeModule(dataDir, 'mod-sync');
    const sessionAck = await emitAck(host, 'session:start', {
      moduleId: 'mod-sync',
      settings: SETTINGS,
    });
    expect(sessionAck['ok']).toBe(true);
    const sessionId = String((sessionAck['session'] as AnyRecord)['id']);

    await waitUntil(
      () => hostSyncs.some((s) => s.activeSessionId === sessionId),
      'Host 收到开团推送',
    );
    await waitUntil(
      () => playerSyncs.some((s) => s.activeSessionId === sessionId),
      '玩家收到开团推送',
    );
    // 推送上的名册与开团时刻一致
    const startSync = playerSyncs.find((s) => s.activeSessionId === sessionId)!;
    expect(startSync.members).toHaveLength(2);

    /**
     * ---- 离线：**对照实验**（M25 / P2-20）----
     *
     * ⚠️ 这段以前写的是：
     * ```js
     * await waitUntil(() => hostSyncs.some((s) => s.members.length === 1), 'Host 收到离线推送');
     * const leaveSync = hostSyncs.find((s) => s.members.length === 1)!;
     * expect(leaveSync.members[0]?.name).toBe('KP');
     * ```
     * **它从头到尾没有验证「断开」**：`members.length === 1` 在 **Host 自己进房那一刻就已经成立**
     * （那次推送只有 KP），`find` 又会取到**那条更早的推送** ⇒ 判据在事件之前就成立（假绿）。
     * **而且它把语义说反了**：`members` 是**持久化名册**，离开**不删人**。
     *
     * 现在改成两条并排的断言，**同时证明两层是两回事**：
     *   （甲）`members` **仍然是 2 人** —— 名册不删人（task-36 里那条坑的正身）；
     *   （乙）`onlineMemberIds` **只剩 1 人** —— 在线集合**真的会删**。
     * 判据也从 `members` 换成**在线集合的变化**，这样它只在「断开之后」才成立。
     */
    const beforeLeave = hostSyncs.at(-1)!;
    expect(beforeLeave.onlineMemberIds, '断开前两人都在线').toHaveLength(2);

    /**
     * ⚠️ **必须只看「基线之后」到达的推送**（这是我上一版写错的地方，写下来防回退）：
     * 上一版等的是 `hostSyncs.some(s => s.onlineMemberIds.length === 1 && !includes(playerId))`——
     * **玩家还没进房时它就已经成立**（Host 自己那次 join 的推送：在线集合只有 KP），
     * 于是 `waitUntil` 立刻返回、`find` 又取到**那条更早的推送** ⇒
     * **与刚被我修掉的那版是同一个坑**（判据在事件之前就成立）。
     * 所以先记基线条数，只检查**断开之后**才到达的推送。
     */
    const baseline = hostSyncs.length;
    player.disconnect();
    await waitUntil(
      () => hostSyncs.slice(baseline).some((s) => !s.onlineMemberIds?.includes(playerId)),
      'Host 收到「在线集合少了阿灯」的推送（只看基线之后）',
    );
    const leaveSync = hostSyncs
      .slice(baseline)
      .find((s) => !s.onlineMemberIds?.includes(playerId))!;

    // （甲）名册：**离开不删人** —— 两人都还在（这是对照实验的另一半，别把两层混成一层）
    expect(leaveSync.members.map((m) => m.name).sort()).toEqual(['KP', '阿灯']);
    // （乙）在线：断开的那位**确实**不见了，剩下的就是 Host
    expect(leaveSync.onlineMemberIds).toEqual([hostMemberId]);

    /**
     * ---- 兜底路径（M25 / P2-20 验收④）----
     * 界面已只列在线成员，但服务端那条校验（`transferHost` 里的在线检查）**仍要保留**：
     * 直接拿**离线者**的 memberId 去打 REST，必须回**可读的 400**，而不是内部术语或静默。
     * 注意这里能构造出来，正是因为它用的是**名册**里的 id（名册不删人）——
     * 两条事实在这里合成一个用例：名册里有他 + 他不在线 ⇒ 拒绝且说人话。
     */
    const transferRes = await fetch(`http://127.0.0.1:${port}/rooms/${room.id}/host-transfer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostToken: room.hostToken, toMemberId: playerId }),
    });
    expect(transferRes.status).toBe(400);
    const transferBody = (await transferRes.json()) as { message?: string };
    expect(transferBody.message).toBe('该成员当前不在线，请换一位后重试');
  });

  it('同一成员多连接：关掉一条**仍算在线**，只有最后一条关掉才移出在线集合', async () => {
    /**
     * 这条钉的是「在线」的**精确语义**（我在 socket.ts 注释里据以断言它是权威而非近似）：
     * `handleDisconnect` 在该成员还有其他连接时**早退**，所以「关掉一条」不等于「离线」。
     * 若哪天有人把早退删掉，这条会红——而界面会开始把「还开着另一扇窗的人」显示成离线。
     */
    const { port, protocol } = await startServer();
    const host = await connect(port, protocol);
    const hostSyncs = collectSyncs(host);

    const room = (await (
      await fetch(`http://127.0.0.1:${port}/rooms`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '多连接房' }),
      })
    ).json()) as { id: string; inviteCode: string; hostToken: string };
    const hostAck = await emitAck(host, 'room:join', {
      inviteCode: room.inviteCode,
      name: 'KP',
      hostToken: room.hostToken,
    });
    expect(hostAck['ok']).toBe(true);
    const hostMemberId = String(hostAck['memberId']);

    // 同一位成员开两条连接（第二条带 memberId 重连，服务端不会当成新成员）
    const first = await connect(port, protocol);
    const firstAck = await emitAck(first, 'room:join', {
      inviteCode: room.inviteCode,
      name: '阿灯',
    });
    const playerId = String(firstAck['memberId']);
    const second = await connect(port, protocol);
    await emitAck(second, 'room:join', {
      inviteCode: room.inviteCode,
      name: '阿灯',
      memberId: playerId,
    });

    await waitUntil(
      () => hostSyncs.some((s) => s.onlineMemberIds?.includes(playerId) === true),
      '两人的在线集合含阿灯',
    );

    /**
     * 关掉**一条**（不是最后一条）：正确行为是**「不算离开」——不产生任何广播**。
     *
     * ⚠️ 这是**否定式**断言（"不该有事件"），它**没有可以等待的正向条件**：
     * 正确路径根本不发 `room:sync`。所以这里只能用**一个有界观察窗**，
     * 检查窗内是否出现「阿灯被移出在线集合」的推送——出现了就说明
     * `handleDisconnect` 里那条「同一成员还有其他连接在线，不算离开」的早退被破坏了。
     * **这不是「拿 sleep 当同步手段」**：睡眠在这里是**观测窗口本身**（非事件只能靠窗口观察），
     * 而且紧随其后还有一条**确定性**的正向断言（关最后一条 → 等它真的消失）。
     */
    const syncsBeforeExtraClose = hostSyncs.length;
    first.disconnect();
    await sleep(400);
    const wronglyRemoved = hostSyncs
      .slice(syncsBeforeExtraClose)
      .find((s) => !s.onlineMemberIds?.includes(playerId));
    expect(wronglyRemoved, '还有一条连接在线，不该出现「阿灯已离线」的推送').toBeUndefined();
    expect(hostSyncs.at(-1)!.onlineMemberIds).toContain(playerId);

    // 关掉最后一条：**确定性**正向断言——等它真的从在线集合里消失（判据只在关掉之后才成立）
    const baseline2 = hostSyncs.length; // 同样只看基线之后（否则会命中 Host 进房那条老推送）
    second.disconnect();
    await waitUntil(
      () => hostSyncs.slice(baseline2).some((s) => !s.onlineMemberIds?.includes(playerId)),
      '最后一条连接关掉后移出在线集合',
    );
    const afterAllClose = hostSyncs
      .slice(baseline2)
      .find((s) => !s.onlineMemberIds?.includes(playerId))!;
    expect(afterAllClose.onlineMemberIds).toEqual([hostMemberId]);
    expect(
      afterAllClose.members.some((m) => m.id === playerId),
      '名册仍不删人',
    ).toBe(true);
  });
});
