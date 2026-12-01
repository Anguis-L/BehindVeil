import { describe, expect, it } from 'vitest';
import {
  LOAD_FROM_CARD_EFFECT_NOTE,
  SAVE_TO_CARD_EFFECT_NOTE,
  deletePcLibraryCard,
  fetchPcLibrary,
  loadCardToMember,
  loadFromCardBlockReason,
  loadFromCardBody,
  loadFromCardPath,
  mayDeletePcCard,
  mayUseMemberCard,
  memberIdOfToken,
  pcCardPath,
  pcCardsListPath,
  pcLibraryCards,
  saveMemberToCard,
  saveToCardBody,
  saveToCardPath,
  toPcLibraryCards,
  type PcLibraryCard,
} from './pc-card-library.js';
import { startingNumber } from './pc-cards.js';
import { ROSTER_EDIT_BLOCKED_MESSAGE } from '@behindveil/shared';

/**
 * 人物卡库面板（K4）的界面逻辑。
 *
 * 三条最容易踩的坑，各由一组用例钉住：
 * 1. **两本卡库**：`/cards`（社区卡）与 `/pc-cards`（人物卡）是**两本**——
 *    把社区卡的 id 喂给 `load-from-card` 会 404。列表必须来自 `/pc-cards`。
 * 2. **`pc:` 前缀**：令牌 id（`pc:alice`）≠ 成员 id（`alice`）——混用服务端报的是别的错。
 * 3. **排序**：复用既有 `sortPcCardsByStartingNumber`，不重写（编号 ①②③ 在前、无编号在后）。
 */

/** 人物卡库条目（`/pc-cards` 的形状：`{id,name,sheet,…}`，**没有** `kind` 字段） */
const pcCardEntry = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  sheet: { rulebook: 'dnd5e', playerName: name, hp: { max: 10, current: 10 } },
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...extra,
});

/** 社区卡库条目（`/cards` 的形状：**自带** `kind`） */
const communityCardEntry = (id: string, name: string, kind: 'pc' | 'kp') => ({
  id,
  name,
  spec: 'chara_card_v3' as const,
  rulebook: 'dnd5e' as const,
  kind,
  source: 'json' as const,
  updatedAt: '2026-11-01T00:00:00.000Z',
});

describe('卡库回包 → 界面视图（不认识就丢，不猜）', () => {
  it('人物卡库条目没有 kind 字段 → 由 sheet 推出「玩家卡」', () => {
    const views = toPcLibraryCards([pcCardEntry('alice-1', '爱丽丝')]);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ id: 'alice-1', name: '爱丽丝', kind: 'pc' });
    expect(views[0]?.rulebook).toBe('dnd5e');
  });

  it('社区卡库条目自带 kind → 照搬（kp 卡会被后面的过滤丢掉）', () => {
    const views = toPcLibraryCards([
      communityCardEntry('a.json', '玩家卡', 'pc'),
      communityCardEntry('b.json', 'KP 卡', 'kp'),
    ]);
    expect(views.map((v) => v.kind)).toEqual(['pc', 'kp']);
  });

  it('缺 id / 缺 name / 认不出 kind 的条目直接丢（不猜一个半吊子值）', () => {
    const views = toPcLibraryCards([
      { name: '没 id', sheet: {} },
      { id: 'no-name', sheet: {} },
      { id: 'unknown', name: '不知道是啥' },
      'not-an-object',
      null,
    ]);
    expect(views).toEqual([]);
  });

  it('回包不是数组 → 空列表（不抛）', () => {
    expect(toPcLibraryCards({ nope: true })).toEqual([]);
    expect(toPcLibraryCards(null)).toEqual([]);
  });
});

