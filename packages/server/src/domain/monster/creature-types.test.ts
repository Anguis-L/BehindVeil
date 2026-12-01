import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CreatureTypeSchema, MonsterCardSchema, type MonsterCard } from '@behindveil/shared';

/**
 * 怪物卡的生物类型：**逐张回核**（M25 / P2-2）。
 *
 * 来源（不凭记忆、不按名字猜）：`00.development/lmop-raw/bestiary-lmop.json`（9 条）与
 * `bestiary-mm.json`（450 条）的 `type` 字段；毒牙另核了原文两处（`Young Green Dragon`
 * 与 `Venomfang` 都是 `dragon`）。
 *
 * `[推]` = 模组变体（地精武者/喽啰/咒术师、熊地精武者/追猎者、大地精武者、燃火骷髅、
 * 原初枭熊）：图鉴里没有同名条目，按**同一基础生物**的类型记。
 * **留空 = 图鉴与原文都没有条目**（`ogrillon-ogre`、`troll-limb`），如实留空不编。
 */

const CARDS_DIR = join(process.cwd(), 'examples', 'monster-cards');

/** 回核结果：卡 id → 类型（所有有类型的卡都在这里，等于把回核表钉成断言） */
const EXPECTED: Record<string, string> = {
  // 亡灵 9
  'ash-zombie': 'undead',
  'flaming-skeleton': 'undead', // [推] Skeleton
  flameskull: 'undead',
  ghoul: 'undead',
  'minotaur-skeleton': 'undead',
  skeleton: 'undead',
  'warhorse-skeleton': 'undead',
  wraith: 'undead',
  zombie: 'undead',
  // 人形 19
  bugbear: 'humanoid',
  'bugbear-stalker': 'humanoid', // [推] Bugbear
  'bugbear-warrior': 'humanoid', // [推] Bugbear
  commoner: 'humanoid',
  cultist: 'humanoid',
  'evil-mage': 'humanoid',
  goblin: 'humanoid',
  'goblin-boss': 'humanoid',
  'goblin-hexer': 'humanoid', // [推] Goblin
  'goblin-minion': 'humanoid', // [推] Goblin
  'goblin-warrior': 'humanoid', // [推] Goblin
  hobgoblin: 'humanoid',
  'hobgoblin-captain': 'humanoid',
  'hobgoblin-warlord': 'humanoid',
  'hobgoblin-warrior': 'humanoid', // [推] Hobgoblin
  nezznar: 'humanoid',
  orc: 'humanoid',
  'redbrand-ruffian': 'humanoid',
  sildar: 'humanoid',
  // 异怪 2 / 魔兽 4 / 野兽 3 / 泥怪 1 / 巨人 2 / 植物 1 / 龙 1
  nothic: 'aberration',
  spectator: 'aberration',
  doppelganger: 'monstrosity',
  grick: 'monstrosity',
  owlbear: 'monstrosity',
  'primeval-owlbear': 'monstrosity', // [推] Owlbear
  'giant-spider': 'beast',
  stirge: 'beast',
  wolf: 'beast',
  'ochre-jelly': 'ooze',
  ogre: 'giant',
  troll: 'giant',
  'twig-blight': 'plant',
  'young-green-dragon': 'dragon',
};

/** 图鉴与原文都查不到的：如实留空 */
const HONESTLY_EMPTY = ['ogrillon-ogre', 'troll-limb'];

function loadCards(): MonsterCard[] {
  return readdirSync(CARDS_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const parsed = MonsterCardSchema.safeParse(
        JSON.parse(readFileSync(join(CARDS_DIR, f), 'utf8')) as unknown,
      );
      if (!parsed.success) throw new Error(`${f} 不合法：${parsed.error.issues[0]?.message}`);
      return parsed.data;
    });
}

describe('怪物卡生物类型回核（P2-2）', () => {
  const cards = loadCards();

  it('44 张卡：42 张有类型，2 张如实留空（且留空的正是图鉴没有的那两张）', () => {
    expect(cards).toHaveLength(44);
    const withType = cards
      .filter((c) => c.type !== undefined)
      .map((c) => c.id)
      .sort();
    const empty = cards
      .filter((c) => c.type === undefined)
      .map((c) => c.id)
      .sort();
    expect(empty).toEqual(HONESTLY_EMPTY.slice().sort());
    expect(withType).toEqual(Object.keys(EXPECTED).sort());
  });

  it('每张卡的类型逐张等于回核结果（改错一张就红）', () => {
    for (const card of cards) {
      const expected = EXPECTED[card.id];
      if (expected === undefined) {
        expect(card.type).toBeUndefined();
        continue;
      }
      expect(card.type, `${card.id} 的类型`).toBe(expected);
    }
  });

  it('所有类型都是 14 种合法值之一（schema 之外的字符串进不来）', () => {
    for (const card of cards) {
      if (card.type === undefined) continue;
      expect(CreatureTypeSchema.safeParse(card.type).success, `${card.id}: ${card.type}`).toBe(
        true,
      );
    }
  });

  it('LMoP 剧情关键怪的类型：毒牙=龙、诺西克/旁观者=异怪、怨灵/焰颅=亡灵、格里克=魔兽', () => {
    const byId = new Map(cards.map((c) => [c.id, c]));
    expect(byId.get('young-green-dragon')?.type).toBe('dragon');
    expect(byId.get('nothic')?.type).toBe('aberration');
    expect(byId.get('spectator')?.type).toBe('aberration');
    expect(byId.get('wraith')?.type).toBe('undead');
    expect(byId.get('flameskull')?.type).toBe('undead');
    expect(byId.get('grick')?.type).toBe('monstrosity');
  });

  it('毒息是**吐息武器**（`breath: true`）且气流来源是龙——龙卫优势的前提', () => {
    const dragon = cards.find((c) => c.id === 'young-green-dragon');
    const breath = dragon?.actions?.find((a) => a.id === 'poison-breath');
    expect(breath?.breath).toBe(true);
    expect(dragon?.type).toBe('dragon');
  });

  it('其余卡的特殊动作没有误标成吐息武器（只有毒息是 true）', () => {
    const flagged = cards.flatMap((c) =>
      (c.actions ?? []).filter((a) => a.breath === true).map((a) => `${c.id}:${a.id}`),
    );
    expect(flagged).toEqual(['young-green-dragon:poison-breath']);
  });
});
