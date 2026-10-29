import { describe, expect, it } from 'vitest';
import { MobResolveResultSchema, type MobResolveInput } from '@behindveil/shared';
import { resolveMobAttack } from './resolve.js';

/**
 * 怪群结算（5e 2024《城主指南》「怪群」）。
 *
 * 钉三件事：
 * 1. 命中数必须与官方表逐格一致（所需骰值 = 目标值 − 加值，查表的活交给共享契约）；
 * 2. 伤害均值只做估算、**不掷骰**；取整口径写死为「先算精确均值、乘成功数、向下取整」；
 * 3. note 里的数字必须与字段一致（界面与 KP prompt 会直接读它）。
 */

function input(over: Partial<MobResolveInput> = {}): MobResolveInput {
  return { target: 18, bonus: 3, count: 8, mode: 'normal', ...over };
}

describe('命中数：对着官方表的规则书范例', () => {
  it('丧尸 +3 打 AC18 的战士：需要 15，8 只一组命中 2 只', () => {
    const result = resolveMobAttack(input());
    expect(result.requiredRoll).toBe(15);
    expect(result.row).toBe(15);
    expect(result.rate).toBe(0.3);
    expect(result.successes).toBe(2);
    expect(result.count).toBe(8);
    expect(result.estimatedDamage).toBeNull();
    expect(result.note).toContain('需要 15');
    expect(result.note).toContain('命中 2/8');
    // 没给伤害骰式就不编伤害
    expect(result.note).not.toContain('伤害');
  });

  it('丧尸体质豁免 +3 对 DC16：需要 13，8 只一组成功 3 只', () => {
    const result = resolveMobAttack(input({ target: 16, count: 8 }));
    expect(result.requiredRoll).toBe(13);
    expect(result.successes).toBe(3);
  });

  it('优势按等价行结算：需要 15（优势）等同于通常的 11 → 4/8', () => {
    const result = resolveMobAttack(input({ mode: 'advantage' }));
    expect(result.requiredRoll).toBe(15);
    expect(result.row).toBe(11);
    expect(result.rate).toBe(0.5);
    expect(result.successes).toBe(4);
    expect(result.note).toContain('优势');
  });

  it('劣势按等价行结算：需要 15（劣势）等同于通常的 19 → 1/8', () => {
    const result = resolveMobAttack(input({ mode: 'disadvantage' }));
    expect(result.row).toBe(19);
    expect(result.successes).toBe(1);
    expect(result.note).toContain('劣势');
  });

  it('劣势且所需骰值 18 已无对应行：0 命中，row 为 null', () => {
    const result = resolveMobAttack(input({ target: 21, mode: 'disadvantage' }));
    expect(result.requiredRoll).toBe(18); // 目标 21 − 加值 3
    expect(result.row).toBeNull();
    expect(result.successes).toBe(0);
    expect(result.rate).toBe(0);
    expect(result.estimatedDamage).toBeNull();
    expect(result.note).toContain('无对应行');
  });
});

describe('伤害均值估算（只估算、不掷骰）', () => {
  it('1d6+2 均值 5.5：命中 1 次 → 向下取整 5（不是四舍五入的 6）', () => {
    const result = resolveMobAttack(input({ target: 21, damageExpr: '1d6+2' }));
    expect(result.successes).toBe(1);
    expect(result.estimatedDamage).toBe(5);
    expect(result.note).toContain('预计 5 点伤害');
  });

  it('1d6+2 均值 5.5：命中 3 次 → floor(16.5) = 16', () => {
    const result = resolveMobAttack(input({ target: 17, damageExpr: '1d6+2' }));
    expect(result.successes).toBe(3);
    expect(result.estimatedDamage).toBe(16);
  });

  it('2d6 均值 7：命中 5 次 → 35', () => {
    const result = resolveMobAttack(input({ target: 14, count: 10, damageExpr: '2d6' }));
    expect(result.successes).toBe(5);
    expect(result.estimatedDamage).toBe(35);
  });

  it('1d8+3 均值 7.5：命中 1 次 → 7', () => {
    const result = resolveMobAttack(input({ target: 21, damageExpr: '1d8+3' }));
    expect(result.estimatedDamage).toBe(7);
  });

  it('1d8-1（带负修正）均值 3.5：命中 1 次 → 3', () => {
    const result = resolveMobAttack(input({ target: 21, damageExpr: '1d8-1' }));
    expect(result.estimatedDamage).toBe(3);
  });

  it('d6（省略骰数）按 1d6 处理，均值 3.5 → 3', () => {
    const result = resolveMobAttack(input({ target: 21, damageExpr: 'd6' }));
    expect(result.estimatedDamage).toBe(3);
  });

  it('0 命中时预计伤害是 0（不是 null）', () => {
    const result = resolveMobAttack(input({ target: 22, count: 4, damageExpr: '1d6+2' }));
    expect(result.requiredRoll).toBe(19);
    expect(result.successes).toBe(0);
    expect(result.estimatedDamage).toBe(0);
  });

  it('没给 damageExpr 时 estimatedDamage 为 null', () => {
    expect(resolveMobAttack(input()).estimatedDamage).toBeNull();
  });

  it('解析不了或不是 NdM+K 的骰式一律 null（不猜）', () => {
    for (const expr of ['2d6+1d4', '1d6kh1', 'fire', '', '1d6 adv', '0d6', '1d0']) {
      const result = resolveMobAttack(input({ damageExpr: expr }));
      expect(result.estimatedDamage).toBeNull();
    }
  });

  it('估算不会掷骰：同一输入连续两次结果完全相同', () => {
    const sample = input({ target: 17, damageExpr: '2d6+1' });
    expect(resolveMobAttack(sample)).toEqual(resolveMobAttack(sample));
  });
});

