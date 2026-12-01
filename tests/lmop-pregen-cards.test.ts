import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * LMoP 起始角色卡（M25 / P1-7）。
 *
 * ## 这批卡是什么、不是什么
 * 模组自己的 `assets/assets.json` 里有 5 个预生成角色的**立绘与身份**（人类·战士（贵族）、
 * 矮人·牧师（士兵）、半身人·盗贼（罪犯）、精灵·法师（侍僧）、人类·战士（民间英雄）），
 * 但**参考文本里没有它们的数值**（`00.development/lmop-raw/pregen_check.log` 实测
 * `pregen: 0` / `Pre-generated: 0`）——Starter Set 把数值放在另一本小册子里。
 *
 * 所以本仓的做法是（照项目一贯口径：**参考文本里没有的数值不编**）：
 * **身份照抄 assets.json**（有据可依），**数值由本平台按 5e 2024 规则生成**
 * （标准数组 + 职业 + 背景 + 护甲，每个数字都能推出来），并在卡内**显著标注「非官方」**。
 *
 * ## 这个文件守什么
 * 1. **一致性**：assets.json 那 5 条与卡逐条对得上——**将来谁改了 assets 就会红**；
 * 2. **可推导**：六维就是标准数组、HP = 职业骰 + 体质、豁免 = 职业豁免、AC 在卡里写清算式；
 * 3. **可用**：过 `PcCardSchema`（卡库真正的装载契约）；技能名**必须能被引擎查到**
 *    （`DND5E_SKILL_ABILITY`——职业数据里写的「特技/洞悉/游说/求生」是**查不到**的别名，
 *    写进卡里会静默不生效）；
 * 4. **标注**：每张卡都有「非官方」，且**不出现会被误读成官方数值的措辞**；
 * 5. 种子目录 `examples/pc-cards/` 与运行目录 `data/pc-cards/` **逐字节一致**。
 *
 * 与 tests/ 其他文件同口径：从**构建产物**取服务端模块，需先 `pnpm build`。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_DIST = path.join(ROOT, 'packages/server/dist');

const { PcCardSchema } = (await import(
  pathToFileURL(path.join(SERVER_DIST, 'domain/character/pc-cards.js')).href
)) as { PcCardSchema: { safeParse: (v: unknown) => { success: boolean } } };

const { DND5E_SKILL_ABILITY } = (await import(
  pathToFileURL(path.join(SERVER_DIST, 'domain/rulebook/dnd5e.js')).href
)) as { DND5E_SKILL_ABILITY: Record<string, string> };

interface ClassData {
  id: string;
  hitDie: number;
  savingThrows: string;
  spellcasting?: { ability: string };
}
interface Card {
  id: string;
  name: string;
  sheet: {
    rulebook: string;
    playerName: string;
    occupation: string;
    abilities: Record<string, number>;
    proficiencyBonus: number;
    ac: number;
    hp: { max: number; current: number };
    proficientSkills: string[];
    proficientSaves: string[];
    classId?: string;
    level?: number;
    xp?: number;
    weapons?: Array<Record<string, unknown>>;
    equippedWeapon?: string;
  };
}
interface Asset {
  id: string;
  title: string;
  en: string;
  desc: string;
}

const EXAMPLES_DIR = path.join(ROOT, 'examples/pc-cards');
const DATA_DIR = path.join(ROOT, 'data/pc-cards');
const ASSETS_FILE = path.join(
  ROOT,
  'examples/modules/lost-mine-of-phandelver-5e/assets/assets.json',
);

const assets = JSON.parse(readFileSync(ASSETS_FILE, 'utf8')) as {
  groups: Array<{ id: string; title: string; items: Asset[] }>;
};
const pregenAssets = assets.groups.find((g) => g.id === 'characters')?.items ?? [];

/** 「人类 · 战士（贵族）」→ 种族 / 职业 / 背景 */
function splitTitle(title: string): { race: string; cls: string; bg: string } {
  const m = /^(.+?)\s*·\s*(.+?)（(.+?)）$/.exec(title);
  if (m === null) throw new Error(`assets 标题格式变了：${title}`);
  return { race: m[1]!.trim(), cls: m[2]!.trim(), bg: m[3]!.trim() };
}

const CLASS_ID_BY_CN: Record<string, string> = {
  战士: 'fighter',
  牧师: 'cleric',
  盗贼: 'rogue',
  法师: 'wizard',
};

function classData(classId: string): ClassData {
  return JSON.parse(
    readFileSync(path.join(ROOT, `examples/dnd2024/classes/${classId}.json`), 'utf8'),
  ) as ClassData;
}

