import { describe, expect, it } from 'vitest';
import { tickConditionRounds } from './conditions.js';
import {
  clearedAt,
  conditionExpiresAt,
  planSpellEffects,
  SPELL_EFFECTS,
  spellExpiresOn,
  spellModelStatusOf,
} from './spell-effects.js';

/**
 * P2-16（task-35）：**「豁免失败就上状态」机制化** —— 一次覆盖零效果名单里最大的一块。
 *
 * ## 原文出处
 * 逐条回核 **PHB 2024 中文 chm**：
 * `00.development/refs/DND5e_chm_full/玩家手册2024/法术详述/{0环,一环,二环,三环}.htm`（GBK 编码）。
 * 每条映射自己的注释里都抄了对应原文，**改判据之前先回去看那一页**。
 *
 * ## 本文件钉住三件事（对应任务的「反向断言」）
 * 1. **豁免成功不落状态**（最容易写成「无条件落状态」的地方）；
 * 2. **只落原文说的那个状态**（例：`sleep` 只落失能，**不**顺带落目盲/昏迷）；
 * 3. **到期真的消失**：`rounds` 型由 `tickConditionRounds` 逐回合递减清零；
 *    **专注型由 `socket.ts` 按 `condition.spellId` 清**（那条「先红后绿」的用例在
 *    `combat-gateway.test.ts` 的 `P2-16` describe 里）。
 */

const plan = (spellId: string, saveFailed: boolean) =>
  planSpellEffects({ spellId, saveFailed, casterDexMod: 2 });

/** 本任务采纳的 10 条（每条都能干净落到现有 15 个条件 id 上） */
const ADOPTED = [
  'sleep',
  'color-spray',
  'command',
  'charm-person',
  'suggestion',
  'fear',
  'hypnotic-pattern',
  'tasha-s-hideous-laughter',
  'grease',
  'calm-emotions',
] as const;

describe('P2-16 采纳名单：10 条都进了映射表，且都要求「豁免失败」', () => {
  it('每条都是 `modeled`（清单上会离开「零效果」那一栏）', () => {
    for (const id of ADOPTED) {
      expect(spellModelStatusOf({ id, name: id }).kind, id).toBe('modeled');
      expect(SPELL_EFFECTS[id], id).toBeDefined();
    }
  });

  it('**每条都 `requiresFailedSave: true`**（这就是「不比原文强」的开关）', () => {
    for (const id of ADOPTED) {
      expect(SPELL_EFFECTS[id]?.requiresFailedSave, id).toBe(true);
    }
  });
});

describe('P2-16 落的状态与原文一致（逐条）', () => {
  const cases: Array<{
    id: string;
    conditions: string[];
    rounds?: Array<number | undefined>;
    why: string;
  }> = [
    {
      id: 'sleep',
      conditions: ['incapacitated'],
      rounds: [1],
      why: '第一次失败＝失能（第二次才是昏迷；重掷层本轮不做）',
    },
    { id: 'color-spray', conditions: ['blinded'], rounds: [1], why: '2024 无 stunned 分支' },
    { id: 'command', conditions: ['prone'], rounds: [1], why: '只建模「趴下 Grovel」' },
    { id: 'charm-person', conditions: ['charmed'], why: '1 小时非专注' },
    { id: 'suggestion', conditions: ['charmed'], why: '专注至多 8 小时' },
    { id: 'fear', conditions: ['frightened'], why: '专注' },
    { id: 'hypnotic-pattern', conditions: ['charmed', 'incapacitated'], why: '原文两个都给' },
    {
      id: 'tasha-s-hideous-laughter',
      conditions: ['incapacitated', 'prone'],
      why: '原文失能 + 倒地',
    },
    { id: 'grease', conditions: ['prone'], rounds: [10], why: '1 分钟 = 10 轮' },
  ];

  for (const c of cases) {
    it(`${c.id} → ${c.conditions.join(' + ')}（${c.why}）`, () => {
      const planFailed = plan(c.id, true);
      expect(planFailed, c.id).not.toBeNull();
      expect(planFailed!.conditions.map((x) => x.id).sort()).toEqual([...c.conditions].sort());
      if (c.rounds !== undefined) {
        expect(planFailed!.conditions.map((x) => x.rounds)).toEqual(c.rounds);
      }
    });
  }

  it('`calm-emotions` 是**压制**（不是施加）：charmed + frightened，且模式是 `all`', () => {
    const r = plan('calm-emotions', true);
    expect(r?.removesConditions).toEqual(['charmed', 'frightened']);
    expect(r?.removesMode).toBe('all');
    expect(r?.conditions).toEqual([]); // 它**不**给人挂状态
  });
});

describe('P2-16 反向断言①：**豁免成功就不落状态**', () => {
  for (const id of ADOPTED) {
    it(`${id}：豁免成功 → 什么都不落`, () => {
      const r = plan(id, false);
      // 豁免成功时：
      // - 施加型（本批除 calm-emotions）→ 没有任何条件
      // - calm-emotions → 也不压制（原文：豁免成功就没事）
      expect(r?.conditions ?? [], id).toEqual([]);
      if (id !== 'calm-emotions') {
        expect(r?.removesConditions, id).toBeUndefined();
      }
    });
  }
});

