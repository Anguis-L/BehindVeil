import {
  SPELL_LEVEL_LABELS,
  canCastAtLevel,
  cantripDamageExpr,
  spellAttackBonus,
  spellSaveDc,
  spellSlotLevelFor,
  targetingOf,
  upcastDamageExpr,
  upcastHealingExpr,
  type AttackMode,
  type ConditionState,
  type CoverKind,
  type Dnd5eAbility,
  type Spell,
  type SpellArea,
  type SpellTargeting,
} from '@behindveil/shared';
import { critDamageExpr, type DamageRulesInput } from './attack.js';
import { canCastReaction, type ReactionEventContext } from './reaction.js';
import { resolveAttack, type ResolutionDefender } from './resolve-attack.js';
import { resolveSave } from './resolve-save.js';
import { spellModelStatusOf } from './spell-effects.js';

/**
 * 施法编排（M24）——把「一道法术该怎么结算」收敛成一个纯函数。
 *
 * ## 分层（与 `resolveAttack` / `resolveSave` 完全一致）
 *
 * 本层**不掷骰**、**不改板**：只产出「该掷什么、掷完套什么规则、命中/豁免后掉多少」。
 * 随机源（CSPRNG）与审计流水号由网关统一负责（CODING_STANDARDS §2.2 服务端权威）。
 * 这样同一个法术在四条路径（玩家施法 / KP 回合 / AI 指令 / 反应法术）上行为一致。
 *
 * ## 与既有引擎的复用关系（**不新写规则**）
 *
 * - `resolution='attack'` → 走 `resolveAttack`（掩体、优劣势、力竭、自动重击、射程带全部复用）
 * - `resolution='save'` → 走 `resolveSave`（掩体敏捷豁免加值、力竭、自动失败全部复用）
 * - 伤害 → 走 `applyDamageRules`（抗性/免疫/易伤/临时生命值全部复用）
 *
 * 本模块只做**法术特有的那部分**：环阶校验、法术位记账、施法属性、戏法强化、升环、
 * 范围效应、专注建立、以及「一次施法最多消耗一个法术位」这条硬限速。
 *
 * ## 房规（ADR-2026-10-30）
 *
 * - R1：效应区域按「格子中心落在区域内即覆盖」（`area.ts`）
 * - R2：法术攻击可重击（推得口径，非原文直述）——复用 `critDamageExpr`
 * - R3：`utility` 法术只记账，不产生数值
 */

// ---- 施法者与目标 ----

/** 施法者侧：卡面数据 + 状态 + 施法属性 */
export interface CasterInput {
  /** 施法属性调整值（由调用方从角色卡六维现算，本层不认角色卡结构） */
  spellcastingMod: number;
  /** 熟练加值 */
  proficiencyBonus: number;
  /** 施法者当前的结构化状态 */
  conditions: readonly ConditionState[];
  /** 角色总等级（戏法强化按**总等级**，5/11/17 三档） */
  characterLevel: number;
  /** 本回合已消耗的法术位环阶（用于「每回合至多一个法术位」限速）；无则 undefined */
  slotUsedThisTurn?: number;
  /**
   * 这个施法者是否走**法术位**体系（M24）。
   *
   * 缺省 `true`（玩家角色）。**怪物施法传 `false`**：规则书里怪物施法写的是
   * 「每日 X 次 / 随意施展」，没有法术位这个概念，成本由动作槽表达。
   * 若不给这个开关，怪物施放三环法术会被记成「消耗了三环法术位」——
   * 而怪物根本没有法术位，账目会凭空多出一项。
   */
  usesSpellSlots?: boolean;
}

/** 目标侧：与攻击/豁免判定所需的最小集合 */
export interface CastTargetInput {
  /** 目标令牌 id（`pc:` / `mon:`） */
  tokenId: string;
  /** 展示名 */
  name: string;
  /** 卡面 AC（未含掩体） */
  ac: number;
  /** 目标的结构化状态 */
  conditions: readonly ConditionState[];
  /** 目标所处掩体（来自令牌 `cover`） */
  cover?: CoverKind;
  /** 目标本回合回避（来自令牌 `slots.dodging`） */
  dodging?: boolean;
  /** 是否目标的擒抱者（受擒状态判定用） */
  isGrappler?: boolean;
  /** 伤害抗性/免疫/易伤（怪物卡或角色卡） */
  resistances?: readonly string[];
  immunities?: readonly string[];
  vulnerabilities?: readonly string[];
}

