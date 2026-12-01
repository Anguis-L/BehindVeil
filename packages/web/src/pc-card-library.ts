import { sortPcCardsByStartingNumber } from './pc-cards.js';
import { rosterEditBlockReason } from '@behindveil/shared';
import { adminRequestJson, type ApiResult, type FetchDeps } from './http.js';

/**
 * 人物卡库（`/pc-cards`）的**界面逻辑层**（K4）。
 *
 * ## 这个模块解决什么
 *
 * 服务端早就把「存自己的角色 / 读回自己的角色」做完了（`POST …/save-to-card`、
 * `POST …/load-from-card`），**前端却没有入口** ⇒ 玩家换个房间就得把六维重抄一遍。
 * 这里补的是**界面逻辑**（哪张卡、哪个成员、能不能删、文案怎么说），不做任何规则计算。
 *
 * ## ⚠️ 两本卡库，别混（这是本模块最要紧的一条）
 *
 * 仓库里有**两本**长得不一样的卡库：
 * - `data/cards/`（`GET /cards`）——**社区卡库**（chara_card_v3）；玩家卡靠
 *   `extensions.aidle.pcSheet` 被认成 `kind:'pc'`，KP 卡也在里面。
 *   「角色卡」页签里既有的上传/声明走的是**这一本**。
 * - `data/pc-cards/`（`GET /pc-cards`）——**人物卡库**（`PcCardSchema`：
 *   `{id,name,sheet,createdAt,updatedAt}`）；**每个人自己存的角色**都在这里。
 *   `load-from-card` / `save-to-card` **只认这一本**（服务端 `readPcCard`）。
 *
 * ⇒ 本面板的列表**必须**来自 `/pc-cards`：把 `/cards` 的 id 喂给 `load-from-card`
 * 会 404「人物卡不存在」。而「角色卡」页签里那个既有列表是**另一本**——两者不合并、
 * 不互相替代（合并就会出现「选得出来、载不进去」的按钮）。
 *
 * ## ⚠️ `pc:` 前缀：令牌 id ≠ 成员 id
 *
 * 状态板/地图上的 PC 令牌叫 `pc:<memberId>`（`tokenIdOfPc`），而
 * `POST /rooms/:roomId/pcs/:memberId/…` 要的是**名册键**（裸 memberId）。
 * 把 `pc:alice` 当 memberId 拼进路径 ⇒ 服务端 400「成员不存在」/404「该成员尚未声明角色」。
 * 所以路径一律经 `memberIdOfToken()` 归一（见该函数注释）。
 *
 * ## 分层
 *
 * 纯逻辑（过滤 / 排序 / 路径 / 权限 / 文案）在本文件，可单测；`.vue` 只负责渲染。
 * HTTP 走**唯一落点** `http.ts` 的 `adminRequestJson`——**不自己拼 fetch、不自己拼头**。
 */

/* ------------------------------------------------------------------ *
 * 一、卡库条目 → 界面视图
 * ------------------------------------------------------------------ */

/** 卡库条目在界面上的视图（`kind` 的含义与 `CardEntry` 一致：`pc` = 玩家卡） */
export interface PcLibraryCard {
  /** 卡库 id（`/pc-cards` 的落盘文件名；`load-from-card` 就要它） */
  id: string;
  /** 展示名 */
  name: string;
  /** `pc` = 玩家卡（可载入为 PC）；`kp` = KP 卡（**不能**当 PC，列表里不显示） */
  kind: 'pc' | 'kp';
  /** 规则书；卡上没标就是 null（不替它猜） */
  rulebook: string | null;
  /** 最后更新时间（ISO 字符串；服务端没给就是空串） */
  updatedAt: string;
}

/**
 * 这条卡的 `kind`。
 *
 * - 社区卡库（`GET /cards`）**自带** `kind` 字段，照搬即可；
 * - 人物卡库（`GET /pc-cards`）的条目**没有** `kind` 字段——但它按构造就是玩家卡
 *   （每条都带一份 `sheet`，即 `PCSheet`），所以由 `sheet` 推出 `pc`；
 * - 两者都认不出来 ⇒ 返回 `null`，这条**直接丢掉**：猜一个 `kind` 只会让
 *   「载入时才 404」变成更晚才发现的问题。
 */
