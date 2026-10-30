import { describe, expect, it } from 'vitest';
import {
  ACTION_KINDS,
  ACTION_SPECS,
  TurnSlotsSchema,
  actionLabel,
  availableActionKinds,
  emptyTurnSlots,
} from './combat-actions.js';

describe('标准动作清单（玩家手册 2024「动作」）', () => {
  it('12 个标准动作 + 擒抱/推撞都在', () => {
    for (const kind of [
      'attack',
      'dash',
      'disengage',
      'dodge',
      'help',
      'hide',
      'influence',
      'magic',
      'ready',
      'search',
      'study',
      'utilize',
      'grapple',
      'shove',
    ] as const) {
      expect(ACTION_KINDS).toContain(kind);
    }
  });

  it('每个动作都有标签与效果说明', () => {
    for (const kind of ACTION_KINDS) {
      expect(ACTION_SPECS[kind].label.length).toBeGreaterThan(0);
      expect(ACTION_SPECS[kind].effect.length).toBeGreaterThan(0);
      expect(actionLabel(kind)).toBe(ACTION_SPECS[kind].label);
    }
  });

  it('疾走 / 撤离 / 回避的动作效果与规则书口径一致（关键词在）', () => {
    expect(ACTION_SPECS.dash.effect).toContain('移动力');
    expect(ACTION_SPECS.disengage.effect).toContain('借机攻击');
    expect(ACTION_SPECS.dodge.effect).toContain('劣势');
  });
});

describe('回合资源槽（TurnSlots）', () => {
  it('空槽：全都没用过', () => {
    const slots = emptyTurnSlots();
    expect(slots).toEqual({
      actionUsed: false,
      bonusUsed: false,
      reactionUsed: false,
      dashBonusFt: 0,
      disengaged: false,
      dodging: false,
      // M24：本回合已消耗的法术位环阶，0 = 没耗过（戏法与仪式不写这个槽）
      spellSlotUsed: 0,
    });
  });

  it('Schema 解析缺省对象 → 全部默认为空', () => {
    const parsed = TurnSlotsSchema.parse({});
    expect(parsed.actionUsed).toBe(false);
    expect(parsed.dashBonusFt).toBe(0);
  });

  it('用法术动作后，动作类都不可用，附赠动作仍可用', () => {
    const slots = { ...emptyTurnSlots(), actionUsed: true };
    const avail = availableActionKinds(slots);
    expect(avail).not.toContain('attack');
    expect(avail).not.toContain('dash');
    expect(avail).not.toContain('dodge');
  });

  it('动作没用过时，全部动作都可用', () => {
    const avail = availableActionKinds(emptyTurnSlots());
    expect(avail).toContain('attack');
    expect(avail).toContain('dash');
    expect(avail).toHaveLength(ACTION_KINDS.length);
  });

  it('反应是独立槽，不影响「还剩哪些动作」', () => {
    const slots = { ...emptyTurnSlots(), reactionUsed: true };
    expect(availableActionKinds(slots)).toHaveLength(ACTION_KINDS.length);
  });
});
