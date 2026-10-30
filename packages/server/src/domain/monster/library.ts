import { readFile, readdir, unlink, writeFile, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MonsterCardSchema,
  MonsterCardInputSchema,
  type MonsterCard,
  type Monster,
  type MonsterCardInput,
} from '@behindveil/shared';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { rollDice } from '../dice/evaluator.js';
import { createCsprngRandom, type RandomSource } from '../dice/random.js';

/**
 * 怪物卡库（M15）。
 *
 * 一张卡 = 一个模板（地精 AC15 / HP 2d6 / 攻击 +4 / 伤害 1d6+2）。
 * 放到桌上才生成实例（mon-goblin-1..3），各自独立掉血——这样一次遭遇里
 * 三只地精不会共享同一条血条。
 *
 * 存 `data/monster-cards/<id>.json`，与角色卡库同思路：文件即真相，无数据库。
 */

/** 文件名/ id 的合法字符（防路径穿越，与角色卡库同口径） */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isValidMonsterCardId(id: string): boolean {
  return ID_PATTERN.test(id);
}

/** 由名字生成稳定 id（中文按拼音不可行，退化为时间戳后缀保唯一） */
export function deriveMonsterCardId(name: string, now = Date.now()): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = ascii === '' ? 'mon' : ascii.slice(0, 40);
  return `${base}-${now.toString(36).slice(-6)}`;
}

function cardPath(layout: DataLayout, id: string): string {
  if (!isValidMonsterCardId(id)) throw new RangeError(`非法怪物卡 id：${id}`);
  return join(layout.monsterCardsDir, `${id}.json`);
}

/** 原子写（先临时文件再 rename，TDD §6 持久化约定） */
async function writeJson(file: string, data: unknown): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

export type SaveMonsterCardResult =
  { ok: true; card: MonsterCard } | { ok: false; message: string };

/** 建卡（id 与 createdAt 由服务端生成；已存在同 id 则覆盖同名卡） */
export async function saveMonsterCard(
  layout: DataLayout,
  input: MonsterCardInput,
  opts: { id?: string; now?: string } = {},
): Promise<SaveMonsterCardResult> {
  const parsed = MonsterCardInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? '怪物卡字段不合法' };
  }
  const now = opts.now ?? new Date().toISOString();
  const id = opts.id ?? deriveMonsterCardId(parsed.data.name, Date.parse(now) || Date.now());
  const card = MonsterCardSchema.parse({ ...parsed.data, id, createdAt: now });
  await writeJson(cardPath(layout, id), card);
  return { ok: true, card };
}

