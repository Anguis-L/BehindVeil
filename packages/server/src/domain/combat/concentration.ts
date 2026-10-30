import {
  concentrationDc,
  type ConcentrationState,
  type ConditionState,
  type Spell,
  type TokenState,
  type TurnSlots,
} from '@behindveil/shared';

/**
 * 专注（Concentration）管理（M24）。
 *
 * 规则书原文（`玩家手册2024/术语汇编/其他术语.htm`，完整穷举三类打断）：
 *
 * 1. **另一个专注效应** —— 「若你开始施展另一道需要专注的法术，或是开始激活另一个需要
 *    专注的效应，你将失去你原本的专注。」→ **同时只能维持一个**。
 * 2. **伤害** —— 「必须成功通过一次体质豁免检定才能维持专注。该次体质豁免的DC等于 10，
 *    或者等于你所受伤害的一半（向下取整），两者取高者，DC至高为30。」
 * 3. **失能与死亡** —— 「如果你陷入失能状态或死亡，你的专注将终止。」
 *
 * 另有两条容易漏的：
 * - 主动结束专注**无需动作**，但要求**未失能**（`持续时间.htm`）。
 * - 施法时间 ≥1 分钟的法术，施法期间失去专注 → **法术失败但不消耗法术位**（`施法时间.htm`）。
 *   本模块只管「已建立的专注」；长施法期间中断属施法流程，由网关裁决。
 *
 * ## 为什么专注挂在令牌上而不是角色卡
 *
 * 专注是**战斗态**（会因伤害、失能、死亡而终止），而角色卡是**持久态**（存盘跨场次）。
 * 令牌随地图走、随 `combat:start` 清槽、随状态板落盘——与 HP/状态同一层。
 * 挂在角色卡上会导致「长休后专注还在」「换图后专注还在」这类规则错误。
 */

/**
 * 一个令牌正在维持的专注。
 *
 * 契约本体在 shared 的 `ConcentrationStateSchema`（令牌字段要序列化，类型必须来自 schema）。
 * 这里只补充域层语义注释，不做第二份定义——两份定义必然漂移。
 */

/** 令牌上承载专注的字段名（与 `TokenState` 的可选字段对齐） */
export const CONCENTRATION_FIELD = 'concentration' as const;

/**
 * 该令牌当前维持的专注；没有则 undefined。
 *
 * 老令牌没有该字段 → undefined，行为与改造前一致（向后兼容口径与 `slots`/`cover` 同）。
 */
export function concentrationOf(token: TokenState): ConcentrationState | undefined {
  return token.concentration;
}

/**
 * 建立新专注：返回更新后的令牌。
 *
 * **同时只能一个**：调用方必须先 `breaksPrevious` 判断并提示，本函数只做覆盖写入——
 * 因为「换专注会断旧的」这条规则要在**掷骰之前**告诉玩家，属于调用方的职责。
 */
export function beginConcentration(
  token: TokenState,
  spell: Pick<Spell, 'id' | 'name'>,
  castLevel: number,
  rounds?: number,
): TokenState {
  return {
    ...token,
    concentration: {
      spellId: spell.id,
      spellName: spell.name,
      castLevel,
      ...(rounds !== undefined ? { rounds } : {}),
    },
  };
}

/** 终止专注（主动结束 / 被打断 / 到期）：返回更新后的令牌，未在专注时原样返回 */
export function endConcentration(token: TokenState): TokenState {
  if (token.concentration === undefined) return token;
  const { concentration: _removed, ...rest } = token;
  return rest;
}

/** 开新专注是否会打断已有的（供网关在掷骰前提示） */
export function breaksPrevious(token: TokenState): ConcentrationState | undefined {
  return concentrationOf(token);
}

/**
 * 受到伤害后维持专注的体质豁免 DC。
 *
 * 规则书：`DC = max(10, floor(伤害/2))`，**上限 30**。上限是原文明确写的，
 * 漏掉会让一次 100 点伤害把 DC 推到 50（d20 + 修正根本掷不出，等于必断，
 * 与规则书「最多 30」的意图相反——高等级角色仍有 15% 左右机会维持）。
 */
export function concentrationSaveDc(damageTaken: number): number {
  return concentrationDc(damageTaken);
}

