import {
  BURNING_DAMAGE_EXPR,
  FALL_OFF_MOUNT_DC,
  MOUNT_ACTIONS,
  UNDERWATER_FIRE_RESISTANCE,
  fallingDamageExpr,
  mountCostFt,
  underwaterMeleeDisadvantage,
  underwaterRangedAutoMiss,
  type ActionKind,
  type AttackMode,
  type DamageType,
  type TrapProfileResult,
} from '@behindveil/shared';

/**
 * 危害、环境与陷阱的域逻辑（M19 续作）。
 *
 * 依据 5e 2024《玩家手册》「危害」「水下战斗」「骑乘战斗」与《城主指南》「陷阱」，
 * 把散落的规则口径收成纯函数：**只算「该掷什么、掷完怎么算」，不掷骰**——
 * 面值一律由调用方的 CSPRNG 骰子引擎产生（CODING_STANDARDS §2.2 服务端权威）。
 *
 * 几处容易写错的地方（都按原文口径处理，单测钉住）：
 * - 坠落：每 10 尺 1d6、上限 20d6；不足 10 尺不掷骰、也不倒地（「除非它不受坠落伤害」）
 * - 燃烧：每个回合开始 1d4 火焰；用动作打滚可熄灭
 * - 窒息：屏息用尽后**每个回合结束** +1 级力竭（不是立刻 +1）
 * - 水下：远程超**常规**射程自动失手；近战无游泳速度且非穿刺则劣势；全员火焰抗性
 * - 陷阱：豁免成功**伤害减半并向下取整**（不是「成功则无伤」）
 */

// ---- 坠落 ----

export interface FallingResult {
  /** 坠落伤害骰式（`3d6`）；不足 10 尺为 null（无伤害，调用方不掷骰） */
  expr: string | null;
  /**
   * 默认倒地标记（规则书：落地时获得倒地状态，除非它不受坠落伤害）。
   *
   * 这里只给「默认」：免伤（法术、全伤害抗性、落入深水成功反应）由调用方决定，
   * 调用方判明「伤害全免」后应忽略此标记。
   */
  prone: boolean;
}

/**
 * 坠落结算（玩家手册 2024「坠落」）。
 *
 * 每坠落 10 尺受 1d6 钝击伤害，最多 20d6；不足 10 尺不受伤害，因此也不倒地。
 */
export function applyFalling(input: { feet: number }): FallingResult {
  const expr = fallingDamageExpr(input.feet);
  return { expr, prone: expr !== null };
}

// ---- 燃烧 / 窒息 ----

export interface BurningTickResult {
  /** 每个回合开始受到的火焰伤害骰式 */
  expr: string;
}

/**
 * 燃烧结算（玩家手册 2024「危害·燃烧」）：在燃烧中开始回合时受 1d4 火焰伤害。
 *
 * 只给骰式——面值由调用方掷；「用动作打滚熄灭并因此倒地」属动作经济，不在此处。
 */
export function burningTick(): BurningTickResult {
  return { expr: BURNING_DAMAGE_EXPR };
}

export interface SuffocationExhaustionResult {
  /** 本轮获得的力竭等级 */
  levels: number;
}

/**
 * 窒息结算（玩家手册 2024「危害·窒息」）。
 *
 * 屏息时间耗尽后，该生物在其**每个回合结束时**获得 1 级力竭（不是一次性给满）。
 * 返回「本次应加的级数」，由调用方在回合结束钩子里累加。
 */
export function suffocationExhaustionGain(): SuffocationExhaustionResult {
  return { levels: 1 };
}

// ---- 陷阱 ----

/**
 * 豁免成功减半（向下取整）。
 *
 * 规则书口径是「成功则伤害减半」，减半发生在**掷完伤害之后**，
 * 且结果向下取整（城主指南「陷阱·效果」）。不是「成功则无伤」。
 */
export function halveDamageOnSave(total: number, saveSuccess: boolean): number {
  const damage = Math.max(0, Math.trunc(total));
  return saveSuccess ? Math.floor(damage / 2) : damage;
}

/**
 * **豁免成功时的伤害**（P0-14，三支齐全的唯一判据）。
 *
 * 规则书里「豁免」有两种后果，而 `halfOnSuccess` 只用一个布尔表达：
 * - `true` ⇒ 「失败全额 / **成功半伤**（向下取整）」（如火球术）；
 * - `false`（**含缺省**）⇒ 「失败 X」（原文常写「**否则**受到…」）⇒ **成功即完全免除** ✓。
 *
 * **`false` 不是「没声明」，而是「成功即免」** —— 缺省语义由两条既有注释定死：
 * `MonsterActionSchema` 的「缺省视为 false」与 `SpellSaveSchema.halfOnSuccess` 的
 * `.default(false)`。
 *
 * ## 为什么单独一个函数（P0-14 的教训）
 * 这个三分在**两处**被判过，而两处**都只写了两支**（成功半伤 / 否则全额）⇒
 * **「成功且非半伤」落进 `else` 打全额** ✗（实测：圣火术、诺西克腐化凝视）。
 * 两处各写一个三元就是下一次分叉的种子 ⇒ 收成**一处**，两处都调它。
 *
 * 负值防护：上游数据坏了（负伤害）不许把它放大成负数 ✓。
 */
