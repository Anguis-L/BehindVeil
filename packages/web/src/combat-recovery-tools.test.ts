import { describe, expect, it } from 'vitest';
import {
  buildFallPayload,
  clampFallFeet,
  FALL_FEET_MAX,
  FALL_FEET_MIN,
  fallAvailability,
  fallFailureText,
  fetchFall,
  fetchRecoverStable,
  formatFallResult,
  formatStableRecoveryResult,
  stableRecoveryAvailability,
  stableRecoveryFailureText,
  type FallResponse,
  type StableRecoveryResponse,
} from './combat-recovery-tools.js';

/**
 * 「稳定恢复」与「坠落伤害」的数据层（P1-9）。
 *
 * 这层决定「界面给不给点 / 点了发什么 / 回来的数字怎么排版」——
 * 判据错了要么玩家点不动按钮，要么界面显示的与服务端算的不是一回事。
 * 每条分支都钉住。
 */

/** 0 血 + 伤势稳定的 5e 卡（可点） */
const STABLE_5E = {
  rulebook: 'dnd5e',
  hp: { max: 10, current: 0 },
  deathSaves: { successes: 3, failures: 1, stable: true, dead: false },
};

describe('stableRecoveryAvailability（可见性判定）', () => {
  it('0 血 + stable + 未死 ⇒ 可点', () => {
    const view = stableRecoveryAvailability(STABLE_5E);
    expect(view.enabled).toBe(true);
    expect(view.reason).toBe('');
  });

  it('生命值不是 0 ⇒ 不可点，且原因与别的原因不同', () => {
    const view = stableRecoveryAvailability({
      ...STABLE_5E,
      hp: { max: 10, current: 7 },
    });
    expect(view.enabled).toBe(false);
    expect(view.reason).toBe('角色生命值不是 0');
  });

  it('已死亡 ⇒ 不可点（原因说「已经死亡」，不是「伤势尚未稳定」）', () => {
    const view = stableRecoveryAvailability({
      ...STABLE_5E,
      deathSaves: { successes: 1, failures: 3, stable: false, dead: true },
    });
    expect(view.enabled).toBe(false);
    expect(view.reason).toBe('角色已经死亡');
  });

  it('伤势尚未稳定 ⇒ 不可点', () => {
    const view = stableRecoveryAvailability({
      ...STABLE_5E,
      deathSaves: { successes: 1, failures: 1, stable: false, dead: false },
    });
    expect(view.enabled).toBe(false);
    expect(view.reason).toBe('伤势尚未稳定');
  });

  it('没有 deathSaves 记录 ⇒ 不可点（不是「可点但回包被拒」）', () => {
    const view = stableRecoveryAvailability({ rulebook: 'dnd5e', hp: { max: 10, current: 0 } });
    expect(view.enabled).toBe(false);
    expect(view.reason).toBe('伤势尚未稳定');
  });

  it('非 5e 卡 ⇒ 不可点（只有 5e 角色卡适用稳定恢复）', () => {
    const view = stableRecoveryAvailability({
      rulebook: 'coc7',
      hp: { max: 10, current: 0 },
      deathSaves: { successes: 3, failures: 0, stable: true, dead: false },
    });
    expect(view.enabled).toBe(false);
    expect(view.reason).toBe('只有 5e 角色卡适用稳定恢复');
  });

  it('判定顺序与服务端一致：血量先于死亡（服务端 combat-recovery.ts 就是这个顺序）', () => {
    // 服务端 400 分支的顺序是：规则书 → 生命值 → 是否死亡 → 是否稳定。
    // 前端跟着走：血量非 0 时**先**说「生命值不是 0」，哪怕这个角色也已经死了——
    // 服务端会先被生命值那条拦下，前端说别的等于给了一个不同的理由。
    const view = stableRecoveryAvailability({
      rulebook: 'dnd5e',
      hp: { max: 10, current: 3 },
      deathSaves: { successes: 0, failures: 3, stable: false, dead: true },
    });
    expect(view.enabled).toBe(false);
    expect(view.reason).toBe('角色生命值不是 0');
  });

  it('死亡先于「伤势尚未稳定」：已死 + 0 血 ⇒ 说「已经死亡」', () => {
    const view = stableRecoveryAvailability({
      rulebook: 'dnd5e',
      hp: { max: 10, current: 0 },
      deathSaves: { successes: 0, failures: 3, stable: false, dead: true },
    });
    expect(view.enabled).toBe(false);
    expect(view.reason).toBe('角色已经死亡');
  });
});

