import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { MAX_CHECKS_PER_TURN } from '../domain/ai-directive/loop.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { io, type Socket } from 'socket.io-client';
import { afterAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type Message } from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../adapters/storage/layout.js';
import { createMockLlm, type MockLlmAdapter, type MockScriptStep } from '../adapters/llm/mock.js';
import type { LlmAdapter } from '../domain/llm.js';
import { createRoom, findByInviteCode } from '../domain/session/rooms.js';
import { readSession } from '../domain/session/sessions.js';
import { readStateBoard, saveStateBoard } from '../domain/stateboard/board.js';
import { replayAuditFile } from '../tools/audit-replay.js';
import type { StateBoard } from '@behindveil/shared';
import { attachGateway } from './socket.js';

/**
 * T-M3-06：AI 触发与检定闭环的网关集成测试（TDD §4.1/§5.4，D-07）。
 *
 * 真实 socket.io-client + MockLlm 脚本，覆盖：
 * - IC 自动触发全链路（TC-FR-05-006）：narration:delta → DiceMsg → 回注 → 续写 → narration:done
 * - 防篡改端到端（TC-FR-05-008）：指令夹带数值字段 → 白名单拒绝，E-AI-01 只达 Host，玩家无感
 * - 循环上限（TC-FR-05-007）：第 4 块被拦，只有 3 次 DiceMsg
 * - ai:invoke 每人每轮 1 次（TC-FR-05-010，D-07 轮定义）
 * - AI 忙时排队串行（TC-FR-03-005）：两条 IC 各恰好触发一次响应，不丢不交错
 *
 * 口径注记：MockLlm 的 directive 步骤本身不带前后换行——栅栏行首/行尾换行
 * 由相邻 delta 供给（真实 LLM 输出亦如此；扫描器按行识别栅栏）。
 */

const settings = {
  provider: 'openai-compat',
  model: 'deepseek-chat',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
};

const created: string[] = [];

interface AiServer {
  port: number;
  inviteCode: string;
  roomId: string;
  sessionId: string;
  layout: DataLayout;
  host: Socket;
  player: Socket;
  playerMemberId: string;
  mock: MockLlmAdapter;
  /**
   * 只在 `captureOpening: true` 时存在：开团前就挂上的 Host 侧消息采集。
   *
   * 开场白在 `session:start` 返回后立刻开始流式输出，而 `startAiServer` 返回得比它晚，
   * 那时再 `collect(host)` 会漏掉整段——所以必须在这个 helper 内部、开团之前挂上。
   */
  openingFeed?: Feed;
  cleanup(): Promise<void>;
}

async function startAiServer(
  script: MockScriptStep[],
  opts: {
    llm?: LlmAdapter;
    rulebook?: 'coc7' | 'dnd5e';
    ai?: boolean;
    /** 是否让开团自动排一轮开场白；这些用例断言「玩家发言 → 恰好一个 AI 回合」，故缺省关 */
    openingNarration?: boolean;
    /** 在开团**之前**挂上 Host 侧采集，用于断言开场白（见 `AiServer.openingFeed`） */
    captureOpening?: boolean;
    /**
     * KP 卡的叙事引导（P1-13 用）：写进 `extensions.aidle.narrative`。
     * 缺省不写 = 该模组没有节点表（与既有用例逐字节一致，行为不变 ✓）。
     */
    narrative?: Record<string, unknown>;
  } = {},
): Promise<AiServer> {
  const rulebook = opts.rulebook ?? 'coc7';
  const aiEnabled = opts.ai ?? true;
  const dataDir = await mkdtemp(path.join(tmpdir(), 'bv-socket-ai-'));
  created.push(dataDir);
  const layout = createDataLayout(dataDir);
  const app: FastifyInstance = Fastify({ logger: false });
  const mock = createMockLlm({ script });
  // ai:false → 装配侧没接上 LLM（路径 3：AI 未接入/未配置）
  const gateway = attachGateway(
    app,
    aiEnabled
      ? {
          layout,
          initialSeqs: new Map(),
          llm: opts.llm ?? mock,
          chat: { model: 'mock-model', temperature: 0.7, maxTokens: 2048 },
          openingNarration: opts.openingNarration ?? false,
        }
      : { layout, initialSeqs: new Map() },
  );
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;

  const connect = (): Promise<Socket> =>
    new Promise((resolve, reject) => {
      const client = io(`http://127.0.0.1:${port}`, {
        auth: { protocol: PROTOCOL_VERSION },
        transports: ['websocket'],
        reconnection: false,
        timeout: 5000,
      });
      client.on('connect', () => resolve(client));
      client.on('connect_error', (err: Error) => {
        client.close();
        reject(err);
      });
    });

  const room = await createRoom(layout, { name: 'AI 房' });
  const host = await connect();
  const hostAck = await new Promise<{ ok: boolean }>((resolve) =>
    host.emit(
      'room:join',
      { inviteCode: room.inviteCode, hostToken: room.hostToken, name: 'KP' },
      resolve,
    ),
  );
  if (!hostAck.ok) throw new Error('Host 进房失败');
  // T-M5-05：开团前置是模组包存在——放置最小合法包（manifest + 三件套）
  const modDir = path.join(layout.modulesDir, 'mod-1');
  await mkdir(modDir, { recursive: true });
  await writeFile(
    path.join(modDir, 'manifest.json'),
    JSON.stringify({
      id: 'mod-1',
      name: 'mod-1',
      version: '1.0.0',
      rulebook,
      apiVersion: '1',
      entry: { kpCard: 'kp-card.json', worldBook: 'worldbook.json', initState: 'init-state.json' },
    }),
  );
  await writeFile(
    path.join(modDir, 'kp-card.json'),
    JSON.stringify({
      spec: 'chara_card_v3',
      data: {
        name: '守秘人',
        description: '只叙述，不宣告判定。',
        scenario: '',
        first_mes: '',
        mes_example: '',
        extensions: {
          aidle: {
            rulebook,
            ...(opts.narrative !== undefined ? { narrative: opts.narrative } : {}),
          },
        },
      },
    }),
  );
  await writeFile(path.join(modDir, 'worldbook.json'), JSON.stringify({ entries: [] }));
  await writeFile(
    path.join(modDir, 'init-state.json'),
    JSON.stringify({ scene: { name: '', time: '', publicDesc: '' } }),
  );
  // 开场白在 session:start 返回后就开始流，必须开团前挂采集才收得到
  const openingFeed = opts.captureOpening === true ? collect(host) : undefined;
  const sessionAck = await new Promise<{ ok: boolean; session?: { id: string } }>((resolve) =>
    host.emit('session:start', { moduleId: 'mod-1', settings }, resolve),
  );
  if (!sessionAck.ok || !sessionAck.session) throw new Error('开团失败');
  // T-M5-04 真实名册：检定取值来自状态板（不再有 stub 的硬编码 alice）——
  // 装配一块含 alice 的初始板，供 Mock 剧本 pc:alice 检定取值；5e 房给 5e 卡（T-M8-03 E2E）。
  const aliceBoard: StateBoard = {
    version: 0,
    pcs: {
      alice: {
        sheet:
          rulebook === 'dnd5e'
            ? {
                rulebook: 'dnd5e',
                playerName: '爱丽丝',
                occupation: '战士',
                abilities: { str: 16, dex: 14, con: 14, int: 10, wis: 12, cha: 8 },
                proficiencyBonus: 2,
                ac: 16,
                hp: { max: 22, current: 22 },
                proficientSkills: [],
                proficientSaves: ['str', 'con'],
              }
            : {
                rulebook: 'coc7',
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
                skills: { 侦查: 60, 图书馆使用: 50, 聆听: 45, 急救: 50, 攀爬: 65 },
              },
        conditions: [],
        resources: [],
      },
    },
    scene: { name: '', time: '', publicDesc: '' },
    facts: [],
    updatedAt: new Date().toISOString(),
  };
  await saveStateBoard(layout, room.id, sessionAck.session.id, aliceBoard);
  const player = await connect();
  const playerAck = await new Promise<{ ok: boolean; memberId?: string }>((resolve) =>
    player.emit(
      'room:join',
      { inviteCode: room.inviteCode, name: '阿探', wantRole: 'player' },
      resolve,
    ),
  );
  if (!playerAck.ok || !playerAck.memberId) throw new Error('玩家进房失败');

  return {
    port,
    inviteCode: room.inviteCode,
    roomId: room.id,
    sessionId: sessionAck.session.id,
    layout,
    host,
    player,
    playerMemberId: playerAck.memberId,
    mock,
    ...(openingFeed !== undefined ? { openingFeed } : {}),
    cleanup: async () => {
      host.close();
      player.close();
      await gateway.close();
      await app.close();
    },
  };
}

/** 清理带超时竞速（沙箱 rm 慢，单次数百毫秒会撞 hook 超时；见 worldbook/store.test.ts 同款说明） */
async function rmQuietly(dir: string): Promise<void> {
  await Promise.race([
    rm(dir, { recursive: true, force: true }).catch(() => undefined),
    new Promise((r) => setTimeout(r, 2_000)),
  ]);
}

afterAll(async () => {
  await Promise.all(created.splice(0).map((dir) => rmQuietly(dir)));
});

interface Feed {
  msgs: Message[];
  deltas: string[];
  dones: number[];
  errors: { code: string; message: string }[];
}

function collect(client: Socket): Feed {
  const feed: Feed = { msgs: [], deltas: [], dones: [], errors: [] };
  client.on('msg:broadcast', (p: { msg: Message }) => feed.msgs.push(p.msg));
  client.on('narration:delta', (p: { delta: string }) => feed.deltas.push(p.delta));
  client.on('narration:done', (p: { seq: number }) => feed.dones.push(p.seq));
  client.on('error:app', (p: { code: string; message: string }) => feed.errors.push(p));
  return feed;
}

async function waitFor(cond: () => boolean, ms = 4000, label = '条件'): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * **异步**条件轮询（条件要读磁盘/会话进度，不能塞进同步的 `waitFor`）。
 *
 * ⚠️ 为什么需要它：AI 回合会**续写** —— 第一条 narrative 落地后 `executedHere>0`
 * 会再问一次模型，所以「两步推进」可能在**同一回合内**跑完 ⇒
 * 「等到 1 个 `narration:done` 就断言还是第 1 步」会**偶发红**（2026-11-02 全量实测）。
 * ⇒ **只等终态，不赌中间态**。
 */
