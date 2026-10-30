import { describe, expect, it } from 'vitest';
import type { TokenState } from '@behindveil/shared';
import { ACTION_KINDS, ACTION_SPECS, emptyTurnSlots } from '@behindveil/shared';
import { resetTokenTurn, slotsOf, spendTokenAction, spendTokenReaction } from './action-economy.js';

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

  it('附赠槽与动作槽独立：动作消耗不占用附赠槽（预置 bonusUsed 仍可照常出手）', () => {
    // shared 的 ACTION_SPECS 当前 14 项全部 cost:'action'，没有附赠动作类；
    // 「附赠动作只能用一次」这条语义随之没有可触发的入口（见下方专段说明）。
    // 这里钉住可验证的一半：动作消耗不碰 bonusUsed，反之预置 bonusUsed 也不挡动作。
    const withBonusUsed = token({ slots: { ...emptyTurnSlots(), bonusUsed: true } });
    const r = spendTokenAction(withBonusUsed, 'attack');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.slots.actionUsed).toBe(true);
    expect(r.slots.bonusUsed).toBe(true);
  });
});

describe('spendTokenReaction（T-M20-03 迁自 turn.test.ts 的 spendReaction）', () => {
  it('首次可用：reactionUsed 置 true，并回传令牌与槽', () => {
    const r = spendTokenReaction(token());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.slots.reactionUsed).toBe(true);
    expect(r.token.slots?.reactionUsed).toBe(true);
    expect(r.note).toBe('反应已消耗');
  });

  it('第二次被拒：reason=no-reaction（每轮一次）', () => {
    const first = spendTokenReaction(token());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = spendTokenReaction(first.token);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe('no-reaction');
    expect(second.message).toContain('反应已经用过');
  });

  it('失能不能用反应（与 spendTokenAction 同一口径，先判失能）', () => {
    const r = spendTokenReaction(token(), [{ id: 'incapacitated', label: '失能' }]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('incapacitated');
  });

  it('麻痹派生的失能同样不能用反应（不只看自身 id）', () => {
    const r = spendTokenReaction(token(), [{ id: 'paralyzed', label: '麻痹' }]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('incapacitated');
  });

  it('老令牌没有 slots 字段 → 视为反应还没用过（首次调用成功）', () => {
    const legacy = token();
    expect(legacy.slots).toBeUndefined();
    const r = spendTokenReaction(legacy);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.slots.reactionUsed).toBe(true);
  });

  it('不改 actionUsed / bonusUsed / dodging 等其它槽（反应是独立槽）', () => {
    const dirty = token({
      slots: { ...emptyTurnSlots(), dodging: true, dashBonusFt: 30 },
    });
    const r = spendTokenReaction(dirty);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.slots.actionUsed).toBe(false);
    expect(r.slots.bonusUsed).toBe(false);
    expect(r.slots.dodging).toBe(true);
    expect(r.slots.dashBonusFt).toBe(30);
  });
});

describe('附赠动作槽（M24：附赠动作施法）', () => {
  it('动作表里只有附赠施法一项是附赠动作类，其余仍是动作类', () => {
    // 2026-10-31（M24）之前这张表全是动作类，注释写的是「待将来由职业/特性供应
    // 附赠动作时再补该分支的用例」——附赠动作施法（35 条法术）正是那个将来。
    const bonusKinds = ACTION_KINDS.filter((k) => ACTION_SPECS[k].cost === 'bonus');
    expect(bonusKinds).toEqual(['cast-bonus']);
    for (const kind of ACTION_KINDS) {
      if (kind === 'cast-bonus') continue;
      expect(ACTION_SPECS[kind].cost).toBe('action');
    }
  });

  it('附赠施法消耗附赠动作槽，不占动作槽', () => {
    const result = spendTokenAction(token({}), 'cast-bonus');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.slots.bonusUsed).toBe(true);
    // 关键：动作槽必须没被动过——把附赠动作法术归错槽正是这条要防的 bug
    expect(result.slots.actionUsed).toBe(false);
  });

  it('附赠动作用过之后再附赠施法被拒', () => {
    const result = spendTokenAction(
      token({ slots: { ...emptyTurnSlots(), bonusUsed: true } }),
      'cast-bonus',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('no-bonus-action');
  });

  it('动作用掉不影响附赠施法（两个槽独立）', () => {
    const result = spendTokenAction(
      token({ slots: { ...emptyTurnSlots(), actionUsed: true } }),
      'cast-bonus',
    );
    expect(result.ok).toBe(true);
  });

  it('失能时附赠施法也被拒（与动作同一口径）', () => {
    const result = spendTokenAction(token({}), 'cast-bonus', [{ id: 'stunned', label: '震慑' }]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('incapacitated');
  });
});

describe('resetTokenTurn', () => {
  it('清空已移动量与全部动作槽（含反应、附赠、疾走、撤离、回避）', () => {
    const dirty = token({
      movedFt: 25,
      slots: {
        ...emptyTurnSlots(),
        actionUsed: true,
        bonusUsed: true,
        reactionUsed: true,
        dashBonusFt: 30,
        disengaged: true,
        dodging: true,
      },
    });
    const clean = resetTokenTurn(dirty);
    expect(clean.movedFt).toBe(0);
    expect(clean.slots).toEqual(emptyTurnSlots());
  });
});
