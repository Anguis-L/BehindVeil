import {
  SPELL_SLOT_RESOURCE_NAMES,
  type Dnd2024ClassId,
  type Resource,
  type Spell,
} from '@behindveil/shared';

/**
 * 人物卡详情面板的数据层（M25）。
 *
 * 问题现场：状态板上一个人物只显示「名字 + 职业 + HP + AC + 六维 + 法术位余额」。
 * 法师的**法术列表**根本看不到——玩家只能去战斗地图的施法面板里一个个翻下拉，
 * 而那里只列「现在能施的」，看不成「我会什么」。
 *
 * 按 web 包约定：可测逻辑放 `.ts`，`.vue` 只做渲染。这里负责：
 * 1. 把一张角色卡摊成**分组可渲染的行**（基本信息 / 六维 / 战斗 / 武器 / 法术 / 资源 / 状态）；
 * 2. 法术按环阶分组，并标出「有没有位」「职业表里有它吗」；
 * 3. 一切数值直接取自卡与服务端已算好的资源，**不在这里推导任何规则值**。
 *
 * 刻意不做的事：不重算调整值、不重算豁免 DC、不判断专长效果。
 * 那些在服务端（`domain/dnd2024/*`）与共享层，前端再算一遍就是第二个真相源。
 */

/** 详情面板里的一行（label + value，可选副注与语义色） */
export interface SheetRow {
  label: string;
  value: string;
  /** 副注（如「熟练」「已装备」） */
  note?: string;
  /** 语义色：warn 用于需要玩家注意的（如 HP 偏低） */
  tone?: 'normal' | 'good' | 'warn';
}

/** 一个可折叠的分组 */
export interface SheetSection {
  id: string;
  title: string;
  /** 空分组不渲染（组件据此整块跳过） */
  rows: SheetRow[];
  /** 分组级提示（如「这个角色不会施法」） */
  emptyHint?: string;
}

/** 法术列表里的一条 */
export interface SheetSpell {
  id: string;
  name: string;
  /** 「三环 · 塑能」这类 */
  meta: string;
  /** 有没有可用的对应环阶法术位（戏法恒为 true） */
  hasSlot: boolean;
  /** 是否在这个角色的职业法术列表里 */
  inClassList: boolean;
  /** 需要专注 */
  concentration: boolean;
  /** 仪式 */
  ritual: boolean;
}

/** 按环阶分组后的法术 */
export interface SheetSpellGroup {
  /** 环阶（0–9） */
  level: number;
  /** 「戏法」「一环」… */
  label: string;
  /** 该环阶剩余法术位（戏法为 null：不耗位） */
  slots: { current: number; max: number } | null;
  spells: SheetSpell[];
}

export const ABILITY_LABELS: Record<string, string> = {
  str: '力量',
  dex: '敏捷',
  con: '体质',
  int: '智力',
  wis: '感知',
  cha: '魅力',
};

/** 5e 调整值：与规则书同式 `floor((score-10)/2)`。这是**展示用**，判定仍由服务端算 */
export function abilityModifier(score: number): number {
  return Math.floor((score - 10) / 2);
}

/** 调整值的展示形式：`+3` / `-1` / `+0` */
export function modifierText(mod: number): string {
  return mod >= 0 ? `+${mod}` : String(mod);
}

/** COC7 的属性表（七版人物卡的九项） */
const COC7_ABILITY_LABELS: Record<string, string> = {
  str: '力量',
  con: '体质',
  siz: '体型',
  dex: '敏捷',
  app: '外貌',
  int: '智力',
  pow: '意志',
  edu: '教育',
  luck: '幸运',
};

function coc7Value(v: unknown): string {
  return typeof v === 'number' ? String(v) : '—';
}

/**
 * COC7 角色卡 → 分组。
 *
 * COC7 没有法术列表（本项目的 COC7 侧不做法术子系统），
 * 但技能表是这张卡最有信息量的部分，必须能看全。
 */
