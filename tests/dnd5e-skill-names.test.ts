import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { Dnd5eSheet } from '@behindveil/shared';

/**
 * 技能名：唯一真源 + 「查不到要响亮」（M25 / P0-10）。
 *
 * ## 现场的缺陷
 * `DND5E_SKILL_ABILITY` 把 `sleightofhand` 的中文名写成 **「戏法」**（错译，且「戏法」在本仓
 * 是 **cantrip** 的意思，语义撞车），于是：
 * 1. 卡里写 **「巧手」（盗贼最核心的技能）** → 引擎查不到 → **当成没有这个熟练项，静默不生效**；
 * 2. 职业数据 `examples/dnd2024/classes/*.json` 里的 **特技/洞悉/游说/求生/医疗**
 *    也都不在表里 → 将来谁照它往卡里填技能名，同样静默失效。
 *
 * ## 主名口径（回核过原文）
 * **主名 = PHB 2024 官方中文名**，逐条取自
 * `00.development/refs/DND5e_chm_full/玩家手册2024/进行游戏/熟练.htm` 的「技能 Skills」表：
 * 特技 Acrobatics / 驯兽 Animal Handling / 奥秘 Arcana / 运动 Athletics / 欺瞒 Deception /
 * 历史 History / 洞悉 Insight / 威吓 Intimidation / 调查 Investigation / 医药 Medicine /
 * 自然 Nature / 察觉 Perception / 表演 Performance / 游说 Persuasion / 宗教 Religion /
 * 巧手 Sleight of Hand / 隐匿 Stealth / 求生 Survival。
 * 引擎表里那四个非 PHB 译名（杂技/洞察/说服/生存）降级为**别名**，两套都解析到同一键；
 * 「医疗」同样只是别名（PHB 写「医药」），所以职业数据改成 PHB 写法。
 * **「戏法」被移除**：写它会响亮拒绝，不再静默串味。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_DIST = path.join(ROOT, 'packages/server/dist');

const {
  DND5E_SKILLS,
  DND5E_SKILL_ABILITY,
  DND5E_SKILL_ALIASES,
  dnd5eSkillModifier,
  skillAbilityOf,
  skillKeyOf,
  skillNameSuggestionOf,
  skillRejectionMessageOf,
  skillValidationErrorOfSheet,
  unknownSkillNamesOf,
} = (await import(pathToFileURL(path.join(SERVER_DIST, 'domain/rulebook/dnd5e.js')).href)) as {
  DND5E_SKILLS: Array<{ key: string; en: string; zh: string; ability: string }>;
  DND5E_SKILL_ABILITY: Record<string, string>;
  DND5E_SKILL_ALIASES: Record<string, string>;
  dnd5eSkillModifier(sheet: Dnd5eSheet, skill: string): number | null;
  skillAbilityOf(name: string): string | null;
  skillKeyOf(name: string): string | null;
  skillNameSuggestionOf(name: string): string | null;
  skillRejectionMessageOf(skills: readonly string[]): string;
  skillValidationErrorOfSheet(sheet: {
    rulebook: string;
    proficientSkills?: readonly string[];
  }): string | null;
  unknownSkillNamesOf(skills: readonly string[]): string[];
};

/** 模组装载（`loadModule`）与数据目录，用于「模块包里的 pcSheet 也要校验」那条 */
const { loadModule } = (await import(
  pathToFileURL(path.join(SERVER_DIST, 'domain/module/library.js')).href
)) as {
  loadModule(
    layout: unknown,
    dirName: string,
  ): Promise<{ ok: boolean; message?: string; module?: unknown }>;
};
const { createDataLayout } = (await import(
  pathToFileURL(path.join(SERVER_DIST, 'adapters/storage/layout.js')).href
)) as { createDataLayout(root: string): unknown };

