import { z } from 'zod';

/**
 * 危害、环境与特殊战斗场景契约（M19 续作）。
 *
 * 依据 5e 2024《玩家手册》「危害」与《城主指南》「陷阱」，只存**数值与枚举**：
 * - 坠落：每 10 尺 1d6 钝击（上限 20d6），落地倒地（除非伤害全免）
 * - 燃烧：每个回合开始 1d4 火焰；用动作打滚可熄灭并因此倒地
 * - 窒息：屏息 1 + 体质调整值 分钟（至少 30 秒），之后每回合结束 +1 级力竭
 * - 脱水 / 饥饿：低于半量需求 → 日终 1 级力竭（饥饿可 DC10 体质豁免避免）
 * - 水下：非穿刺近战无游泳速度 → 劣势；远程超常规射程自动失手，常规射程内劣势；全员火焰抗性
 * - 骑乘：上下坐骑消耗一半速度；受控坐骑在你的回合只能用疾走/撤离/回避；跌落 DC10 敏捷
 * - 陷阱：按「妨碍/致命 × 等级段」给出攻击加值、豁免 DC 与伤害
 */

// ---- 坠落 ----

/** 每坠落多少尺掷 1d6 */
export const FALLING_FT_PER_DIE = 10;
/** 坠落伤害骰上限 */
export const FALLING_MAX_DICE = 20;

/** 坠落伤害骰数：每 10 尺 1 颗，上限 20 颗 */
export function fallingDice(feet: number): number {
  const ft = Math.max(0, Math.trunc(feet));
  return Math.min(FALLING_MAX_DICE, Math.floor(ft / FALLING_FT_PER_DIE));
}

/** 坠落伤害骰式（`3d6`）；不足 10 尺无伤害 */
export function fallingDamageExpr(feet: number): string | null {
  const dice = fallingDice(feet);
  return dice === 0 ? null : `${dice}d6`;
}

/** 坠入液体时可用的反应检定 DC（成功则伤害减半） */
export const FALLING_INTO_LIQUID_DC = 15;

// ---- 燃烧 / 窒息 / 脱水 / 饥饿 ----

/** 燃烧：每个回合开始受到的火焰伤害骰式 */
export const BURNING_DAMAGE_EXPR = '1d4';

/** 屏息分钟数 = 1 + 体质调整值，至少 30 秒（0.5 分钟） */
export function breathHoldMinutes(conModifier: number): number {
  return Math.max(0.5, 1 + Math.trunc(conModifier));
}

/** 饥饿：吃下不足半量食物时的体质豁免 DC */
export const STARVATION_SAVE_DC = 10;
/** 连续多少天不进食后每天自动 +1 级力竭 */
export const STARVATION_FORCE_LEVEL_DAYS = 5;

/** 环境危害种类（与地图上的 `MapHazard.kind` 是两回事：那是陷阱/密门标记） */
export const ENVIRONMENT_HAZARD_KINDS = [
  'falling',
  'burning',
  'suffocation',
  'dehydration',
  'starvation',
] as const;
export type EnvironmentHazardKind = (typeof ENVIRONMENT_HAZARD_KINDS)[number];

export const ENVIRONMENT_HAZARD_LABELS: Record<EnvironmentHazardKind, string> = {
  falling: '坠落',
  burning: '燃烧',
  suffocation: '窒息',
  dehydration: '脱水',
  starvation: '饥饿',
};

// ---- 水下战斗 ----

/** 水下：远程攻击超过常规射程时自动失手 */
export function underwaterRangedAutoMiss(input: { distanceFt: number; normalFt: number }): boolean {
  return input.distanceFt > input.normalFt;
}

/**
 * 水下近战是否劣势：没有游泳速度且武器不造成穿刺伤害时为 true。
 */
export function underwaterMeleeDisadvantage(input: {
  hasSwimSpeed: boolean;
  piercing: boolean;
}): boolean {
  return !input.hasSwimSpeed && !input.piercing;
}

/** 水下所有生物具有火焰抗性（规则书「火焰抗性」条） */
export const UNDERWATER_FIRE_RESISTANCE = true;

// ---- 骑乘战斗 ----

/** 上下坐骑消耗的移动力 = 速度的一半（向下取整） */
export function mountCostFt(speedFt: number): number {
  return Math.floor(Math.max(0, Math.trunc(speedFt)) / 2);
}

/** 跌落坐骑的敏捷豁免 DC */
export const FALL_OFF_MOUNT_DC = 10;

/** 受控坐骑在骑手回合可用的动作（只有这三个） */
export const MOUNT_ACTIONS = ['dash', 'disengage', 'dodge'] as const;

// ---- 突袭（2024 口径）----

/**
 * 2024 规则书：「如果参战者在战斗开始时遭到突袭，该参战者的先攻掷骰具有劣势。」
 *
 * 注意与 2014 的区别：2014 是「突袭轮不能行动」，2024 改成**先攻劣势**。
 * 这条容易写错，所以在这里显式钉住口径。
 */
