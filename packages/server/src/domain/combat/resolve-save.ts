import {
  CONDITION_LABELS,
  coverSaveBonus,
  type AttackMode,
  type ConditionId,
  type ConditionState,
  type CoverKind,
  type Dnd5eAbility,
} from '@behindveil/shared';
import { effectsOf, exhaustionPenalty } from './conditions.js';
import { joinBonusExpr } from './bonus-expr.js';

/**
 * 豁免掷法（M21，T-M21-05）。
 *
 * 把「一次豁免该怎么掷」收敛成一个纯函数：调用方给出**已经算好的基础修正**
 * （属性调整值 + 熟练加值），这里只叠加引擎负责的三件事——掩体、力竭、自动失败——
 * 并拼出骰式。**不掷骰**：面值一律由网关的 CSPRNG 骰子通道产生
 * （CODING_STANDARDS §2.2 服务端权威）。
 *
 * 入参刻意不接 `Dnd5eSheet`：域层一旦认识角色卡结构，怪物、NPC、旧存档就都得先
 * 伪造一张卡才能算豁免。修正值由调用方（`dnd5eSaveModifier` 或陷阱/效应自己的口径）
 * 现算后传进来，本模块只认数字。
 *
 * 规则口径（5e 2024，只写条款口径、不搬原文）：
 * 1. 掩护（术语汇编「掩护」）：半掩体 +2、四分之三掩体 +5，且**只加敏捷豁免**；
 *    全身掩护不是「加 0」，而是**不能被直接选为目标**。
 * 2. 力竭（术语汇编「力竭」）：每级 -2 D20 检定，且是唯一会叠加的状态。
 * 3. 麻痹 / 震慑 / 石化 / 昏迷（四条状态各自写明）：**自动失败力量与敏捷豁免**；
 *    体质等其他豁免照常掷。
 * 4. 优/劣势**由调用方给定**，不由本函数从状态推导——回避动作那条线归 T-M20-08，
 *    两边各自推导必然互相打架。
 */

/** 会自动失败力量与敏捷豁免的四条状态（与 conditions.ts 的 autoFailStrDexSaves 同口径） */
const AUTO_FAIL_SOURCE_IDS: readonly ConditionId[] = [
  'paralyzed',
  'stunned',
  'petrified',
  'unconscious',
];

/** 六维中文名（只用于 reasons / autoFail 文案；shared 里没有属性名的枚举，故在此局部定义） */
const ABILITY_LABELS: Record<Dnd5eAbility, string> = {
  str: '力量',
  dex: '敏捷',
  con: '体质',
  int: '智力',
  wis: '感知',
  cha: '魅力',
};

export interface SaveInput {
  /**
   * 调用方算好的基础修正：属性调整值 +（该属性熟练 ? 熟练加值 : 0）。
   *
   * **不含**掩体与力竭——这两项由本函数负责，重复叠加会让数值翻倍。
   */
  base: number;
  /** 豁免属性键 */
  ability: Dnd5eAbility;
  /** 该生物当前的结构化状态（只有带 `id` 的会参与机制计算） */
  conditions: readonly ConditionState[];
  /** 需要达到的 DC */
  dc: number;
  /**
   * 掩体。缺省按无掩体：体质/智力等豁免与掩体无关，强制传 `'none'` 只是噪音。
   * 只对敏捷豁免生效（见模块注释第 1 条）。
   */
  cover?: CoverKind;
  /**
   * 优/劣势。**由调用方给定**，本函数不推导（见模块注释第 4 条）。
   * 缺省 `'normal'`。
   */
  mode?: AttackMode;
  /**
   * 豁免的**附加骰式**（祝福术 `1d4`，M25 / P2-10）：作为一条**独立骰**并入骰式，
   * 不并进 `modifier`——原文是「每次豁免都多掷一颗 d4」。
   * 缺省（不传）时输出与旧实现逐字段一致。
   */
  bonusExpr?: string;
}