async function waitUntil(cond: () => Promise<boolean>, ms = 8000, label = '条件'): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等待超时：${label}`);
}

/**
 * 用**既有 memberId** 另开一条连接（模拟「换标签页」或「重连」）。
 * 两条连接同时在线时，服务端按「同一成员还有其他连接在线 → 不算离开」处理
 * （`socket.ts` 的 `handleDisconnect`），这正是反滥用条款要覆盖的场景。
 */
async function connectAs(
  port: number,
  inviteCode: string,
  memberId?: string,
  name = '阿探',
): Promise<{ socket: Socket; memberId: string }> {
  const client = await new Promise<Socket>((resolve, reject) => {
    const c = io(`http://127.0.0.1:${port}`, {
      auth: { protocol: PROTOCOL_VERSION },
      transports: ['websocket'],
      reconnection: false,
      timeout: 5000,
    });
    c.on('connect', () => resolve(c));
    c.on('connect_error', reject);
  });
  const ack = await new Promise<{ ok: boolean; memberId?: string }>((resolve) =>
    client.emit(
      'room:join',
      { inviteCode, name, wantRole: 'player', ...(memberId === undefined ? {} : { memberId }) },
      resolve,
    ),
  );
  if (!ack.ok) {
    client.close();
    throw new Error('连接/加入房间失败');
  }
  // memberId 由**服务端在 ack 里下发**（诊断时用它，而不是用测试脚本的假设）
  return { socket: client, memberId: ack.memberId ?? '' };
}

/**
 * 提交一次 `ai:invoke`，并**等它的结果**（`done` = 放行 / `error` = 仍被限流）；
 * 被限流就再来一次——**等的是同一个条件**（配额已清理 / 新一轮已开启），不是固定时长。
 * 超时才算失败：那才是真缺陷（配额没清、新轮没开）。
 *
 * 为什么不能写 `sleep(120)` 赌它成立（M25 / P2-17）：这两个用例断言的是**对外承诺**
 * （「同轮重连可再次请求」「回合完成后可再次请求」），不是「120ms 后可以」。
 * 满载时 120ms 不够 → 出现「单跑必绿、满载必红」，而**失败信息还指不到真因**
 * （看起来像限流没清，其实只是读/提交太早）。
 */
async function invokeUntilAccepted(
  client: Socket,
  feed: Feed,
  deadlineMs = 8000,
): Promise<boolean> {
  const started = Date.now();
  for (;;) {
    const doneTarget = feed.dones.length + 1;
    const errTarget = feed.errors.length + 1;
    client.emit('ai:invoke', {});
    await waitFor(
      () => feed.dones.length >= doneTarget || feed.errors.length >= errTarget,
      2000,
      'ai:invoke 的结果（done=放行 / error=仍被限流）',
    );
    if (feed.dones.length >= doneTarget) return true;
    if (Date.now() - started >= deadlineMs) return false;
  }
}

const check = {
  op: 'check',
  target: 'pc:alice',
  skill: '侦查',
  difficulty: 'normal',
  label: '翻查书桌',
};

describe('IC 自动触发全链路（TC-FR-05-006 / TC-FR-03-004）', () => {
  it('narration:delta → DiceMsg → 回注 → 续写 → done，玩家与 Host 同见且无错误', async () => {
    const srv = await startAiServer([
      { delta: '你翻查书桌。\n' },
      { directive: check },
      { delta: '\n抽屉里有一把铜钥匙。' },
      { stop: true },
      { delta: '你继续搜查书房。' },
    ]);
    const hostFeed = collect(srv.host);
    const playerFeed = collect(srv.player);

    srv.player.emit('msg:send', { type: 'ic', content: '我翻查书桌。' });
    await waitFor(() => hostFeed.dones.length >= 2, 4000, '两次 narration:done（本段 + 续写）');

    // 掷骰恰好一次，数值服务端拼出：1d100<=60（爱丽丝 侦查），判定记录在案
    const dice = hostFeed.msgs.filter((m) => m.type === 'dice');
    expect(dice).toHaveLength(1);
    const roll = (
      dice[0] as { roll: { expr: string; total: number; check?: { kind: string; target: number } } }
    ).roll;
    expect(roll.expr).toBe('1d100<=60');
    expect(roll.check).toMatchObject({ kind: 'skill', target: 60 });

    // 回注 SystemMsg{ai_directive_result} 在 DiceMsg 之后落盘（seq 顺序）
    const system = hostFeed.msgs.filter(
      (m) => m.type === 'system' && m.subtype === 'ai_directive_result',
    );
    expect(system).toHaveLength(1);
    expect((system[0] as { content: string }).content).toContain('【检定】爱丽丝 侦查（翻查书桌）');
    expect((system[0] as { seq: number }).seq).toBeGreaterThan((dice[0] as { seq: number }).seq);

    // 两段叙事分别落盘；全部 delta 拼装 = 两段 NarrationMsg 内容之和（TC-FR-03-004）
    const narrations = hostFeed.msgs.filter((m) => m.type === 'narration');
    expect(narrations).toHaveLength(2);
    const joined = hostFeed.deltas.join('');
    const contents = narrations.map((m) => (m as { content: string }).content).join('');
    expect(joined).toBe(contents);
    expect(contents).toContain('你翻查书桌。');
    expect(contents).toContain('你继续搜查书房。');

    // 玩家与 Host 同见掷骰/回注/叙事；双方均无 error:app（E-AI-01 玩家无感、KP 无错）
    expect(playerFeed.msgs.map((m) => m.seq)).toEqual(hostFeed.msgs.map((m) => m.seq));
    expect(playerFeed.dones).toEqual(hostFeed.dones);
    expect(hostFeed.errors).toHaveLength(0);
    expect(playerFeed.errors).toHaveLength(0);

    await srv.cleanup();
  });
});

/**
 * 2026-11-02 真实模型实测回归：magpie / deepseek 常把 `aidle` 写在 ``` 的**下一行**，
 * 而不是同行 ` ```aidle `。旧扫描器只认行首 ` ```aidle ` ⇒ 指令没执行、裸 JSON 泄露给玩家
 * （实测：AI 说砍 2 点、PC 血量没变，且 ```aidle{...}``` 原样出现在界面）。
 *
 * 这条用例用 mock 的 `{delta}` 原样回放那个格式，断言：
 * ① 指令真的被执行（出现 DiceMsg 且 expr 正确）；② 玩家可见叙事里**没有**裸围栏/裸 JSON。
 */
