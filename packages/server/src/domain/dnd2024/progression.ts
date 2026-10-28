import type { ClassDefinition, LevelUpPlan, ProgressionTable } from '@behindveil/shared';

/**
 * 升级计算（M16）。
 *
 * 全部是**确定性计算**：XP→等级、熟练加值、生命值增量都由表推出来，
 * 不接受 AI 或客户端传入的数值（沿用「叙事交给 LLM，规则交给代码」）。
 *
 * 2024 版口径（与 2014 一致的部分）：
 * - 1 级生命值 = 生命骰面数 + 体质调整；
 * - 之后每级 = 职业固定值 + 体质调整（固定值见 progression.fixedHpPerLevel，
 *   比掷骰更省事也更稳，2024 PHB 明确把它列为可选标准做法）；
 * - 熟练加值只看等级，1–4 级 +2，5–8 +3，9–12 +4，13–16 +5，17–20 +6。
 */

/** 属性调整值：`floor((score-10)/2)` */
export function abilityModifier(score: number): number {
  return Math.floor((score - 10) / 2);
}

/** 该 XP 总值对应的等级（取不超过它的最高等级） */
export function levelForXp(xp: number, table: ProgressionTable): number {
  let level = 1;
  for (const row of table.xpThresholds) {
    if (xp >= row.xp) level = row.level;
    else break;
  }
  return level;
}

/** 升到该等级所需的累计 XP；越界钳到 1..20 */
export function xpForLevel(level: number, table: ProgressionTable): number {
  const clamped = Math.min(20, Math.max(1, Math.trunc(level)));
  const row = table.xpThresholds.find((r) => r.level === clamped);
  return row?.xp ?? 0;
}

/** 该等级之后的下一级需要多少 XP（20 级返回 null） */
export function xpToNextLevel(level: number, table: ProgressionTable): number | null {
  if (level >= 20) return null;
  return xpForLevel(level + 1, table) - xpForLevel(level, table);
}

/** 熟练加值 */
export function proficiencyBonus(level: number, table: ProgressionTable): number {
  const clamped = Math.min(20, Math.max(1, Math.trunc(level)));
  const row = table.xpThresholds.find((r) => r.level === clamped);
  return row?.pb ?? 2;
}

/** 角色在该等级的生命值上限（1 级取面数，其后取固定值） */
export function maxHpAtLevel(
  cls: ClassDefinition,
  table: ProgressionTable,
  level: number,
  conModifier: number,
): number {
  const fixed = table.fixedHpPerLevel[cls.id] ?? Math.floor(cls.hitDie / 2) + 1;
  const lv = Math.min(20, Math.max(1, Math.trunc(level)));
  const first = cls.hitDie + conModifier;
  // 每级至少 +1：体质为负时按 PHB，升级获得的生命值不会低于 1
  const perLevel = Math.max(1, fixed + conModifier);
  return first + (lv - 1) * perLevel;
}

/** 归档某个等级行的特性（越界返回空） */
export function featuresAtLevel(cls: ClassDefinition, level: number): string[] {
  return cls.levels.find((r) => r.level === level)?.features ?? [];
}

/**
 * 算一次升级：从 fromLevel 升到 fromLevel+1。
 *
 * 返回的都是**确定值**，不含建议——建议在 recommend.ts（那层需要角色当前属性）。
 */
export function planLevelUp(
  cls: ClassDefinition,
  table: ProgressionTable,
  fromLevel: number,
  conModifier: number,
): LevelUpPlan {
  const from = Math.min(19, Math.max(1, Math.trunc(fromLevel)));
  const to = from + 1;
  const fixed = table.fixedHpPerLevel[cls.id] ?? Math.floor(cls.hitDie / 2) + 1;
  const features = featuresAtLevel(cls, to);
  return {
    classId: cls.id,
    fromLevel: from,
    toLevel: to,
    xpNeeded: xpForLevel(to, table),
    pb: proficiencyBonus(to, table),
    features,
    fixedHpGain: fixed,
    recommendedHpGain: Math.max(1, fixed + conModifier),
    // 2024 版：多数职业在 4/8/12/16 级获得属性值提升；这里用特性名判断而不是写死等级，
    // 因为不同职业的节奏不同（战士 6 级也有一次）
    grantsAbilityScoreIncrease: features.some((f) => f.includes('属性值提升')),
  };
}
