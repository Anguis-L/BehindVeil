import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 管理面门禁的**接线守卫**（M25 / P2-15，扫源码，不靠谁记得住）。
 *
 * ## 病史
 * `requireAdmin` 曾在 `gateway/http/` 下**每个路由文件各抄一份**（16 份、逐字相同）。
 * 后果不是「丑」：**改一次策略要改 16 个文件，漏一个就是一处不受管辖的管理接口，
 * 而它不会报错，只会静默放行**——与 `itemId` 枚举漂移、`Content-Type` 第二份拷贝同一类病。
 *
 * ## 三条守卫
 * 1. **不许再有本地实现**：除 `admin-gate.ts` 外，任何非测试源文件都不许出现
 *    `const requireAdmin = async` 或 `x-admin-token`（**反向验证**：拷一份回去 → 红）；
 * 2. **所有路由都得挂门**：扫 `app.(get|post|put|patch|delete)`，不在白名单里的
 *    必须有 `preHandler: requireAdmin`——**这条防的是「将来新加一个路由忘了挂门」**，
 *    比单测有价值得多；
 * 3. **白名单显式且必须命中**：公开路由要写清理由，且不许挂着已删路由。
 *
 * 扫描器**结构配平**（括号/引号），不用「切到第一个 `})`」那种切片法——本项目被那个坑过一次。
 * 门禁本身的行为（三种情形）在 `packages/server/src/gateway/http/admin-gate.test.ts`。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTTP_DIR = path.join(ROOT, 'packages/server/src/gateway/http');

/**
 * 可以**不挂**管理门禁的路由（每一条都写清理由）。
 * 新增公开路由 = 改这里 = 一次自觉的裁决；忘了挂门的新路由会直接红。
 */
const PUBLIC_ROUTES: Record<string, string> = {
  'GET /healthz': '存活探针：部署探活必须不鉴权（`packages/server/src/index.ts`）',
  'POST /rooms/:roomId/host-transfer': 'Host 自助：自带 hostToken 凭证（`host.ts` 契约清单）',
  'PUT /rooms/:roomId/co-host': 'Host 自助：自带 hostToken 凭证（同上）',
  'GET /modules/:moduleId/assets': '玩家浏览器直接取模组美术，不能带管理令牌',
  'GET /modules/:moduleId/assets/*': '同上（通配路径）',
  'GET /rooms/:roomId/public': '进房前的公开预览（分享页）',
  'GET /rooms/:roomId/state': '玩家看状态板（只读）',
  'GET /rooms/:roomId/messages': '玩家读历史消息（只读）',
  // J6 / task-58：玩家看叙事进度。只读，且**剧透已在服务端裁掉**
  // （goal / 触发提示 / 检定提示 / 进入与收束提示一律不下发，见
  //  `packages/server/src/gateway/http/narrative.ts` 的显式白名单构造）。
  'GET /rooms/:roomId/narrative': '玩家看叙事进度（只读；剧透不下发）',
};

/** 从 `(` 开始配平取整条调用（字符串字面量里的括号不参与配平） */
function extractCall(src: string, openIdx: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIdx; i < src.length; i += 1) {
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
    if (c === '(' || c === '{' || c === '[') depth += 1;
    else if (c === ')' || c === '}' || c === ']') {
      depth -= 1;
      if (depth === 0) return src.slice(openIdx, i + 1);
    }
  }
  return src.slice(openIdx);
}

/**
 * 去掉注释（引号内的 `//` 不算注释）。
 *
 * 为什么需要它：路由文件的**说明注释**里会写「要求 `X-Admin-Token` 头」，
 * 那是文档、不是第二份实现；不剥注释的守卫会把它们全判成违规（30 条假阳性）。
 */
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

interface Registration {
  file: string;
  method: string;
  url: string;
  call: string;
}

