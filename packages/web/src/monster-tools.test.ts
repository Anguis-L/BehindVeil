import { describe, expect, it } from 'vitest';
import { AddMonstersSchema, type Monster, type MonsterCard } from '@behindveil/shared';
import { ADMIN_TOKEN_HINT } from './admin-hint.js';
import {
  MONSTER_COUNT_MAX,
  MONSTER_COUNT_MIN,
  attackBonusLabel,
  buildAddMonstersPayload,
  clampMonsterCount,
  clearMonsters,
  crRank,
  failureMessage,
  fetchMonsterCards,
  filterMonsterCards,
  formatSpawnResult,
  hpLabel,
  monsterCardRows,
  monsterRosterRows,
  placeMonsters,
} from './monster-tools.js';

/**
 * 「放怪上桌」界面数据层（P0-3）。
 *
 * 只测「怎么排序、怎么筛、怎么拼请求、怎么把错误翻成人话」——
 * **不测任何规则计算**：实际 HP 由服务端按卡的 `hpExpr` 用 CSPRNG 掷，
 * 前端连 `hpExpr` 都不求值（只当展示字符串）。
 */

const card = (over: Partial<MonsterCard> = {}): MonsterCard => ({
  id: 'goblin',
  name: '地精',
  cr: '1/4',
  ac: 15,
  hpExpr: '2d6',
  attackBonus: 4,
  damageExpr: '1d6+2',
  createdAt: '2026-10-28T00:00:00.000Z',
  ...over,
});

const monster = (id: string, over: Partial<Monster> = {}): Monster => ({
  id,
  name: id,
  ac: 15,
  hp: { max: 7, current: 7 },
  attackBonus: 4,
  ...over,
});

describe('CR 排序', () => {
  it('把规则书的分数写法化成可比较的数值', () => {
    expect(crRank('0')).toBe(0);
    expect(crRank('1/8')).toBe(0.125);
    expect(crRank('1/4')).toBe(0.25);
    expect(crRank('1/2')).toBe(0.5);
    expect(crRank('1')).toBe(1);
    expect(crRank('5')).toBe(5);
  });

  it('没写 CR 或写坏了排在最后（Infinity），不混进 CR 0', () => {
    expect(crRank(undefined)).toBe(Number.POSITIVE_INFINITY);
    expect(crRank('')).toBe(Number.POSITIVE_INFINITY);
    expect(crRank('   ')).toBe(Number.POSITIVE_INFINITY);
    expect(crRank('CR1')).toBe(Number.POSITIVE_INFINITY);
    expect(crRank('1/0')).toBe(Number.POSITIVE_INFINITY);
    expect(crRank('abc')).toBe(Number.POSITIVE_INFINITY);
  });

  it('卡行按 CR 升序、同 CR 按中文名，未标 CR 的排最后', () => {
    const rows = monsterCardRows([
      card({ id: 'dragon', name: '青年绿龙', cr: '5' }),
      card({ id: 'goblin', name: '地精', cr: '1/4' }),
      card({ id: 'bugbear', name: '熊地精', cr: '1' }),
      card({ id: 'ogre', name: '食人魔', cr: '2' }),
      card({ id: 'blank', name: '没标 CR 的', cr: undefined }),
    ]);
    expect(rows.map((r) => r.id)).toEqual(['goblin', 'bugbear', 'ogre', 'dragon', 'blank']);
  });

  it('同一 CR 下按名字的数值顺序，不是字符串顺序', () => {
    const rows = monsterCardRows([
      card({ id: 'a', name: '地精 10', cr: '1' }),
      card({ id: 'b', name: '地精 2', cr: '1' }),
    ]);
    expect(rows.map((r) => r.name)).toEqual(['地精 2', '地精 10']);
  });
});

