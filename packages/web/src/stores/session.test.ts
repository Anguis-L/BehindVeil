import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { io } from 'socket.io-client';
import type { Message, Session, SessionSettings, StateBoard } from '@behindveil/shared';
import { readAdminToken } from '../admin-token.js';

/**
 * T-M1-10：会话 store（进房 → 消息流 → 断线重连）。
 * socket.io-client 与全局 fetch 全部 mock：不触网、不依赖服务端。
 * socket 是 store 模块级变量，故每个用例 vi.resetModules + 动态 import 拿全新模块。
 */

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

interface JoinAckShape {
  ok: boolean;
  roomId?: string;
  memberId?: string;
  role?: string;
  activeSessionId?: string | null;
  lastSeq?: number;
  /** 副 Host 身份（M25 / P2-3） */
  coHostMemberId?: string | null;
  members?: Array<{ id: string; name: string; role: string }>;
  message?: string;
}

function makeFakeSocket() {
  const handlers = new Map<string, (payload?: unknown) => void>();
  return {
    handlers,
    socket: {
      connected: false,
      emit: vi.fn(),
      on: vi.fn((event: string, cb: (payload?: unknown) => void) => {
        handlers.set(event, cb);
      }),
      off: vi.fn(),
      disconnect: vi.fn(),
    },
  };
}

type Fake = ReturnType<typeof makeFakeSocket>;

let fake: Fake;
let useSessionStore: (typeof import('./session.js'))['useSessionStore'];

interface FakeResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  /**
   * 真 `Response` 同时有 `text()` 与 `json()`；管理面请求层（`http.ts`）**先读 text 再解析**
   * （这样 204 空体、非 JSON 错误体都能优雅处理）——所以假响应也必须提供 `text()`，
   * 否则测的是「假对象」，不是真行为。
   */
  text: () => Promise<string>;
}

const fetchMock = vi.fn<(input: string | URL, init?: RequestInit) => Promise<FakeResponse>>();

/** 管理面 REST 的假响应（默认 200） */
function jsonResponse(payload: unknown, status = 200): FakeResponse {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => body,
  };
}

function headersOf(call: unknown): Record<string, string> {
  const init = (call as [string, RequestInit] | undefined)?.[1];
  return (init?.headers ?? {}) as Record<string, string>;
}

const settings: SessionSettings = {
  provider: 'openai-compat',
  model: 'deepseek-chat',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
  contextWindowTokens: 32_768,
  outputReserveTokens: 2_048,
};

const liveSession: Session = {
  id: 's_1',
  roomId: 'room-1',
  moduleRef: 'mod-1',
  startedAt: '2026-09-28T04:00:00.000Z',
  endedAt: null,
  stateBoardVersion: 0,
  settings,
  synopsis: '',
};

const icMsg = (seq: number): Message => ({
  seq,
  ts: '2026-09-25T04:00:00.000Z',
  sessionId: 's_1',
  type: 'ic',
  senderId: 'm_a',
  content: `第 ${seq} 条`,
});

const okAck: JoinAckShape = {
  ok: true,
  roomId: 'room-1',
  memberId: 'm_me',
  role: 'player',
  activeSessionId: 's_1',
  lastSeq: 0,
  members: [{ id: 'm_me', name: '阿珂', role: 'player' }],
};

/** 让 fake socket 对 room:join / session:start 回 ack */
function ackOn(event: string, resp: unknown): void {
  fake.socket.emit.mockImplementation((...args: unknown[]) => {
    const ack = args[2];
    if (args[0] === event && typeof ack === 'function') {
      (ack as (r: unknown) => void)(resp);
    }
  });
}

