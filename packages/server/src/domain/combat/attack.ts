import {
  coverAcBonus,
  type AttackMode,
  type AttackPlan,
  type ConditionState,
  type CoverKind,
  type DamageResult,
  type DamageType,
} from '@behindveil/shared';
import { effectsOf, exhaustionPenalty } from './conditions.js';

/**
 * 攻击判定与伤害结算（M19）。
 *
 * 规则书里「一次攻击」的完整口径都在这里：
 * 1. 能不能打（全掩体、超最大射程）
 * 2. 命中判定（优势/劣势的来源、掩体后的 AC、力竭惩罚）
 * 3. 是否重击（nat20 由骰子引擎判；麻痹/昏迷的 5 尺内命中自动重击在这里判）
 * 4. 伤害（重击双骰、抗性/易伤/免疫、临时生命值）
 *
 * 全部纯函数：掷骰交给骰子引擎（CSPRNG + 审计），这里只算「怎么掷、掷完怎么算」。
 */

export interface AttackInput {
  attacker: {
    conditions: readonly ConditionState[];
    /** 攻击加值（已含熟练与属性修正） */
    attackBonus: number;
  };
  defender: {
    conditions: readonly ConditionState[];
    /** 卡面上的 AC（未含掩体） */
    ac: number;
    /** 是否是攻击者的擒抱者（受擒状态只对擒抱者不吃劣势） */
    isGrappler?: boolean;
    /**
     * 目标本回合执行了「回避」动作（来自令牌的 `slots.dodging`）。
     *
     * 规则口径：直到目标下个回合开始，对你的攻击有劣势；但目标**失去失能或速度归零时**
     * 不再享有这个好处。简化：规则书还要求目标能看见攻击者，本项目不建模视线，
     * 一律视为可见（否则每次回避都要额外询问可见性，桌面节奏受不了）。
     */
    dodging?: boolean;
  };
  cover: CoverKind;
  /** 双方距离（尺） */
  distanceFt: number;
  /** 攻击者触及范围（尺） */
  reachFt: number;
  /** 远程攻击的射程（尺）；近战不传 */
  ranged?: { normalFt: number; longFt: number };
  /** 攻击者 5 尺内是否有「能看到它且未失能」的敌人（远程近身劣势） */
  enemyWithin5ft?: boolean;
}

/** 优势与劣势同时存在 → 抵消为普通（规则书「优劣不叠加」） */
function combineModes(advantage: boolean, disadvantage: boolean): AttackMode {
  if (advantage && disadvantage) return 'normal';
  if (advantage) return 'advantage';
  if (disadvantage) return 'disadvantage';
  return 'normal';
}

/**
 * 规划一次攻击：给出骰式、有效 AC、优劣势与原因。
 *
 * 骰式形如 `1d20+5>=15`，优/劣势时追加 ` adv` / ` dis`（骰子引擎会展开成
 * 2d20kh1 / 2d20kl1，已有实现）。
 */
