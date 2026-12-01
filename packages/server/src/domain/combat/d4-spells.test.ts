import { describe, expect, it } from 'vitest';
import type { BattleMapState, SpellEffect, StateBoard } from '@behindveil/shared';
import { executeCheck } from '../ai-directive/executor.js';
import { createStateBoardRoster } from '../stateboard/roster.js';
import { createRuleBook } from '../rulebook/index.js';
import { withSpellEffects, spellEffectsOf } from './condition-source.js';
import { joinBonusExpr, sumBonusExpr } from './bonus-expr.js';
import { resolveCheck } from './resolve-check.js';
import {
  applySpellEffects,
  attackBonusExprOf,
  checkBonusExprOf,
  clearSpellEffects,
  NUMERIC_NOT_MODELED,
  planSpellEffects,
  saveBonusExprOf,
  SPELL_EFFECTS,
  spellModelStatusOf,
} from './spell-effects.js';

/**
 * P2-12：神导术 / 抵抗术 / 灾祸术——三条 d4 修正法术。
 *
 * 数值口径（回核 `examples/dnd2024/spells/mechanics.json` + 原文）：
 * - **神导术** `guidance`：戏法、专注至多 1 分钟；目标**下一次属性检定** +1d4（**用掉即结束**）；
 * - **抵抗术** `resistance`：戏法、专注至多 1 分钟；目标**下一次豁免** +1d4（**用掉即结束**）；
 * - **灾祸术** `bane`：1 环、`resolution:'save'`（**魅力**豁免失败才生效）；目标在其
 *   **攻击检定与豁免**上 -1d4，至多 3 个生物，专注至多 1 分钟。
 * **2014 与 2024 在这三条上相同**（三个 d4 口径一致；差异只在目标数/升环），故不做版本分支。
 *
 * 本文件只做**正常路径**：一次性两条清除路径、负骰带符号、怪物令牌容器、检定入口。
 */

const sheet = (): Record<string, unknown> => ({
  rulebook: 'dnd5e',
  playerName: '布伦娜',
  occupation: '牧师',
  abilities: { str: 14, dex: 12, con: 14, int: 10, wis: 16, cha: 12 },
  proficiencyBonus: 2,
  ac: 16,
  hp: { max: 24, current: 24 },
  proficientSkills: ['athletics'],
  proficientSaves: ['wis', 'con'],
});

const boardWithPc = (effects: SpellEffect[] = []): StateBoard =>
  ({
    version: 1,
    pcs: { br: { sheet: sheet(), conditions: [], resources: [], spellEffects: effects } },
    monsters: { gob: { name: '地精', ac: 15, hp: { max: 7, current: 7 }, attackBonus: 4 } },
    map: {
      tokens: [
        { id: 'pc:br', cell: { col: 0, row: 0 } },
        { id: 'mon:gob', cell: { col: 1, row: 0 } },
      ],
    },
  }) as unknown as StateBoard;

const effectOf = (spellId: string, extra: Partial<SpellEffect> = {}): SpellEffect =>
  ({
    ...(planSpellEffects({ spellId, saveFailed: false, casterDexMod: 2 })!.effect as SpellEffect),
    ...extra,
  }) as SpellEffect;

describe('P2-12 三条法术的映射（数据事实，不是名单）', () => {
  it('guidance / resistance / bane 都是 `modeled`，且已从「未实现」清单移出', () => {
    for (const id of ['guidance', 'resistance', 'bane']) {
      expect(spellModelStatusOf({ id, name: id }).kind, id).toBe('modeled');
      expect(NUMERIC_NOT_MODELED.has(id), id).toBe(false);
      expect(SPELL_EFFECTS[id], id).toBeDefined();
    }
    expect(SPELL_EFFECTS['guidance']?.effect?.checkBonusExpr).toBe('1d4');
    expect(SPELL_EFFECTS['resistance']?.effect?.saveBonusExpr).toBe('1d4');
    // 灾祸术：**带符号**的负骰 + 只有豁免失败才生效（复用 task-23 的机制）
    expect(SPELL_EFFECTS['bane']?.effect?.attackSaveBonusExpr).toBe('-1d4');
    expect(SPELL_EFFECTS['bane']?.requiresFailedSave).toBe(true);
  });

  it('一次性（`used`）：神导术/抵抗术都是「用掉即结束」', () => {
    expect(SPELL_EFFECTS['guidance']?.effect?.expiresOn).toBe('used');
    expect(SPELL_EFFECTS['resistance']?.effect?.expiresOn).toBe('used');
  });
});