describe('卡行字段', () => {
  it('攻击加值带正负号，多重攻击与缺省攻击次数都正确', () => {
    const rows = monsterCardRows([
      card({ id: 'multi', name: '熊地精', attacksPerTurn: 2, attackBonus: -1 }),
      card({ id: 'single', name: '地精' }),
    ]);
    const multi = rows.find((r) => r.id === 'multi');
    const single = rows.find((r) => r.id === 'single');
    expect(multi?.attackLabel).toBe('-1');
    expect(multi?.multiattack).toBe(true);
    expect(multi?.attacksPerTurn).toBe(2);
    // 卡上没写 attacksPerTurn 时按 1（与 MonsterSchema 的缺省口径一致）
    expect(single?.attackLabel).toBe('+4');
    expect(single?.multiattack).toBe(false);
    expect(single?.attacksPerTurn).toBe(1);
  });

  it('伤害式缺失时给空串（界面显示「—」而不是 undefined）', () => {
    const row = monsterCardRows([card({ damageExpr: undefined })])[0];
    expect(row?.damageExpr).toBe('');
  });

  it('HP 骰式原样展示（前端不求值）', () => {
    const row = monsterCardRows([card({ hpExpr: '3d8+9' })])[0];
    expect(row?.hpExpr).toBe('3d8+9');
  });

  it('attackBonusLabel 覆盖 0 / 正 / 负', () => {
    expect(attackBonusLabel(0)).toBe('+0');
    expect(attackBonusLabel(3)).toBe('+3');
    expect(attackBonusLabel(-2)).toBe('-2');
  });
});

describe('卡库搜索', () => {
  const rows = monsterCardRows([
    card({ id: 'goblin', name: '地精', cr: '1/4' }),
    card({ id: 'bugbear', name: '熊地精', cr: '1' }),
    card({ id: 'young-green-dragon', name: '青年绿龙', cr: '8' }),
  ]);

  it('空关键词返回全部', () => {
    expect(filterMonsterCards(rows, '')).toHaveLength(3);
    expect(filterMonsterCards(rows, '   ')).toHaveLength(3);
  });

  it('按中文名匹配', () => {
    expect(filterMonsterCards(rows, '地精').map((r) => r.id)).toEqual(['goblin', 'bugbear']);
  });

  it('按 id 匹配（英文，大小写不敏感）', () => {
    expect(filterMonsterCards(rows, 'DRAGON').map((r) => r.id)).toEqual(['young-green-dragon']);
  });

  it('按 CR 匹配', () => {
    expect(filterMonsterCards(rows, '1/4').map((r) => r.id)).toEqual(['goblin']);
  });

  it('匹配不到返回空数组（界面据此显示「没有匹配的怪物卡」）', () => {
    expect(filterMonsterCards(rows, '眼魔')).toEqual([]);
  });
});

describe('数量边界（1–12）', () => {
  it('clampMonsterCount 夹到区间内并取整', () => {
    expect(clampMonsterCount(0)).toBe(MONSTER_COUNT_MIN);
    expect(clampMonsterCount(1)).toBe(1);
    expect(clampMonsterCount(12)).toBe(MONSTER_COUNT_MAX);
    expect(clampMonsterCount(13)).toBe(MONSTER_COUNT_MAX);
    expect(clampMonsterCount(-5)).toBe(MONSTER_COUNT_MIN);
    expect(clampMonsterCount(99)).toBe(MONSTER_COUNT_MAX);
    expect(clampMonsterCount(3.7)).toBe(3);
    expect(clampMonsterCount(Number.NaN)).toBe(MONSTER_COUNT_MIN);
  });

  it('没选卡时给出可读理由', () => {
    const built = buildAddMonstersPayload('  ', 3);
    expect(built.ok).toBe(false);
    expect(built.ok === false && built.message).toBe('先选一张怪物卡');
  });

  it('数量越界与非整数各自有中文理由', () => {
    expect(buildAddMonstersPayload('goblin', 0)).toEqual({ ok: false, message: '数量至少 1 只' });
    expect(buildAddMonstersPayload('goblin', 13)).toEqual({
      ok: false,
      message: '一次最多放 12 只',
    });
    expect(buildAddMonstersPayload('goblin', 2.5)).toEqual({ ok: false, message: '数量要填整数' });
    expect(buildAddMonstersPayload('goblin', Number.NaN)).toEqual({
      ok: false,
      message: '数量要填整数',
    });
  });

  it('构造出的请求体只含 cardId 与 count——客户端没有血量字段可传', () => {
    const built = buildAddMonstersPayload('  goblin  ', 3);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.payload).toEqual({ cardId: 'goblin', count: 3 });
      expect(Object.keys(built.payload).sort()).toEqual(['cardId', 'count']);
    }
  });

  it('构造结果能通过服务端同一份 schema（端点值也不例外）', () => {
    for (const count of [MONSTER_COUNT_MIN, 6, MONSTER_COUNT_MAX]) {
      const built = buildAddMonstersPayload('goblin', count);
      expect(built.ok).toBe(true);
      if (built.ok) expect(AddMonstersSchema.safeParse(built.payload).success).toBe(true);
    }
  });
});