export function planAttack(input: AttackInput): AttackPlan {
  const atk = effectsOf(input.attacker.conditions);
  const def = effectsOf(input.defender.conditions);
  const reasons: string[] = [];

  // ① 掩体：全掩体打不到
  const coverBonus = coverAcBonus(input.cover);
  if (coverBonus === null) {
    return {
      blocked: '目标处于全掩体，无法直接攻击',
      expr: '1d20',
      effectiveAc: input.defender.ac,
      mode: 'normal',
      reasons: [],
      autoCritical: false,
    };
  }

  // ② 远程射程
  let rangeBand: AttackPlan['rangeBand'] = 'melee';
  let rangedDisadvantage = false;
  if (input.ranged !== undefined) {
    if (input.distanceFt > input.ranged.longFt) {
      return {
        blocked: `超出最大射程（${input.ranged.longFt} 尺）`,
        expr: '1d20',
        effectiveAc: input.defender.ac + coverBonus,
        mode: 'normal',
        reasons: [],
        autoCritical: false,
      };
    }
    rangeBand = input.distanceFt > input.ranged.normalFt ? 'long' : 'normal';
    if (rangeBand === 'long') {
      rangedDisadvantage = true;
      reasons.push('超出常规射程');
    }
    if (input.enemyWithin5ft === true) {
      rangedDisadvantage = true;
      reasons.push('近身短打（5 尺内有敌人）');
    }
  }

  // ③ 攻击者侧的优势/劣势
  let advantage = false;
  let disadvantage = false;

  if (atk.attacksOwnAdvantage) {
    advantage = true;
    reasons.push('攻击者隐形');
  }
  if (atk.attacksOwnDisadvantage) {
    disadvantage = true;
    const own = atk.labels.filter((l) => ['目盲', '中毒', '恐慌', '束缚', '倒地'].includes(l));
    reasons.push(own.length > 0 ? `攻击者${own.join('、')}` : '攻击者处于不利状态');
  }
  if (atk.grappled && input.defender.isGrappler !== true) {
    disadvantage = true;
    reasons.push('受擒（目标不是擒抱者）');
  }
  // 魅惑：不能攻击魅惑源
  if (
    atk.charmedBy !== undefined &&
    input.defender.isGrappler === undefined &&
    input.defender.conditions.some((c) => c.sourceTokenId === atk.charmedBy)
  ) {
    return {
      blocked: '被魅惑，无法攻击魅惑源',
      expr: '1d20',
      effectiveAc: input.defender.ac + coverBonus,
      mode: 'normal',
      reasons: [],
      autoCritical: false,
    };
  }

  // ④ 防御者侧
  const melee = input.distanceFt <= input.reachFt;
  if (def.attacksAgainstAdvantage) {
    advantage = true;
    reasons.push('目标处于不利状态');
  }
  if (def.prone) {
    // 倒地：5 尺内近战优势，远处（含远程）劣势
    if (input.distanceFt <= 5) {
      advantage = true;
      reasons.push('目标倒地（5 尺内）');
    } else {
      disadvantage = true;
      reasons.push('目标倒地（距离较远）');
    }
  }
  if (def.invisible) {
    disadvantage = true;
    reasons.push('目标隐形');
  }
  // 回避（M20 / T-M20-08）：不读这个标志的话，「回避」动作在实战里毫无作用。
  // 失能或速度归零（受擒/束缚/麻痹等）会失去这个好处，此时既不倒劣势也不给理由。
  if (input.defender.dodging === true && !def.incapacitated && !def.speedZero) {
    disadvantage = true;
    reasons.push('目标在回避');
  }
  if (rangedDisadvantage) disadvantage = true;

  const mode = combineModes(advantage, disadvantage);

  // ⑤ 力竭：每级 -2 D20 检定
  const exhaustion = exhaustionPenalty(atk.exhaustionLevel);
  const effectiveBonus = input.attacker.attackBonus + exhaustion.d20;
  if (exhaustion.d20 !== 0) {
    reasons.push(`力竭 ${atk.exhaustionLevel} 级（${exhaustion.d20}）`);
  }

  const effectiveAc = input.defender.ac + coverBonus;
  if (coverBonus > 0) reasons.push(`目标有掩体（AC +${coverBonus}）`);

  const suffix = mode === 'advantage' ? ' adv' : mode === 'disadvantage' ? ' dis' : '';
  const bonusText =
    effectiveBonus === 0 ? '' : effectiveBonus > 0 ? `+${effectiveBonus}` : `${effectiveBonus}`;

  return {
    expr: `1d20${bonusText}>=${effectiveAc}${suffix}`,
    effectiveAc,
    mode,
    reasons,
    // 麻痹/昏迷：5 尺内命中自动重击
    autoCritical: def.autoCriticalWithin5ft && melee,
    ...(rangeBand !== 'melee' ? { rangeBand } : {}),
  };
}

/**
 * 重击伤害骰式：伤害骰数量翻倍，调整值只加一次。
 *
 * 规则书：「投掷两次该攻击的伤害骰并将其累加，再如常加上有关的调整值」。
 * 例：`1d6+2` → `2d6+2`；`2d8-1` → `4d8-1`；`3d6` → `6d6`。
 */
export function critDamageExpr(expr: string): string {
  return expr.replace(/(\d*)d(\d+)/i, (_m, count: string, faces: string) => {
    const n = count === '' ? 1 : Number.parseInt(count, 10);
    return `${n * 2}d${faces}`;
  });
}

export interface DamageRulesInput {
  /** 掷骰总和（已含调整值） */
  total: number;
  damageType?: DamageType;
  resistances?: readonly DamageType[];
  vulnerabilities?: readonly DamageType[];
  immunities?: readonly DamageType[];
  /** 石化等「全伤害抗性」 */
  resistAll?: boolean;
  /** 目标当前临时生命值 */
  tempHp?: number;
}

/**
 * 伤害结算：免疫 → 抗性（减半向下取整）→ 易伤（翻倍）→ 临时生命值吸收。
 *
 * 顺序照规则书「生效顺序」：先数值修正（total 已含），再抗性，再易伤。
 */
export function applyDamageRules(input: DamageRulesInput): DamageResult {
  const steps: string[] = [];
  const type = input.damageType;
  let dmg = Math.max(0, Math.trunc(input.total));

  if (type !== undefined && (input.immunities ?? []).includes(type)) {
    return { hpDamage: 0, tempAbsorbed: 0, steps: ['免疫该伤害类型，伤害为 0'] };
  }

  const hasResistance =
    input.resistAll === true || (type !== undefined && (input.resistances ?? []).includes(type));
  if (hasResistance) {
    const halved = Math.floor(dmg / 2);
    steps.push(`抗性：${dmg} → ${halved}`);
    dmg = halved;
  }

  const hasVulnerability = type !== undefined && (input.vulnerabilities ?? []).includes(type);
  if (hasVulnerability) {
    const doubled = dmg * 2;
    steps.push(`易伤：${dmg} → ${doubled}`);
    dmg = doubled;
  }

  const temp = Math.max(0, Math.trunc(input.tempHp ?? 0));
  let tempAbsorbed = 0;
  let hpDamage = dmg;
  if (temp > 0 && hpDamage > 0) {
    tempAbsorbed = Math.min(temp, hpDamage);
    hpDamage -= tempAbsorbed;
    steps.push(`临时生命值吸收 ${tempAbsorbed}，余下 ${hpDamage}`);
  }

  return { hpDamage, tempAbsorbed, steps };
}
