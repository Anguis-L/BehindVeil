import { describe, expect, it } from 'vitest';
import { ADMIN_TOKEN_HINT } from './admin-hint.js';
import { adminRequestJson, adminRequestOrThrow } from './http.js';

/**
 * 管理面 HTTP 的唯一实现的**行为对拍**（M25 / P2-18）。
 *
 * 覆盖收敛前 7 份拷贝各自会走到的情形，逐条钉住「头 + 错误文案 + 返回形状」：
 * 无 body POST **不得**带 `Content-Type`（本会话为此栽过两次）、GET、
 * 401 / 409 / 500 / 非 JSON 错误体 / 网络异常。
 */
interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function captureFetch(response: () => Response, seen: Seen[]): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({
      url: String(url),
      method: init?.method ?? 'GET',
      headers,
      body: init?.body === undefined ? undefined : String(init.body),
    });
    return response();
  }) as unknown as typeof fetch;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('请求头：无 body 不带 Content-Type（本会话修过两次的缺陷）', () => {
  it('无 body POST / DELETE：**不带** Content-Type；有令牌则带令牌头', async () => {
    const seen: Seen[] = [];
    const deps = {
      adminToken: 'tok-1',
      fetchImpl: captureFetch(() => new Response(null, { status: 204 }), seen),
    };
    await adminRequestJson('/x', { method: 'POST' }, deps);
    await adminRequestJson('/y', { method: 'DELETE' }, deps);
    for (const call of seen) {
      expect(
        call.headers['Content-Type'],
        `${call.method} ${call.url} 不该带 Content-Type`,
      ).toBeUndefined();
      expect(call.headers['X-Admin-Token']).toBe('tok-1');
      expect(call.body).toBeUndefined();
    }
  });

  it('有 body POST：带 Content-Type，且 body 是 JSON 序列化结果', async () => {
    const seen: Seen[] = [];
    await adminRequestJson(
      '/x',
      { method: 'POST', body: { a: 1 } },
      { adminToken: '', fetchImpl: captureFetch(() => json({ ok: true }), seen) },
    );
    expect(seen[0]!.headers['Content-Type']).toBe('application/json');
    expect(seen[0]!.body).toBe('{"a":1}');
    // 空令牌 ⇒ 不带令牌头（自托管未设门禁时照常放行）
    expect(seen[0]!.headers['X-Admin-Token']).toBeUndefined();
  });

  it('GET：不带 Content-Type；默认方法就是 GET', async () => {
    const seen: Seen[] = [];
    await adminRequestJson(
      '/x',
      {},
      { adminToken: '', fetchImpl: captureFetch(() => json([]), seen) },
    );
    expect(seen[0]!.method).toBe('GET');
    expect(seen[0]!.headers['Content-Type']).toBeUndefined();
  });
});

describe('错误翻译：401 → 唯一文案；否则服务端 message 优先', () => {
  it('401 → 唯一文案（不带令牌 / 带错令牌都给人话，不露服务端术语）', async () => {
    for (const tokenHint of [undefined, '建房面板要填令牌哦']) {
      const res = await adminRequestJson('/x', tokenHint === undefined ? {} : { tokenHint }, {
        adminToken: '',
        fetchImpl: captureFetch(
          () => json({ code: 'E-ROOM-01', message: '管理面需要 X-Admin-Token 令牌' }, 401),
          [],
        ),
      });
      expect(res.ok).toBe(false);
      expect(res.message).toBe(tokenHint ?? ADMIN_TOKEN_HINT);
    }
  });

  it('409 / 500 → **服务端 message 优先**（别丢服务端术语）', async () => {
    for (const [status, message] of [
      [409, '状态板已被他人更新，请以最新版为准重试'],
      [500, '服务器内部错误：审计流水写入失败'],
    ] as const) {
      const res = await adminRequestJson(
        '/x',
        {},
        {
          adminToken: '',
          fetchImpl: captureFetch(() => json({ code: 'E-X', message }, status), []),
        },
      );
      expect(res, `status ${status}`).toMatchObject({ ok: false, message });
    }
  });

  it('服务端没给 message（或非 JSON 错误体）→ 统一回退 `请求失败（status）`', async () => {
    const noMessage = await adminRequestJson(
      '/x',
      {},
      { adminToken: '', fetchImpl: captureFetch(() => json({ code: 'E-X' }, 403), []) },
    );
    expect(noMessage.message).toBe('请求失败（403）');

    const notJson = await adminRequestJson(
      '/x',
      {},
      {
        adminToken: '',
        fetchImpl: captureFetch(() => new Response('<html>502</html>', { status: 502 }), []),
      },
    );
    expect(notJson.message).toBe('请求失败（502）');
  });

  it('网络异常 → 一句人话（不抛到调用方）', async () => {
    const res = await adminRequestJson(
      '/x',
      {},
      {
        adminToken: '',
        fetchImpl: (async () => {
          throw new Error('断网了');
        }) as unknown as typeof fetch,
      },
    );
    expect(res).toMatchObject({ ok: false, message: '断网了' });
  });

  it('成功：204 空体 → data 为 null；JSON 体 → 解析结果', async () => {
    const empty = await adminRequestJson(
      '/x',
      { method: 'DELETE' },
      {
        adminToken: '',
        fetchImpl: captureFetch(() => new Response(null, { status: 204 }), []),
      },
    );
    expect(empty).toMatchObject({ ok: true, data: null });
    const parsed = await adminRequestJson<{ a: number }>(
      '/x',
      {},
      {
        adminToken: '',
        fetchImpl: captureFetch(() => json({ a: 7 }), []),
      },
    );
    expect(parsed).toMatchObject({ ok: true, data: { a: 7 } });
  });
});

describe('薄包装：throw 版与不 throw 版**同源**（不是第二份实现）', () => {
  it('失败 → 抛出的 message 与 adminRequestJson 完全一致；成功 → 直接返回 data', async () => {
    const fail = () =>
      captureFetch(
        () => json({ code: 'E-ROOM-01', message: '管理面需要 X-Admin-Token 令牌' }, 401),
        [],
      );
    const thrown = await adminRequestOrThrow('/x', {}, { adminToken: '', fetchImpl: fail() }).catch(
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    expect(thrown).toBe(ADMIN_TOKEN_HINT);

    const ok = await adminRequestOrThrow<{ a: number }>(
      '/x',
      {},
      {
        adminToken: '',
        fetchImpl: captureFetch(() => json({ a: 3 }), []),
      },
    );
    expect(ok).toEqual({ a: 3 });
  });

  it('tokenHint 透传：建房面板可以说「去建房面板填」', async () => {
    const thrown = await adminRequestOrThrow(
      '/x',
      { tokenHint: '需要管理令牌，请在**建房面板**填写' },
      {
        adminToken: '',
        fetchImpl: captureFetch(() => json({ message: 'x' }, 401), []),
      },
    ).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    expect(thrown).toBe('需要管理令牌，请在**建房面板**填写');
  });
});
