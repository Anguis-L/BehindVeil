import { describe, expect, it } from 'vitest';
import type { MonsterAction, SpellEffect, StateBoard } from '@behindveil/shared';
import { saveAdvantageAgainst } from './item-effects.js';
import { applySpecialActionRolls, planSpecialAction } from './special-actions.js';
import { spellEffectsOf } from './condition-source.js';
import {
  clearSpellEffects,
  planLesserRestoration,
  planSpellEffects,
  RESTORABLE_CONDITION_IDS,
  SPELL_EFFECTS,
  spellModelStatusOf,
  spellResistancesOf,
  spellSaveAdvantageSourcesOf,
} from './spell-effects.js';

/**
 * P2-14：次等复原术 / 防护毒素。
 *
 * ## 回核（PHB 2024 中文 chm，GBK：`00.development/refs/DND5e_chm_full/玩家手册2024/法术详述/二环.htm`）
 * - **次等复原术** *Lesser Restoration*：`二环 防护（吟游诗人、牧师、德鲁伊、圣武士、游侠、奇械师）
 *   施法时间： 附赠动作 施法距离： 触碰 持续时间： 立即 你触碰一个生物，并终止正影响它的一种状态：
 *   目盲，耳聋，麻痹 或 中毒。` → **只解这 4 个**、**附赠动作**（2024 的变化；2014 是动作）。
 * - **防护毒素** *Protection from Poison*：`二环 防护（牧师、德鲁伊、圣武士、游侠、奇械师）
 *   持续时间： 1小时 你触碰一名生物并结束其陷入的中毒状态。在持续时间内，目标为避免陷入或结束
 *   中毒状态所做的豁免具有优势，且具有毒素伤害的抗性。` → **三件事**：结束中毒 / 豁免优势 / 毒素抗性；
 *   **1 小时、非专注**（2014 同）。
 * ⚠️ 两处数据缺口（`examples/` 是别人的禁区，故只报备）：`mechanics.json` 的 `classes` 比原文少
 *   **游侠 / 奇械师**（两条法术都少）。
 *
 * ## 这一版属于 **5e 2024**（附赠动作、以及「结束中毒 + 优势 + 抗性」三合一）
 */

const boardWith = (pcExtra: Record<string, unknown>, tokens: Array<Record<string, unknown>> = []) =>
  ({
    version: 1,
    pcs: {
      br: {
        sheet: {
          rulebook: 'dnd5e',
          playerName: '布伦娜',
          classId: 'cleric',
          level: 5,
          abilities: { str: 10, dex: 12, con: 14, int: 10, wis: 16, cha: 8 },
          proficiencyBonus: 2,
          proficientSaves: ['wis', 'con'],
          ac: 16,
          hp: { max: 24, current: 24 },
          items: [],
        },
        conditions: [],
        resources: [],
        ...pcExtra,
      },
    },
    monsters: {},
    map: { grid: { cols: 10, rows: 10, ftPerCell: 5 }, tokens },
  }) as unknown as StateBoard;

const poisonWard: SpellEffect = {
  id: 'protection-from-poison',
  label: '防护毒素',
  resistances: ['poison'],
  saveAdvantageAgainst: ['poison'],
  expiresOn: 'short_rest',
};