const ABILITY_CN: Record<string, string> = {
  力量: 'str',
  敏捷: 'dex',
  体质: 'con',
  智力: 'int',
  感知: 'wis',
  魅力: 'cha',
};

const modOf = (score: number): number => Math.floor((score - 10) / 2);

const cardFiles = readdirSync(EXAMPLES_DIR)
  .filter((f) => f.startsWith('lmop-pregen-') && f.endsWith('.json'))
  .sort();
const cards = cardFiles.map((file) => {
  const raw = readFileSync(path.join(EXAMPLES_DIR, file), 'utf8');
  return { file, raw, card: JSON.parse(raw) as Card };
});

describe('LMoP 起始角色卡：与 assets.json 的一致性', () => {
  it('assets.json 里那 5 条预生成角色，每条都有一张对应的卡', () => {
    expect(pregenAssets).toHaveLength(5);
    for (const asset of pregenAssets) {
      const want = `lmop-pregen-${asset.id}`;
      expect(cards.map((c) => c.card.id)).toContain(want);
    }
    // 不多不少：卡库里的 lmop-pregen-* 就是这 5 张
    expect(cards).toHaveLength(pregenAssets.length);
  });

  it('种族 / 职业 / 背景 / 目标逐条对得上（assets 改了这里就红）', () => {
    for (const asset of pregenAssets) {
      const { card } = cards.find((c) => c.card.id === `lmop-pregen-${asset.id}`)!;
      const { race, cls, bg } = splitTitle(asset.title);
      const text = `${card.name}｜${card.sheet.playerName}｜${card.sheet.occupation}`;
      expect(text, `${asset.id} 缺种族「${race}」`).toContain(race);
      expect(text, `${asset.id} 缺职业「${cls}」`).toContain(cls);
      expect(text, `${asset.id} 缺背景「${bg}」`).toContain(bg);
      expect(text, `${asset.id} 缺目标描述`).toContain(asset.desc);
      // 职业中文 → classId：这是「能不能被本平台表达」的关键一跳
      expect(card.sheet.classId, `${asset.id} 的 classId`).toBe(CLASS_ID_BY_CN[cls]);
    }
  });

  it('每张卡都过卡库装载契约 PcCardSchema，且 id 与文件名一致', () => {
    for (const { file, card } of cards) {
      const parsed = PcCardSchema.safeParse(card);
      expect(parsed.success, `${file} 未过 PcCardSchema`).toBe(true);
      expect(card.id).toBe(file.slice(0, -'.json'.length));
      expect(card.sheet.rulebook).toBe('dnd5e');
    }
  });

  it('examples/pc-cards 与 data/pc-cards 逐字节一致（种子目录 = 运行目录）', () => {
    for (const { file, raw } of cards) {
      expect(readFileSync(path.join(DATA_DIR, file), 'utf8'), `${file} 两处不一致`).toBe(raw);
    }
  });
});