describe('列表过滤：只留 kind === "pc"（KP 卡不能当 PC）', () => {
  it('pc 留下、kp 丢掉', () => {
    const cards: PcLibraryCard[] = [
      { id: 'a', name: '玩家卡', kind: 'pc', rulebook: 'dnd5e', updatedAt: '' },
      { id: 'b', name: 'KP 卡', kind: 'kp', rulebook: null, updatedAt: '' },
    ];
    expect(pcLibraryCards(cards).map((c) => c.id)).toEqual(['a']);
  });

  it('过滤发生在排序之前（顺序不变，但只对玩家卡生效）', () => {
    const cards: PcLibraryCard[] = [
      { id: 'kp1', name: 'KP ①', kind: 'kp', rulebook: null, updatedAt: '' },
      { id: 'pc2', name: '起始角色 ②', kind: 'pc', rulebook: 'dnd5e', updatedAt: '' },
      { id: 'pc1', name: '起始角色 ①', kind: 'pc', rulebook: 'dnd5e', updatedAt: '' },
    ];
    const rows = pcLibraryCards(cards);
    expect(rows.map((c) => c.id)).toEqual(['pc1', 'pc2']);
  });
});

describe('排序：复用既有 sortPcCardsByStartingNumber（编号在前、无编号在后）', () => {
  it('①②③… 在前，无编号的排在后面', () => {
    const views = toPcLibraryCards([
      pcCardEntry('c', '验收示范：塔隆'),
      pcCardEntry('b', 'LMoP 起始角色 ②：矮人·牧师'),
      pcCardEntry('e', '阿尔德里克·铁誓'),
      pcCardEntry('a', 'LMoP 起始角色 ①：人类·战士'),
      pcCardEntry('d', 'LMoP 起始角色 ③：半身人·盗贼'),
    ]);
    const rows = pcLibraryCards(views);
    expect(rows.map((c) => c.name)).toEqual([
      'LMoP 起始角色 ①：人类·战士',
      'LMoP 起始角色 ②：矮人·牧师',
      'LMoP 起始角色 ③：半身人·盗贼',
      '验收示范：塔隆',
      '阿尔德里克·铁誓',
    ]);
    // 判据不是「调用了那个函数」，而是**顺序真的对**
    expect(rows.slice(0, 3).map((c) => startingNumber(c.name))).toEqual([1, 2, 3]);
  });

  it('与开局准备（SetupPanel → setupPcCards）对同一份回包给出同一个顺序', async () => {
    const { setupPcCards } = await import('./pc-cards.js');
    const payload = [
      pcCardEntry('c', '验收示范：塔隆'),
      pcCardEntry('b', 'LMoP 起始角色 ②：矮人·牧师'),
      pcCardEntry('a', 'LMoP 起始角色 ①：人类·战士'),
    ];
    const libraryOrder = pcLibraryCards(toPcLibraryCards(payload)).map((c) => c.name);
    const setupOrder = setupPcCards(
      payload.map((p) => ({
        id: p.id,
        name: p.name,
        spec: 'chara_card_v3' as const,
        rulebook: 'dnd5e' as const,
        kind: 'pc' as const,
        source: 'json' as const,
        updatedAt: '2026-11-01T00:00:00.000Z',
      })),
    ).map((c) => c.name);
    expect(libraryOrder).toEqual(setupOrder);
  });
});

describe('路径拼装：令牌 id ≠ 成员 id（pc: 前缀是令牌写法）', () => {
  it('memberIdOfToken 去掉 pc: 前缀', () => {
    expect(memberIdOfToken('pc:alice')).toBe('alice');
    expect(memberIdOfToken('alice')).toBe('alice');
  });

  it('save-to-card / load-from-card 的路径用**裸 memberId**', () => {
    expect(saveToCardPath('room-1', 'alice')).toBe('/rooms/room-1/pcs/alice/save-to-card');
    expect(loadFromCardPath('room-1', 'alice')).toBe('/rooms/room-1/pcs/alice/load-from-card');
  });

  it('传进来的若是 pc:令牌 id，也先归一成裸 memberId（不然服务端报的是别的错）', () => {
    expect(saveToCardPath('room-1', 'pc:alice')).toBe('/rooms/room-1/pcs/alice/save-to-card');
    expect(loadFromCardPath('room-1', 'pc:alice')).toBe('/rooms/room-1/pcs/alice/load-from-card');
  });

  it('房间 id 与卡 id 要转义（文件名可能带特殊字符）', () => {
    expect(loadFromCardPath('room 1', 'alice')).toBe('/rooms/room%201/pcs/alice/load-from-card');
    expect(pcCardPath('a b/c.json')).toBe('/pc-cards/a%20b%2Fc.json');
    expect(pcCardsListPath()).toBe('/pc-cards');
  });
});