describe('formatStableRecoveryResult（回包文案）', () => {
  it('念出恢复点数与经过的小时数', () => {
    const resp: StableRecoveryResponse = { ok: true, hours: 3, hp: 1 };
    expect(formatStableRecoveryResult(resp, '布伦娜')).toBe('布伦娜恢复 1 点生命值（经过 3 小时）');
  });

  it('没给名字时主语是「角色」', () => {
    const resp: StableRecoveryResponse = { ok: true, hours: 1, hp: 1 };
    expect(formatStableRecoveryResult(resp)).toBe('角色恢复 1 点生命值（经过 1 小时）');
  });

  it('失败：服务端 message 优先，没有才用兜底', () => {
    expect(stableRecoveryFailureText('角色伤势尚未稳定，不能进行稳定恢复')).toBe(
      '角色伤势尚未稳定，不能进行稳定恢复',
    );
    expect(stableRecoveryFailureText(undefined)).toBe('稳定恢复失败');
    expect(stableRecoveryFailureText('  ')).toBe('稳定恢复失败');
  });
});

describe('fallAvailability（可见性判定）', () => {
  it('PC 令牌 + 5e 卡 ⇒ 可点', () => {
    const view = fallAvailability({ tokenId: 'pc:m1', rulebook: 'dnd5e', label: '布伦娜' });
    expect(view.enabled).toBe(true);
    expect(view.reason).toBe('');
  });

  it('怪物令牌 ⇒ 可点（怪物没有角色卡，规则书一项缺省即可）', () => {
    const view = fallAvailability({ tokenId: 'mon:goblin-1', label: '地精 1' });
    expect(view.enabled).toBe(true);
  });

  it('没选令牌 ⇒ 不可点', () => {
    expect(fallAvailability(null).enabled).toBe(false);
    expect(fallAvailability(undefined).enabled).toBe(false);
    expect(fallAvailability({ tokenId: '  ', label: '' }).enabled).toBe(false);
  });

  it('PC 不是 5e 卡 ⇒ 不可点（只有 5e 角色卡适用坠落伤害）', () => {
    const view = fallAvailability({ tokenId: 'pc:m1', rulebook: 'coc7', label: '调查员' });
    expect(view.enabled).toBe(false);
    expect(view.reason).toBe('只有 5e 角色卡适用坠落伤害');
  });

  it('令牌格式不对（缺 pc:/mon: 前缀）⇒ 不可点', () => {
    const view = fallAvailability({ tokenId: 'goblin-1', label: '地精' });
    expect(view.enabled).toBe(false);
    expect(view.reason).toBe('令牌格式不对（应为 pc:<角色> 或 mon:<怪物>）');
  });

  it('**不预判**「这次会不会受伤/倒地」——那归服务端判', () => {
    // 0 尺在服务端是「不足 10 尺 ⇒ 无伤害也不倒地」，但前端**不**因此把按钮灰掉：
    // 灰掉 = 前端复制了一份规则（迟早与服务端漂）。
    const view = fallAvailability({ tokenId: 'pc:m1', rulebook: 'dnd5e', label: '布伦娜' });
    expect(view.enabled).toBe(true);
  });
});

describe('buildFallPayload（feet 取值边界）', () => {
  it('正常整数：原样送出', () => {
    const built = buildFallPayload('pc:m1', 20);
    expect(built.ok).toBe(true);
    if (built.ok) expect(built.payload).toEqual({ tokenId: 'pc:m1', feet: 20 });
  });

  it('负数 ⇒ **拒绝**（不静默夹成 0：夹了 Host 会以为「不足 10 尺」是规则生效）', () => {
    const built = buildFallPayload('pc:m1', -5);
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.message).toBe('落差不能是负数');
  });

  it('非整数 ⇒ 拒绝（服务端 schema 要 int）', () => {
    const built = buildFallPayload('pc:m1', 12.5);
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.message).toBe('落差要填整数（尺）');
  });

  it('非数字 ⇒ 拒绝', () => {
    const built = buildFallPayload('pc:m1', '很高');
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.message).toBe('落差要填一个数字（尺）');
  });

  it('空串 ⇒ 拒绝', () => {
    const built = buildFallPayload('pc:m1', '');
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.message).toBe('落差要填一个数字（尺）');
  });

  it('超出上限 ⇒ 拒绝（与服务端 max(500) 对齐）', () => {
    const built = buildFallPayload('pc:m1', FALL_FEET_MAX + 1);
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.message).toBe(`落差最多 ${FALL_FEET_MAX} 尺`);
  });

  it('没选令牌 ⇒ 拒绝', () => {
    const built = buildFallPayload('  ', 10);
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.message).toBe('先选一个令牌（角色或怪物）');
  });

  it('0 尺是合法输入（服务端会回「不足 10 尺」，前端不预判）', () => {
    const built = buildFallPayload('pc:m1', FALL_FEET_MIN);
    expect(built.ok).toBe(true);
    if (built.ok) expect(built.payload.feet).toBe(0);
  });
});

