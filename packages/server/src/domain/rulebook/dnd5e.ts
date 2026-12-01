import {
  DEFAULT_NAT20_RULE,
  type CheckDifficulty,
  type Dnd5eAbility,
  type Dnd5eSheet,
  type Nat20Rule,
} from '@behindveil/shared';
import { parseDiceExpr } from '../dice/parser.js';
import { effectiveStr, saveBonusFrom } from '../combat/item-effects.js';
import type {
  AdjudicateInput,
  CheckResult,
  CheckSpec,
  OpposedResult,
  OpposedSide,
  ParsedCheck,
  RollContext,
  RuleBook,
} from './types.js';

/**
 * D&D 5e 规则书（v2 FR-20/21/22/23，设计文档 v2 §5.2）。
 *
 * 判定语义：
 * - DC 检定（`1d20+修正>=DC`，kind=ability/save）：total ≥ DC 成功，否则失败；不带 grade；
 * - 攻击（`>=AC`，kind=attack）：同上，且 nat20 → critical（必中）、nat1 → fumble（必失）；
 * - nat20/nat1 适用面由会话设置 nat20Rule 决定（ADR-2-02）：
 *   attack_only（默认，官方口径）仅攻击骰；all_d20 为常见桌面房规；
 * - 判定对象是 raw（主骰面值）而非 total——加了 5 点修正的 25 不算 nat20；
 * - 先攻（kind=initiative）无判定后缀，parseCheck 返回 null，纯骰值由主持排序；
 * - 优势/劣势（FR-23）：骰式末尾 `adv` / `dis`，求值器展开为 2d20kh1 / 2d20kl1（见 parser/evaluator）。
 *
 * 5e 无理智规则，故不实现 sanityRule（可选能力留空）。
 */
export interface Dnd5eOptions {
  /** nat20/nat1 适用面；缺省 attack_only（DEFAULT_NAT20_RULE） */
  nat20Rule?: Nat20Rule;
}

/**
 * 5e 2024 的**十八个技能**（唯一真源，M25 / P0-10）。
 *
 * 中文名**逐条回核**：`00.development/refs/DND5e_chm_full/玩家手册2024/进行游戏/熟练.htm`
 * 的「技能 Skills」表（18 行：技能 / 属性 / 适用示例），不是凭记忆写的。
 *
 * ⚠️ 为什么要有这张表：`skillProficiencies` 里写了一个引擎**认不出**的技能名时，
 * 旧行为是**当作没有这个熟练项，静默不生效**——玩家花了熟练位却拿不到加值，
 * 而且一个字都不说。这与本仓修过的「开团后改卡静默无效」「未知字段被 zod 静默丢弃」
 * 是同一类病。现在：写入路径用 `unknownSkillNamesOf` **响亮拒绝**，
 * 查询路径用 `skillKeyOf` 统一到规范键（中英文/别名互通）。
 */
export const DND5E_SKILLS: ReadonlyArray<{
  key: string;
  en: string;
  zh: string;
  ability: Dnd5eAbility;
}> = [
  { key: 'acrobatics', en: 'Acrobatics', zh: '特技', ability: 'dex' },
  { key: 'animalhandling', en: 'Animal Handling', zh: '驯兽', ability: 'wis' },
  { key: 'arcana', en: 'Arcana', zh: '奥秘', ability: 'int' },
  { key: 'athletics', en: 'Athletics', zh: '运动', ability: 'str' },
  { key: 'deception', en: 'Deception', zh: '欺瞒', ability: 'cha' },
  { key: 'history', en: 'History', zh: '历史', ability: 'int' },
  { key: 'insight', en: 'Insight', zh: '洞悉', ability: 'wis' },
  { key: 'intimidation', en: 'Intimidation', zh: '威吓', ability: 'cha' },
  { key: 'investigation', en: 'Investigation', zh: '调查', ability: 'int' },
  { key: 'medicine', en: 'Medicine', zh: '医药', ability: 'wis' },
  { key: 'nature', en: 'Nature', zh: '自然', ability: 'int' },
  { key: 'perception', en: 'Perception', zh: '察觉', ability: 'wis' },
  { key: 'performance', en: 'Performance', zh: '表演', ability: 'cha' },
  { key: 'persuasion', en: 'Persuasion', zh: '游说', ability: 'cha' },
  { key: 'religion', en: 'Religion', zh: '宗教', ability: 'int' },
  { key: 'sleightofhand', en: 'Sleight of Hand', zh: '巧手', ability: 'dex' },
  { key: 'stealth', en: 'Stealth', zh: '隐匿', ability: 'dex' },
  { key: 'survival', en: 'Survival', zh: '求生', ability: 'wis' },
];