describe('指令块换行变体（``` 独占一行 + aidle 下一行）⇒ 仍执行且不泄露', () => {
  it('变体围栏 ⇒ 掷骰照常发生，且叙事里没有裸 ``` / aidle / {"op"', async () => {
    const variant = [
      '你俯身去拔那支箭。\n',
      '```\n',
      'aidle\n',
      JSON.stringify(check) + '\n',
      '```\n',
      '然后你听见灌木里一声呼哨。',
      '\n',
    ].join('');
    const srv = await startAiServer([{ delta: variant }, { stop: true }]);
    const hostFeed = collect(srv.host);
    const playerFeed = collect(srv.player);

    srv.player.emit('msg:send', { type: 'ic', content: '我拔箭。' });
    await waitFor(() => hostFeed.dones.length >= 1, 4000, '本段 narration:done');

    // ① 指令被执行：骰子照常掷出
    const dice = hostFeed.msgs.filter((m) => m.type === 'dice');
    expect(dice, '变体围栏必须被识别并执行').toHaveLength(1);
    expect((dice[0] as { roll: { expr: string } }).roll.expr).toBe('1d100<=60');

    // ② 不泄露：玩家/主机看到的叙事与 delta 里不许出现裸围栏/裸 JSON
    const visible = hostFeed.deltas.join('');
    expect(visible).not.toContain('```');
    expect(visible).not.toMatch(/(^|\n)\s*aidle\s*(\n|$)/i);
    expect(visible).not.toMatch(/\{\s*"op"\s*:/);
    expect(visible).toContain('你俯身去拔那支箭。');
    expect(visible).toContain('然后你听见灌木里一声呼哨。');

    // 玩家与 Host 同见；无 error:app
    expect(playerFeed.msgs.map((m) => m.seq)).toEqual(hostFeed.msgs.map((m) => m.seq));
    expect(hostFeed.errors).toHaveLength(0);

    await srv.cleanup();
  });
});

describe('防篡改端到端（TC-FR-05-008）', () => {
  it('指令夹带 skillValue 数值字段 → 白名单拒绝：不掷骰，E-AI-01 只达 Host', async () => {
    const srv = await startAiServer([
      { delta: '你试图直接宣告结果。\n' },
      { directive: { ...check, skillValue: 99 } },
      { delta: '\n但规则不承认。' },
    ]);
    const hostFeed = collect(srv.host);
    const playerFeed = collect(srv.player);

    srv.player.emit('msg:send', { type: 'ic', content: '我宣称侦查成功。' });
    await waitFor(() => hostFeed.dones.length >= 1, 4000, '本段 narration:done');

    expect(hostFeed.msgs.some((m) => m.type === 'dice')).toBe(false);
    expect(
      hostFeed.msgs.some((m) => m.type === 'system' && m.subtype === 'ai_directive_result'),
    ).toBe(false);
    expect(hostFeed.errors.some((e) => e.code === 'E-AI-01')).toBe(true);
    // 玩家无感：无 error:app、无系统告警类消息
    expect(playerFeed.errors).toHaveLength(0);
    await srv.cleanup();
  });
});

describe('循环上限端到端（TC-FR-05-007）', () => {
  it('单次响应内 N+1 个指令块：前 N 块掷骰，第 N+1 块被拦并强制收尾', async () => {
    // 上限从 3 提到 6（2026-10-28 多敌人战斗实测），所以这里按常量生成 N+1 个块，
    // 断言「上限 + 1 被拦」这个性质而不是写死 3/4。
    // 只用角色卡上确实有的技能：查无技能会失败、不计入上限，测不出上限行为
    const skills = ['侦查', '聆听', '图书馆使用'];
    const blocks: Array<{ delta?: string; directive?: unknown; stop?: boolean }> = [
      { delta: '连续排查。\n' },
    ];
    for (let i = 0; i < MAX_CHECKS_PER_TURN + 1; i += 1) {
      if (i > 0) blocks.push({ delta: '\n' });
      blocks.push({ directive: { ...check, skill: skills[i % skills.length] } });
    }
    // 第 N+1 块被拦后本轮请求即结束；强制收尾是**下一次**请求，剧本要给它真内容
    // （否则收尾回包为空，会被 2026-10-08 的空回包不落盘规则吞掉 done）。
    blocks.push({ stop: true }, { delta: '收工。' }, { stop: true });
    const srv = await startAiServer(blocks as never);
    const hostFeed = collect(srv.host);

    srv.player.emit('msg:send', { type: 'ic', content: '我把房间翻个底朝天。' });
    await waitFor(() => hostFeed.dones.length >= 2, 4000, '强制收尾的 narration:done');

    const dice = hostFeed.msgs.filter((m) => m.type === 'dice');
    expect(dice).toHaveLength(MAX_CHECKS_PER_TURN); // 第 N+1 块被拦
    expect(hostFeed.errors.some((e) => e.code === 'E-AI-01' && e.message.includes('上限'))).toBe(
      true,
    );
    const contents = hostFeed.msgs
      .filter((m) => m.type === 'narration')
      .map((m) => (m as { content: string }).content)
      .join('');
    expect(contents).toContain('收工。'); // 收尾段存在
    await srv.cleanup();
  });
});

/**
 * 开场白（M24 修复）。
 *
 * 缺陷现场：开团后界面一片空白，前端显示「KP 正在酝酿开场——第一次 AI 回应可能要等几秒」，
 * 但那条消息**永远不会来**。原因不是 LLM 故障，而是 `handleSessionStart` 只写了一条
 * 「会话已开始」的 system 通知就结束了，**没有任何地方触发 AI 回合**——
 * 玩家必须先自己说一句，才把 KP 叫醒。
 *
 * 这一组钉住两件事：开团后有开场白、且不需要玩家先说话。
 */
describe('开场白：开团后 KP 主动说出第一句话（M24）', () => {
  it('开团后不发任何玩家消息，也能收到 KP 的开场叙事与收尾信号', async () => {
    const srv = await startAiServer([{ delta: '雾从桥洞里漫上来。' }, { stop: true }], {
      openingNarration: true,
      captureOpening: true,
    });
    const feed = srv.openingFeed;
    expect(feed).toBeDefined();
    if (feed === undefined) throw new Error('openingFeed 缺失');

    // 关键：没有任何 msg:send。开场白是 KP 主动说的。
    await waitFor(() => feed.dones.length >= 1, 4000, '开场白的 narration:done');

    const narration = feed.msgs.filter((m) => m.type === 'narration');
    expect(narration.length).toBeGreaterThanOrEqual(1);
    expect(feed.deltas.join('')).toContain('雾从桥洞里漫上来');
    // 收尾信号必须给：前端的流式占位靠它收掉（2026-10-22 P0）
    expect(feed.dones.length).toBeGreaterThanOrEqual(1);
    await srv.cleanup();
  });

  it('关掉 openingNarration 时开团不触发 AI 回合（需要精确回合计数的场合）', async () => {
    const srv = await startAiServer([{ delta: '不该出现。' }, { stop: true }], {
      openingNarration: false,
      captureOpening: true,
    });
    const feed = srv.openingFeed;
    if (feed === undefined) throw new Error('openingFeed 缺失');

    // 等一小会儿确认确实没有开场（而不是还没流到）
    await new Promise((r) => setTimeout(r, 600));
    expect(feed.dones).toHaveLength(0);
    expect(feed.deltas).toHaveLength(0);
    await srv.cleanup();
  });

  it('AI 未接入时开团不触发（不产生「AI 未接入」噪音通知）', async () => {
    const srv = await startAiServer([{ delta: '不该出现。' }, { stop: true }], {
      ai: false,
      captureOpening: true,
    });
    const feed = srv.openingFeed;
    if (feed === undefined) throw new Error('openingFeed 缺失');

    await new Promise((r) => setTimeout(r, 400));
    const notices = feed.msgs.filter((m) => m.type === 'system' && m.subtype === 'notice');
    // 桌面跑团（Host 全程口头主持）开团就弹「AI 未接入」纯属噪音
    expect(notices.some((m) => (m as { content: string }).content.includes('AI 未接入'))).toBe(
      false,
    );
    await srv.cleanup();
  });
});

describe('剧本耗尽：空内容不落空气泡，但必须给收尾信号（2026-10-08 + 2026-10-22 P0）', () => {
  it('MockLlm 空脚本：空叙事不落盘，但广播 done + 落一条玩家可见提示', async () => {
    const srv = await startAiServer([]); // 空剧本 = KP 无话可说
    const hostFeed = collect(srv.host);
    const playerFeed = collect(srv.player);

    srv.player.emit('msg:send', { type: 'ic', content: '我屏住呼吸，等着。' });
    await waitFor(() => hostFeed.dones.length >= 1, 4000, '回合收尾的 narration:done');
    await new Promise((r) => setTimeout(r, 200));

    const narrations = hostFeed.msgs.filter((m) => m.type === 'narration');
    expect(narrations).toHaveLength(0); // 空叙事不落空气泡（2026-10-08 口径）
    // 但必须给信号：前端流式占位要收掉，否则界面一直挂着（2026-10-22 P0）
    expect(hostFeed.dones.length).toBeGreaterThanOrEqual(1);
    expect(playerFeed.dones).toEqual(hostFeed.dones); // 玩家侧同样收到收尾信号
    const notices = hostFeed.msgs.filter((m) => m.type === 'system' && m.subtype === 'notice');
    expect(notices.length).toBeGreaterThanOrEqual(1);
    expect((notices[0] as { content: string }).content).toContain('KP 暂未回应');
    expect(hostFeed.msgs.some((m) => m.type === 'ic')).toBe(true); // 玩家发言照常落盘
    await srv.cleanup();
  });

  it('非空内容照常落盘（防空判回归）', async () => {
    const srv = await startAiServer([{ delta: '潮声在雾里滚了一圈。' }, { stop: true }]);
    const hostFeed = collect(srv.host);

    srv.player.emit('msg:send', { type: 'ic', content: '我侧耳听。' });
    await waitFor(() => hostFeed.dones.length >= 1, 4000, '非空叙事的 done');

    expect(hostFeed.msgs.filter((m) => m.type === 'narration')).toHaveLength(1);
    await srv.cleanup();
  });

  it('ai:invoke 显式触发：剧本耗尽空回包仍广播 done（调用方按 done 等回包）', async () => {
    // 守卫过宽会让这里永久挂住：KP 主动要回应，等的是信号而不是正文。
    const srv = await startAiServer([]); // 空剧本
    const hostFeed = collect(srv.host);

    srv.host.emit('ai:invoke', {});
    await waitFor(() => hostFeed.dones.length >= 1, 4000, 'ai:invoke 的 done');

    expect(hostFeed.dones).toHaveLength(1);
    await srv.cleanup();
  });
});

describe('玩家触发的 AI 回合必须收尾（2026-10-22 P0：绝不允许消息石沉大海）', () => {
  it('路径 1：整轮只有被白名单拒绝的指令块 → 玩家收到 done + 可见提示，无空气泡', async () => {
    // 真团现场同型：AI 只吐了指令块（被拒）→ 块内容被剥离 → 整轮零可见叙事
    const srv = await startAiServer([
      { directive: { op: 'roll', target: 'pc:alice', skill: '侦查' } },
    ]);
    const hostFeed = collect(srv.host);
    const playerFeed = collect(srv.player);

    srv.player.emit('msg:send', { type: 'ic', content: '我宣称侦查成功。' });
    await waitFor(() => playerFeed.dones.length >= 1, 4000, '玩家侧的 narration:done');

    // 玩家侧收到收尾信号（界面不会一直挂着）
    expect(playerFeed.dones.length).toBeGreaterThanOrEqual(1);
    expect(playerFeed.dones).toEqual(hostFeed.dones);
    // 玩家侧收到一条可见提示
    const notices = playerFeed.msgs.filter((m) => m.type === 'system' && m.subtype === 'notice');
    expect(notices.length).toBeGreaterThanOrEqual(1);
    const content = (notices[0] as { content: string }).content;
    expect(content).toContain('KP 暂未回应');
    // 不落空气泡（2026-10-08 口径）
    expect(playerFeed.msgs.filter((m) => m.type === 'narration')).toHaveLength(0);
    // 玩家无感：提示不带内部失败原因/指令块原文（细节只走 KP 端）
    expect(content).not.toContain('未知 op');
    expect(content).not.toContain('aidle');
    expect(content).not.toContain('roll');
    expect(hostFeed.errors.some((e) => e.code === 'E-AI-01')).toBe(true);
    expect(playerFeed.errors).toHaveLength(0);
    await srv.cleanup();
  });

  it('路径 2：回合内部错误 → 房间全员收到 done + 可见失败提示，细节只给 Host', async () => {
    const srv = await startAiServer([{ delta: '回应。' }]);
    const hostFeed = collect(srv.host);
    const playerFeed = collect(srv.player);

    // 破坏会话存档（schemaVersion 超前 → 读盘抛错）→ 触发回合内部错误分支
    await writeFile(
      srv.layout.sessionFile(srv.roomId, srv.sessionId),
      JSON.stringify({ schemaVersion: 999 }),
      'utf8',
    );

    srv.player.emit('msg:send', { type: 'ic', content: '我继续往前走。' });
    await waitFor(() => playerFeed.dones.length >= 1, 4000, '玩家侧的 narration:done');

    // 玩家侧：收尾信号 + 一条可见失败提示
    expect(playerFeed.dones.length).toBeGreaterThanOrEqual(1);
    expect(playerFeed.dones).toEqual(hostFeed.dones);
    const notices = playerFeed.msgs.filter((m) => m.type === 'system' && m.subtype === 'notice');
    expect(notices.length).toBeGreaterThanOrEqual(1);
    const content = (notices[0] as { content: string }).content;
    expect(content).toContain('KP 回应失败');
    // 内部错误细节只给 Host（玩家无感）
    expect(hostFeed.errors.some((e) => e.code === 'E-SRV-01')).toBe(true);
    expect(playerFeed.errors).toHaveLength(0);
    await srv.cleanup();
  });

  it('路径 3：AI 未接入 → 玩家发言后有明确反馈（可见提示 + 收尾信号）', async () => {
    const srv = await startAiServer([], { ai: false }); // 装配侧没接上 LLM
    const hostFeed = collect(srv.host);
    const playerFeed = collect(srv.player);

    srv.player.emit('msg:send', { type: 'ic', content: '我举手。' });
    await waitFor(() => playerFeed.dones.length >= 1, 4000, '玩家侧的 narration:done');

    expect(playerFeed.dones.length).toBeGreaterThanOrEqual(1);
    expect(playerFeed.dones).toEqual(hostFeed.dones);
    const notices = playerFeed.msgs.filter((m) => m.type === 'system' && m.subtype === 'notice');
    expect(notices.length).toBeGreaterThanOrEqual(1);
    expect((notices[0] as { content: string }).content).toContain('AI 未接入');
    expect(playerFeed.msgs.filter((m) => m.type === 'narration')).toHaveLength(0);
    await srv.cleanup();
  });
});

describe('ai:invoke 显式触发与限流（TC-FR-05-010，D-07）', () => {
  it('同一轮内第 2 次被限流；回合完成开启新一轮后可再次请求', async () => {
    // 可门控 LLM：回合卡在生成中，保证两次 invoke 落在同一「轮」内
    let release!: () => void;
    /** 回合**真的开始生成**的信号（在 chat 里触发）——用它代替「sleep(80) 赌已启动」 */
    let entered!: () => void;
    const _enteredGate = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const gated: LlmAdapter = {
      id: 'gated',
      async chat(_req, onDelta) {
        entered();
        await gate;
        onDelta('回合回应。');
        return { content: '回合回应。', finishReason: 'stop', aborted: false };
      },
    };
    const srv = await startAiServer([], { llm: gated });
    const playerFeed = collect(srv.player);

    srv.player.emit('ai:invoke', {});
    // 等**回合真在生成中**（LLM 已被调用），不是等 80ms
    await entered;
    srv.player.emit('ai:invoke', {}); // 同轮第 2 次 → 限流
    await waitFor(() => playerFeed.errors.length >= 1, 2000, '限流 error:app');
    expect(playerFeed.errors[0]).toMatchObject({ code: 'E-ROOM-01' });

    release(); // 回合完成 → 开启新一轮
    await waitFor(() => playerFeed.dones.length >= 1, 2000, '第一轮 done');
    // 「新一轮已开启」服务端没有可直接读的字段——**等它真的成立**（提交→被限流就再来），
    // 而不是 sleep(60) 赌 finally 里的轮计数已经自增。
    const opened = await invokeUntilAccepted(srv.player, playerFeed);
    expect(opened, '回合完成后新的一轮始终没开启（同轮判定没重置）').toBe(true);
    // 对外承诺是「新一轮可再次请求」；**限流错误的条数不是承诺**（重试期间可能多一条），
    // 所以这里断言「错的全是限流」——比原来的 toHaveLength(1) 更贴近承诺，也更稳。
    expect(playerFeed.errors.every((e) => e.code === 'E-ROOM-01')).toBe(true);
    await srv.cleanup();
  });

  /**
   * **反滥用条款**（M25 / P2-17 拆分后的第一条）：成员**仍有连接在线**时，配额**不重置**。
   *
   * 这一条替换了原来那条「断开后配额清理：同轮重连可再次请求」的**前提**：
   * 原用例把「内存清理的副作用」当成了产品承诺（`socket.ts` 里写得很清楚——
   * 「配额记录随成员离开清理，防 Map 长期驻留内存」，清理的**目的是内存卫生**，
   * 不是「把次数还给重连的人」）。而 `handleDisconnect` 里
   * 「同一成员还有其他连接在线，不算离开」**与这个目的完全一致**：没离开就不清。
   *
   * 所以这里直接断言**真正被保护的性质**，而且用**不依赖时序**的构造：
   * 第一条连接不关，同 memberId 再开第二条（= 换标签页），第二条**仍然被限流**。
   * 这防的正是「刷重连绕过每人每轮 1 次」。
   */
  it('反滥用：成员仍有连接在线时配额不重置（第二条连接不能绕过「每人每轮 1 次」）', async () => {
    let release!: () => void;
    /** 回合**真的开始生成**的信号（chat 被调用）——用它证明「这次 invoke 已被受理、配额已记录」 */
    let entered!: () => void;
    const _enteredGate = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const gated: LlmAdapter = {
      id: 'gated',
      async chat(_req, onDelta) {
        entered();
        await gate;
        onDelta('回合回应。');
        return { content: '回合回应。', finishReason: 'stop', aborted: false };
      },
    };
    const srv = await startAiServer([], { llm: gated });

    srv.player.emit('ai:invoke', {});
    await entered; // 配额已记录（且本轮仍在生成中，两次 invoke 同轮）

    // 同一 memberId 的第二条连接（模拟「换个标签页」）：**原连接不关**
    const { socket: second } = await connectAs(srv.port, srv.inviteCode, srv.playerMemberId);
    const feed = collect(second);
    second.emit('ai:invoke', {});
    await waitFor(() => feed.errors.length >= 1, 3000, '第二条连接被限流');
    expect(feed.errors[0]).toMatchObject({ code: 'E-ROOM-01' });

    second.close();
    release();
    await srv.cleanup();
  });

  /**
   * ⚠️ **开放疑点（M25 / P2-17）：跳过，不写成断言。**
   *
   * ## 结论（Lead 批准的第 3 处临时打印跑完之后定下）：**失败根因是判据的归属，不是产线缺陷**
   * ```
   * [TMP disconnect] 关闭的socketId=bPeO… memberSockets里的ids=[bPeO…]
   *                  memberSockets.size=1  presence条目数=2 该成员presence条数=0
   * ```
   * 断开时该成员的连接集合里**只有正在关闭的这一个**（size=1）⇒ 删掉后 size=0
   * ⇒ **不会走「还有别的连接 → 不算离开」的 early-return** ⇒ **清理会执行**。
   * 所以「同 memberId 重连会让清理失败」这个推论**不成立**；Lead 给的三分支里
   * **(甲) 还有真实连接 / (乙) 集合泄漏刚关的 id —— 都不是本例情形**（这里是**删前**快照、且只有被关那一个 = 正常态）。
   *
   * **真正的原因**：离开通知走 `persistAndDeliver` + `enqueue(roomId, …)`，**投递会迟到**，
   * 我的「点名 + 基线差值」判据命中的是**更早**那次离开 ⇒ 我在服务器还没处理这次 close 时就重连了
   * ⇒ 新连接替该成员「续上」⇒ 那个 close 真被处理时 `size` 已 >0 ⇒ early-return ⇒ **清理没跑**
   * ⇒ 重连后的 invoke 被拒。（**判据归属错了，产品是好的。**）
   *
   * **要真修好这条**：需要一个**因果上属于「我刚关掉这个连接」**的信号——离开通知（会迟到）与
   * `room:sync`（`members` 是持久化名册、无在线态）都不合格。**task-39 给 `room:sync` 带上在线标记**
   * 正好提供它（等「该成员的在线标记消失」）。在那之前本条跳过。
   *
   * ## 🔓 解锁条件（写死，别让 skip 变成死路）
   * **task-39 落地后（`room:sync` 带上在线标记）**：
   * 「**等该成员的在线标记消失**」才是**因果上属于「我这次 close」**的信号
   * （内容对 + 归属对 + 时序对，三条同时成立）。
   * 届时把这条用例改用它作判据，并**去掉 skip**（`it.skip` → `it`）。
   * 在这之前**不要**用「离开通知」或 `room:sync.members` 凑合——上面四版判据已经证明那三条路会假红/假绿。
   *
   * ## 四版判据的教训（Lead 已记入交付记录）
   * **判据要同时满足：内容对、归属对、时序对。** 我四次全栽在**归属**上：
   * ① `room:sync.members` 来自**持久化名册** → 那个量**不存在**；② **sync 计数**基线 → 被**观察者自己 join 的回声**污染；
   * ③ **泛化**的「离开了房间」→ 命中**别人**的离开；④ **点名 + 基线差值** → 仍命中**更早**那次（**排队投递会迟到** = 时序的独立失败模式）。
   *
   * ## 矛盾（代码读起来应放行，实验观察到被拒）
   * - 代码：检查读 `memberInvokeRound.get(roomId).get(memberId) === round`；
   *   清理（`handleDisconnect` 内）删的**就是同一个键** → 「清理执行了 ⇒ 重连应放行」。
   * - 实验：同一 `memberId` 重连 → invoke ⇒ 仍被拒 `E-ROOM-01 / 每人每轮只能请求一次 KP 响应`。
   *
   * ## 两次「临时诊断」（Lead 批准，**已从 `socket.ts` 删干净，不在树里**）拿到的日志
   * ```
   * [TMP cleanup] memberId=<玩家> map存在=false 删前size=-1     ← 更早的一次离开（配额表还不存在）
   * [TMP invoke]  memberId=<玩家> round=0 已有=undefined        ← 本次第一次 invoke（写下 0）
   * [TMP invoke]  memberId=<玩家> round=0 已有=0               ← 重连那位 → 被拒
   * ```
   * **关键：两次 invoke 之间没有任何 cleanup 日志**（有 `map存在=false` 也照样打印 ⇒
   * 「没有该成员的 cleanup」≠「表不存在」，而是**这次离开根本没走到那一步**）。
   *
   * ## 观察条件我改了四版，每次都是判据的问题（不是产线）
   * 1. `room:sync` 的 `members` 来自**持久化 `members.json`**（离开不删人、无在线态）→「名册里已无他」永远等不到；
   * 2. `room:sync` **计数**基线 → 被观察者自己 join 的回声污染；
   * 3. 泛化的「离开了房间」→ 命中的是**别人**的离开；
   * 4. 点名「阿探 离开了房间」→ 命中的仍是**更早**那次（离开通知经 `enqueue` 排队投递，
   *    **可以迟到**）⇒ 基线差值也归因不了。
   *
   * ## 已收窄到的最可能机制（下一轮若要继续，这是入口）
   * `handleDisconnect` 开头有「同一成员还有其他连接在线 → **不算离开** ⇒ `return`」，
   * 而清理在那句**之后**。若服务端 `memberSockets` 里还留着该成员的**已关连接**（或该成员确实还有第二条），
   * 就会：**不清理、也不打日志**，只有更早那次离开的通知迟到 ✓ 与观测完全吻合。
   * **下一轮的最小判定**：在该 `return` 之前临时打印 `memberSockets.get(memberId)?.size`
   * （Lead 批准的是「临时」，用完即删）——**这一步我没有擅自加第三处打印**。
   *
   * ## 处置（task-36 时定为开放疑点 → **task-39 已解锁**）
   *
   * 🔓 **解锁条件已满足**：`room:sync` 现在带 `onlineMemberIds`（M25 / P2-20）。
   * 本用例已改用它作判据并**去掉 skip**。为什么它终于同时满足三条：
   * - **内容对**：`onlineMemberIds` 是服务端内存态 `roomMembers`，语义就是「有活连接的成员」；
   * - **归属对**：该成员**只有最后一条连接断开**才会被移出 ⇒ 「他不在在线集合里」**只可能**由这次 close 造成；
   * - **时序对**：这是一次**状态**（不是计数、也不是会被 `enqueue` 拖晚的系统消息），等到即成立。
   *
   * **原先那个「矛盾」也随解释成立**：之前之所以看到「重连后仍被限流」，是因为**重连跑在了 close 处理之前**
   * （新连接先进 `memberSockets` ⇒ `handleDisconnect` 命中「同一成员还有其他连接在线」早退 ⇒ 不清理配额）。
   * 那是**产品在「他其实还在线」这个前提下完全正确的行为**，不是缺陷；错的是当时**归因不了「close 处理完了没有」**。
   * 现在判据等「他确实不在线了」再重连 ⇒ 清理必定已执行 ⇒ 重连后 invoke 放行。
   */
  it('配额清理后重连放行（判据：room:sync 的在线集合里已没有他）', async () => {
    let release!: () => void;
    /**
     * ⚠️ **计数式门**（这是本用例第 5 次栽在判据上，写下来防回退）：
     * 原先只 `await entered`（「LLM 被进入」）。但 `entered` 是**一次性** promise，
     * 而这个 gated 适配器是**整个服务端共用**的 —— 只要**之前任何一个回合**（若不是本次 invoke 触发的）
     * 先进入过 LLM，`await entered` 就会**立刻返回**，于是测试在**本次 invoke 真正落库之前**就 `close()`
     * ⇒ 断开先被处理（配额表还不存在 ⇒ `cleanup-no-map`）⇒ 迟到的 invoke 才跑完并把配额写回去
     * ⇒ 重连被拒。**看起来像「清理不生效」，其实是判据归因错了**（与②③④同类）。
     *
     * 现在改成**基线差值**：记下 `chatCalls`，只在「emit 之后又新进入了一次 LLM」时才继续 ——
     * 那一进入必然发生在本轮 invoke 的配额写入**之后**（`handleAiInvoke` 先写配额再 `scheduleAiTurn`）。
     */
    let chatCalls = 0;
    let entered!: () => void;
    const _enteredGate = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const gated: LlmAdapter = {
      id: 'gated',
      async chat(_req, onDelta) {
        chatCalls += 1;
        entered();
        await gate;
        onDelta('回合回应。');
        return { content: '回合回应。', finishReason: 'stop', aborted: false };
      },
    };
    const srv = await startAiServer([], { llm: gated });

    // 观察点必须是**我自己 join 进来的连接**（一开始我用了 srv.host，结果连一次 room:sync
    // 都收不到——先排除「观察点不在房里」这个可能，才能判定是产线问题）
    const { socket: watcher } = await connectAs(srv.port, srv.inviteCode, undefined, '观察者');
    /** 房内系统消息（加入/离开通知；离开那条**只在真的离开时**发） */
    const notices: string[] = [];
    watcher.on('msg:broadcast', (p: { msg?: { type?: string; content?: string } }) => {
      const msg = p.msg;
      if (msg?.type === 'system' && typeof msg.content === 'string') notices.push(msg.content);
    });
    let sawSync = false;
    watcher.on('room:sync', () => {
      sawSync = true;
    });
    /**
     * **在线集合的历史**（M25 / P2-20）：判据本体。
     * 只收**服务端确实带了这个字段**的推送（旧服务端没有 → 不放进历史，避免拿到 `undefined` 当判据）。
     */
    const onlineHistory: string[][] = [];
    watcher.on('room:sync', (p: { onlineMemberIds?: string[] }) => {
      if (Array.isArray(p.onlineMemberIds)) onlineHistory.push(p.onlineMemberIds);
    });
    // 先证明观察点**在房里**（收得到房内广播）。这里只看「收到过」，
    // 不拿 sync 的**次数**当判据（加入回声会污染基线——上面那两版就是栽在这）。
    await waitFor(() => sawSync, 4000, '观察者在房里（收到过 room:sync）');

    /** 先记下配额（回合还在生成中），这样「重连后被拒」才有意义：没记过配额也就不存在「清理」问题 */
    const chatsBefore = chatCalls;
    srv.player.emit('ai:invoke', {});
    await waitFor(
      () => chatCalls > chatsBefore,
      4000,
      `本次 invoke 触发的回合进入 LLM（chatCalls ${chatsBefore} → ${chatCalls}）`,
    );
    void _enteredGate; // 上面那次 entered() 已经兑现；保留 promise 只为兼容旧写法

    /**
     * ⚠️ **前置断言**（先证明「他在线集合里」，再去等「他不在」）：
     * 否则「不在在线集合里」可能在**断开之前就成立**（例如我读错了 id / 观察者收不到他的加入），
     * 那条等待就会**立刻返回**、后面的重连于是跑在断开处理之前 —— 正是第四版判据那种假绿。
     * 这与 Lead 这轮定的自证纪律同源：**先断言观测点真的能看见这件事**。
     */
    await waitFor(
      () => onlineHistory.some((ids) => ids.includes(srv.playerMemberId)),
      4000,
      `前置：玩家在在线集合里（历史：${JSON.stringify(onlineHistory)}；playerMemberId=${srv.playerMemberId}）`,
    );

    /**
     * 判据：**在线集合里已经没有他**（task-39 解锁后的新判据）。
     *
     * 为什么不用前四版：（①`members` 是名册、离开不删人 → 量不存在；
     * ②sync 计数 → 被观察者自己的 join 回声污染；③泛化的「离开了房间」→ 命中别人的离开；
     * ④点名 + 基线差值 → 命中更早那次，因为系统消息经 `enqueue` 排队，**可以迟到**）。
     * 这四条里，②③④ 全是**归因**错——而「他不在在线集合里」**只可能**由这次 close 造成 ✓。
     */
    srv.player.close(); // 最后一个连接离开 → handleDisconnect 应清理配额记录
    await waitFor(
      () => onlineHistory.some((ids) => !ids.includes(srv.playerMemberId)),
      8000,
      `玩家离线（在线集合历史：${JSON.stringify(onlineHistory)}；离开通知：${
        notices.join(' / ') || '（无）'
      }）`,
    );

    const { socket: rejoined } = await connectAs(srv.port, srv.inviteCode, srv.playerMemberId);

    const feed = collect(rejoined);
    rejoined.emit('ai:invoke', {}); // 同一轮：配额已清理 → 放行（而非 E-ROOM-01 限流）

    /**
     * ⚠️ 这里**不能**等「立刻有结果」：
     * 放行之后，本轮会被排进 AI 队列（D-07 串行），而**第 1 轮还被 gate 关着**
     * ⇒ 4 秒内当然不会有 `done`。原先那句 `waitFor(errors + dones >= 1)` 在旧（错序）行为下
     * 是因为**被拒**才立刻有 `error` 才「通过」的 —— 也就是说那条等待**只在缺陷存在时成立**。
     * 正确的对外承诺是：**不因配额被拒**（放行），并且排到队后会真的跑完。
     * 所以先放掉第 1 轮让队列推进，再断言「两轮都完成 + 一条 error 都没有」。
     */
    release(); // 回合 1 完成 → 回合 2（重连那次 invoke）执行
    await waitFor(() => feed.dones.length >= 2, 6000, '两轮回合完成（第 2 轮 = 重连后的 invoke）');
    expect(
      feed.errors,
      `重连后被拒：${JSON.stringify(feed.errors)}；此前收到的通知：${notices.join(' / ')}`,
    ).toHaveLength(0);

    rejoined.close();
    watcher.close();
    await srv.cleanup();
  });

  /**
   * P2-22：**`await` 之后必须复核在线态** —— 否则「断开发生在读盘期间」会给**已离开的成员**
   * 留下一条配额残留。
   *
   * ## 因果链（monster-cards 在 task-39 用临时日志实测；清理本身是**对的**）
   *
   * ```
   * invoke 进入 → await readRoomFile（这里让出事件循环）
   *              → 断开被处理：清理配额表（此刻还没有这条记录，删了个空）
   *              → invoke 恢复执行 → 把配额写回去   ← 残留
   * ```
   * 诊断日志「删前=0 size=1」证明清理真的跑过 ⇒ 残留只可能来自**迟到的写入**。
   * 症状是**同一轮内重连后再 invoke 被「每人每轮只能请求一次」挡住**：
   * **偶发、且没有任何可复现步骤**。
   *
   * ## 为什么用 gated LLM：把「轮」按住
   *
   * 若让回合跑完，轮会前进 ⇒ 重连那次 invoke 会因为「新轮已开」被放行 ⇒ **掩盖残留** ✗。
   * 门按住后，同一轮的判定才是唯一变量 ✓。
   *
   * ## 判据为什么不是「等它被放行」
   *
   * 门按着时，**放行也不会有 `done`**（本文件 918-924 那段注释就是这个坑）。所以对外承诺写成：
   * **重连后那次 invoke 要么被放行并真的跑完、要么被拒** —— 被残留挡住的那一版会**立刻**回
   * 「每人每轮只能请求一次」⇒ 断言因此给出**指得到真因**的失败信息 ✓。
   * 判据一律用「在线集合」这个**状态**（**不等** `entered`：一次性 promise + 适配器全服务端共用
   * ⇒ 之前任何一轮先进入过就会让等待立刻返回，那是本文件第 5 次栽的坑 ✗）。
   */
  it('await 期间断开：不给已离开的成员留下配额残留（P2-22）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const gated: LlmAdapter = {
      id: 'gated-residue',
      async chat(_req, onDelta) {
        await gate;
        onDelta('回合回应。');
        return { content: '回合回应。', finishReason: 'stop', aborted: false };
      },
    };
    const srv = await startAiServer([], { llm: gated });

    // 观察点必须是**我自己 join 进来的连接**（先证明它在房里，再拿它当判据）
    const { socket: watcher } = await connectAs(srv.port, srv.inviteCode, undefined, '观察者');
    const onlineHistory: string[][] = [];
    watcher.on('room:sync', (p: { onlineMemberIds?: string[] }) => {
      if (Array.isArray(p.onlineMemberIds)) onlineHistory.push(p.onlineMemberIds);
    });
    await waitFor(() => onlineHistory.length > 0, 4000, '观察者在房里（收到过 room:sync）');

    const { socket: player, memberId } = await connectAs(srv.port, srv.inviteCode);
    /**
     * ⚠️ **前置断言**：先证「他在在线集合里」，再去等「他不在」——
     * 否则「不在」可能在**断开之前**就成立（读错 id、观察点收不到），
     * 那条等待会立刻返回，后面的重连于是跑在断开处理**之前** ⇒ 假绿。
     */
    await waitFor(
      () => onlineHistory.some((ids) => ids.includes(memberId)),
      4000,
      `前置：玩家在在线集合里（历史：${JSON.stringify(onlineHistory)}；memberId=${memberId}）`,
    );

    // 制造竞态：**emit 之后立刻 close**（invoke 已在服务端开始处理，断开紧随其后）
    player.emit('ai:invoke', {});
    player.close();
    await waitFor(
      () => onlineHistory.some((ids) => !ids.includes(memberId)),
      8000,
      `玩家离线（在线集合历史：${JSON.stringify(onlineHistory)}）`,
    );

    // 同 memberId 重连（**同一轮**：门没放，轮没前进）→ 再 invoke
    const { socket: rejoined } = await connectAs(srv.port, srv.inviteCode, memberId);
    const feed = collect(rejoined);
    rejoined.emit('ai:invoke', {});
    release(); // 放门让队列推进：放行才有 done；被残留挡住则会立刻有 error

    await waitFor(
      () => feed.dones.length >= 1 || feed.errors.length >= 1,
      6000,
      '重连后 invoke 的结果（done=放行 / error=被残留挡住）',
    );
    expect(feed.errors, `重连后被拒（配额残留）：${JSON.stringify(feed.errors)}`).toHaveLength(0);
    expect(feed.dones.length, '重连后的 invoke 应当被放行并跑完').toBeGreaterThanOrEqual(1);

    rejoined.close();
    watcher.close();
    await srv.cleanup();
  });

  it('观察者请求 KP 响应被拒（player+ 权限）', async () => {
    const srv = await startAiServer([]);
    const observer = await new Promise<Socket>((resolve, reject) => {
      const client = io(`http://127.0.0.1:${srv.port}`, {
        auth: { protocol: PROTOCOL_VERSION },
        transports: ['websocket'],
        reconnection: false,
        timeout: 5000,
      });
      client.on('connect', () => resolve(client));
      client.on('connect_error', reject);
    });
    const feed = collect(observer);
    const ack = await new Promise<{ ok: boolean }>((resolve) =>
      observer.emit(
        'room:join',
        { inviteCode: srv.inviteCode, name: '旁听', wantRole: 'observer' },
        resolve,
      ),
    );
    expect(ack.ok).toBe(true);
    observer.emit('ai:invoke', {});
    await waitFor(() => feed.errors.length >= 1, 2000, '观察者 error:app');
    expect(feed.errors[0]).toMatchObject({ code: 'E-ROOM-01', message: '观察者不能请求 KP 响应' });
    observer.close();
    await srv.cleanup();
  });
});

