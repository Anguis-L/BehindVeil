import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Dnd2024ClassId } from '@behindveil/shared';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { dnd2024Dir } from './library.js';

/**
 * 法术数据（M16 续作）。
 *
 * 只存**名称与结构**：环阶、学派、是否专注/仪式/材料。法术描述正文不进仓库。
 * 升级推荐靠「学派 → 用途」的映射给具体法术名，而不是泛泛地说「选个控制法术」。
 */

export const SpellEntrySchema = z.object({
  level: z.number().int().min(0).max(9),
  name: z.string().min(1),
  enName: z.string().default(''),
  school: z.string().min(1),
  concentration: z.boolean().default(false),
  ritual: z.boolean().default(false),
  material: z.boolean().default(false),
});
export type SpellEntry = z.infer<typeof SpellEntrySchema>;

export const ClassSpellListSchema = z.object({
  classId: z.string().min(1),
  name: z.string().min(1),
  source: z.string().default(''),
  spells: z.array(SpellEntrySchema),
});
export type ClassSpellList = z.infer<typeof ClassSpellListSchema>;

const cache = new Map<string, { list: ClassSpellList | null; at: number }>();
const TTL = 60_000;

export async function loadClassSpells(
  layout: DataLayout,
  classId: Dnd2024ClassId,
): Promise<ClassSpellList | null> {
  const path = join(dnd2024Dir(layout), 'spells', `${classId}.json`);
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < TTL) return hit.list;
  let list: ClassSpellList | null = null;
  try {
    const parsed = ClassSpellListSchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
    list = parsed.success ? parsed.data : null;
  } catch {
    list = null;
  }
  cache.set(path, { list, at: Date.now() });
  return list;
}

export function clearSpellCache(): void {
  cache.clear();
}

/**
 * 该职业在指定等级能用的最高法术环阶。
 *
 * 全施法者：奇数职业等级解锁新环（1→1 环，3→2 环，5→3 环…17→9 环）。
 * 半施法者（圣武士）：2 级才有一环，之后每 4 级进一环。
 */
export function maxSpellLevelFor(classId: Dnd2024ClassId, level: number): number {
  const lv = Math.max(1, Math.min(20, Math.trunc(level)));
  if (classId === 'paladin') {
    // 半施法者的节奏不是等差的：1 环在 2 级，之后 5/9/13/17 各进一环。
    // 用显式表而不是公式——公式会把 5 级算成 1 环（实测踩过）。
    const steps: Array<[number, number]> = [
      [17, 5],
      [13, 4],
      [9, 3],
      [5, 2],
      [2, 1],
    ];
    for (const [minLevel, spellLevel] of steps) {
      if (lv >= minLevel) return spellLevel;
    }
    return 0;
  }
  if (lv < 1) return 0;
  return Math.min(9, Math.floor((lv + 1) / 2));
}

/** 学派 → 用途标签（原创说明，用来给推荐找理由） */
export const SCHOOL_ROLE: Record<string, { role: string; why: string }> = {
  防护: { role: '保命', why: '防护系最直接的价值是少挨伤害/少吃控制，是施法者最不该省的一环' },
  惑控: { role: '控制', why: '惑控系能让敌人整轮做不了事，性价比往往高于多点伤害' },
  幻术: { role: '扰乱', why: '幻术制造假象与误导，能在不开战的情况下解决问题' },
  塑能: { role: '伤害', why: '塑能系的伤害稳定可预期，缺输出时优先补这里' },
  咒法: { role: '位移/召唤', why: '咒法系管位移、召唤与地形，能把战场搬到对己方有利的位置' },
  预言: { role: '情报', why: '预言系让你提前知道答案，等于把风险挪到掷骰之前' },
  变化: { role: '增益/变形', why: '变化系改的是属性与形态，适合补队伍的短板能力' },
  死灵: { role: '削弱', why: '死灵系以减益与消耗为主，打消耗战比硬拼更稳' },
};

/**
 * 从法术表里挑推荐：优先「控制 + 保命 + 伤害」三类各一，且不重复学派。
 *
 * 只在新环阶解锁时值得推荐（否则等于让玩家重复抄已有环阶的法术）。
 */
export function suggestSpells(
  list: ClassSpellList,
  classLevel: number,
): Array<{
  name: string;
  level: number;
  school: string;
  role: string;
  why: string;
}> {
  const maxLevel = maxSpellLevelFor(list.classId as Dnd2024ClassId, classLevel);
  if (maxLevel <= 0) return [];
  // 优先推「刚好新解锁」的那一环；该环没有可选时退回上一环
  const focusLevels = [maxLevel, maxLevel - 1].filter((l) => l >= 1);
  const out: Array<{ name: string; level: number; school: string; role: string; why: string }> = [];
  const usedSchools = new Set<string>();
  const priorityRoles = ['控制', '保命', '伤害'];

  for (const role of priorityRoles) {
    for (const lv of focusLevels) {
      const hit = list.spells.find((s) => {
        if (s.level !== lv) return false;
        const meta = SCHOOL_ROLE[s.school];
        if (!meta || meta.role !== role) return false;
        if (usedSchools.has(s.school)) return false;
        return true;
      });
      if (hit) {
        const meta = SCHOOL_ROLE[hit.school]!;
        usedSchools.add(hit.school);
        out.push({
          name: hit.name,
          level: hit.level,
          school: hit.school,
          role,
          why: meta.why + (hit.concentration ? '（注意：需要专注，被打断就没了）' : ''),
        });
        break;
      }
    }
  }
  return out;
}