describe('P2-14 映射（数据事实 + 原文口径）', () => {
  it('两条都判 `modeled`，且已从「未实现」类里出来', () => {
    for (const id of ['lesser-restoration', 'protection-from-poison']) {
      expect(spellModelStatusOf({ id, name: id }).kind, id).toBe('modeled');
    }
  });

  it('**次等复原术只解那 4 个**（原文列举：目盲/耳聋/麻痹/中毒）', () => {
    expect(SPELL_EFFECTS['lesser-restoration']?.removesConditions).toEqual([
      'blinded',
      'deafened',
      'paralyzed',
      'poisoned',
    ]);
    expect(RESTORABLE_CONDITION_IDS).toEqual(['blinded', 'deafened', 'paralyzed', 'poisoned']);
    // 力竭/石化/魅惑**不在**清单里（顺手解掉就是「比原文强」）
    for (const id of ['exhaustion', 'petrified', 'charmed', 'frightened']) {
      expect(RESTORABLE_CONDITION_IDS, id).not.toContain(id);
    }
  });

  it('**防护毒素是三件事**：结束中毒 + 对中毒豁免优势 + 毒素抗性；1 小时→`short_rest`', () => {
    const mapping = SPELL_EFFECTS['protection-from-poison'];
    expect(mapping?.removesConditions).toEqual(['poisoned']);
    expect(mapping?.effect?.resistances).toEqual(['poison']);
    expect(mapping?.effect?.saveAdvantageAgainst).toEqual(['poison']);
    // 原文 1 小时、非专注 → 锚到短休（不塞 long_rest：那会明显强于原文）
    expect(mapping?.effect?.expiresOn).toBe('short_rest');
  });
});

describe('P2-14 A.3：`planLesserRestoration` —— 可选 + 确定性兜底', () => {
  const removable = RESTORABLE_CONDITION_IDS;

  it('没指定 → 按**原文列举顺序**取第一个（麻痹先于中毒，绝不随机）', () => {
    const current = [{ id: 'poisoned' }, { id: 'paralyzed' }];
    const decision = planLesserRestoration(current, removable);
    expect(decision.removed).toBe('paralyzed'); // 原文顺序：目盲→耳聋→麻痹→中毒
    expect(decision.remaining).toEqual(['poisoned']);
  });

  it('指定了且目标身上有 → 就解指定的那个', () => {
    const current = [{ id: 'poisoned' }, { id: 'paralyzed' }];
    expect(planLesserRestoration(current, removable, 'poisoned').removed).toBe('poisoned');
  });

  it('指定了但**不在可解清单**（力竭）→ 明确拒绝，且什么都不解', () => {
    const decision = planLesserRestoration([{ id: 'exhaustion' }], removable, 'exhaustion');
    expect(decision.removed).toBeUndefined();
    expect(decision.rejected).toContain('exhaustion');
    expect(decision.remaining).toEqual([]); // 力竭不是「可解」，所以不给「仍可解」提示
  });

  it('指定了清单内但目标身上没有 → 明确拒绝（不静默）', () => {
    const decision = planLesserRestoration([{ id: 'exhaustion' }], removable, 'paralyzed');
    expect(decision.removed).toBeUndefined();
    expect(decision.rejected).toContain('paralyzed');
  });

  it('一个可解的都没有 → 什么都不解（调用方据此播「没有可解除的状态」）', () => {
    const decision = planLesserRestoration([{ id: 'exhaustion' }], removable);
    expect(decision.removed).toBeUndefined();
    expect(decision.rejected).toBeUndefined();
    expect(decision.remaining).toEqual([]);
  });

  it('`planSpellEffects` 把可解清单带出来（次等复原术 / 防护毒素各一份）', () => {
    const lesser = planSpellEffects({
      spellId: 'lesser-restoration',
      saveFailed: false,
      casterDexMod: 2,
    });
    expect(lesser?.removesConditions).toEqual(['blinded', 'deafened', 'paralyzed', 'poisoned']);
    expect(lesser?.effect).toBeUndefined();
    const ward = planSpellEffects({
      spellId: 'protection-from-poison',
      saveFailed: false,
      casterDexMod: 2,
    });
    expect(ward?.removesConditions).toEqual(['poisoned']);
    expect(ward?.effect?.resistances).toEqual(['poison']);
    expect(ward?.effect?.expiresOn).toBe('short_rest');
  });
});