/** 施法请求（网关从状态板与地图收集后传入） */
export interface CastInput {
  spell: Spell;
  caster: CasterInput;
  /** 施法者令牌 id（专注要记在它身上） */
  casterTokenId: string;
  /**
   * 取「某个令牌身上攻击/豁免的附加骰式」的口径（P2-10 祝福术 `1d4`）。
   *
   * 为什么是本层回调而不是直接读状态板：`cast.ts` 是**纯函数**、不认识状态板
   * （模块注释的分层约定）；法术攻击的附加骰属于**施法者**、法术豁免的属于**目标**，
   * 两边都由调用方按各自权威源喂进来。
   * `kind` 区分「攻击检定」与「豁免」：祝福术/灾祸术给两者，抵抗术**只给豁免**
   * （P2-12）——所以读取口径分成 `attackBonusOf` / `saveBonusOf`，由调用方按 kind 选。
   */
  bonusExprOf?: (tokenId: string, kind: 'attack' | 'save') => string | undefined;
  /**
   * 使用的法术位环阶：戏法传 0；不升环时传法术自身环阶；升环时传更高环。
   * 仪式施法传 0（不耗位）。
   */
  slotLevel: number;
  /** 是否用仪式版施展（+10 分钟、不耗位、不可升环） */
  useRitual?: boolean;
  /** 单体/多体目标（`targeting='self'` 时可为空） */
  targets: readonly CastTargetInput[];
  /** 施法者与目标的距离（尺）；单体法术用 */
  distanceFt?: number;
  /** 范围效应（有 `area` 的法术由网关先算好覆盖令牌再传 targets） */
  area?: SpellArea;
  /** 区域内的令牌（用于提示「波及 N 个」） */
  areaTargetCount?: number;
  /**
   * 反应法术的触发事件（M24，仅反应法术需要）。
   *
   * **必须由网关在真实动作发生后构造**（如「怪物刚命中了 PC」），不能让客户端声明——
   * 否则玩家可以随时声称「我刚被命中」，等于白送一次护盾术。
   * 不给 = 不是反应时机 → 引擎拒绝并说明原因。
   */
  reactionEvent?: ReactionEventContext;
  /** 本回合/本轮反应是否已用（来自令牌 `slots.reactionUsed`） */
  reactionUsed?: boolean;
}

// ---- 产出 ----

/** 单个目标的结算计划 */
export interface TargetResolution {
  tokenId: string;
  name: string;
  /** 法术攻击（resolution='attack'） */
  attack?: {
    /** 攻击骰式（含 adv/dis 与有效 AC） */
    expr: string;
    effectiveAc: number;
    mode: AttackMode;
    reasons: string[];
    autoCritical: boolean;
    /** 命中后的伤害骰式（普通） */
    damageExpr?: string;
    /** 重击时的伤害骰式 */
    critExpr?: string;
    /** 伤害类型 */
    damageType?: string;
    /** 抗性结算规则（交给 applyDamageRules） */
    damageRules?: Omit<DamageRulesInput, 'total'>;
  };
  /** 豁免（resolution='save'） */
  save?: {
    expr: string;
    modifier: number;
    dc: number;
    ability: Dnd5eAbility;
    /** 成功时伤害减半 */
    halfOnSuccess: boolean;
    /** 失败时伤害骰式 */
    damageExpr?: string;
    damageType?: string;
    damageRules?: Omit<DamageRulesInput, 'total'>;
    /** 豁免骰不可掷的原因（全掩体 / 自动失败） */
    autoFail?: string;
    blocked?: string;
    reasons: string[];
  };
  /** 直接伤害（resolution='auto'，如魔法飞弹） */
  auto?: {
    damageExpr?: string;
    damageType?: string;
    damageRules?: Omit<DamageRulesInput, 'total'>;
  };
  /** 治疗（有 healing 时） */
  healing?: { expr: string };
}

