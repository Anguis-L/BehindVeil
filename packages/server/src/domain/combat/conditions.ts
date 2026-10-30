import { CONDITION_LABELS, type ConditionId, type ConditionState } from '@behindveil/shared';

/**
 * 状态机制（M19）。
 *
 * 依据 5e 2024 术语汇编的 15 条状态，逐条落成可计算的标志位。
 * 只做「这条状态让谁占优/吃亏」的判断，不掷骰、不改板——纯函数，可单测。
 *
 * 几处容易写错的地方（都按原文口径处理）：
 * - 麻痹/震慑/石化/昏迷都会**派生失能**（原文「你陷入失能状态」），不能只判自身
 * - 昏迷还会派生**倒地**
 * - 麻痹与昏迷：5 尺内的命中**自动变重击**；石化/震慑/束缚没有这一条
 * - 倒地：**近战**（5 尺内）攻击它有优势，**远程**攻击它有劣势——方向相反
 * - 力竭：每级 -2 D20 检定、-5 尺速度，6 级死亡；这是唯一会叠加的状态
 */

export interface ConditionEffects {
  /** 以该生物为目标的攻击检定有优势 */
  attacksAgainstAdvantage: boolean;
  /** 该生物自己的攻击检定有劣势 */
  attacksOwnDisadvantage: boolean;
  /** 该生物自己的攻击检定有优势（隐形） */
  attacksOwnAdvantage: boolean;
  /** 速度归零 */
  speedZero: boolean;
  /** 失能：不能执行动作/附赠动作/反应 */
  incapacitated: boolean;
  /** 自动失败力量与敏捷豁免 */
  autoFailStrDexSaves: boolean;
  /** 5 尺内命中自动重击 */
  autoCriticalWithin5ft: boolean;
  /** 全伤害抗性 */
  resistAllDamage: boolean;
  /** 倒地：近战优势 / 远程劣势 */
  prone: boolean;
  /** 隐形：看不见它的生物攻击它有劣势 */
  invisible: boolean;
  /** 力竭等级（0 = 无） */
  exhaustionLevel: number;
  /** 魅惑源（不能攻击它） */
  charmedBy: string | undefined;
  /** 恐慌源（在视线内则攻击劣势、不能靠近） */
  frightenedBy: string | undefined;
  /** 受擒：除擒抱者外攻击劣势 */
  grappled: boolean;
  /** 已施加的状态（可读标签，进 prompt） */
  labels: string[];
}

const EMPTY: ConditionEffects = {
  attacksAgainstAdvantage: false,
  attacksOwnDisadvantage: false,
  attacksOwnAdvantage: false,
  speedZero: false,
  incapacitated: false,
  autoFailStrDexSaves: false,
  autoCriticalWithin5ft: false,
  resistAllDamage: false,
  prone: false,
  invisible: false,
  exhaustionLevel: 0,
  charmedBy: undefined,
  frightenedBy: undefined,
  grappled: false,
  labels: [],
};

/** 力竭惩罚：每级 -2 D20 检定、-5 尺速度 */
export function exhaustionPenalty(level: number): { d20: number; speedFt: number } {
  const safe = Math.max(0, Math.min(6, Math.trunc(level)));
  // 0 级必须返回 +0 而不是 -0：JS 里 `-2 * 0 === -0`，深比较会把它当成不同的值
  if (safe === 0) return { d20: 0, speedFt: 0 };
  return { d20: -2 * safe, speedFt: -5 * safe };
}

/** 该状态是否会派生失能 */
export function derivesIncapacitated(id: ConditionId): boolean {
  return (
    id === 'incapacitated' ||
    id === 'paralyzed' ||
    id === 'petrified' ||
    id === 'stunned' ||
    id === 'unconscious'
  );
}

/** 该状态是否会派生倒地 */
export function derivesProne(id: ConditionId): boolean {
  return id === 'prone' || id === 'unconscious';
}

/**
 * 把一组状态合成一份影响清单。
 *
 * 只认带 `id` 的结构化状态；只有 label 的自由文本会被忽略（但它仍会出现在
 * labels 里供叙述使用）——这样 KP 随手写的「浑身是泥」不会误触发机制。
 */