const temps: string[] = [];
afterAll(async () => {
  for (const dir of temps.splice(0)) {
    await Promise.race([
      rm(dir, { recursive: true, force: true }),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
  }
});

/** PHB 2024「技能 Skills」表（原文 18 行，逐条照抄；别凭记忆改） */
const PHB_2024_SKILLS = [
  ['特技', 'Acrobatics', 'dex'],
  ['驯兽', 'Animal Handling', 'wis'],
  ['奥秘', 'Arcana', 'int'],
  ['运动', 'Athletics', 'str'],
  ['欺瞒', 'Deception', 'cha'],
  ['历史', 'History', 'int'],
  ['洞悉', 'Insight', 'wis'],
  ['威吓', 'Intimidation', 'cha'],
  ['调查', 'Investigation', 'int'],
  ['医药', 'Medicine', 'wis'],
  ['自然', 'Nature', 'int'],
  ['察觉', 'Perception', 'wis'],
  ['表演', 'Performance', 'cha'],
  ['游说', 'Persuasion', 'cha'],
  ['宗教', 'Religion', 'int'],
  ['巧手', 'Sleight of Hand', 'dex'],
  ['隐匿', 'Stealth', 'dex'],
  ['求生', 'Survival', 'wis'],
] as const;

/** 只填技能判定用得到的字段 */
const sheetOf = (over: Partial<Dnd5eSheet> = {}): Dnd5eSheet =>
  ({
    rulebook: 'dnd5e',
    playerName: '测试',
    occupation: '',
    abilities: { str: 10, dex: 16, con: 12, int: 14, wis: 13, cha: 8 },
    proficiencyBonus: 2,
    ac: 13,
    hp: { max: 10, current: 10 },
    proficientSkills: [],
    proficientSaves: [],
    ...over,
  }) as Dnd5eSheet;

describe('技能表：18 条与原文逐条一致', () => {
  it('18 个技能，中文名/英文名/属性与 PHB 2024「技能」表一致', () => {
    expect(DND5E_SKILLS).toHaveLength(18);
    const got = DND5E_SKILLS.map((s) => [s.zh, s.en, s.ability]).sort();
    const want = PHB_2024_SKILLS.map((s) => [s[0], s[1], s[2]]).sort();
    expect(got).toEqual(want);
  });

  it('规范键就是英文名规范化（小写去空格），没有别名混进主表', () => {
    for (const skill of DND5E_SKILLS) {
      expect(skill.key).toBe(skill.en.toLowerCase().replace(/[\s_-]/g, ''));
    }
  });
});

describe('技能名解析：主名、英文、别名互通，「戏法」不再冒充巧手', () => {
  it('巧手 → sleightofhand（敏捷）；英文写法也认', () => {
    expect(skillKeyOf('巧手')).toBe('sleightofhand');
    expect(skillKeyOf('Sleight of Hand')).toBe('sleightofhand');
    expect(skillKeyOf('sleight-of-hand')).toBe('sleightofhand');
    expect(skillAbilityOf('巧手')).toBe('dex');
  });

  it('「戏法」不再是技能（它是 cantrip 的说法），且提示建议写「巧手」', () => {
    expect(skillKeyOf('戏法')).toBeNull();
    expect(skillAbilityOf('戏法')).toBeNull();
    expect(skillNameSuggestionOf('戏法')).toBe('巧手');
  });

  it('18 条主名逐条可解析；旧译名（别名）解析到同一个规范键', () => {
    for (const [zh, en, ability] of PHB_2024_SKILLS) {
      expect(skillAbilityOf(zh), zh).toBe(ability);
      expect(skillAbilityOf(en), en).toBe(ability);
    }
    const aliasPairs: Array<[string, string]> = [
      ['杂技', '特技'],
      ['洞察', '洞悉'],
      ['说服', '游说'],
      ['生存', '求生'],
      ['医疗', '医药'],
    ];
    for (const [alias, main] of aliasPairs) {
      expect(skillKeyOf(alias), alias).toBe(skillKeyOf(main));
      expect(skillAbilityOf(alias), alias).toBe(skillAbilityOf(main));
    }
    expect(Object.keys(DND5E_SKILL_ALIASES).sort()).toEqual(
      ['杂技', '洞察', '说服', '生存', '医疗'].sort(),
    );
  });

  it('派生的 DND5E_SKILL_ABILITY 既有 18 个中英文名，也含别名（既有调用点不回归）', () => {
    for (const [zh, en] of PHB_2024_SKILLS) {
      expect(DND5E_SKILL_ABILITY[zh], zh).toBeDefined();
      expect(DND5E_SKILL_ABILITY[en.toLowerCase().replace(/[\s_-]/g, '')], en).toBeDefined();
    }
    // 旧表里那些名字**仍然有效**（不制造「以前能用、现在静默不生效」）
    for (const legacy of ['杂技', '洞察', '说服', '生存']) {
      expect(DND5E_SKILL_ABILITY[legacy], legacy).toBeDefined();
    }
    // 但「戏法」必须不在表里
    expect(DND5E_SKILL_ABILITY['戏法']).toBeUndefined();
  });
});

describe('技能检定：精通加成真的生效（跨中英文名也对得上）', () => {
  it('proficientSkills: [巧手] → 敏捷 16(+3) + 熟练 2 = 5；换英文名问也一样', () => {
    const sheet = sheetOf({ proficientSkills: ['巧手'] });
    expect(dnd5eSkillModifier(sheet, '巧手')).toBe(5);
    expect(dnd5eSkillModifier(sheet, 'sleightofhand')).toBe(5);
    expect(dnd5eSkillModifier(sheet, 'Sleight of Hand')).toBe(5);
  });

  it('反向：不熟练的技能只有属性调整值（隐匿 = 敏捷 +3）', () => {
    const sheet = sheetOf({ proficientSkills: ['巧手'] });
    expect(dnd5eSkillModifier(sheet, '隐匿')).toBe(3);
  });

  it('卡里写英文 id、AI 问中文名（或反过来）都吃到熟练（旧实现逐字比，会互相不认）', () => {
    expect(dnd5eSkillModifier(sheetOf({ proficientSkills: ['sleightofhand'] }), '巧手')).toBe(5);
    expect(dnd5eSkillModifier(sheetOf({ proficientSkills: ['游说'] }), 'persuasion')).toBe(-1 + 2);
  });

  it('六维本身仍可当检定项（力量 → 属性调整值，不吃技能熟练）', () => {
    expect(dnd5eSkillModifier(sheetOf({ proficientSkills: ['巧手'] }), '力量')).toBe(0);
    expect(dnd5eSkillModifier(sheetOf({ proficientSkills: ['巧手'] }), 'str')).toBe(0);
  });
});

describe('认不出的技能名：响亮拒绝，不再静默', () => {
  it('unknownSkillNamesOf 只挑出认不出的', () => {
    expect(unknownSkillNamesOf(['巧手', 'sleightofhand', '飞行'])).toEqual(['飞行']);
    expect(unknownSkillNamesOf(['特技', '杂技', '医药'])).toEqual([]);
  });

  it('拒绝文案含名字与建议写法', () => {
    const message = skillRejectionMessageOf(['戏法']);
    expect(message).toContain('戏法');
    expect(message).toContain('巧手');
    expect(message).toContain('18 个技能');
  });

  it('完全不认识的名字也给出人话（不乱猜建议）', () => {
    const message = skillRejectionMessageOf(['飞行']);
    expect(message).toContain('飞行');
    expect(message).not.toContain('是想写');
  });

  it('skillValidationErrorOfSheet：好卡返回 null，坏卡给人话，COC7 卡不参与', () => {
    expect(
      skillValidationErrorOfSheet({ rulebook: 'dnd5e', proficientSkills: ['巧手'] }),
    ).toBeNull();
    expect(skillValidationErrorOfSheet({ rulebook: 'dnd5e', proficientSkills: [] })).toBeNull();
    const bad = skillValidationErrorOfSheet({ rulebook: 'dnd5e', proficientSkills: ['戏法'] });
    expect(bad).toContain('戏法');
    // COC7 卡没有 proficientSkills 这套概念，不该被 5e 技能表拦下
    expect(skillValidationErrorOfSheet({ rulebook: 'coc7' })).toBeNull();
  });
});

describe('两处真源不再打架：职业数据与卡库里的技能名全部可解析', () => {
  it('examples 与 data 的每个职业文件里出现的技能名都能被引擎查到', () => {
    let checked = 0;
    for (const dir of ['examples/dnd2024/classes', 'data/dnd2024/classes']) {
      const files = readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.json'));
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const cls = JSON.parse(readFileSync(path.join(ROOT, dir, file), 'utf8')) as {
          skillProficiencies?: string;
        };
        const list = (cls.skillProficiencies ?? '').split('：').at(-1) ?? '';
        // 只取**看起来是技能名**的项（两个汉字）：`bard.json` 目前写的是
        // 「任选3项（见第一章）」——那是**没抄下来的清单**（数据缺口，另行上报），
        // 不该被当成一个技能名来解析。
        const names = list
          .split('、')
          .map((s) => s.trim())
          .filter((s) => /^[\u4e00-\u9fff]{2}$/.test(s));
        checked += names.length;
        expect(unknownSkillNamesOf(names), `${dir}/${file}: ${names.join('、')}`).toEqual([]);
      }
    }
    // 至少核到 6 个职业的真实清单（防止解析器坏成「一个名字都没取到」而假绿）
    expect(checked).toBeGreaterThanOrEqual(24);
  });

  it('examples/pc-cards 的每张卡里的技能名都能被引擎查到（含 LMoP 起始角色）', () => {
    const dir = path.join(ROOT, 'examples', 'pc-cards');
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const card = JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as {
        sheet: { rulebook: string; proficientSkills?: string[] };
      };
      const unknown = unknownSkillNamesOf(card.sheet.proficientSkills ?? []);
      expect(unknown, `${file}: ${(card.sheet.proficientSkills ?? []).join('、')}`).toEqual([]);
    }
  });
});

