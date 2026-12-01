import {
  SPELL_SLOT_RESOURCE_NAMES,
  parseSkillProficiencies,
  type Dnd2024ClassId,
  type Resource,
  type Spell,
} from '@behindveil/shared';
import { adminRequestJson } from './http.js';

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
  classSkills?: readonly SheetRow[],
  /** 服务端算好的派生只读值（P2-26）：前端只显示，不重算 */
  derived?: { passivePerception?: number } | undefined,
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
  /**
   * 当前持用武器名：与 `weaponOf`（服务端）同口径——`equippedWeapon` 按名字匹配，
   * 匹配不到或没设就取清单第一件。展示若只认名字匹配，会出现「服务端在用它、
   * 面板却没标已装备」的错位（旧卡尤其常见：根本没有 `equippedWeapon` 字段）。
   */
  const weaponNames = Array.isArray(weapons)
    ? weapons
        .map((w) =>
          typeof w === 'object' &&
          w !== null &&
          typeof (w as Record<string, unknown>)['name'] === 'string'
            ? ((w as Record<string, unknown>)['name'] as string)
            : '',
        )
        .filter((n) => n !== '')
    : [];
  const activeWeaponName =
    typeof equipped === 'string' && weaponNames.includes(equipped) ? equipped : weaponNames[0];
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
      // 魔法武器的 +N（M25 / P1-2）：展示层只读字段，进不进结算由服务端算。
      // 值是卡上的原始骰式，加值另标——这样「哪来的 +1」看得见。
      const magic = ww['magicBonus'];
      if (typeof magic === 'number' && magic > 0) noteParts.push(`+${magic}（魔法武器）`);
      if (typeof type === 'string') noteParts.push(DAMAGE_TYPE_LABELS[type] ?? type);
      if (range !== undefined && typeof range.normalFt === 'number') {
        noteParts.push(
          `射程 ${range.normalFt}${typeof range.longFt === 'number' ? `/${range.longFt}` : ''} 尺`,
        );
      }
      if (activeWeaponName !== undefined && activeWeaponName === wname) noteParts.push('已装备');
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

  /**
   * 非武器魔法物品（M25 / P1-2）。
   *
   * 「捡到 ≠ 戴上」在展示上也要看得出来：未装备的行照列，但标明未装备——
   * 玩家才不会以为胸甲已经穿上了。分组只在有物品时出现（旧卡不渲染空分组）。
   */
  const itemRows: SheetRow[] = [];
  const items = sheet['items'];
  if (Array.isArray(items)) {
    for (const it of items) {
      if (typeof it !== 'object' || it === null) continue;
      const ii = it as Record<string, unknown>;
      const itemName = ii['name'];
      if (typeof itemName !== 'string') continue;
      const acBonus = ii['acBonus'];
      // 「未装备（不生效）」把机制说透：玩家看到 +1 胸甲在背包里却不加 AC 时，
      // 不该怀疑是系统算错了——是还没穿上。
      const noteParts: string[] = [ii['equipped'] === true ? '已装备' : '未装备（不生效）'];
      const extra = ii['notes'];
      if (typeof extra === 'string' && extra !== '') noteParts.push(extra);
      itemRows.push({
        label: itemName,
        value: typeof acBonus === 'number' ? `AC +${acBonus}` : '—',
        note: noteParts.join(' · '),
      });
    }
  }

  /**
   * **被动察觉**（P2-26）——**只显示服务端算好的值，前端不重算**。
   *
   * 为什么要这一行：LMoP 有大量「被动察觉 ≥ N 就自动发现」的判定
   * （套索 12 / 陷坑 15 / 暗门 15 / 绊线 20），而此前**平台完全不给这个数** ⇒
   * KP 只能拿散文里的数字自己心算。
   *
   * 为什么附 `note`（来源）：**「可解释、不假装权威」** —— Host 看到「12」时要能知道它是
   * 「10 + 察觉修正（熟练 +2）」，否则他会怀疑这个数是猜的。
   * ⚠️ 它**不是突袭判定**：突袭由 Host 手选（引擎有意不推导）。
   */
  const passivePerceptionRows: SheetRow[] =
    typeof derived?.passivePerception === 'number'
      ? [
          {
            label: '被动察觉',
            value: String(derived.passivePerception),
            note: '= 10 + 察觉修正（服务端现算，不存档）',
          },
        ]
      : [];

  const sections: SheetSection[] = [
    // 职业技能熟练（可选清单）挂在「基本信息」最上面：建卡时最先要看的就是它
    { id: 'basics', title: '基本信息', rows: [...(classSkills ?? []), ...basics] },
    { id: 'vitals', title: '状态值', rows: vitalRows },
    { id: 'abilities', title: '属性', rows: abilityRows },
    {
      id: 'skills',
      title: '熟练技能',
      rows: [...skillRows, ...passivePerceptionRows],
      emptyHint: '这张卡没有登记熟练技能。',
    },
    {
      id: 'weapons',
      title: '武器',
      rows: weaponRows,
      emptyHint: '这张卡没有登记武器（攻击时按规则书的保守兜底计算）。',
    },
  ];
  if (itemRows.length > 0) {
    sections.push({ id: 'magicItems', title: '魔法物品', rows: itemRows });
  }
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

