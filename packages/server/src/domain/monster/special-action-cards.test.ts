import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MonsterCardSchema, type MonsterAction, type MonsterCard } from '@behindveil/shared';

/**
 * 怪物卡特殊动作的**数值回核**（M25 / P1-1）。
 *
 * 为什么单独一个文件：任务要求「每张有特殊动作的卡的数值必须回核原文，不得凭记忆」。
 * 这里把回核结论**钉成断言**——以后有人改卡（或改错），失败信息直接指出哪一项与原文不符。
 *
 * 两层校验：
 * 1. **钉死数值**（永远跑）：与 `00.development/lmop-raw/LMoP-原文-英文.md` 逐条核对的结果；
 * 2. **原文对照**（参考文本存在时才跑）：把关键数字回查那份 markdown。
 *    第二层只在本地开发环境有意义（`00.development/` 不入库），所以用 `existsSync` 兜底，
 *    不让「参考文本不在」变成假红。
 *
 * 回核时发现的三处与任务描述不符（**按原文**，已在交付说明里报告）：
 * - 毒息是 **30 尺锥、DC 14 体质**（不是 15 尺 / DC 11）；
 * - 腐化凝视是 **DC 12 体质、只造成伤害**（原文没有中毒状态）；
 * - 生命汲取是 **+5 命中 3d8+3**，命中后 DC 13 体质减**生命上限**（不是豁免起手 4d8+3、不回血）。
 */

const CARDS_DIR = join(process.cwd(), 'examples', 'monster-cards');
const REFERENCE = join(process.cwd(), '00.development', 'lmop-raw', 'LMoP-原文-英文.md');

