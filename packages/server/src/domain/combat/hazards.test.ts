import { describe, expect, it } from 'vitest';
import { recommendTrap } from '@behindveil/shared';
import {
  applyFalling,
  burningTick,
  damageOnSuccessfulSave,
  halveDamageOnSave,
  mountedModifiers,
  suffocationExhaustionGain,
  trapOutcome,
  underwaterAttackModifier,
} from './hazards.js';

/**
 * 危害 / 环境 / 陷阱域逻辑（M19 续作）。
 *
 * 每条都对着规则书条款：
 * - 坠落：每 10 尺 1d6、上限 20d6、不足 10 尺无伤害因此不倒地
 * - 燃烧：每回合开始 1d4 火焰
 * - 窒息：屏息用尽后每回合结束 +1 级力竭
 * - 陷阱：豁免成功伤害减半并**向下取整**（不是无伤）；攻击型命中全额、失手无伤
 * - 水下：远程超常规射程自动失手、常规射程内劣势；近战无游泳速度且非穿刺劣势；火焰抗性
 * - 骑乘：上下坐骑消耗一半速度；受控坐骑只能用疾走/撤离/回避；跌落 DC 10
 */

describe('applyFalling（坠落）', () => {
  it('每 10 尺 1d6，上限 20d6', () => {
    expect(applyFalling({ feet: 10 }).expr).toBe('1d6');
    expect(applyFalling({ feet: 30 }).expr).toBe('3d6');
    expect(applyFalling({ feet: 200 }).expr).toBe('20d6');
    expect(applyFalling({ feet: 999 }).expr).toBe('20d6');
  });

  it('不足 10 尺无伤害，因此也不倒地', () => {
    expect(applyFalling({ feet: 9 })).toEqual({ expr: null, prone: false });
    expect(applyFalling({ feet: 0 })).toEqual({ expr: null, prone: false });
  });

  it('有伤害时默认倒地（免伤由调用方决定）', () => {
    expect(applyFalling({ feet: 10 }).prone).toBe(true);
    expect(applyFalling({ feet: 30 }).prone).toBe(true);
  });

  it('距离向下取整、负距离按 0 处理', () => {
    expect(applyFalling({ feet: 19 }).expr).toBe('1d6');
    expect(applyFalling({ feet: -5 })).toEqual({ expr: null, prone: false });
  });
});

describe('burningTick / suffocationExhaustionGain', () => {
  it('燃烧：每个回合开始 1d4 火焰', () => {
    expect(burningTick()).toEqual({ expr: '1d4' });
  });

  it('窒息：屏息用尽后每回合结束 +1 级力竭', () => {
    expect(suffocationExhaustionGain()).toEqual({ levels: 1 });
  });
});

describe('halveDamageOnSave（半伤向下取整）', () => {
  it('成功减半并向下取整（奇数向下取整）', () => {
    expect(halveDamageOnSave(7, true)).toBe(3);
    expect(halveDamageOnSave(21, true)).toBe(10);
    expect(halveDamageOnSave(22, true)).toBe(11);
    expect(halveDamageOnSave(1, true)).toBe(0);
  });

  it('失败全额，负数按 0 处理', () => {
    expect(halveDamageOnSave(7, false)).toBe(7);
    expect(halveDamageOnSave(-3, false)).toBe(0);
  });
});

describe('trapOutcome（陷阱）', () => {
  // 5-10 级段致命陷阱：DC 16、4d10、均值 22、攻击 +8
  const deadly = recommendTrap('deadly', 7);
  // 1-4 级段妨碍陷阱：DC 11、1d10、均值 5、攻击 +4
  const nuisance = recommendTrap('nuisance', 1);

  it('豁免型：豁免成功伤害减半并向向下取整', () => {
    const out = trapOutcome({ profile: deadly, saveRolled: 16, saveSuccess: true });
    expect(out.damageDice).toBe('4d10');
    expect(out.halfOnSuccess).toBe(true);
    expect(out.averageDamage).toBe(11);
    expect(out.note).toContain('减半');

    // 掷出 21 点伤害 → 半伤 10（向下取整）
    const rolled = trapOutcome({
      profile: deadly,
      saveRolled: 16,
      saveSuccess: true,
      rolledDamage: 21,
    });
    expect(rolled.damage).toBe(10);
  });

  it('豁免型：失败承受全额伤害', () => {
    const out = trapOutcome({
      profile: deadly,
      saveRolled: 8,
      saveSuccess: false,
      rolledDamage: 21,
    });
    expect(out.halfOnSuccess).toBe(true);
    expect(out.averageDamage).toBe(22);
    expect(out.damage).toBe(21);
    expect(out.note).toContain('全额');
  });

  it('未给伤害总和时 damage 为 null（掷骰在调用方）', () => {
    expect(
      trapOutcome({ profile: nuisance, saveRolled: 12, saveSuccess: false }).damage,
    ).toBeNull();
  });

  it('攻击型陷阱：命中全额、失手无伤，不吃半伤口径', () => {
    const hit = trapOutcome({
      profile: nuisance,
      saveRolled: 17,
      saveSuccess: true,
      kind: 'attack',
      rolledDamage: 6,
    });
    expect(hit.halfOnSuccess).toBe(false);
    expect(hit.averageDamage).toBe(5);
    expect(hit.damage).toBe(6);
    expect(hit.note).toContain('命中');

    const miss = trapOutcome({
      profile: nuisance,
      saveRolled: 9,
      saveSuccess: false,
      kind: 'attack',
      rolledDamage: 6,
    });
    expect(miss.averageDamage).toBe(0);
    expect(miss.damage).toBe(0);
    expect(miss.note).toContain('未命中');
  });

  it('文案带上豁免面值与 DC（便于审计与叙述）', () => {
    const out = trapOutcome({ profile: deadly, saveRolled: 14, saveSuccess: false });
    expect(out.note).toContain('14');
    expect(out.note).toContain('DC 16');
  });
});