describe('放桌结果行', () => {
  it('带卡名时写成「放了 N 只卡名：…」，HP 用服务端掷出的实数', () => {
    const added = [
      monster('goblin-1', { name: '地精 1', hp: { max: 7, current: 7 } }),
      monster('goblin-2', { name: '地精 2', hp: { max: 8, current: 8 } }),
      monster('goblin-3', { name: '地精 3', hp: { max: 6, current: 6 } }),
    ];
    expect(formatSpawnResult(added, '地精')).toBe(
      '放了 3 只地精：地精 1 HP 7、地精 2 HP 8、地精 3 HP 6',
    );
  });

  it('没有卡名时只说几只', () => {
    expect(formatSpawnResult([monster('m-1', { hp: { max: 5, current: 5 } })])).toBe(
      '放了 1 只：m-1 HP 5',
    );
  });

  it('空数组给可读一行，不返回空串', () => {
    expect(formatSpawnResult([])).toBe('没有怪物被放上桌');
  });

  it('掉血后的实例按当前 HP 展示（不回显最大值）', () => {
    expect(formatSpawnResult([monster('goblin-1', { hp: { max: 7, current: 2 } })], '地精')).toBe(
      '放了 1 只地精：goblin-1 HP 2',
    );
  });
});

describe('场上怪物清单', () => {
  const roster = monsterRosterRows({
    'goblin-2': monster('goblin-2', { name: '地精 2', hp: { max: 7, current: 7 } }),
    'goblin-1': monster('goblin-1', { name: '地精 1', hp: { max: 7, current: 3 } }),
    'goblin-10': monster('goblin-10', { name: '地精 10', hp: { max: 7, current: 0 } }),
  });

  it('按名字里的序号自然排序（地精 2 在地精 10 之前）', () => {
    expect(roster.map((r) => r.name)).toEqual(['地精 1', '地精 2', '地精 10']);
  });

  it('满血 / 受伤 / 已倒下三种状态，掉血的标 hurt', () => {
    const one = roster.find((r) => r.name === '地精 1');
    const two = roster.find((r) => r.name === '地精 2');
    const ten = roster.find((r) => r.name === '地精 10');
    expect(one?.status).toBe('受伤');
    expect(one?.hurt).toBe(true);
    expect(two?.status).toBe('满血');
    expect(two?.hurt).toBe(false);
    expect(ten?.status).toBe('已倒下');
    expect(ten?.hurt).toBe(true);
  });

  it('读数与 HP 标签', () => {
    const one = roster.find((r) => r.name === '地精 1');
    expect(one?.hpCurrent).toBe(3);
    expect(one?.hpMax).toBe(7);
    expect(one?.ac).toBe(15);
    expect(one && hpLabel(one)).toBe('3/7');
  });

  it('状态板还没有怪物（undefined / null / 空表）时给空清单，不抛错', () => {
    expect(monsterRosterRows(undefined)).toEqual([]);
    expect(monsterRosterRows(null)).toEqual([]);
    expect(monsterRosterRows({})).toEqual([]);
  });
});