export function effectsOf(conditions: readonly ConditionState[]): ConditionEffects {
  const out: ConditionEffects = { ...EMPTY, labels: [] };
  for (const cond of conditions) {
    out.labels.push(cond.id !== undefined ? CONDITION_LABELS[cond.id] : cond.label);
    const id = cond.id;
    if (id === undefined) continue;

    switch (id) {
      case 'blinded':
        // 以你为目标的攻击有优势，你的攻击有劣势
        out.attacksAgainstAdvantage = true;
        out.attacksOwnDisadvantage = true;
        break;
      case 'charmed':
        if (cond.sourceTokenId !== undefined) out.charmedBy = cond.sourceTokenId;
        break;
      case 'deafened':
        break;
      case 'exhaustion':
        out.exhaustionLevel = Math.max(out.exhaustionLevel, cond.level ?? 1);
        break;
      case 'frightened':
        // 恐惧源在视线内：属性检定与攻击劣势；不能靠近
        out.attacksOwnDisadvantage = true;
        if (cond.sourceTokenId !== undefined) out.frightenedBy = cond.sourceTokenId;
        break;
      case 'grappled':
        out.speedZero = true;
        out.grappled = true;
        break;
      case 'invisible':
        out.invisible = true;
        out.attacksOwnAdvantage = true;
        break;
      case 'paralyzed':
        out.speedZero = true;
        out.autoFailStrDexSaves = true;
        out.attacksAgainstAdvantage = true;
        out.autoCriticalWithin5ft = true;
        break;
      case 'petrified':
        out.speedZero = true;
        out.autoFailStrDexSaves = true;
        out.attacksAgainstAdvantage = true;
        out.resistAllDamage = true;
        break;
      case 'poisoned':
        out.attacksOwnDisadvantage = true;
        break;
      case 'prone':
        out.attacksOwnDisadvantage = true;
        break;
      case 'restrained':
        out.speedZero = true;
        out.attacksAgainstAdvantage = true;
        out.attacksOwnDisadvantage = true;
        break;
      case 'stunned':
        out.autoFailStrDexSaves = true;
        out.attacksAgainstAdvantage = true;
        break;
      case 'unconscious':
        out.speedZero = true;
        out.autoFailStrDexSaves = true;
        out.attacksAgainstAdvantage = true;
        out.autoCriticalWithin5ft = true;
        break;
      case 'incapacitated':
        break;
    }

    if (derivesIncapacitated(id)) out.incapacitated = true;
    if (derivesProne(id)) out.prone = true;
  }
  return out;
}

/** 该生物本回合能否行动（失能就不能） */
export function canAct(conditions: readonly ConditionState[]): boolean {
  return !effectsOf(conditions).incapacitated;
}

// ---- 状态轮数递减（M21 / T-M21-08）----

/**
 * 回合推进时给带 `rounds` 的状态递减一轮。
 *
 * 规则依据：状态上写的「持续 N 回合」由 Host **手动推进回合**时结算一次——
 * 服务端不做任何按真实时间自动到期的路径（ADR-3-06 / M14 决议 3：推进只来自
 * Host 的 `state:update`，无定时器）。因此本函数是纯函数，由网关在推进分支调用。
 *
 * 口径：
 * - 没写 `rounds` 的状态**不自动到期**（缺省=由 Host/KP 手动解除）；
 * - `rounds > 1` → 减 1；
 * - `rounds <= 1` → 移除，并把可读标签收进 `expired`（供提示「谁到期了」）。
 *
 * 返回新数组、不改入参：调用方要把它并进同一次 patch 落盘。
 */
export function tickConditionRounds(conditions: readonly ConditionState[]): {
  next: ConditionState[];
  expired: string[];
} {
  const next: ConditionState[] = [];
  const expired: string[] = [];
  for (const cond of conditions) {
    if (cond.rounds === undefined) {
      next.push(cond);
      continue;
    }
    if (cond.rounds > 1) {
      next.push({ ...cond, rounds: cond.rounds - 1 });
      continue;
    }
    expired.push(cond.label);
  }
  return { next, expired };
}
