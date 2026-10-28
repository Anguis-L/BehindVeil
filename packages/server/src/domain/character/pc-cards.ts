import { readFile, readdir, unlink, writeFile, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { PCSheetSchema, type PCSheet } from '@behindveil/shared';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { z } from 'zod';

/**
 * 人物卡库（M15）。
 *
 * 解决的问题：PC 的 sheet 此前只存在「某个房间的某次声明」里——换个房间、
 * 换个人、或者房间重建，角色就没了。玩家每次都要重新填一遍六维。
 *
 * 现在：把 sheet 存成一张卡（`data/pc-cards/<id>.json`），可以反复载入到任意房间
 * 的任意成员。卡里只存**角色本身**（规则书、六维、熟练、AC、HP 上限），
 * 不存当前 HP——那是状态板的事，不该被一张卡带进下一场冒险。
 */

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const PcCardSchema = z.object({
  id: z.string().min(1).max(64),
  /** 展示名（缺省取 sheet.playerName） */
  name: z.string().min(1).max(60),
  sheet: PCSheetSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PcCard = z.infer<typeof PcCardSchema>;

/** 建卡/改卡入参（id 与时间由服务端生成） */
export const PcCardInputSchema = z.object({
  name: z.string().min(1).max(60).optional(),
  sheet: PCSheetSchema,
  /** 给定时覆盖同 id 的卡（改卡），否则新建 */
  id: z.string().min(1).max(64).optional(),
});
export type PcCardInput = z.infer<typeof PcCardInputSchema>;

export function isValidPcCardId(id: string): boolean {
  return ID_PATTERN.test(id);
}

function cardPath(layout: DataLayout, id: string): string {
  if (!isValidPcCardId(id)) throw new RangeError(`非法人物卡 id：${id}`);
  return join(layout.pcCardsDir, `${id}.json`);
}

async function writeJson(file: string, data: unknown): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

/** 由角色名生成 id（中文名退化为 pc-<时间戳后缀>） */
export function derivePcCardId(name: string, now = Date.now()): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = ascii === '' ? 'pc' : ascii.slice(0, 40);
  return `${base}-${now.toString(36).slice(-6)}`;
}

/**
 * 保存人物卡。
 *
 * 刻意**重置当前 HP 到满值**：卡是「角色模板」，不是存档。否则一个残血角色
 * 被载入下一场冒险时会莫名其妙地半血开局——那是状态板该管的事。
 */
export async function savePcCard(
  layout: DataLayout,
  input: PcCardInput,
  now = new Date().toISOString(),
): Promise<{ ok: true; card: PcCard } | { ok: false; message: string }> {
  const parsed = PcCardInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? '人物卡字段不合法' };
  }
  const { sheet } = parsed.data;
  const fullHp = normalizeSheetForCard(sheet);
  const name = parsed.data.name ?? (fullHp.playerName || '未命名角色');
  const id = parsed.data.id ?? derivePcCardId(name, Date.parse(now) || Date.now());
  if (!isValidPcCardId(id)) return { ok: false, message: `非法人物卡 id：${id}` };

  const existing = await readPcCard(layout, id);
  const card: PcCard = PcCardSchema.parse({
    id,
    name,
    sheet: fullHp,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  });
  await writeJson(cardPath(layout, id), card);
  return { ok: true, card };
}

/** 卡里的角色一律满血满资源（见 savePcCard 注释） */
export function normalizeSheetForCard(sheet: PCSheet): PCSheet {
  if (sheet.rulebook === 'dnd5e') {
    return { ...sheet, hp: { max: sheet.hp.max, current: sheet.hp.max } };
  }
  return sheet;
}

export async function readPcCard(layout: DataLayout, id: string): Promise<PcCard | null> {
  if (!isValidPcCardId(id)) return null;
  try {
    const raw = await readFile(cardPath(layout, id), 'utf8');
    const parsed = PcCardSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function listPcCards(layout: DataLayout): Promise<PcCard[]> {
  let names: string[];
  try {
    names = await readdir(layout.pcCardsDir);
  } catch {
    return [];
  }
  const cards: PcCard[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const card = await readPcCard(layout, name.slice(0, -'.json'.length));
    if (card) cards.push(card);
  }
  return cards.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

export async function deletePcCard(layout: DataLayout, id: string): Promise<boolean> {
  if (!isValidPcCardId(id)) return false;
  try {
    await unlink(cardPath(layout, id));
    return true;
  } catch {
    return false;
  }
}
