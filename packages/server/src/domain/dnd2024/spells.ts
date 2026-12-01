import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  SpellLibrarySchema,
  SpellSlotTableSchema,
  type Dnd2024ClassId,
  type Spell,
  type SpellLibrary,
  type SpellSlotRow,
  type SpellSlotTable,
} from '@behindveil/shared';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { dnd2024Dir } from './library.js';

/**
 * 法术数据（M16 续作 + M24 扩展）。
 *
 * ## 三套数据，用途不同，**都不含规则书效应正文**
 *
 * 1. `spells/<classId>.json` —— **职业法术列表**（M16）：名称、环阶、学派、
 *    是否专注/仪式/材料。用于升级推荐「选哪几道法术」。
 * 2. `spells/mechanics.json` —— **法术机制库**（M24）：391 条法术的完整机制字段
 *    （施法时间、距离、成分、持续时间、豁免、攻击、伤害骰与类型、效应区域、升环）。
 *    用于施法引擎真的把一道法术算出来。
 * 3. `spell-slots.json` —— **法术位表**（M24）：六个施法职业（M25 起含牧师）每级每环的法术位数。
 *
 * 为什么分成几套而不是合并：职业列表是「这个职业能选什么」（升级推荐用），
 * 机制库是「这道法术怎么算」（战斗用）。合并会让升级推荐被迫读 391 条机制数据，
 * 而战斗又不需要按职业分组。三份数据都以 `Spell.id` / 中文名对齐。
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
  mechanicsCache.clear();
  slotCache.clear();
}

/** 法术机制库的缓存（与职业列表分开：两者 TTL 相同但文件不同） */
const mechanicsCache = new Map<string, { library: SpellLibrary | null; at: number }>();

/**
 * 装载法术机制库（M24）。
 *
 * 缺失时返回 `null` 而不是抛错——与 `loadDnd2024Data` / `loadClassSpells` 同一口径：
 * 规则数据缺失不该让整局游戏起不来，只是「施法」功能不可用（KP 仍可用叙事绕）。
 */
export async function loadSpellLibrary(layout: DataLayout): Promise<SpellLibrary | null> {
  const path = join(dnd2024Dir(layout), 'spells', 'mechanics.json');
  const hit = mechanicsCache.get(path);
  if (hit && Date.now() - hit.at < TTL) return hit.library;
  let library: SpellLibrary | null = null;
  try {
    const parsed = SpellLibrarySchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
    if (parsed.success) {
      library = parsed.data;
    } else {
      console.warn(`[dnd2024] 法术机制库不合法，已忽略：${path}`);
    }
  } catch {
    library = null;
  }
  mechanicsCache.set(path, { library, at: Date.now() });
  return library;
}

/** 法术位表的缓存 */
const slotCache = new Map<string, { table: SpellSlotTable | null; at: number }>();

/** 装载法术位表（M24）；缺失返回 null（施法时按「无位可用」处理，不崩） */
export async function loadSpellSlots(layout: DataLayout): Promise<SpellSlotTable | null> {
  const path = join(dnd2024Dir(layout), 'spell-slots.json');
  const hit = slotCache.get(path);
  if (hit && Date.now() - hit.at < TTL) return hit.table;
  let table: SpellSlotTable | null = null;
  try {
    const parsed = SpellSlotTableSchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
    table = parsed.success ? parsed.data : null;
  } catch {
    table = null;
  }
  slotCache.set(path, { table, at: Date.now() });
  return table;
}

/**
 * 按 id 或中文名查法术（施法入口用）。
 *
 * 两个键都收：客户端传 id（英文 slug）最稳，但 KP 与玩家更可能说中文名。
 * 中文名匹配做去空白处理；不做繁简转换（需要额外依赖，且规则书本身是简体）。
 */
export function findSpell(library: SpellLibrary, key: string): Spell | undefined {
  const needle = key.trim();
  if (needle === '') return undefined;
  return (
    library.spells.find((s) => s.id === needle) ??
    library.spells.find((s) => s.name === needle) ??
    library.spells.find((s) => s.enName.toLowerCase() === needle.toLowerCase())
  );
}

/**
 * 该职业在该等级的法术位表行（`SpellSlotRow`）。
 *
 * 数据缺失、职业不是施法者、等级越界时返回 undefined——调用方据此判「没有法术位数据」。
 * **不在这里做兼职累加**（ADR-2026-10-30 明确不做，六职业单职业够用）。
 */
export function spellSlotRowFor(
  table: SpellSlotTable,
  classId: Dnd2024ClassId,
  level: number,
): SpellSlotRow | undefined {
  const rows = table.classes[classId];
  if (rows === undefined) return undefined;
  const lv = Math.max(1, Math.min(20, Math.trunc(level)));
  return rows.find((r) => r.level === lv);
}

/**
 * 该职业在该等级、该环阶的规则法术位数。
 *
 * 只回答「规则允许几个」，**不回答「现在还剩几个」**——后者要读状态板的
 * `resources`（`SPELL_SLOT_RESOURCE_NAMES` 约定名），由网关做。
 */
export function slotsAtLevel(
  table: SpellSlotTable,
  classId: Dnd2024ClassId,
  level: number,
  spellLevel: number,
): number {
  if (spellLevel < 1 || spellLevel > 9) return 0;
  const row = spellSlotRowFor(table, classId, level);
  return row?.slots[spellLevel - 1] ?? 0;
}

/**
 * 该职业在指定等级能用的最高法术环阶。
 *
 * 全施法者：奇数职业等级解锁新环（1→1 环，3→2 环，5→3 环…17→9 环）。
 * 半施法者（圣武士，**2024 口径**）：1 级就有一环（该级获得「施法」特性），
 * 之后 5/9/13/17 各进一环，封顶 5 环。
 *
 * 口径更正（M24）：这里曾按 2014 的「2 级才施法」写成 1 级返回 0，
 * 与规则书源表冲突（`角色职业/圣武士/圣武士.htm` 第 1 级行一环列写的是 **2**）。
 * 2024 版把圣武士的施法特性提前到 1 级——数据是权威，记忆不是。
 */
export function maxSpellLevelFor(classId: Dnd2024ClassId, level: number): number {
  const lv = Math.max(1, Math.min(20, Math.trunc(level)));
  if (classId === 'paladin') {
    // 半施法者的节奏不是等差的：一环在 1 级，之后 5/9/13/17 各进一环。
    // 用显式表而不是公式——公式会把 5 级算成 1 环（实测踩过）。
    const steps: Array<[number, number]> = [
      [17, 5],
      [13, 4],
      [9, 3],
      [5, 2],
      [1, 1],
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
