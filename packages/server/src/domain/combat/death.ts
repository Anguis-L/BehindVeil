import { emptyDeathSaveState, type DeathSaveState } from '@behindveil/shared';
import type { ParsedRoll } from '../dice/evaluator.js';

/**
 * 死亡与濒死（M19 续作）。
 *
 * 依据 5e 2024「生命值降至 0 点」：
 * - 怪物降到 0 可直接死亡；角色则陷入昏迷并开始死亡豁免（DM 可对怪物用同一套）
 * - 死亡豁免：每回合开始时掷 1d20，≥10 成功、<10 失败；3 成功=伤势稳定，3 失败=死亡
 * - nat1 = 两次失败；nat20 = 恢复 1 点生命值
 * - 0 血期间受伤 = 一次失败（重击 = 两次）；伤害 ≥ 生命值上限 = 直接死亡
 * - 过量伤害：伤害把生命值降到 0 且余量 ≥ 生命值上限 → 立即死亡
 * - 稳定：协助动作 + DC10 感知（医药）；稳定者 1d4 小时后恢复 1 点
 */

export type DeathSaveOutcome =
  | { kind: 'success'; state: DeathSaveState; note: string }
  | { kind: 'failure'; state: DeathSaveState; note: string }
  | { kind: 'stable'; state: DeathSaveState; note: string }
  | { kind: 'dead'; state: DeathSaveState; note: string }
  | { kind: 'revive'; state: DeathSaveState; note: string };

/**
 * 从一次掷骰结果里取那颗 d20 的**面值**（死亡豁免这类「只看 d20」的判定用）。
 *
 * 不能用 `roll.raw`：它是骰式原文（如 "1d20"），`Number("1d20")` 得到 NaN——历史上
 * 死亡豁免正因此整体失效（永远掷不出 20 复活、也凑不满计数）。`kept[0]` 才是求值后
 * 保留下来的那颗骰子面值：`1d20` / `2d20kh1`（优势取高）/ `2d20kl1`（劣势取低）
 * 都只保留这一颗，故一律适用。极端兜底：没有 kept 时退回 total 的整数部分。
 */
export function d20FaceOf(roll: ParsedRoll): number {
  const face = roll.kept[0];
  return face !== undefined ? Math.trunc(face) : Math.trunc(roll.total);
}

/**
 * 结算一次死亡豁免（输入 d20 原始面值，不含任何修正——「这个检定与任何属性值无关」）。
 */
export function resolveDeathSave(current: DeathSaveState, d20: number): DeathSaveOutcome {
  if (current.dead) return { kind: 'dead', state: current, note: '已经死亡' };
  if (current.stable) {
    return { kind: 'stable', state: current, note: '伤势稳定，无需再掷' };
  }
  const roll = Math.trunc(d20);

  // nat20：恢复 1 点生命值（由调用方把 HP 设回 1），计数清零
  if (roll === 20) {
    return {
      kind: 'revive',
      state: emptyDeathSaveState(),
      note: '掷出 20：恢复 1 点生命值并苏醒',
    };
  }

  // nat1：两次失败
  const failuresGained = roll === 1 ? 2 : roll >= 10 ? 0 : 1;
  const successesGained = roll >= 10 && roll !== 20 ? 1 : 0;

  let next: DeathSaveState = {
    successes: Math.min(3, current.successes + successesGained),
    failures: Math.min(3, current.failures + failuresGained),
    stable: false,
    dead: false,
  };

  if (next.failures >= 3) {
    next = { ...next, dead: true };
    return { kind: 'dead', state: next, note: `掷出 ${roll}：三次失败，角色死亡` };
  }
  if (next.successes >= 3) {
    next = { ...next, stable: true };
    return { kind: 'stable', state: next, note: `掷出 ${roll}：三次成功，伤势稳定` };
  }
  if (failuresGained > 0) {
    return {
      kind: 'failure',
      state: next,
      note: `掷出 ${roll}：失败（${next.failures}/3）${roll === 1 ? '，掷出 1 记两次' : ''}`,
    };
  }
  return { kind: 'success', state: next, note: `掷出 ${roll}：成功（${next.successes}/3）` };
}

/**
 * 0 血期间受伤：一次失败（重击两次）；伤害 ≥ 生命值上限直接死亡。
 */
export function damageWhileDying(
  current: DeathSaveState,
  damage: number,
  opts: { critical?: boolean; hpMax: number } = { hpMax: 1 },
): DeathSaveOutcome {
  if (current.dead) return { kind: 'dead', state: current, note: '已经死亡' };
  if (damage >= opts.hpMax) {
    const state: DeathSaveState = { ...current, dead: true };
    return {
      kind: 'dead',
      state,
      note: `受到 ${damage} 点伤害 ≥ 生命值上限 ${opts.hpMax}，直接死亡`,
    };
  }
  const gained = opts.critical === true ? 2 : 1;
  const next: DeathSaveState = {
    ...current,
    // 受伤会让「稳定」失效，重新开始计数
    stable: false,
    failures: Math.min(3, current.failures + gained),
  };
  if (next.failures >= 3) {
    return {
      kind: 'dead',
      state: { ...next, dead: true },
      note: `昏迷中受到 ${damage} 点伤害，第三次失败，死亡`,
    };
  }
  return {
    kind: 'failure',
    state: next,
    note: `昏迷中受到 ${damage} 点伤害：失败 +${gained}（${next.failures}/3）`,
  };
}

/**
 * 过量伤害即死判定：这次伤害把 HP 降到 0 后仍有剩余，且余量 ≥ 生命值上限。
 */
export function isMassiveDamage(input: {
  hpBefore: number;
  hpMax: number;
  damage: number;
}): boolean {
  const remainder = input.damage - input.hpBefore;
  return remainder > 0 && remainder >= input.hpMax;
}

/** 治疗/恢复任意生命值 → 死亡豁免计数清零 */
export function healResetsDeathSaves(): DeathSaveState {
  return emptyDeathSaveState();
}

// ---- 伤势稳定（M19 续作）----

/** 协助急救的 DC（规则书：协助动作 + DC 10 感知（医药）检定） */
export const STABILIZE_DC = 10;

/**
 * 协助急救是否成功。
 *
 * 规则书：「你可以执行协助动作并进行一次 DC10 的感知（医药）检定来稳定一个
 * 生命值为 0 的生物的伤势」。
 */
export function stabilizeSucceeds(medicineRoll: number): boolean {
  return Math.trunc(medicineRoll) >= STABILIZE_DC;
}

/** 稳定伤势：不再需要掷死亡豁免，但仍昏迷 */
export function stabilize(current: DeathSaveState): DeathSaveState {
  if (current.dead) return current;
  return { ...current, stable: true };
}

/**
 * 稳定但未治疗者，经过 1d4 小时后恢复 1 点生命值。
 *
 * 返回是否恢复（由调用方把 HP 设为 1 并清空死亡豁免计数）。
 */
export function stableRecovery(hoursRolled: number): { recovered: boolean; hours: number } {
  const hours = Math.max(1, Math.min(4, Math.trunc(hoursRolled)));
  return { recovered: true, hours };
}