beforeEach(async () => {
  vi.resetModules();
  fake = makeFakeSocket();
  vi.mocked(io).mockClear();
  vi.mocked(io).mockReturnValue(fake.socket as never);
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(jsonResponse([]));
  vi.stubGlobal('fetch', fetchMock);
  // 管理令牌走 sessionStorage：每个用例一份干净的存储
  const tokenBox = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => tokenBox.get(key) ?? null,
    setItem: (key: string, value: string) => {
      tokenBox.set(key, value);
    },
    removeItem: (key: string) => {
      tokenBox.delete(key);
    },
  });
  setActivePinia(createPinia());
  ({ useSessionStore } = await import('./session.js'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('join（进房，T-M1-03/08）', () => {
  it('成功：状态转移、REST 拉历史并恢复时间线正序', async () => {
    ackOn('room:join', okAck);
    fetchMock.mockResolvedValue(jsonResponse([icMsg(2), icMsg(1)])); // 接口降序
    const store = useSessionStore();

    await store.join('ABC234', '阿珂', '');

    expect(store.view).toBe('room');
    expect(store.roomId).toBe('room-1');
    expect(store.memberId).toBe('m_me');
    expect(store.role).toBe('player');
    expect(store.activeSessionId).toBe('s_1');
    expect(store.members).toHaveLength(1);
    expect(store.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(store.maxSeq).toBe(2);

    const payload = fake.socket.emit.mock.calls[0]?.[1] as {
      inviteCode: string;
      hostToken?: string;
    };
    expect(payload.inviteCode).toBe('ABC234');
    expect('hostToken' in payload).toBe(false); // 空 hostToken 不携带
    expect(fetchMock).toHaveBeenCalledWith('/rooms/room-1/messages?limit=50&sessionId=s_1');
  });

  it('hostToken 非空时随 payload 下发', async () => {
    ackOn('room:join', okAck);
    const store = useSessionStore();

    await store.join('ABC234', 'KP', 'host-token-1');

    const payload = fake.socket.emit.mock.calls[0]?.[1] as { hostToken?: string };
    expect(payload.hostToken).toBe('host-token-1');
  });

  it('失败：写入 error、断开连接、视图不变', async () => {
    ackOn('room:join', { ok: false, message: '邀请码无效' });
    const store = useSessionStore();

    await store.join('ZZZZZZ', '阿珂', '');

    expect(store.error).toBe('邀请码无效');
    expect(store.view).toBe('join');
    expect(fake.socket.disconnect).toHaveBeenCalled();
  });

  it('断线重连：携带原 memberId 与已收 lastSeq', async () => {
    ackOn('room:join', okAck);
    const store = useSessionStore();
    store.memberId = 'm_me';
    store.maxSeq = 5;

    await store.join('ABC234', '阿珂', '');

    const payload = fake.socket.emit.mock.calls[0]?.[1] as { memberId?: string; lastSeq?: number };
    expect(payload.memberId).toBe('m_me');
    expect(payload.lastSeq).toBe(5);
  });
});

describe('消息流（ingest 去重 / 名册刷新）', () => {
  it('按 seq 去重：补发与实时流重叠不重复', () => {
    const store = useSessionStore();
    store.ingest([icMsg(1)]);
    store.ingest([icMsg(1), icMsg(2)]);

    expect(store.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(store.maxSeq).toBe(2);
  });

  it('他人 join 系统消息触发一次名册刷新', async () => {
    const store = useSessionStore();
    store.roomId = 'room-1';
    store.name = '阿珂';
    fetchMock.mockResolvedValue(jsonResponse({ activeSessionId: 's_2' }));

    store.ingest([
      {
        seq: 1,
        ts: '2026-09-25T04:00:00.000Z',
        sessionId: 's_1',
        type: 'system',
        subtype: 'join',
        content: '老王 加入了房间',
      },
    ]);
    await vi.waitFor(() => expect(store.activeSessionId).toBe('s_2'));
    expect(fetchMock).toHaveBeenCalledWith('/rooms/room-1/public');
  });
});

describe('send / startSession / fetchHistory', () => {
  it('空白内容不发送', () => {
    const store = useSessionStore();
    store.send('ic', '   ');
    expect(fake.socket.emit).not.toHaveBeenCalled();
  });

  it('send 走 msg:send', () => {
    const store = useSessionStore();
    store.send('ooc', '你好');
    expect(fake.socket.emit).toHaveBeenCalledWith('msg:send', { type: 'ooc', content: '你好' });
  });

  it('startSession：web 端默认 settings，成功更新 activeSessionId', () => {
    ackOn('session:start', { ok: true, session: { id: 's_new' } });
    const store = useSessionStore();

    store.startSession('mod-疯狂山脉');

    const [event, payload] = fake.socket.emit.mock.calls[0] as [
      string,
      { moduleId: string; settings: Record<string, unknown> },
    ];
    expect(event).toBe('session:start');
    expect(payload.moduleId).toBe('mod-疯狂山脉');
    expect(payload.settings).toMatchObject({ provider: 'openai-compat', temperature: 0.7 });
    expect(store.activeSessionId).toBe('s_new');
  });

  it('startSession 失败：写入 error', () => {
    ackOn('session:start', { ok: false, message: '仅 Host 可开团' });
    const store = useSessionStore();

    store.startSession('mod-1');

    expect(store.error).toBe('仅 Host 可开团');
  });

  it('fetchHistory 失败不打断（实时流仍可用）', async () => {
    const store = useSessionStore();
    store.roomId = 'room-1';
    fetchMock.mockRejectedValue(new Error('network down'));

    await expect(store.fetchHistory()).resolves.toBeUndefined();
    expect(store.messages).toEqual([]);
  });

  it('fetchHistory 与实时流并发：按 seq 去重合并不丢历史（模拟实团回归）', async () => {
    // 重进房自身的 join 通知（seq 34）会抢先于 REST 历史到达——旧实现按
    // `seq <= maxSeq` 丢弃，导致刷新后时间线只剩新消息、历史整段消失。
    const store = useSessionStore();
    store.roomId = 'room-1';
    store.activeSessionId = 's_1';
    store.ingest([icMsg(34)]); // 实时流先到，maxSeq 被顶到 34
    fetchMock.mockResolvedValue(jsonResponse([icMsg(34), icMsg(33)])); // 接口降序

    await store.fetchHistory();

    expect(store.messages.map((m) => m.seq)).toEqual([33, 34]);
    expect(store.maxSeq).toBe(34);
  });

  it('实时流抢先到达（maxSeq 已非 0）也照拉历史（模拟实团回归）', async () => {
    // join 通知抢先于 ack：旧实现 `if (maxSeq === 0)` 判"非首次"，历史根本不拉。
    ackOn('room:join', okAck);
    fetchMock.mockResolvedValue(jsonResponse([icMsg(34), icMsg(2)])); // 接口降序
    const store = useSessionStore();
    store.ingest([icMsg(35)]);

    await store.join('ABC234', '阿汀', '');

    expect(fetchMock).toHaveBeenCalledWith('/rooms/room-1/messages?limit=50&sessionId=s_1');
    expect(store.messages.map((m) => m.seq)).toEqual([2, 34, 35]);
    expect(store.maxSeq).toBe(35);
  });
});

describe('掷骰（T-M4-02，FR-06/14）', () => {
  it('roll 走 dice:roll，明骰 hidden=false', () => {
    const store = useSessionStore();

    store.roll('1d100<=60');

    expect(fake.socket.emit).toHaveBeenCalledWith('dice:roll', {
      expr: '1d100<=60',
      hidden: false,
    });
  });

  it('暗骰带 hidden=true（结果仅自己与 KP 可见，D-10）', () => {
    const store = useSessionStore();

    store.roll('1d100', true);

    expect(fake.socket.emit).toHaveBeenCalledWith('dice:roll', { expr: '1d100', hidden: true });
  });

  it('空骰式不发送', () => {
    const store = useSessionStore();
    store.roll('   ');
    expect(fake.socket.emit).not.toHaveBeenCalled();
  });
});

describe('叙事进度回滚（J6 / task-61）：revertNarrative 走既有 socket 封装', () => {
  it('emit `narrative:revert`，载荷是空对象（服务端只认「最近一次」）', () => {
    const store = useSessionStore();
    store.activeSessionId = 's_1';
    store.send('ic', 'x'); // 惰性触发 getSocket
    fake.socket.emit.mockClear();

    store.revertNarrative();

    expect(fake.socket.emit).toHaveBeenCalledWith('narrative:revert', {});
  });

  it('没开团（无 activeSessionId）不发事件（别让服务端回「尚未开团」）', () => {
    const store = useSessionStore();
    store.activeSessionId = null;
    store.send('ic', 'x');
    fake.socket.emit.mockClear();

    store.revertNarrative();

    expect(fake.socket.emit).not.toHaveBeenCalledWith('narrative:revert', {});
  });
});

describe('KP prompt 预览（T-M2-09，FR-13）', () => {
  it('host 触发 requestPreview：emit kp:previewPrompt 并进入 loading', () => {
    const store = useSessionStore();
    store.role = 'host';
    store.activeSessionId = 's_1';
    store.send('ic', 'x'); // 惰性触发 getSocket
    fake.socket.emit.mockClear();

    store.requestPreview();

    expect(fake.socket.emit).toHaveBeenCalledWith('kp:previewPrompt', {});
    expect(store.previewLoading).toBe(true);
  });

  it('非 host / 未开团不请求', () => {
    const store = useSessionStore();
    store.role = 'player';
    store.activeSessionId = 's_1';
    store.requestPreview();
    store.role = 'host';
    store.activeSessionId = null;
    store.requestPreview();
    expect(fake.socket.emit).not.toHaveBeenCalledWith('kp:previewPrompt', {});
  });

  it('kp:promptPreview 回包写入 preview 并结束 loading', () => {
    const store = useSessionStore();
    store.send('ic', 'x');
    store.previewLoading = true;
    const pipeline = {
      stages: [{ name: 'S1-skeleton', tokenCount: 10, detail: {} }],
      messages: [{ role: 'system', content: '…' }],
    };

    fake.handlers.get('kp:promptPreview')?.({ pipeline });

    expect(store.preview).toEqual(pipeline);
    expect(store.previewLoading).toBe(false);
  });

  it('error:app 同时结束 previewLoading', () => {
    const store = useSessionStore();
    store.send('ic', 'x');
    store.previewLoading = true;
    fake.handlers.get('error:app')?.({ code: 'E-ROOM-01', message: '仅 Host 可预览 prompt' });
    expect(store.previewLoading).toBe(false);
  });
});

describe('叙事流式渲染（T-M3-08，FR-05）', () => {
  it('narration:delta：同触发源追加内容，占位不进消息时间线', () => {
    const store = useSessionStore();
    store.send('ic', 'x'); // 惰性触发接线

    fake.handlers.get('narration:delta')?.({ seq: 5, delta: '你听见' });
    fake.handlers.get('narration:delta')?.({ seq: 5, delta: '远处的风声……' });

    expect(store.streaming).toEqual({ seq: 5, content: '你听见远处的风声……' });
    expect(store.messages).toEqual([]);
    expect(store.maxSeq).toBe(0); // delta 的 seq 是触发消息 seq，不得推进时间线游标
  });

  it('换触发源重开占位（新一轮叙事）', () => {
    const store = useSessionStore();
    store.send('ic', 'x');

    fake.handlers.get('narration:delta')?.({ seq: 5, delta: '第一段' });
    fake.handlers.get('narration:delta')?.({ seq: 9, delta: '新一轮' });

    expect(store.streaming).toEqual({ seq: 9, content: '新一轮' });
  });

  it('narration:done：清占位；完整叙事由 msg:broadcast 落时间线', () => {
    const store = useSessionStore();
    store.send('ic', 'x');

    fake.handlers.get('narration:delta')?.({ seq: 5, delta: '整段叙事……' });
    fake.handlers.get('msg:broadcast')?.({
      msg: {
        seq: 6,
        ts: '2026-09-27T12:00:00.000Z',
        sessionId: 's_1',
        type: 'narration',
        streaming: false,
        content: '整段叙事……',
      },
    });
    fake.handlers.get('narration:done')?.({ seq: 6 });

    expect(store.streaming).toBeNull();
    expect(store.messages).toHaveLength(1);
    expect(store.messages[0]).toMatchObject({ seq: 6, type: 'narration', streaming: false });
  });

  it('重连后占位作废（lastSeq 补发带来完整叙事）', () => {
    const store = useSessionStore();
    store.send('ic', 'x');

    fake.handlers.get('narration:delta')?.({ seq: 5, delta: '未完成的叙事' });
    fake.handlers.get('connect')?.();

    expect(store.streaming).toBeNull();
  });
});

describe('socket 事件接线（connect / disconnect / error:app / reset）', () => {
  it('error:app 格式化为 [code] message', () => {
    const store = useSessionStore();
    store.send('ic', 'x'); // 惰性触发 getSocket，注册事件监听
    fake.socket.emit.mockClear();
    fake.handlers.get('error:app')?.({ code: 'E-ROOM-01', message: '房间已满' });
    expect(store.error).toBe('[E-ROOM-01] 房间已满');
  });

  it('断线且在房间视图 → 标记 connectionLost', () => {
    const store = useSessionStore();
    store.send('ic', 'x');
    store.view = 'room';
    fake.handlers.get('disconnect')?.();
    expect(store.connected).toBe(false);
    expect(store.connectionLost).toBe(true);
  });

  it('重连成功且在房间视图 → 自动重入房并恢复会话', () => {
    ackOn('room:join', { ok: true, activeSessionId: 's_2', members: [] });
    const store = useSessionStore();
    store.send('ic', 'x');
    fake.socket.emit.mockClear();
    store.view = 'room';
    store.memberId = 'm_me';
    store.maxSeq = 7;

    fake.handlers.get('connect')?.();

    const [event, payload] = fake.socket.emit.mock.calls[0] as [string, Record<string, unknown>];
    expect(event).toBe('room:join');
    expect(payload).toMatchObject({ inviteCode: '', name: '', memberId: 'm_me', lastSeq: 7 });
    expect(store.connectionLost).toBe(false);
    expect(store.activeSessionId).toBe('s_2');
  });

  it('kp:metricsResult 收包后也要结束 loading（T-M6-05）', () => {
    const store = useSessionStore();
    store.send('ic', 'x');
    store.metricsLoading = true;
    const payload = {
      sessionId: 's_1',
      directives: { attempts: 4, successes: 3, rate: 0.75 },
      dice: { total: 9, hidden: 2 },
      llm: {
        calls: 5,
        failures: 1,
        tokensIn: 12_000,
        tokensOut: 3_000,
        latencyMs: { p50: 800, p95: 1_500, max: 2_000, avg: 900 },
      },
      cost: { estimatedCny: 0.42 },
    };

    fake.handlers.get('kp:metricsResult')?.(payload);

    expect(store.metrics).toEqual(payload);
    expect(store.metricsLoading).toBe(false);
  });

  it('reset：断开 socket 并复位状态', () => {
    const store = useSessionStore();
    store.send('ic', 'x'); // 触发 getSocket 创建连接
    store.view = 'room';

    store.reset();

    expect(fake.socket.disconnect).toHaveBeenCalled();
    expect(store.view).toBe('join');
  });
});

describe('KP 控制台：实时指标（T-M6-05，FR-13 / R-02）', () => {
  it('host 请求：emit kp:metrics，缺省不带 sessionId（服务端取活跃会话）', () => {
    const store = useSessionStore();
    store.role = 'host';
    store.activeSessionId = 's_1';
    store.send('ic', 'x'); // 惰性触发 getSocket
    fake.socket.emit.mockClear();

    store.requestMetrics();

    expect(fake.socket.emit).toHaveBeenCalledWith('kp:metrics', {});
    expect(store.metricsLoading).toBe(true);
  });

  it('显式 sessionId 随 payload 下发', () => {
    const store = useSessionStore();
    store.role = 'host';
    store.activeSessionId = 's_1';
    store.send('ic', 'x');
    fake.socket.emit.mockClear();

    store.requestMetrics('s_old');

    expect(fake.socket.emit).toHaveBeenCalledWith('kp:metrics', { sessionId: 's_old' });
  });

  it('非 host / 未开团不请求（服务端同样拒，前端先挡一次）', () => {
    const store = useSessionStore();
    store.send('ic', 'x');
    fake.socket.emit.mockClear();
    store.role = 'player';
    store.activeSessionId = 's_1';
    store.requestMetrics();
    store.role = 'host';
    store.activeSessionId = null;
    store.requestMetrics();

    expect(fake.socket.emit).not.toHaveBeenCalledWith('kp:metrics', {});
  });
});

describe('KP 控制台：管理令牌（T-M6-04）', () => {
  it('setAdminToken：落 sessionStorage（唯一真源）+ 更新「填没填」的布尔', () => {
    const store = useSessionStore();

    store.setAdminToken('  tok-abc  ');

    // ⚠️ M25 / P2-18：令牌**不再存进 store**（那曾是与 sessionStorage 并存的第二份来源）。
    //    唯一读取口是 admin-token.ts 的 readAdminToken()；store 里只留给界面看的布尔。
    expect(store.hasAdminToken).toBe(true);
    expect(readAdminToken()).toBe('tok-abc');
    expect(sessionStorage.getItem('bv.adminToken')).toBe('tok-abc');
  });

  it('空串清除令牌', () => {
    const store = useSessionStore();
    store.setAdminToken('tok-abc');

    store.setAdminToken('  ');

    expect(store.hasAdminToken).toBe(false);
    expect(readAdminToken()).toBe('');
    expect(sessionStorage.getItem('bv.adminToken')).toBeNull();
  });
});

describe('KP 控制台：会话管理 REST（T-M6-04）', () => {
  it('loadSessions：带 X-Admin-Token 拉列表', async () => {
    fake.socket.emit.mockImplementation(() => undefined);
    fetchMock.mockResolvedValue(jsonResponse([liveSession]));
    const store = useSessionStore();
    store.roomId = 'room-1';
    store.setAdminToken('tok-abc');

    await store.loadSessions();

    expect(fetchMock).toHaveBeenCalledWith('/rooms/room-1/sessions', expect.objectContaining({}));
    expect(headersOf(fetchMock.mock.calls[0])['X-Admin-Token']).toBe('tok-abc');
    expect(store.sessions).toEqual([liveSession]);
    expect(store.sessionsLoading).toBe(false);
  });

  it('401 → 明确提示需要管理令牌，不静默失败', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ code: 'E-ROOM-01', message: '管理面需要 X-Admin-Token 令牌' }, 401),
    );
    const store = useSessionStore();
    store.roomId = 'room-1';

    await store.loadSessions();

    expect(store.error).toBe('需要管理令牌，请在 KP 控制台填写');
    expect(store.sessions).toEqual([]);
  });

  it('其它错误码用服务端 message', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ code: 'E-ROOM-01', message: '房间不存在' }, 404));
    const store = useSessionStore();
    store.roomId = 'room-1';

    await store.loadSessions();

    expect(store.error).toBe('房间不存在');
  });

  it('endSession：POST 结束后刷新列表；结束活跃会话则清空 activeSessionId', async () => {
    const ended: Session = { ...liveSession, endedAt: '2026-09-28T06:00:00.000Z' };
    fetchMock
      .mockResolvedValueOnce(jsonResponse(ended))
      .mockResolvedValueOnce(jsonResponse([ended]));
    const store = useSessionStore();
    store.roomId = 'room-1';
    store.activeSessionId = 's_1';

    await store.endSession('s_1');

    expect(fetchMock.mock.calls[0]?.[0]).toBe('/rooms/room-1/sessions/s_1/end');
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).method).toBe('POST');
    expect(store.activeSessionId).toBeNull();
    expect(store.sessions).toEqual([ended]);
  });

  it('activateSession：PUT 切换活跃会话（FR-11 连载复播）', async () => {
    const old: Session = { ...liveSession, id: 's_old', endedAt: '2026-09-27T06:00:00.000Z' };
    fetchMock.mockResolvedValue(jsonResponse(old));
    const store = useSessionStore();
    store.roomId = 'room-1';
    store.activeSessionId = 's_1';

    await store.activateSession('s_old');

    expect(fetchMock.mock.calls[0]?.[0]).toBe('/rooms/room-1/active-session');
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).method).toBe('PUT');
    expect(JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string)).toEqual({
      sessionId: 's_old',
    });
    expect(store.activeSessionId).toBe('s_old');
  });
});

