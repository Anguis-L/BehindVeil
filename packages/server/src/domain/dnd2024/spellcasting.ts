import {
  SPELL_SLOT_RESOURCE_NAMES,
  type AbilityKey,
  type ClassDefinition,
  type Dnd2024ClassId,
  type Dnd5eSheet,
  type Resource,
  type Spell,
  type SpellSlotTable,
} from '@behindveil/shared';
import { abilityModifier } from './progression.js';
import { slotsAtLevel } from './spells.js';

/**
 * 施法者画像：从角色卡 + 职业数据推出「谁在施法、用什么属性、有多少法术位」。
 *
 * ## 为什么需要这一层
 *
 * 规则书两个公式（法术豁免 DC = 8 + 施法属性调整值 + 熟练加值；法术攻击加值 =
 * 施法属性调整值 + 熟练加值）都需要「施法属性调整值」与「熟练加值」。
 *
 * 但角色卡上**没有** `spellcastingAbility` 字段——施法属性是**职业属性**，记在
 * `ClassDefinition.spellcasting.ability`（中文串如「智力」）。所以必须「卡上的 classId →
 * 查职业数据 → 中文属性名 → 六维键 → 卡上的属性值 → 调整值」。这条链每一步都可能断
 * （卡没填 classId、职业数据缺文件、中文串没认出来），因此**每一处都必须能返回可读原因**，
 * 而不是默默算成 0——默默算 0 会让玩家看到一个错得离谱的 DC 却不知道为什么。
 *
 * ## 法术位怎么记账
 *
 * 沿用既有的 `StateBoardPc.resources`（`ResourceSchema`），名字用 `SPELL_SLOT_RESOURCE_NAMES`
 * 的约定（「一环法术位」…「九环法术位」）。理由见 ADR-2026-10-30：`resources` 的注释
 * 本来就写明它承载法术位，新增角色卡字段会引发判别联合的全仓消费面改造。
 *
 * **规则表与桌上余额是两件事**：`slotsAtLevel` 回答「规则允许几个」（来自规则书表），
 * `resources` 回答「现在还剩几个」（Host 维护/长休恢复）。两者不一致时以 `resources` 为准
 * ——桌上余额才是玩家实际能用的，规则表只是校验上限。
 */

/** 施法属性中文名 → 六维键（职业数据里的 ability 是中文串） */
const SPELLCASTING_ABILITY_BY_LABEL: Array<[string, AbilityKey]> = [
  ['力量', 'str'],
  ['敏捷', 'dex'],
  ['体质', 'con'],
  ['智力', 'int'],
  ['感知', 'wis'],
  ['魅力', 'cha'],
];

/**
 * 从职业数据解析施法属性键。
 *
 * 中文串可能带修饰（如「智力」、理论上也可能出现「智力或感知」这种双属性表述）——
 * 取**第一个**认出来的。认不出返回 undefined（非施法职业，或数据异常）。
 */
export function spellcastingAbilityOf(cls: ClassDefinition | undefined): AbilityKey | undefined {
  const raw = cls?.spellcasting?.ability;
  if (raw === undefined || raw.trim() === '') return undefined;
  for (const [label, key] of SPELLCASTING_ABILITY_BY_LABEL) {
    if (raw.includes(label)) return key;
  }
  return undefined;
}

/** 施法者画像 */
export interface SpellcasterProfile {
  /** 施法属性键（智力/感知/魅力等） */
  ability: AbilityKey;
  /** 施法属性调整值 */
  spellcastingMod: number;
  /** 熟练加值（取角色卡上的，不由等级推导——卡里写死，与既有口径一致） */
  proficiencyBonus: number;
  /** 角色总等级（戏法强化按总等级） */
  characterLevel: number;
}

export type SpellcasterResult =
  { ok: true; profile: SpellcasterProfile } | { ok: false; reason: string };

/**
 * 从角色卡 + 职业数据推出施法者画像。
 *
 * 失败原因都是**玩家能看懂**的（「这张卡没有填职业」「这个职业不施法」），
 * 而不是让施法静默变成 0 加值。
 */
