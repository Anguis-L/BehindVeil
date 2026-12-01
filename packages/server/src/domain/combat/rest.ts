import {
  emptyDeathSaveState,
  type Condition,
  type Dnd5eSheet,
  type HitDice,
  type Resource,
  type StateBoardPc,
  type StatePatch,
} from '@behindveil/shared';
import { rechargeStavesOnLongRest } from './item-effects.js';

/**
 * 短休 / 长休结算（M25 / P0-1）。
 *
 * 与 `engine-writes.ts` 同一口径的**纯函数**：本模块不掷骰、不做 IO、不认路径，
 * 只把「规则效果 → 状态板 patch」算出来。骰子由调用方（网关）用
 * `rollDice(..., random: createCsprngRandom())` 掷好后把**面值数组**传进来，
 * 审计由网关的 `recordDice` 落流水（CODING_STANDARDS §2.2 服务端权威）——
 * 客户端只能声明「花几颗生命骰」，永远不能传回血量或骰值。
 *
 * 两条红线：
 * 1. **不引入定时器**（ADR-3-06）：「24 小时内只能受益一次长休」靠比较
 *    `lastLongRestAt` 时间戳实现，不做任何后台任务、不按真实时间自动推进。
 * 2. **不瞎猜数值**：生命骰面由调用方从职业数据（`data/dnd2024/classes/*.json`
 *    的 `hitDie`）解析后传入；解析不到时拒绝花骰结算，而不是兜底编一个骰面。
 */

/** 5e 规则：长休的最短间隔（24 小时）。只用来比较时间戳。 */
export const LONG_REST_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** 5e 2024：长休恢复的生命骰为「总数的一半（向下取整，至少 1 颗）」 */
export function hitDiceRecoveredOnLongRest(total: number): number {
  return Math.max(1, Math.floor(clampInt(total, 1, 20) / 2));
}

export type RestRefusalReason =
  | 'rulebook-mismatch'
  | 'not-enough-hit-dice'
  | 'hit-die-unknown'
  | 'long-rest-too-soon'
  | 'already-dead';

/** 被拒绝的休息（调用方把 message 直接回 ack，不落板） */
export interface RestRefusal {
  ok: false;
  reason: RestRefusalReason;
  message: string;
}