function kindOf(entry: Record<string, unknown>): 'pc' | 'kp' | null {
  if (entry.kind === 'pc' || entry.kind === 'kp') return entry.kind;
  if (typeof entry.sheet === 'object' && entry.sheet !== null) return 'pc';
  return null;
}

/** 规则书：顶层字段优先，其次从 `sheet` 里取；都没有就是 null */
function rulebookOf(entry: Record<string, unknown>): string | null {
  if (typeof entry.rulebook === 'string') return entry.rulebook;
  if (entry.rulebook === null) return null;
  const sheet = entry.sheet;
  if (typeof sheet === 'object' && sheet !== null) {
    const value = (sheet as Record<string, unknown>).rulebook;
    if (typeof value === 'string') return value;
  }
  return null;
}

/**
 * 服务端回包 → 界面视图列表（**不认识就丢，不猜**）。
 *
 * 同时吃两种形状（人物卡库 `{id,name,sheet,…}` 与社区卡库 `CardEntry`），
 * 因为「这一条是不是玩家卡」这件事在两种回包里由不同字段回答。
 */
export function toPcLibraryCards(payload: unknown): PcLibraryCard[] {
  if (!Array.isArray(payload)) return [];
  const out: PcLibraryCard[] = [];
  for (const raw of payload) {
    if (typeof raw !== 'object' || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const id = typeof entry.id === 'string' ? entry.id : '';
    const name = typeof entry.name === 'string' ? entry.name : '';
    const kind = kindOf(entry);
    if (id === '' || name === '' || kind === null) continue;
    out.push({
      id,
      name,
      kind,
      rulebook: rulebookOf(entry),
      updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : '',
    });
  }
  return out;
}

/**
 * 人物卡库面板**显示**的列表：只留玩家卡，并按「起始角色 ① ② ③…」编号排列。
 *
 * ⚠️ 排序**复用** `pc-cards.ts` 的 `sortPcCardsByStartingNumber`（不重写一份）：
 * 同一个顺序缺陷在「开局准备」与「角色卡」页签各出现过一次，只修一个就是修一半。
 */
export function pcLibraryCards(cards: readonly PcLibraryCard[]): PcLibraryCard[] {
  return sortPcCardsByStartingNumber(cards.filter((c) => c.kind === 'pc'));
}

/* ------------------------------------------------------------------ *
 * 二、路径与请求体
 * ------------------------------------------------------------------ */

/**
 * 状态板令牌 id（`pc:<memberId>`）→ **成员 id**（`<memberId>`）。
 *
 * 为什么必须有这一步：`pc:` 前缀是**地图/状态板令牌**的写法（服务端 `tokenIdOfPc`），
 * 而 `POST /rooms/:roomId/pcs/:memberId/…` 要的是**名册键**（裸 memberId）。
 * 混用 ⇒ 服务端 400「成员不存在」/ 404「该成员尚未声明角色」——**报的还是别的错**，
 * 排查方向会被带偏（看着像「房间坏了」，其实是前缀错了）。
 */
export function memberIdOfToken(tokenId: string): string {
  return tokenId.startsWith('pc:') ? tokenId.slice('pc:'.length) : tokenId;
}

/** 卡库列表（`GET /pc-cards`） */
export function pcCardsListPath(): string {
  return '/pc-cards';
}

/** 单张卡（`GET/DELETE /pc-cards/:cardId`）；id 要转义（文件名可能带特殊字符） */
export function pcCardPath(cardId: string): string {
  return `/pc-cards/${encodeURIComponent(cardId)}`;
}

/** 把桌上的角色存成卡（`POST /rooms/:roomId/pcs/:memberId/save-to-card`） */
export function saveToCardPath(roomId: string, memberId: string): string {
  return `/rooms/${encodeURIComponent(roomId)}/pcs/${encodeURIComponent(memberIdOfToken(memberId))}/save-to-card`;
}

/** 把卡载入某个成员（`POST /rooms/:roomId/pcs/:memberId/load-from-card`） */
export function loadFromCardPath(roomId: string, memberId: string): string {
  return `/rooms/${encodeURIComponent(roomId)}/pcs/${encodeURIComponent(memberIdOfToken(memberId))}/load-from-card`;
}

/** 存卡请求体：卡名可省（服务端缺省取角色名）；给 `id` 就是覆盖同一张卡 */
export interface SaveToCardBody {
  name?: string;
  id?: string;
}

/** 存卡请求体（空对象也要发：让服务端拿到 JSON 体，不靠「无 body」的边角语义） */
export function saveToCardBody(input: { name?: string; id?: string }): SaveToCardBody {
  const body: SaveToCardBody = {};
  const name = input.name?.trim() ?? '';
  const id = input.id?.trim() ?? '';
  if (name !== '') body.name = name;
  if (id !== '') body.id = id;
  return body;
}

/** 载入请求体：`cardId` 必填（服务端 schema：`z.string().min(1)`） */
export function loadFromCardBody(cardId: string): { cardId: string } {
  return { cardId };
}

/* ------------------------------------------------------------------ *
 * 三、权限
 * ------------------------------------------------------------------ */

/**
 * 谁能对某个成员**存卡/读卡**。
 *
 * 这两个动作是**针对成员**的（写该成员的名册声明），不是改卡库本身 ⇒
 * **玩家自己也该能用**（对自己的 memberId）；Host/副 Host 还能替别人操作。
 *
 * ⚠️ 与「删除卡」的口径**刻意不同**：删卡是**改卡库**（部署级资产），只给 Host。
 */
export function mayUseMemberCard(opts: { isSelf: boolean; canHost: boolean }): boolean {
  return opts.isSelf || opts.canHost;
}

/** 谁能**删除**卡库里的卡：只有 Host（删的是部署级资产，不是自己的角色） */
export function mayDeletePcCard(opts: { canHost: boolean }): boolean {
  return opts.canHost;
}

/**
 * 「载入卡库」这个按钮**现在能不能点**（判据与措辞都来自**共享层**的唯一定义）。
 *
 * ## 为什么要有它
 *
 * 服务端 `load-from-card` 现在**会拒绝**「已开团 + 该成员已在当前会话板上」的载入
 * （409，`ROSTER_EDIT_BLOCKED_MESSAGE`）——因为那种载入**本场不会生效**
 * （名册与状态板是两层，状态板只在开团那一刻装配一次）。
 *
 * ⇒ 界面必须**同口径**：否则要么按钮可点而点了报错（体验差），
 * 要么界面说「可以载入」而实际不生效（**静默无效**——本项目反复在杀的那类病）。
 *
 * ## 判据不重写
 *
 * 直接用 `@behindveil/shared` 的 `rosterEditBlockReason`（**唯一判据**）——
 * 它与 `PUT /rooms/:id/pcs/:memberId`、`DELETE …`、服务端 409 用的是**同一个函数**。
 * 这里只做「把 board 上的事实喂给它」这一件事。
 */
export function loadFromCardBlockReason(input: {
  /** 是否已开团 */
  sessionActive: boolean;
  /** 该成员是否已在当前会话的状态板上 */
  alreadyOnBoard: boolean;
}): string | null {
  return rosterEditBlockReason({
    sessionActive: input.sessionActive,
    alreadyOnBoard: input.alreadyOnBoard,
  });
}

/* ------------------------------------------------------------------ *
 * 四、文案（界面与测试共用同一份）
 * ------------------------------------------------------------------ */

/**
 * 「载入卡库」到底会发生什么——**必须说清它不是立刻生效**。
 *
 * 载入写的是**房间级 PC 声明**（`roster.json`），而状态板只在**开团那一刻**按名册装配一次：
 * - 开团前载入 → 开团时生效 ✓；
 * - 已开团、该成员**还没进当前会话** → 下次装配时生效（本场仍要靠「同步进当前会话」）；
 * - 已开团、该成员**已在当前会话** → **本场角色不会变**（服务端 `load-from-card`
 *   只写名册、不动状态板）。
 *
 * 不把这句写出来，玩家会以为「载入 = 立刻换上这张卡」——那就是本项目反复在杀的
 * **静默无效**（界面报成功、桌上还是旧角色）。
 */
export const LOAD_FROM_CARD_EFFECT_NOTE =
  '载入写的是本房的「角色声明」：开团前载入 → 开团时生效；已开团 → 只在下次装配时生效，' +
  '本场已经在状态板上的角色不会变（要当场换人请用状态板，或重开团）。';

/**
 * 「存入卡库」到底存了什么——**卡是模板，不是存档**。
 *
 * 服务端存卡时把 5e 的**当前 HP 重置成满值**（`normalizeSheetForCard`）：
 * 卡是「角色模板」，残血角色不该被带进下一场冒险（那是状态板该管的事）。
 * 装备/法术位等照抄角色卡。
 *
 * ⚠️ **存的是「当前状态」**（2026-11-05 起）：开团后玩家在状态板上**升级**了、
 * 改了装备、加了物品 ⇒ 这些都**只写在状态板上**（`level-up` 只写 `board.pcs`，
 * 名册那份还是旧的）⇒ 存卡现在**读状态板**，所以升级后的等级/熟练/生命上限
 * **会**被存进去 ✓（以前存的是旧声明，等于把升级白升了）。
 *
 * 只有**会话态**不进卡：当前 HP 拉满、临时生命清空、死亡豁免清空，
 * 以及这一场被法术/削减改过的生命上限会**还原成模板值**
 * （援助术 +5 那种临时加成不该固化成角色模板）。
 */
export const SAVE_TO_CARD_EFFECT_NOTE =
  '存的是该成员「当前状态板上的角色」（开团后升级过的等级、装备、法术位都会存进去），' +
  '不是开团时那份旧声明；卡是角色模板——当前 HP 按满值算，' +
  '临时生命与死亡豁免清空，这一场的临时生命上限加成不带走。';

/* ------------------------------------------------------------------ *
 * 五、HTTP（唯一落点：`http.ts` 的 `adminRequestJson`）
 * ------------------------------------------------------------------ */

/**
 * 读人物卡库（`GET /pc-cards`）。
 *
 * 回包**已经过**「只留玩家卡 + 按编号排序」——面板直接渲染即可。
 * 失败时返回 `ok:false` 与一句人话（401 → 去 KP 控制台填令牌）。
 */
export async function fetchPcLibrary(deps: FetchDeps): Promise<ApiResult<PcLibraryCard[]>> {
  const res = await adminRequestJson<unknown>(pcCardsListPath(), { method: 'GET' }, deps);
  if (!res.ok) return { ok: false, ...(res.message !== undefined ? { message: res.message } : {}) };
  return { ok: true, data: pcLibraryCards(toPcLibraryCards(res.data)) };
}

/**
 * 把某个成员当前的角色存成卡（`POST …/save-to-card`）。
 *
 * 服务端要求该成员**已有声明**（`roster.pcs[memberId]`），否则 404「该成员尚未声明角色」。
 */
export async function saveMemberToCard(
  roomId: string,
  memberId: string,
  body: SaveToCardBody,
  deps: FetchDeps,
): Promise<ApiResult<unknown>> {
  return adminRequestJson<unknown>(
    saveToCardPath(roomId, memberId),
    { method: 'POST', body },
    deps,
  );
}

/**
 * 把卡载入某个成员（`POST …/load-from-card`）。
 *
 * 写的是**房间级 PC 声明**，不是状态板——生效时机见 `LOAD_FROM_CARD_EFFECT_NOTE`。
 */
export async function loadCardToMember(
  roomId: string,
  memberId: string,
  cardId: string,
  deps: FetchDeps,
): Promise<ApiResult<unknown>> {
  return adminRequestJson<unknown>(
    loadFromCardPath(roomId, memberId),
    { method: 'POST', body: loadFromCardBody(cardId) },
    deps,
  );
}

/** 删卡（`DELETE /pc-cards/:cardId`，204 无正文）——**只有 Host 能做** */
export async function deletePcLibraryCard(
  cardId: string,
  deps: FetchDeps,
): Promise<ApiResult<null>> {
  return adminRequestJson<null>(pcCardPath(cardId), { method: 'DELETE' }, deps);
}