/** 扫一个文件里的路由注册（配平取整条调用，不切片） */
function registrationsOf(file: string, abs: string): Registration[] {
  const src = readFileSync(abs, 'utf8');
  const out: Registration[] = [];
  const re = /app\.(get|post|put|patch|delete)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const call = extractCall(src, m.index + m[0].length - 1);
    const url = (/['"`]([^'"`]*)['"`]/.exec(call) ?? [])[1] ?? '(动态)';
    out.push({ file, method: m[1]!.toUpperCase(), url, call });
  }
  return out;
}

const HTTP_FILES = readdirSync(HTTP_DIR)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .sort();

const ALL_REGISTRATIONS: Registration[] = [
  ...HTTP_FILES.flatMap((f) => registrationsOf(f, path.join(HTTP_DIR, f))),
  // 服务端的 app 组装文件（`/healthz` 在这里）
  ...registrationsOf('index.ts', path.join(ROOT, 'packages/server/src/index.ts')),
];

describe('① 不许再有本地 requireAdmin 实现', () => {
  it('除 admin-gate.ts 外，没有文件再定义 requireAdmin 或自己读 x-admin-token', () => {
    const offenders: string[] = [];
    for (const file of HTTP_FILES) {
      if (file === 'admin-gate.ts') continue;
      const src = stripComments(readFileSync(path.join(HTTP_DIR, file), 'utf8'));
      if (/const\s+requireAdmin\s*=\s*async/.test(src) || /function\s+requireAdmin/.test(src)) {
        offenders.push(`${file}: 又写了一份 requireAdmin`);
      }
      if (/x-admin-token/i.test(src)) offenders.push(`${file}: 自己读 x-admin-token`);
    }
    expect(offenders).toEqual([]);
  });

  it('admin-gate.ts 就是那一份，且路由文件都 import 了它', () => {
    const gate = readFileSync(path.join(HTTP_DIR, 'admin-gate.ts'), 'utf8');
    expect(gate).toContain('export function makeRequireAdmin');
    expect(gate).toContain('x-admin-token');
    const users = HTTP_FILES.filter((f) => f !== 'admin-gate.ts').filter((f) =>
      readFileSync(path.join(HTTP_DIR, f), 'utf8').includes('makeRequireAdmin(adminToken)'),
    );
    expect(users.length).toBeGreaterThanOrEqual(16);
  });
});

describe('② 所有管理路由都挂了门', () => {
  it('不在白名单里的路由都必须有 preHandler: requireAdmin（新路由忘了挂门 → 红）', () => {
    const unguarded = ALL_REGISTRATIONS.filter(
      (r) =>
        !/preHandler:\s*requireAdmin/.test(r.call) &&
        PUBLIC_ROUTES[`${r.method} ${r.url}`] === undefined,
    ).map((r) => `${r.file} ${r.method} ${r.url}`);
    expect(unguarded).toEqual([]);
  });

  it('白名单里的每一条都真的存在（不许挂着已经删掉的路由）', () => {
    const known = new Set(ALL_REGISTRATIONS.map((r) => `${r.method} ${r.url}`));
    for (const key of Object.keys(PUBLIC_ROUTES)) {
      expect(known.has(key), `白名单里的 ${key} 不在路由里`).toBe(true);
    }
  });

  it('扫到的路由数量没缩水（防止扫描器坏成「一条都没扫到」而假绿）', () => {
    expect(ALL_REGISTRATIONS.length).toBeGreaterThanOrEqual(60);
  });
});

describe('③ UI 的 401 文案只有一处定义', () => {
  it('「需要管理令牌，请在 KP 控制台填写」在 web 源码里只出现在 admin-hint.ts', () => {
    const HINT = '需要管理令牌，请在 KP 控制台填写';
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
          continue;
        }
        if (!/\.(ts|vue)$/.test(entry.name) || /\.test\.ts$/.test(entry.name)) continue;
        // 剥注释：别处的说明文字里引这句话不算「第二处定义」
        if (stripComments(readFileSync(abs, 'utf8')).includes(HINT)) {
          hits.push(path.relative(ROOT, abs));
        }
      }
    };
    walk(path.join(ROOT, 'packages/web/src'));
    // Windows 下 path.relative 用 `\`，比较前统一成 `/`
    expect(hits.map((h) => h.split(path.sep).join('/'))).toEqual([
      'packages/web/src/admin-hint.ts',
    ]);
  });
});
