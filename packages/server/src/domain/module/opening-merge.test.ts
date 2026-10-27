import { describe, expect, it } from 'vitest';
import type { CharacterCardV3 } from '@behindveil/shared';
import { withInitOpening } from './library.js';

/**
 * `init-state.opening` → `narrative.opening` 的兼容合并（M14 / 决议 4）。
 *
 * 教训（E-12）：模组作者写了 init-state.opening，但管线从未消费过它。
 * 装载时把旧字段并进新位置，让存量模组开场引导立刻生效，且不覆盖作者显式写的新值。
 */

function cardWith(narrative?: unknown): CharacterCardV3 {
  return {
    spec: 'chara_card_v3',
    data: {
      name: '守秘人',
      description: '你是守秘人。',
      scenario: '',
      first_mes: '',
      mes_example: '',
      extensions: {
        aidle: {
          rulebook: 'dnd5e',
          ...(narrative === undefined ? {} : { narrative }),
        },
      },
    },
  } as CharacterCardV3;
}

const baseNarrative = {
  duties: [],
  acts: [],
  beats: [],
  opening: '',
} as unknown as Record<string, unknown>;

describe('withInitOpening', () => {
  it('卡里没有 narrative → 原样返回（不凭空造字段）', () => {
    const card = cardWith(undefined);
    const out = withInitOpening(card, '从高路开始。');
    expect(out).toBe(card);
    expect(out.data.extensions.aidle?.narrative).toBeUndefined();
  });

  it('narrative.opening 为空 → 用 init-state.opening 填上', () => {
    const card = cardWith({ ...baseNarrative });
    const out = withInitOpening(card, '从高路开始，先看到两匹死马。');
    expect(out.data.extensions.aidle?.narrative?.opening).toBe('从高路开始，先看到两匹死马。');
  });

  it('narrative.opening 已写 → 不覆盖作者显式值', () => {
    const card = cardWith({ ...baseNarrative, opening: '新写法的开场。' });
    const out = withInitOpening(card, '旧字段的开场。');
    expect(out.data.extensions.aidle?.narrative?.opening).toBe('新写法的开场。');
  });

  it('init-state.opening 为空 → 不动', () => {
    const card = cardWith({ ...baseNarrative });
    const out = withInitOpening(card, '   ');
    expect(out.data.extensions.aidle?.narrative?.opening).toBe('');
  });

  it('合并时不丢 narrative 的其他字段', () => {
    const card = cardWith({
      ...baseNarrative,
      duties: ['每幕推进一个节点'],
      acts: [{ id: 'a1', title: 'A', goal: 'g' }],
    });
    const out = withInitOpening(card, '开场。');
    const n = out.data.extensions.aidle?.narrative;
    expect(n?.duties).toEqual(['每幕推进一个节点']);
    expect(n?.acts).toHaveLength(1);
    expect(n?.opening).toBe('开场。');
  });

  it('不改动原对象（纯函数，避免装载期副作用）', () => {
    const card = cardWith({ ...baseNarrative });
    withInitOpening(card, '开场。');
    expect(card.data.extensions.aidle?.narrative?.opening).toBe('');
  });
});