/** 一次施法的完整解析 */
export interface CastResolution {
  /** 不能施法时的原因；有值时不要掷骰、不要扣位 */
  blocked?: string;
  /** 施法者令牌 id（专注落它） */
  casterTokenId: string;
  /** 法术名（提示用） */
  spellName: string;
  /** 实际消耗的法术位环阶（0 = 不耗位：戏法/仪式） */
  slotLevelUsed: number;
  /** 是否建立专注 */
  concentration: boolean;
  /** 专注持续时间（回合数）；无上限时 undefined */
  concentrationRounds?: number;
  /** 目标结算列表 */
  targets: TargetResolution[];
  /** 人读的判定过程（不含骰值，可进系统提示与 KP 叙事依据） */
  steps: string[];
}

/** 伤害类型可读名在 `DAMAGE_TYPE_LABELS`，这里只做类型擦除的窄化 */
type DamageRulesBase = Omit<DamageRulesInput, 'total'>;

function damageRulesOf(target: CastTargetInput, type: string | undefined): DamageRulesBase {
  return {
    ...(type !== undefined ? { damageType: type as DamageRulesBase['damageType'] } : {}),
    ...(target.resistances !== undefined
      ? { resistances: target.resistances as DamageRulesBase['resistances'] }
      : {}),
    ...(target.immunities !== undefined
      ? { immunities: target.immunities as DamageRulesBase['immunities'] }
      : {}),
    ...(target.vulnerabilities !== undefined
      ? { vulnerabilities: target.vulnerabilities as DamageRulesBase['vulnerabilities'] }
      : {}),
  };
}

/** 施法属性中文名（提示用） */
const ABILITY_LABELS: Record<Dnd5eAbility, string> = {
  str: '力量',
  dex: '敏捷',
  con: '体质',
  int: '智力',
  wis: '感知',
  cha: '魅力',
};

/**
 * 解析一次施法：产出每个目标该掷什么、掷完套什么规则，以及法术位与专注的记账。
 *
 * 判定顺序（越靠前越前置）：
 * 1. **环阶校验**（`canCastAtLevel`）：用低环位施展高环法术 → 直接拒
 * 2. **每回合一个法术位**（规则书原文硬限速）：已耗位则拒；戏法/仪式不受限
 * 3. **目标合法性**：`targeting='self'` 不需要目标；单体法术无目标 → 拒
 * 4. 按 `resolution` 分派：attack / save / auto / utility
 */