describe('P2-14 B.1：`saveAdvantageAgainst` 只新增一档', () => {
  const dragon = { type: 'dragon' } as const;
  const breath = { breath: true } as const;
  const ward = [{ saveAdvantageAgainst: ['poison'] }];

  it('**既有那一档一字未动**：龙卫 && 龙吐息 → 优势；缺任一条 → 否', () => {
    expect(
      saveAdvantageAgainst({
        saverItems: [{ itemId: 'dragonguard', equipped: true }],
        source: dragon,
        action: breath,
      }),
    ).toBe(true);
    expect(
      saveAdvantageAgainst({
        saverItems: [{ itemId: 'dragonguard', equipped: true }],
        source: dragon,
        action: { breath: false },
      }),
    ).toBe(false);
    expect(saveAdvantageAgainst({ saverItems: [], source: dragon, action: breath })).toBe(false);
  });

  it('**新档**：防护毒素 + `cause: poison` → 优势', () => {
    expect(
      saveAdvantageAgainst({
        saverItems: [],
        source: undefined,
        action: undefined,
        saverSpellEffects: ward,
        cause: 'poison',
      }),
    ).toBe(true);
  });

  it('**不泛化**：有防护毒素但这次豁免**不是中毒来源**（没给 `cause`）→ **不给**优势', () => {
    // 一条龙吐息（有龙卫那一档的形态，但护栏没穿龙卫、也没给 cause）：
    // 防护毒素**只覆盖中毒**，所以这里必须是 false —— 泛化成「凡毒伤/凡吐息一律给」就比原文强了。
    expect(
      saveAdvantageAgainst({
        saverItems: [],
        source: dragon,
        action: breath,
        saverSpellEffects: ward,
      }),
    ).toBe(false);
  });
});

describe('P2-14 B.2：抗性是**并集**、读取只经 `spellEffectsOf`', () => {
  it('`spellResistancesOf` 汇总效果里的抗性；没有效果时是空数组（零迁移）', () => {
    expect(
      spellResistancesOf(boardWith({ spellEffects: [poisonWard] }), undefined, 'pc:br'),
    ).toEqual(['poison']);
    expect(spellResistancesOf(boardWith({}), undefined, 'pc:br')).toEqual([]);
  });

  it('`spellSaveAdvantageSourcesOf` 只挑出带该字段的效果', () => {
    const sources = spellSaveAdvantageSourcesOf(
      boardWith({
        spellEffects: [
          poisonWard,
          { id: 'bless', label: '祝福术', attackSaveBonusExpr: '1d4', expiresOn: 'concentration' },
        ],
      }),
      undefined,
      'pc:br',
    );
    expect(sources.map((e) => e.id)).toEqual(['protection-from-poison']);
  });

  it('怪物令牌上的效果一样读得到（同一读写口径）', () => {
    const board = boardWith({}, [
      { id: 'mon:gob', cell: { col: 0, row: 0 }, spellEffects: [poisonWard] },
    ]);
    expect(spellResistancesOf(board, board.map, 'mon:gob')).toEqual(['poison']);
    expect(spellEffectsOf(board, board.map, 'mon:gob')).toHaveLength(1);
  });
});

describe('P2-14 B.3：`expiresOn: short_rest` 的清除口径', () => {
  const shortOne: SpellEffect = { ...poisonWard };
  const longOne: SpellEffect = {
    id: 'mage-armor',
    label: '法师护甲',
    acSet: 13,
    expiresOn: 'long_rest',
  };
  const conc: SpellEffect = {
    id: 'bless',
    label: '祝福术',
    attackSaveBonusExpr: '1d4',
    expiresOn: 'concentration',
  };

  it('短休清 `short_rest`（防护毒素到期），**不**动长休型与专注型', () => {
    const kept = clearSpellEffects([shortOne, longOne, conc], 'short_rest').spellEffects;
    expect(kept?.map((e) => e.id)).toEqual(['mage-armor', 'bless']);
  });

  it('长休清全部（既有语义不变）', () => {
    expect(clearSpellEffects([shortOne, longOne, conc], 'long_rest').spellEffects).toBeUndefined();
  });
});

