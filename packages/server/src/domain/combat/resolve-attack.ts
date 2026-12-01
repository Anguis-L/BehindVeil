import {
  DAMAGE_TYPE_LABELS,
  type AttackMode,
  type ConditionState,
  type CoverKind,
  type DamageResult,
  type DamageType,
} from '@behindveil/shared';
import {
  applyDamageRules,
  critDamageExpr,
  planAttack,
  type AttackInput,
  type DamageRulesInput,
} from './attack.js';
import { planAttackWithEnvironment, type AttackEnvironment } from './attack-extras.js';

/**
 * 一次攻击的完整解析（M20 / T-M20-01）。
 *
 * ## 为什么需要这一层
 *
 * 攻击在仓库里曾经有三份互不相同的实现：KP 怪物回合（过 `planAttack` 引擎）、
 * 借机攻击（裸 `1d20+加值>=AC`）、陷阱豁免（裸 `1d20+修正`）。三份口径越走越远，
 * 结果就是「掩体只在某一条路径生效」「抗性只在某一条路径生效」。
 *
 * 这里把「一次攻击该掷什么、掷完怎么算」收敛成**一个纯函数**，调用方只负责：
 *   1. 从权威源（状态板 / 地图 / 怪物卡）收集入参；
 *   2. 用服务端 CSPRNG 掷 `attackExpr`；
 *   3. 命中后按是否重击选 `damage.expr` 或 `damage.critExpr` 掷伤害；
 *   4. 把骰值交给 `applyResolvedDamage` 得到最终掉血。
 *
 * ## 边界（刻意不做的事）
 *
 * - **不掷骰**：本层只产出「该怎么掷」，随机源与审计流水号由网关的既有通道负责
 *   （CODING_STANDARDS §2.2 服务端权威）。
 * - **不改板**：掉血/昏迷/死亡判定在 `stateboard/damage-apply`（后续工单），本层只算数。
 * - **不猜数据**：射程、掩体、状态、抗性全部由调用方从权威源喂进来，缺省即「没有」。
 */

/** 攻击者侧：卡面数据 + 结构化状态 */
export interface ResolutionAttacker {
  /** 结构化状态（力竭、中毒、隐形等由 `effectsOf` 解释） */
  conditions: readonly ConditionState[];
  /** 攻击加值（已含熟练与属性修正） */
  attackBonus: number;
  /** 伤害骰式（如 `1d6+2`）；缺省表示这次攻击不造成伤害（只判命中） */
  damageExpr?: string;
  /** 伤害类型；缺省表示「无类型」，抗性/免疫/易伤一律不生效 */
  damageType?: DamageType;
  /**
   * 这次攻击是否来自**魔法武器**（M25 / P1-2）。PC 侧由 `PcWeapon.magicBonus`
   * 经 `isMagicalWeapon` 推出；怪物攻击缺省即非魔法。决定防御方的
   * `nonmagicalResistances` 是否让路。
   */
  magical?: boolean;
}

/** 防御方侧：卡面数据 + 结构化状态 + 伤害修正 */
export interface ResolutionDefender {
  conditions: readonly ConditionState[];
  /** 卡面 AC（未含掩体——掩体加值由引擎按 `cover` 叠加） */
  ac: number;
  /** 攻击者是否是目标的擒抱者（受擒状态只对擒抱者吃劣势） */
  isGrappler?: boolean;
  /** 目标本回合执行过「回避」动作（来自令牌的 `slots.dodging`） */
  dodging?: boolean;
  resistances?: readonly DamageType[];
  immunities?: readonly DamageType[];
  vulnerabilities?: readonly DamageType[];
  /**
   * **只对非魔法攻击生效**的抗性（M25 / P1-2）：怨灵/格里克「非魔法攻击的钝/穿/斩」。
   * 来源是怪物卡的 `nonmagicalResistances`；缺省即旧行为。
   */
  nonmagicalResistances?: readonly DamageType[];
}