describe('AI 忙时排队串行（TC-FR-03-005）', () => {
  it('两条 IC 陆续到达：各恰好触发一次响应，不丢不交错', async () => {
    const srv = await startAiServer([
      { delta: '回应一。\n' },
      { stop: true },
      { delta: '回应二。\n' },
    ]);
    const hostFeed = collect(srv.host);

    srv.player.emit('msg:send', { type: 'ic', content: '第一句话。' });
    srv.player.emit('msg:send', { type: 'ic', content: '第二句话。' });
    await waitFor(() => hostFeed.dones.length >= 2, 4000, '两次响应的 done');
    await new Promise((r) => setTimeout(r, 60)); // 确认没有第三段

    const narrations = hostFeed.msgs.filter((m) => m.type === 'narration');
    expect(narrations).toHaveLength(2);
    expect(narrations.map((m) => (m as { content: string }).content)).toEqual([
      '回应一。\n',
      '回应二。\n',
    ]);
    expect(hostFeed.errors).toHaveLength(0);
    await srv.cleanup();
  });
});

// ---- damage/heal 闭环 E2E（T-M8-03，FR-25 / G-M8 门禁）----

describe('damage 闭环 E2E（T-M8-03 / G-M8）', () => {
  it('5e 房：AI 指令 → 服务端掷骰 DiceMsg → 状态板 HP 变更（广播+落盘）→ 审计回放零失配', async () => {
    const srv = await startAiServer(
      [
        { delta: '哥布林挥刀砍来。\n' },
        { directive: { op: 'damage', target: 'pc:alice', expr: '1d6+2', label: '弯刀' } },
        { delta: '\n鲜血溅出。' },
        { stop: true },
        { delta: '你踉跄后退。' },
      ],
      { rulebook: 'dnd5e' },
    );
    const states: Array<{
      version: number;
      pcs: Record<string, { sheet: { hp: { current: number; max: number } } }>;
    }> = [];
    srv.host.on(
      'state:broadcast',
      (p: {
        stateBoard: {
          version: number;
          pcs: Record<string, { sheet: { hp: { current: number; max: number } } }>;
        };
      }) => states.push(p.stateBoard),
    );
    const hostFeed = collect(srv.host);
    const playerFeed = collect(srv.player);

    srv.player.emit('msg:send', { type: 'ic', content: '我冲向哥布林。' });
    await waitFor(() => hostFeed.dones.length >= 2, 4000, '两次 narration:done');

    // 效果骰恰好一颗：expr 原样、无判定记录（audit-first 由 recordDice 落流水）
    const dice = hostFeed.msgs.filter((m) => m.type === 'dice');
    expect(dice).toHaveLength(1);
    const roll = (dice[0] as { roll: { expr: string; total: number; check?: unknown } }).roll;
    expect(roll.expr).toBe('1d6+2');
    expect(roll.check ?? null).toBeNull(); // 效果骰无判定记录（消息体缺省该字段）

    // 回注含 HP 前后值；状态板广播 HP = 22 − total（clamp 前后一致：total ≤ 22 不触边）
    const system = hostFeed.msgs.filter(
      (m) => m.type === 'system' && m.subtype === 'ai_directive_result',
    );
    expect(system).toHaveLength(1);
    expect((system[0] as { content: string }).content).toContain(
      `【伤害】爱丽丝（弯刀）：1d6+2 → ${roll.total}，HP 22 → ${22 - roll.total}`,
    );
    const hit = states.find((b) => b.pcs.alice?.sheet.hp.current === 22 - roll.total);
    expect(hit).toBeDefined();

    // 落盘验证：state.json 已持久化新 HP（数值权威在盘不在内存）
    const room = await findByInviteCode(srv.layout, srv.inviteCode);
    expect(room).not.toBeNull();
    const board = await readStateBoard(srv.layout, room!.id, room!.activeSessionId!);
    expect(board.pcs.alice?.sheet).toMatchObject({ hp: { current: 22 - roll.total, max: 22 } });

    // 审计回放：伤害骰与检定骰同一通道，重算零失配（G-M8「E2E 剧本回放」项）
    const report = await replayAuditFile(srv.layout.auditDiceFile);
    expect(report.total).toBeGreaterThanOrEqual(1);
    expect(report.mismatches).toEqual([]);

    expect(playerFeed.errors).toHaveLength(0);
    expect(hostFeed.errors).toHaveLength(0);
    await srv.cleanup();
  });

  it('COC 房收到 damage → E-AI-01 防呆：不掷骰、状态板不变、玩家无感', async () => {
    const srv = await startAiServer([
      { delta: '哥布林挥刀。\n' },
      { directive: { op: 'damage', target: 'pc:alice', expr: '1d6+2' } },
      { delta: '\n但卡不是 5e 卡。' },
    ]);
    const states: unknown[] = [];
    srv.host.on('state:broadcast', (p: unknown) => states.push(p));
    const hostFeed = collect(srv.host);
    const playerFeed = collect(srv.player);

    srv.player.emit('msg:send', { type: 'ic', content: '我挨了一刀。' });
    await waitFor(() => hostFeed.dones.length >= 1, 4000, '本段 narration:done');

    expect(hostFeed.msgs.some((m) => m.type === 'dice')).toBe(false);
    expect(states).toHaveLength(0);
    expect(hostFeed.errors.some((e) => e.code === 'E-AI-01')).toBe(true);
    expect(playerFeed.errors).toHaveLength(0); // E-AI-01 玩家无感
    await srv.cleanup();
  });
});