export function resolveCast(input: CastInput): CastResolution {
  const { spell, caster, slotLevel } = input;
  const steps: string[] = [];
  const targets: TargetResolution[] = [];
  const base = {
    casterTokenId: input.casterTokenId,
    spellName: spell.name,
    targets,
    steps,
  };

  // ① 环阶校验
  const levelCheck = canCastAtLevel(spell, slotLevel, input.useRitual === true);
  if (!levelCheck.ok) {
    steps.push(`无法施法：${levelCheck.reason}`);
    return { ...base, blocked: levelCheck.reason, slotLevelUsed: 0, concentration: false };
  }

  // ①b 施法时间校验（M24）：反应法术不能当普通动作施放。
  //    规则书里反应法术（护盾术/羽落术/炼狱叱喝/法术反制）只在**特定触发条件**下可用，
  //    用动作去施放等于绕开触发条件白送一次效果。
  //    反应窗口本身尚未实现（见 ADR「不做」清单），因此这里明确拒绝并说明原因，
  //    而不是静默把它当动作法术结算。
  // ①b 反应法术（M24）：只在触发条件满足时可用，且每轮只有一个反应。
  //    调用方必须给出**刚刚发生的触发事件**（由网关在真实动作后构造，客户端不能声明，
  //    否则玩家可以随时声称「我刚被命中」白嫖一次护盾术）。
  //    没给触发事件 = 不是反应时机 → 拒绝并说明。
  if (spell.castingTime.kind === 'reaction') {
    const availability = canCastReaction({
      spell,
      ctx: input.reactionEvent ?? { event: 'hit-by-attack' },
      ...(input.reactionUsed !== undefined ? { reactionUsed: input.reactionUsed } : {}),
      incapacitated: false,
    });
    if (input.reactionEvent === undefined) {
      const reason = `${spell.name}的施法时间是反应，只能在触发条件满足时使用（${spell.castingTime.text}）`;
      steps.push(`无法施法：${reason}`);
      return { ...base, blocked: reason, slotLevelUsed: 0, concentration: false };
    }
    if (!availability.allowed) {
      steps.push(`无法施法：${availability.reason}`);
      return {
        ...base,
        blocked: availability.reason,
        slotLevelUsed: 0,
        concentration: false,
      };
    }
    steps.push(`反应触发：${availability.triggerLabel ?? spell.castingTime.text}`);
  }
  // 施法时间超过一个动作的法术（1 分钟以上）：规则书要求「每个自己的回合都执行魔法动作
  // 并保持专注」，无法在一回合内结算完，交 Host 裁决。
  if (spell.castingTime.kind === 'longer') {
    const reason = `${spell.name}的施法时间超过一个动作（${spell.castingTime.text}），战斗中无法在一回合内完成`;
    steps.push(`无法施法：${reason}`);
    return { ...base, blocked: reason, slotLevelUsed: 0, concentration: false };
  }

  // ② 每回合至多消耗一个法术位（规则书原文：「每个回合中，你通过施展法术的方式至多
  //    只能消耗一个法术位……你不能在使用魔法动作消耗法术位施展一个法术后，再在同一回合内
  //    用附赠动作消耗法术位施展另一道法术。」）
  const slotUsed = spellSlotLevelFor(spell, input.useRitual === true);
  if (slotUsed > 0 && caster.slotUsedThisTurn !== undefined) {
    const reason = `本回合已经消耗过${SPELL_LEVEL_LABELS[caster.slotUsedThisTurn] ?? ''}法术位，规则每回合至多消耗一个法术位`;
    steps.push(`无法施法：${reason}`);
    return { ...base, blocked: reason, slotLevelUsed: 0, concentration: false };
  }

  // ③ 目标合法性
  //    用 `targetingOf` 而不是直接读 `spell.targeting`：数据里部分法术没填该字段，
  //    且 `range.kind='self'` 不等于「只影响自己」（雷鸣波这类是以自身为源点的范围法术）。
  const targeting = targetingOf(spell);
  if (targeting !== 'self' && input.targets.length === 0) {
    const reason = `${spell.name}需要指定目标`;
    steps.push(`无法施法：${reason}`);
    return { ...base, blocked: reason, slotLevelUsed: 0, concentration: false };
  }
  if (targeting === 'self' && input.targets.length > 0) {
    const reason = `${spell.name}的目标是自身，不能指定其他目标`;
    steps.push(`无法施法：${reason}`);
    return { ...base, blocked: reason, slotLevelUsed: 0, concentration: false };
  }

  // ④ 记账信息
  const slotText =
    slotUsed === 0
      ? spell.level === 0
        ? '戏法，不消耗法术位'
        : '仪式施法，不消耗法术位'
      : `消耗${SPELL_LEVEL_LABELS[slotLevel] ?? `${slotLevel} 环`}法术位`;
  steps.push(`施法：${spell.name}（${SPELL_LEVEL_LABELS[spell.level]}，${slotText}）`);
  if (spell.duration.concentration) {
    steps.push(
      `需要专注${spell.duration.text ? `（${spell.duration.text}）` : ''}；开始新的专注会打断旧的`,
    );
  }
  if (input.useRitual === true) steps.push('仪式版：施法时间 +10 分钟，且不可升环');
  if (spell.area !== undefined && input.areaTargetCount !== undefined) {
    steps.push(`效应区域波及 ${input.areaTargetCount} 个令牌`);
  }

  // ⑤ 按结算方式分派
  switch (spell.resolution) {
    case 'attack':
      for (const target of input.targets) {
        targets.push(
          resolveSpellAttack(
            spell,
            caster,
            target,
            input.distanceFt ?? 0,
            slotLevel,
            steps,
            // 法术攻击的附加骰属于**施法者**（被祝福的施法者）
            input.bonusExprOf?.(input.casterTokenId, 'attack'),
          ),
        );
      }
      break;
    case 'save':
      for (const target of input.targets) {
        targets.push(
          // 法术豁免的附加骰属于**目标**（被祝福的防守方）
          resolveSpellSave(
            spell,
            caster,
            target,
            slotLevel,
            steps,
            input.bonusExprOf?.(target.tokenId, 'save'),
          ),
        );
      }
      break;
    case 'auto':
      for (const target of input.targets) {
        targets.push(resolveSpellAuto(spell, caster, target, slotLevel, steps));
      }
      break;
    case 'utility':
      // 房规 R3：功能类法术只记账，不产生任何数值。效果由 KP 叙事表达。
      //
      // **例外：带 healing 的 utility 法术**（疗伤术/治愈真言/治疗祷言/活力灵光/
      // 群体治愈真言/群体疗伤术/再生术，共 7 条）。规则书里它们是「恢复 X 点生命值」，
      // 这是**确定数值**、不是叙事裁决的事——此前这条分支把 healing 一起吞掉了，
      // 后果是 7 个治疗法术在真实路径上从来不给任何人回血（2026-10-31 实测缺陷）。
      // 有 healing 就走数值结算，没有的才是纯功能类。
      if (spell.healing !== undefined) {
        const expr =
          spell.level === 0
            ? spell.healing.expr
            : upcastHealingExpr(
                spell.healing.expr,
                spell.healing.upcastPerLevel,
                slotLevel,
                spell.level,
              );
        for (const target of input.targets) {
          targets.push({
            tokenId: target.tokenId,
            name: target.name,
            healing: { expr },
          });
        }
        steps.push(`治疗：恢复 ${expr} 点生命值（由服务端掷骰落板）`);
      } else {
        /**
         * 文案必须**由实际分支决定**（2026-10-31 修的实测缺陷：引擎明明按映射表落了
         * `acBonus: 2`，同一行却告诉 KP「具体效果由 KP 叙事裁决」——KP 会再叙述一份 +2、
         * 玩家则被告知「什么都没发生」。三者串成同一句话就是这次的病根。）
         */
        const status = spellModelStatusOf(spell);
        if (status.kind === 'narrative-by-design') {
          steps.push('功能类法术：引擎只记录「已施放 / 扣位 / 建专注」，具体效果由 KP 叙事裁决');
        } else if (status.kind === 'numeric-not-modeled') {
          steps.push('这个法术在规则上**是有数值的**，但引擎尚未实现——本回合不会改动任何数值');
        }
        // `modeled`：这里**不下结论**——网关按 `spell-effects.ts` 的映射表落板后如实播「已应用什么」
      }
      break;
  }

  return {
    ...base,
    /**
     * 实际消耗的法术位环阶。
     *
     * 由 `CasterInput.usesSpellSlots` 决定：怪物施法**没有法术位体系**
     * （规则书写的是「每日 X 次 / 随意施展」），因此对它们恒为 0；
     * 玩家角色才按 `spellSlotLevelFor` 记账（戏法/仪式为 0）。
     */
    slotLevelUsed: caster.usesSpellSlots === false ? 0 : slotUsed,
    concentration: spell.duration.concentration,
    ...(spell.duration.concentration && spell.duration.rounds !== undefined
      ? { concentrationRounds: spell.duration.rounds }
      : {}),
  };
}