export async function readMonsterCard(layout: DataLayout, id: string): Promise<MonsterCard | null> {
  if (!isValidMonsterCardId(id)) return null;
  try {
    const raw = await readFile(cardPath(layout, id), 'utf8');
    const parsed = MonsterCardSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function listMonsterCards(layout: DataLayout): Promise<MonsterCard[]> {
  let names: string[];
  try {
    names = await readdir(layout.monsterCardsDir);
  } catch {
    return [];
  }
  const cards: MonsterCard[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const card = await readMonsterCard(layout, name.slice(0, -'.json'.length));
    if (card) cards.push(card);
  }
  return cards.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

export async function deleteMonsterCard(layout: DataLayout, id: string): Promise<boolean> {
  if (!isValidMonsterCardId(id)) return false;
  try {
    await unlink(cardPath(layout, id));
    return true;
  } catch {
    return false;
  }
}

/**
 * 从怪物卡并入实例的字段集合。
 *
 * `id`/`name`/`ac`/`hp`/`attackBonus`/`cardId` 不在这里——它们不是「原样拷贝」，
 * 而是在 `spawnMonsters` 里按实例语义重新生成（名字带序号、HP 由骰式掷出）。
 */
type CopiedCardFields = Partial<
  Pick<
    Monster,
    | 'cr'
    | 'damageExpr'
    | 'damageType'
    | 'speedFt'
    | 'attacksPerTurn'
    | 'reachFt'
    | 'size'
    | 'initiativeBonus'
    | 'resistances'
    | 'immunities'
    | 'vulnerabilities'
    | 'ranged'
    | 'spells'
    | 'notes'
  >
>;

/**
 * 收集「卡 → 实例」要拷贝的字段（**唯一一处**）。
 *
 * 以后卡上加字段，只改这里 + `CopiedCardFields` 的类型清单，`spawnMonsters`
 * 的循环不用动——这样不会再出现「加了卡字段但忘了拷到实例」的静默漏拷
 * （T-M20-11 / T-M22-05 连续两批都是这么漏的）。
 *
 * 两点约定：
 * 1. **逐字段条件展开**，不要整对象展开（`...card` 会把 `id`/`createdAt`/`hpExpr`/
 *    `source` 这些卡专用字段带进实例，且会让实例多出 schema 里没有的属性）；
 *    条件展开同时保证「卡上没有的字段，实例上也不出现」——老卡/老存档读回时
 *    不会凭空长出属性。
 * 2. **复合字段必须浅拷贝**（数组 `[...]`、对象 `{...}`）：卡上只有原始值，
 *    一层就够。不拷引用的话，同卡多只实例会与卡本身共用同一个数组/对象，
 *    任何一处 `push` / 改属性都会污染全部实例（T-M22-06）。
 */
function copyCardFields(card: MonsterCard): CopiedCardFields {
  return {
    ...(card.damageExpr !== undefined ? { damageExpr: card.damageExpr } : {}),
    ...(card.damageType !== undefined ? { damageType: card.damageType } : {}),
    ...(card.cr !== undefined ? { cr: card.cr } : {}),
    ...(card.speedFt !== undefined ? { speedFt: card.speedFt } : {}),
    ...(card.attacksPerTurn !== undefined ? { attacksPerTurn: card.attacksPerTurn } : {}),
    ...(card.reachFt !== undefined ? { reachFt: card.reachFt } : {}),
    ...(card.size !== undefined ? { size: card.size } : {}),
    ...(card.initiativeBonus !== undefined ? { initiativeBonus: card.initiativeBonus } : {}),
    ...(card.resistances !== undefined ? { resistances: [...card.resistances] } : {}),
    ...(card.immunities !== undefined ? { immunities: [...card.immunities] } : {}),
    ...(card.vulnerabilities !== undefined ? { vulnerabilities: [...card.vulnerabilities] } : {}),
    ...(card.ranged !== undefined ? { ranged: { ...card.ranged } } : {}),
    // 法术 id 列表必须浅拷贝：同卡多只实例共用同一个数组，
    // 任何一处改动都会污染全部实例（与 resistances 同一口径）
    ...(card.spells !== undefined ? { spells: [...card.spells] } : {}),
    ...(card.notes !== undefined ? { notes: card.notes } : {}),
  };
}

/**
 * 把一张怪物卡放到桌上 → 生成 count 只实例。
 *
 * HP 由**服务端**按卡上的 `hpExpr` 掷出（`2d6` → 实际血量），AI 与玩家都不传数值。
 * 实例 id 带序号（`goblin-1`、`goblin-2`），与已有怪物不冲突。
 */
export function spawnMonsters(
  card: MonsterCard,
  count: number,
  existing: Record<string, Monster> | undefined,
  random: RandomSource = createCsprngRandom(),
): { added: Monster[]; monsters: Record<string, Monster> } {
  const current = { ...(existing ?? {}) };
  const base = card.id.replace(/[^a-z0-9-]/g, '').slice(0, 40) || 'mon';
  const added: Monster[] = [];
  let seq = 1;
  for (let i = 0; i < count; i += 1) {
    while (current[`${base}-${seq}`] !== undefined) seq += 1;
    const id = `${base}-${seq}`;
    const roll = rollDice(card.hpExpr, { random });
    // HP 至少 1：骰式可能掷出 0（如 1d4-1），0 血怪物一放上来就倒地很别扭
    const max = Math.max(1, roll.total);
    const monster: Monster = {
      id,
      name: count > 1 ? `${card.name} ${seq}` : card.name,
      ac: card.ac,
      hp: { max, current: max },
      attackBonus: card.attackBonus,
      // 卡字段全量并入。**每只实例各调一次**（不能提到循环外只调一次）：
      // 复合字段的浅拷贝正是靠每次调用产生新数组/新对象来做到「实例之间不共享引用」。
      ...copyCardFields(card),
      cardId: card.id,
    };
    current[id] = monster;
    added.push(monster);
    seq += 1;
  }
  return { added, monsters: current };
}