/**
 * P1-13：**AI 写了不存在的节点 id，服务端不许照单全收**。
 *
 * 现场（ui-harness 在 task-58 实测）：AI 写 `b-hideout`，模组里真实的是
 * `b-hideout-outer` / `-inner` / …（6 个）——旧代码查不到也照写 ✗ ⇒
 * 进度指向不存在的节点（界面只能显示到「幕」）✗，并把一个真节点误标为已访问 ✗。
 *
 * 本组断言**三件事一起**（缺一条就会「修一半」）：
 * ① 进度里**没有**那个坏 id；② `visited` 未被污染；③ 给 AI 的纠正提示**用一次即清**。
 */
describe('P1-13 narrative 进度校验（不存在的 beatId）', () => {
  const GUIDANCE = {
    acts: [
      { id: 'act-1', title: '第一幕', goal: '抵达洞口' },
      { id: 'act-2', title: '第二幕', goal: '救出人质' },
    ],
    beats: [
      { id: 'b-outer', actId: 'act-1', title: '洞口外围', goal: '进入' },
      { id: 'b-inner', actId: 'act-1', title: '洞内', goal: '前进' },
    ],
  };
  /** 真实模组里**没有**这个 id —— 与实测那次的形状一致 */
  const BAD = 'b-hideout';

  it('坏 beatId ⇒ 进度不写它；visited 未污染；且纠正提示**用一次即清**', async () => {
    const srv = await startAiServer(
      [
        // 第 1 轮：AI 写坏 id（同时给一条合法 fact ⇒ 板面真的变了 ⇒ 会续写，提示才用得上）
        { directive: { op: 'narrative', facts: ['队伍摸到洞口'], beatId: BAD } },
        { stop: true },
        // 第 2 轮：AI 按提示改成合法 id
        { directive: { op: 'narrative', facts: ['队伍进了洞'], beatId: 'b-inner' } },
        { stop: true },
      ],
      { narrative: GUIDANCE },
    );
    const hostFeed = collect(srv.host);
    const playerFeed = collect(srv.player);

    await invokeUntilAccepted(srv.host, hostFeed);
    await waitFor(() => srv.mock.calls.length >= 3, 6000, '三轮 LLM 请求（含两次续写）');

    // ① 进度里没有那个坏 id（也没把进度写坏）
    const session = await readSession(srv.layout, srv.roomId, srv.sessionId);
    const progress = session?.narrativeProgress;
    expect(progress?.beatId).not.toBe(BAD);
    expect(progress?.visited ?? []).not.toContain(BAD);

    // ② visited 未被污染：第 1 轮被拒 ⇒ 不该有任何「已完成」被记（此前没有节点）
    //    第 2 轮合法推进后才有 b-inner 成为当前节点
    expect(progress?.beatId).toBe('b-inner');
    expect(progress?.visited ?? []).not.toContain('b-outer');

    // ③ 提示确实回注给了 AI（第 2 轮请求里能看到可用节点）
    const second = srv.mock.calls[1]?.messages ?? [];
    const hint = second
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    expect(hint, 'AI 要能自己纠正').toContain(BAD);
    expect(hint).toContain('b-outer');

    // ④ **用一次即清**：第 3 轮请求里不许再出现（否则它会一直粘在上下文里成为过时指令）
    const third = srv.mock.calls[2]?.messages ?? [];
    // 防空转：第 3 轮必须真的是**一条非空 prompt**，否则「没出现」什么都证明不了
    expect(third.length, '第 3 轮 prompt 不该是空的').toBeGreaterThan(0);
    const thirdSystem = third
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    expect(thirdSystem, '提示只该出现一次').not.toContain('【叙事进度纠正】');

    // ⑤ E-AI-01 只达 KP、玩家无感（提示里带模组内部 slug）
    expect(hostFeed.errors.some((e) => e.code === 'E-AI-01' && e.message.includes(BAD))).toBe(true);
    expect(playerFeed.errors).toHaveLength(0);

    await srv.cleanup();
  });

  it('合法 beatId 照旧（不回归）', async () => {
    const srv = await startAiServer(
      [
        { directive: { op: 'narrative', facts: ['队伍摸到洞口'], beatId: 'b-outer' } },
        { stop: true },
      ],
      { narrative: GUIDANCE },
    );
    const hostFeed = collect(srv.host);
    await invokeUntilAccepted(srv.host, hostFeed);
    await waitFor(() => hostFeed.dones.length >= 1, 6000, '本回合收尾');

    const session = await readSession(srv.layout, srv.roomId, srv.sessionId);
    expect(session?.narrativeProgress?.beatId).toBe('b-outer');
    expect(session?.narrativeProgress?.actId, '幕由节点推出').toBe('act-1');
    expect(hostFeed.errors.some((e) => e.code === 'E-AI-01')).toBe(false);
    await srv.cleanup();
  });
});