export interface SavePlan {
  /**
   * 完整骰式，形如 `1d20+5>=15`，优/劣势时追加 ` adv` / ` dis`（与 `planAttack` 同构，
   * 骰子引擎会展开成 2d20kh1 / 2d20kl1）。
   *
   * `autoFail` / `blocked` 时为空串：这两种情况**不许掷骰**，空串交给骰子引擎会直接报错，
   * 比静默掷一个 d20 安全得多（静默掷出的 d20 甚至可能「成功」，把自动失败吞掉）。
   */
  expr: string;
  /** 最终修正（base + 掩体 + 力竭），供展示与审计 */
  modifier: number;
  /** 自动失败的原因（麻痹/震慑/石化/昏迷）；有值时不得掷骰 */
  autoFail?: string;
  /**
   * 不可被直接选为目标的原因（全身掩护）；有值时不得掷骰。
   *
   * 与 `autoFail` 分开的理由：两者后果不同——全掩体后面的人仍可能被范围效应波及
   * （那走另一条判定线），把它记成「豁免自动失败」会让调用方误以为豁免已经结算过。
   */
  blocked?: string;
  /** 修正来源（力竭 / 掩体），供叙述与排查；`autoFail` / `blocked` 本身不重复塞进来 */
  reasons: string[];
}

/**
 * 规划一次豁免：给出骰式、最终修正与自动失败原因。
 *
 * 判定顺序：力竭（修正）→ 全身掩护（不可选目标）→ 自动失败（力/敏豁免）→ 优/劣势与骰式。
 * 全身掩护排在自动失败之前：能否选它为目标，是比「它自己的状态」更前置的问题
 * （与 `planAttack` 先判掩体再判射程的顺序一致）。
 */
export function resolveSave(input: SaveInput): SavePlan {
  const effects = effectsOf(input.conditions);
  const reasons: string[] = [];

  // ① 力竭：每级 -2 D20 检定。
  // 直接采用 exhaustionPenalty 的返回值，不再自己乘 -2——那个函数已把 0 级处理成 +0，
  // 在这里重算一遍会把 `-0` 的坑引回来（深比较会把 -0 当成不同的值）。
  const exhaustion = exhaustionPenalty(effects.exhaustionLevel).d20;
  if (exhaustion !== 0) {
    reasons.push(`力竭 ${effects.exhaustionLevel} 级（${exhaustion}）`);
  }

  // ② 掩体：只加敏捷豁免；全身掩护返回 null（不可被直接选为目标）。
  const coverBonus = coverSaveBonus(input.cover ?? 'none');
  if (coverBonus === null) {
    return {
      expr: '',
      modifier: input.base + exhaustion,
      blocked: '目标处于全掩体，不能被直接选为目标',
      reasons,
    };
  }

  let modifier = input.base + exhaustion;
  if (input.ability === 'dex' && coverBonus > 0) {
    modifier += coverBonus;
    reasons.push(`掩体（敏捷豁免 +${coverBonus}）`);
  }

  // ③ 麻痹 / 震慑 / 石化 / 昏迷：自动失败力量与敏捷豁免；其他属性照常掷。
  if (effects.autoFailStrDexSaves && (input.ability === 'str' || input.ability === 'dex')) {
    // 该标志只由上面四条状态置位（见 conditions.ts），因此 labels 必非空，无需兜底文案
    const source = input.conditions
      .flatMap((cond) =>
        cond.id !== undefined && AUTO_FAIL_SOURCE_IDS.includes(cond.id)
          ? [CONDITION_LABELS[cond.id]]
          : [],
      )
      .join('、');
    return {
      expr: '',
      modifier,
      autoFail: `${source}：自动失败${ABILITY_LABELS[input.ability]}豁免`,
      reasons,
    };
  }

  // ③.5 附加骰（祝福术 1d4）：作为**独立骰**进骰式，不进修正值（原文「每次都要掷」）。
  if (input.bonusExpr !== undefined) reasons.push(`祝福：额外 ${input.bonusExpr}`);

  // ④ 优/劣势与骰式：拼法与 planAttack 保持一致（修正为 0 时省略加号）。
  const mode = input.mode ?? 'normal';
  const suffix = mode === 'advantage' ? ' adv' : mode === 'disadvantage' ? ' dis' : '';
  const modifierText = modifier === 0 ? '' : modifier > 0 ? `+${modifier}` : `${modifier}`;

  return {
    expr: `${joinBonusExpr(`1d20${modifierText}`, input.bonusExpr)}>=${input.dc}${suffix}`,
    modifier,
    reasons,
  };
}
