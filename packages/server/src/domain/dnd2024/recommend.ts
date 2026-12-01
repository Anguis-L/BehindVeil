import {
  ABILITY_KEYS,
  type AbilityKey,
  type CharacterBuild,
  type ClassDefinition,
  type LevelUpAdvice,
  type LevelUpSuggestion,
  type ProgressionTable,
} from '@behindveil/shared';
import { abilityModifier, planLevelUp } from './progression.js';
import { suggestSpells, type ClassSpellList } from './spells.js';
import { subclassFeaturesAt, subclassLevelOf, type Subclass } from './subclasses.js';

/**
 * 升级推荐（M16）。
 *
 * 用户诉求是「人物升级加点需要有推荐」——但推荐不能是拍脑袋：这里每条建议都带
 * **理由**，并且优先级由规则事实决定（主属性是否满 20、体质是否偏低、职业节奏）。
 *
 * 设计红线：
 * 1. 只推荐，不自动改卡——最终选择权在玩家（Host 也能改）；
 * 2. 不引规则书正文：特性/专长只写**名字 + 一句原创说明**；
 * 3. 计算全确定：同样的角色状态给同样的结论（可测试、可复现）。
 */

/** 职业主属性解析：从「力量或敏捷」这类中文串映射到属性键 */
export function primaryAbilitiesOf(cls: ClassDefinition): AbilityKey[] {
  const map: Array<[string, AbilityKey]> = [
    ['力量', 'str'],
    ['敏捷', 'dex'],
    ['体质', 'con'],
    ['智力', 'int'],
    ['感知', 'wis'],
    ['魅力', 'cha'],
  ];
  const found: AbilityKey[] = [];
  for (const [label, key] of map) {
    if (cls.primaryAbility.includes(label)) found.push(key);
  }
  if (found.length === 0 && cls.spellcasting) {
    for (const [label, key] of map) {
      if (cls.spellcasting.ability.includes(label)) found.push(key);
    }
  }
  return found;
}

/** 属性中文名 */
const LABEL: Record<AbilityKey, string> = {
  str: '力量',
  dex: '敏捷',
  con: '体质',
  int: '智力',
  wis: '感知',
  cha: '魅力',
};

/**
 * 专长建议：职业 → 候选。
 *
 * 说明为原创一句话，不复述规则书效果（这是使用建议，不是规则原文）。
 */
const FEAT_IDEAS: Record<string, Array<{ name: string; why: string }>> = {
  fighter: [
    { name: '大武器大师', why: '双手武器战士的伤害抬升最直接，命中惩罚可用优势抵消' },
    { name: '防御者', why: '前排站得住才有输出，AC 提升对每次攻击都生效' },
    { name: '警觉', why: '先攻靠前意味着能在敌人包围成型前打乱阵型' },
  ],
  paladin: [
    { name: '防御者', why: '圣武士是队伍的锚，AC 与豁免都值钱' },
    { name: '坚韧', why: '体质相关收益对前排的每次专注与毒免都有帮助' },
    { name: '强健', why: '生命值上限提升，配合圣疗更耐打' },
  ],
  wizard: [
    { name: '战地施法', why: '法师被打断专注最亏，这条直接保护核心节奏' },
    { name: '警觉', why: '先手控场往往决定整场遭遇的走向' },
    { name: '精湛施法', why: '法术豁免 DC 提升，等于每个控制法术都更可靠' },
  ],
  sorcerer: [
    { name: '元素掌控者', why: '术士输出集中在一两种伤害类型，抗性穿透很关键' },
    { name: '战地施法', why: '体质豁免优势让专注法术不容易断' },
    { name: '精湛施法', why: '魅力施法者的 DC 提升收益随等级放大' },
  ],
  bard: [
    { name: '警觉', why: '诗人靠先手决定这场遭遇的信息与站位' },
    { name: '精湛施法', why: '控制与魅惑类法术吃 DC，提升直接体现在成功率上' },
    { name: '战地施法', why: '维持专注的诗人往往比一轮爆发更有价值' },
  ],
  druid: [
    { name: '战地施法', why: '召唤与地形法术都要专注，断专注等于白打一轮' },
    { name: '坚韧', why: '德鲁伊常在中距离，体质决定专注与生存' },
    { name: '元素掌控者', why: '自然系伤害法术类型集中，穿抗收益明显' },
  ],
};

/** 特性使用提示：名字关键词 → 一句怎么用（原创） */
const FEATURE_TIPS: Array<{ match: string; why: string }> = [
  { match: '动作如潮', why: '留到关键回合：一轮里多打一次动作，等于把爆发提前' },
  { match: '额外攻击', why: '攻击次数增加后，命中加值与武器伤害的收益都翻倍' },
  { match: '属性值提升', why: '优先把主属性推到偶数档，调整值才会涨' },
  { match: '回气', why: '短休之外也能回血，别等躺下才用' },
  { match: '武器精通', why: '换武器时记得重选精通，直接影响每回合的战术选项' },
  { match: '子职', why: '子职决定后续 10 级的玩法方向，按队伍缺什么来选' },
  { match: '不屈', why: '豁免失败时重投，最能救命的是控制类豁免' },
  { match: '法术', why: '新法术位优先换控制与保命，伤害类通常已有更优解' },
];