function coc7Sections(
  sheet: Record<string, unknown>,
  resources: readonly Resource[],
): SheetSection[] {
  const basics: SheetRow[] = [];
  const name = sheet['playerName'];
  const occupation = sheet['occupation'];
  if (typeof name === 'string' && name !== '') basics.push({ label: '姓名', value: name });
  if (typeof occupation === 'string' && occupation !== '') {
    basics.push({ label: '职业', value: occupation });
  }

  const vitalRows: SheetRow[] = [
    { label: '生命 HP', value: coc7Value(sheet['hp']) },
    { label: '魔法 MP', value: coc7Value(sheet['mp']) },
    { label: '理智 SAN', value: coc7Value(sheet['san']) },
    { label: '幸运', value: coc7Value(sheet['luck']) },
  ];
  const db = sheet['db'];
  const build = sheet['build'];
  if (typeof db === 'string' && db !== '') vitalRows.push({ label: '伤害加成', value: db });
  if (typeof build === 'string' && build !== '') vitalRows.push({ label: '体格', value: build });

  const attrRows: SheetRow[] = [];
  for (const [key, label] of Object.entries(COC7_ABILITY_LABELS)) {
    const v = sheet[key];
    if (typeof v === 'number') attrRows.push({ label, value: String(v) });
  }

  const skillRows: SheetRow[] = [];
  const skills = sheet['skills'];
  if (typeof skills === 'object' && skills !== null) {
    for (const [name2, v] of Object.entries(skills as Record<string, unknown>)) {
      if (typeof v === 'number') skillRows.push({ label: name2, value: String(v) });
    }
    skillRows.sort((a, b) => b.value.localeCompare(a.value, 'zh-Hans-CN', { numeric: true }));
  }

  const sections: SheetSection[] = [
    { id: 'basics', title: '基本信息', rows: basics },
    { id: 'vitals', title: '状态值', rows: vitalRows },
    { id: 'abilities', title: '属性', rows: attrRows },
    {
      id: 'skills',
      title: '技能',
      rows: skillRows,
      emptyHint: '这张卡没有登记技能。',
    },
  ];
  if (resources.length > 0) {
    sections.push({
      id: 'resources',
      title: '资源',
      rows: resources.map((r) => ({
        label: r.name,
        value: `${r.current}/${r.max}`,
        ...(r.resetOn !== 'none'
          ? { note: r.resetOn === 'long_rest' ? '长休恢复' : '短休恢复' }
          : {}),
      })),
    });
  }
  return sections;
}

/**
 * 5e 角色卡 → 分组。
 *
 * 法术分组需要法术库（`GET /dnd2024/spells`）；库没加载时**不渲染法术分组**，
 * 而不是渲染一个空列表让人以为「这个法师不会法术」。
 */