/**
 * P1-14：**纯 `beatId` 推进（不带 scene/facts）必须留下回滚快照**。
 *
 * 现场（ui-harness 在 task-61 实测）：只写 `actId`/`beatId` ⇒ `patch.ok === false`
 * ⇒ 旧代码不进 `if (patch.ok)` ⇒ **不压快照** ✗，而进度照写了 ⇒
 * `narrative:revert` 报「没有可回滚的叙事推进」✗ ——
 * **task-61 的按钮在最常见的推进场景下失效**（换场景时才改 scene/facts，挪节点是常态）。
 */
describe('P1-14 纯 beatId 推进的回滚', () => {
  const GUIDANCE = {
    acts: [
      { id: 'act-1', title: '第一幕', goal: '抵达洞口' },
      { id: 'act-2', title: '第二幕', goal: '救出人质' },
    ],
    beats: [
      { id: 'b-outer', actId: 'act-1', title: '洞口外围', goal: '进入' },
      { id: 'b-inner', actId: 'act-1', title: '洞内', goal: '前进' },
    ],
  };

  const progressNow = async (
    srv: AiServer,
  ): Promise<{ actId: string | null; beatId: string | null }> => {
    const s = await readSession(srv.layout, srv.roomId, srv.sessionId);
    return {
      actId: s?.narrativeProgress?.actId ?? null,
      beatId: s?.narrativeProgress?.beatId ?? null,
    };
  };

  const notices = (feed: Feed): number =>
    feed.msgs.filter((m) => m.type === 'system' && m.subtype === 'notice').length;

  /**
   * 轮询等进度到达某个节点。
   *
   * ⚠️ **不能用「第一个 `done` 之后断言中间态」** —— AI 回合会**续写**：第一条 narrative
   * 落地后 `executedHere>0` 会再问一次模型，两步可能在**同一回合内**跑完 ⇒
   * 「只等到 1 个 done 就断言还是第 1 步」会**偶发失败**（满载时尤其，实测 2026-11-02 全量红）。
   * ⇒ 等**终态**，不赌中间态。
   */
  const waitForProgress = async (srv: AiServer, beatId: string): Promise<void> => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if ((await progressNow(srv)).beatId === beatId) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`等待进度推进到 ${beatId} 超时`);
  };

  it('两次纯 beatId 推进后 revert ⇒ 进度退回上一节点（快照没丢）', async () => {
    const srv = await startAiServer(
      [
        // 第 1 步：进 b-outer（**只带 beatId**，不带 scene/facts）
        { directive: { op: 'narrative', beatId: 'b-outer' } },
        { stop: true },
        // 第 2 步：再进 b-inner（同样**只带 beatId**）—— 这一步的推进此刻应可回滚
        { directive: { op: 'narrative', beatId: 'b-inner' } },
        { stop: true },
      ],
      { narrative: GUIDANCE },
    );
    const hostFeed = collect(srv.host);

    // 两步由同一个 AI 回合的续写连续跑完（也可能分两次 invoke）⇒ 只等**终态** b-inner
    await invokeUntilAccepted(srv.host, hostFeed);
    await waitForProgress(srv, 'b-inner');

    // 回滚：进度应退回 b-outer（**修之前这里会报「没有可回滚的叙事推进」**）
    const noticeBefore = notices(hostFeed);
    srv.host.emit('narrative:revert', {});
    await waitFor(() => notices(hostFeed) > noticeBefore, 5000, '回滚成功的播报');
    expect(
      hostFeed.errors.filter((e) => e.code === 'E-ST-01'),
      '不该报「没有可回滚的叙事推进」',
    ).toHaveLength(0);
    expect(await progressNow(srv), '进度退回上一节点').toMatchObject({
      actId: 'act-1',
      beatId: 'b-outer',
    });

    await srv.cleanup();
  });

  it('带 scene/facts 的推进照旧能回滚（不回归）', async () => {
    const srv = await startAiServer(
      [
        { directive: { op: 'narrative', beatId: 'b-outer' } },
        { stop: true },
        {
          directive: {
            op: 'narrative',
            beatId: 'b-inner',
            scene: { name: '洞内' },
            facts: ['队伍进了洞'],
          },
        },
        { stop: true },
      ],
      { narrative: GUIDANCE },
    );
    const hostFeed = collect(srv.host);
    await invokeUntilAccepted(srv.host, hostFeed);
    // 只剩终态可赌：两步可能在同一回合续写里跑完（见 waitForProgress 注释）
    await waitUntil(
      async () =>
        (await readStateBoard(srv.layout, srv.roomId, srv.sessionId)).scene.name === '洞内',
      8000,
      '两步推进到「洞内」',
    );

    const noticeBefore = notices(hostFeed);
    srv.host.emit('narrative:revert', {});
    await waitFor(() => notices(hostFeed) > noticeBefore, 5000, '回滚成功的播报');
    expect(hostFeed.errors.filter((e) => e.code === 'E-ST-01')).toHaveLength(0);
    expect(await progressNow(srv)).toMatchObject({ actId: 'act-1', beatId: 'b-outer' });
    await srv.cleanup();
  });

  /**
   * 2026-11-03 回归：**快照必须在 `state:broadcast` 之前压**。
   *
   * 原来的顺序是「写板 → 广播 → 写进度 → 压快照」，于是存在一个窗口：
   * **前端已经看见新状态，但快照还没进栈**。Host 在这个窗口里点「回滚」，
   * 弹出的是**上一次**的快照 ⇒ **退过头一步**（本例：期望退到 `b-outer`，
   * 实际退到 `{actId: null, beatId: null}`）。
   *
   * 这个窗口很窄 ⇒ 表现为**偶发红**（单独重跑必绿、满载全量时红），
   * 所以这里**不能靠「多跑几次」来验证** —— 必须把「广播到达时快照已就位」
   * 写成一条**可判定的断言**。
   *
   * 判据：**收到 `state:broadcast` 的那一刻立刻点回滚**，退的必须是**这一步之前**的进度，
   * 不是上上步。若快照压晚了，栈顶还是旧快照 ⇒ 退过头 ⇒ 这条断言红 ✓。
   */
  it('广播到达的那一刻快照已就位 ⇒ 立刻回滚只退一步（不退回上上步）', async () => {
    const srv = await startAiServer(
      [
        { directive: { op: 'narrative', beatId: 'b-outer' } },
        { stop: true },
        {
          directive: {
            op: 'narrative',
            beatId: 'b-inner',
            scene: { name: '洞内' },
            facts: ['队伍进了洞'],
          },
        },
        { stop: true },
      ],
      { narrative: GUIDANCE },
    );
    const hostFeed = collect(srv.host);
    await invokeUntilAccepted(srv.host, hostFeed);

    /**
     * 等到**广播板**落地（不是等进度）：进度写完 ≠ 快照已压。
     * 判据用板上的场景名（「洞内」= 第二步的板）⇒ 广播一定已经发过 ✓。
     */
    await waitUntil(
      async () =>
        (await readStateBoard(srv.layout, srv.roomId, srv.sessionId)).scene.name === '洞内',
      8000,
      '两步推进到「洞内」',
    );

    // **不等播报、不等进度** —— 直接回滚：在「广播已到」这个窗口里点按钮。
    const noticeBefore = notices(hostFeed);
    srv.host.emit('narrative:revert', {});
    await waitFor(() => notices(hostFeed) > noticeBefore, 5000, '回滚成功的播报');

    expect(hostFeed.errors.filter((e) => e.code === 'E-ST-01')).toHaveLength(0);
    // 关键断言：退到**上一步**（b-outer），不是上上步（null）
    expect(
      await progressNow(srv),
      '回滚必须只退一步；退到 null 说明快照压晚了（广播先于快照）',
    ).toMatchObject({ actId: 'act-1', beatId: 'b-outer' });

    await srv.cleanup();
  });

  it('「什么都没变」的 narrative 指令不压快照（回滚报没有可回滚）', async () => {
    const srv = await startAiServer(
      [
        // 空的 narrative：没有 scene/facts、也没有 beatId ⇒ patch.ok=false 且进度不变 ⇒ 早退
        { directive: { op: 'narrative' } },
        { stop: true },
      ],
      { narrative: GUIDANCE },
    );
    const hostFeed = collect(srv.host);
    await invokeUntilAccepted(srv.host, hostFeed);
    await waitFor(() => hostFeed.dones.length >= 1, 6000, '本回合收尾');

    srv.host.emit('narrative:revert', {});
    await waitFor(
      () => hostFeed.errors.some((e) => e.code === 'E-ST-01'),
      4000,
      '「没有可回滚的叙事推进」',
    );
    expect(
      hostFeed.errors.some(
        (e) => e.code === 'E-ST-01' && e.message.includes('没有可回滚的叙事推进'),
      ),
      '什么都没变的一步不许塞进快照',
    ).toBe(true);
    await srv.cleanup();
  });
});