export function damageOnSuccessfulSave(raw: number, halfOnSuccess: boolean): number {
  return halfOnSuccess ? Math.floor(Math.max(0, raw) / 2) : 0;
}

/** 陷阱类型：豁免型（默认）或攻击型 */
export type TrapKind = 'save' | 'attack';

export interface TrapOutcomeInput {
  /** 陷阱数值档案（`recommendTrap` / `trapProfile` 产出） */
  profile: TrapProfileResult;
  /** 掷出的原始面值：豁免型是豁免骰，攻击型是攻击骰的总和（仅供文案与追溯） */
  saveRolled: number;
  /**
   * 豁免型 = 豁免是否成功；攻击型 = 是否命中。
   *
   * 攻击型陷阱没有豁免，调用方把攻击检定的结果放进同一个位置（见 `kind`）。
   */
  saveSuccess: boolean;
  /** 陷阱类型，缺省 'save'（豁免型） */
  kind?: TrapKind;
  /** 调用方掷出的伤害总和；给了才能算实际伤害（半伤向下取整） */
  rolledDamage?: number;
}

export interface TrapOutcomeResult {
  /** 伤害骰式（调用方按此掷骰；半伤在掷完之后按下式折算） */
  damageDice: string;
  /** 豁免成功是否减半（豁免型恒 true；攻击型为 false——命中全额、失手为零） */
  halfOnSuccess: boolean;
  /** 本次口径下的期望伤害（官方均值；半伤时向下取整；失手为 0） */
  averageDamage: number;
  /** 给了 rolledDamage 时的实际伤害；未给为 null */
  damage: number | null;
  /** 可读中文提示（进 prompt 与骰卡） */
  note: string;
}

/**
 * 陷阱结算（城主指南 2024「陷阱」）。
 *
 * 两种陷阱模型都支持：
 * - 豁免型：失败全额、成功减半（向下取整）；
 * - 攻击型：用 `profile.attackBonus` 攻击，命中全额、失手无伤。
 *
 * 掷骰（豁免骰 / 攻击骰 / 伤害骰）全部在调用方，本函数只做口径换算与文案。
 */
export function trapOutcome(input: TrapOutcomeInput): TrapOutcomeResult {
  const { profile } = input;
  const kind: TrapKind = input.kind ?? 'save';
  const rolledDamage =
    input.rolledDamage === undefined ? null : Math.max(0, Math.trunc(input.rolledDamage));

  if (kind === 'attack') {
    const hit = input.saveSuccess;
    const averageDamage = hit ? profile.averageDamage : 0;
    return {
      damageDice: profile.damageExpr,
      halfOnSuccess: false,
      averageDamage,
      damage: rolledDamage === null ? null : hit ? rolledDamage : 0,
      note: hit
        ? `陷阱攻击 +${profile.attackBonus} 命中（掷出 ${input.saveRolled}）：承受全额伤害`
        : `陷阱攻击 +${profile.attackBonus} 未命中（掷出 ${input.saveRolled}）：不受伤害`,
    };
  }

  const damage = rolledDamage === null ? null : halveDamageOnSave(rolledDamage, input.saveSuccess);
  return {
    damageDice: profile.damageExpr,
    halfOnSuccess: true,
    averageDamage: halveDamageOnSave(profile.averageDamage, input.saveSuccess),
    damage,
    note: input.saveSuccess
      ? `豁免掷出 ${input.saveRolled}（DC ${profile.saveDc}）：成功，伤害减半（向下取整）`
      : `豁免掷出 ${input.saveRolled}（DC ${profile.saveDc}）：失败，承受全额伤害`,
  };
}

// ---- 水下战斗 ----

export interface UnderwaterAttackInput {
  /** 是否近战攻击（远程传 false） */
  melee: boolean;
  /** 双方距离（尺） */
  distanceFt: number;
  /** 远程攻击的常规射程（尺）；近战或未知时省略（省略则不判自动失手） */
  normalFt?: number;
  /** 攻击者是否有游泳速度（缺省 false：按陆地生物处理） */
  hasSwimSpeed?: boolean;
  /** 该攻击是否造成穿刺伤害（缺省 false） */
  piercing?: boolean;
  /** 该攻击的伤害类型（用于水下火焰抗性提示） */
  damageType?: DamageType;
}