/** 伤害类型中文（与 shared 的 DamageType 对齐；展示用。给与表单的选项也用它） */
export const DAMAGE_TYPE_LABELS: Record<string, string> = {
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
/**
 * 职业技能熟练行（M25 / P2-13）。
 *
 * 数据里的 `skillProficiencies` 是「枚举」或「任选 K 项：候选…」两种写法之一
 * （解析口径在 shared 的 `parseSkillProficiencies`，唯一真源）。
 * **解析不出来就响亮写在行里**（warn 行 + 原样把原因给人看）——不能让它静默变成
 * 「这个职业没有可选技能」：诗人以前写的是「任选3项（见第一章）」，界面就是这么哑掉的。
 */
export function classSkillProficiencyRows(text: string): SheetRow[] {
  const parsed = parseSkillProficiencies(text);
  if (!parsed.ok) {
    return [
      {
        label: '技能熟练',
        value: `⚠️ ${parsed.message}`,
        tone: 'warn' as const,
      },
    ];
  }
  const shape = parsed.value;
  if (shape.kind === 'fixed') {
    return [{ label: '技能熟练', value: shape.skills.join('、') }];
  }
  return [
    {
      label: `技能熟练（任选 ${shape.count} 项）`,
      value: shape.skills.join('、'),
      note: `共 ${shape.skills.length} 项可选`,
    },
  ];
}

/**
 * 拉某个职业的定义（`GET /dnd2024/classes/:classId`，管理面令牌同其它规则数据接口）。
 *
 * 只需要 `skillProficiencies` 一个字段，但**不在这里兜底造数据**：拉不到就把原因带回去，
 * 由界面显示成 warn 行。
 *
 * ⚠️ **行为变化（M25 / P2-18，有意为之）**：此前这里对非 401 的错误只回
 * `职业数据拉取失败（500）`，把服务端 `message` 丢了；现在统一走 `http.ts` 的
 * 「**服务端 message 优先**」口径——与其余 6 处一致。
 */
export async function fetchClassProficiencyText(input: {
  classId: string;
  adminToken: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; text?: string; message?: string }> {
  const res = await adminRequestJson<{ skillProficiencies?: unknown }>(
    `/dnd2024/classes/${encodeURIComponent(input.classId)}`,
    {},
    {
      adminToken: input.adminToken,
      ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    },
  );
  if (!res.ok) return { ok: false, message: res.message };
  const body = res.data;
  if (typeof body?.skillProficiencies !== 'string') {
    return { ok: false, message: `职业数据里没有 skillProficiencies（${input.classId}）` };
  }
  return { ok: true, text: body.skillProficiencies };
}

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
  /**
   * 职业技能熟练（可选清单）行：由调用方先拉职业数据、用 `classSkillProficiencyRows` 解析后传入。
   * 拉不到/解析不出时传 warn 行（**不许**静默当成「没有可选技能」）。
   */
  classSkills?: readonly SheetRow[];
  /**
   * **服务端算好的派生只读值**（P2-26）：目前只有被动察觉。
   *
   * ⚠️ **前端绝不自己算这个数** —— `10 + 察觉修正` 的唯一实现是服务端的
   * `passivePerceptionOf`（`domain/rulebook/dnd5e.ts`）。在这里重算就是「同一规则两份实现」，
   * 而两份实现会开始漂（我们杀了一年的病）。
   * 服务端没给（例如 COC7 卡、或旧响应）⇒ 不显示这一行（零迁移）。
   */
  derived?: { passivePerception?: number } | undefined;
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
    const sections = dnd5eSections(s, resources, input.classSkills, input.derived);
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
 * 会施法的职业（M25：补牧师；游荡者**不**在内）。
 *
 * 为什么不能直接用 `DND2024_CLASS_IDS`：那张表是「本库收录的职业」，
 * **战士也在里面，而战士不会施法**。用它判断会让战系角色也去拉 250KB 的法术库，
 * 还会显示一个空法术书——两个都是错的。
 *
 * 边界（P0-5 明确判断过）：游荡者本体不施法，只有**诡术师子职**才是 1/3 施法者
 * （用智力）。子职施法不在本轮范围，所以 rogue 不进这张表——它打开详情页不拉
 * 法术库是**正确**行为。牧师是准备施法者（感知），必须进：不进的话矮人牧师的卡
 * 打开只会显示「没有法术」，而规则上他有一堆。
 */
export const SPELLCASTING_CLASS_IDS: readonly Dnd2024ClassId[] = [
  'bard',
  'cleric',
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