/**
 * 接线守卫（照 `tests/architecture/*` 的做法：扫源码，不靠谁记得住）。
 *
 * 「查不到就响亮拒绝」只有接在**写入路径**上才算数——这条守卫把盘点过的**六**个落点钉住，
 * 将来谁删掉某一处的校验就红：
 * - 三条 HTTP 写入路由（声明 / 存卡 / 上传卡库卡）；
 * - **`state:update`**（Host 在状态板上直接改卡，`gateway/socket.ts`）——由 engine-audit 接的
 *   （Lead 排的分工），我这边只负责**把它钉住**；
 * - **模组装载**（`domain/module/library.ts` 的 `pcSheet`）。
 */
describe('写入路径的接线守卫', () => {
  const CALLERS = [
    'packages/server/src/gateway/http/pcs.ts',
    'packages/server/src/gateway/http/pc-cards.ts',
    'packages/server/src/gateway/http/cards.ts',
    'packages/server/src/gateway/socket.ts',
    'packages/server/src/domain/module/library.ts',
  ] as const;

  it('三条 HTTP 路由 + state:update + 模组装载都调用了 skillValidationErrorOfSheet', () => {
    for (const rel of CALLERS) {
      const source = readFileSync(path.join(ROOT, rel), 'utf8');
      expect(source, `${rel} 没有校验技能名`).toContain('skillValidationErrorOfSheet(');
    }
  });

  it('pcs.ts 里「用卡声明」与「速建表」两条分支都在校验之后才落盘', () => {
    const source = readFileSync(path.join(ROOT, CALLERS[0]), 'utf8');
    const checkAt = source.indexOf('skillValidationErrorOfSheet(');
    const declareAt = source.indexOf('await declarePc(');
    expect(checkAt).toBeGreaterThan(0);
    expect(declareAt).toBeGreaterThan(checkAt);
  });

  /**
   * 模组装载的**运行时**证据：拿真模组包（LMoP）拷进临时 data 目录，只改它 `kp-card` 里的
   * `pcSheet.proficientSkills`，看 `loadModule` 是不是**在装载时就拒**。
   */
  it('模组包的 pcSheet 带错技能名 → loadModule 拒绝并说清原因；正确名字则照常装载', async () => {
    const MODULE_ID = 'lost-mine-of-phandelver-5e';
    const dataDir = await mkdtemp(path.join(tmpdir(), 'bv-module-skill-'));
    temps.push(dataDir);
    const destDir = path.join(dataDir, 'modules', MODULE_ID);
    await cp(path.join(ROOT, 'examples/modules', MODULE_ID), destDir, { recursive: true });
    const layout = createDataLayout(dataDir);

    const kpCardPath = path.join(destDir, 'kp-card.json');
    const kpCard = JSON.parse(await readFile(kpCardPath, 'utf8')) as {
      data: { extensions: { aidle: Record<string, unknown> } };
    };
    const pcSheet = {
      rulebook: 'dnd5e',
      playerName: '模块自带角色',
      occupation: '验收用',
      abilities: { str: 10, dex: 16, con: 12, int: 14, wis: 13, cha: 8 },
      proficiencyBonus: 2,
      ac: 13,
      hp: { max: 10, current: 10 },
      proficientSkills: ['巧手'],
      proficientSaves: ['dex'],
    };

    // ① 正确的名字：装载照常成功
    kpCard.data.extensions.aidle.pcSheet = pcSheet;
    await writeFile(kpCardPath, JSON.stringify(kpCard, null, 2), 'utf8');
    const good = await loadModule(layout, MODULE_ID);
    expect(good.ok, good.message ?? '').toBe(true);

    // ② 错的名字（本仓历史上的错译「戏法」）：装载就拒，且原因可读
    kpCard.data.extensions.aidle.pcSheet = { ...pcSheet, proficientSkills: ['戏法'] };
    await writeFile(kpCardPath, JSON.stringify(kpCard, null, 2), 'utf8');
    const bad = await loadModule(layout, MODULE_ID);
    expect(bad.ok).toBe(false);
    expect(bad.message ?? '').toContain('戏法');
    expect(bad.message ?? '').toContain('巧手');
  }, 30_000);
});