/** 法术攻击：复用 `resolveAttack`（掩体/优劣势/力竭/自动重击/射程带全部走既有引擎） */
function resolveSpellAttack(
  spell: Spell,
  caster: CasterInput,
  target: CastTargetInput,
  distanceFt: number,
  slotLevel: number,
  steps: string[],
  /** 攻击检定的附加骰式（祝福术 `1d4`，P2-10）；缺省即旧行为 */
  bonusExpr?: string,
): TargetResolution {
  const bonus = spellAttackBonus(caster.spellcastingMod, caster.proficiencyBonus);
  const level = caster.characterLevel;
  const baseExpr =
    spell.damage !== undefined
      ? spell.level === 0
        ? cantripDamageExpr(spell.damage, level)
        : upcastDamageExpr(spell.damage.expr, spell.damage.upcastPerLevel, slotLevel, spell.level)
      : undefined;

  const defender: ResolutionDefender = {
    conditions: target.conditions,
    ac: target.ac,
    ...(target.dodging !== undefined ? { dodging: target.dodging } : {}),
    ...(target.isGrappler !== undefined ? { isGrappler: target.isGrappler } : {}),
    ...(target.resistances !== undefined
      ? { resistances: target.resistances as ResolutionDefender['resistances'] }
      : {}),
    ...(target.immunities !== undefined
      ? { immunities: target.immunities as ResolutionDefender['immunities'] }
      : {}),
    ...(target.vulnerabilities !== undefined
      ? { vulnerabilities: target.vulnerabilities as ResolutionDefender['vulnerabilities'] }
      : {}),
  };

  const isRanged = spell.attackKind === 'ranged';
  const resolution = resolveAttack({
    attacker: {
      conditions: caster.conditions,
      attackBonus: bonus,
      ...(baseExpr !== undefined ? { damageExpr: baseExpr } : {}),
      ...(spell.damage !== undefined ? { damageType: spell.damage.type } : {}),
    },
    defender,
    cover: target.cover ?? 'none',
    distanceFt,
    /**
     * 触及范围恒为 5 尺，**远程法术攻击也一样**。
     *
     * 理由：`planAttack` 用「距离 ≤ reachFt」判定近身，而这条近身判定只服务一件事——
     * 麻痹/昏迷目标的「5 尺内命中自动重击」。规则书原文是「攻击者位于目标 5 尺内且目标
     * 麻痹或昏迷 → 自动重击」，**不区分近战与远程**。若远程法术传 0，5 尺内的远程法术攻击
     * 就会漏掉自动重击（实测踩过）。
     */
    reachFt: 5,
    ...(isRanged && spell.range.ft !== undefined
      ? { ranged: { normalFt: spell.range.ft, longFt: spell.range.ft } }
      : {}),
    // 祝福术等：攻击检定额外一颗骰（P2-10），原样透传
    ...(bonusExpr !== undefined ? { bonusExpr } : {}),
  });

  steps.push(
    `法术攻击（${isRanged ? '远程' : '近战'}法术攻击，加值 +${bonus}）：${resolution.attackExpr}`,
  );
  for (const reason of resolution.reasons) steps.push(`判定依据：${reason}`);
  if (resolution.autoCritical) steps.push('命中即重击：目标麻痹/昏迷且在 5 尺内');

  if (resolution.blocked !== undefined) {
    steps.push(`目标无法被攻击：${resolution.blocked}`);
    return { tokenId: target.tokenId, name: target.name };
  }

  // 房规 R2：法术攻击可重击（按「攻击检定」统一语义推得，非规则书原文直述）
  const damageExpr = resolution.damage?.expr;
  return {
    tokenId: target.tokenId,
    name: target.name,
    attack: {
      expr: resolution.attackExpr,
      effectiveAc: resolution.effectiveAc,
      mode: resolution.mode,
      reasons: resolution.reasons,
      autoCritical: resolution.autoCritical,
      ...(damageExpr !== undefined ? { damageExpr } : {}),
      ...(damageExpr !== undefined ? { critExpr: critDamageExpr(damageExpr) } : {}),
      ...(resolution.damage?.type !== undefined ? { damageType: resolution.damage.type } : {}),
      ...(resolution.damage !== undefined ? { damageRules: resolution.damage.rules } : {}),
    },
  };
}