/**
 * 别名 → 规范键（键为 `normalizeSkillKey` 之后的形态）。
 *
 * **主名 = PHB 2024 官方中文名**（见上表），别名只用于兼容既有的叫法：
 * - `杂技` / `洞察` / `说服` / `生存`：引擎表里曾经的非官方译名（`特技` / `洞悉` / `游说` / `求生`
 *   才是 PHB 的写法）。直接删掉会制造「以前能用、现在静默不生效」——比原缺陷更糟，
 *   所以降级为别名，两者解析到**同一个规范键**；
 * - `医疗`：职业数据里出现过一次（法师的技能列表），正确的 PHB 写法是 `医药`。
 *
 * ⚠️ **`戏法` 不在这里，也不要加回来**：「戏法」在本仓是 **cantrip**（法术环阶 0）的意思，
 * 与「Sleight of Hand（巧手）」是两回事。旧表把它当成巧手是**错译**，
 * 且会让两个语义互相串味。现在写 `戏法` 会被**响亮拒绝**（"未知技能名"）。
 */
export const DND5E_SKILL_ALIASES: Record<string, string> = {
  杂技: 'acrobatics',
  洞察: 'insight',
  说服: 'persuasion',
  生存: 'survival',
  医疗: 'medicine',
};

/** 技能 → 属性对照（含英文键、PHB 中文名与别名，键为规范化技能名）。
 *
 * 这是**派生视图**：真源是上面的 `DND5E_SKILLS` + `DND5E_SKILL_ALIASES`，
 * 这里只是把它们摊平成「查一次就知道属性」的表，供既有调用点继续用。
 */
export const DND5E_SKILL_ABILITY: Record<string, Dnd5eAbility> = (() => {
  const table: Record<string, Dnd5eAbility> = {};
  for (const skill of DND5E_SKILLS) {
    table[skill.key] = skill.ability;
    table[normalizeSkillKey(skill.en)] = skill.ability;
    table[normalizeSkillKey(skill.zh)] = skill.ability;
  }
  for (const [alias, key] of Object.entries(DND5E_SKILL_ALIASES)) {
    const ability = table[key];
    if (ability !== undefined) table[normalizeSkillKey(alias)] = ability;
  }
  return table;
})();

/** 名字（中文/英文/别名）→ 规范技能键；不是技能则返回 null（可能是六维，见 `DND5E_ABILITY_ALIASES`） */
export function skillKeyOf(name: string): string | null {
  const key = normalizeSkillKey(name);
  if (key === '') return null;
  const canonical = DND5E_SKILLS.find(
    (s) => s.key === key || normalizeSkillKey(s.en) === key || normalizeSkillKey(s.zh) === key,
  );
  if (canonical !== undefined) return canonical.key;
  return DND5E_SKILL_ALIASES[key] ?? null;
}

/** 技能名 → 六维；认不出返回 null */
export function skillAbilityOf(name: string): Dnd5eAbility | null {
  const key = skillKeyOf(name);
  if (key === null) return DND5E_SKILL_ABILITY[normalizeSkillKey(name)] ?? null;
  return DND5E_SKILLS.find((s) => s.key === key)?.ability ?? null;
}

/** 这批技能名里，引擎**认不出**的那些（写入路径据此响亮拒绝，不再静默丢熟练） */
export function unknownSkillNamesOf(skills: readonly string[]): string[] {
  return skills.filter((s) => skillKeyOf(s) === null);
}

/**
 * 「本仓历史上写错过的名字」→ 正确写法（**只用于提示**，不参与解析）。
 *
 * 为什么单独一张表：编辑距离给 `戏法` 找最近邻时会撞上同样距离 2 的 `特技`，提示反而指错；
 * 而 `戏法 → 巧手` 这个错译**是本仓自己的**（旧表就是把 `sleightofhand` 写成「戏法」），
 * 明确写出来比让算法猜可靠。新错译要加就加这里，并同时更新用例。
 */
export const DND5E_SKILL_NAME_HINTS: Record<string, string> = {
  戏法: '巧手',
};

