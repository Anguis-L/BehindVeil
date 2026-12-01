import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SpellLibrarySchema, type Spell } from '@behindveil/shared';
import { resolveCast } from '../combat/cast.js';

/**
 * 治疗法术的升环增量（M25 数据修复的回归钉）。
 *
 * ## 为什么单独钉这条数据
 *
 * `healing.upcastPerLevel` 一直存在（`SpellHealingSchema` 早就定义了），但生成器
 * 只对 `damage` 抽了升环、对 `healing` 只写了一句「升环仅提升治疗量，未计入 damage」
 * 的备注——于是**升环施疗伤术在结算时毫无变化**：`cast.ts` 的 `upcastHealingExpr`
 * 拿不到增量，玩家花二环位换来的治疗量与一环位一样。
 *
 * 数据侧修好之后，这种「字段在、值是空的」的失效模式最容易再犯（生成器改一行就能
 * 静默退回去），所以逐条对回原文钉住：
 *
 * | 法术 | 环阶 | 治疗量 | 每升一环 |
 * |---|---|---|---|
 * | 疗伤术 Cure Wounds | 1 | 2d8 | +2d8 |
 * | 治愈真言 Healing Word | 1 | 2d4 | +2d4 |
 * | 治疗祷言 Prayer of Healing | 2 | 2d8 | +1d8 |
 * | 活力灵光 Aura of Vitality | 3 | 2d6 | **原文无升环段** |
 * | 群体治愈真言 Mass Healing Word | 3 | 2d4 | +1d4 |
 * | 群体疗伤术 Mass Cure Wounds | 5 | 5d8 | +1d8 |
 * | 再生术 Regenerate | 7 | 4d8+15 | **原文无升环段** |
 *
 * 数值来自 `00.development/refs/.../法术详述/*.htm` 的「升环施法」段逐条核对，
 * 不是抄任务描述里的对照表（那张表把活力灵光写成 +1d6，原文并没有升环段）。
 */

const ROOT = join(process.cwd(), 'examples', 'dnd2024');

const library = (() => {
  const raw = JSON.parse(readFileSync(join(ROOT, 'spells', 'mechanics.json'), 'utf8')) as unknown;
  const parsed = SpellLibrarySchema.safeParse(raw);
  if (!parsed.success) throw new Error('法术机制库不合法');
  return parsed.data;
})();

function healingSpell(id: string): Spell {
  const hit = library.spells.find((s) => s.id === id);
  if (!hit) throw new Error(`法术缺失：${id}`);
  return hit;
}

describe('治疗法术数据：升环增量已抽（防「字段在、值空」复发）', () => {
  it('全库共 7 条治疗法术，且没有一条同时带伤害（治疗升环只走无伤害分支）', () => {
    const healers = library.spells.filter((s) => s.healing !== undefined);
    expect(healers.map((s) => s.id).sort()).toEqual([
      'aura-of-vitality',
      'cure-wounds',
      'healing-word',
      'mass-cure-wounds',
      'mass-healing-word',
      'prayer-of-healing',
      'regenerate',
    ]);
    expect(healers.filter((s) => s.damage !== undefined)).toHaveLength(0);
  });

  it('逐条钉住治疗量与每级增量（对回原文的升环段）', () => {
    const expected: Array<[string, string, string | undefined]> = [
      ['cure-wounds', '2d8', '2d8'],
      ['healing-word', '2d4', '2d4'],
      ['prayer-of-healing', '2d8', '1d8'],
      ['aura-of-vitality', '2d6', undefined], // 原文无升环段：不编造增量
      ['mass-healing-word', '2d4', '1d4'],
      ['mass-cure-wounds', '5d8', '1d8'],
      ['regenerate', '4d8+15', undefined], // 同上
    ];
    for (const [id, expr, upcast] of expected) {
      const spell = healingSpell(id);
      expect(spell.healing?.expr, `${id} 治疗量`).toBe(expr);
      expect(spell.healing?.upcastPerLevel, `${id} 升环增量`).toBe(upcast);
    }
  });

  it('有升环增量的 5 条不再留「升环仅提升治疗量，未计入 damage」这句已失效的备注', () => {
    for (const id of [
      'cure-wounds',
      'healing-word',
      'prayer-of-healing',
      'mass-healing-word',
      'mass-cure-wounds',
    ]) {
      expect(healingSpell(id).notes ?? '').not.toContain('未计入 damage');
    }
  });

  it('真实数据 + 引擎：升环施疗伤术从 2d8 变 4d8', () => {
    const cast = (slotLevel: number) =>
      resolveCast({
        spell: healingSpell('cure-wounds'),
        caster: {
          spellcastingMod: 3,
          proficiencyBonus: 2,
          conditions: [],
          characterLevel: 3,
        },
        casterTokenId: 'pc:m1',
        slotLevel,
        targets: [{ tokenId: 'pc:m2', name: '受伤的同伴', ac: 12, conditions: [] }],
      });
    expect(cast(1).targets[0]?.healing?.expr).toBe('2d8');
    expect(cast(2).targets[0]?.healing?.expr).toBe('4d8');
    expect(cast(3).targets[0]?.healing?.expr).toBe('6d8');
  });
});
