import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Dnd5eSheet } from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../../adapters/storage/layout.js';
import {
  deletePcCard,
  listPcCards,
  normalizeSheetForCard,
  readPcCard,
  savePcCard,
} from './pc-cards.js';

/**
 * 人物卡库（M15）：让角色能存下来、跨房间复用。
 *
 * 关键设计：卡是"角色模板"不是"存档"——存卡时把当前 HP 归满，
 * 免得残血角色被载入下一场冒险时半血开局。
 */

let root: string;
let layout: DataLayout;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bv-pc-'));
  layout = createDataLayout(root);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const SHEET: Dnd5eSheet = {
  rulebook: 'dnd5e',
  playerName: '阿尔德里克',
  occupation: '人类战士',
  abilities: { str: 16, dex: 13, con: 14, int: 12, wis: 13, cha: 8 },
  proficiencyBonus: 2,
  ac: 16,
  hp: { max: 12, current: 7 },
  proficientSkills: ['运动', '察觉'],
  proficientSaves: ['str', 'con'],
};

describe('保存与读取', () => {
  it('存卡后能读回，六维与熟练完整', async () => {
    const saved = await savePcCard(layout, { sheet: SHEET });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const card = await readPcCard(layout, saved.card.id);
    expect(card?.name).toBe('阿尔德里克');
    const sheet = card?.sheet;
    expect(sheet?.rulebook).toBe('dnd5e');
    if (sheet?.rulebook === 'dnd5e') {
      expect(sheet.abilities.str).toBe(16);
      expect(sheet.proficiencyBonus).toBe(2);
      expect(sheet.ac).toBe(16);
      expect(sheet.proficientSkills).toEqual(['运动', '察觉']);
    }
  });

  it('存卡时当前 HP 归满（卡是模板，不是存档）', async () => {
    const saved = await savePcCard(layout, { sheet: SHEET });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const sheet = saved.card.sheet;
    if (sheet.rulebook !== 'dnd5e') throw new Error('规则书不对');
    expect(sheet.hp.current).toBe(12);
    expect(sheet.hp.max).toBe(12);
  });

  it('自定义名字覆盖 playerName 作为卡名', async () => {
    const saved = await savePcCard(layout, { sheet: SHEET, name: '老兵阿尔德里克' });
    expect(saved.ok && saved.card.name).toBe('老兵阿尔德里克');
  });

  it('指定 id 时覆盖同 id 的卡（改卡，createdAt 保留）', async () => {
    const first = await savePcCard(layout, { sheet: SHEET }, '2026-01-01T00:00:00.000Z');
    if (!first.ok) throw new Error('首次保存失败');
    const second = await savePcCard(
      layout,
      { sheet: { ...SHEET, ac: 18 }, id: first.card.id },
      '2026-02-02T00:00:00.000Z',
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.card.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(second.card.updatedAt).toBe('2026-02-02T00:00:00.000Z');
    const sheet = second.card.sheet;
    if (sheet.rulebook === 'dnd5e') expect(sheet.ac).toBe(18);
  });

  it('COC7 卡也能存（多规则书）', async () => {
    const coc = {
      rulebook: 'coc7' as const,
      playerName: '调查员',
      occupation: '记者',
      str: 50,
      con: 60,
      siz: 55,
      dex: 65,
      app: 50,
      int: 70,
      pow: 55,
      edu: 75,
      luck: 45,
      hp: 11,
      mp: 11,
      san: 55,
      db: '0',
      build: '0',
      skills: { 侦查: 60 },
    };
    const saved = await savePcCard(layout, { sheet: coc as never });
    expect(saved.ok).toBe(true);
  });

  it('非法 id 不读文件（防路径穿越）', async () => {
    expect(await readPcCard(layout, '../etc/passwd')).toBeNull();
    expect(await deletePcCard(layout, '../x')).toBe(false);
  });
});

describe('列表与删除', () => {
  it('列出全部卡并按名字排序', async () => {
    await savePcCard(layout, { sheet: SHEET, name: 'B 角色' });
    await savePcCard(layout, { sheet: SHEET, name: 'A 角色' });
    const cards = await listPcCards(layout);
    expect(cards.map((c) => c.name)).toEqual(['A 角色', 'B 角色']);
  });

  it('删卡', async () => {
    const saved = await savePcCard(layout, { sheet: SHEET });
    if (!saved.ok) throw new Error('保存失败');
    expect(await deletePcCard(layout, saved.card.id)).toBe(true);
    expect(await readPcCard(layout, saved.card.id)).toBeNull();
  });

  it('空库返回空数组', async () => {
    expect(await listPcCards(createDataLayout(join(root, 'none')))).toEqual([]);
  });
});

describe('normalizeSheetForCard', () => {
  it('5e：当前 HP 归满、上限不变', () => {
    const out = normalizeSheetForCard(SHEET);
    if (out.rulebook !== 'dnd5e') throw new Error('规则书不对');
    expect(out.hp).toEqual({ max: 12, current: 12 });
  });

  it('其他规则书原样返回', () => {
    const coc = { rulebook: 'coc7', hp: 5, playerName: 'x' } as never;
    expect(normalizeSheetForCard(coc)).toBe(coc);
  });
});