/** 受伤维持专注的判定：给了豁免结果，回答专注是否维持 */
export interface ConcentrationCheck {
  /** 需要掷的体质豁免 DC */
  dc: number;
  /** 豁免成功 → 专注维持；失败 → 终止 */
  maintained: boolean;
  /** 可读说明（进系统提示与审计） */
  note: string;
}

/**
 * 受伤后的专注判定（纯函数，骰值由网关掷后传入）。
 *
 * 不掷骰：与 `resolveAttack` / `resolveSave` 同一分层（CODING_STANDARDS §2.2 服务端权威，
 * 随机源与审计流水号由网关统一负责）。
 */
export function resolveConcentrationDamage(
  token: TokenState,
  damageTaken: number,
  saveSucceeded: boolean,
  saveTotal?: number,
): { token: TokenState; check: ConcentrationCheck } | undefined {
  const current = concentrationOf(token);
  if (current === undefined) return undefined;

  const dc = concentrationSaveDc(damageTaken);
  const maintained = saveSucceeded;
  const note = maintained
    ? `专注维持（体质豁免${saveTotal === undefined ? '' : ` ${saveTotal}`} vs DC ${dc}）：${current.spellName} 继续`
    : `专注被打断（体质豁免${saveTotal === undefined ? '' : ` ${saveTotal}`} vs DC ${dc}）：${current.spellName} 终止`;

  return {
    token: maintained ? token : endConcentration(token),
    check: { dc, maintained, note },
  };
}

/**
 * 失能或死亡 → 专注立即终止（规则书第三条打断）。
 *
 * 调用点：任何让令牌进入失能（含麻痹/震慑/石化/昏迷派生）或死亡的写路径。
 * 返回 `{ token, ended }`，`ended` 用于给玩家一句可读提示（否则专注会「悄悄没了」）。
 */
export function dropConcentrationIfUnfit(
  token: TokenState,
  unfit: boolean,
): { token: TokenState; ended: ConcentrationState | undefined } {
  if (!unfit) return { token, ended: undefined };
  const current = concentrationOf(token);
  if (current === undefined) return { token, ended: undefined };
  return { token: endConcentration(token), ended: current };
}

/**
 * 回合推进时递减专注剩余轮数；到 0 自动终止并报告。
 *
 * **注意这不是「自动到期」红线**：ADR-3-06 / M14 决议 3 禁止的是**状态**的自动解除；
 * 专注有明确的规则书时长（「至多1分钟」），到期终止是规则本身，且触发点仍是
 * Host 手动推进回合——没有定时器。两者不冲突，此处刻意与 `tickConditionRounds` 同形。
 */
export function tickConcentration(token: TokenState): {
  token: TokenState;
  expired: ConcentrationState | undefined;
} {
  const current = concentrationOf(token);
  if (current === undefined || current.rounds === undefined) {
    return { token, expired: undefined };
  }
  const next = current.rounds - 1;
  if (next <= 0) {
    return { token: endConcentration(token), expired: current };
  }
  return {
    token: { ...token, concentration: { ...current, rounds: next } },
    expired: undefined,
  };
}

/**
 * 施法者能否施法：失能时不能（规则书「任何能够让你无法执行动作的效应，
 * 同样会使你无法执行附赠动作」，反应亦然）。
 *
 * 只判失能这一条硬条件；法术位、成分、环阶校验在各自链路里做
 * （它们需要状态板与数据文件，不属于本模块的职责）。
 */
export function canConcentrate(conditions: readonly ConditionState[]): {
  ok: boolean;
  reason?: string;
} {
  const incapacitated = conditions.some((c) => {
    if (c.id === undefined) return false;
    return (
      c.id === 'incapacitated' ||
      c.id === 'paralyzed' ||
      c.id === 'stunned' ||
      c.id === 'petrified' ||
      c.id === 'unconscious'
    );
  });
  return incapacitated ? { ok: false, reason: '处于失能状态，无法维持或建立专注' } : { ok: true };
}

/** 该令牌是否正在专注（供界面与 KP 回合提示） */
export function isConcentrating(token: TokenState): boolean {
  return concentrationOf(token) !== undefined;
}

/** 专注槽与动作槽的关系：专注不占动作槽（它是持续状态，不是每回合消耗） */
export function concentrationSlotsNote(slots: TurnSlots): string | undefined {
  if (slots.actionUsed && slots.bonusUsed) return '本回合动作与附赠动作均已用完';
  return undefined;
}