describe('KP 控制台：会话参数设置（T-M6-04，FR-13）', () => {
  it('PATCH 保存并把更新后的会话写回列表', async () => {
    const updated: Session = {
      ...liveSession,
      settings: { ...settings, temperature: 0.9, worldBookBudgetTokens: 1500 },
    };
    fetchMock.mockResolvedValue(jsonResponse(updated));
    const store = useSessionStore();
    store.roomId = 'room-1';
    store.sessions = [liveSession];

    const ok = await store.saveSessionSettings('s_1', { temperature: 0.9 });

    expect(ok).toBe(true);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/rooms/room-1/sessions/s_1/settings');
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).method).toBe('PATCH');
    expect(JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string)).toEqual({
      temperature: 0.9,
    });
    expect(store.sessions[0]?.settings.temperature).toBe(0.9);
  });

  it('空 patch 不发请求（无改动不该打扰服务端）', async () => {
    const store = useSessionStore();
    store.roomId = 'room-1';

    const ok = await store.saveSessionSettings('s_1', {});

    expect(ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('参数非法（400）→ 错误进 store.error', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ code: 'E-ROOM-01', message: 'temperature: 需在 0–2 之间' }, 400),
    );
    const store = useSessionStore();
    store.roomId = 'room-1';

    const ok = await store.saveSessionSettings('s_1', { temperature: 9 });

    expect(ok).toBe(false);
    expect(store.error).toBe('temperature: 需在 0–2 之间');
  });
});

