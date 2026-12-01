import type { AddMonstersPayload, Monster, MonsterCard } from '@behindveil/shared';
import type { ApiResult, FetchDeps } from './dnd2024.js';
import { adminErrorMessage, adminRequestJson } from './http.js';

/**
 * 「放怪上桌」界面的数据层（P0-3）。
 *
 * 病史（这个模块为什么存在）：后端 `GET /monster-cards`、`POST /rooms/:roomId/monsters`、
 * `DELETE /rooms/:roomId/monsters` 三条路由**早就齐全**（放桌时 HP 由服务端按卡的 `hpExpr`
 * 用 CSPRNG 现掷），但 `packages/web` 里**零调用**——KP 在界面上没有任何办法把地精摆上桌，
 * 只能绕过界面直接打 HTTP。功能等于不存在。
 *
 * 按 web 包约定（见 `spell-tools.ts`）：可测逻辑放 `.ts`，`.vue` 只做渲染。
 * 这里只做三件事：
 * 1. 把卡库列表整理成可渲染的行（CR 数值化排序 + 名称搜索）；
 * 2. 拼「放桌」请求体并卡住数量边界；
 * 3. 把服务端回包/错误翻成人话。
 *
 * **这里不做任何规则计算**：HP 由服务端掷（本模块连 `hpExpr` 都不求值，
 * 只把它当展示字符串），放桌数量只是接口契约 1–12，不是规则数值。
 */

/**
 * 401 的人话提示：**直接用唯一那份**（`admin-hint.ts`，M25 / P2-15）。
 *
 * 以前这里抄了一份 `MONSTER_TOKEN_HINT`，还配一条「与 session.ts 逐字相同」的用例——
 * 那是把两处真源制度化：一致性靠运行期断言，任何一边改字都会先红再漂。现在只有一处定义。
 */

/** 一次放桌的数量区间，与 `AddMonstersSchema` 的 `min(1).max(12)` 对齐 */
export const MONSTER_COUNT_MIN = 1;
export const MONSTER_COUNT_MAX = 12;

/** 卡库里的一行（已排序、可直接渲染） */
export interface MonsterCardRow {
  id: string;
  name: string;
  /** 挑战等级原文（如 "1/4"）；卡上没写时为空串 */
  cr: string;
  ac: number;
  /** 生命值骰式（如 `2d6+2`）——**展示用**，实际 HP 由服务端掷 */
  hpExpr: string;
  attackBonus: number;
  /** 攻击加值的展示文字（带正负号，如 `+3`） */
  attackLabel: string;
  /** 伤害骰式；卡上没写时为空串（界面显示「—」） */
  damageExpr: string;
  /** 是否多重攻击（每回合攻击次数 > 1） */
  multiattack: boolean;
  /** 每回合攻击次数（缺省口径按 1，与 MonsterSchema 一致） */
  attacksPerTurn: number;
}

/**
 * 挑战等级 → 可比较的数值。
 *
 * 规则书写成 `"1/4"` 这种分数，直接字符串排序会得到 `1/4 → 1/2 → 1 → 2` 的错误顺序
 * （`"1"` 排在 `"1/4"` 前面）。没写 CR 的卡返回 `Infinity`，排在最后而不是混进 CR 0。
 */
export function crRank(cr: string | undefined): number {
  if (cr === undefined) return Number.POSITIVE_INFINITY;
  const text = cr.trim();
  if (text === '') return Number.POSITIVE_INFINITY;
  const slash = text.indexOf('/');
  if (slash !== -1) {
    const numerator = Number(text.slice(0, slash));
    const denominator = Number(text.slice(slash + 1));
    if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
      return Number.POSITIVE_INFINITY;
    }
    return numerator / denominator;
  }
  const value = Number(text);
  return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}

/** 攻击加值的展示文字：`+3` / `-1` / `+0` */
export function attackBonusLabel(bonus: number): string {
  return bonus >= 0 ? `+${bonus}` : `${bonus}`;
}