function dnd5eSections(
  sheet: Record<string, unknown>,
  resources: readonly Resource[],
): SheetSection[] {
  const basics: SheetRow[] = [];
  const name = sheet['playerName'];
  const occupation = sheet['occupation'];
  if (typeof name === 'string' && name !== '') basics.push({ label: '姓名', value: name });
  if (typeof occupation === 'string' && occupation !== '') {
    basics.push({ label: '身份', value: occupation });
  }
  const classId = sheet['classId'];
  const level = sheet['level'];
  if (typeof classId === 'string') {
    basics.push({
      label: '职业',
      value: `${CLASS_LABELS_OF_ALL[classId] ?? classId}${typeof level === 'number' ? ` ${level} 级` : ''}`,
    });
  }
  const subclass = sheet['subclass'];
  if (typeof subclass === 'string' && subclass !== '') {
    basics.push({ label: '子职', value: subclass });
  }
  const xp = sheet['xp'];
  if (typeof xp === 'number') basics.push({ label: '经验值', value: String(xp) });
  const pb = sheet['proficiencyBonus'];
  if (typeof pb === 'number') basics.push({ label: '熟练加值', value: modifierText(pb) });

  const vitalRows: SheetRow[] = [];
  const hp = sheet['hp'] as { current?: number; max?: number } | undefined;
  if (hp !== undefined && typeof hp.current === 'number' && typeof hp.max === 'number') {
    const ratio = hp.max > 0 ? hp.current / hp.max : 0;
    vitalRows.push({
      label: '生命值',
      value: `${hp.current}/${hp.max}`,
      ...(ratio <= 0.25 ? { tone: 'warn' as const, note: '濒危' } : {}),
    });
  }
  const tempHp = sheet['tempHp'];
  if (typeof tempHp === 'number' && tempHp > 0) {
    vitalRows.push({ label: '临时生命值', value: String(tempHp), note: '受伤时优先扣除' });
  }
  const ac = sheet['ac'];
  if (typeof ac === 'number') vitalRows.push({ label: '护甲值 AC', value: String(ac) });
  const speed = sheet['speedFt'];
  if (typeof speed === 'number') vitalRows.push({ label: '移动速度', value: `${speed} 尺` });
  const deathSaves = sheet['deathSaves'] as { successes?: number; failures?: number } | undefined;
  if (deathSaves !== undefined) {
    vitalRows.push({
      label: '死亡豁免',
      value: `成功 ${deathSaves.successes ?? 0} / 失败 ${deathSaves.failures ?? 0}`,
    });
  }

  const abilityRows: SheetRow[] = [];
  const abilities = sheet['abilities'];
  if (typeof abilities === 'object' && abilities !== null) {
    const saves = sheet['proficientSaves'];
    const profSaves = Array.isArray(saves) ? saves : [];
    for (const [key, label] of Object.entries(ABILITY_LABELS)) {
      const v = (abilities as Record<string, unknown>)[key];
      if (typeof v !== 'number') continue;
      abilityRows.push({
        label,
        value: `${v}（${modifierText(abilityModifier(v))}）`,
        ...(profSaves.includes(key) ? { note: '豁免熟练' } : {}),
      });
    }
  }

  // 熟练技能：技能名本身已经写明属性，这里只列名字
  const skillRows: SheetRow[] = [];
  const skills = sheet['proficientSkills'];
  if (Array.isArray(skills)) {
    for (const s of skills) {
      if (typeof s === 'string' && s !== '') skillRows.push({ label: s, value: '熟练' });
    }
  }

  const weaponRows: SheetRow[] = [];
  const weapons = sheet['weapons'];
  const equipped = sheet['equippedWeapon'];
  if (Array.isArray(weapons)) {
    for (const w of weapons) {
      if (typeof w !== 'object' || w === null) continue;
      const ww = w as Record<string, unknown>;
      const wname = ww['name'];
      if (typeof wname !== 'string') continue;
      const dmg = ww['damageExpr'];
      const type = ww['damageType'];
      const range = ww['rangeFt'] as { normalFt?: number; longFt?: number } | undefined;
      const value = typeof dmg === 'string' ? dmg : '—';
      const noteParts: string[] = [];
      if (typeof type === 'string') noteParts.push(DAMAGE_TYPE_LABELS[type] ?? type);
      if (range !== undefined && typeof range.normalFt === 'number') {
        noteParts.push(
          `射程 ${range.normalFt}${typeof range.longFt === 'number' ? `/${range.longFt}` : ''} 尺`,
        );
      }
      if (typeof equipped === 'string' && equipped === wname) noteParts.push('已装备');
      weaponRows.push({
        label: wname,
        value,
        ...(noteParts.length > 0 ? { note: noteParts.join(' · ') } : {}),
      });
    }
  }

  const featRows: SheetRow[] = [];
  const feats = sheet['feats'];
  if (Array.isArray(feats)) {
    for (const f of feats) {
      if (typeof f === 'string' && f !== '') featRows.push({ label: f, value: '专长' });
    }
  }

  const sections: SheetSection[] = [
    { id: 'basics', title: '基本信息', rows: basics },
    { id: 'vitals', title: '状态值', rows: vitalRows },
    { id: 'abilities', title: '属性', rows: abilityRows },
    {
      id: 'skills',
      title: '熟练技能',
      rows: skillRows,
      emptyHint: '这张卡没有登记熟练技能。',
    },
    {
      id: 'weapons',
      title: '武器',
      rows: weaponRows,
      emptyHint: '这张卡没有登记武器（攻击时按规则书的保守兜底计算）。',
    },
  ];
  if (featRows.length > 0) sections.push({ id: 'feats', title: '专长', rows: featRows });
  if (resources.length > 0) {
    sections.push({
      id: 'resources',
      title: '资源',
      rows: resources.map((r) => ({
        label: r.name,
        value: `${r.current}/${r.max}`,
        ...(r.resetOn !== 'none'
          ? { note: r.resetOn === 'long_rest' ? '长休恢复' : '短休恢复' }
          : {}),
      })),
    });
  }
  return sections;
}

/** 伤害类型中文（与 shared 的 DamageType 对齐；展示用） */
const DAMAGE_TYPE_LABELS: Record<string, string> = {
  bludgeoning: '钝击',
  piercing: '穿刺',
  slashing: '斩击',
  acid: '酸蚀',
  cold: '冷冻',
  fire: '火焰',
  force: '力场',
  lightning: '闪电',
  necrotic: '死灵',
  poison: '毒素',
  psychic: '心灵',
  radiant: '光耀',
  thunder: '雷鸣',
};

