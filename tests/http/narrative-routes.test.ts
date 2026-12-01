import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as serverEntry from '../../packages/server/src/index.js';
import * as layoutEntry from '../../packages/server/src/adapters/storage/layout.js';
import * as sessionsEntry from '../../packages/server/src/domain/session/sessions.js';

/**
 * 叙事进度的两条只读 REST（J6 / task-58）。
 *
 * 本文件的核心不是「字段对不对」，而是 **剧透有没有真的被裁掉**：
 * 玩家侧 `GET /rooms/:roomId/narrative` 必须只回幕/节点的 id 与 title，
 * `goal` / `triggerHints` / `checkHints` / `onEnterHint` / `onResolveHint` **一个都不能出现**。
 *
 * ⚠ 断言方式（Lead 指定）：**对真实响应的原始 body 字符串**做「不含某段真实文本」的断言，
 * 而不是「我们的 DTO 里没这个字段」——后者在有人以后往返回体里加字段时**不会变红**。
 * 所以这里从模组 kp-card 里取**真实节点**的 goal 与 checkHints[0] 原文来比对。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MODULE_ID = 'lost-mine-of-phandelver-5e';

const serverModule = serverEntry as unknown as Record<string, unknown>;
const { createDataLayout } = layoutEntry as unknown as {
  createDataLayout: (root: string) => unknown;
};
const { createSession, setActiveSession, updateNarrativeProgress } = sessionsEntry as unknown as {
  createSession: (
    layout: unknown,
    roomId: string,
    input: { moduleId: string; settings: Record<string, unknown> },
  ) => Promise<{ id: string }>;
  setActiveSession: (layout: unknown, roomId: string, sessionId: string) => Promise<unknown>;
  updateNarrativeProgress: (
    layout: unknown,
    roomId: string,
    sessionId: string,
    progress: { actId: string | null; beatId: string | null; visited: string[]; updatedBy: string },
  ) => Promise<unknown>;
};

interface InjectResult {
  statusCode: number;
  body: string;
  json(): unknown;
}
interface AppLike {
  inject(opts: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    payload?: unknown;
  }): Promise<InjectResult>;
  close(): Promise<void>;
  ready(): Promise<void>;
}

const ADMIN_TOKEN = 'test-admin-token-narrative';
const SETTINGS = {
  provider: 'mock',
  model: 'mock-1',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 3000,
  scanDepth: 4,
  contextWindowTokens: 32_768,
  outputReserveTokens: 2_048,
};

const temps: string[] = [];
const apps: AppLike[] = [];

/** 起一个临时数据目录 + 装内置示例模组（与页面「一键装载」同一条路） */
async function makeApp(env?: Record<string, string>): Promise<{ app: AppLike; dataDir: string }> {
  const create = serverModule['createServer'] as (
    opts: Record<string, unknown>,
  ) => Promise<AppLike>;
  const dataDir = await mkdtemp(path.join(tmpdir(), 'bv-narrative-'));
  temps.push(dataDir);
  // 卡库/规则数据不是本用例的重点，但装配需要目录存在
  await cp(path.join(ROOT, 'examples/pc-cards'), path.join(dataDir, 'pc-cards'), {
    recursive: true,
  });

  const saved: Array<[string, string | undefined]> = [];
  for (const [key, value] of Object.entries(env ?? {})) {
    saved.push([key, process.env[key]]);
    process.env[key] = value;
  }
  try {
    const app = await create({ dataDir, logger: false });
    apps.push(app);
    await app.ready();
    return { app, dataDir };
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface NarrativePayload {
  sessionId: string | null;
  moduleId: string | null;
  progress: { actId: string | null; beatId: string | null; visited: string[] } | null;
  acts: Array<{ id: string; title: string }>;
  beats: Array<{ id: string; actId: string; title: string }>;
}

/** 模组里某个真实节点的原文（用来做「不许出现」的比对基准） */
let realBeat: {
  id: string;
  title: string;
  goal: string;
  triggerHint: string;
  checkHint: string;
  onEnterHint: string;
};

let openApp: AppLike;
let gatedApp: AppLike;
let roomId = '';

beforeAll(async () => {
  const card = JSON.parse(
    await readFile(path.join(ROOT, 'examples/modules', MODULE_ID, 'kp-card.json'), 'utf8'),
  ) as {
    data: { extensions: { aidle: { narrative: { beats: Array<Record<string, unknown>> } } } };
  };
  const beat = card.data.extensions.aidle.narrative.beats[0] as unknown as {
    id: string;
    title: string;
    goal: string;
    triggerHints: string[];
    checkHints: string[];
    onEnterHint: string;
  };
  realBeat = {
    id: beat.id,
    title: beat.title,
    goal: beat.goal,
    triggerHint: beat.triggerHints[0] ?? '',
    checkHint: beat.checkHints[0] ?? '',
    onEnterHint: beat.onEnterHint,
  };

  // 无门禁实例：玩家侧路由 + 建房间
  const open = await makeApp();
  openApp = open.app;
  const installed = await openApp.inject({ method: 'POST', url: '/modules/samples', payload: {} });
  expect(installed.statusCode, installed.body).toBeLessThan(300);

  const created = await openApp.inject({
    method: 'POST',
    url: '/rooms',
    payload: { name: '叙事进度测试房', memberLimit: 4 },
  });
  expect(created.statusCode).toBe(201);
  roomId = (created.json() as { id: string }).id;

  const layout = createDataLayout(open.dataDir);
  const session = await createSession(layout, roomId, { moduleId: MODULE_ID, settings: SETTINGS });
  await setActiveSession(layout, roomId, session.id);
  await updateNarrativeProgress(layout, roomId, session.id, {
    actId: 'act-1-goblin-arrows',
    beatId: realBeat.id,
    visited: [],
    updatedBy: 'kp',
  });

  // 门禁实例：验 KP 侧那条要令牌（装模组本身也要令牌，否则 401 → 后面 loadModule 会 404）
  const gated = await makeApp({ AIDLE_ADMIN_TOKEN: ADMIN_TOKEN });
  gatedApp = gated.app;
  const gatedInstalled = await gatedApp.inject({
    method: 'POST',
    url: '/modules/samples',
    payload: {},
    headers: { 'x-admin-token': ADMIN_TOKEN },
  });
  expect(gatedInstalled.statusCode, gatedInstalled.body).toBeLessThan(300);
});

afterAll(async () => {
  for (const app of apps) await app.close().catch(() => undefined);
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

describe('GET /rooms/:roomId/narrative（玩家侧）', () => {
  it('回进度与「4 幕 25 节点」的标题树', async () => {
    const res = await openApp.inject({ method: 'GET', url: `/rooms/${roomId}/narrative` });
    expect(res.statusCode).toBe(200);
    const body = res.json() as NarrativePayload;
    expect(body.progress?.beatId).toBe(realBeat.id);
    expect(body.progress?.actId).toBe('act-1-goblin-arrows');
    expect(body.moduleId).toBe(MODULE_ID);
    expect(body.acts).toHaveLength(4);
    expect(body.beats).toHaveLength(25);
    // 标题必须在（否则下面的「不含剧透」断言会因为整个响应为空而假通过）
    expect(body.acts[0]?.title).toBe('第一幕·地精之箭');
    expect(body.beats[0]?.title).toBe(realBeat.title);
    expect(body.beats[0]?.id).toBe(realBeat.id);
    expect(body.beats[0]?.actId).toBe('act-1-goblin-arrows');
  });

  it('⚠ 响应体里不含任何剧透文本（对原始 body 断言，不是对 DTO）', async () => {
    const res = await openApp.inject({ method: 'GET', url: `/rooms/${roomId}/narrative` });
    const raw = res.body;
    // 先证明响应不是空的（避免「因为没返回所以不含」的假通过）
    expect(raw).toContain(realBeat.title);
    expect(raw).toContain('第一幕·地精之箭');
    // 真实节点的 goal / 触发提示 / 检定提示 / 进入提示，一个都不许出现
    expect(raw, 'goal 泄漏了').not.toContain(realBeat.goal);
    expect(raw, 'triggerHints 泄漏了').not.toContain(realBeat.triggerHint);
    expect(raw, 'checkHints 泄漏了').not.toContain(realBeat.checkHint);
    expect(raw, 'onEnterHint 泄漏了').not.toContain(realBeat.onEnterHint);
    // 结构性断言：连字段名都不该出现（将来加字段会红）
    for (const key of ['goal', 'triggerHints', 'checkHints', 'onEnterHint', 'onResolveHint']) {
      expect(raw, `响应里出现了剧透字段名 ${key}`).not.toContain(key);
    }
  });

  it('未开团的房间：200 + 空树（不是 404，前端据此显示「尚未开团」）', async () => {
    const created = await openApp.inject({
      method: 'POST',
      url: '/rooms',
      payload: { name: '空房', memberLimit: 4 },
    });
    const id = (created.json() as { id: string }).id;
    const res = await openApp.inject({ method: 'GET', url: `/rooms/${id}/narrative` });
    expect(res.statusCode).toBe(200);
    const body = res.json() as NarrativePayload;
    expect(body.sessionId).toBeNull();
    expect(body.progress).toBeNull();
    expect(body.acts).toEqual([]);
    expect(body.beats).toEqual([]);
  });

  it('房间不存在：404', async () => {
    const res = await openApp.inject({ method: 'GET', url: '/rooms/no-such-room/narrative' });
    expect(res.statusCode).toBe(404);
  });
});

describe('GET /modules/:moduleId/narrative（KP 侧，管理面）', () => {
  it('无令牌：401', async () => {
    const res = await gatedApp.inject({
      method: 'GET',
      url: `/modules/${MODULE_ID}/narrative`,
    });
    expect(res.statusCode).toBe(401);
  });

  it('带令牌：回全量树，goal 与各类提示都在（KP 需要）', async () => {
    const res = await gatedApp.inject({
      method: 'GET',
      url: `/modules/${MODULE_ID}/narrative`,
      headers: { 'x-admin-token': ADMIN_TOKEN },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      acts: Array<{ id: string; goal: string }>;
      beats: Array<{ id: string; goal: string; checkHints: string[]; onEnterHint?: string }>;
    };
    expect(body.acts).toHaveLength(4);
    expect(body.beats).toHaveLength(25);
    const beat = body.beats.find((b) => b.id === realBeat.id);
    expect(beat?.goal).toBe(realBeat.goal);
    expect(beat?.checkHints[0]).toBe(realBeat.checkHint);
    expect(beat?.onEnterHint).toBe(realBeat.onEnterHint);
  });

  it('模组不存在：404', async () => {
    const res = await gatedApp.inject({
      method: 'GET',
      url: '/modules/no-such-module/narrative',
      headers: { 'x-admin-token': ADMIN_TOKEN },
    });
    expect(res.statusCode).toBe(404);
  });
});