/**
 * `canHost`：副 Host 也算「能当 Host 用」（M25 / P2-3）。
 *
 * 服务端口径是 `role === 'host' || memberId === room.coHostMemberId`；前端此前只有
 * `role === 'host'`，于是被指定的副 KP「服务端能做、界面什么都看不到」。这组用例把
 * 三种身份（Host / 副 Host / 普通玩家）与两条身份来源（join ack、room:sync）钉住。
 */
describe('canHost：副 Host 也算 Host（M25 / P2-3）', () => {
  const board = (): StateBoard => ({
    version: 3,
    pcs: {},
    scene: { name: '练武场', time: '正午', publicDesc: '' },
    facts: [],
    updatedAt: '2026-10-31T00:00:00.000Z',
  });

  it('role=host → true（不回归）', () => {
    const store = useSessionStore();
    store.role = 'host';
    store.memberId = 'm_kp';
    expect(store.canHost).toBe(true);
  });

  it('role=player 但 coHostMemberId 指向自己 → true（这就是「副 Host」）', () => {
    const store = useSessionStore();
    store.role = 'player';
    store.memberId = 'm_deputy';
    store.coHostMemberId = 'm_deputy';
    expect(store.canHost).toBe(true);
  });

  it('role=player 且副 Host 是别人 → false（不越权）', () => {
    const store = useSessionStore();
    store.role = 'player';
    store.memberId = 'm_alice';
    store.coHostMemberId = 'm_deputy';
    expect(store.canHost).toBe(false);
  });

  it('没进房（memberId 为空）时不会因为 coHostMemberId 为空串而误判为 true', () => {
    const store = useSessionStore();
    store.memberId = '';
    store.coHostMemberId = '';
    expect(store.canHost).toBe(false);
  });

  it('join ack 带回 coHostMemberId → 副 Host 立刻拿到权限', async () => {
    ackOn('room:join', { ...okAck, memberId: 'm_deputy', coHostMemberId: 'm_deputy' });
    const store = useSessionStore();

    await store.join('ABC234', '阿汀', '');

    expect(store.role).toBe('player');
    expect(store.coHostMemberId).toBe('m_deputy');
    expect(store.canHost).toBe(true);
  });

  it('room:sync 推来身份变更 → 即时生效；旧服务端不带该字段时保留本地值', async () => {
    ackOn('room:join', okAck);
    const store = useSessionStore();
    await store.join('ABC234', '阿珂', '');
    expect(store.canHost).toBe(false);

    const sync = (payload: Record<string, unknown>): void =>
      fake.handlers.get('room:sync')?.({ members: [], activeSessionId: null, ...payload });

    sync({ coHostMemberId: 'm_me' }); // 被设为副 Host
    expect(store.canHost).toBe(true);

    sync({ coHostMemberId: null }); // 被撤销
    expect(store.canHost).toBe(false);

    sync({ coHostMemberId: 'm_me' });
    sync({}); // 旧服务端：字段缺省
    expect(store.canHost).toBe(true); // 不能被清成 null
  });

  it('副 Host 的 state:update / snapshot 不再被前端挡（服务端本已放行）', () => {
    const store = useSessionStore();
    store.role = 'player';
    store.memberId = 'm_deputy';
    store.coHostMemberId = 'm_deputy';
    store.activeSessionId = 's_1';
    store.stateBoard = board();
    store.send('ic', 'x'); // 惰性建连，装好 handler
    fake.socket.emit.mockClear();

    store.updateState({ facts: ['副 Host 写入的事实'] });
    store.requestSnapshot();

    expect(fake.socket.emit).toHaveBeenCalledWith('state:update', {
      patch: { facts: ['副 Host 写入的事实'] },
      expectedVersion: 3,
    });
    expect(fake.socket.emit).toHaveBeenCalledWith('state:snapshot', {});
  });

  it('普通玩家仍然被挡：不发 state:update / state:snapshot', () => {
    const store = useSessionStore();
    store.role = 'player';
    store.memberId = 'm_alice';
    store.coHostMemberId = 'm_deputy';
    store.activeSessionId = 's_1';
    store.stateBoard = board();
    store.send('ic', 'x');
    fake.socket.emit.mockClear();

    store.updateState({ facts: ['越权'] });
    store.requestSnapshot();

    expect(fake.socket.emit).not.toHaveBeenCalledWith('state:update', expect.anything());
    expect(fake.socket.emit).not.toHaveBeenCalledWith('state:snapshot', expect.anything());
  });
});