describe('note 文案与关键数字', () => {
  it('note 同时包含目标值、加值、所需骰值、命中数与预计伤害', () => {
    const result = resolveMobAttack(input({ target: 17, damageExpr: '1d6+2' }));
    const note = result.note;
    expect(note).toContain('8 只');
    expect(note).toContain('+3');
    expect(note).toContain('17');
    expect(note).toContain('需要 14');
    expect(note).toContain('命中 3/8');
    expect(note).toContain('预计 16 点伤害');
    expect(note).toContain('非掷骰');
  });

  it('负加值按 −2 显示', () => {
    const result = resolveMobAttack(input({ target: 16, bonus: -2 }));
    expect(result.requiredRoll).toBe(18);
    expect(result.note).toContain('-2');
  });
});

describe('所需骰值与数量的边界', () => {
  it('所需骰值不足 1（加值远大于目标）→ 全部命中，并在 note 里说明', () => {
    const result = resolveMobAttack(input({ target: 1, bonus: 30, count: 8 }));
    expect(result.requiredRoll).toBe(-29);
    expect(result.row).toBe(1);
    expect(result.successes).toBe(8);
    expect(result.note).toContain('全部命中');
  });

  it('所需骰值超过 20（目标 40、加值 −10 → 50）→ 按表末行估算并在 note 里说明', () => {
    const result = resolveMobAttack(input({ target: 40, bonus: -10, count: 200 }));
    expect(result.requiredRoll).toBe(50);
    expect(result.row).toBe(20);
    expect(result.successes).toBe(10); // 200 × 5%
    expect(result.note).toContain('超过 20');
  });

  it('数量 1：命中 0 或 1（不会出现半个）', () => {
    const hit = resolveMobAttack(input({ target: 10, bonus: 9, count: 1 }));
    expect(hit.requiredRoll).toBe(1);
    expect(hit.successes).toBe(1);
    const miss = resolveMobAttack(input({ target: 20, bonus: 0, count: 1 }));
    expect(miss.requiredRoll).toBe(20);
    expect(miss.successes).toBe(0);
  });

  it('成功数永远在 0 与数量之间', () => {
    for (let count = 1; count <= 30; count += 1) {
      for (let bonus = -5; bonus <= 10; bonus += 1) {
        const result = resolveMobAttack(input({ target: 15, bonus, count }));
        expect(result.successes).toBeGreaterThanOrEqual(0);
        expect(result.successes).toBeLessThanOrEqual(count);
      }
    }
  });

  it('数量为 0 的防御行为（Schema 不允许，函数本身不抛错）', () => {
    const result = resolveMobAttack(input({ count: 0 }));
    expect(result.count).toBe(0);
    expect(result.successes).toBe(0);
    expect(result.estimatedDamage).toBeNull();
  });
});

describe('契约与纯度', () => {
  it('输出能过 MobResolveResultSchema（含极端值）', () => {
    const samples: MobResolveInput[] = [
      input(),
      input({ target: 21, damageExpr: '1d6+2' }),
      input({ target: 1, bonus: 30, count: 200, damageExpr: '100d1000+999' }),
      input({ target: 40, bonus: -10, mode: 'disadvantage', count: 200 }),
      input({ target: 21, mode: 'disadvantage', damageExpr: '1d6' }),
    ];
    for (const sample of samples) {
      const result = resolveMobAttack(sample);
      expect(() => MobResolveResultSchema.parse(result)).not.toThrow();
      expect(result.note.length).toBeLessThanOrEqual(160);
    }
  });

  it('不修改入参', () => {
    const sample = input({ damageExpr: '1d6+2' });
    const snapshot = JSON.parse(JSON.stringify(sample)) as unknown;
    resolveMobAttack(sample);
    expect(JSON.parse(JSON.stringify(sample))).toEqual(snapshot);
  });

  it('超长/超大骰式解析不了就返回 null，不会算出撑爆契约的大数', () => {
    const hugeExpr = `${'9'.repeat(80)}d${'9'.repeat(80)}`;
    const result = resolveMobAttack(
      input({ target: 1, bonus: 30, count: 200, damageExpr: hugeExpr }),
    );
    expect(result.estimatedDamage).toBeNull();
    expect(result.note.length).toBeLessThanOrEqual(160);
    expect(() => MobResolveResultSchema.parse(result)).not.toThrow();
  });

  it('骰数/面数超过估算上界（3 位 / 4 位）时也按无法解析处理', () => {
    expect(resolveMobAttack(input({ damageExpr: '1000d6' })).estimatedDamage).toBeNull();
    expect(resolveMobAttack(input({ damageExpr: '1d10000' })).estimatedDamage).toBeNull();
    // 上界之内照常算：100d1000 均值 50050
    const huge = resolveMobAttack(input({ target: 21, damageExpr: '100d1000' }));
    expect(huge.estimatedDamage).toBe(50050);
  });

  it('调用方绕过 Zod 漏传 mode 时，按「通常情况」结算（运行时兜底）', () => {
    const withoutMode = { target: 18, bonus: 3, count: 8 } as MobResolveInput;
    const result = resolveMobAttack(withoutMode);
    expect(result.row).toBe(15);
    expect(result.successes).toBe(2);
    expect(result.note).not.toContain('优势');
    expect(result.note).not.toContain('劣势');
  });
});