/** 职业 id → 中文名（六职业 + 常见扩展；展示用） */
export const CLASS_LABELS_OF_ALL: Record<string, string> = {
  fighter: '战士',
  bard: '吟游诗人',
  wizard: '法师',
  sorcerer: '术士',
  druid: '德鲁伊',
  paladin: '圣武士',
  cleric: '牧师',
  ranger: '游侠',
  rogue: '盗贼',
  barbarian: '野蛮人',
  monk: '武僧',
  warlock: '魔契师',
};

/** 环阶中文（与 shared 的 SPELL_LEVEL_LABELS 同口径；这里单独取一遍避免耦合内部表） */
const LEVEL_LABELS: Record<number, string> = {
  0: '戏法',
  1: '一环',
  2: '二环',
  3: '三环',
  4: '四环',
  5: '五环',
  6: '六环',
  7: '七环',
  8: '八环',
  9: '九环',
};

/**
 * 把法术库筛成「这个角色的法术书」，并按环阶分组。
 *
 * 与施法面板的 `spellOptionsFor` 的差别（两者用途不同，不能合并）：
 * - `spellOptionsFor`：**现在能施什么**，只列能施的，按「可施性」置灰；
 * - 这里：**我会什么**，职业法术列表里的全列出来，包括暂时没位施不出的。
 *
 * 判据：法术的 `classes` 含该角色职业。`classId` 缺省（旧卡没有职业）时返回空，
 * 组件据此显示「这张卡没有职业信息，无法列法术」——不猜。
 */
export function spellbookGroups(input: {
  spells: readonly Spell[];
  classId: Dnd2024ClassId | undefined;
  resources: readonly Resource[];
}): SheetSpellGroup[] {
  const { spells, classId, resources } = input;
  if (classId === undefined) return [];

  const byLevel = new Map<number, SheetSpell[]>();
  for (const spell of spells) {
    if (!spell.classes.includes(classId)) continue;
    const metaParts = [LEVEL_LABELS[spell.level] ?? `${spell.level} 环`, spell.school];
    if (spell.area !== undefined) metaParts.push('范围');
    const slotName = SPELL_SLOT_RESOURCE_NAMES[spell.level];
    const balance =
      spell.level === 0
        ? null
        : (() => {
            const res = resources.find((r) => r.name === slotName);
            return res === undefined ? null : { current: res.current, max: res.max };
          })();
    const item: SheetSpell = {
      id: spell.id,
      name: spell.name,
      meta: metaParts.join(' · '),
      hasSlot: spell.level === 0 ? true : (balance?.current ?? 0) > 0,
      inClassList: true,
      concentration: spell.duration.concentration,
      ritual: spell.ritual,
    };
    const list = byLevel.get(spell.level) ?? [];
    list.push(item);
    byLevel.set(spell.level, list);
  }

  const groups: SheetSpellGroup[] = [];
  for (const [level, list] of byLevel) {
    const slotName = SPELL_SLOT_RESOURCE_NAMES[level];
    const res = level === 0 ? undefined : resources.find((r) => r.name === slotName);
    groups.push({
      level,
      label: LEVEL_LABELS[level] ?? `${level} 环`,
      slots:
        level === 0
          ? null
          : res === undefined
            ? { current: 0, max: 0 }
            : { current: res.current, max: res.max },
      spells: list.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN')),
    });
  }
  return groups.sort((a, b) => a.level - b.level);
}

/** 整张卡的详情：分组 + 法术书（法术书单独给，因为渲染方式与普通分组不同） */
export interface PcSheetView {
  name: string;
  /** 「法师 5 级 · D&D 5e」这类一行摘要 */
  subtitle: string;
  rulebook: 'coc7' | 'dnd5e' | 'unknown';
  sections: SheetSection[];
  spellGroups: SheetSpellGroup[];
  /** 法术分组为何为空（有职业但库没加载 / 没有职业信息 / 职业不会施法） */
  spellEmptyHint?: string;
}

/**
 * 把一张角色卡摊成详情视图。
 *
 * `spells` 传空数组表示「法术库还没加载」——此时若角色是施法职业，
 * `spellEmptyHint` 会说明「法术库未加载」，而不是让人以为他不会法术。
 */