export interface AttackResolutionInput {
  attacker: ResolutionAttacker;
  defender: ResolutionDefender;
  cover: CoverKind;
  /** 双方距离（尺） */
  distanceFt: number;
  /** 攻击者触及范围（尺） */
  reachFt: number;
  /**
   * **近战武器**攻击的触及校验（P0-12）。语义与 `AttackInput.enforceMeleeReach` 一致：
   * 只有真正的近战**武器**攻击才传 `true`；法术不传（它们的 `reachFt` 另有用途）。
   * 缺省 = 不校验（与旧实现逐字段一致 ✓）。
   */
  enforceMeleeReach?: boolean;
  /** 远程攻击的射程（尺）；近战不传 */
  ranged?: { normalFt: number; longFt: number };
  /** 攻击者 5 尺内是否有「能看到它且未失能」的敌人（远程近身劣势） */
  enemyWithin5ft?: boolean;
  /**
   * 环境修正（M22 / T-M22-03，可选）：水下 / 骑乘。
   *
   * **未传时本函数输出与旧实现逐字段一致**（回归钉）；传了才叠加：
   * - 水下远程超常规射程 → `blocked`（自动失手）；
   * - 水下近战 → 与既有 mode 合并为劣势（已有优势则抵消为 normal）；
   * - 水下 + 火焰伤害 → 目标获得火焰抗性（并入 `rules.resistances`）；
   * - `mounted` → 仅追加 `reasons: ['骑乘中']` 占位，不改骰（移动代价在 map 侧）。
   *
   * 形状与 `attack-extras.ts` 的 `AttackEnvironment` 一致，复用同一套口径。
   */
  environment?: AttackEnvironment;
  /**
   * 攻击检定的**附加骰式**（祝福术 `1d4`，M25 / P2-10）。透传给 `planAttack`，
   * 作为一条**独立骰**进骰式（不是加值）。缺省时输出与旧实现逐字段一致。
   */
  bonusExpr?: string;
}

/**
 * 伤害部分的计划：给调用方的「掷哪条、掷完套什么规则」。
 *
 * `rules` 是 `DamageRulesInput` 去掉 `total` 的形态——骰值由调用方掷后补进去。
 */
export interface ResolvedDamagePlan {
  /** 普通命中的伤害骰式 */
  expr: string;
  /** 重击时的伤害骰式（伤害骰翻倍、调整值只加一次） */
  critExpr: string;
  type?: DamageType;
  rules: Omit<DamageRulesInput, 'total'>;
}

export interface AttackResolution {
  /** 不能攻击时的原因（全掩体、超最大射程、被魅惑等）；有值时不要掷骰 */
  blocked?: string;
  /** 攻击检定骰式，如 `1d20+5>=15 dis` */
  attackExpr: string;
  /** 目标实际 AC（含掩体加值） */
  effectiveAc: number;
  mode: AttackMode;
  /** 优/劣势的来源（`planAttack` 原样给出，进 prompt 与界面） */
  reasons: string[];
  /** 命中是否自动视为重击（麻痹/昏迷且 5 尺内） */
  autoCritical: boolean;
  rangeBand?: 'melee' | 'normal' | 'long';
  /** 伤害计划；攻击者没有伤害骰时为 undefined */
  damage?: ResolvedDamagePlan;
  /** 人读的判定过程（不含骰值，可进系统提示与 KP 的描述依据） */
  steps: string[];
}