describe('P2-16 反向断言②：**只落原文说的那个**', () => {
  it('`sleep` 不顺手给昏迷、也不给目盲/麻痹', () => {
    const ids = plan('sleep', true)!.conditions.map((c) => c.id);
    expect(ids).toContain('incapacitated');
    for (const forbidden of ['unconscious', 'blinded', 'paralyzed', 'prone']) {
      expect(ids, forbidden).not.toContain(forbidden);
    }
  });

  it('`color-spray` 不给 stunned（2024 版没有那个分支）', () => {
    expect(plan('color-spray', true)!.conditions.map((c) => c.id)).toEqual(['blinded']);
  });

  it('`hypnotic-pattern` 两个状态都给，但不多给（exactly 2）', () => {
    expect(
      plan('hypnotic-pattern', true)!
        .conditions.map((c) => c.id)
        .sort(),
    ).toEqual(['charmed', 'incapacitated']);
  });
});

describe('P2-16 反向断言③：**到期真的消失**（`rounds` 那条路）', () => {
  it('`rounds: 1`（七彩喷射）→ 推进一步就没了', () => {
    const conditions = plan('color-spray', true)!.conditions.map((c) => ({
      id: c.id,
      label: '目盲',
      rounds: c.rounds,
    }));
    const { next, expired } = tickConditionRounds(conditions as never);
    expect(next).toHaveLength(0);
    expect(expired).toHaveLength(1);
  });

  it('`rounds: 10`（油腻术）→ 推进 9 次还在、第 10 次消失', () => {
    let current: Array<{ id?: string; label: string; rounds?: number }> = plan(
      'grease',
      true,
    )!.conditions.map((c) => ({
      id: c.id,
      label: '倒地',
      rounds: c.rounds,
    }));
    for (let i = 0; i < 9; i += 1) {
      current = tickConditionRounds(current as never).next as typeof current;
    }
    expect(current, '第 9 轮还在').toHaveLength(1);
    const done = tickConditionRounds(current as never);
    expect(done.next, '第 10 轮消失').toHaveLength(0);
  });
});

describe('P2-19：到期档的唯一判据 `clearedAt` / `conditionExpiresAt`', () => {
  it('档位语义：长休清全部、短休清 short_rest+used、专注清 concentration+used', () => {
    expect(clearedAt('short_rest', 'long_rest')).toBe(true);
    expect(clearedAt('concentration', 'long_rest')).toBe(true);
    expect(clearedAt('short_rest', 'short_rest')).toBe(true);
    expect(clearedAt('concentration', 'short_rest')).toBe(false);
    expect(clearedAt('concentration', 'concentration')).toBe(true);
    expect(clearedAt('short_rest', 'concentration')).toBe(false);
    expect(clearedAt(undefined, 'long_rest')).toBe(false); // 没有档位 = 不清
  });

  it('`charm-person` 挂在 `short_rest` 档上（条件靠 `spellId` 反查）', () => {
    expect(spellExpiresOn('charm-person')).toBe('short_rest');
    expect(conditionExpiresAt({ spellId: 'charm-person' }, 'short_rest')).toBe(true);
    expect(conditionExpiresAt({ spellId: 'charm-person' }, 'concentration')).toBe(false);
  });

  it('**零迁移**：没有 `spellId` 的旧条件一律不动', () => {
    expect(conditionExpiresAt({}, 'long_rest')).toBe(false);
    expect(conditionExpiresAt({ spellId: undefined }, 'long_rest')).toBe(false);
  });
});

describe('P2-16：本轮**不做**的那些——理由写在数据与用例里，不默默省略', () => {
  it('`ray-of-enfeeblement` / `sanctuary` / `slow` / `stinking-cloud` 等仍未建模（不做，不是漏做）', () => {
    for (const id of [
      'ray-of-enfeeblement', // 力量检定**劣势** + 伤害骰 −1d8：不是条件
      'sanctuary', // 攻击**方**判定：缺攻击侧 hook（同 shield 的反应窗口）
      'slow', // 速度/AC/反应/多动作整套：无状态可落
      'stinking-cloud', // 状态由「回合开始时在云内」触发：区域触发，不是施法豁免
      'zone-of-truth', // 2024 版不落条件
      'friends', // 2024 版不落条件
      'counterspell', // 反应窗口
      'levitate', // 位移模型
      'gust-of-wind', // 位移模型
      'bestow-curse', // 需「指定一种能力劣势」
      'crown-of-madness', // 需「被迫攻击最近者」= 行为指令
      'enlarge-reduce', // 体型与伤害骰
    ]) {
      expect(spellModelStatusOf({ id, name: id }).kind, id).not.toBe('modeled');
    }
  });

  it('`dragon-s-breath` / `chromatic-orb`：**数据里缺 `damage`** → 只记录 + 钉住，不照错数据实现', () => {
    // 这两条 `resolution` 是 attack/save，按原文是**伤害法术**，但 `mechanics.json` 里没有 `damage` 字段
    // → 清单把它们归到「零效果」。**引擎不照错数据实现**（没有把它们硬塞成伤害法术）。
    expect(SPELL_EFFECTS['dragon-s-breath']).toBeUndefined();
    expect(SPELL_EFFECTS['chromatic-orb']).toBeUndefined();
  });
});