function tipFor(feature: string): string | null {
  for (const t of FEATURE_TIPS) if (feature.includes(t.match)) return t.why;
  return null;
}

export interface RecommendInput {
  cls: ClassDefinition;
  table: ProgressionTable;
  build: CharacterBuild;
  /** 当前六维（含种族与已加点） */
  abilities: Record<AbilityKey, number>;
  /**
   * 该职业的法术表（可选）：给了就能推荐**具体法术名**而不是「选个控制法术」。
   * 数据来自 data/dnd2024/spells/<classId>.json。
   */
  spells?: ClassSpellList;
  /** 该职业的子职列表（可选）：用于「3 级选哪个」与子职特性提示 */
  subclasses?: Subclass[];
}

/**
 * 生成升级推荐。
 *
 * 决策顺序（越靠前越重要）：
 * 1. 主属性没到 20 → 优先 +2 主属性（命中/DC 影响最大）；
 * 2. 主属性已满 → 改推专长（属性点不浪费在 20 以上）；
 * 3. 体质 ≤ 12 的前排 → 建议 +2 体质保命；
 * 4. 特性/法术按职业给使用提示。
 */
export function recommendLevelUp(input: RecommendInput): LevelUpAdvice {
  const { cls, table, build, abilities } = input;
  const conMod = abilityModifier(abilities.con);
  const plan = planLevelUp(cls, table, build.level, conMod);
  const primary = primaryAbilitiesOf(cls);
  const suggestions: LevelUpSuggestion[] = [];

  // ---- 属性点建议（仅在 ASI 等级）----
  const abilitySuggestions: LevelUpAdvice['abilitySuggestions'] = [];
  if (plan.grantsAbilityScoreIncrease) {
    const primarySorted = [...primary].sort((a, b) => abilities[b] - abilities[a]);
    const best = primarySorted[0];
    if (best !== undefined && abilities[best] < 20) {
      const target = Math.min(20, abilities[best] + 2);
      abilitySuggestions.push({
        ability: best,
        label: LABEL[best],
        current: abilities[best],
        target,
        primary: true,
        reason: `主属性直接决定命中/豁免 DC；${LABEL[best]}从 ${abilities[best]} 提到 ${target}，调整值 ${
          abilityModifier(abilities[best]) >= abilityModifier(target)
            ? '不变（选奇数起点更划算）'
            : `+${abilityModifier(target) - abilityModifier(abilities[best])}`
        }`,
      });
    }
    // 两个奇数主属性时 +1/+1 更划算（同为 +2 点，但两项都跨偶数档）
    const oddPrimaries = primary.filter((k) => abilities[k] % 2 === 1);
    if (oddPrimaries.length >= 2 && primary.length > 1) {
      abilitySuggestions.push({
        ability: oddPrimaries[0]!,
        label: `${oddPrimaries.map((k) => LABEL[k]).join(' + ')} 各 +1`,
        primary: true,
        reason: '两项都是奇数：+1/+1 能让两项同时跨过偶数档，等于白赚一点调整值',
      });
    }
    if (conMod < 1) {
      abilitySuggestions.push({
        ability: 'con',
        label: LABEL.con,
        current: abilities.con,
        target: Math.min(20, abilities.con + 2),
        primary: false,
        reason: `体质调整值 ${conMod}：每次升级的生命值加成与专注豁免都受影响，低于 +1 时补体质最划算`,
      });
    }
    suggestions.push({
      kind: 'ability',
      title:
        abilitySuggestions[0]?.label !== undefined
          ? `属性值提升：+2 ${abilitySuggestions[0].label}`
          : '属性值提升：选一项 +2 或两项各 +1',
      reason:
        abilities[best ?? 'str'] >= 18
          ? '主属性已接近上限，可以考虑改拿专长（见下）'
          : '这是本等级唯一一次属性点，优先投在主属性上',
      priority: 'high',
    });
  }

  // ---- 专长建议（ASI 等级且主属性已满，或非 ASI 等级作为备选说明）----
  // 「力量或敏捷」这类职业只要**任一**主属性到 20 就算吃满了：
  // 属性点再加到已满的那项没意义，另一项通常不是这个 build 的核心。
  const primaryMaxed = primary.some((k) => abilities[k] >= 20);
  if (primaryMaxed || (plan.grantsAbilityScoreIncrease && primary.length === 0)) {
    for (const feat of FEAT_IDEAS[cls.id] ?? []) {
      suggestions.push({
        kind: 'feat',
        title: `专长：${feat.name}`,
        reason: feat.why,
        priority: 'normal',
      });
    }
  }

  // ---- 职业特性提示 ----
  // 若本等级已经给了「选子职」的具体候选，就不再重复一条泛泛的「子职」提示
  const hasSubclassPick = suggestions.some((s) => s.title.includes('选子职'));
  for (const f of plan.features) {
    if (hasSubclassPick && f.includes('子职')) continue;
    const tip = tipFor(f);
    if (tip !== null) {
      suggestions.push({ kind: 'feature', title: f, reason: tip, priority: 'normal' });
    }
  }
  if (plan.features.length > 0 && !suggestions.some((s) => s.kind === 'feature')) {
    suggestions.push({
      kind: 'feature',
      title: plan.features.join('、'),
      reason: '本等级获得的新特性，升级后记得在战斗中真的用起来',
      priority: 'low',
    });
  }

  // ---- 子职：选子职 / 子职特性 ----
  const subs = input.subclasses ?? [];
  if (subs.length > 0) {
    const pickLevel = subclassLevelOf(subs);
    if (pickLevel !== null && plan.toLevel === pickLevel && build.subclass === undefined) {
      // 第一次能选子职：把候选摆出来（新玩家最容易卡住的一步）
      const preview = subs
        .map((s) => {
          const first = s.features
            .filter((f) => f.level === pickLevel)
            .map((f) => f.name)
            .join('、');
          return `${s.name}${first === '' ? '' : `（${first}）`}`;
        })
        .join('；');
      suggestions.push({
        kind: 'feature',
        title: `选子职（${pickLevel} 级）：${subs.map((s) => s.name).join(' / ')}`,
        reason: `子职决定后面十几级的玩法方向，重点看这一级各给什么：${preview}`,
        priority: 'high',
      });
    } else if (build.subclass !== undefined) {
      const gained = subclassFeaturesAt(subs, build.subclass, plan.toLevel);
      if (gained.length > 0) {
        // 显示名优先用中文：卡上可能存的是 id，'champion：…' 读起来很别扭
        const subName =
          subs.find((s) => s.id === build.subclass || s.name === build.subclass)?.name ??
          build.subclass;
        suggestions.push({
          kind: 'feature',
          title: `${subName}：${gained.join('、')}`,
          reason: '本等级的子职特性，升级后记得在战斗里用起来',
          priority: 'normal',
        });
      }
    }
  }

  // ---- 施法者：法术建议（有法术表就给具体名字）----
  if (cls.spellcasting) {
    const picked = input.spells ? suggestSpells(input.spells, plan.toLevel) : [];
    if (picked.length > 0) {
      for (const s of picked) {
        suggestions.push({
          kind: 'spell',
          title: `法术：${s.name}（${s.level} 环 · ${s.school}）`,
          reason: `${s.role}用途 —— ${s.why}`,
          priority: s.role === '控制' || s.role === '保命' ? 'normal' : 'low',
        });
      }
    } else {
      const flavor =
        cls.id === 'wizard'
          ? '抄写法术要花钱，优先补缺的控制/防护，而不是重复已有伤害'
          : cls.id === 'bard'
            ? '诗人的法术位有限，优先选能影响整场遭遇的控制与增益'
            : cls.id === 'druid'
              ? '德鲁伊的专注位最值钱，选会让敌人持续掉队的法术'
              : cls.id === 'sorcerer'
                ? '术士术法点可换法术位，优先选能反复影响战场的法术'
                : cls.id === 'cleric'
                  ? '牧师能每天换准备法术，优先补队伍缺的保命与解除类，再考虑伤害'
                  : '圣武士的法术位更该留给救命与增益，而不是伤害';
      suggestions.push({
        kind: 'spell',
        title: '新法术：优先控制与保命',
        reason: flavor,
        priority: 'low',
      });
    }
  }

  const primaryLabel = primary.map((k) => LABEL[k]).join('/') || '主属性';
  const headline = plan.grantsAbilityScoreIncrease
    ? abilitySuggestions.length > 0
      ? `升到 ${plan.toLevel} 级：这次给属性点，建议 +2 ${abilitySuggestions[0]!.label}（${primaryLabel}决定你的核心强度）`
      : `升到 ${plan.toLevel} 级：这次给属性点，按队伍缺口分配`
    : `升到 ${plan.toLevel} 级：熟练加值 ${plan.pb}，生命值 +${plan.recommendedHpGain}，新特性「${plan.features.join('、') || '无'}」`;

  return { plan, abilitySuggestions, suggestions, headline };
}

/** 把 XP 落到角色卡时算「还要多少」——UI 与测试共用 */
export function xpProgress(
  xp: number,
  table: ProgressionTable,
): { level: number; intoLevel: number; needed: number | null } {
  const level = table.xpThresholds.filter((r) => xp >= r.xp).length || 1;
  const current = table.xpThresholds.find((r) => r.level === level)?.xp ?? 0;
  const next = table.xpThresholds.find((r) => r.level === level + 1)?.xp ?? null;
  return {
    level,
    intoLevel: xp - current,
    needed: next === null ? null : next - current,
  };
}

/** 六维顺序（UI 展示用） */
export const ABILITY_ORDER: readonly AbilityKey[] = ABILITY_KEYS;
