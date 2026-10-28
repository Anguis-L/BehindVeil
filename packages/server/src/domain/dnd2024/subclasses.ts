import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Dnd2024ClassId } from '@behindveil/shared';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { dnd2024Dir } from './library.js';

/**
 * 子职数据（M16 续作）。
 *
 * 只存「第几级拿到什么特性名」——规则正文不进仓库。用途有两个：
 * 1. 3 级选子职时给出**候选清单**（这是新玩家最容易卡住的一次决策）；
 * 2. 已选子职时，升级提示该等级的子职特性。
 */

export const SubclassFeatureSchema = z.object({
  level: z.number().int().min(1).max(20),
  name: z.string().min(1),
});
export type SubclassFeature = z.infer<typeof SubclassFeatureSchema>;

export const SubclassSchema = z.object({
  id: z.string().min(1),
  classId: z.enum(['fighter', 'bard', 'wizard', 'sorcerer', 'druid', 'paladin']),
  name: z.string().min(1),
  features: z.array(SubclassFeatureSchema),
  source: z.string().default(''),
});
export type Subclass = z.infer<typeof SubclassSchema>;

const cache = new Map<string, { list: Subclass[]; at: number }>();
const TTL = 60_000;

/** 载入某职业的全部子职（按名字排序） */
export async function loadSubclasses(
  layout: DataLayout,
  classId: Dnd2024ClassId,
): Promise<Subclass[]> {
  const dir = join(dnd2024Dir(layout), 'subclasses');
  const hit = cache.get(dir);
  if (hit && Date.now() - hit.at < TTL && hit.list.some((s) => s.classId === classId)) {
    return hit.list.filter((s) => s.classId === classId);
  }
  let files: string[] = [];
  try {
    files = await readdir(dir);
  } catch {
    files = [];
  }
  const all: Subclass[] = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      const parsed = SubclassSchema.safeParse(JSON.parse(await readFile(join(dir, f), 'utf8')));
      if (parsed.success) all.push(parsed.data);
      else console.warn(`[dnd2024] 子职数据不合法，已跳过：${f}`);
    } catch {
      // 坏文件不影响其他子职
    }
  }
  cache.set(dir, { list: all, at: Date.now() });
  return all
    .filter((s) => s.classId === classId)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

export function clearSubclassCache(): void {
  cache.clear();
}

/** 该职业在哪个等级选子职（由子职特性里最早的一级决定） */
export function subclassLevelOf(subs: Subclass[]): number | null {
  let min: number | null = null;
  for (const s of subs) {
    for (const f of s.features) {
      if (min === null || f.level < min) min = f.level;
    }
  }
  return min;
}

/** 指定等级会拿到的子职特性名（已选子职时用） */
export function subclassFeaturesAt(subs: Subclass[], subclassId: string, level: number): string[] {
  const sub = subs.find((s) => s.id === subclassId || s.name === subclassId);
  if (!sub) return [];
  return sub.features.filter((f) => f.level === level).map((f) => f.name);
}