/**
 * `useItem`（M25 / P2-6）：消耗品走服务端。
 *
 * 这条 payload 只有一个必须守住的性质：**里面没有任何数值**——只有「谁的第几件」。
 * 治疗量、骰值、新 sheet 全由服务端算（客户端想传也传不了，schema 不收）。
 */
describe('useItem：只发「谁的第几件」（P2-6）', () => {
  it('发 item:use，payload 只有 tokenId 与下标', () => {
    const store = useSessionStore();
    store.activeSessionId = 's_1';
    store.role = 'player';
    store.memberId = 'm_me';
    store.send('ic', 'x'); // 惰性建连，装好 socket 假件
    fake.socket.emit.mockClear();
    const cb = vi.fn();

    store.useItem('pc:m_me', 2, cb);

    expect(fake.socket.emit).toHaveBeenCalledWith(
      'item:use',
      { tokenId: 'pc:m_me', itemIndex: 2 },
      cb,
    );
    const payload = fake.socket.emit.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['itemIndex', 'tokenId']);
  });

  it('未开团不发（与其它战斗动作同口径）', () => {
    const store = useSessionStore();
    store.activeSessionId = null;
    store.send('ic', 'x');
    fake.socket.emit.mockClear();

    store.useItem('pc:m_me', 0);

    expect(fake.socket.emit).not.toHaveBeenCalledWith(
      'item:use',
      expect.anything(),
      expect.anything(),
    );
  });
});