describe('失败消息', () => {
  /**
   * 401 一律翻译成填令牌的提示。
   *
   * 以前这里还有一条「与 `session.ts` 的 `ADMIN_TOKEN_HINT` **逐字相同**」的断言——
   * 那是把「两处真源」制度化（M25 / P2-15 已收敛）。现在**只有一处定义**
   * （`admin-hint.ts`），「一致」是编译期事实，不再需要运行期断言。
   * 「全仓只有一处定义」由 `tests/admin-gate.test.ts` 的守卫钉住。
   */
  it('401 一律翻译成填令牌的提示', () => {
    expect(failureMessage(401, null)).toBe('需要管理令牌，请在 KP 控制台填写');
    expect(ADMIN_TOKEN_HINT).toBe('需要管理令牌，请在 KP 控制台填写');
  });

  it('优先用服务端给的 message', () => {
    expect(failureMessage(400, { code: 'E-MON-01', message: '尚未开团，没有可写入的状态板' })).toBe(
      '尚未开团，没有可写入的状态板',
    );
  });

  it('非 JSON 错误体或空 message 退回状态码文案', () => {
    expect(failureMessage(500, 'boom')).toBe('请求失败（500）');
    expect(failureMessage(404, { message: '' })).toBe('请求失败（404）');
    expect(failureMessage(409, null)).toBe('请求失败（409）');
  });
});

