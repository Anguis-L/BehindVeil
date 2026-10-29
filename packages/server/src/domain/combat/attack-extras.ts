import type { AttackMode, AttackPlan } from '@behindveil/shared';
import { planAttack, type AttackInput } from './attack.js';
import { underwaterAttackModifier } from './hazards.js';

/**
 * 带环境修正的攻击规划（M19 续作）。
 *
 * `planAttack`（`attack.ts`）只吃纯攻击数据：状态、掩体、射程。水下与骑乘是
 * **环境**层面的修正，硬塞进 `AttackInput` 会把「一次攻击」的规则语义搅浑。
 * 所以这一层先跑既有引擎，再把环境修正**叠加**上去——不重写引擎里的任何一条判定。
 *
 * 依据 5e 2024《玩家手册》「水下战斗」「骑乘战斗」与「优势与劣势」（优/劣不叠加）。
 */

/** 环境附加项：水下 / 骑乘 */
export interface AttackEnvironment {
  /** 水下环境（缺省 undefined = 陆上，不产生任何修正） */
  underwater?: {
    /** 攻击者是否有游泳速度 */
    hasSwimSpeed: boolean;
    /** 武器是否造成穿刺伤害 */
    piercing: boolean;
    /** 远程武器的常规射程（尺） */
    normalFt: number;
  };
  /** 是否处于骑乘状态（2024 规则书不给攻击检定任何加值，这里只作提示） */
  mounted?: boolean;
}

export type EnvironmentAttackInput = AttackInput & AttackEnvironment;

/** 骰式末尾的优/劣势后缀（与 `planAttack` 的拼法一致） */
const MODE_SUFFIX: Record<AttackMode, string> = {
  normal: '',
  advantage: ' adv',
  disadvantage: ' dis',
};

/** 换掉骰式末尾的优/劣势标记（不改动骰式的其余部分） */
function withMode(plan: AttackPlan, mode: AttackMode): AttackPlan {
  const expr = plan.expr.replace(/ (?:adv|dis)$/, '') + MODE_SUFFIX[mode];
  return { ...plan, expr, mode };
}

/**
 * 把水下劣势并进已有模式：优势 + 劣势 → 普通（优/劣不叠加），其余保持劣势方向。
 *
 * 注意口径：`plan.mode` 是**已合并**的结果，无法区分「普通」是「本来就没有优劣势」
 * 还是「优势与劣势已互相抵消」。后者再加一条劣势按规则应为普通，这里会算成劣势
 * （更保守：宁可让攻击吃亏，也不凭空给优势）。调用方若要精确到来源，需把水下项
 * 直接喂给 `planAttack` 的入参，而不是事后叠加。
 */
function mergeDisadvantage(mode: AttackMode): AttackMode {
  return mode === 'advantage' ? 'normal' : 'disadvantage';
}

/**
 * 规划一次带环境修正的攻击。
 *
 * 1. 先调既有 `planAttack`（掩体、射程带、状态、力竭、自动重击全按原口径）；
 * 2. 水下：远程超常规射程 → `blocked`（自动失手）；近战劣势 → 并入优/劣势；
 * 3. 骑乘：只追加可读提示——规则书对骑乘不给攻击加值，不臆造数值。
 *
 * 纯函数，不掷骰（骰式交调用方 CSPRNG 引擎）。
 */
export function planAttackWithEnvironment(input: EnvironmentAttackInput): AttackPlan {
  const { underwater, mounted, ...attackInput } = input;
  const plan = planAttack(attackInput);

  // 引擎已判定打不到（全掩体 / 超最大射程 / 被魅惑）：环境修正不再改写结论
  if (plan.blocked !== undefined) return plan;

  const extraReasons: string[] = [];
  let result = plan;

  if (underwater !== undefined) {
    const modifier = underwaterAttackModifier({
      melee: attackInput.ranged === undefined,
      distanceFt: attackInput.distanceFt,
      normalFt: underwater.normalFt,
      hasSwimSpeed: underwater.hasSwimSpeed,
      piercing: underwater.piercing,
    });

    if (modifier.blocked !== undefined) {
      return {
        ...plan,
        blocked: modifier.blocked,
        reasons: [...plan.reasons, ...modifier.reasons].slice(0, 8),
      };
    }
    if (modifier.mode === 'disadvantage') {
      result = withMode(result, mergeDisadvantage(result.mode));
    }
    extraReasons.push(...modifier.reasons);
  }

  if (mounted === true) {
    // 规则口径：2024 骑乘不给攻击检定加值（骑乘限制的是坐骑的动作与移动力），
    // 所以这里只留一条提示，绝不凭空造优势/劣势。
    extraReasons.push('骑乘中（坐骑动作受控：疾走/撤离/回避）');
  }

  if (extraReasons.length === 0) return result;
  return {
    ...result,
    reasons: [...result.reasons, ...extraReasons].slice(0, 8),
  };
}
