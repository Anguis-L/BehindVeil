import { describe, expect, it } from 'vitest';
import { emptyDeathSaveState } from '@behindveil/shared';
import {
  damageWhileDying,
  healResetsDeathSaves,
  isMassiveDamage,
  resolveDeathSave,
  stabilize,
  stabilizeSucceeds,
  stableRecovery,
  STABILIZE_DC,
} from './death.js';

/**
 * 死亡与濒死（M19 续作）。
 *
 * 依据 5e 2024「生命值降至 0 点」。这块错了玩家会「莫名死掉」或「永远不死」，
 * 所以每条分支都钉住：nat1 双失败、nat20 回血、昏迷中受伤、过量伤害即死。
 */

describe('resolveDeathSave（死亡豁免）', () => {
  it('10 及以上算成功', () => {
    const r = resolveDeathSave(emptyDeathSaveState(), 10);
    expect(r.kind).toBe('success');
    expect(r.state.successes).toBe(1);
  });

  it('9 及以下算失败', () => {
    const r = resolveDeathSave(emptyDeathSaveState(), 9);
    expect(r.kind).toBe('failure');
    expect(r.state.failures).toBe(1);
  });

  it('掷出 1 记两次失败', () => {
    const r = resolveDeathSave(emptyDeathSaveState(), 1);
    expect(r.state.failures).toBe(2);
    expect(r.note).toContain('两次');
  });

  it('掷出 20 恢复 1 点并清零', () => {
    const r = resolveDeathSave({ successes: 2, failures: 2, stable: false, dead: false }, 20);
    expect(r.kind).toBe('revive');
    expect(r.state).toEqual(emptyDeathSaveState());
  });

  it('三次成功 → 伤势稳定', () => {
    const r = resolveDeathSave({ successes: 2, failures: 0, stable: false, dead: false }, 15);
    expect(r.kind).toBe('stable');
    expect(r.state.stable).toBe(true);
  });

  it('三次失败 → 死亡', () => {
    const r = resolveDeathSave({ successes: 0, failures: 2, stable: false, dead: false }, 5);
    expect(r.kind).toBe('dead');
    expect(r.state.dead).toBe(true);
  });

  it('nat1 在两次失败时直接致死', () => {
    const r = resolveDeathSave({ successes: 1, failures: 1, stable: false, dead: false }, 1);
    expect(r.kind).toBe('dead');
  });

  it('已死亡不再结算', () => {
    const dead = { successes: 0, failures: 3, stable: false, dead: true };
    expect(resolveDeathSave(dead, 20).kind).toBe('dead');
  });

  it('已稳定不再需要掷', () => {
    const stable = { successes: 3, failures: 0, stable: true, dead: false };
    expect(resolveDeathSave(stable, 5).kind).toBe('stable');
  });

  it('计数不会超过 3', () => {
    const r = resolveDeathSave({ successes: 3, failures: 0, stable: false, dead: false }, 18);
    expect(r.state.successes).toBeLessThanOrEqual(3);
  });
});

describe('damageWhileDying（昏迷中受伤）', () => {
  it('一次失败', () => {
    const r = damageWhileDying(emptyDeathSaveState(), 3, { hpMax: 28 });
    expect(r.kind).toBe('failure');
    expect(r.state.failures).toBe(1);
  });

  it('重击记两次失败', () => {
    const r = damageWhileDying(emptyDeathSaveState(), 3, { hpMax: 28, critical: true });
    expect(r.state.failures).toBe(2);
  });

  it('伤害 ≥ 生命值上限 → 直接死亡', () => {
    const r = damageWhileDying(emptyDeathSaveState(), 30, { hpMax: 28 });
    expect(r.kind).toBe('dead');
    expect(r.state.dead).toBe(true);
  });

  it('受伤会让「稳定」失效并重新计数', () => {
    const stable = { successes: 3, failures: 0, stable: true, dead: false };
    const r = damageWhileDying(stable, 2, { hpMax: 28 });
    expect(r.state.stable).toBe(false);
    expect(r.state.failures).toBe(1);
  });

  it('累积到三次失败死亡', () => {
    const r = damageWhileDying({ successes: 0, failures: 2, stable: false, dead: false }, 2, {
      hpMax: 28,
    });
    expect(r.kind).toBe('dead');
  });
});

describe('isMassiveDamage（过量伤害即死）', () => {
  it('余量等于生命值上限 → 即死', () => {
    expect(isMassiveDamage({ hpBefore: 6, hpMax: 12, damage: 18 })).toBe(true);
  });

  it('余量小于上限 → 不即死', () => {
    expect(isMassiveDamage({ hpBefore: 6, hpMax: 12, damage: 17 })).toBe(false);
  });

  it('伤害不足打到 0 → 不即死', () => {
    expect(isMassiveDamage({ hpBefore: 20, hpMax: 12, damage: 5 })).toBe(false);
  });
});

describe('healResetsDeathSaves', () => {
  it('治疗清零所有计数', () => {
    expect(healResetsDeathSaves()).toEqual(emptyDeathSaveState());
  });
});

describe('伤势稳定（协助急救）', () => {
  it('DC 是 10', () => {
    expect(STABILIZE_DC).toBe(10);
  });

  it('医药检定 10 及以上成功', () => {
    expect(stabilizeSucceeds(10)).toBe(true);
    expect(stabilizeSucceeds(15)).toBe(true);
  });

  it('9 及以下失败', () => {
    expect(stabilizeSucceeds(9)).toBe(false);
  });

  it('稳定后标记 stable，计数保留', () => {
    const s = stabilize({ successes: 1, failures: 2, stable: false, dead: false });
    expect(s.stable).toBe(true);
    expect(s.failures).toBe(2);
  });

  it('已死亡不能靠急救稳定', () => {
    const dead = { successes: 0, failures: 3, stable: false, dead: true };
    expect(stabilize(dead).dead).toBe(true);
    expect(stabilize(dead).stable).toBe(false);
  });

  it('稳定后 1d4 小时恢复 1 点（小时数夹在 1–4）', () => {
    expect(stableRecovery(3)).toEqual({ recovered: true, hours: 3 });
    expect(stableRecovery(0).hours).toBe(1);
    expect(stableRecovery(9).hours).toBe(4);
  });
});
