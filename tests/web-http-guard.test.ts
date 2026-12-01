import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 「管理面 HTTP 只有一处实现」的接线守卫（M25 / P2-18）。
 *
 * ## 病史
 * 「拼 `Content-Type` / `X-Admin-Token` 头 → fetch → 把 HTTP 错误翻成人话」这套东西
 * 曾经被**抄了 7 遍**（`dnd2024` / `combat-tools` / `monster-tools` / `spell-tools` /
 * `pc-sheet` / `stores/session` / `CardImportPanel.vue`，另加 `KpConsole /search` 与
 * `WorldBookEditor` 三处）。**它已经漂过**：
 * - `Content-Type`：4 处无条件带、3 处只在有 body 时带 → **无 body 带该头会让 Fastify 回 400**
 *   （本会话为此栽过两次）；
 * - 服务端 `message`：`spell-tools` / `pc-sheet` **把它丢了**，其余保留 → **错误详情取决于点哪个面板**。
 *
 * **为什么抄这么多遍**（决定守卫要守什么）：**没有自然落点**（`FetchDeps` 住在 `dnd2024.ts` 这个业务模块里）
 * ＋**有人知道它存在仍然抄了**（②③的注释自认同形）。所以三件事必须同时成立：
 * **自然落点（`http.ts`）+ 守卫（本文件）+ 指向它的注释**。
 *
 * ## 三条守卫（**剥注释后**扫，避免把「注释里提到的字符串」误判成实现）
 * 1. `X-Admin-Token` 只许出现在 `http.ts`（`admin-token.ts` 只管**存取**，不含该字符串字面量）；
 * 2. `'Content-Type': 'application/json'` 只许出现在 `http.ts`——
 *    **唯一例外**：`KpConsole.vue` 的 `hostApi`（**牌桌级**：`hostToken` 不匹配，不带管理令牌，
 *    且恒定有 body）。例外**只对该函数体生效**，文件其余部分仍然受管（见下）；
 * 3. `=== 401` 只许出现在 `http.ts` —— 即在别处再写一次 401 翻译就红。
 *
 * 扫描是**结构配平**的（自己数括号），不用「切到第一个 `})`」那种切片法。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_SRC = path.join(ROOT, 'packages/web/src');

/** 去掉注释（引号内的 `//` 不算注释）：注释里提到这些字符串是**文档**，不是第二份实现 */
function stripComments(src: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i]!;
    const next = src[i + 1];
    if (quote !== null) {
      if (c === '\\') {
        out += c + (next ?? '');
        i += 1;
        continue;
      }
      if (c === quote) quote = null;
      out += c;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      out += c;
      continue;
    }
    if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
      out += ' ';
      continue;
    }
    out += c;
  }
  return out;
}