export function surpriseInitiativeMode(surprised: boolean): 'normal' | 'disadvantage' {
  return surprised ? 'disadvantage' : 'normal';
}

/** 隐形者投先攻有优势（术语汇编「隐形」）；失能者投先攻有劣势 */
export function initiativeModeFor(input: {
  surprised?: boolean;
  invisible?: boolean;
  incapacitated?: boolean;
}): 'normal' | 'advantage' | 'disadvantage' {
  const adv = input.invisible === true;
  const dis = input.surprised === true || input.incapacitated === true;
  if (adv && !dis) return 'advantage';
  if (dis && !adv) return 'disadvantage';
  return 'normal';
}

// ---- 陷阱（城主指南 2024「陷阱」）----

export const TRAP_SEVERITIES = ['nuisance', 'deadly'] as const;
export type TrapSeverity = (typeof TRAP_SEVERITIES)[number];

export const TRAP_SEVERITY_LABELS: Record<TrapSeverity, string> = {
  nuisance: '妨碍',
  deadly: '致命',
};

/** 陷阱等级段（规则书按角色等级分段给出数值） */
export const TRAP_LEVEL_BANDS = ['1-4', '5-10', '11-16', '17-20'] as const;
export type TrapLevelBand = (typeof TRAP_LEVEL_BANDS)[number];

export interface TrapProfile {
  /** 陷阱发动的攻击加值（若以攻击检定命中） */
  attackBonus: number;
  /** 允许豁免时的 DC 下限与上限 */
  saveDcMin: number;
  saveDcMax: number;
  /** 伤害骰式 */
  damageExpr: string;
  /** 伤害均值（官方给的期望值，怪群结算直接用它） */
  averageDamage: number;
}

/**
 * 「建造陷阱」表（城主指南 2024「陷阱」）。
 * 妨碍陷阱的攻击加值恒为 +4，致命陷阱恒为 +8；DC 与伤害随等级段上升。
 */
export const TRAP_PROFILES: Readonly<
  Record<TrapSeverity, Readonly<Record<TrapLevelBand, TrapProfile>>>
> = {
  nuisance: {
    '1-4': { attackBonus: 4, saveDcMin: 10, saveDcMax: 12, damageExpr: '1d10', averageDamage: 5 },
    '5-10': { attackBonus: 4, saveDcMin: 12, saveDcMax: 14, damageExpr: '2d10', averageDamage: 11 },
    '11-16': {
      attackBonus: 4,
      saveDcMin: 14,
      saveDcMax: 16,
      damageExpr: '4d10',
      averageDamage: 22,
    },
    '17-20': {
      attackBonus: 4,
      saveDcMin: 16,
      saveDcMax: 18,
      damageExpr: '10d10',
      averageDamage: 55,
    },
  },
  deadly: {
    '1-4': { attackBonus: 8, saveDcMin: 13, saveDcMax: 15, damageExpr: '2d10', averageDamage: 11 },
    '5-10': {
      attackBonus: 8,
      saveDcMin: 15,
      saveDcMax: 17,
      damageExpr: '4d10',
      averageDamage: 22,
    },
    '11-16': {
      attackBonus: 8,
      saveDcMin: 17,
      saveDcMax: 19,
      damageExpr: '10d10',
      averageDamage: 55,
    },
    '17-20': {
      attackBonus: 8,
      saveDcMin: 19,
      saveDcMax: 21,
      damageExpr: '18d10',
      averageDamage: 99,
    },
  },
};

/** 角色等级 → 陷阱等级段 */
export function trapBandForLevel(level: number): TrapLevelBand {
  const lv = Math.max(1, Math.min(20, Math.trunc(level)));
  if (lv <= 4) return '1-4';
  if (lv <= 10) return '5-10';
  if (lv <= 16) return '11-16';
  return '17-20';
}

/** 取某难度、某等级段的陷阱数值 */
export function trapProfile(severity: TrapSeverity, band: TrapLevelBand): TrapProfile {
  return TRAP_PROFILES[severity][band];
}

export const TrapProfileSchema = z.object({
  severity: z.enum(TRAP_SEVERITIES),
  band: z.enum(TRAP_LEVEL_BANDS),
  attackBonus: z.number().int(),
  saveDc: z.number().int().min(1).max(30),
  damageExpr: z.string().max(40),
  averageDamage: z.number().int().min(0),
});
export type TrapProfileResult = z.infer<typeof TrapProfileSchema>;

/**
 * 给某等级的角色推荐一份陷阱数值（DC 取该段中值，便于直接上桌）。
 */
export function recommendTrap(severity: TrapSeverity, level: number): TrapProfileResult {
  const band = trapBandForLevel(level);
  const p = trapProfile(severity, band);
  return {
    severity,
    band,
    attackBonus: p.attackBonus,
    saveDc: Math.floor((p.saveDcMin + p.saveDcMax) / 2),
    damageExpr: p.damageExpr,
    averageDamage: p.averageDamage,
  };
}
