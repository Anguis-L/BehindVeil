import { describe, expect, it } from 'vitest';
import type { ConditionState, TokenState } from '@behindveil/shared';
import {
  beginConcentration,
  breaksPrevious,
  canConcentrate,
  concentrationOf,
  concentrationSaveDc,
  dropConcentrationIfUnfit,
  endConcentration,
  isConcentrating,
  resolveConcentrationDamage,
  tickConcentration,
} from './concentration.js';

/**
 * 专注管理（M24）。
 *
 * 规则书三条打断（`术语汇编/其他术语.htm` 完整穷举）逐条钉：
 * 1. 开另一道专注 → 失去原专注（同时只能一个）
 * 2. 受伤 → 体质豁免 DC = max(10, floor(伤害/2))，上限 30
 * 3. 失能或死亡 → 立即终止
 */

const token = (): TokenState => ({
  id: 'pc:m1',
  cell: { col: 0, row: 0 },
  size: 1,
  speedFt: 30,
  movedFt: 0,
});

describe('专注的读写', () => {
  it('未专注时读回 undefined（老令牌向后兼容）', () => {
    expect(concentrationOf(token())).toBeUndefined();
    expect(isConcentrating(token())).toBe(false);
  });

  it('建立专注记在令牌上，含法术名与环阶', () => {
    const t = beginConcentration(token(), { id: 'bless', name: '祝福术' }, 1);
    const c = concentrationOf(t);
    expect(c).toEqual({ spellId: 'bless', spellName: '祝福术', castLevel: 1 });
    expect(isConcentrating(t)).toBe(true);
  });

  it('带时长的专注记 rounds', () => {
    const t = beginConcentration(token(), { id: 'hex', name: '脆弱诅咒' }, 1, 10);
    expect(concentrationOf(t)?.rounds).toBe(10);
  });

  it('终止专注后令牌回到没有该字段的状态（不留空对象）', () => {
    const t = beginConcentration(token(), { id: 'bless', name: '祝福术' }, 1);
    const ended = endConcentration(t);
    expect(concentrationOf(ended)).toBeUndefined();
    // 不该残留 concentration: undefined 这类键
    expect(Object.prototype.hasOwnProperty.call(ended, 'concentration')).toBe(false);
  });

  it('未在专注时终止是幂等的', () => {
    const t = token();
    expect(endConcentration(t)).toEqual(t);
  });

  it('换专注前能读到旧专注（供网关掷骰前提示）', () => {
    const t = beginConcentration(token(), { id: 'bless', name: '祝福术' }, 1);
    expect(breaksPrevious(t)?.spellName).toBe('祝福术');
    expect(breaksPrevious(token())).toBeUndefined();
  });
});

describe('专注豁免 DC', () => {
  it('照规则书公式 max(10, 伤害一半)，上限 30', () => {
    expect(concentrationSaveDc(1)).toBe(10);
    expect(concentrationSaveDc(20)).toBe(10);
    expect(concentrationSaveDc(30)).toBe(15);
    expect(concentrationSaveDc(60)).toBe(30);
    expect(concentrationSaveDc(200)).toBe(30);
  });
});

describe('受伤维持专注', () => {
  it('未专注时返回 undefined（没有豁免要掷）', () => {
    expect(resolveConcentrationDamage(token(), 10, false)).toBeUndefined();
  });

  it('豁免成功 → 专注维持，令牌不变', () => {
    const t = beginConcentration(token(), { id: 'bless', name: '祝福术' }, 1);
    const r = resolveConcentrationDamage(t, 22, true, 12);
    expect(r).toBeDefined();
    expect(r!.check.maintained).toBe(true);
    expect(r!.check.dc).toBe(11);
    expect(r!.check.note).toContain('专注维持');
    expect(concentrationOf(r!.token)?.spellId).toBe('bless');
  });

  it('豁免失败 → 专注终止', () => {
    const t = beginConcentration(token(), { id: 'bless', name: '祝福术' }, 1);
    const r = resolveConcentrationDamage(t, 22, false, 8);
    expect(r!.check.maintained).toBe(false);
    expect(r!.check.note).toContain('专注被打断');
    expect(concentrationOf(r!.token)).toBeUndefined();
  });

  it('小伤害的 DC 仍是 10（不是 0）', () => {
    const t = beginConcentration(token(), { id: 'bless', name: '祝福术' }, 1);
    const r = resolveConcentrationDamage(t, 3, false);
    expect(r!.check.dc).toBe(10);
    expect(r!.check.note).not.toContain('undefined');
  });
});

describe('失能或死亡立即终止专注', () => {
  it('失能 → 专注终止并报告被终止的是什么', () => {
    const t = beginConcentration(token(), { id: 'bless', name: '祝福术' }, 1);
    const r = dropConcentrationIfUnfit(t, true);
    expect(r.ended?.spellName).toBe('祝福术');
    expect(concentrationOf(r.token)).toBeUndefined();
  });

  it('未失能 → 不动', () => {
    const t = beginConcentration(token(), { id: 'bless', name: '祝福术' }, 1);
    const r = dropConcentrationIfUnfit(t, false);
    expect(r.ended).toBeUndefined();
    expect(concentrationOf(r.token)?.spellId).toBe('bless');
  });

  it('未专注时失能也不报错', () => {
    const r = dropConcentrationIfUnfit(token(), true);
    expect(r.ended).toBeUndefined();
  });
});

describe('回合推进递减专注轮数', () => {
  it('有 rounds 时递减', () => {
    const t = beginConcentration(token(), { id: 'hex', name: '脆弱诅咒' }, 1, 3);
    const r = tickConcentration(t);
    expect(concentrationOf(r.token)?.rounds).toBe(2);
    expect(r.expired).toBeUndefined();
  });

  it('到 0 时终止并报告', () => {
    const t = beginConcentration(token(), { id: 'hex', name: '脆弱诅咒' }, 1, 1);
    const r = tickConcentration(t);
    expect(r.expired?.spellName).toBe('脆弱诅咒');
    expect(concentrationOf(r.token)).toBeUndefined();
  });

  it('没有 rounds（「直至被解除」）永不自动到期', () => {
    const t = beginConcentration(token(), { id: 'bless', name: '祝福术' }, 1);
    const r = tickConcentration(t);
    expect(r.expired).toBeUndefined();
    expect(concentrationOf(r.token)?.spellId).toBe('bless');
  });

  it('未专注时递减是空操作', () => {
    const r = tickConcentration(token());
    expect(r.expired).toBeUndefined();
  });
});

describe('canConcentrate', () => {
  const withCondition = (id: ConditionState['id']): ConditionState[] => [{ id, label: String(id) }];

  it('无状态时可以', () => {
    expect(canConcentrate([]).ok).toBe(true);
  });

  it('失能及其派生状态不能专注', () => {
    for (const id of [
      'incapacitated',
      'paralyzed',
      'stunned',
      'petrified',
      'unconscious',
    ] as const) {
      const r = canConcentrate(withCondition(id));
      expect(r.ok).toBe(false);
      expect(r.reason).toContain('失能');
    }
  });

  it('不相关状态（如中毒、倒地）不影响专注', () => {
    expect(canConcentrate(withCondition('poisoned')).ok).toBe(true);
    expect(canConcentrate(withCondition('prone')).ok).toBe(true);
  });

  it('只有 label 没有 id 的自由文本状态不参与判定', () => {
    expect(canConcentrate([{ label: '浑身是泥' }]).ok).toBe(true);
  });
});