describe('underwaterAttackModifier（水下战斗）', () => {
  it('近战：无游泳速度且非穿刺 → 劣势', () => {
    const out = underwaterAttackModifier({
      melee: true,
      distanceFt: 5,
      hasSwimSpeed: false,
      piercing: false,
    });
    expect(out.mode).toBe('disadvantage');
    expect(out.blocked).toBeUndefined();
  });

  it('近战：穿刺武器或游泳速度 → 普通', () => {
    expect(underwaterAttackModifier({ melee: true, distanceFt: 5, piercing: true }).mode).toBe(
      'normal',
    );
    expect(underwaterAttackModifier({ melee: true, distanceFt: 5, hasSwimSpeed: true }).mode).toBe(
      'normal',
    );
  });

  it('远程：超出常规射程 → 自动失手（blocked）', () => {
    const out = underwaterAttackModifier({ melee: false, distanceFt: 100, normalFt: 80 });
    expect(out.blocked).toContain('自动失手');
    expect(out.mode).toBe('normal');
  });

  it('远程：常规射程内 → 劣势', () => {
    const out = underwaterAttackModifier({ melee: false, distanceFt: 30, normalFt: 80 });
    expect(out.mode).toBe('disadvantage');
    expect(out.blocked).toBeUndefined();
  });

  it('远程：没给常规射程时不判自动失手（不臆造数值）', () => {
    const out = underwaterAttackModifier({ melee: false, distanceFt: 300 });
    expect(out.blocked).toBeUndefined();
    expect(out.mode).toBe('disadvantage');
  });

  it('水下所有生物具有火焰抗性', () => {
    expect(underwaterAttackModifier({ melee: true, distanceFt: 5 }).fireResistance).toBe(true);
    const fire = underwaterAttackModifier({
      melee: true,
      distanceFt: 5,
      piercing: true,
      damageType: 'fire',
    });
    expect(fire.reasons.join()).toContain('火焰抗性');
  });
});

describe('damageOnSuccessfulSave（P0-14：豁免成功时的伤害，三支齐全）', () => {
  /**
   * 这个函数是**两处**（网关法术豁免 / 怪物动作豁免）共用的唯一判据。
   * 修之前两处各写了一个只有两支的三元 ⇒「成功且非半伤」落进 `else` 打全额 ✗
   * （实测：圣火术、诺西克腐化凝视）。
   */
  it('① 成功 + halfOnSuccess:false（含缺省）⇒ **0**（成功即免）', () => {
    expect(damageOnSuccessfulSave(20, false)).toBe(0);
    expect(damageOnSuccessfulSave(1, false)).toBe(0);
  });

  it('② 成功 + halfOnSuccess:true ⇒ 向下取整的半伤', () => {
    expect(damageOnSuccessfulSave(42, true)).toBe(21);
    expect(damageOnSuccessfulSave(21, true)).toBe(10); // 向下取整
    expect(damageOnSuccessfulSave(1, true)).toBe(0);
  });

  it('③ 负值输入不许返回负数（上游数据坏了，下游不许放大）', () => {
    expect(damageOnSuccessfulSave(-5, true)).toBe(0);
    expect(damageOnSuccessfulSave(-5, false)).toBe(0);
  });
});

describe('mountedModifiers（骑乘战斗）', () => {
  it('上下坐骑消耗速度的一半（向下取整）', () => {
    expect(mountedModifiers({ speedFt: 30 }).mountCostFt).toBe(15);
    expect(mountedModifiers({ speedFt: 25 }).mountCostFt).toBe(12);
    expect(mountedModifiers({ speedFt: 0 }).mountCostFt).toBe(0);
  });

  it('受控坐骑本回合只能用疾走 / 撤离 / 回避', () => {
    expect([...(mountedModifiers({ speedFt: 30 }).allowedActions ?? [])]).toEqual([
      'dash',
      'disengage',
      'dodge',
    ]);
  });

  it('不受控坐骑不受动作限制（allowedActions 为 null）', () => {
    expect(mountedModifiers({ speedFt: 30, controlled: false }).allowedActions).toBeNull();
  });

  it('骑乘中提示跌落坐骑 DC 10 敏捷豁免', () => {
    const out = mountedModifiers({ speedFt: 30, mounted: true });
    expect(out.fallOffDc).toBe(10);
    expect(out.notes.join()).toContain('DC 10');
  });
});