describe('LMoP 起始角色卡：数值可推导', () => {
  it('六维就是标准数组 15/14/13/12/10/8（未套种族加值，卡里写明）', () => {
    for (const { card } of cards) {
      const scores = Object.values(card.sheet.abilities).sort((a, b) => b - a);
      expect(scores, card.id).toEqual([15, 14, 13, 12, 10, 8]);
      expect(card.sheet.occupation, `${card.id} 未写明分配依据`).toContain('15/14/13/12/10/8');
      expect(card.sheet.occupation).toContain('未套种族加值');
    }
  });

  it('等级 1 / XP 0 / 熟练 +2，且 HP = 职业骰满骰 + 体质调整值', () => {
    for (const { card } of cards) {
      const cls = classData(card.sheet.classId!);
      expect(card.sheet.level, card.id).toBe(1);
      expect(card.sheet.xp, card.id).toBe(0);
      expect(card.sheet.proficiencyBonus, card.id).toBe(2);
      expect(card.sheet.hp.max, card.id).toBe(cls.hitDie + modOf(card.sheet.abilities.con!));
      expect(card.sheet.hp.current, card.id).toBe(card.sheet.hp.max);
      // 算式写进卡里（「HP 12 = 战士 d10 满骰 10 + 体质 +2」），否则数字无从复核
      expect(card.sheet.occupation, `${card.id} 未写明 HP 算式`).toContain(
        `HP ${card.sheet.hp.max} =`,
      );
    }
  });

  it('豁免 = 职业豁免；技能名都能被引擎查到（别名写错会静默不生效）', () => {
    for (const { card } of cards) {
      const cls = classData(card.sheet.classId!);
      const wantSaves = cls.savingThrows
        .split(/与|、|和/)
        .map((s) => ABILITY_CN[s.trim()])
        .filter((s): s is string => s !== undefined);
      expect([...card.sheet.proficientSaves].sort(), `${card.id} 豁免与职业不符`).toEqual(
        [...wantSaves].sort(),
      );

      for (const skill of card.sheet.proficientSkills) {
        expect(
          DND5E_SKILL_ABILITY[skill],
          `${card.id} 的技能「${skill}」在 DND5E_SKILL_ABILITY 里查不到（引擎会静默不生效）`,
        ).toBeDefined();
      }
    }
  });

  it('AC 在卡里写明了算式，且算式算出来就是那个数', () => {
    for (const { card } of cards) {
      const occupation = card.sheet.occupation;
      const at = occupation.indexOf(`AC ${card.sheet.ac} =`);
      expect(at, `${card.id} 未写明 AC 算式`).toBeGreaterThanOrEqual(0);
      const formula = occupation.slice(at + `AC ${card.sheet.ac} = `.length).split(/｜|；/)[0]!;
      // 算式里的纯数字（链甲 16 + 盾牌 2 / 皮甲 11 + 敏捷 +2 / 无法甲 10 + 敏捷 +1 ...
      // 「d10」这类骰面不会出现在 AC 算式里）之和必须等于 ac
      const numbers = [...formula.matchAll(/\d+/g)].map((m) => Number(m[0]));
      const sum = numbers.reduce((a, b) => a + b, 0);
      expect(sum, `${card.id} 的 AC 算式「${formula}」算不出 ${card.sheet.ac}`).toBe(card.sheet.ac);
    }
  });

  it('武器伤害 = 骰式 + 用哪一属性的调整值（含负调整值）', () => {
    for (const { card } of cards) {
      const weapon = card.sheet.weapons![0]! as {
        name: string;
        ability?: string;
        damageType: string;
      };
      expect(card.sheet.equippedWeapon, card.id).toBe(weapon.name);
      // 伤害骰式取「非 name/damageType/ability 的那一项」（不写死字段名，schema 才是真相）
      const expr = Object.entries(weapon).find(
        ([k]) => k !== 'name' && k !== 'damageType' && k !== 'ability',
      )?.[1];
      expect(typeof expr, `${card.id} 找不到伤害骰式`).toBe('string');
      const m = /^(\d+)d(\d+)([+-]\d+)?$/.exec(expr as string);
      expect(m, `${card.id} 伤害骰式不可解析：${String(expr)}`).not.toBeNull();
      const ability = weapon.ability === 'dex' ? 'dex' : 'str';
      const wantMod = modOf(card.sheet.abilities[ability]!);
      expect(Number(m![3] ?? 0), `${card.id} 伤害调整值`).toBe(wantMod);
    }
  });

  it('施法者/非施法者与职业数据一致（法术位由服务端开团时按职业铺）', () => {
    for (const { card } of cards) {
      const cls = classData(card.sheet.classId!);
      const occupation = card.sheet.occupation;
      if (cls.spellcasting !== undefined) {
        expect(occupation, `${card.id} 是施法者却没写施法属性`).toContain('施法属性');
        expect(occupation).toContain('一环法术位');
      } else {
        expect(occupation, `${card.id} 不是施法者却写了法术位`).not.toContain('法术位');
      }
    }
  });
});

describe('LMoP 起始角色卡：标注（不许被误读成官方数值）', () => {
  it('每张卡都显著标注「非官方」', () => {
    for (const { card } of cards) {
      expect(card.name, card.id).toContain('非官方');
      expect(card.sheet.occupation, card.id).toContain('非官方');
    }
  });

  it('负向：出现「官方」的地方必须是「非官方」；不许有「官方预生成」这种措辞', () => {
    for (const { file, raw } of cards) {
      expect(raw, file).not.toContain('官方预生成');
      // 所有「官方」出现处，前一个字必须是「非」
      for (const m of raw.matchAll(/官方/g)) {
        const before = raw.slice(Math.max(0, m.index - 1), m.index);
        expect(before, `${file} 出现了一处疑似自称官方的措辞`).toBe('非');
      }
    }
  });

  it('标注里说清了「数值是本平台按规则生成的」与「不是 Starter Set 原卡数值」', () => {
    for (const { card } of cards) {
      expect(card.sheet.occupation, card.id).toContain('按 5e 2024 规则生成');
      expect(card.sheet.occupation, card.id).toContain('Starter Set');
    }
  });
});