/** 把一张卡整理成一行（不做排序） */
export function monsterCardRow(card: MonsterCard): MonsterCardRow {
  const attacksPerTurn = card.attacksPerTurn ?? 1;
  return {
    id: card.id,
    name: card.name,
    cr: card.cr ?? '',
    ac: card.ac,
    hpExpr: card.hpExpr,
    attackBonus: card.attackBonus,
    attackLabel: attackBonusLabel(card.attackBonus),
    damageExpr: card.damageExpr ?? '',
    multiattack: attacksPerTurn > 1,
    attacksPerTurn,
  };
}

/**
 * 卡库列表：CR 升序 → 中文名（数值感知，`地精2` 排在 `地精10` 前）。
 *
 * 与 `listMonsterCards` 服务的服务端排序（按名）**不同**是有意的：KP 挑怪时
 * 「按强弱翻」比「按拼音翻」有用得多；同 CR 再按名，保证同样输入给同样顺序。
 */
export function monsterCardRows(cards: readonly MonsterCard[]): MonsterCardRow[] {
  return cards
    .map(monsterCardRow)
    .sort(
      (a, b) =>
        crRank(a.cr) - crRank(b.cr) ||
        a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }) ||
        a.id.localeCompare(b.id),
    );
}

/** 按关键词过滤（名称 / id / CR 都参与匹配；空串返回全部） */
export function filterMonsterCards(
  rows: readonly MonsterCardRow[],
  query: string,
): MonsterCardRow[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...rows];
  return rows.filter(
    (row) =>
      row.name.toLowerCase().includes(needle) ||
      row.id.toLowerCase().includes(needle) ||
      row.cr.toLowerCase().includes(needle),
  );
}

/** 数量取整并夹到 1–12（界面输入框的守门人；服务端 schema 仍会再校验一次） */
export function clampMonsterCount(value: number): number {
  if (!Number.isFinite(value)) return MONSTER_COUNT_MIN;
  const whole = Math.trunc(value);
  if (whole < MONSTER_COUNT_MIN) return MONSTER_COUNT_MIN;
  if (whole > MONSTER_COUNT_MAX) return MONSTER_COUNT_MAX;
  return whole;
}

/** 放桌请求体的构造结果 */
export type AddMonstersBuild =
  { ok: true; payload: AddMonstersPayload } | { ok: false; message: string };

/**
 * 构造 `POST /rooms/:roomId/monsters` 的请求体。
 *
 * 边界在客户端先卡一道，是为了**给出中文化的拒绝理由**（服务端只会回 zod 的英文句子），
 * 真正的权威校验仍在服务端。注意：**不传血量**——HP 由服务端掷，客户端根本没这个字段。
 */
export function buildAddMonstersPayload(cardId: string, count: number): AddMonstersBuild {
  const id = cardId.trim();
  if (id === '') return { ok: false, message: '先选一张怪物卡' };
  if (!Number.isFinite(count) || !Number.isInteger(count)) {
    return { ok: false, message: '数量要填整数' };
  }
  if (count < MONSTER_COUNT_MIN) return { ok: false, message: `数量至少 ${MONSTER_COUNT_MIN} 只` };
  if (count > MONSTER_COUNT_MAX)
    return { ok: false, message: `一次最多放 ${MONSTER_COUNT_MAX} 只` };
  return { ok: true, payload: { cardId: id, count } };
}

/**
 * 放桌成功后的一行结果，如：
 * `放了 3 只地精：地精 1 HP 7、地精 2 HP 8、地精 3 HP 6`。
 *
 * `cardName` 是刚放的那张卡的名字（用来写「几只**地精**」）；不给就只说「放了 3 只」。
 * HP 一律是服务端掷出来的实数，本函数只排版，不改任何数值。
 */
export function formatSpawnResult(added: readonly Monster[], cardName?: string): string {
  if (added.length === 0) return '没有怪物被放上桌';
  const species = cardName?.trim() ?? '';
  const head = species === '' ? `放了 ${added.length} 只` : `放了 ${added.length} 只${species}`;
  const parts = added.map((m) => `${m.name} HP ${m.hp.current}`);
  return `${head}：${parts.join('、')}`;
}

