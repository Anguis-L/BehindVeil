import { describe, expect, it } from 'vitest';
import { CONDITION_IDS, CONDITION_LABELS } from '@behindveil/shared';
import type { Condition } from '@behindveil/shared';
import {
  CONDITION_OPTIONS,
  conditionLabelOf,
  conditionToSubmit,
  conditionsToSubmit,
  toConditionRow,
} from './stateboard-edit.js';

/**
 * 状态行归一化（T-M21-09）。
 *
 * 这层错了的后果很隐蔽：`id` 没写进去 → 规则侧当自由文本、整套状态机制静默失效；
 * `id: ''` 写进去 → zod enum 直接拒掉整次保存。所以逐条钉住键的取舍。
 */

describe('CONDITION_OPTIONS', () => {
  it('15 种状态全部来自共享契约，中文名一致', () => {
    expect(CONDITION_OPTIONS).toHaveLength(15);
    expect(CONDITION_OPTIONS.map((o) => o.id)).toEqual([...CONDITION_IDS]);
    for (const opt of CONDITION_OPTIONS) expect(opt.label).toBe(CONDITION_LABELS[opt.id]);
  });

  it('包含失能与力竭这类会参与机制计算的关键状态', () => {
    const ids = CONDITION_OPTIONS.map((o) => o.id);
    expect(ids).toContain('incapacitated');
    expect(ids).toContain('exhaustion');
    expect(ids).toContain('prone');
  });
});

describe('toConditionRow', () => {
  it('落库条件转草稿：id 有则保留，无则空串', () => {
    const row = toConditionRow({ label: '中毒', id: 'poisoned', note: '每回合 1d4' });
    expect(row).toEqual({ label: '中毒', id: 'poisoned', note: '每回合 1d4' });
    expect(toConditionRow({ label: '浑身是泥' }).id).toBe('');
  });

  it('数字字段原样带到草稿', () => {
    const row = toConditionRow({ label: '力竭', id: 'exhaustion', rounds: 3, level: 2 });
    expect(row.rounds).toBe(3);
    expect(row.level).toBe(2);
  });
});

describe('conditionToSubmit：id 的取舍', () => {
  it('{label,id} 保留 id', () => {
    expect(conditionToSubmit({ label: '中毒', id: 'poisoned' })).toEqual({
      label: '中毒',
      id: 'poisoned',
    });
  });

  it('无 id 的自由文本不产生 id 键', () => {
    const out = conditionToSubmit({ label: '浑身是泥' });
    expect(out).toEqual({ label: '浑身是泥' });
    expect(out !== null && 'id' in out).toBe(false);
  });

  it("id 为空串时不产生 id 键（写 id:'' 会被 zod 拒）", () => {
    const out = conditionToSubmit({ label: '浑身是泥', id: '' });
    expect(out !== null && 'id' in out).toBe(false);
  });

  it('label 去空白后为空的行被丢弃', () => {
    expect(conditionToSubmit({ label: '   ', id: 'prone' })).toBeNull();
    expect(conditionToSubmit({ label: '' })).toBeNull();
  });
});

describe('conditionToSubmit：rounds 的取舍', () => {
  it('空串不写 rounds', () => {
    const out = conditionToSubmit({ label: '中毒', id: 'poisoned', rounds: '' });
    expect(out !== null && 'rounds' in out).toBe(false);
  });

  it('0 要写（0 回合不等于不填）', () => {
    const out = conditionToSubmit({ label: '中毒', id: 'poisoned', rounds: 0 });
    expect(out?.rounds).toBe(0);
  });

  it('字符串数字也能解析，并钳到 0–99', () => {
    expect(conditionToSubmit({ label: '中毒', id: 'poisoned', rounds: '5' })?.rounds).toBe(5);
    expect(conditionToSubmit({ label: '中毒', id: 'poisoned', rounds: 999 })?.rounds).toBe(99);
    expect(conditionToSubmit({ label: '中毒', id: 'poisoned', rounds: -3 })?.rounds).toBe(0);
  });
});

describe('conditionToSubmit：level 只在 exhaustion 保留', () => {
  it('exhaustion 保留 level 并钳到 1–6', () => {
    expect(conditionToSubmit({ label: '力竭', id: 'exhaustion', level: 2 })?.level).toBe(2);
    expect(conditionToSubmit({ label: '力竭', id: 'exhaustion', level: 9 })?.level).toBe(6);
    expect(conditionToSubmit({ label: '力竭', id: 'exhaustion', level: 0 })?.level).toBe(1);
  });

  it('exhaustion 且 level 空串时不写 level', () => {
    const out = conditionToSubmit({ label: '力竭', id: 'exhaustion', level: '' });
    expect(out !== null && 'level' in out).toBe(false);
  });

  it('其它状态即使填了 level 也丢弃', () => {
    const out = conditionToSubmit({ label: '中毒', id: 'poisoned', level: 3 });
    expect(out !== null && 'level' in out).toBe(false);
  });

  it('自由文本（无 id）填了 level 也丢弃', () => {
    const out = conditionToSubmit({ label: '怪状态', id: '', level: 3 });
    expect(out !== null && 'level' in out).toBe(false);
  });
});

describe('conditionToSubmit：其它可选文本', () => {
  it('note/expiresHint/sourceTokenId 去空白后为空则不写', () => {
    const out = conditionToSubmit({
      label: '魅惑',
      id: 'charmed',
      note: '  ',
      expiresHint: '',
      sourceTokenId: '   ',
    });
    expect(out).toEqual({ label: '魅惑', id: 'charmed' });
  });

  it('有内容则原样（去首尾空白）写入', () => {
    const out = conditionToSubmit({
      label: '魅惑',
      id: 'charmed',
      note: ' 被蛊惑 ',
      expiresHint: ' 下回合结束 ',
      sourceTokenId: ' mon:goblin-1 ',
    });
    expect(out).toEqual({
      label: '魅惑',
      id: 'charmed',
      note: '被蛊惑',
      expiresHint: '下回合结束',
      sourceTokenId: 'mon:goblin-1',
    });
  });
});

describe('conditionsToSubmit', () => {
  it('逐行归一化并过滤空 label 行，保持顺序', () => {
    const rows = [
      { label: '中毒', id: 'poisoned' as const },
      { label: '' },
      { label: '倒地', id: 'prone' as const, rounds: '' as const },
    ];
    expect(conditionsToSubmit(rows)).toEqual([
      { label: '中毒', id: 'poisoned' },
      { label: '倒地', id: 'prone' },
    ]);
  });

  it('产出对象能通过 Condition 的字段约束（引用赋值不报错）', () => {
    const out: Condition[] = conditionsToSubmit([{ label: '昏迷', id: 'unconscious' }]);
    expect(out[0]?.id).toBe('unconscious');
  });
});

describe('conditionLabelOf', () => {
  it('按 id 取中文名；空串返回空串', () => {
    expect(conditionLabelOf('poisoned')).toBe('中毒');
    expect(conditionLabelOf('exhaustion')).toBe('力竭');
    expect(conditionLabelOf('')).toBe('');
  });
});