describe('d4 修正的骰式拼法（带符号，审计里看得见那颗骰）', () => {
  it('正骰补 `+`、负骰直接接、多条并成一条', () => {
    expect(joinBonusExpr('1d20+5', '1d4')).toBe('1d20+5+1d4');
    expect(joinBonusExpr('1d20+5', '-1d4')).toBe('1d20+5-1d4'); // 不是 `+-1d4`
    expect(joinBonusExpr('1d20+5', undefined)).toBe('1d20+5'); // 零迁移
    expect(sumBonusExpr(['1d4', '-1d4'])).toBe('1d4-1d4');
    expect(sumBonusExpr([])).toBeUndefined();
  });

  it('检定入口零迁移：不传附加骰时与旧 `d20CheckExpr` 逐字相同', () => {
    expect(resolveCheck({ base: 1, dc: 12 }).expr).toBe('1d20+1>=12');
    expect(resolveCheck({ base: 0, dc: 12 }).expr).toBe('1d20>=12');
    expect(resolveCheck({ base: -1, dc: 12 }).expr).toBe('1d20-1>=12');
    expect(resolveCheck({ base: 3, dc: 15, bonusExpr: '1d4' }).expr).toBe('1d20+3+1d4>=15');
  });
});

describe('读取口径：三种附加骰各归各位（且只经 `spellEffectsOf`）', () => {
  it('神导术只给**检定**；抵抗术只给**豁免**；祝福术给**攻击与豁免**', () => {
    const guidance = boardWithPc([effectOf('guidance')]);
    expect(checkBonusExprOf(guidance, undefined, 'pc:br')).toBe('1d4');
    expect(saveBonusExprOf(guidance, undefined, 'pc:br')).toBeUndefined();
    expect(attackBonusExprOf(guidance, undefined, 'pc:br')).toBeUndefined();

    const resistance = boardWithPc([effectOf('resistance')]);
    expect(saveBonusExprOf(resistance, undefined, 'pc:br')).toBe('1d4');
    expect(checkBonusExprOf(resistance, undefined, 'pc:br')).toBeUndefined();

    const bless = boardWithPc([effectOf('bless')]);
    expect(attackBonusExprOf(bless, undefined, 'pc:br')).toBe('1d4');
    expect(saveBonusExprOf(bless, undefined, 'pc:br')).toBe('1d4');
    expect(checkBonusExprOf(bless, undefined, 'pc:br')).toBeUndefined();
  });

  it('灾祸术的惩罚是**带符号**的 `-1d4`（挂在目标身上，攻击与豁免都给）', () => {
    const board = boardWithPc([effectOf('bane')]);
    expect(attackBonusExprOf(board, undefined, 'pc:br')).toBe('-1d4');
    expect(saveBonusExprOf(board, undefined, 'pc:br')).toBe('-1d4');
  });
});

describe('一次性效果：**两条清除路径**都要有（P2-12 明确要求）', () => {
  const guidance = effectOf('guidance');

  it('① 用掉一次 → 清掉（`used`）', () => {
    expect(clearSpellEffects([guidance], 'used').spellEffects).toBeUndefined();
  });

  it('② **没用**的情况下打断专注/到期 → 也清掉（它本来是专注法术）', () => {
    // 只做 ① 会让「挂着不用」的神导术永远留着 —— 那是比原文强的偏差
    expect(clearSpellEffects([guidance], 'concentration').spellEffects).toBeUndefined();
  });

  it('③ 长休清全部；而**别的**效果不会被 `used` 误清', () => {
    const shieldOfFaith = effectOf('shield-of-faith');
    expect(clearSpellEffects([guidance, shieldOfFaith], 'used').spellEffects).toEqual([
      shieldOfFaith,
    ]);
    expect(clearSpellEffects([guidance, shieldOfFaith], 'long_rest').spellEffects).toBeUndefined();
  });
});

describe('怪物身上的法术效果：走 `condition-source` 的唯一读写口径', () => {
  const base = boardWithPc();
  const map = base.map as unknown as BattleMapState;

  it('写怪物 → 落在**令牌**上；读得到；PC 侧不受影响（零迁移）', () => {
    const patch = withSpellEffects(base, map, 'mon:gob', [effectOf('bane')]);
    expect(patch).not.toBeNull();
    // 补丁形状：改的是 map.tokens，不是 pcs
    expect(Object.keys(patch as object)).toEqual(['map']);
    const next = { ...base, map: (patch as { map: unknown }).map } as StateBoard;
    expect(spellEffectsOf(next, next.map, 'mon:gob')).toHaveLength(1);
    expect(spellEffectsOf(next, next.map, 'mon:gob')[0]?.id).toBe('bane');
    // 控制组：PC 身上没有这条
    expect(spellEffectsOf(next, next.map, 'pc:br')).toHaveLength(0);
  });

  it('写 PC → 落在**状态板**上（旧口径不变）', () => {
    const patch = withSpellEffects(base, map, 'pc:br', [effectOf('guidance')]);
    expect(Object.keys(patch as object)).toEqual(['pcs']);
    expect(spellEffectsOf(base, map, 'pc:br')).toHaveLength(0);
  });

  it('传空数组 = 清掉这条效果（不留空数组）', () => {
    const withBane = {
      ...base,
      map: (withSpellEffects(base, map, 'mon:gob', [effectOf('bane')]) as { map: unknown }).map,
    } as StateBoard;
    const cleared = withSpellEffects(withBane, withBane.map, 'mon:gob', []) as {
      map: BattleMapState;
    };
    expect(spellEffectsOf({ ...withBane, map: cleared.map }, cleared.map, 'mon:gob')).toHaveLength(
      0,
    );
  });
});