/** 把本层的入参摘成 `planAttack` 的入参（一一对应，不做任何推导） */
function toAttackInput(input: AttackResolutionInput): AttackInput {
  return {
    attacker: {
      conditions: input.attacker.conditions,
      attackBonus: input.attacker.attackBonus,
    },
    defender: {
      conditions: input.defender.conditions,
      ac: input.defender.ac,
      ...(input.defender.isGrappler !== undefined ? { isGrappler: input.defender.isGrappler } : {}),
      ...(input.defender.dodging !== undefined ? { dodging: input.defender.dodging } : {}),
    },
    cover: input.cover,
    distanceFt: input.distanceFt,
    reachFt: input.reachFt,
    ...(input.enforceMeleeReach !== undefined
      ? { enforceMeleeReach: input.enforceMeleeReach }
      : {}),
    ...(input.ranged !== undefined ? { ranged: input.ranged } : {}),
    ...(input.enemyWithin5ft !== undefined ? { enemyWithin5ft: input.enemyWithin5ft } : {}),
    // 祝福术等「攻击检定额外一颗骰」：原样透传，不在本层做任何推导
    ...(input.bonusExpr !== undefined ? { bonusExpr: input.bonusExpr } : {}),
  };
}

/** 伤害类型的可读名；缺省时说「无类型」而不是说「钝击」（不能默认成最常见的那一种） */
function damageTypeLabel(type: DamageType | undefined): string {
  return type === undefined ? '无类型' : DAMAGE_TYPE_LABELS[type];
}

/**
 * 解析一次攻击：产出骰式、有效 AC、优劣势、是否自动重击、伤害计划与判定步骤。
 *
 * 规则口径全部照 5e 2024「进行攻击」，细节在 `attack.ts` 的 `planAttack` 里；
 * 本函数只做**编排**，不重复实现任何规则——这样以后口径只改一处。
 */