/** 取出名为 `name` 的函数的**完整函数体**（结构配平），取不到返回 null */
function functionBodyOf(src: string, name: string): string | null {
  // 允许 `export` / `async` / 泛型参数：`export async function f<T>(...)`
  const at = src.search(
    new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*(?:<[^>]*>)?\\s*\\(`),
  );
  if (at < 0) return null;
  const braceStart = src.indexOf('{', at);
  if (braceStart < 0) return null;
  let depth = 0;
  let quote: string | null = null;
  for (let i = braceStart; i < src.length; i += 1) {
    const c = src[i]!;
    if (quote !== null) {
      if (c === '\\') {
        i += 1;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      continue;
    }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(braceStart, i + 1);
    }
  }
  return null;
}

interface WebFile {
  /** 相对 `packages/web/src` 的路径（用 `/` 分隔，跨平台可比） */
  rel: string;
  source: string;
}

const FILES: WebFile[] = (() => {
  const out: WebFile[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!/\.(ts|vue)$/.test(entry.name) || /\.test\.ts$/.test(entry.name)) continue;
      out.push({
        rel: path.relative(WEB_SRC, abs).split(path.sep).join('/'),
        source: stripComments(readFileSync(abs, 'utf8')),
      });
    }
  };
  walk(WEB_SRC);
  return out;
})();

describe('管理面 HTTP：只有一处实现', () => {
  it('扫到了足够的文件（防止扫描器坏成「一个文件都没扫到」而假绿）', () => {
    expect(FILES.length).toBeGreaterThanOrEqual(15);
    expect(FILES.some((f) => f.rel === 'http.ts')).toBe(true);
  });

  it('① 拼 `X-Admin-Token` 头（对象键形式）只许出现在 http.ts', () => {
    /**
     * 判据是**拼头**（`'X-Admin-Token': …` 这个对象键），不是「出现过这个字符串」——
     * `KpConsole.vue` 里有一处 `placeholder="X-Admin-Token"`：那是**给 KP 看的输入框提示**
     * （告诉他这里要填什么），不是拼头。守卫要盯的是**行为**，不是字面量。
     */
    const offenders = FILES.filter(
      (f) => f.rel !== 'http.ts' && /['"]X-Admin-Token['"]\s*:/.test(f.source),
    ).map((f) => f.rel);
    expect(offenders).toEqual([]);
    // 反向自检：http.ts 里必须**确实**有这一处，否则上面那条会「因为没有实现而假绿」
    const http = FILES.find((f) => f.rel === 'http.ts')!;
    expect(/['"]X-Admin-Token['"]\s*:/.test(http.source)).toBe(true);
  });

  it('② 自己拼 `Content-Type: application/json` 只许出现在 http.ts（例外见下）', () => {
    const offenders: string[] = [];
    for (const file of FILES) {
      if (file.rel === 'http.ts') continue;
      if (!file.source.includes("'Content-Type': 'application/json")) continue;
      /**
       * **唯一例外**：`KpConsole.vue` 的 `hostApi` —— 牌桌级 `hostToken` 路由（Host 自助），
       * **不带管理令牌**、且**恒定有 body**，因此它拼 `Content-Type` 是对的。
       * 例外**只对该函数体生效**：把 `hostApi` 的函数体从文件里摘掉后，文件其余部分必须干净
       * ——这样将来往这个文件里加**管理面**请求时仍然会被守卫拦下。
       */
      if (file.rel === 'components/KpConsole.vue') {
        const body = functionBodyOf(file.source, 'hostApi');
        expect(body, 'KpConsole.vue 里找不到 hostApi —— 例外失效，请重新评估').not.toBeNull();
        const rest = file.source.replace(body!, '');
        if (rest.includes("'Content-Type': 'application/json")) {
          offenders.push(`${file.rel}（hostApi 之外仍有第二处）`);
        }
        continue;
      }
      offenders.push(file.rel);
    }
    expect(offenders).toEqual([]);
  });

  it('③ `=== 401` 只许出现在 http.ts（别处再翻译一次 401 就红）', () => {
    const offenders = FILES.filter((f) => f.rel !== 'http.ts' && /===\s*401/.test(f.source)).map(
      (f) => f.rel,
    );
    expect(offenders).toEqual([]);
  });

  it('④ 令牌只有**一个读取口**：全仓不许出现 `store.adminToken`（缓存副本）', () => {
    /**
     * 病史：Pinia 里的 `adminToken` 曾是**令牌的第二份来源**（另一份是 sessionStorage）。
     * 有的调用点读缓存副本、有的现读 —— **只在非正常路径下不一致，而那种不一致最难查**
     * （实测被咬过一次：直接写 sessionStorage 时缓存副本仍空 → 世界书 / 卡库 401）。
     * 现在唯一读取口是 `admin-token.ts` 的 `readAdminToken()`；store 里只留
     * 一个给界面看的布尔 `hasAdminToken`（**不缓存秘密**）。
     *
     * 判据是**读这个字段**（`store.adminToken`），注释里提到它不算。
     */
    const offenders = FILES.filter((f) => /store\.adminToken/.test(f.source)).map((f) => f.rel);
    expect(offenders).toEqual([]);
    // 反向自检：`readAdminToken` 这个唯一读取口必须真的存在
    expect(FILES.some((f) => /readAdminToken/.test(f.source))).toBe(true);
    expect(FILES.some((f) => /hasAdminToken/.test(f.source))).toBe(true);
  });

  it('⑤ 类型真源在 http.ts：`ApiResult` / `FetchDeps` 的 interface 定义只许有一份', () => {
    /**
     * 「只把实现搬走、把类型留在业务模块里」= 只治一半：下一个在新业务模块加请求的人
     * 仍会觉得「从规则面板模块 import 通用类型」别扭，于是再抄一份形状。
     * 所以断言**定义**（`interface X`）只在 `http.ts`；别处的 `export type { … } from './http.js'`
     * 是**兼容 re-export**，不算第二份定义。
     */
    const definers = FILES.filter((f) =>
      /export\s+interface\s+(ApiResult|FetchDeps)\b/.test(f.source),
    ).map((f) => f.rel);
    expect(definers).toEqual(['http.ts']);
  });

  it('`http.ts` 自己：唯一实现 + 薄包装不许再拼一次头 / 再翻译一次 401', () => {
    const http = FILES.find((f) => f.rel === 'http.ts');
    expect(http).toBeDefined();
    const source = http!.source;
    // 唯一实现存在
    expect(source).toContain('export async function adminRequestJson');
    // 「拼头」与「401 翻译」各只有一处
    expect(source.split("'Content-Type': 'application/json").length - 1).toBe(1);
    expect(source.split('=== 401').length - 1).toBe(1);
    // 薄包装：adminRequestOrThrow 的函数体里不得出现拼头/401 逻辑
    const wrapper = functionBodyOf(source, 'adminRequestOrThrow');
    expect(wrapper).not.toBeNull();
    expect(wrapper).not.toContain('Content-Type');
    expect(wrapper).not.toContain('401');
    expect(wrapper).toContain('adminRequestJson');
  });

  it('牌桌级 `hostApi` 原样保留（不许被吸进管理面层）', () => {
    const kp = FILES.find((f) => f.rel === 'components/KpConsole.vue');
    expect(kp).toBeDefined();
    const body = functionBodyOf(kp!.source, 'hostApi');
    expect(body).not.toBeNull();
    // 它不带管理令牌、也不做 401 翻译（401 = hostToken 不匹配，是**另一层**）
    expect(body).not.toContain('X-Admin-Token');
    expect(body).not.toContain('401');
    expect(body).toContain('Content-Type');
  });
});