describe('检定入口把 `+1d4` 真的拼进骰式（`executeCheck` 走真实施法链路的那一支）', () => {
  const rulebook = createRuleBook('dnd5e');

  it('被神导术祝福 → 检定骰式含 `+1d4`，并回报「用掉了这条一次性效果」', () => {
    const board = boardWithPc([effectOf('guidance')]);
    const result = executeCheck(
      { op: 'check', target: 'pc:br', skill: 'athletics', dc: 15 } as never,
      { roster: createStateBoardRoster(board), board, rulebook },
    );
    if (!result.ok) throw new Error(`检定执行失败：${result.reason}`);
    expect(result.roll.expr).toBe('1d20+4+1d4>=15'); // 运动（力 14 → +2，熟练 +2）
    expect(result.useSpellEffectTokenId).toBe('pc:br');
  });

  it('**用掉之后**（按 `used` 清掉）第二次检定没有 `+1d4` ——「一次性」的证据', () => {
    const board = boardWithPc([effectOf('guidance')]);
    const result = executeCheck(
      { op: 'check', target: 'pc:br', skill: 'athletics', dc: 15 } as never,
      { roster: createStateBoardRoster(board), board, rulebook },
    );
    if (!result.ok) throw new Error('检定执行失败');
    expect(result.roll.expr).toContain('+1d4');

    // 结算方清掉（真实链路里由 loop 的 `consumeSpellEffect` 端口做）
    const clearedPc = applySpellEffects(board.pcs['br']!, {
      conditions: [],
      effect: undefined,
      explanation: '',
    });
    const after: StateBoard = {
      ...board,
      pcs: { ...board.pcs, br: { ...clearedPc, spellEffects: undefined } },
    };
    const second = executeCheck(
      { op: 'check', target: 'pc:br', skill: 'athletics', dc: 15 } as never,
      { roster: createStateBoardRoster(after), board: after, rulebook },
    );
    if (!second.ok) throw new Error('第二次检定执行失败');
    expect(second.roll.expr).toBe('1d20+4>=15');
    expect(second.roll.expr).not.toContain('1d4');
    expect(second.useSpellEffectTokenId).toBeUndefined();
  });

  it('没被祝福 → 检定骰式与旧口径一致（零迁移）', () => {
    const board = boardWithPc();
    const result = executeCheck(
      { op: 'check', target: 'pc:br', skill: 'athletics', dc: 15 } as never,
      { roster: createStateBoardRoster(board), board, rulebook },
    );
    if (!result.ok) throw new Error('检定执行失败');
    expect(result.roll.expr).toBe('1d20+4>=15');
    expect(result.useSpellEffectTokenId).toBeUndefined();
  });
});

/**
 * **公开面用例**（P2-12 的结构移动）。
 *
 * `SpellEffectSchema` 从 `domain.ts` **挪到** `combat-rules.ts`（因为 `domain.ts`
 * import 了 `battlemap.js`，而令牌要挂 `spellEffects` → 反向 import 就是循环），
 * 并在 `domain.ts` 原样 re-export。**对外接口必须逐字不变**——这条用例把导入名与
 * 关键字段钉住：将来一次「顺手重构」若把它挪走或改窄，这里立刻红（那是跨包破坏）。
 */
describe('公开面：`@behindveil/shared` 的导入面（结构移动后逐字不变）', () => {
  it('`SpellEffectSchema` 仍从包入口导出，且字段语义仍在', async () => {
    const shared = await import('@behindveil/shared');
    expect(shared.SpellEffectSchema).toBeDefined();
    expect(typeof shared.SpellEffectSchema.parse).toBe('function');
    // 邻居没被移动弄坏
    expect(shared.ConditionStateSchema).toBeDefined();
    // 三种过期末源（新增的 `used` 与既有两种并存）
    expect(
      shared.SpellEffectSchema.parse({ id: 'bless', label: '祝福术', expiresOn: 'concentration' })
        .expiresOn,
    ).toBe('concentration');
    expect(
      shared.SpellEffectSchema.parse({ id: 'guidance', label: '神导术', expiresOn: 'used' })
        .expiresOn,
    ).toBe('used');
    // 三个附加骰字段（P2-12 新增，只新增不改既有语义）
    const parsed = shared.SpellEffectSchema.parse({
      id: 'bane',
      label: '灾祸术',
      attackSaveBonusExpr: '-1d4',
      saveBonusExpr: '1d4',
      checkBonusExpr: '1d4',
      expiresOn: 'long_rest',
    });
    expect(parsed.attackSaveBonusExpr).toBe('-1d4');
    expect(parsed.saveBonusExpr).toBe('1d4');
    expect(parsed.checkBonusExpr).toBe('1d4');
  });
});