export interface UnderwaterAttackResult {
  /** 无法攻击时给原因（水下远程超常规射程自动失手） */
  blocked?: string;
  /** 叠加到攻击判定的优/劣势（水下只会产生劣势） */
  mode: AttackMode;
  /** 目标是否具有火焰抗性（水下所有生物具有火焰抗性） */
  fireResistance: boolean;
  /** 可读原因列表 */
  reasons: string[];
}

/**
 * 水下攻击修正（玩家手册 2024「水下战斗」）。
 *
 * - 远程武器攻击：超出武器**常规**射程 → 自动失手；常规射程内 → 劣势
 *   （十字弓/投网/标枪一类投掷武器例外，本函数不收例外清单，由调用方给 `piercing` 等语义）
 * - 近战：没有游泳速度且武器不造成穿刺伤害 → 劣势
 * - 完全浸没的生物具有火焰抗性（伤害结算侧用 `fireResistance`）
 *
 * 只产出**叠加项**：与既有优/劣势的合并交给 `attack-extras.ts`（优劣抵消为普通）。
 */
export function underwaterAttackModifier(input: UnderwaterAttackInput): UnderwaterAttackResult {
  const fireResistance = UNDERWATER_FIRE_RESISTANCE;
  const reasons: string[] = [];

  if (input.melee) {
    const disadvantage = underwaterMeleeDisadvantage({
      hasSwimSpeed: input.hasSwimSpeed ?? false,
      piercing: input.piercing ?? false,
    });
    if (disadvantage) {
      reasons.push('水下近战（无游泳速度且武器非穿刺）劣势');
    } else if (input.hasSwimSpeed === true) {
      reasons.push('水下：有游泳速度，不受近战劣势');
    } else {
      reasons.push('水下：穿刺武器不受近战劣势');
    }
    if (input.damageType === 'fire' && fireResistance) {
      reasons.push('水下生物具有火焰抗性');
    }
    return { mode: disadvantage ? 'disadvantage' : 'normal', fireResistance, reasons };
  }

  const normalFt = input.normalFt;
  if (
    normalFt !== undefined &&
    underwaterRangedAutoMiss({ distanceFt: input.distanceFt, normalFt })
  ) {
    return {
      blocked: `水下：远程攻击超出常规射程（${normalFt} 尺），自动失手`,
      mode: 'normal',
      fireResistance,
      reasons: ['水下远程超出常规射程自动失手'],
    };
  }
  reasons.push('水下远程攻击劣势');
  if (input.damageType === 'fire' && fireResistance) {
    reasons.push('水下生物具有火焰抗性');
  }
  return { mode: 'disadvantage', fireResistance, reasons };
}

// ---- 骑乘战斗 ----

export interface MountedModifiersInput {
  /** 骑手（或坐骑）的速度（尺），用于算上下坐骑的移动力消耗 */
  speedFt: number;
  /** 是否处于骑乘状态（影响是否提示跌落坐骑豁免） */
  mounted?: boolean;
  /** 坐骑是否受控（缺省 true：最常见的「受控坐骑」口径） */
  controlled?: boolean;
}

export interface MountedModifiersResult {
  /** 上或下坐骑各消耗的移动力（尺，速度的一半向下取整） */
  mountCostFt: number;
  /** 受控坐骑本回合可用动作；不受控为 null（坐骑自主行动，不受此限） */
  allowedActions: readonly ActionKind[] | null;
  /** 跌落坐骑的敏捷豁免 DC */
  fallOffDc: number;
  /** 可读提示 */
  notes: string[];
}

/**
 * 骑乘修正（玩家手册 2024「骑乘战斗」）。
 *
 * - 上或下坐骑消耗**速度的一半**移动力（向下取整）
 * - 受控坐骑在你的回合只能用疾走 / 撤离 / 回避
 * - 骑乘中被打落需 DC 10 敏捷豁免（是否触发由伤害结算侧判，这里只给 DC）
 */
export function mountedModifiers(input: MountedModifiersInput): MountedModifiersResult {
  const cost = mountCostFt(input.speedFt);
  const controlled = input.controlled ?? true;
  const notes = [`上或下坐骑各消耗 ${cost} 尺移动力（速度的一半）`];
  if (controlled) notes.push('受控坐骑在你的回合只能用疾走、撤离或回避');
  if (input.mounted === true) notes.push(`骑乘中跌落坐骑需 DC ${FALL_OFF_MOUNT_DC} 敏捷豁免`);
  return {
    mountCostFt: cost,
    allowedActions: controlled ? MOUNT_ACTIONS : null,
    fallOffDc: FALL_OFF_MOUNT_DC,
    notes,
  };
}
