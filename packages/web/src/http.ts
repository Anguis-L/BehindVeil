import { ADMIN_TOKEN_HINT } from './admin-hint.js';

/**
 * 管理面 HTTP 的**唯一落点**（M25 / P2-18）。
 *
 * ## 类型真源也在这里（不只是实现）
 * `ApiResult` / `FetchDeps` 的**定义就在本文件**。此前它们住在 `dnd2024.ts`（一个**业务**模块）里——
 * 那是「为什么这套东西被抄了 7 遍」这一半病因：想在**新业务模块**里加管理请求的人，
 * 得先「从规则面板模块 import 一个通用 HTTP 类型」，很别扭，于是干脆自己写一份形状。
 * **只把实现搬走、把类型留下 = 只治一半**；现在实现与类型在同一处（`dnd2024.ts` 只做兼容 re-export）。
 * 守卫（`tests/web-http-guard.test.ts`）会断言这两个 `interface` 的**定义**只许出现在本文件。
 *
 * ## 为什么这个文件存在（请先读这段再改任何调用点）
 * 「拼 `Content-Type` / `X-Admin-Token` 头 → fetch → 把 HTTP 错误翻成人话」这套东西，
 * 在收敛前被**抄了 7 遍**：
 * `dnd2024.ts`、`combat-tools.ts`、`monster-tools.ts`（三份 `callJson`）、
 * `spell-tools.ts`、`pc-sheet.ts`（两份内联 fetch）、
 * `stores/session.ts` 的 `adminRequest`、`CardImportPanel.vue` 的 `authed`，
 * 另外 `KpConsole.vue` 的 `/search` 与 `WorldBookEditor.vue` 三处也是同形。
 *
 * **为什么会被抄那么多遍**（这是本文件要解决的真问题，不是「代码不好看」）：
 * 1. **没有一个自然的落点**——`FetchDeps` / `ApiResult` 原先住在 `dnd2024.ts`（一个**业务**模块）里，
 *    别人要复用就得「从规则面板模块 import 通用 HTTP 类型」，不自然；`.vue` 组件更不该 import 业务模块，
 *    于是各自写一份。
 * 2. **有人知道它存在，但仍然抄了**——`combat-tools.ts` 的注释写着「与 `dnd2024.ts` 的 `callJson` 同形」，
 *    `CardImportPanel.vue` 的注释写着「同一规则的第二份拷贝」。
 * 两半叠加 ⇒ **光收敛不够，必须同时给出自然落点（本文件）+ 守卫 + 指向这里的注释**。
 *
 * ## 已经漂过的证据（收敛前，同一件事有 4 种行为）
 * - **`Content-Type`**：4 处无条件带（`dnd2024` / `combat-tools` / `spell-tools` / `pc-sheet`），
 *   3 处只在有 body 时带（`monster-tools` / `session` / `CardImportPanel`）。
 *   **无 body 却带 `application/json` → Fastify 直接 400**——本会话为此栽过两次
 *   （`session.adminRequest` 的无 body DELETE、`CardImportPanel.authed` 的无 body POST）。
 * - **服务端 `message`**：`spell-tools` / `pc-sheet` **把它丢了**（只剩状态码），其余 5 处保留
 *   ⇒ **玩家看到多详细的错误，取决于他点了哪个面板**。
 * - **回退文案**三种：`请求失败（status）` / `管理面请求失败（status）` / `职业数据拉取失败（status）`。
 *
 * ## ⚠️ 边界：本文件只服务**管理面（部署级 `AIDLE_ADMIN_TOKEN`）**
 * **不要**把 `KpConsole.vue` 的 `hostApi` 吸进来。那条是**牌桌级**（`hostToken` 不匹配 → 401），
 * 与部署令牌**不是同一层**；混进来会让「部署令牌」的语义悄悄变成「牌桌身份」
 * （同样的话写在 `gateway/http/admin-gate.ts` 的注释里）。
 * 共用只能是「fetch + JSON 解析」那半边，**不是 401 文案**。
 *
 * ## ⚠️ 令牌的**唯一读取口**是 `admin-token.ts` 的 `readAdminToken()`
 * 不要在别处缓存一份（那曾是「同一事实两个来源」：组件读 Pinia 缓存副本、其它处现读
 * sessionStorage——两者只在非正常路径下不一致，**而那种不一致最难查**）。
 * 请求层**由调用方传令牌进来**（便于测试注入），调用方一律传 `readAdminToken()`；
 * 守卫会断言全仓不再出现 `store.adminToken` 这种缓存副本。
 */

/**
 * 管理面 JSON 请求的结果（**类型真源在本文件**）。
 *
 * 不 throw：调用方看 `ok` / `data` / `message`。要 throw 的调用点用 `adminRequestOrThrow`。
 */
export interface ApiResult<T> {
  ok: boolean;
  data?: T;
  /** 失败时给玩家看的一句话（口径见 `adminErrorMessage`） */
  message?: string;
}