/** 豁免：复用 `resolveSave`（掩体敏捷加值/力竭/自动失败全部走既有引擎） */
function resolveSpellSave(
  spell: Spell,
  caster: CasterInput,
  target: CastTargetInput,
  slotLevel: number,
  steps: string[],
  /** 豁免的附加骰式（祝福术 `1d4`，P2-10）；缺省即旧行为 */
  bonusExpr?: string,
): TargetResolution {
  const ability = spell.save?.ability ?? 'dex';
  const dc = spellSaveDc(caster.spellcastingMod, caster.proficiencyBonus);
  const baseMod = saveModifierOf(target, ability);

  const plan = resolveSave({
    base: baseMod,
    ability,
    conditions: target.conditions,
    dc,
    ...(target.cover !== undefined ? { cover: target.cover } : {}),
    // 祝福术等：豁免额外一颗骰（P2-10），原样透传
    ...(bonusExpr !== undefined ? { bonusExpr } : {}),
  });

  const damageExpr =
    spell.damage !== undefined
      ? spell.level === 0
        ? cantripDamageExpr(spell.damage, caster.characterLevel)
        : upcastDamageExpr(spell.damage.expr, spell.damage.upcastPerLevel, slotLevel, spell.level)
      : undefined;

  steps.push(
    `豁免：${target.name} 掷${ABILITY_LABELS[ability]}豁免（DC ${dc}${
      plan.autoFail !== undefined
        ? `，${plan.autoFail}`
        : plan.blocked !== undefined
          ? `，${plan.blocked}`
          : ''
    }）`,
  );

  return {
    tokenId: target.tokenId,
    name: target.name,
    save: {
      expr: plan.expr,
      modifier: plan.modifier,
      dc,
      ability,
      halfOnSuccess: spell.save?.halfOnSuccess === true,
      ...(damageExpr !== undefined ? { damageExpr } : {}),
      ...(spell.damage !== undefined ? { damageType: spell.damage.type } : {}),
      ...(damageExpr !== undefined
        ? { damageRules: damageRulesOf(target, spell.damage?.type) }
        : {}),
      ...(plan.autoFail !== undefined ? { autoFail: plan.autoFail } : {}),
      ...(plan.blocked !== undefined ? { blocked: plan.blocked } : {}),
      reasons: plan.reasons,
    },
  };
}