/**
 * 「你是想写 X 吗？」——给认不出的名字找一个最近的合法写法。
 *
 * 两级：**已知历史错译**直接给正确写法；否则取编辑距离 **≤1** 的最近邻。
 * 距离 >1 就不猜——2 字中文名之间距离 2 太常见（`飞行` vs `特技`），
 * 乱指一个「看起来像的」比不指更误导。
 */
export function skillNameSuggestionOf(name: string): string | null {
  const raw = normalizeSkillKey(name);
  if (raw === '') return null;
  const known = Object.entries(DND5E_SKILL_NAME_HINTS).find(
    ([wrong]) => normalizeSkillKey(wrong) === raw,
  );
  if (known !== undefined) return known[1];

  const candidates: string[] = [];
  for (const skill of DND5E_SKILLS) {
    candidates.push(skill.zh, skill.en, skill.key);
  }
  candidates.push(...Object.keys(DND5E_SKILL_ALIASES));
  let best: { text: string; distance: number } | null = null;
  for (const candidate of candidates) {
    const distance = editDistance(raw, normalizeSkillKey(candidate));
    if (best === null || distance < best.distance) best = { text: candidate, distance };
  }
  if (best === null || best.distance > 1) return null;
  return best.text;
}

/** 认不出的技能名 → 一句可读的拒绝理由（写盘/校验路径直接用） */
export function skillRejectionMessageOf(skills: readonly string[]): string {
  const unknown = unknownSkillNamesOf(skills);
  const parts = unknown.map((name) => {
    const hint = skillNameSuggestionOf(name);
    return hint === null ? `「${name}」` : `「${name}」（是想写「${hint}」吗？）`;
  });
  return `角色卡里有引擎不认识的技能名：${parts.join('、')}。5e 2024 一共 18 个技能，写法见「技能」表（如 巧手/特技/游说/求生）——认不出的名字会被当成没有这个熟练项，所以这里直接拒绝。`;
}

/** 从角色卡取认不出的技能名（COC7 卡没有 `proficientSkills` → 空数组） */
export function unknownSkillNamesOfSheet(sheet: {
  rulebook: string;
  proficientSkills?: readonly string[];
}): string[] {
  if (sheet.rulebook !== 'dnd5e') return [];
  return unknownSkillNamesOf(sheet.proficientSkills ?? []);
}

/**
 * 写入路径的一行校验：有问题给人话，没问题返回 `null`。
 *
 * 调用点（2026-11-01 盘点，M25 / P0-10）：
 * - `PUT /rooms/:roomId/pcs/:memberId`（声明：用卡或用速建表）✅
 * - `POST /pc-cards`（保存人物卡）✅
 * - `POST /rooms/:roomId/pcs/:memberId/save-to-card`（桌上角色存成卡）✅
 * - `POST /rooms/:roomId/pcs/:memberId/load-from-card`（卡载入成员）✅
 * - `POST /cards`（上传 chara_card_v3，带 pcSheet 时）✅
 * ⚠️ 未覆盖（文件归属别人，已报 Lead）：`state:update`（Host 在状态板上改卡，
 * `gateway/socket.ts`）与模组装载时的 `pcSheet`（`domain/module/`）。
 */
export function skillValidationErrorOfSheet(sheet: {
  rulebook: string;
  proficientSkills?: readonly string[];
}): string | null {
  const unknown = unknownSkillNamesOfSheet(sheet);
  if (unknown.length === 0) return null;
  return skillRejectionMessageOf(unknown);
}

/** 两个字符串的编辑距离（小表用，不引依赖） */
function editDistance(a: string, b: string): number {
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = dp[j]!;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length]!;
}

/** 六维中文名与英文键（属性名本身也可当检定项，如 AI 直接说「力量」） */
export const DND5E_ABILITY_ALIASES: Record<string, Dnd5eAbility> = {
  str: 'str',
  力量: 'str',
  dex: 'dex',
  敏捷: 'dex',
  con: 'con',
  体质: 'con',
  int: 'int',
  智力: 'int',
  wis: 'wis',
  感知: 'wis',
  cha: 'cha',
  魅力: 'cha',
};

/** KP 未给 DC 时按难度档的默认 DC（5e 官方：容易 5 / 中等 10 / 困难 15 / 极难 20） */
export const DND5E_DEFAULT_DC: Record<CheckDifficulty, number> = {
  normal: 10,
  hard: 15,
  extreme: 20,
};