export function pcSheetView(input: {
  sheet: unknown;
  resources: readonly Resource[];
  spells: readonly Spell[];
  /** 法术库是否已成功加载（区分「没加载」与「加载了但没这条」） */
  spellsLoaded?: boolean;
  /** 状态（conditions）单独给：它有自己的渲染方式 */
  conditions?: readonly { label: string; note?: string }[];
}): PcSheetView {
  const { resources, spells, conditions } = input;
  const sheet = input.sheet;
  if (typeof sheet !== 'object' || sheet === null) {
    return {
      name: '（无卡）',
      subtitle: '这张卡的数据读不出来',
      rulebook: 'unknown',
      sections: [],
      spellGroups: [],
    };
  }
  const s = sheet as Record<string, unknown>;
  const rulebookRaw = s['rulebook'];
  const name =
    typeof s['playerName'] === 'string' && s['playerName'] !== '' ? s['playerName'] : '（无名）';

  if (rulebookRaw === 'coc7') {
    const sections = coc7Sections(s, resources);
    if (conditions !== undefined && conditions.length > 0) {
      sections.push({
        id: 'conditions',
        title: '状态',
        rows: conditions.map((c) => ({
          label: c.label,
          value: '生效中',
          ...(c.note !== undefined && c.note !== '' ? { note: c.note } : {}),
          tone: 'warn' as const,
        })),
      });
    }
    const occupation = s['occupation'];
    return {
      name,
      subtitle: typeof occupation === 'string' ? `COC7 · ${occupation}` : 'COC7',
      rulebook: 'coc7',
      sections,
      spellGroups: [],
      spellEmptyHint: 'COC7 角色不使用法术位体系。',
    };
  }

  if (rulebookRaw === 'dnd5e') {
    const sections = dnd5eSections(s, resources);
    if (conditions !== undefined && conditions.length > 0) {
      sections.push({
        id: 'conditions',
        title: '状态',
        rows: conditions.map((c) => ({
          label: c.label,
          value: '生效中',
          ...(c.note !== undefined && c.note !== '' ? { note: c.note } : {}),
          tone: 'warn' as const,
        })),
      });
    }
    const classIdRaw = s['classId'];
    const classId = typeof classIdRaw === 'string' ? classIdRaw : undefined;
    const level = typeof s['level'] === 'number' ? s['level'] : 1;
    const className =
      classId === undefined ? '无职业信息' : (CLASS_LABELS_OF_ALL[classId] ?? classId);
    const groups = spellbookGroups({
      spells,
      classId: classId as Dnd2024ClassId | undefined,
      resources,
    });
    let hint: string | undefined;
    if (classId === undefined) {
      hint = '这张卡没有填职业，无法判断它有哪些法术。';
    } else if (groups.length === 0) {
      hint =
        input.spellsLoaded === false
          ? '法术库还没加载完，稍后再看。'
          : `${className}的法术列表里没有收录在库中的法术（可能是数据未覆盖的等级或子职）。`;
    }
    return {
      name,
      subtitle: `D&D 5e · ${className} ${level} 级`,
      rulebook: 'dnd5e',
      sections,
      spellGroups: groups,
      ...(hint !== undefined ? { spellEmptyHint: hint } : {}),
    };
  }

  return {
    name,
    subtitle: '未知规则书',
    rulebook: 'unknown',
    sections: [],
    spellGroups: [],
  };
}

/**
 * 会施法的职业（M25）。
 *
 * 为什么不能直接用 `DND2024_CLASS_IDS`：那张表是「本库收录的六个职业」，
 * **战士也在里面，而战士不会施法**。用它判断会让战系角色也去拉 250KB 的法术库，
 * 还会显示一个空法术书——两个都是错的。
 *
 * 数据侧的法术 `classes` 字段同样只覆盖这六个，所以这里按「这六个里哪几个施法」定。
 */
export const SPELLCASTING_CLASS_IDS: readonly Dnd2024ClassId[] = [
  'bard',
  'wizard',
  'sorcerer',
  'druid',
  'paladin',
];

/** 职业是否可能施法（决定要不要在详情里找法术库） */
export function mayCastSpells(classId: string | undefined): boolean {
  if (classId === undefined) return false;
  return (SPELLCASTING_CLASS_IDS as readonly string[]).includes(classId);
}