describe('clampFallFeet（输入框手感：失焦时夹回）', () => {
  it('负数夹到下界', () => {
    expect(clampFallFeet(-3)).toBe(FALL_FEET_MIN);
  });

  it('小数向下取整', () => {
    expect(clampFallFeet(12.7)).toBe(12);
  });

  it('超出上限夹到上界', () => {
    expect(clampFallFeet(9999)).toBe(FALL_FEET_MAX);
  });

  it('非数字夹到下界', () => {
    expect(clampFallFeet('abc')).toBe(FALL_FEET_MIN);
  });
});

describe('formatFallResult（回包文案）', () => {
  it('正常：念出落差、骰式、伤害与倒地', () => {
    const resp: FallResponse = { ok: true, expr: '2d6', damage: 9, prone: true };
    expect(formatFallResult(resp, 20)).toBe('坠落 20 尺：2d6 → 造成 9 点伤害（并倒地）');
  });

  it('没倒地时不提倒地', () => {
    const resp: FallResponse = { ok: true, expr: '1d6', damage: 4, prone: false };
    expect(formatFallResult(resp, 10)).toBe('坠落 10 尺：1d6 → 造成 4 点伤害');
  });

  it('expr === null（服务端判「不足 10 尺」）⇒ 说不伤也不倒', () => {
    const resp: FallResponse = { ok: true, expr: null, damage: 0, prone: false };
    expect(formatFallResult(resp, 5)).toBe('不足 10 尺：没有伤害，也没有倒地');
  });

  it('失败：服务端 message 优先，没有才用兜底', () => {
    expect(fallFailureText('只有 5e 角色卡适用坠落伤害')).toBe('只有 5e 角色卡适用坠落伤害');
    expect(fallFailureText(undefined)).toBe('坠落结算失败');
  });
});

describe('HTTP 调用：走 http.ts 的统一落点', () => {
  /** 抓取一次请求的 URL / 方法 / 头 / body */
  function captureFetch(
    response: () => Response,
    seen: Array<Record<string, unknown>>,
  ): typeof fetch {
    return (async (url: string | URL, init?: RequestInit) => {
      seen.push({
        url: String(url),
        method: init?.method ?? 'GET',
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body === undefined ? undefined : String(init.body),
      });
      return response();
    }) as unknown as typeof fetch;
  }

  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('稳定恢复：POST 带 body、房间 id 进路径、令牌由 headers 带（不自己拼头）', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const res = await fetchRecoverStable('room 1', 'pc:m1', {
      adminToken: 'tok-1',
      fetchImpl: captureFetch(() => json({ ok: true, hours: 2, hp: 1 }), seen),
    });
    expect(res.ok).toBe(true);
    expect(res.data).toEqual({ ok: true, hours: 2, hp: 1 });
    expect(seen[0]!.url).toBe('/rooms/room%201/combat/recover-stable');
    expect(seen[0]!.method).toBe('POST');
    expect(seen[0]!.body).toBe('{"tokenId":"pc:m1"}');
    // 头由 http.ts 拼：body 在 ⇒ 有 Content-Type；令牌非空 ⇒ 有 X-Admin-Token
    expect((seen[0]!.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect((seen[0]!.headers as Record<string, string>)['X-Admin-Token']).toBe('tok-1');
  });

  it('坠落：POST 带 body（tokenId + feet）', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const res = await fetchFall(
      'r1',
      { tokenId: 'pc:m1', feet: 20 },
      {
        adminToken: '',
        fetchImpl: captureFetch(
          () => json({ ok: true, expr: '2d6', damage: 7, prone: true }),
          seen,
        ),
      },
    );
    expect(res.ok).toBe(true);
    expect(seen[0]!.url).toBe('/rooms/r1/combat/fall');
    expect(seen[0]!.body).toBe('{"tokenId":"pc:m1","feet":20}');
    // 空令牌 ⇒ 不带令牌头（自托管未设门禁时照常放行）
    expect((seen[0]!.headers as Record<string, string>)['X-Admin-Token']).toBeUndefined();
  });

  it('服务端 400 的 message 原样透出（失败文案统一在 http.ts 翻译）', async () => {
    const res = await fetchRecoverStable('r1', 'pc:m1', {
      adminToken: '',
      fetchImpl: captureFetch(
        () => json({ code: 'E-RULE-01', message: '角色伤势尚未稳定，不能进行稳定恢复' }, 400),
        [],
      ),
    });
    expect(res.ok).toBe(false);
    expect(res.message).toBe('角色伤势尚未稳定，不能进行稳定恢复');
  });
});
