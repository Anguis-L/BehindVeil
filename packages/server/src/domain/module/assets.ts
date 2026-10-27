import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { loadModule } from './library.js';

/**
 * 模组美术素材（地图 / 角色卡）的只读出口。
 *
 * 素材随模组包走：`data/modules/<id>/assets/` 下的文件对开团流程零影响——
 * 模组契约（manifest + 三件套）不感知素材，素材缺失的模组照常可玩。
 * 平台只做两件事：
 *   1. `readAssetManifest` 读素材索引（assets/assets.json），供前端渲染图册；
 *   2. `resolveAssetFile` 把一个相对路径安全地映射到资产根内的真实文件。
 *
 * 安全边界（与卡库 sanitize 同思路）：
 * - 模组目录名只允许单段；素材相对路径禁止 `..`、绝对路径与盘符；
 * - resolve 后必须仍在 `<moduleDir>/assets/` 之内，否则拒绝（防路径穿越）；
 * - 只允许白名单扩展名（图片/索引），不服务任意文件类型。
 */

/** 素材索引文件名（模组包内相对 assets/ 的路径） */
export const ASSET_MANIFEST_FILE = 'assets.json';

/** 允许对外提供的素材扩展名（只读图片与索引本身） */
const ALLOWED_EXT = new Set(['.webp', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.json']);

/** 单个素材文件的大小上限（20MB）：防止误放的超大文件把浏览器拖死 */
const MAX_ASSET_BYTES = 20 * 1024 * 1024;

export interface ModuleAssetItem {
  id: string;
  title: string;
  en?: string;
  desc?: string;
  /** kind=map：DM 版相对路径 */
  dm?: string;
  /** kind=map：玩家版相对路径 */
  player?: string;
  /** kind=character：多页相对路径 */
  pages?: string[];
}

export interface ModuleAssetGroup {
  id: string;
  title: string;
  desc?: string;
  warn?: string;
  kind: 'map' | 'character';
  items: ModuleAssetItem[];
}

export interface ModuleAssetManifest {
  version: number;
  note?: string;
  groups: ModuleAssetGroup[];
}

export type ReadAssetManifestResult =
  | { ok: true; manifest: ModuleAssetManifest }
  | { ok: false; reason: 'module' | 'missing' | 'invalid'; message: string };

/** 是否启用素材功能需要知道「有没有 assets 目录」，先探一下再读索引 */
async function moduleAssetsDir(layout: DataLayout, moduleId: string): Promise<string | null> {
  const loaded = await loadModule(layout, moduleId);
  if (!loaded.ok) return null;
  const dir = join(layout.modulesDir, loaded.module.dirName, 'assets');
  try {
    const st = await stat(dir);
    return st.isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

/**
 * 读取素材索引。索引缺失或格式不对时返回失败——前端据此隐藏图册入口，
 * 不影响模组本身可玩（素材是增强，不是前置条件）。
 */
export async function readAssetManifest(
  layout: DataLayout,
  moduleId: string,
): Promise<ReadAssetManifestResult> {
  const assetsDir = await moduleAssetsDir(layout, moduleId);
  if (assetsDir === null) {
    return { ok: false, reason: 'module', message: '模组不存在或没有素材目录' };
  }
  const file = join(assetsDir, ASSET_MANIFEST_FILE);
  if (!existsSync(file)) {
    return { ok: false, reason: 'missing', message: '该模组没有素材索引（assets/assets.json）' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return { ok: false, reason: 'invalid', message: '素材索引不是合法 JSON' };
  }
  const parsed = validateManifest(raw);
  if (!parsed.ok) return { ok: false, reason: 'invalid', message: parsed.message };
  return { ok: true, manifest: parsed.manifest };
}

/** 轻量校验：只确认结构有 groups/items 与必要字段，不追求与前端类型一一对齐 */
function validateManifest(
  raw: unknown,
): { ok: true; manifest: ModuleAssetManifest } | { ok: false; message: string } {
  if (typeof raw !== 'object' || raw === null) return { ok: false, message: '索引根必须是对象' };
  const obj = raw as Record<string, unknown>;
  const groups = obj['groups'];
  if (!Array.isArray(groups)) return { ok: false, message: 'groups 必须是数组' };
  const outGroups: ModuleAssetGroup[] = [];
  for (const g of groups) {
    if (typeof g !== 'object' || g === null) return { ok: false, message: 'group 必须是对象' };
    const gg = g as Record<string, unknown>;
    const id = gg['id'];
    const title = gg['title'];
    const kind = gg['kind'];
    if (typeof id !== 'string' || id === '') return { ok: false, message: 'group.id 缺失' };
    if (typeof title !== 'string' || title === '') {
      return { ok: false, message: `group(${id}).title 缺失` };
    }
    if (kind !== 'map' && kind !== 'character') {
      return { ok: false, message: `group(${id}).kind 必须是 map 或 character` };
    }
    const itemsRaw = gg['items'];
    if (!Array.isArray(itemsRaw)) return { ok: false, message: `group(${id}).items 必须是数组` };
    const items: ModuleAssetItem[] = [];
    for (const it of itemsRaw) {
      if (typeof it !== 'object' || it === null) {
        return { ok: false, message: `group(${id}) 的 item 必须是对象` };
      }
      const ii = it as Record<string, unknown>;
      const iid = ii['id'];
      const ititle = ii['title'];
      if (typeof iid !== 'string' || iid === '') {
        return { ok: false, message: `group(${id}) 有 item 缺 id` };
      }
      if (typeof ititle !== 'string' || ititle === '') {
        return { ok: false, message: `group(${id}).item(${iid}).title 缺失` };
      }
      const item: ModuleAssetItem = { id: iid, title: ititle };
      if (typeof ii['en'] === 'string') item.en = ii['en'];
      if (typeof ii['desc'] === 'string') item.desc = ii['desc'];
      if (typeof ii['dm'] === 'string') item.dm = ii['dm'];
      if (typeof ii['player'] === 'string') item.player = ii['player'];
      if (Array.isArray(ii['pages'])) {
        item.pages = ii['pages'].filter((p): p is string => typeof p === 'string');
      }
      items.push(item);
    }
    const group: ModuleAssetGroup = { id, title, kind, items };
    if (typeof gg['desc'] === 'string') group.desc = gg['desc'];
    if (typeof gg['warn'] === 'string') group.warn = gg['warn'];
    outGroups.push(group);
  }
  const version = typeof obj['version'] === 'number' ? obj['version'] : 1;
  const manifest: ModuleAssetManifest = { version, groups: outGroups };
  if (typeof obj['note'] === 'string') manifest.note = obj['note'];
  return { ok: true, manifest };
}

export type ResolveAssetResult =
  | { ok: true; absolutePath: string; contentType: string }
  | { ok: false; reason: 'module' | 'path' | 'not-found' | 'too-large'; message: string };

const CONTENT_TYPES: Record<string, string> = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

/**
 * 把 `<module>/assets/` 内的相对路径解析为真实文件路径。
 *
 * 拒绝规则（任一命中即 path 失败）：空路径、`..` 段、绝对路径、盘符、
 * 白名单外扩展名、解析后越出 assets 根。
 */
export async function resolveAssetFile(
  layout: DataLayout,
  moduleId: string,
  relativePath: string,
): Promise<ResolveAssetResult> {
  const assetsDir = await moduleAssetsDir(layout, moduleId);
  if (assetsDir === null) {
    return { ok: false, reason: 'module', message: '模组不存在或没有素材目录' };
  }

  const raw = relativePath.trim();
  if (raw === '') return { ok: false, reason: 'path', message: '素材路径为空' };
  // 盘符（C:\ 或 C:/）与 UNC 直接拒
  if (/^[a-zA-Z]:/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('//')) {
    return { ok: false, reason: 'path', message: '素材路径不合法' };
  }
  // 统一分隔符后按段检查穿越
  const unified = raw.replace(/\\/g, '/');
  if (unified.split('/').some((seg) => seg === '..')) {
    return { ok: false, reason: 'path', message: '素材路径不合法' };
  }
  if (unified.startsWith('/')) {
    return { ok: false, reason: 'path', message: '素材路径不合法' };
  }

  const root = resolve(assetsDir);
  const target = resolve(root, normalize(unified));
  // 必须仍在 assets 根内（尾部加分隔符，避免 /assetsX 误判命中 /assets）
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  if (target !== root && !target.startsWith(rootPrefix)) {
    return { ok: false, reason: 'path', message: '素材路径不合法' };
  }

  const ext = extname(target).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    return { ok: false, reason: 'path', message: `不支持的素材类型：${ext || '(无扩展名)'}` };
  }

  try {
    const st = await stat(target);
    if (!st.isFile()) return { ok: false, reason: 'not-found', message: '素材不存在' };
    if (st.size > MAX_ASSET_BYTES) {
      return { ok: false, reason: 'too-large', message: '素材文件过大' };
    }
  } catch {
    return { ok: false, reason: 'not-found', message: '素材不存在' };
  }

  return {
    ok: true,
    absolutePath: target,
    contentType: CONTENT_TYPES[ext] ?? 'application/octet-stream',
  };
}

/** 列出 assets 目录下的实际文件名（诊断用：索引写了但文件不在时能查出来） */
export async function listAssetFiles(
  layout: DataLayout,
  moduleId: string,
): Promise<string[] | null> {
  const assetsDir = await moduleAssetsDir(layout, moduleId);
  if (assetsDir === null) return null;
  const out: string[] = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
      if (e.isDirectory()) {
        await walk(join(dir, e.name), rel);
      } else {
        out.push(rel);
      }
    }
  }
  await walk(assetsDir, '');
  return out.sort();
}