describe('请求体', () => {
  it('存卡：空输入 → 空对象（不是 undefined：无 body 的 POST 会被服务端按「没 body」处理）', () => {
    expect(saveToCardBody({})).toEqual({});
  });

  it('存卡：卡名与 id 去掉首尾空白；空串不写（服务端缺省取角色名）', () => {
    expect(saveToCardBody({ name: '  老兵  ' })).toEqual({ name: '老兵' });
    expect(saveToCardBody({ name: '   ' })).toEqual({});
    expect(saveToCardBody({ id: ' 固定 id ' })).toEqual({ id: '固定 id' });
  });

  it('载入：cardId 原样带走（服务端 schema 要非空串）', () => {
    expect(loadFromCardBody('lmop-pregen-dwarf-cleric-soldier')).toEqual({
      cardId: 'lmop-pregen-dwarf-cleric-soldier',
    });
  });
});

describe('权限口径', () => {
  it('存卡/读卡是「针对成员」的操作 ⇒ 玩家对自己也能用；Host 能替别人用', () => {
    expect(mayUseMemberCard({ isSelf: true, canHost: false })).toBe(true);
    expect(mayUseMemberCard({ isSelf: false, canHost: true })).toBe(true);
    expect(mayUseMemberCard({ isSelf: false, canHost: false })).toBe(false);
  });

  it('删卡是「改卡库」⇒ 只有 Host', () => {
    expect(mayDeletePcCard({ canHost: true })).toBe(true);
    expect(mayDeletePcCard({ canHost: false })).toBe(false);
  });
});

describe('文案必须说清「什么时候生效」（别让玩家以为立刻生效）', () => {
  it('载入文案点明「开团前载入 / 已开团下次装配」与「本场已上板的角色不会变」', () => {
    expect(LOAD_FROM_CARD_EFFECT_NOTE).toContain('开团前载入');
    expect(LOAD_FROM_CARD_EFFECT_NOTE).toContain('下次装配');
    expect(LOAD_FROM_CARD_EFFECT_NOTE).toContain('不会变');
  });

  it('存卡文案点明「卡是模板、HP 按满值」', () => {
    expect(SAVE_TO_CARD_EFFECT_NOTE).toContain('模板');
    expect(SAVE_TO_CARD_EFFECT_NOTE).toContain('满值');
  });

  /**
   * 2026-11-05：`save-to-card` 改成读**当前会话的状态板**（升级/装备/物品只写在那儿）。
   *
   * ⇒ 文案**必须跟着改**：旧文案说「存的是名册里那份角色声明，不是状态板上的当前状态」，
   * 而服务端**已经反过来**了 ⇒ 文案与实现不符 = 又一次「界面说谎」。
   */
  it('存卡文案点明「存的是当前状态板上的角色」（不是开团时的旧声明）', () => {
    expect(SAVE_TO_CARD_EFFECT_NOTE).toContain('当前状态板');
    expect(SAVE_TO_CARD_EFFECT_NOTE).toContain('升级');
    // 旧文案那半句必须**不再**出现（它与服务端现在的行为相反）
    expect(SAVE_TO_CARD_EFFECT_NOTE).not.toContain('不是状态板上的当前状态');
  });

  it('存卡文案点明「会话态不进卡」（当前 HP 拉满、临时生命/死亡豁免清空）', () => {
    expect(SAVE_TO_CARD_EFFECT_NOTE).toContain('临时生命');
    expect(SAVE_TO_CARD_EFFECT_NOTE).toContain('死亡豁免');
  });
});

/**
 * 「载入」按钮的禁用判据（2026-11-05）。
 *
 * 服务端 `load-from-card` 现在对「已开团 + 该成员已在当前会话板上」回 **409**
 * ——因为那种载入**本场不会生效**（名册与状态板是两层，状态板只在开团那一刻装配一次）。
 *
 * ⇒ 界面必须**同口径**：否则要么按钮可点而点了报错，
 * 要么界面说「可以载入」而实际不生效（**静默无效**）。
 *
 * **判据不重写**：这里断言的是「与共享层那个唯一判据**一致**」，
 * 而不是把规则抄一份（抄一份必然漂）。
 */