export function resolveAttack(input: AttackResolutionInput): AttackResolution {
  const baseInput = toAttackInput(input);
  // 环境修正走 attack-extras 的叠加层（M22 / T-M22-03）：未传 environment 时
  // 仍调 `planAttack` 本体，输出与旧实现逐字段一致（回归钉）。
  const plan =
    input.environment === undefined
      ? planAttack(baseInput)
      : planAttackWithEnvironment({
          ...baseInput,
          ...(input.environment.underwater !== undefined
            ? { underwater: input.environment.underwater }
            : {}),
          ...(input.environment.mounted !== undefined
            ? { mounted: input.environment.mounted }
            : {}),
        });
  const steps: string[] = [];

  const resolution: AttackResolution = {
    ...(plan.blocked !== undefined ? { blocked: plan.blocked } : {}),
    attackExpr: plan.expr,
    effectiveAc: plan.effectiveAc,
    mode: plan.mode,
    reasons: [...plan.reasons],
    autoCritical: plan.autoCritical,
    ...(plan.rangeBand !== undefined ? { rangeBand: plan.rangeBand } : {}),
    steps,
  };

  if (plan.blocked !== undefined) {
    steps.push(`无法攻击：${plan.blocked}`);
    return resolution;
  }

  steps.push(`攻击检定 ${plan.expr}（有效 AC ${plan.effectiveAc}）`);
  if (input.bonusExpr !== undefined) steps.push(`祝福：攻击检定额外 ${input.bonusExpr}`);
  for (const reason of plan.reasons) steps.push(`判定依据：${reason}`);
  if (plan.autoCritical) {
    steps.push('命中即重击：目标处于麻痹/昏迷，且攻击者在其 5 尺内');
  }

  const rawDamageExpr = input.attacker.damageExpr;
  if (rawDamageExpr === undefined || rawDamageExpr.trim() === '') {
    steps.push('这次攻击没有伤害骰，只判定命中');
    return resolution;
  }

  const type = input.attacker.damageType;
  const typeLabel = damageTypeLabel(type);
  const critExpr = critDamageExpr(rawDamageExpr);

  // 水下环境：完全浸没的生物具有火焰抗性（玩家手册 2024「水下战斗」）。
  // 只在「水下 + 火焰伤害」时把 'fire' 并入抗性；其余情况保持调用方给的抗性原样
  // （未传 environment / 非火焰时这里是同一个引用，保证输出与旧实现一致）。
  const underwaterFireResistance = input.environment?.underwater !== undefined && type === 'fire';
  const resistances =
    underwaterFireResistance && !(input.defender.resistances ?? []).includes('fire')
      ? [...(input.defender.resistances ?? []), 'fire' as const]
      : input.defender.resistances;

  // 魔法武器 × 「只对非魔法攻击生效」的抗性（M25 / P1-2）。
  //
  // 判定只在这里做一次：`magical` 由攻击方（PC 武器）给出，条件抗性由防御方
  // （怪物卡）给出，两段都**原样传给** `applyDamageRules`，由它决定是否让路——
  // 本层不预先合并/剔除，免得同一件事在两层各判一次（与水下火抗同一口径）。
  const magical = input.attacker.magical === true;
  const nonmagicalResistances = input.defender.nonmagicalResistances;

  // 抗性/免疫/易伤只在**知道伤害类型**时才谈得上——没有类型就是无类型伤害，
  // 任何一条都不匹配（这正是当前线上路径漏掉的那一环）。
  const rules: Omit<DamageRulesInput, 'total'> = {
    ...(type !== undefined ? { damageType: type } : {}),
    ...(resistances !== undefined ? { resistances } : {}),
    ...(input.defender.immunities !== undefined ? { immunities: input.defender.immunities } : {}),
    ...(input.defender.vulnerabilities !== undefined
      ? { vulnerabilities: input.defender.vulnerabilities }
      : {}),
    ...(magical ? { magical: true } : {}),
    ...(nonmagicalResistances !== undefined ? { nonmagicalResistances } : {}),
    // 注意：**不传 tempHp**。临时生命值由 `hpPatch` 统一吸收一次
    // （先扣 sheet.tempHp、剩余才扣真实 hp）；这里再传一遍会变成扣两次。
  };

  resolution.damage = {
    expr: rawDamageExpr,
    critExpr,
    ...(type !== undefined ? { type } : {}),
    rules,
  };

  steps.push(`伤害 ${rawDamageExpr}（${typeLabel}），重击时 ${critExpr}`);
  if (underwaterFireResistance) steps.push('水下：目标具有火焰抗性');

  // 「只对非魔法攻击生效」的抗性：要么明确说它被魔法武器忽略，要么照旧说减半。
  // 两者都要有可读步骤，否则审计流水里看不出这半伤是怎么来的。
  const conditionalApplies = !magical && nonmagicalResistances !== undefined;
  if (magical && nonmagicalResistances !== undefined && nonmagicalResistances.length > 0) {
    steps.push('魔法武器：忽略目标只对非魔法攻击生效的抗性');
  }

  if (type !== undefined) {
    if ((input.defender.immunities ?? []).includes(type)) {
      steps.push(`目标免疫${typeLabel}：伤害为 0`);
    } else if ((resistances ?? []).includes(type)) {
      steps.push(`目标抗${typeLabel}：伤害减半（向下取整）`);
    } else if (conditionalApplies && (nonmagicalResistances ?? []).includes(type)) {
      steps.push(`非魔法攻击，目标抗${typeLabel}：伤害减半（向下取整）`);
    }
    if ((input.defender.vulnerabilities ?? []).includes(type)) {
      steps.push(`目标易伤${typeLabel}：伤害加倍`);
    }
  }

  // 临时生命值不在这里结算：它是 `hpPatch` 的职责（吸收一次），
  // 本层算完「按抗性修正后的伤害」就交棒，免得两处各扣一次。
  return resolution;
}

/**
 * 判定结果 + 已掷出的伤害总和 → 最终掉血。
 *
 * 调用方必须先按「是否重击」选好骰式（`damage.expr` 或 `damage.critExpr`）再掷；
 * 这里不再判重击，避免把「重击」这件事在两层各判一次。
 *
 * 攻击没有伤害计划（只判命中）时返回 `undefined`，调用方据此跳过掉血。
 */
export function applyResolvedDamage(
  resolution: AttackResolution,
  rolledDamageTotal: number,
): DamageResult | undefined {
  const damage = resolution.damage;
  if (damage === undefined) return undefined;
  return applyDamageRules({ ...damage.rules, total: rolledDamageTotal });
}