describe('HTTP 调用', () => {
  interface Seen {
    url: string;
    method: string;
    body: string | undefined;
    headers: Record<string, string>;
  }

  function captureFetch(payload: unknown, status = 200): { impl: typeof fetch; seen: Seen[] } {
    const seen: Seen[] = [];
    const impl = (async (url: string, init: RequestInit = {}) => {
      seen.push({
        url: String(url),
        method: String(init.method ?? 'GET'),
        body: init.body === undefined ? undefined : String(init.body),
        headers: (init.headers ?? {}) as Record<string, string>,
      });
      // 204 是 null-body 状态码，Response 不允许带正文（带了会抛 TypeError）
      const body =
        status === 204 || status === 205
          ? null
          : typeof payload === 'string'
            ? payload
            : JSON.stringify(payload);
      return new Response(body, {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    return { impl, seen };
  }

  it('拉卡库：GET /monster-cards，带管理令牌头', async () => {
    const { impl, seen } = captureFetch([card()]);
    const res = await fetchMonsterCards({ adminToken: 'tok', fetchImpl: impl });
    expect(res.ok).toBe(true);
    expect(res.data?.[0]?.id).toBe('goblin');
    expect(seen[0]?.url).toBe('/monster-cards');
    expect(seen[0]?.method).toBe('GET');
    expect(seen[0]?.headers['X-Admin-Token']).toBe('tok');
  });

  it('拉卡库：没填令牌时不带 X-Admin-Token（服务端未设门禁时照常放行）', async () => {
    const { impl, seen } = captureFetch([]);
    const res = await fetchMonsterCards({ adminToken: '', fetchImpl: impl });
    expect(res.ok).toBe(true);
    expect(seen[0]?.headers['X-Admin-Token']).toBeUndefined();
  });

  it('拉卡库 401：给填令牌的提示，而不是裸的状态码', async () => {
    const { impl } = captureFetch(
      { code: 'E-MON-01', message: '管理面需要 X-Admin-Token 令牌' },
      401,
    );
    const res = await fetchMonsterCards({ adminToken: '', fetchImpl: impl });
    expect(res.ok).toBe(false);
    expect(res.message).toBe(ADMIN_TOKEN_HINT);
  });

  it('放桌：POST /rooms/:id/monsters，body 只有 cardId 与 count（没有血量）', async () => {
    const { impl, seen } = captureFetch({ added: [monster('goblin-1')], stateBoard: {} }, 201);
    const built = buildAddMonstersPayload('goblin', 3);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const res = await placeMonsters('room-1', built.payload, { adminToken: '', fetchImpl: impl });
    expect(res.ok).toBe(true);
    expect(res.data?.added).toHaveLength(1);
    expect(seen[0]?.url).toBe('/rooms/room-1/monsters');
    expect(seen[0]?.method).toBe('POST');
    expect(JSON.parse(String(seen[0]?.body))).toEqual({ cardId: 'goblin', count: 3 });
    // 有请求体才声明 Content-Type
    expect(seen[0]?.headers['Content-Type']).toBe('application/json');
  });

  it('清场：无请求体时**不带** Content-Type（否则 Fastify 直接拒掉空 body）', async () => {
    // 病史：DELETE 无 body 却带 Content-Type: application/json 时，
    // Fastify 回 FST_ERR_CTP_EMPTY_JSON_BODY ——「Body cannot be empty when
    // content-type is set to 'application/json'」，界面上表现为点了清场没反应。
    const { impl, seen } = captureFetch('', 204);
    await clearMonsters('room-1', { adminToken: 'tok', fetchImpl: impl });
    expect(seen[0]?.method).toBe('DELETE');
    expect(seen[0]?.body).toBeUndefined();
    expect(seen[0]?.headers['Content-Type']).toBeUndefined();
    expect(seen[0]?.headers['X-Admin-Token']).toBe('tok');
  });

  it('拉卡库：GET 同样不带 Content-Type', async () => {
    const { impl, seen } = captureFetch([]);
    await fetchMonsterCards({ adminToken: '', fetchImpl: impl });
    expect(seen[0]?.headers['Content-Type']).toBeUndefined();
  });

  it('放桌：roomId 走 URL 编码', async () => {
    const { impl, seen } = captureFetch({ added: [], stateBoard: {} }, 201);
    await placeMonsters(
      'room/../x',
      { cardId: 'goblin', count: 1 },
      {
        adminToken: '',
        fetchImpl: impl,
      },
    );
    expect(seen[0]?.url).toBe('/rooms/room%2F..%2Fx/monsters');
  });

  it('放桌失败：用服务端的 message（例如尚未开团）', async () => {
    const { impl } = captureFetch(
      { code: 'E-ROOM-01', message: '尚未开团，没有可写入的状态板' },
      400,
    );
    const res = await placeMonsters(
      'room-1',
      { cardId: 'goblin', count: 1 },
      {
        adminToken: '',
        fetchImpl: impl,
      },
    );
    expect(res.ok).toBe(false);
    expect(res.message).toBe('尚未开团，没有可写入的状态板');
  });

  it('清场：DELETE，204 无正文也算成功', async () => {
    const { impl, seen } = captureFetch('', 204);
    const res = await clearMonsters('room-1', { adminToken: '', fetchImpl: impl });
    expect(res.ok).toBe(true);
    expect(res.data).toBeNull();
    expect(seen[0]?.url).toBe('/rooms/room-1/monsters');
    expect(seen[0]?.method).toBe('DELETE');
  });

  it('清场 401：同样翻译成填令牌的提示', async () => {
    const { impl } = captureFetch({ message: '管理面需要 X-Admin-Token 令牌' }, 401);
    const res = await clearMonsters('room-1', { adminToken: '', fetchImpl: impl });
    expect(res.ok).toBe(false);
    expect(res.message).toBe(ADMIN_TOKEN_HINT);
  });

  it('网络异常转成人话，不抛出去', async () => {
    const impl = (async () => {
      throw new Error('Failed to fetch');
    }) as unknown as typeof fetch;
    const res = await fetchMonsterCards({ adminToken: '', fetchImpl: impl });
    expect(res.ok).toBe(false);
    expect(res.message).toBe('Failed to fetch');
  });
});