describe('载入按钮的禁用判据（与服务端同一判据）', () => {
  it('未开团 → 放行（开团那一刻一并装配）', () => {
    expect(loadFromCardBlockReason({ sessionActive: false, alreadyOnBoard: false })).toBeNull();
    expect(loadFromCardBlockReason({ sessionActive: false, alreadyOnBoard: true })).toBeNull();
  });

  it('开团后、该成员还没进会话 → 放行（中途加入者那条路不能被关掉）', () => {
    expect(loadFromCardBlockReason({ sessionActive: true, alreadyOnBoard: false })).toBeNull();
  });

  it('开团后、该成员已在板上 → 禁用，且理由与服务端 409 **同一句**', () => {
    const reason = loadFromCardBlockReason({ sessionActive: true, alreadyOnBoard: true });
    expect(reason).toBe(ROSTER_EDIT_BLOCKED_MESSAGE);
    // 那句话必须说清「该走哪条路」，只说「不允许」等于又留一个死胡同
    expect(reason).toContain('重开团');
    expect(reason).toContain('状态板');
  });
});

describe('HTTP 走唯一落点（http.ts），路径与 body 都对', () => {
  interface Seen {
    url: string;
    method: string;
    body: string | undefined;
    headers: Record<string, string>;
  }

  function capture(
    payload: unknown,
    status = 200,
  ): {
    seen: Seen[];
    fetchImpl: typeof fetch;
  } {
    const seen: Seen[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      seen.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: init?.body === undefined ? undefined : String(init.body),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      // 204 是「无正文」状态：Response 构造器不许给它带 body（真服务端也是空体）
      if (status === 204) return new Response(null, { status });
      return new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    return { seen, fetchImpl };
  }

  it('拉卡库：GET /pc-cards，回包已过滤+排序', async () => {
    const { seen, fetchImpl } = capture([
      pcCardEntry('b', '起始角色 ②'),
      communityCardEntry('k.json', 'KP 卡', 'kp'),
      pcCardEntry('a', '起始角色 ①'),
    ]);
    const res = await fetchPcLibrary({ adminToken: 'tok', fetchImpl });
    expect(seen[0]?.url).toBe('/pc-cards');
    expect(seen[0]?.method).toBe('GET');
    expect(res.ok).toBe(true);
    expect(res.data?.map((c) => c.name)).toEqual(['起始角色 ①', '起始角色 ②']);
  });

  it('存卡：POST …/save-to-card，带 body 与管理令牌', async () => {
    const { seen, fetchImpl } = capture({ id: 'x', name: '老兵' }, 201);
    const res = await saveMemberToCard('room-1', 'pc:alice', saveToCardBody({ name: '老兵' }), {
      adminToken: 'tok',
      fetchImpl,
    });
    expect(seen[0]?.url).toBe('/rooms/room-1/pcs/alice/save-to-card');
    expect(seen[0]?.method).toBe('POST');
    expect(seen[0]?.body).toBe('{"name":"老兵"}');
    expect(seen[0]?.headers['X-Admin-Token']).toBe('tok');
    expect(res.ok).toBe(true);
  });

  it('载入：POST …/load-from-card，body 只带 cardId', async () => {
    const { seen, fetchImpl } = capture({ memberId: 'alice' }, 201);
    const res = await loadCardToMember('room-1', 'alice', 'card-9', {
      adminToken: '',
      fetchImpl,
    });
    expect(seen[0]?.url).toBe('/rooms/room-1/pcs/alice/load-from-card');
    expect(seen[0]?.body).toBe('{"cardId":"card-9"}');
    expect(res.ok).toBe(true);
  });

  it('删卡：DELETE /pc-cards/:cardId', async () => {
    const { seen, fetchImpl } = capture(null, 204);
    const res = await deletePcLibraryCard('card-9', { adminToken: '', fetchImpl });
    expect(seen[0]?.url).toBe('/pc-cards/card-9');
    expect(seen[0]?.method).toBe('DELETE');
    expect(res.ok).toBe(true);
  });

  it('失败时给一句人话（不吞）', async () => {
    const { fetchImpl } = capture({ code: 'E-PC-01', message: '该成员尚未声明角色' }, 404);
    const res = await saveMemberToCard('room-1', 'alice', {}, { adminToken: '', fetchImpl });
    expect(res.ok).toBe(false);
    expect(res.message).toBe('该成员尚未声明角色');
  });
});