/** 场上怪物清单的一行 */
export interface MonsterRosterRow {
  id: string;
  name: string;
  hpCurrent: number;
  hpMax: number;
  ac: number;
  /** `满血` / `受伤` / `已倒下` */
  status: string;
  /** 掉过血（含倒下）——界面据此高亮，一眼看出谁挨了打 */
  hurt: boolean;
}

/**
 * 状态板里的怪物 → 清单行（按名字里的序号自然排序：`地精 2` 在 `地精 10` 前）。
 *
 * 状态是**从 HP 推出来的展示口径**，不是规则判定：0 血=已倒下、不满=受伤、满=满血。
 * 「倒下」的规则后果（死亡豁免、被攻击优劣势等）一律由服务端裁决。
 */
export function monsterRosterRows(
  monsters: Record<string, Monster> | undefined | null,
): MonsterRosterRow[] {
  const entries = Object.entries(monsters ?? {});
  return entries
    .map(([id, m]) => {
      const current = m.hp.current;
      const max = m.hp.max;
      const hurt = current < max;
      return {
        id,
        name: m.name,
        hpCurrent: current,
        hpMax: max,
        ac: m.ac,
        status: current <= 0 ? '已倒下' : hurt ? '受伤' : '满血',
        hurt,
      };
    })
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }) || a.id.localeCompare(b.id),
    );
}

/** 界面上的 HP 读数：`7/7` */
export function hpLabel(row: MonsterRosterRow): string {
  return `${row.hpCurrent}/${row.hpMax}`;
}

/**
 * 失败原因提取（**兼容出口**，M25 / P2-18）。
 *
 * 口径现在只有一处实现：`http.ts` 的 `adminErrorMessage`
 * （401 → 令牌提示；否则**服务端 `message` 优先**；再否则 `请求失败（status）`）。
 * 这里保留 `failureMessage` 这个名字是因为**既有用例与调用点都在用它**；
 * **不要再往这里加第二份规则**。
 */
export function failureMessage(status: number, payload: unknown): string {
  return adminErrorMessage(status, payload);
}

/** `POST /rooms/:roomId/monsters` 的 201 回包 */
export interface SpawnMonstersResponse {
  added: Monster[];
  stateBoard: unknown;
}

/**
 * 管理面 JSON 调用（本模块私有，M25 / P2-18 起是**薄包装**）。
 *
 * 原先这里有一份自己的 `headersOf` + 401 分支，注释里自认「同一规则的第二份拷贝」——
 * 现在头拼装与错误翻译只在 `http.ts` 的 `adminRequestJson` 一处
 * （那条「无 body 不带 Content-Type」的病史也搬过去了）。
 */
async function callJson<T>(
  url: string,
  init: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown },
  deps: FetchDeps,
): Promise<ApiResult<T>> {
  return adminRequestJson<T>(url, init, deps);
}

/** 拉怪物卡库（`GET /monster-cards`，返回裸数组） */
export async function fetchMonsterCards(deps: FetchDeps): Promise<ApiResult<MonsterCard[]>> {
  return callJson<MonsterCard[]>('/monster-cards', { method: 'GET' }, deps);
}

/**
 * 放怪上桌（`POST /rooms/:roomId/monsters`）。
 *
 * 只发 `{cardId, count}`：**血量不在请求里**，服务端按卡的 `hpExpr` 用 CSPRNG 现掷。
 */
export async function placeMonsters(
  roomId: string,
  payload: AddMonstersPayload,
  deps: FetchDeps,
): Promise<ApiResult<SpawnMonstersResponse>> {
  return callJson<SpawnMonstersResponse>(
    `/rooms/${encodeURIComponent(roomId)}/monsters`,
    { method: 'POST', body: payload },
    deps,
  );
}

/** 清场（`DELETE /rooms/:roomId/monsters`，204 无正文） */
export async function clearMonsters(roomId: string, deps: FetchDeps): Promise<ApiResult<null>> {
  return callJson<null>(
    `/rooms/${encodeURIComponent(roomId)}/monsters`,
    { method: 'DELETE' },
    deps,
  );
}