/** 自动伤害（无攻击无豁免，如魔法飞弹）：直接给骰式与抗性规则 */
function resolveSpellAuto(
  spell: Spell,
  caster: CasterInput,
  target: CastTargetInput,
  slotLevel: number,
  steps: string[],
): TargetResolution {
  if (spell.damage === undefined) {
    return { tokenId: target.tokenId, name: target.name };
  }
  const expr =
    spell.level === 0
      ? cantripDamageExpr(spell.damage, caster.characterLevel)
      : upcastDamageExpr(spell.damage.expr, spell.damage.upcastPerLevel, slotLevel, spell.level);
  steps.push(`自动伤害：${target.name} 受到 ${expr}（${spell.damage.type}），无攻击无豁免`);
  return {
    tokenId: target.tokenId,
    name: target.name,
    auto: {
      damageExpr: expr,
      damageType: spell.damage.type,
      damageRules: damageRulesOf(target, spell.damage.type),
    },
    ...(spell.healing !== undefined ? { healing: { expr: spell.healing.expr } } : {}),
  };
}

/**
 * 目标的豁免修正：属性调整值 +（该属性熟练 ? 熟练加值 : 0）。
 *
 * 本层不认角色卡结构（与 `resolveSave` 同一理由：怪物、NPC、旧存档都得能算）。
 * 调用方若知道目标的豁免熟练，应自行算好后传入——因此 `CastTargetInput` 留了
 * `saveBonus` 覆盖口子。
 */
function saveModifierOf(target: CastTargetInput, ability: Dnd5eAbility): number {
  const override = (
    target as CastTargetInput & { saveBonus?: Partial<Record<Dnd5eAbility, number>> }
  ).saveBonus;
  return override?.[ability] ?? 0;
}

/** 施法目标合法性的一句话说明（网关拒绝时用） */
export function describeTargeting(targeting: SpellTargeting): string {
  switch (targeting) {
    case 'self':
      return '自身';
    case 'point':
      return '一点';
    case 'creature':
      return '一名生物';
    case 'creatures':
      return '多名生物';
    case 'object':
      return '一个物件';
  }
}
