import { describe, expect, it } from 'vitest';
import type { TokenState } from '@behindveil/shared';
import { emptyTurnSlots } from '@behindveil/shared';
import { resetTokenTurn, slotsOf, spendTokenAction } from './action-economy.js';

const token = (over: Partial<TokenState> = {}): TokenState => ({
  id: 'pc:m1',
  cell: { col: 0, row: 0 },
  size: 1,
  speedFt: 30,
  movedFt: 0,
  ...over,
});

describe('slotsOf', () => {
  it('没有 slots 的旧令牌按全新回合处理', () => {
    expect(slotsOf(token())).toEqual(emptyTurnSlots());
  });

  it('已有 slots 原样返回', () => {
    const slots = { ...emptyTurnSlots(), actionUsed: true };
    expect(slotsOf(token({ slots }))).toEqual(slots);
  });
});

describe('spendTokenAction', () => {
  it('用一次攻击后动作被占用，再来一次被拒', () => {
    const first = spendTokenAction(token(), 'attack');
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.slots.actionUsed).toBe(true);

    const second = spendTokenAction(first.token, 'attack');
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe('no-action');
    expect(second.message).toContain('动作已经用过');
  });

  it('疾走给额外移动力 = 速度（规则书：额外移动力量等于速度）', () => {
    const r = spendTokenAction(token({ speedFt: 30 }), 'dash');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.slots.dashBonusFt).toBe(30);
  });

  it('疾走按当前速度给（速度 25 → 25 尺）', () => {
    const r = spendTokenAction(token({ speedFt: 25 }), 'dash');
    expect(r.ok && r.slots.dashBonusFt).toBe(25);
  });

  it('撤离置 disengaged（本次移动不引发借机攻击）', () => {
    const r = spendTokenAction(token(), 'disengage');
    expect(r.ok && r.slots.disengaged).toBe(true);
  });

  it('回避置 dodging', () => {
    const r = spendTokenAction(token(), 'dodge');
    expect(r.ok && r.slots.dodging).toBe(true);
  });

  it('失能状态下任何动作都被拒（规则书：失能不能执行动作/附赠/反应）', () => {
    const r = spendTokenAction(token(), 'dodge', [{ id: 'stunned', label: '震慑' }]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('incapacitated');
  });

  it('麻痹派生的失能同样被拒（派生状态而不是只看自身）', () => {
    const r = spendTokenAction(token(), 'attack', [{ id: 'paralyzed', label: '麻痹' }]);
    expect(r.ok).toBe(false);
  });

  it('自由文本状态（没有 id）不影响机制', () => {
    const r = spendTokenAction(token(), 'attack', [{ label: '浑身是泥' }]);
    expect(r.ok).toBe(true);
  });

  it('未知动作被拒', () => {
    const r = spendTokenAction(token(), 'fly-to-moon');
    expect(r.ok).toBe(false);
  });

  it('动作与附赠动作是两个槽，互不影响', () => {
    const a = spendTokenAction(token(), 'attack');
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    const b = spendTokenAction(a.token, 'help');
    // help 是动作类 → 被拒
    expect(b.ok).toBe(false);
  });
});

describe('resetTokenTurn', () => {
  it('清空已移动量与所有动作槽', () => {
    const dirty = token({
      movedFt: 25,
      slots: { ...emptyTurnSlots(), actionUsed: true, reactionUsed: true, dashBonusFt: 30 },
    });
    const clean = resetTokenTurn(dirty);
    expect(clean.movedFt).toBe(0);
    expect(clean.slots).toEqual(emptyTurnSlots());
  });
});
