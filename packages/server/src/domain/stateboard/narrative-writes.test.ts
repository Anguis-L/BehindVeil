import { describe, expect, it } from 'vitest';
import type { StateBoard } from '@behindveil/shared';
import { FACTS_MAX_ENTRIES, narrativePatch } from './engine-writes.js';

/**
 * 叙事状态补丁（M14 / T-M14-05）。
 *
 * 三条落地规则各自的验收：
 * 1. scene 局部合并（未给的字段不能被抹掉）；
 * 2. facts 去重 + 总量上限（早期事实优先保留）；
 * 3. 补丁绝不携带 pcs（数值/HP/资源一个都不碰）。
 */

function board(overrides: Partial<StateBoard> = {}): StateBoard {
  return {
    version: 3,
    pcs: {},
    scene: { name: '高路', time: '午后', publicDesc: '林线很低' },
    facts: ['队伍受雇于冈德伦'],
    updatedAt: '2026-10-27T00:00:00.000Z',
    ...overrides,
  };
}

describe('scene 局部合并', () => {
  it('只给 name 时保留原 time 与 publicDesc', () => {
    const r = narrativePatch(board(), { name: '鸦爪洞穴' }, undefined);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.patch.scene).toEqual({
      name: '鸦爪洞穴',
      time: '午后',
      publicDesc: '林线很低',
    });
    expect(r.sceneChanged).toBe(true);
  });

  it('只给 time 时不动 name', () => {
    const r = narrativePatch(board(), { time: '入夜' }, undefined);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.patch.scene?.name).toBe('高路');
    expect(r.patch.scene?.time).toBe('入夜');
  });

  it('给的值与现状相同 → 不算变化', () => {
    const r = narrativePatch(board(), { name: '高路' }, undefined);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('nothing-to-apply');
  });
});

describe('facts 去重与上限', () => {
  it('追加新事实', () => {
    const r = narrativePatch(board(), undefined, ['西尔达被救出']);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.addedFacts).toEqual(['西尔达被救出']);
    expect(r.patch.facts).toEqual(['队伍受雇于冈德伦', '西尔达被救出']);
  });

  it('与既有事实逐字相同 → 不重复追加', () => {
    const r = narrativePatch(board(), undefined, ['队伍受雇于冈德伦']);
    expect(r.ok).toBe(false);
  });

  it('同一批内的重复也只加一次', () => {
    const r = narrativePatch(board(), undefined, ['克拉格已死', '克拉格已死']);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.addedFacts).toEqual(['克拉格已死']);
  });

  it('首尾空白视为同一条', () => {
    const r = narrativePatch(board(), undefined, ['  队伍受雇于冈德伦  ']);
    expect(r.ok).toBe(false);
  });

  it('达上限后不再追加（保留早期事实）', () => {
    const facts = Array.from({ length: FACTS_MAX_ENTRIES }, (_, i) => `事实${i}`);
    const r = narrativePatch(board({ facts }), undefined, ['新事实']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('nothing-to-apply');
  });

  it('接近上限时只补到上限为止', () => {
    const facts = Array.from({ length: FACTS_MAX_ENTRIES - 1 }, (_, i) => `事实${i}`);
    const r = narrativePatch(board({ facts }), undefined, ['补一', '补二', '补三']);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.addedFacts).toEqual(['补一']);
    expect(r.patch.facts).toHaveLength(FACTS_MAX_ENTRIES);
  });
});

describe('不碰数值（决议 2 红线）', () => {
  it('补丁里没有 pcs 字段', () => {
    const r = narrativePatch(board(), { name: 'X' }, ['Y']);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.patch).not.toHaveProperty('pcs');
  });

  it('修复：即使板里有 PC，也不会被改动', () => {
    const withPc = board({
      pcs: {
        m1: {
          sheet: {
            rulebook: 'dnd5e',
            playerName: 'A',
            occupation: '',
            abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
            proficiencyBonus: 2,
            ac: 10,
            hp: { max: 10, current: 10 },
            proficientSkills: [],
            proficientSaves: [],
          },
          conditions: [],
          resources: [],
        },
      },
    });
    const r = narrativePatch(withPc, { time: '夜' }, ['天黑了']);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.patch.pcs).toBeUndefined();
  });
});

describe('组合', () => {
  it('同时改场景与追加事实', () => {
    const r = narrativePatch(board(), { name: '凡达林' }, ['抵达凡达林']);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.sceneChanged).toBe(true);
    expect(r.addedFacts).toHaveLength(1);
    expect(r.patch.scene?.name).toBe('凡达林');
    expect(r.patch.facts).toHaveLength(2);
  });

  it('完全无变化 → nothing-to-apply（不写板、不涨版本）', () => {
    const r = narrativePatch(board(), { name: '高路' }, []);
    expect(r.ok).toBe(false);
  });
});
