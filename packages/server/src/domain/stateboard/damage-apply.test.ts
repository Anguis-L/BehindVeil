import { describe, expect, it } from 'vitest';
import type { StateBoard } from '@behindveil/shared';
import type { ParsedRoll } from '../dice/evaluator.js';
import { applyStatePatch } from './board.js';
import { planDamage } from './damage-apply.js';

/**
 * planDamage（T-M20-02）：把「掉落血」四处的分流+归一收敛到一处。
 *
 * 这组测试锁住的是「分流与归一」本身，不重复 engine-writes 的规则细节：
 * 1. 前缀分流（pc: / mon:）走对函数；
 * 2. 归一后的 before/after/applied/name 与直接调 hpPatch / monsterHpPatch 一致；
 * 3. 各种不成立的情形（未找到 / COC 卡 / 怪物治疗）原样透传既有 reason。
 */

const rollOf = (total: number): ParsedRoll => ({
  expr: '1d6+2',
  raw: '1d6+2',
  rolls: [[Math.max(1, total - 2)]],
  kept: [Math.max(1, total - 2)],
  total,
  check: null,
});

/** 5e 板：艾恩 22/22 HP */
const board5e = (current = 22, max = 22): StateBoard => ({
  version: 4,
  pcs: {
    m1: {
      sheet: {
        rulebook: 'dnd5e',
        playerName: '艾恩',
        occupation: '游荡者',
        abilities: { str: 10, dex: 16, con: 12, int: 13, wis: 16, cha: 8 },
        proficiencyBonus: 2,
        ac: 15,
        hp: { max, current },
        proficientSkills: ['察觉'],
        proficientSaves: ['dex', 'int'],
      },
      conditions: [],
      resources: [],
    },
  },
  scene: { name: '', time: '', publicDesc: '' },
  facts: [],
  updatedAt: '1970-01-01T00:00:00.000Z',
});

/** COC7 板（无 hp.max/current 结构） */
const boardCoc = (): StateBoard => ({
  version: 1,
  pcs: {
    c1: {
      sheet: {
        rulebook: 'coc7',
        playerName: '爱丽丝',
        occupation: '记者',
        str: 50,
        con: 60,
        siz: 55,
        dex: 70,
        app: 50,
        int: 75,
        pow: 55,
        edu: 80,
        luck: 40,
        hp: 11,
        mp: 11,
        san: 55,
        db: '0',
        build: '0',
        skills: {},
      },
      conditions: [],
      resources: [],
    },
  },
  scene: { name: '', time: '', publicDesc: '' },
  facts: [],
  updatedAt: '1970-01-01T00:00:00.000Z',
});

/** 怪物板：地精 7/7 HP */
const boardMonster = (current = 7): StateBoard => ({
  version: 2,
  pcs: {},
  monsters: {
    'goblin-1': {
      id: 'goblin-1',
      name: '地精',
      ac: 15,
      hp: { max: 7, current },
      attackBonus: 4,
      damageExpr: '1d6+2',
    },
  },
  scene: { name: '', time: '', publicDesc: '' },
  facts: [],
  updatedAt: '1970-01-01T00:00:00.000Z',
});

describe('planDamage —— PC', () => {
  it('PC 伤害：归一出 patch / applied / before / after / name，HP 22 → 15', () => {
    const result = planDamage(board5e(), 'pc:m1', 'damage', rollOf(7));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.target).toBe('pc');
    expect(result.before).toBe(22);
    expect(result.after).toBe(15);
    expect(result.applied).toBe(7);
    expect(result.name).toBe('艾恩');
    expect(result.patch.pcs?.m1?.sheet).toMatchObject({ hp: { max: 22, current: 15 } });
  });

  it('PC 治疗：真实生命往上加，before → after', () => {
    const result = planDamage(board5e(10), 'pc:m1', 'heal', rollOf(6));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.before).toBe(10);
    expect(result.after).toBe(16);
    expect(result.applied).toBe(6);
  });

  it('过量伤害：after clamp 到 0，applied 为实际落点', () => {
    const result = planDamage(board5e(), 'pc:m1', 'damage', rollOf(50));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.after).toBe(0);
    expect(result.applied).toBe(22);
  });

  it('patch 可直接过乐观锁写路径落板（归一结果仍是合法 StatePatch）', () => {
    const result = planDamage(board5e(), 'pc:m1', 'damage', rollOf(7));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const applied = applyStatePatch(board5e(), result.patch, 4);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.next.version).toBe(5);
    expect(applied.next.pcs.m1?.sheet).toMatchObject({ hp: { current: 15 } });
  });

  it('查无此 PC → pc-not-found', () => {
    expect(planDamage(board5e(), 'pc:ghost', 'damage', rollOf(5))).toEqual({
      ok: false,
      reason: 'pc-not-found',
    });
  });

  it('COC 卡收到伤害 → rulebook-mismatch（不产生 patch）', () => {
    expect(planDamage(boardCoc(), 'pc:c1', 'damage', rollOf(5))).toEqual({
      ok: false,
      reason: 'rulebook-mismatch',
    });
  });
});

describe('planDamage —— 怪物', () => {
  it('怪物伤害：before 7 → after 3，applied 4，name 取怪物名', () => {
    const result = planDamage(boardMonster(), 'mon:goblin-1', 'damage', rollOf(4));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.target).toBe('monster');
    expect(result.before).toBe(7);
    expect(result.after).toBe(3);
    expect(result.applied).toBe(4);
    expect(result.name).toBe('地精');
    expect(result.patch.monsters?.['goblin-1']?.hp).toEqual({ max: 7, current: 3 });
  });

  it('怪物治疗被拒 → heal-on-monster（怪物不该回血）', () => {
    expect(planDamage(boardMonster(), 'mon:goblin-1', 'heal', rollOf(3))).toEqual({
      ok: false,
      reason: 'heal-on-monster',
    });
  });

  it('查无此怪物 → monster-not-found', () => {
    expect(planDamage(boardMonster(), 'mon:ghost', 'damage', rollOf(3))).toEqual({
      ok: false,
      reason: 'monster-not-found',
    });
  });

  it('已倒地的怪物继续受伤：after 保持 0', () => {
    const result = planDamage(boardMonster(0), 'mon:goblin-1', 'damage', rollOf(3));
    expect(result.ok && result.after).toBe(0);
  });
});