export interface HitDicePool {
  total: number;
  used: number;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/**
 * 生命骰池：旧存档没有 `hitDice` 字段时按「总颗数 = 等级、一颗未花」**读时口径**
 * 初始化（不写盘；patch 落板时才补齐）。
 */
export function hitDicePoolOf(pc: StateBoardPc, level: number): HitDicePool {
  const total = pc.hitDice?.total ?? clampInt(level, 1, 20);
  const used = clampInt(pc.hitDice?.used ?? 0, 0, total);
  return { total, used };
}

/** 每颗生命骰的回血量：骰值 + CON 调整值，最少 1 点（5e 2024）。 */
export function hitDieHeal(face: number, conMod: number): number {
  return Math.max(1, Math.trunc(face) + Math.trunc(conMod));
}

/** `resetOn` 匹配的资源回到 max；返回新数组与被回满的资源名（供播报） */
function restoreResources(
  resources: readonly Resource[],
  on: 'short_rest' | 'long_rest',
): { resources: Resource[]; restored: string[] } {
  const restored: string[] = [];
  const next = resources.map((r) => {
    if (r.resetOn !== on || r.current >= r.max) return r;
    restored.push(r.name);
    return { ...r, current: r.max };
  });
  return { resources: next, restored };
}

/** 治疗后的状态：0 血被治回时脱离昏迷并清空死亡豁免（与 hpPatch 同一口径） */
function afterHeal(
  hpBefore: number,
  hpAfter: number,
  conditions: readonly Condition[],
  sheet: Dnd5eSheet,
): { conditions: Condition[]; sheet: Dnd5eSheet } {
  const base: Dnd5eSheet = { ...sheet, hp: { ...sheet.hp, current: hpAfter } };
  if (hpBefore > 0 || hpAfter <= 0) {
    return { conditions: [...conditions], sheet: base };
  }
  // 治疗清空死亡豁免（旧卡没有该字段就不凭空写一个）
  const healed =
    sheet.deathSaves === undefined ? base : { ...base, deathSaves: emptyDeathSaveState() };
  return { conditions: conditions.filter((c) => c.id !== 'unconscious'), sheet: healed };
}

export interface ShortRestPlan {
  ok: true;
  /** 整条 PC 覆盖语义的补丁（与 applyStatePatch / commitBoard 同口径） */
  patch: StatePatch;
  hpBefore: number;
  hpAfter: number;
  /** 本次花掉的生命骰颗数（= 传入骰面数组的长度） */
  spend: number;
  /** 职业生命骰面（仅用于播报与审计阅读） */
  dieFace: number;
  /** 实际恢复的生命值（已按上限截断） */
  heal: number;
  poolBefore: HitDicePool;
  poolAfter: HitDicePool;
  /** 被回满的资源名 */
  restoredResources: string[];
  summary: string;
}

/**
 * 短休（1 小时）结算：花 N 颗生命骰回血 + 刷新 `resetOn === 'short_rest'` 的资源。
 *
 * `faces` 由服务端 CSPRNG 掷出，长度即「花几颗」——颗数与面值同源，不会出现
 * 「声明 3 颗、只掷了 2 颗」的错配。花 0 颗是合法短休（只回资源，如邪术师法术位）。
 */
export function planShortRest(input: {
  key: string;
  pc: StateBoardPc;
  /** 角色等级（旧存档没落 `hitDice` 时用来推总颗数） */
  level: number;
  /** 职业生命骰面；null = 无法确定（缺 classId 或职业数据未装载） */
  hitDie: number | null;
  /** CON 调整值（服务端现算） */
  conMod: number;
  faces: readonly number[];
}): ShortRestPlan | RestRefusal {
  const { key, pc, level, hitDie, conMod, faces } = input;
  if (pc.sheet.rulebook !== 'dnd5e') {
    return { ok: false, reason: 'rulebook-mismatch', message: '只有 5e 角色卡可以休息' };
  }
  const sheet = pc.sheet;
  const spend = faces.length;
  const poolBefore = hitDicePoolOf(pc, level);
  const remaining = poolBefore.total - poolBefore.used;

  if (spend > remaining) {
    return {
      ok: false,
      reason: 'not-enough-hit-dice',
      message: `生命骰不足：本次要花 ${spend} 颗，只剩 ${remaining} 颗`,
    };
  }
  if (spend > 0 && hitDie === null) {
    return {
      ok: false,
      reason: 'hit-die-unknown',
      message: '无法确定生命骰面（角色卡缺 classId，或职业数据未装载），请先补上职业',
    };
  }
  const dieFace = hitDie ?? 0;

  const rolled = faces.reduce((sum, face) => sum + hitDieHeal(face, conMod), 0);
  const hpBefore = sheet.hp.current;
  const hpAfter = Math.min(Math.max(hpBefore + rolled, 0), sheet.hp.max);
  const heal = hpAfter - hpBefore;

  const healed = afterHeal(hpBefore, hpAfter, pc.conditions, sheet);
  const { resources, restored } = restoreResources(pc.resources, 'short_rest');
  const poolAfter: HitDice = { total: poolBefore.total, used: poolBefore.used + spend };

  const nextPc: StateBoardPc = {
    ...pc,
    sheet: healed.sheet,
    conditions: healed.conditions,
    resources,
    hitDice: poolAfter,
  };

  const detail =
    spend > 0
      ? `花费 ${spend} 颗生命骰（d${dieFace}），恢复 ${heal} 点，HP ${hpBefore} → ${hpAfter}`
      : `未花生命骰（HP ${hpBefore}）`;
  const restoredText = restored.length > 0 ? `；${restored.join('、')}回满` : '';

  return {
    ok: true,
    patch: { pcs: { [key]: nextPc } },
    hpBefore,
    hpAfter,
    spend,
    dieFace,
    heal,
    poolBefore,
    poolAfter,
    restoredResources: restored,
    summary: `短休（1 小时）：${detail}${restoredText}`,
  };
}

export interface LongRestPlan {
  ok: true;
  patch: StatePatch;
  hpBefore: number;
  hpAfter: number;
  poolBefore: HitDicePool;
  poolAfter: HitDicePool;
  restoredResources: string[];
  /**
   * 长休时恢复的法杖充能（M25 / P2-8）；没有法杖或没有掷值时为 `[]`。
   * 网关拿它写播报（掷值来自服务端 CSPRNG，流水号在骰子流里）。
   */
  restoredCharges: Array<{ name: string; from: number; to: number; roll: number }>;
  /** 长休前的力竭等级（无则 null）与长休后的（被降到 0 即整条移除 → null） */
  exhaustionBefore: number | null;
  exhaustionAfter: number | null;
  summary: string;
}

/** 力竭降 1 级：降到 0 时整条移除（Condition 的 level 下限是 1，不能写 0） */
function weakenExhaustion(conditions: readonly Condition[]): {
  conditions: Condition[];
  before: number | null;
  after: number | null;
} {
  const index = conditions.findIndex((c) => c.id === 'exhaustion');
  const current = index >= 0 ? conditions[index] : undefined;
  if (current === undefined) return { conditions: [...conditions], before: null, after: null };

  const before = current.level ?? 1;
  const after = before - 1;
  if (after < 1) {
    return { conditions: conditions.filter((_, i) => i !== index), before, after: null };
  }
  const next = [...conditions];
  next[index] = { ...current, level: after };
  return { conditions: next, before, after };
}

/**
 * 长休（8 小时）结算：回满 HP、清临时血与死亡豁免、恢复一半生命骰、力竭降 1 级、
 * 刷新 `resetOn === 'long_rest'` 的资源（法术位即在此回满），并记下长休时间戳。
 *
 * 「24 小时内只能受益一次」由 `lastLongRestAt` 比较得出：这是规则约束，不是定时器。
 * 已死亡角色不允许靠长休复活（0 血但未死亡者可以——一条长休就是回满）。
 */
export function planLongRest(input: {
  key: string;
  pc: StateBoardPc;
  level: number;
  /** 当前时间（毫秒）；由调用方传 `Date.now()`，便于测试与复现 */
  nowMs: number;
  /**
   * 法杖每日充能的掷值（M25 / P2-8），每把待恢复的法杖一个，顺序与
   * `staffChargesToRecharge` 的清单一致。
   *
   * **骰子由调用方掷**（网关用 CSPRNG + 审计流水号）——本文件只算 patch，与既有 doctrine 一致。
   * 缺省即「没掷」→ 法杖**不恢复**（宁可少恢复，也不替玩家编数字）。
   */
  staffRechargeRolls?: readonly number[];
}): LongRestPlan | RestRefusal {
  const { key, pc, level, nowMs, staffRechargeRolls = [] } = input;
  if (pc.sheet.rulebook !== 'dnd5e') {
    return { ok: false, reason: 'rulebook-mismatch', message: '只有 5e 角色卡可以休息' };
  }
  const sheet = pc.sheet;
  if (sheet.deathSaves?.dead === true) {
    return { ok: false, reason: 'already-dead', message: '角色已经死亡，长休无法复活' };
  }

  const last = pc.lastLongRestAt === undefined ? Number.NaN : Date.parse(pc.lastLongRestAt);
  if (!Number.isNaN(last)) {
    const elapsed = nowMs - last;
    if (elapsed < LONG_REST_INTERVAL_MS) {
      const hoursLeft = Math.max(1, Math.ceil((LONG_REST_INTERVAL_MS - elapsed) / 3_600_000));
      return {
        ok: false,
        reason: 'long-rest-too-soon',
        message: `24 小时内只能受益一次长休，还需约 ${hoursLeft} 小时`,
      };
    }
  }

  const hpBefore = sheet.hp.current;
  /**
   * 生命上限削减的复原（M25 / P1-1，怨灵「生命汲取」）。
   *
   * 规则口径：命中后豁免失败 → 生命上限减去本次伤害，**持续到目标完成一次长休**。
   * 削减量是「真的从 `sheet.hp.max` 里减掉」的（见 `StateBoardPc.hpMaxReduction` 注释），
   * 所以长休就是它的复原点：先把上限加回去，再按**复原后的上限**回满。
   * 短休不走这里（原文只认长休）——削减跟着会话走，不会因为一次短休白送。
   */
  const reduction = Math.max(0, Math.trunc(pc.hpMaxReduction ?? 0));
  const restoredMax = sheet.hp.max + reduction;
  const hpAfter = restoredMax;
  const healed = afterHeal(hpBefore, hpAfter, pc.conditions, sheet);
  // 一条长休后 HP 必然 > 0 → 昏迷自然解除（0→有血的转换在 afterHeal 里已处理一次，
  // 这里补上「本来就有血却挂着昏迷标记」的脏数据口径）
  const awake =
    hpAfter > 0 ? healed.conditions.filter((c) => c.id !== 'unconscious') : healed.conditions;
  const {
    conditions: weakened,
    before: exhaustionBefore,
    after: exhaustionAfter,
  } = weakenExhaustion(awake);
  const { resources, restored } = restoreResources(pc.resources, 'long_rest');

  const poolBefore = hitDicePoolOf(pc, level);
  const recovered = Math.min(poolBefore.used, hitDiceRecoveredOnLongRest(poolBefore.total));
  const poolAfter: HitDice = { total: poolBefore.total, used: poolBefore.used - recovered };

  /**
   * 法杖每日充能（M25 / P2-8：蜘蛛法杖 / 防御法杖）。
   *
   * 原文是「每日**黄昏**（蜘蛛法杖）/ **黎明**（防御法杖）恢复 1d6+4 发」。
   * 本仓 ADR-3-06 禁定时器、不建模昼夜，两把法杖都是「每日一次」→ **映射到长休**。
   * **这是近似**：长休 8 小时通常跨过黎明，时机基本对得上；蜘蛛法杖的「黄昏」严格说
   * 差半天——**已知偏差，不是漏**。掷骰在网关（CSPRNG + 审计流水号），这里只把掷值
   * clamp 进 `current`（`rest.ts` 的 doctrine：只算 patch，骰子由调用方掷）。
   */
  const staffRecharge = rechargeStavesOnLongRest({
    ...(sheet.weapons !== undefined ? { weapons: sheet.weapons } : {}),
    ...(sheet.items !== undefined ? { items: sheet.items } : {}),
    rolls: staffRechargeRolls,
  });

  const nextSheet: Dnd5eSheet = {
    ...healed.sheet,
    hp: { max: restoredMax, current: hpAfter },
    ...(healed.sheet.tempHp !== undefined ? { tempHp: 0 } : {}),
    ...(healed.sheet.deathSaves !== undefined ? { deathSaves: emptyDeathSaveState() } : {}),
    ...(staffRecharge.weapons !== undefined ? { weapons: staffRecharge.weapons } : {}),
    ...(staffRecharge.items !== undefined ? { items: staffRecharge.items } : {}),
  };

  const nextPc: StateBoardPc = {
    ...pc,
    sheet: nextSheet,
    conditions: weakened,
    resources,
    hitDice: poolAfter,
    lastLongRestAt: new Date(nowMs).toISOString(),
  };
  // 复原即清零：把字段整体移除（而不是写 0）——「没有削减」在存档里的正确表示是不存在，
  // 这样旧数据/新数据的形态一致，也不会给下游留下一个恒为 0 的噪音字段。
  delete nextPc.hpMaxReduction;

  const segments = [`HP ${hpBefore} → ${hpAfter}`];
  if (reduction > 0)
    segments.push(`生命上限复原 +${reduction}（${sheet.hp.max} → ${restoredMax}）`);
  if (recovered > 0) segments.push(`恢复 ${recovered} 颗生命骰`);
  if (restored.length > 0) segments.push(`${restored.join('、')}回满`);
  // 法杖充能（P2-8）：写清「从几到几、掷了多少」，因为掷值不是回满、是一段随机
  for (const charge of staffRecharge.restored) {
    segments.push(`${charge.name}充能 +${charge.roll}（${charge.from} → ${charge.to}）`);
  }
  if (exhaustionBefore !== null) {
    segments.push(
      exhaustionAfter === null ? '力竭解除' : `力竭 -1（${exhaustionBefore} → ${exhaustionAfter}）`,
    );
  }

  return {
    ok: true,
    patch: { pcs: { [key]: nextPc } },
    hpBefore,
    hpAfter,
    poolBefore,
    poolAfter,
    restoredResources: restored,
    restoredCharges: staffRecharge.restored,
    exhaustionBefore,
    exhaustionAfter,
    summary: `长休（8 小时）：${segments.join('；')}`,
  };
}
