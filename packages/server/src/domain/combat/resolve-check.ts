import type { AttackMode } from '@behindveil/shared';
import { joinBonusExpr } from './bonus-expr.js';

/**
 * **属性/技能检定**的规划入口（M25 / P2-12）。
 *
 * ## 为什么需要它
 * 检定骰式原先是在 `ai-directive/executor.ts` 里**就地拼字符串**的
 * （`d20CheckExpr(modifier, dc)`），于是「附加骰」（神导术 `+1d4`）**没有任何地方能接进去**——
 * 这就是 task-29 说的「主要新增点」。本函数与 `resolveSave` / `planAttack` 同构：
 * **不掷骰、不改板**，只产出「该怎么掷」，由网关的 CSPRNG 通道掷（CODING_STANDARDS §2.2）。
 *
 * ## 零迁移（关键）
 * 不传 `bonusExpr` 时，输出与旧的 `d20CheckExpr(modifier, dc)` **逐字相同**
 * （修正为 0 省略、为负用 `-`）——旧的检定用例因此原样通过。
 */
export interface CheckInput {
  /** 调用方算好的基础修正（属性/技能修正 +（熟练则加）熟练加值） */
  base: number;
  /** 需要达到的 DC */
  dc: number;
  /** 优/劣势。**由调用方给定**，本层不推导（与 `planAttack` 同口径） */
  mode?: AttackMode;
  /**
   * **附加骰式**（神导术 `1d4`）：作为**独立一条骰**并入骰式，不是加值
   * —— 理由是「多掷一颗 d4」这件事本身：折进固定加值会把掷骰与审计里那颗骰一起抹掉。
   */
  bonusExpr?: string;
}

export interface CheckPlan {
  /** 完整骰式，形如 `1d20+3+1d4>=15`；优/劣势追加 ` adv` / ` dis` */
  expr: string;
  /** 最终修正（不含附加骰——附加骰是**独立骰**，不是修正值的一部分） */
  modifier: number;
  /** 判定依据（进 `steps`，供 KP 与审计） */
  reasons: string[];
}

export function resolveCheck(input: CheckInput): CheckPlan {
  const reasons: string[] = [];
  if (input.bonusExpr !== undefined) {
    reasons.push(`检定附加骰 ${input.bonusExpr}（单独一条骰，不是加值）`);
  }
  const mode = input.mode ?? 'normal';
  const suffix = mode === 'advantage' ? ' adv' : mode === 'disadvantage' ? ' dis' : '';
  const modifierText = input.base === 0 ? '' : input.base > 0 ? `+${input.base}` : `${input.base}`;
  return {
    expr: `${joinBonusExpr(`1d20${modifierText}`, input.bonusExpr)}>=${input.dc}${suffix}`,
    modifier: input.base,
    reasons,
  };
}