export function spellcasterOf(
  sheet: Dnd5eSheet,
  cls: ClassDefinition | undefined,
): SpellcasterResult {
  if (sheet.rulebook !== 'dnd5e') {
    return { ok: false, reason: '只有 5e 角色卡能施法' };
  }
  const classId = sheet.classId;
  if (classId === undefined) {
    return { ok: false, reason: '这张角色卡没有填职业（classId），无法确定施法属性' };
  }
  if (cls === undefined) {
    return { ok: false, reason: `找不到职业数据：${classId}` };
  }
  const ability = spellcastingAbilityOf(cls);
  if (ability === undefined) {
    return { ok: false, reason: `${cls.name}不是施法职业，不能施法` };
  }
  return {
    ok: true,
    profile: {
      ability,
      spellcastingMod: abilityModifier(sheet.abilities[ability]),
      proficiencyBonus: sheet.proficiencyBonus,
      characterLevel: sheet.level ?? 1,
    },
  };
}

/** 桌上法术位余额（来自 `StateBoardPc.resources`） */
export interface SlotBalance {
  /** 该环阶还剩几个位 */
  current: number;
  /** 该环阶上限（来自 resources 的 max） */
  max: number;
}

/**
 * 读某环阶的法术位余额。
 *
 * 缺该环资源 = 0（没记资源就是没有位）——但**不编造**：返回 0 而不是按规则表算，
 * 因为「按规则表算」等于服务端替玩家凭空造资源，会让「长休恢复」失去意义。
 */
export function slotBalanceOf(resources: readonly Resource[], spellLevel: number): SlotBalance {
  const name = SPELL_SLOT_RESOURCE_NAMES[spellLevel];
  if (name === undefined) return { current: 0, max: 0 };
  const hit = resources.find((r) => r.name === name);
  if (hit === undefined) return { current: 0, max: 0 };
  return { current: hit.current, max: hit.max };
}

/**
 * 该施法者当前能用哪个环阶的法术位（升到 N 环）——返回**有余额的最高环阶**。
 *
 * 用途：`combat:cast` 里客户端没给 `slotLevel` 时的缺省选择。规则书允许「用更高环位
 * 施展低环法术」（升环），所以缺省不该死板地用法术自身环阶——那会让玩家明明有五环位
 * 却只能放三环的火球术。
 *
 * 从高往低找第一个 `current > 0` 且 `>= spell.level` 的环阶；都空时返回 `spell.level`
 * （让后续校验给出「法术位不够」的可读原因，而不是静默失败）。
 */
export function bestSlotLevelFor(spell: Spell, resources: readonly Resource[]): number {
  if (spell.level === 0) return 0;
  for (let level = 9; level >= spell.level; level -= 1) {
    const balance = slotBalanceOf(resources, level);
    if (balance.current > 0) return level;
  }
  return spell.level;
}

/**
 * 该施法者在该等级、该环阶**规则上应该有几个**法术位（规则书表）。
 *
 * 只用于**校验与提示**（「你 3 级法师应该有两个三环位」），**不用于扣位**。
 * 扣位永远走 `resourcePatch` 改 `resources`。
 */
export function expectedSlotsAt(
  table: SpellSlotTable | null,
  classId: Dnd2024ClassId,
  level: number,
  spellLevel: number,
): number {
  if (table === null) return 0;
  return slotsAtLevel(table, classId, level, spellLevel);
}

/**
 * 把规则书的法术位表铺成 `resources` 条目（供「新建角色卡时初始化」用）。
 *
 * `resetOn: 'long_rest'`——规则书：「你会在完成一次长休时重获所有已消耗的法术位」。
 * **服务端不做自动重置**（看板红线）：这个字段只是给 Host 看的标签。
 */
export function slotResourcesFrom(
  table: SpellSlotTable | null,
  classId: Dnd2024ClassId,
  level: number,
): Resource[] {
  if (table === null) return [];
  const out: Resource[] = [];
  for (let spellLevel = 1; spellLevel <= 9; spellLevel += 1) {
    const count = slotsAtLevel(table, classId, level, spellLevel);
    if (count <= 0) continue;
    const name = SPELL_SLOT_RESOURCE_NAMES[spellLevel];
    if (name === undefined) continue;
    out.push({ name, current: count, max: count, resetOn: 'long_rest' });
  }
  return out;
}

/** 一句可读的施法者摘要（进系统提示与界面） */
export function describeSpellcaster(profile: SpellcasterProfile): string {
  const labels: Record<AbilityKey, string> = {
    str: '力量',
    dex: '敏捷',
    con: '体质',
    int: '智力',
    wis: '感知',
    cha: '魅力',
  };
  const mod = profile.spellcastingMod;
  return `施法属性 ${labels[profile.ability]}（调整值 ${mod >= 0 ? `+${mod}` : mod}），熟练加值 +${profile.proficiencyBonus}`;
}