/** 属性调整值 = floor((属性值 − 10) / 2) */
export function abilityModifier(score: number): number {
  return Math.floor((score - 10) / 2);
}

/** 技能名规范化：小写、去空格与连字符（让「Sleight of Hand」「sleight-of-hand」「戏法」都能命中） */
export function normalizeSkillKey(skill: string): string {
  return skill
    .trim()
    .toLowerCase()
    .replace(/[\s_-]/g, '');
}

/**
 * 5e 技能修正值（服务端现算，AI 与客户端都不传数值——FR-24 红线）：
 * 属性调整值 +（熟练 ? 熟练加值 : 0）。
 * 技能名既可以是技能（含中文/英文/别名），也可以是六维本身（力量/str）。认不出返回 null（归 E-AI-01）。
 *
 * **两边都先归一到规范技能键**（M25 / P0-10）：卡里写「巧手」而 AI 问 `sleightofhand`
 * （或反过来）是指同一个技能，必须都吃到熟练加值——旧实现是拿**原字符串**逐字比，
 * 于是「巧手」与 `sleightofhand` 互相不认，熟练静默失效。
 */
export function dnd5eSkillModifier(sheet: Dnd5eSheet, skill: string): number | null {
  const ability = skillAbilityOf(skill) ?? DND5E_ABILITY_ALIASES[normalizeSkillKey(skill)];
  if (!ability) return null;
  const mod = abilityModifier(effectiveScore(sheet, ability));
  const canonical = skillKeyOf(skill);
  const proficient =
    canonical !== null && sheet.proficientSkills.some((s) => skillKeyOf(s) === canonical);
  return mod + (proficient ? sheet.proficiencyBonus : 0);
}

/**
 * **被动察觉**（P2-26）：`10 + 察觉修正`（5e 口径）。
 *
 * ## 它是什么、不是什么（**这条决定了它该被怎么用**）
 * LMoP 里有**三种用法**都要这个数（逐条出处见 `00.development/m25/engine-gap.md`
 * 的「L4 被动感知：落点核实」）：
 * - **（甲）阈值当门槛**：`c02.md:69`(套索 12)、`:71`(陷坑 15)、`c07.md:21`(暗门 15)、
 *   `c12.md:161`(绊线 20)、`c10.md:122`(僵尸臭气 10) —— **PC 被动 vs 固定 N**；
 * - **（乙）对抗检定**：`c02.md:44`（地精 `+6` 只掷一次）等 8 处 —— **怪物隐匿掷骰 vs PC 被动**；
 * - **（丙）反向**：`c03.md:11`/`:77` —— **PC 隐匿掷骰 vs NPC 被动**。
 *
 * ⚠️ **它不是「突袭判定」**：`combat:start` 的 `surprise` 是 **Host 手选枚举**
 * （`gateway/socket.ts`、用例 `combat-gateway.test.ts:2012` 钉住）—— **引擎有意不从被动感知推导**
 * （突袭是桌面判断，不是数值推导）。**本函数的作用是「给 Host 一个可查的数」，不是「自动判定」**。
 *
 * ## 为什么复用 `dnd5eSkillModifier`（而不是新写「属性 + 熟练」）
 * 那是**同一件事的第二个实现** —— 而「同一规则两处真源」是这个仓杀了一年的病。
 * 察觉熟练 + PB、不熟练不加、力量手套之类的物品影响，**全部由那一个函数负责**。
 *
 * ## 负调整**不钳**（5e 允许负被动）
 * WIS 6 ⇒ 调整 −2 ⇒ 结果 **8**（**不是 0、不是 10**）。钳到 0 会改变判定结果，
 * 而 LMoP 的（甲）类阈值（12/15/20）恰好都在这个区间附近 —— 钳了就会把「必被发现」算成「必不被发现」。
 *
 * ## ⚠️ 怪物侧现在**算不出来**（数据侧没有六维）
 * （丙）那种用法需要 **NPC 的被动察觉 = 10 + 怪物 WIS 调整值**，而 `Monster` **刻意不存六维**
 * （见 `shared/src/monster.ts` 的 `MonsterSaveBonusSchema` 注释：「六维没有消费者」）。
 * **`saveBonus.wis` 不能顶替**：那是**豁免加值**（含熟练），不是属性调整值 ——
 * 实例：`zombie` 的 `saveBonus.wis = 0`，而它的 **WIS 调整值是 −2**（差 2 正好是熟练加值）⇒
 * 拿它算会得到 **10** 而不是 **8**。
 * ⇒ **处置照 A6 先例：如实记「数据侧没有，故（丙）暂不可算」，不编号。**
 * （将来若做怪物属性检定或（丙），按同一源头（附录数据块，28/31 块有六维）加六维即可。）
 */
