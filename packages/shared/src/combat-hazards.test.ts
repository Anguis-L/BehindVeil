import { describe, expect, it } from 'vitest';
import {
  BURNING_DAMAGE_EXPR,
  FALLING_INTO_LIQUID_DC,
  MOUNT_ACTIONS,
  STARVATION_SAVE_DC,
  breathHoldMinutes,
  fallingDamageExpr,
  fallingDice,
  initiativeModeFor,
  mountCostFt,
  recommendTrap,
  surpriseInitiativeMode,
  trapBandForLevel,
  trapProfile,
  underwaterMeleeDisadvantage,
  underwaterRangedAutoMiss,
} from './combat-hazards.js';

describe('坠落（玩家手册 2024「危害」）', () => {
  it('每 10 尺 1d6，向下取整（不足 10 尺不掷）', () => {
    expect(fallingDice(0)).toBe(0);
    expect(fallingDice(9)).toBe(0);
    expect(fallingDice(10)).toBe(1);
    expect(fallingDice(19)).toBe(1);
    expect(fallingDice(20)).toBe(2);
    expect(fallingDice(55)).toBe(5);
  });

  it('上限 20d6（200 尺封顶）', () => {
    expect(fallingDice(200)).toBe(20);
    expect(fallingDice(500)).toBe(20);
  });

  it('骰式：不足 10 尺返回 null（没有伤害，不是 0d6）', () => {
    expect(fallingDamageExpr(0)).toBeNull();
    expect(fallingDamageExpr(9)).toBeNull();
    expect(fallingDamageExpr(10)).toBe('1d6');
    expect(fallingDamageExpr(30)).toBe('3d6');
    expect(fallingDamageExpr(999)).toBe('20d6');
  });

  it('坠入液体的反应检定 DC 是 15', () => {
    expect(FALLING_INTO_LIQUID_DC).toBe(15);
  });
});

describe('燃烧 / 窒息 / 饥饿', () => {
  it('燃烧：每回合开始 1d4 火焰', () => {
    expect(BURNING_DAMAGE_EXPR).toBe('1d4');
  });

  it('屏息分钟 = 1 + 体质调整值，至少 30 秒', () => {
    expect(breathHoldMinutes(2)).toBe(3);
    expect(breathHoldMinutes(0)).toBe(1);
    expect(breathHoldMinutes(-1)).toBe(0.5);
    expect(breathHoldMinutes(-5)).toBe(0.5);
  });

  it('饥饿豁免 DC 是 10', () => {
    expect(STARVATION_SAVE_DC).toBe(10);
  });
});

describe('水下战斗（玩家手册 2024「水下战斗」）', () => {
  it('远程超过常规射程 → 自动失手', () => {
    expect(underwaterRangedAutoMiss({ distanceFt: 100, normalFt: 80 })).toBe(true);
    expect(underwaterRangedAutoMiss({ distanceFt: 80, normalFt: 80 })).toBe(false);
    expect(underwaterRangedAutoMiss({ distanceFt: 30, normalFt: 80 })).toBe(false);
  });

  it('无游泳速度且非穿刺近战 → 劣势；有游泳速度或穿刺 → 正常', () => {
    expect(underwaterMeleeDisadvantage({ hasSwimSpeed: false, piercing: false })).toBe(true);
    expect(underwaterMeleeDisadvantage({ hasSwimSpeed: true, piercing: false })).toBe(false);
    expect(underwaterMeleeDisadvantage({ hasSwimSpeed: false, piercing: true })).toBe(false);
  });
});

describe('骑乘战斗（玩家手册 2024「骑乘战斗」）', () => {
  it('上下坐骑消耗速度的一半（向下取整）', () => {
    expect(mountCostFt(30)).toBe(15);
    expect(mountCostFt(25)).toBe(12);
    expect(mountCostFt(0)).toBe(0);
  });

  it('受控坐骑只能用疾走 / 撤离 / 回避', () => {
    expect([...MOUNT_ACTIONS]).toEqual(['dash', 'disengage', 'dodge']);
  });
});

describe('突袭（2024 口径：先攻劣势，不是跳过回合）', () => {
  it('被突袭 → 先攻劣势', () => {
    expect(surpriseInitiativeMode(true)).toBe('disadvantage');
    expect(surpriseInitiativeMode(false)).toBe('normal');
  });

  it('隐形 → 先攻优势；失能 → 先攻劣势；两者抵消为普通', () => {
    expect(initiativeModeFor({ invisible: true })).toBe('advantage');
    expect(initiativeModeFor({ incapacitated: true })).toBe('disadvantage');
    expect(initiativeModeFor({ surprised: true })).toBe('disadvantage');
    expect(initiativeModeFor({ invisible: true, incapacitated: true })).toBe('normal');
    expect(initiativeModeFor({})).toBe('normal');
  });
});

describe('陷阱（城主指南 2024「陷阱」建造表）', () => {
  it('等级分段：1-4 / 5-10 / 11-16 / 17-20', () => {
    expect(trapBandForLevel(1)).toBe('1-4');
    expect(trapBandForLevel(4)).toBe('1-4');
    expect(trapBandForLevel(5)).toBe('5-10');
    expect(trapBandForLevel(10)).toBe('5-10');
    expect(trapBandForLevel(11)).toBe('11-16');
    expect(trapBandForLevel(16)).toBe('11-16');
    expect(trapBandForLevel(17)).toBe('17-20');
    expect(trapBandForLevel(20)).toBe('17-20');
    // 越界夹紧
    expect(trapBandForLevel(0)).toBe('1-4');
    expect(trapBandForLevel(99)).toBe('17-20');
  });

  it('妨碍陷阱攻击加值恒为 +4，致死为 +8', () => {
    for (const band of ['1-4', '5-10', '11-16', '17-20'] as const) {
      expect(trapProfile('nuisance', band).attackBonus).toBe(4);
      expect(trapProfile('deadly', band).attackBonus).toBe(8);
    }
  });

  it('伤害随等级段递增：妨碍 1d10 / 2d10 / 4d10 / 10d10', () => {
    expect(trapProfile('nuisance', '1-4').damageExpr).toBe('1d10');
    expect(trapProfile('nuisance', '5-10').damageExpr).toBe('2d10');
    expect(trapProfile('nuisance', '11-16').damageExpr).toBe('4d10');
    expect(trapProfile('nuisance', '17-20').damageExpr).toBe('10d10');
  });

  it('致命陷阱伤害：2d10 / 4d10 / 10d10 / 18d10', () => {
    expect(trapProfile('deadly', '1-4').damageExpr).toBe('2d10');
    expect(trapProfile('deadly', '5-10').damageExpr).toBe('4d10');
    expect(trapProfile('deadly', '11-16').damageExpr).toBe('10d10');
    expect(trapProfile('deadly', '17-20').damageExpr).toBe('18d10');
  });

  it('推荐值：DC 取该段中值（1-4 妨碍 = (10+12)/2 = 11）', () => {
    expect(recommendTrap('nuisance', 1).saveDc).toBe(11);
    expect(recommendTrap('deadly', 1).saveDc).toBe(14);
    expect(recommendTrap('deadly', 17).saveDc).toBe(20);
  });

  it('推荐值带上等级段与均值伤害', () => {
    const rec = recommendTrap('deadly', 7);
    expect(rec.band).toBe('5-10');
    expect(rec.averageDamage).toBe(22);
    expect(rec.damageExpr).toBe('4d10');
  });
});
