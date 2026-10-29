import {
  requiredRollFor,
  resolveMob,
  type MobMode,
  type MobResolveInput,
  type MobResolveResult,
} from '@behindveil/shared';

/**
 * 怪群结算（M19 续作，5e 2024《城主指南》「怪群」）。
 *
 * 官方步骤：所需骰值 = 目标数值 − 怪物加值 → 按优/劣势选列 → 查表得成功比例。
 * 查表与「等价行」换算在共享契约 `@behindveil/shared` 的 mob.ts 里（逐格对着官方表钉过），
 * 这里只做**这一组怪物**的组装：算所需骰值、给可读说明、顺带估一下伤害。
 *
 * 红线：本模块**不掷骰**。estimatedDamage 只是「成功数 × 伤害均值」的估算，
 * 真实伤害必须走战斗链路由服务端 CSPRNG 掷出（CODING_STANDARDS §2.2）。
 * 也不调 LLM——「几只怪打中」是表算出来的，不是模型说的。
 */

/** 模式的中文后缀：通常情况不额外标注 */
const MODE_SUFFIX: Record<MobMode, string> = {
  normal: '',
  advantage: '，优势',
  disadvantage: '，劣势',
};

/**
 * 伤害骰式的单次均值（估算用，**不掷骰**）。
 *
 * 只认 `NdM` / `NdM+K` / `NdM-K`（如 1d6+2、2d10、1d8-1），
 * 其余（多骰组、kh/kl 取舍、优势标记等）一律返回 null——算不准就别假装算得准。
 *
 * 骰数限 3 位、面数限 4 位、定值限 5 位：真实伤害骰式远小于这个范围，
 * 加上界是为了让「成功数 × 均值」永远落在安全整数内（estimatedDamage 是 int）。
 */
function diceAverage(expr: string): number | null {
  const text = expr.trim().toLowerCase();
  // 允许省略骰数：d6 视作 1d6
  const normalized = text.startsWith('d') ? `1${text}` : text;
  const match = /^(\d{1,3})d(\d{1,4})(?:([+-])(\d{1,5}))?$/.exec(normalized);
  if (match === null) return null;

  const count = Number(match[1]);
  const sides = Number(match[2]);
  if (count < 1 || sides < 1) return null;
  const sign = match[3];
  const flatText = match[4];
  const flat = flatText === undefined ? 0 : Number(flatText) * (sign === '-' ? -1 : 1);
  return (count * (sides + 1)) / 2 + flat;
}

/**
 * 怪群攻击/豁免的批量结算。
 *
 * 取整口径（重要，别改成四舍五入）：先按精确均值算出这一组的预期总伤害，
 * 再**向下取整**。理由两条：
 * 1. 与《怪物图鉴》数据卡「平均伤害」的惯例一致（1d6+2 记 5 点，不是 6 点）；
 * 2. 估算是给人做预期用的，宁可低估也不要夸大威胁。
 * 例：1d6+2（均值 5.5）命中 1 次 → 5；命中 3 次 → floor(16.5) = 16。
 */
export function resolveMobAttack(input: MobResolveInput): MobResolveResult {
  const requiredRoll = requiredRollFor(input.target, input.bonus);
  // 运行时（HTTP 之外的调用）可能没走 Zod 默认值，缺省按「通常情况」处理
  const mode: MobMode = input.mode ?? 'normal';
  const resolved = resolveMob({ requiredRoll, mode, count: input.count });

  const average = input.damageExpr === undefined ? null : diceAverage(input.damageExpr);
  const estimatedDamage = average === null ? null : Math.floor(resolved.successes * average);

  const bonusText = input.bonus >= 0 ? `+${input.bonus}` : String(input.bonus);
  const parts = [
    `${resolved.count} 只（${bonusText}${MODE_SUFFIX[mode]}）打目标值 ${input.target}：` +
      `需要 ${requiredRoll}，命中 ${resolved.successes}/${resolved.count}`,
  ];
  if (estimatedDamage !== null) {
    parts.push(`预计 ${estimatedDamage} 点伤害（估算，非掷骰）`);
  }
  if (resolved.row === null) {
    parts.push('劣势下该所需骰值无对应行，按 0 命中处理');
  }
  if (requiredRoll <= 1) {
    parts.push('所需骰值 ≤1，全部命中');
  } else if (requiredRoll > 20) {
    parts.push('所需骰值超过 20，按表末行（仅自然 20）估算');
  }

  return {
    requiredRoll,
    row: resolved.row,
    successes: resolved.successes,
    count: resolved.count,
    rate: resolved.rate,
    estimatedDamage,
    note: parts.join('，'),
  };
}