/**
 * P2-30：回滚只在**真的改过板**时才恢复板。
 *
 * 旧行为是**无条件整板恢复**（`...snap.board`）✗ ⇒ 把「快照之后、回滚之前」发生的
 * **非叙事板变化**（Host 改令牌、战斗扣血…）一起抹掉 ✗。纯 `beatId` 推进
 * （`boardChanged:false`）**不该退板** ✓，但仍要广播（前端靠版本号变化重拉进度 ✓）。
 *
 * ⚠️ 注意所有用例都同时断言**播报文案**：`boardChanged` 还决定文案说「板也退了」还是
 * 「仅退了进度」—— 别让玩家以为板也退了 ✗。
 */
describe('P2-30 回滚只退该退的（boardChanged）', () => {
  const GUIDANCE = {
    acts: [{ id: 'act-1', title: '第一幕', goal: '抵达洞口' }],
    beats: [
      { id: 'b-outer', actId: 'act-1', title: '洞口外围', goal: '进入' },
      { id: 'b-inner', actId: 'act-1', title: '洞内', goal: '前进' },
    ],
  };

  const progressOf = async (
    srv: AiServer,
  ): Promise<{ actId: string | null; beatId: string | null }> => {
    const s = await readSession(srv.layout, srv.roomId, srv.sessionId);
    return {
      actId: s?.narrativeProgress?.actId ?? null,
      beatId: s?.narrativeProgress?.beatId ?? null,
    };
  };

  /** 读板上的「内容快照」——剔掉 `version`/`updatedAt`（它们本来就会变） */
  const boardContent = async (srv: AiServer): Promise<string> => {
    const b = await readStateBoard(srv.layout, srv.roomId, srv.sessionId);
    const { version: _v, updatedAt: _u, ...rest } = b;
    return JSON.stringify(rest);
  };

  /** 读 alice 的当前 HP（COC 卡 `hp` 是数字，5e 卡是 `{max,current}` —— 两种都认） */
  const aliceHp = async (srv: AiServer): Promise<number> => {
    const b = await readStateBoard(srv.layout, srv.roomId, srv.sessionId);
    const hp = (b.pcs.alice?.sheet as Record<string, unknown>).hp;
    return typeof hp === 'number' ? hp : ((hp as { current?: number } | undefined)?.current ?? -1);
  };

  /** 造一次**非叙事**的板变化（模拟 Host 改令牌 / 战斗扣血）：把 alice 的 HP 改成 5 */
  const damageAlice = async (srv: AiServer): Promise<void> => {
    const b = await readStateBoard(srv.layout, srv.roomId, srv.sessionId);
    const pc = b.pcs.alice!;
    const sheet = pc.sheet as Record<string, unknown>;
    const hp = sheet.hp;
    const nextHp = typeof hp === 'number' ? 5 : { max: (hp as { max: number }).max, current: 5 };
    srv.host.emit('state:update', {
      patch: { pcs: { alice: { ...pc, sheet: { ...sheet, hp: nextHp } } } },
      expectedVersion: b.version,
    } as never);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && (await aliceHp(srv)) !== 5) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(await aliceHp(srv), '前提：非叙事板变化已落盘').toBe(5);
  };

  const noticeTexts = (feed: Feed): string[] =>
    feed.msgs
      .filter((m) => m.type === 'system' && m.subtype === 'notice')
      .map((m) => (m as { content: string }).content);

  it('纯 beatId 推进（boardChanged:false）⇒ revert **不动板**（保留其后的非叙事变化）+ 进度退回', async () => {
    const srv = await startAiServer(
      [
        { directive: { op: 'narrative', beatId: 'b-outer' } },
        { stop: true },
        { directive: { op: 'narrative', beatId: 'b-inner' } },
        { stop: true },
      ],
      { narrative: GUIDANCE },
    );
    const hostFeed = collect(srv.host);
    await invokeUntilAccepted(srv.host, hostFeed);
    // 等终态 b-inner（两步可能在同一回合续写里跑完 ⇒ 不能赌中间态）
    await waitUntil(
      async () => {
        const s = await readSession(srv.layout, srv.roomId, srv.sessionId);
        return s?.narrativeProgress?.beatId === 'b-inner';
      },
      8000,
      '两步推进到 b-inner',
    );

    // 快照之后、回滚之前的**非叙事**板变化
    await damageAlice(srv);
    const contentBeforeRevert = await boardContent(srv);

    const noticeBefore = noticeTexts(hostFeed).length;
    srv.host.emit('narrative:revert', {});
    await waitFor(() => noticeTexts(hostFeed).length > noticeBefore, 5000, '回滚播报');

    // ① 板内容（剔 version/updatedAt）**逐字段不变** ⇒ 非叙事变化被保留 ✓
    expect(await boardContent(srv), '只改进度的一步不许退板').toBe(contentBeforeRevert);
    expect(await aliceHp(srv), 'Host/战斗造成的板变化必须保留').toBe(5);
    // ② 进度退回上一节点 ✓
    expect(await progressOf(srv)).toMatchObject({ actId: 'act-1', beatId: 'b-outer' });
    // ③ 文案精确：只说退了进度 ✓
    expect(noticeTexts(hostFeed).at(-1)).toContain('仅回退了剧情进度');
    expect(noticeTexts(hostFeed).at(-1)).not.toContain('状态板与剧情进度已回退一步');

    await srv.cleanup();
  });

  it('带 scene/facts（boardChanged:true）⇒ 整板恢复照旧 + 文案说板也退了', async () => {
    const srv = await startAiServer(
      [
        { directive: { op: 'narrative', beatId: 'b-outer' } },
        { stop: true },
        {
          directive: {
            op: 'narrative',
            beatId: 'b-inner',
            scene: { name: '洞内' },
            facts: ['队伍进了洞'],
          },
        },
        { stop: true },
      ],
      { narrative: GUIDANCE },
    );
    const hostFeed = collect(srv.host);
    await invokeUntilAccepted(srv.host, hostFeed);
    // 等终态「洞内」（两步可能在同一回合续写里跑完）
    await waitUntil(
      async () =>
        (await readStateBoard(srv.layout, srv.roomId, srv.sessionId)).scene.name === '洞内',
      8000,
      '两步推进到「洞内」',
    );

    const boardWithScene = await readStateBoard(srv.layout, srv.roomId, srv.sessionId);
    expect(boardWithScene.scene.name, '前提：这一步真的改了板').toBe('洞内');

    const noticeBefore = noticeTexts(hostFeed).length;
    srv.host.emit('narrative:revert', {});
    await waitFor(() => noticeTexts(hostFeed).length > noticeBefore, 5000, '回滚播报');

    const restored = await readStateBoard(srv.layout, srv.roomId, srv.sessionId);
    expect(restored.scene.name, 'boardChanged:true ⇒ 整板恢复').not.toBe('洞内');
    expect(restored.facts).not.toContain('队伍进了洞');
    expect(await progressOf(srv)).toMatchObject({ actId: 'act-1', beatId: 'b-outer' });
    expect(noticeTexts(hostFeed).at(-1)).toContain('状态板与剧情进度已回退一步');

    await srv.cleanup();
  });

  it('「第一次推进」⇒ 回滚后进度回到**没有**（不是留着那个节点）', async () => {
    const srv = await startAiServer(
      [{ directive: { op: 'narrative', beatId: 'b-outer' } }, { stop: true }],
      { narrative: GUIDANCE },
    );
    const hostFeed = collect(srv.host);
    await invokeUntilAccepted(srv.host, hostFeed);
    await waitFor(() => hostFeed.dones.length >= 1, 6000, '本回合收尾');
    expect(await progressOf(srv)).toMatchObject({ actId: 'act-1', beatId: 'b-outer' });

    const noticeBefore = noticeTexts(hostFeed).length;
    srv.host.emit('narrative:revert', {});
    await waitFor(() => noticeTexts(hostFeed).length > noticeBefore, 5000, '回滚播报');

    // 快照里 prevProgress 是 undefined ⇒ 必须先清成「空进度」（否则这一格永远退不回去）
    expect(await progressOf(srv), '回滚到「没有进度」').toMatchObject({
      actId: null,
      beatId: null,
    });
    await srv.cleanup();
  });
});