/**
 * 管理面请求的依赖（**类型真源在本文件**）。
 *
 * 令牌**由调用方传进来**（而不是在本层直接读 sessionStorage）：这样纯模块可被测试注入
 * （`fetchImpl` + 固定令牌），`.vue` / store 则传 `readAdminToken()` 的结果。
 */
export interface FetchDeps {
  /** 管理令牌（`X-Admin-Token`）；空串表示管理面未启用门禁（照常不带该头） */
  adminToken: string;
  /** fetch 实现（测试可注入） */
  fetchImpl?: typeof fetch;
}

export type AdminMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface AdminRequestInit {
  /** 缺省 GET */
  method?: AdminMethod;
  /**
   * 请求体。**`undefined` 表示「没有 body」**——此时**不带 `Content-Type`**
   * （无 body 却声明 `application/json` 会让 Fastify 回 400，本会话已栽过两次）。
   * 要发 `null` 请显式传 `null`。
   */
  body?: unknown;
  /**
   * 401 时的人话。**默认就是唯一那份**（`admin-hint.ts`）。
   * 只有「不同场景补救动作不同」时才传（例如建房面板让你去建房面板填令牌）。
   */
  tokenHint?: string;
}

/**
 * 请求头的**唯一拼装处**。
 *
 * 规则（两条都有血的教训）：
 * 1. **只有真的有 body 才带 `Content-Type: application/json`**；
 * 2. **令牌为空串就不带 `X-Admin-Token`**（自托管未设门禁时服务端照常放行）。
 */
function adminHeaders(adminToken: string, hasBody: boolean): Record<string, string> {
  return {
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    ...(adminToken === '' ? {} : { 'X-Admin-Token': adminToken }),
  };
}

/**
 * 错误翻译的**唯一口径**（三条优先级，别改顺序）：
 * 1. **401 → 令牌提示**（`tokenHint` 或唯一那份 `ADMIN_TOKEN_HINT`）；
 * 2. **否则优先服务端 `message`**——服务端给的术语比我们的通用文案有信息量
 *    （收敛前 `spell-tools` / `pc-sheet` 正是在这里把它丢了）；
 * 3. 服务端没给 → `请求失败（status）`（统一成这一种，不再有三种回退文案）。
 */
function adminErrorMessage(status: number, payload: unknown, tokenHint?: string): string {
  if (status === 401) return tokenHint ?? ADMIN_TOKEN_HINT;
  if (typeof payload === 'object' && payload !== null) {
    const message = (payload as { message?: unknown }).message;
    if (typeof message === 'string' && message !== '') return message;
  }
  return `请求失败（${status}）`;
}

/**
 * **管理面 JSON 请求的唯一实现**：拼头 → fetch → 解析 → 翻译错误。**不 throw**。
 *
 * 返回 `ApiResult<T>`（既有对外形状，本轮不动）：调用方照旧看 `ok` / `data` / `message`。
 */
export async function adminRequestJson<T>(
  path: string,
  init: AdminRequestInit,
  deps: FetchDeps,
): Promise<ApiResult<T>> {
  const doFetch = deps.fetchImpl ?? fetch;
  const hasBody = init.body !== undefined;
  try {
    const res = await doFetch(path, {
      method: init.method ?? 'GET',
      headers: adminHeaders(deps.adminToken, hasBody),
      ...(hasBody ? { body: JSON.stringify(init.body) } : {}),
    });
    // 先读文本再解析：204 / 空体 / 非 JSON 错误体都能优雅处理
    const text = await res.text();
    let payload: unknown = null;
    if (text !== '') {
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        payload = null; // 非 JSON 响应体：交给 adminErrorMessage 退回状态码文案
      }
    }
    if (!res.ok) {
      return { ok: false, message: adminErrorMessage(res.status, payload, init.tokenHint) };
    }
    return { ok: true, data: payload as T };
  } catch (err) {
    // 网络层异常（DNS / 断网 / 超时）：给人话，不要丢 `Failed to fetch` 这种英文
    return { ok: false, message: err instanceof Error ? err.message : '网络异常' };
  }
}

/**
 * 要「抛异常」的调用点用的**薄包装**。
 *
 * ⚠️ **它必须是薄的**：只 `await adminRequestJson(...)` 然后 `!ok` 就 throw。
 * **不许**在这里再拼一次头、再翻译一次错误——否则等于把「7 份实现」变成
 * 「1 份实现 + 1 份近似实现」，守卫会因此失效（守卫断言：本文件之外不许出现
 * `X-Admin-Token` / `Content-Type` 拼装 / `=== 401`）。
 */
export async function adminRequestOrThrow<T>(
  path: string,
  init: AdminRequestInit,
  deps: FetchDeps,
): Promise<T> {
  const res = await adminRequestJson<T>(path, init, deps);
  if (!res.ok) throw new Error(res.message ?? '请求失败');
  return res.data as T;
}

/** 对外暴露「错误文案口径」本身（测试与少数需要自行呈现的调用点用） */
export { adminErrorMessage };