export function passivePerceptionOf(sheet: Dnd5eSheet): number {
  // 察觉一定认得（`DND5E_SKILLS` 里有），所以 `?? 0` 只是类型兜底，不会改变真实结果
  return 10 + (dnd5eSkillModifier(sheet, '察觉') ?? 0);
}

/**
 * 有效属性值（M25 / P2-7）：**力量**受「力量手套（设为 19）」影响，其余属性原值。
 *
 * 唯一真源：所有从属性推数值的地方都该走这里（力量豁免、运动技能、攻击/伤害加值）。
 * 缺省（没有手套 / 未装备 / 旧卡无 `itemId`）→ 原值，行为逐字段不变。
 */
function effectiveScore(sheet: Dnd5eSheet, ability: Dnd5eAbility): number {
  const base = sheet.abilities[ability];
  return ability === 'str' ? effectiveStr(sheet.items, base) : base;
}

/**
 * 5e 豁免修正值：属性调整值 +（该属性熟练 ? 熟练加值 : 0）+ **物品豁免加值**。
 *
 * 物品加值（防护戒指 +1，P2-7）放在这里，而不是各调用点：**它必须覆盖每一条豁免路径**
 * （法术豁免 / 怪物特殊动作 / 专注 / 其他）。放在推导本体是唯一不会漏的做法——
 * 详见 `item-effects.ts` 里 `saveBonusFrom` 的注释与那条架构守卫。
 */
export function dnd5eSaveModifier(sheet: Dnd5eSheet, ability: Dnd5eAbility): number {
  const mod = abilityModifier(effectiveScore(sheet, ability));
  const proficient = sheet.proficientSaves.includes(ability) ? sheet.proficiencyBonus : 0;
  return mod + proficient + saveBonusFrom(sheet.items);
}

export class Dnd5eRuleBook implements RuleBook {
  readonly id = 'dnd5e' as const;
  readonly defaultKind = 'ability' as const;

  readonly nat20Rule: Nat20Rule;

  constructor(options: Dnd5eOptions = {}) {
    this.nat20Rule = options.nat20Rule ?? DEFAULT_NAT20_RULE;
  }

  /** 5e 的 DC/AC 判定后缀为 `>=`；无后缀（如先攻 `1d20+3`）返回 null——纯骰值，无判定 */
  parseCheck(expr: string, ctx: RollContext = {}): ParsedCheck | null {
    const parsed = parseDiceExpr(expr);
    if (!parsed.check) return null;
    return {
      expr: parsed,
      check: {
        kind: ctx.kind ?? 'ability',
        target: parsed.check.target,
        difficulty: ctx.difficulty ?? 'normal',
        op: parsed.check.op,
      },
    };
  }

  adjudicate(roll: AdjudicateInput, spec: CheckSpec): CheckResult {
    // 面值规则优先于 DC 比较：nat1 即便加修正后够线也必失（官方口径）
    if (this.natApplies(spec.kind) && roll.raw === 20) {
      return { outcome: 'critical', grade: 'normal' };
    }
    if (this.natApplies(spec.kind) && roll.raw === 1) {
      return { outcome: 'fumble', grade: 'normal' };
    }

    const op = spec.op ?? '>=';
    const passed =
      op === '<='
        ? roll.total <= spec.target
        : op === '='
          ? roll.total === spec.target
          : roll.total >= spec.target;
    return { outcome: passed ? 'success' : 'fail', grade: 'normal' };
  }

  /**
   * 对抗检定（FR-20）：比 total（双方 d20 + 各自修正），高者胜，相等为僵持（tie）。
   * 5e 对抗不看成功等级，故 OpposedSide.roll 传入的是该方 total。
   */
  adjudicateOpposed(a: OpposedSide, b: OpposedSide): OpposedResult {
    if (a.roll === b.roll) return { winner: 'tie' };
    return { winner: a.roll > b.roll ? 'a' : 'b' };
  }

  private natApplies(kind: CheckSpec['kind']): boolean {
    return this.nat20Rule === 'all_d20' || kind === 'attack';
  }
}