/**
 * ③ 的两条**原文表达**（Lead 点名要的证据）。
 *
 * 走的是**真实链路的那两个函数**：`planSpecialAction`（拼骰式）→ 骰式原文里出现 ` adv`；
 * `applySpecialActionRolls`（套抗性）→ 同一次伤害被减半。中间那一步
 * 「谁有防护毒素 → `saveModes[token] = 'advantage'`」在 `socket.ts`（由动作的
 * `damage.type === 'poison'` 触发 `saveAdvantageAgainst` 的新档）。
 */
describe('P2-14 ③：中毒豁免优势（adv）与毒素抗性（减半）的原文表达', () => {
  const poisonBreath: MonsterAction = {
    id: 'poison-breath',
    name: '毒息',
    kind: 'save',
    area: { shape: 'cone', ft: 15, originIncluded: false },
    save: { ability: 'con', dc: 11 },
    damage: { expr: '4d6', type: 'poison' },
  };

  const boardOf = (ward: boolean): StateBoard =>
    ({
      version: 1,
      pcs: {
        br: {
          sheet: {
            rulebook: 'dnd5e',
            playerName: '布伦娜',
            classId: 'cleric',
            level: 5,
            abilities: { str: 10, dex: 12, con: 14, int: 10, wis: 16, cha: 8 },
            proficiencyBonus: 2,
            proficientSaves: ['wis', 'con'],
            ac: 16,
            hp: { max: 24, current: 24 },
            items: [],
          },
          conditions: [],
          resources: [],
          ...(ward ? { spellEffects: [poisonWard] } : {}),
        },
      },
      monsters: {
        spider: {
          id: 'spider',
          name: '巨蜘蛛',
          ac: 13,
          hp: { max: 11, current: 11 },
          attackBonus: 5,
          actions: [poisonBreath],
        },
      },
      map: {
        grid: { cols: 10, rows: 10, ftPerCell: 5 },
        tokens: [
          { id: 'mon:spider', cell: { col: 0, row: 0 } },
          { id: 'pc:br', cell: { col: 1, row: 0 } },
        ],
      },
    }) as unknown as StateBoard;

  it('中毒来源的豁免给了优势 → 骰式原文里出现 ` adv`（不是只置一个标记位）', () => {
    const board = boardOf(true);
    const plan = planSpecialAction({
      action: poisonBreath,
      actorTokenId: 'mon:spider',
      board,
      map: board.map as never,
      targetTokenIds: ['pc:br'],
      saveModes: { 'pc:br': 'advantage' },
    });
    if (!plan.ok) throw new Error(`计划失败：${plan.message}`);
    const exprs = plan.plan.rolls.map((r) => r.expr);
    expect(
      exprs.some((e) => e.trim().endsWith('adv')),
      exprs.join(' | '),
    ).toBe(true);
  });

  it('毒素抗性：挂了防护毒素 → 同一次伤害**减半**（控制组不减）', () => {
    const damageOf = (board: StateBoard): number | undefined => {
      const plan = planSpecialAction({
        action: poisonBreath,
        actorTokenId: 'mon:spider',
        board,
        map: board.map as never,
        targetTokenIds: ['pc:br'],
      });
      if (!plan.ok) throw new Error(`计划失败：${plan.message}`);
      // 掷骰顺序照 `special-actions.test.ts` 的口径：先豁免、再伤害
      const rolled = [{ total: 5, success: false }, { total: 20 }];
      return applySpecialActionRolls({ plan: plan.plan, board, rolled }).outcomes[0]?.finalDamage;
    };
    expect(damageOf(boardOf(true)), '有防护毒素：20 → 10').toBe(10);
    expect(damageOf(boardOf(false)), '控制组：不减免').toBe(20);
  });
});
