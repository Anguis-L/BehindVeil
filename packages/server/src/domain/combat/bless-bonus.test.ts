import { describe, expect, it } from 'vitest';
import type { StateBoard } from '@behindveil/shared';
import { planAttack } from './attack.js';
import { resolveSave } from './resolve-save.js';
import {
  applySpellEffects,
  attackBonusExprOf,
  saveBonusExprOf,
  NUMERIC_NOT_MODELED,
  planSpellEffects,
  SPELL_EFFECTS,
  spellModelStatus,
} from './spell-effects.js';

/**
 * 祝福术（`bless`）× 附加骰（M25 / P2-10）。
 *
 * ## 口径（回核原文，不是凭记忆）
 * 5e 2024《玩家手册》「祝福术」：**至多 3 个生物**；每个目标在**每次攻击检定与豁免**
 * 上各 +**1d4**；**专注**，至多 1 分钟。**2014 与 2024 在这三条上相同**，故不做版本分支
 * （升环只加目标数，不改骰面）。
 *
 * ## 为什么是「独立的一条骰」而不是加值
 * 原文是「多掷一颗 d4」——期望值 2.5 但**每次都要重掷**。塞进固定加值会：
 * ① 把「掷骰」这一动作抹掉（玩家听不到骰声、审计流水里没有那颗 d4）；
 * ② 与「优势/劣势」的展开逻辑打架。所以它进**骰式**（`1d20+5+1d4>=15`），
 * 骰子引擎会把它当**独立一条骰**掷出并计入总值。
 */

const attackExprOf = (bonusExpr?: string): string =>
  planAttack({
    attacker: { conditions: [], attackBonus: 5 },
    defender: { conditions: [], ac: 15 },
    cover: 'none',
    distanceFt: 5,
    reachFt: 5,
    ...(bonusExpr !== undefined ? { bonusExpr } : {}),
  }).expr;

const saveExprOf = (bonusExpr?: string, mode?: 'advantage'): string =>
  resolveSave({
    base: 5,
    ability: 'con',
    conditions: [],
    dc: 15,
    ...(mode !== undefined ? { mode } : {}),
    ...(bonusExpr !== undefined ? { bonusExpr } : {}),
  }).expr;

describe('祝福术映射表（P2-10）', () => {
  it('`bless` 现在是 `modeled`（不再属于「规则上有数值但未实现」）', () => {
    expect(spellModelStatus('bless').kind).toBe('modeled');
    expect(spellModelStatus('祝福术').kind).toBe('modeled'); // 真实链路传中文名
    expect(NUMERIC_NOT_MODELED.has('bless')).toBe(false);
    expect(SPELL_EFFECTS['bless']?.effect?.attackSaveBonusExpr).toBe('1d4');
    expect(SPELL_EFFECTS['bless']?.effect?.expiresOn).toBe('concentration');
  });

  it('`planSpellEffects` 把 `1d4` 放进效果（不是 AC / 上限那种字段）', () => {
    const plan = planSpellEffects({ spellId: 'bless', saveFailed: false, casterDexMod: 2 });
    expect(plan?.effect).toMatchObject({
      id: 'bless',
      attackSaveBonusExpr: '1d4',
      expiresOn: 'concentration',
    });
    expect(plan?.effect?.acBonus).toBeUndefined();
    expect(plan?.effect?.hpMaxBonus).toBeUndefined();
  });
});

describe('附加骰进骰式（独立一条骰，不是加值）', () => {
  it('攻击：`1d20+5+1d4>=15`', () => {
    expect(attackExprOf('1d4')).toBe('1d20+5+1d4>=15');
  });

  it('豁免：`1d20+5+1d4>=15`（且优势仍然只展开 d20）', () => {
    expect(saveExprOf('1d4')).toBe('1d20+5+1d4>=15');
    expect(saveExprOf('1d4', 'advantage')).toBe('1d20+5+1d4>=15 adv');
  });

  it('豁免的理由里要说得出「祝福」——否则审计看不出这颗 d4 从哪来', () => {
    const plan = resolveSave({
      base: 5,
      ability: 'con',
      conditions: [],
      dc: 15,
      bonusExpr: '1d4',
    });
    expect(plan.reasons.some((r) => r.includes('祝福'))).toBe(true);
  });

  it('**不传就逐字段不变**（零迁移：没被祝福的角色骰式与旧实现一模一样）', () => {
    expect(attackExprOf()).toBe('1d20+5>=15');
    expect(saveExprOf()).toBe('1d20+5>=15');
    expect(saveExprOf(undefined, 'advantage')).toBe('1d20+5>=15 adv');
  });
});

describe('`attackBonusExprOf` / `saveBonusExprOf`：唯一读取口径', () => {
  const blessedBoard = (): StateBoard => {
    const plan = planSpellEffects({ spellId: 'bless', saveFailed: false, casterDexMod: 2 })!;
    const pc = {
      sheet: {
        rulebook: 'dnd5e',
        abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
      },
      conditions: [],
      resources: [],
    } as never;
    const withBless = applySpellEffects(pc, plan);
    return { version: 1, pcs: { br: withBless }, monsters: {} } as unknown as StateBoard;
  };

  it('被祝福的 PC → 攻击与豁免都是 `1d4`；别人 / 怪物 → `undefined`（不给假值）', () => {
    const board = blessedBoard();
    expect(attackBonusExprOf(board, undefined, 'pc:br')).toBe('1d4');
    // 祝福术**同时**给攻击与豁免（P2-10 的口径）
    expect(saveBonusExprOf(board, undefined, 'pc:br')).toBe('1d4');
    expect(attackBonusExprOf(board, undefined, 'pc:someone-else')).toBeUndefined();
    expect(attackBonusExprOf(board, undefined, 'mon:goblin-1')).toBeUndefined();
  });

  it('没有 `spellEffects` 的旧板 → `undefined`（旧存档零迁移）', () => {
    const board = { version: 1, pcs: { br: { conditions: [], resources: [] } }, monsters: {} };
    expect(attackBonusExprOf(board as unknown as StateBoard, undefined, 'pc:br')).toBeUndefined();
  });
});