function loadCard(id: string): MonsterCard {
  const raw = JSON.parse(readFileSync(join(CARDS_DIR, `${id}.json`), 'utf8')) as unknown;
  const parsed = MonsterCardSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${id} 卡不合法：${parsed.error.issues[0]?.message}`);
  return parsed.data;
}

function actionOf(card: MonsterCard, actionId: string): MonsterAction {
  const found = card.actions?.find((a) => a.id === actionId);
  if (found === undefined) throw new Error(`${card.id} 缺动作 ${actionId}`);
  return found;
}

describe('怪物卡特殊动作：数值回核（LMoP 原文）', () => {
  it('44 张卡全部仍然合法；只有 4 张带 actions（老卡零迁移）', () => {
    const files = readdirSync(CARDS_DIR).filter((f) => f.endsWith('.json'));
    expect(files).toHaveLength(44);
    const withActions: string[] = [];
    for (const file of files) {
      const parsed = MonsterCardSchema.safeParse(
        JSON.parse(readFileSync(join(CARDS_DIR, file), 'utf8')) as unknown,
      );
      expect(parsed.success, `${file} 应仍然合法`).toBe(true);
      if (parsed.success && parsed.data.actions !== undefined) withActions.push(parsed.data.id);
    }
    expect(withActions.sort()).toEqual(['nothic', 'spectator', 'wraith', 'young-green-dragon']);
  });

  it('毒牙毒息：30 尺锥、DC 14 体质、12d6 毒素、成功半伤、充能 5–6、替代攻击动作', () => {
    const breath = actionOf(loadCard('young-green-dragon'), 'poison-breath');
    expect(breath.kind).toBe('save');
    expect(breath.area).toEqual({
      shape: 'cone',
      ft: 30,
      widthFt: 30,
      originIncluded: false,
    });
    expect(breath.save).toEqual({ ability: 'con', dc: 14 });
    expect(breath.damage).toEqual({ expr: '12d6', type: 'poison', halfOnSuccess: true });
    expect(breath.recharge).toEqual({ min: 5 });
    expect(breath.consumesTurn).toBe(true);
  });

  it('诺西克腐化凝视：30 尺单体、DC 12 体质、3d6 黯蚀、**无附加状态**', () => {
    const gaze = actionOf(loadCard('nothic'), 'rotting-gaze');
    expect(gaze.kind).toBe('save');
    expect(gaze.rangeFt).toBe(30);
    expect(gaze.area).toBeUndefined(); // 单体，不是区域
    expect(gaze.save).toEqual({ ability: 'con', dc: 12 });
    expect(gaze.damage).toEqual({ expr: '3d6', type: 'necrotic' });
    // 原文没有「中毒」也没有「直到下回合结束」——不写才是对的
    expect(gaze.condition).toBeUndefined();
  });

  it('旁观者眼波：90 尺、每回合至多 2 道、DC 13、致伤 3d10 半伤、麻痹/恐惧各 1 分钟', () => {
    const rays = actionOf(loadCard('spectator'), 'eye-rays');
    expect(rays.kind).toBe('rays');
    expect(rays.rangeFt).toBe(90);
    expect(rays.raysPerTurn).toBe(2);
    expect(rays.rays?.map((r) => r.id)).toEqual(['wounding', 'paralyzing', 'fear', 'confusion']);
    for (const ray of rays.rays ?? []) {
      expect(ray.save.dc).toBe(13);
      expect(ray.save.ability === 'con' || ray.save.ability === 'wis').toBe(true);
    }
    expect(rays.rays?.[0]?.damage).toEqual({
      expr: '3d10',
      type: 'necrotic',
      halfOnSuccess: true,
    });
    expect(rays.rays?.[1]?.condition).toMatchObject({ id: 'paralyzed', rounds: 10 });
    expect(rays.rays?.[2]?.condition).toMatchObject({ id: 'frightened', rounds: 10 });
    // 困惑射线引擎不建模乱走 → 留有如实交代，而不是编一个错状态
    expect(rays.rays?.[3]?.condition).toBeUndefined();
    expect(rays.rays?.[3]?.notes ?? '').not.toBe('');
  });

  it('怨灵生命汲取：+5 命中 3d8+3 黯蚀，命中后 DC 13 体质降生命上限，且**不回血**', () => {
    const drain = actionOf(loadCard('wraith'), 'life-drain');
    expect(drain.kind).toBe('attack');
    expect(drain.attackBonus).toBe(5);
    expect(drain.damage).toEqual({ expr: '3d8+3', type: 'necrotic' });
    expect(drain.rider).toEqual({ save: { ability: 'con', dc: 13 }, effect: 'reduce-hp-max' });
    // 「回复一半伤害」不在原文里：卡上不该有任何治疗语义
    expect(JSON.stringify(drain)).not.toContain('heal');
  });

  it('每条动作的形状自洽：kind 与它该有的字段配套', () => {
    for (const id of ['young-green-dragon', 'nothic', 'spectator', 'wraith']) {
      const card = loadCard(id);
      for (const action of card.actions ?? []) {
        if (action.kind === 'save') expect(action.save).toBeDefined();
        if (action.kind === 'rays') {
          expect(action.rays?.length ?? 0).toBeGreaterThan(0);
          expect(action.raysPerTurn).toBeDefined();
        }
        if (action.kind === 'attack') expect(action.attackBonus).toBeDefined();
        if (action.kind !== 'rays') expect(action.damage).toBeDefined();
      }
    }
  });

  it.runIf(existsSync(REFERENCE))('关键数字能在原文里找到（毒息/凝视/生命汲取/眼波）', () => {
    const text = readFileSync(REFERENCE, 'utf8');
    // 毒息：30 尺锥、DC 14 体质、12d6、半伤、充能
    expect(text).toMatch(/Poison Breath[\s\S]{0,120}30-foot cone/);
    expect(text).toMatch(
      /Poison Breath[\s\S]{0,300}DC 14 Constitution saving throw[\s\S]{0,80}42 \(12d6\) poison damage/,
    );
    // 腐化凝视：DC 12 体质、3d6
    expect(text).toMatch(
      /Rotting Gaze[\s\S]{0,400}DC 12 Constitution saving throw[\s\S]{0,80}10 \(3d6\) necrotic damage/,
    );
    // 生命汲取：+5 命中、3d8+3、DC 13 体质、生命上限降低
    expect(text).toMatch(
      /Life Drain[\s\S]{0,300}DC 13 Constitution saving throw[\s\S]{0,120}hit point maximum is reduced/,
    );
    // 眼波：至多两道、DC 13、致伤 3d10
    expect(text).toMatch(/Eye Rays[\s\S]{0,200}up to two/);
    expect(text).toMatch(
      /Wounding Ray[\s\S]{0,200}DC 13 Constitution saving throw[\s\S]{0,120}16 \(3d10\) necrotic damage/,
    );
  });
});
