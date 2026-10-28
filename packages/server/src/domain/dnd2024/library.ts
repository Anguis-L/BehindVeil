import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ClassDefinitionSchema,
  DND2024_CLASS_IDS,
  ProgressionTableSchema,
  type ClassDefinition,
  type Dnd2024ClassId,
  type ProgressionTable,
} from '@behindveil/shared';
import type { DataLayout } from '../../adapters/storage/layout.js';

/**
 * 5e 2024 规则数据装载（M16）。
 *
 * 数据是**只读**的：`data/dnd2024/` 下的 JSON 由构建期生成（见
 * `examples/dnd2024/`），运行时不写。缺文件时返回 null 而不是抛错——规则数据
 * 缺失不该让整局游戏起不来，只是升级/建议功能不可用。
 */

export interface Dnd2024Data {
  classes: Map<Dnd2024ClassId, ClassDefinition>;
  progression: ProgressionTable | null;
}

const cache = new Map<string, { data: Dnd2024Data; at: number }>();
/** 缓存 60 秒：数据是静态的，但测试会临时造目录，不能永久缓存 */
const CACHE_TTL_MS = 60_000;

async function readJson(path: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

export function dnd2024Dir(layout: DataLayout): string {
  return join(layout.root, 'dnd2024');
}

export async function loadDnd2024Data(layout: DataLayout): Promise<Dnd2024Data> {
  const dir = dnd2024Dir(layout);
  const hit = cache.get(dir);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;

  const classes = new Map<Dnd2024ClassId, ClassDefinition>();
  let files: string[] = [];
  try {
    files = await readdir(join(dir, 'classes'));
  } catch {
    files = [];
  }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const raw = await readJson(join(dir, 'classes', f));
    const parsed = ClassDefinitionSchema.safeParse(raw);
    if (parsed.success) classes.set(parsed.data.id, parsed.data);
    else console.warn(`[dnd2024] 职业数据不合法，已跳过：${f}`);
  }

  const rawTable = await readJson(join(dir, 'progression.json'));
  const table = ProgressionTableSchema.safeParse(rawTable);
  const data: Dnd2024Data = {
    classes,
    progression: table.success ? table.data : null,
  };
  cache.set(dir, { data, at: Date.now() });
  return data;
}

/** 测试用：清缓存（临时目录会被删，缓存必须能失效） */
export function clearDnd2024Cache(): void {
  cache.clear();
}

export function listClassIds(): readonly Dnd2024ClassId[] {
  return DND2024_CLASS_IDS;
}