/**
 * 「开团后能不能改名册」的唯一判据（P1-8）。
 *
 * 这处缺陷的形状是**死循环**：开团后声明被一律禁用，而它推荐的「同步进当前会话」
 * 只渲染在「已声明 PC」的**行**里 —— 没声明就没有行，没有行就没有那个按钮。
 * 而**服务端本来就允许**开团后声明（`PUT/DELETE /rooms/:id/pcs/:memberId` 都没有
 * `sessionActive` 检查）⇒ 是 UI 单方面否决了服务端已有的能力。
 *
 * 判据收窄到**成员**粒度：放行「还没进当前会话」的人（中途加入者），
 * 拦住「已在会话里」的人（名册改动只会造成名册/状态板脱节 = 静默无效）。
 */
describe('rosterEditBlockReason：开团后的名册粒度（P1-8）', () => {
  it('未开团：一律允许（开团那一刻才装配，改了就随开团进板）', async () => {
    const { rosterEditBlockReason } = await import('./session.js');
    expect(rosterEditBlockReason({ sessionActive: false, alreadyOnBoard: false })).toBeNull();
    expect(rosterEditBlockReason({ sessionActive: false, alreadyOnBoard: true })).toBeNull();
  });

  it('开团 + **还没进当前会话**（中途加入者）：允许 —— 这一条就是那处死循环的解药', async () => {
    const { rosterEditBlockReason } = await import('./session.js');
    expect(rosterEditBlockReason({ sessionActive: true, alreadyOnBoard: false })).toBeNull();
  });

  it('开团 + 已在会话里：禁用，且原因必须同时给出**两条真正能走的路**', async () => {
    const { rosterEditBlockReason } = await import('./session.js');
    const reason = rosterEditBlockReason({ sessionActive: true, alreadyOnBoard: true });
    expect(reason).not.toBeNull();
    // 换卡的路、改数值的路都要在——只说「不允许」等于又留一个死胡同
    expect(reason).toContain('重开团');
    expect(reason).toContain('状态板');
  });

  it('说明文案：未开团为空；开团后必须**逐字**提到「同步进当前会话」（与按钮名一致）', async () => {
    const { rosterEditInfoText } = await import('./session.js');
    expect(rosterEditInfoText(false)).toBe('');
    const text = rosterEditInfoText(true);
    expect(text).toContain('同步进当前会话');
    // 并且必须说清「只进名册、不进当前会话」——否则用户会以为声明后本场就生效了
    expect(text).toContain('名册');
    expect(text).toContain('不进当前会话');
  });
});
