import { describe, expect, it } from 'vitest';
import { ADMIN_TOKEN_HINT } from './admin-hint.js';
import { fetchModuleNarrative, fetchRoomNarrative } from './narrative-tools.js';

/**
 * 叙事进度取数层（J6 / task-58）。
 *
 * 只测「路径怎么拼、回包怎么解析、失败怎么翻成人话」——**请求头与 401 翻译是
 * `http.ts` 的唯一实现**，那部分由它自己的用例覆盖（这里再测一遍就等于默许第二份实现）。
 *
 * 也**不测可见性**：剧透裁剪在服务端做，由 `tests/http/narrative-routes.test.ts`
 * 对真实响应体断言。
 */

interface Call {
  url: string;
  method: string;
}

/** 造一个只回一次的假 fetch，并把调用记下来 */
function fakeFetch(reply: { status: number; body: string }, calls: Call[]): typeof fetch {
  return (async (input: string, init?: RequestInit) => {
    calls.push({ url: String(input), method: String(init?.method ?? 'GET') });
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      text: async () => reply.body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

const ROOM_PAYLOAD = {
  sessionId: 's_1',
  moduleId: 'lost-mine-of-phandelver-5e',
  progress: { actId: 'act-1', beatId: 'b-ambush', visited: [], updatedBy: 'kp' },
  acts: [{ id: 'act-1', title: '第一幕·地精之箭' }],
  beats: [{ id: 'b-ambush', actId: 'act-1', title: '路上的死马与四只地精' }],
};

describe('fetchRoomNarrative（公开接口）', () => {
  it('GET /rooms/:id/narrative，带回进度与标题树', async () => {
    const calls: Call[] = [];
    const res = await fetchRoomNarrative('r1', {
      adminToken: '',
      fetchImpl: fakeFetch({ status: 200, body: JSON.stringify(ROOM_PAYLOAD) }, calls),
    });
    expect(res.ok).toBe(true);
    const data = res.data;
    expect(data?.moduleId).toBe('lost-mine-of-phandelver-5e');
    expect(data?.progress?.beatId).toBe('b-ambush');
    expect(data?.beats).toHaveLength(1);
    expect(calls).toEqual([{ url: '/rooms/r1/narrative', method: 'GET' }]);
  });

  it('房间 id 会被转义（别把 / 或空格拼进路径）', async () => {
    const calls: Call[] = [];
    await fetchRoomNarrative('a b/c', {
      adminToken: '',
      fetchImpl: fakeFetch({ status: 200, body: JSON.stringify(ROOM_PAYLOAD) }, calls),
    });
    expect(calls[0]?.url).toBe('/rooms/a%20b%2Fc/narrative');
  });

  it('404 用服务端 message', async () => {
    const res = await fetchRoomNarrative('nope', {
      adminToken: '',
      fetchImpl: fakeFetch(
        { status: 404, body: JSON.stringify({ code: 'E-ROOM-01', message: '房间不存在' }) },
        [],
      ),
    });
    expect(res.ok).toBe(false);
    expect(res.message).toBe('房间不存在');
  });

  it('错误体不是 JSON：退回状态码文案，不抛异常', async () => {
    const res = await fetchRoomNarrative('r1', {
      adminToken: '',
      fetchImpl: fakeFetch({ status: 500, body: '<html>boom</html>' }, []),
    });
    expect(res.ok).toBe(false);
    expect(res.message).toBe('请求失败（500）');
  });

  it('网络异常：翻成 message，不抛', async () => {
    const res = await fetchRoomNarrative('r1', {
      adminToken: '',
      fetchImpl: (async () => {
        throw new Error('断网了');
      }) as unknown as typeof fetch,
    });
    expect(res.ok).toBe(false);
    expect(res.message).toBe('断网了');
  });
});

describe('fetchModuleNarrative（管理面，KP 侧）', () => {
  const DETAIL = {
    moduleId: 'lost-mine-of-phandelver-5e',
    duties: ['每幕至少推进一个节点'],
    acts: [{ id: 'act-1', title: '第一幕·地精之箭', goal: '救出西尔达' }],
    beats: [
      {
        id: 'b-ambush',
        actId: 'act-1',
        title: '路上的死马与四只地精',
        goal: '让玩家发现伏击现场',
        checkHints: ['被动感知与地精的隐匿总值比较'],
      },
    ],
  };

  it('GET /modules/:id/narrative，解析出全量节点树', async () => {
    const calls: Call[] = [];
    const res = await fetchModuleNarrative('m1', {
      adminToken: 'tk',
      fetchImpl: fakeFetch({ status: 200, body: JSON.stringify(DETAIL) }, calls),
    });
    expect(res.ok).toBe(true);
    expect(calls).toEqual([{ url: '/modules/m1/narrative', method: 'GET' }]);
    expect(res.data?.beats[0]?.checkHints?.[0]).toContain('被动感知');
  });

  it('401 翻成「去 KP 控制台填令牌」（文案来自 admin-hint 的唯一实现）', async () => {
    const res = await fetchModuleNarrative('m1', {
      adminToken: '',
      fetchImpl: fakeFetch({ status: 401, body: '{}' }, []),
    });
    expect(res.ok).toBe(false);
    expect(res.message).toBe(ADMIN_TOKEN_HINT);
    expect(res.message).toContain('管理令牌');
  });
});
