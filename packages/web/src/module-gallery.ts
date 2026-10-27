/**
 * 模组图册的纯逻辑（与 Vue 组件解耦，便于单测）。
 *
 * 组件只管渲染，这里管三件容易出错的事：
 * 1. **素材 URL 拼装**：多段路径逐段 encodeURIComponent——官方地图文件名带空格与括号
 *    （`The Sword Coast (Player).webp`），整段编码会把 `/` 也编码掉，必须逐段处理。
 * 2. **索引形状校验**：服务端返回什么都要能安全渲染，缺字段不能抛异常。
 * 3. **地图版本切换**：默认 DM 版，切到不存在的版本要退化而不是渲染空图。
 */

export interface ModuleAssetItem {
  id: string;
  title: string;
  en?: string;
  desc?: string;
  dm?: string;
  player?: string;
  pages?: string[];
}

export type MapVariant = 'dm' | 'player';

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

/**
 * 把模组内素材相对路径拼成只读素材路由。
 *
 * 逐段编码是关键：`maps/The Sword Coast (Player).webp`
 * → `/modules/<id>/assets/maps/The%20Sword%20Coast%20(Player).webp`
 */
export function assetUrl(moduleId: string, relPath: string): string {
  const segs = relPath
    .split('/')
    .filter((s) => s !== '')
    .map((seg) => encodeURIComponent(seg));
  return `/modules/${encodeURIComponent(moduleId)}/assets/${segs.join('/')}`;
}

/** 取某张地图在指定版本下的相对路径；该版本不存在返回 null */
export function mapPathFor(item: ModuleAssetItem, variant: MapVariant): string | null {
  const rel = variant === 'dm' ? item.dm : item.player;
  return rel !== undefined && rel !== '' ? rel : null;
}

/**
 * 解析切换目标：请求的版本没有图时，退回到有的那一版。
 * 两版都没有返回 null（组件渲染「这一版没有提供」）。
 */
export function resolveMapVariant(item: ModuleAssetItem, want: MapVariant): MapVariant | null {
  if (mapPathFor(item, want) !== null) return want;
  const other: MapVariant = want === 'dm' ? 'player' : 'dm';
  if (mapPathFor(item, other) !== null) return other;
  return null;
}

/** 是否两版都有（决定要不要显示切换标签） */
export function hasBothVariants(item: ModuleAssetItem): boolean {
  return mapPathFor(item, 'dm') !== null && mapPathFor(item, 'player') !== null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function parseItem(raw: unknown): ModuleAssetItem | null {
  if (!isRecord(raw)) return null;
  const id = raw['id'];
  const title = raw['title'];
  if (typeof id !== 'string' || id === '') return null;
  if (typeof title !== 'string' || title === '') return null;
  const item: ModuleAssetItem = { id, title };
  if (typeof raw['en'] === 'string') item.en = raw['en'];
  if (typeof raw['desc'] === 'string') item.desc = raw['desc'];
  if (typeof raw['dm'] === 'string' && raw['dm'] !== '') item.dm = raw['dm'];
  if (typeof raw['player'] === 'string' && raw['player'] !== '') item.player = raw['player'];
  if (Array.isArray(raw['pages'])) {
    const pages = raw['pages'].filter((p): p is string => typeof p === 'string' && p !== '');
    if (pages.length > 0) item.pages = pages;
  }
  return item;
}

/**
 * 把服务端响应解析成清单；结构不对或没有任何可渲染项时返回 null
 * （组件据此整块隐藏——素材是增强项，不该因格式问题把页面弄坏）。
 */
export function parseManifest(raw: unknown): ModuleAssetManifest | null {
  if (!isRecord(raw)) return null;
  const groupsRaw = raw['groups'];
  if (!Array.isArray(groupsRaw)) return null;

  const groups: ModuleAssetGroup[] = [];
  for (const g of groupsRaw) {
    if (!isRecord(g)) continue;
    const id = g['id'];
    const title = g['title'];
    const kind = g['kind'];
    if (typeof id !== 'string' || id === '') continue;
    if (typeof title !== 'string' || title === '') continue;
    if (kind !== 'map' && kind !== 'character') continue;
    const itemsRaw = g['items'];
    if (!Array.isArray(itemsRaw)) continue;
    const items = itemsRaw.map(parseItem).filter((x): x is ModuleAssetItem => x !== null);
    if (items.length === 0) continue;
    const group: ModuleAssetGroup = { id, title, kind, items };
    if (typeof g['desc'] === 'string') group.desc = g['desc'];
    if (typeof g['warn'] === 'string') group.warn = g['warn'];
    groups.push(group);
  }

  if (groups.length === 0) return null;
  const version = typeof raw['version'] === 'number' ? raw['version'] : 1;
  const manifest: ModuleAssetManifest = { version, groups };
  if (typeof raw['note'] === 'string') manifest.note = raw['note'];
  return manifest;
}

/** 按类型取分组（组件渲染两段用） */
export function groupsOfKind(
  manifest: ModuleAssetManifest | null,
  kind: 'map' | 'character',
): ModuleAssetGroup[] {
  if (manifest === null) return [];
  return manifest.groups.filter((g) => g.kind === kind);
}
