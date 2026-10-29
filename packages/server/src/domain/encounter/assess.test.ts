import { describe, expect, it } from 'vitest';
import { EncounterAssessmentSchema, type EncounterInput } from '@behindveil/shared';
import { assessEncounter } from './assess.js';

/**
 * 战斗遭遇构建评估（5e 2024《城主指南》「战斗遭遇」）。
 *
 * 这里钉的全是规则书里能直接核对的数字：
 * - 三个范例的预算（200 / 1125 / 46800）与范例里的花费组合；
 * - 「花费 ≤ 哪一档整队预算就回推成哪档」的实际难度口径；
 * - 四条 troubleshooting 提示（超预算 / CR 认不出 / 大量生物 / 强大生物）。
 *
 * 评估是确定性计算，不许有随机、不许读盘——所以每个用例都直接比字面值。
 */

/** 规则书范例 1：四名 1 级角色、低难度 */
const PARTY_4x1 = [1, 1, 1, 1];

function input(over: Partial<EncounterInput> = {}): EncounterInput {
  return { partyLevels: PARTY_4x1, difficulty: 'low', monsters: [], ...over };
}

describe('规则书范例的预算与花费', () => {
  it('范例 1：4×1 级低难度预算 200；2 只巨黄蜂（CR 1/2）正好花完', () => {
    const result = assessEncounter(input({ monsters: [{ cr: '1/2', count: 2 }] }));
    expect(result.budget).toBe(200);
    expect(result.spent).toBe(200);
    expect(result.remaining).toBe(0);
    expect(result.ratio).toBe(1);
    expect(result.overBudget).toBe(false);
    expect(result.actualDifficulty).toBe('low');
    expect(result.unknownCrs).toEqual([]);
    expect(result.notes).toEqual([]);
  });

  it('范例 1：1 只熊地精武者（CR 1）也正好 200', () => {
    expect(assessEncounter(input({ monsters: [{ cr: '1', count: 1 }] })).spent).toBe(200);
  });

  it('范例 1：6 只枯枝怪（CR 1/8）花 150，剩 50', () => {
    const result = assessEncounter(input({ monsters: [{ cr: '1/8', count: 6 }] }));
    expect(result.spent).toBe(150);
    expect(result.remaining).toBe(50);
    expect(result.ratio).toBe(0.75);
  });

  it('范例 2：5×3 级中等难度预算 1125；2 诺斯怪 + 9 蚊蝠正好花完', () => {
    const result = assessEncounter({
      partyLevels: [3, 3, 3, 3, 3],
      difficulty: 'moderate',
      monsters: [
        { cr: '2', count: 2 },
        { cr: '1/8', count: 9 },
      ],
    });
    expect(result.budget).toBe(1125);
    expect(result.spent).toBe(1125);
    expect(result.ratio).toBe(1);
    expect(result.overBudget).toBe(false);
    expect(result.actualDifficulty).toBe('moderate');
  });

  it('范例 2：尸妖 + 战马骷髅 + 6 骷髅 = 1100，未超预算', () => {
    const result = assessEncounter({
      partyLevels: [3, 3, 3, 3, 3],
      difficulty: 'moderate',
      monsters: [
        { cr: '3', count: 1 },
        { cr: '1/2', count: 1 },
        { cr: '1/4', count: 6 },
      ],
    });
    expect(result.spent).toBe(1100);
    expect(result.remaining).toBe(25);
    expect(result.overBudget).toBe(false);
  });

  it('范例 3：6×15 级高难度预算 46800；2 红龙 + 2 火巨人 = 46000', () => {
    const result = assessEncounter({
      partyLevels: [15, 15, 15, 15, 15, 15],
      difficulty: 'high',
      monsters: [
        { cr: '17', count: 2 },
        { cr: '9', count: 2 },
      ],
    });
    expect(result.budget).toBe(46800);
    expect(result.spent).toBe(46000);
    expect(result.remaining).toBe(800);
    expect(result.ratio).toBe(0.98);
    expect(result.overBudget).toBe(false);
    expect(result.actualDifficulty).toBe('high');
  });

  it('花到正好等于高难度预算时，反推仍是 high', () => {
    const result = assessEncounter({
      partyLevels: [15, 15, 15, 15, 15, 15],
      difficulty: 'high',
      monsters: [
        { cr: '17', count: 2 },
        { cr: '9', count: 2 },
        { cr: '3', count: 1 },
        { cr: '1/2', count: 1 },
      ],
    });
    expect(result.spent).toBe(46800);
    expect(result.overBudget).toBe(false);
    expect(result.actualDifficulty).toBe('high');
  });
});

describe('超预算与剩余', () => {
  it('超预算时 remaining 为负、ratio > 1、overBudget 为真，并给出中文提示', () => {
    // 2 只 CR 1（400 XP）对 200 预算：超 200，且 CR 不高于 1 级，只该出「超预算」一条提示
    const result = assessEncounter(input({ monsters: [{ cr: '1', count: 2 }] }));
    expect(result.budget).toBe(200);
    expect(result.spent).toBe(400);
    expect(result.remaining).toBe(-200);
    expect(result.ratio).toBe(2);
    expect(result.overBudget).toBe(true);
    expect(result.actualDifficulty).toBe('high');
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toContain('超出');
    expect(result.notes[0]).toContain('200');
  });
});

describe('无法识别的挑战等级不静默丢弃', () => {
  it('未知 CR 进 unknownCrs 且不计花费，提示里点名', () => {
    const result = assessEncounter(input({ monsters: [{ cr: 'boss', count: 2 }] }));
    expect(result.spent).toBe(0);
    expect(result.remaining).toBe(200);
    expect(result.ratio).toBe(0);
    expect(result.unknownCrs).toEqual(['boss']);
    expect(result.notes.some((n) => n.includes('无法识别') && n.includes('boss'))).toBe(true);
  });

  it('超出现有 CR 表（31）同样算无法识别', () => {
    const result = assessEncounter(input({ monsters: [{ cr: '31', count: 1 }] }));
    expect(result.unknownCrs).toEqual(['31']);
    expect(result.spent).toBe(0);
  });

  it('同一种未知 CR 只报一次', () => {
    const result = assessEncounter(
      input({
        monsters: [
          { cr: 'boss', count: 1 },
          { cr: 'boss', count: 3 },
        ],
      }),
    );
    expect(result.unknownCrs).toEqual(['boss']);
  });

  it('已知与未知混在一起：已知照常记账，未知列出来', () => {
    const result = assessEncounter(
      input({
        monsters: [
          { cr: 'boss', count: 1 },
          { cr: '1', count: 2 },
        ],
      }),
    );
    expect(result.spent).toBe(400);
    expect(result.overBudget).toBe(true);
    expect(result.unknownCrs).toEqual(['boss']);
  });
});

describe('实际难度反推（花费对着整队 low / moderate 预算比）', () => {
  const cases: Array<{ spent: number; expected: string }> = [
    { spent: 0, expected: 'low' },
    { spent: 150, expected: 'low' },
    { spent: 200, expected: 'low' }, // == 低难度整队预算
    { spent: 210, expected: 'moderate' }, // 超过 low，仍未到 moderate
    { spent: 300, expected: 'moderate' }, // == 中等难度整队预算
    { spent: 310, expected: 'high' },
    { spent: 500, expected: 'high' },
  ];

  const monstersFor = (spent: number): EncounterInput['monsters'] => {
    switch (spent) {
      case 0:
        return [];
      case 150:
        return [{ cr: '1/8', count: 6 }];
      case 200:
        return [{ cr: '1', count: 1 }];
      case 210:
        return [
          { cr: '1', count: 1 },
          { cr: '0', count: 1 },
        ];
      case 300:
        return [{ cr: '1/2', count: 3 }];
      case 310:
        return [
          { cr: '1/2', count: 3 },
          { cr: '0', count: 1 },
        ];
      default:
        return [
          { cr: '1', count: 2 },
          { cr: '1/2', count: 1 },
        ];
    }
  };

  for (const { spent, expected } of cases) {
    it(`花费 ${spent} 点 → ${expected}`, () => {
      const result = assessEncounter(input({ monsters: monstersFor(spent) }));
      expect(result.spent).toBe(spent);
      expect(result.actualDifficulty).toBe(expected);
    });
  }

  it('目标难度选高了但花得少：实际难度如实回落到 low', () => {
    const result = assessEncounter({
      partyLevels: PARTY_4x1,
      difficulty: 'high',
      monsters: [{ cr: '1/2', count: 2 }],
    });
    expect(result.budget).toBe(400);
    expect(result.ratio).toBe(0.5);
    expect(result.actualDifficulty).toBe('low');
  });

  it('混级队伍按各自等级求和预算（[1,5] 低难度 = 550）', () => {
    const result = assessEncounter({
      partyLevels: [1, 5],
      difficulty: 'low',
      monsters: [
        { cr: '1', count: 2 },
        { cr: '1/2', count: 1 },
      ],
    });
    expect(result.budget).toBe(550);
    expect(result.spent).toBe(500);
    expect(result.actualDifficulty).toBe('low');
  });

  it('预算为 0（防御分支）：ratio 为 null，花费照常记', () => {
    const result = assessEncounter({
      partyLevels: [],
      difficulty: 'low',
      monsters: [{ cr: '1', count: 1 }],
    });
    expect(result.budget).toBe(0);
    expect(result.spent).toBe(200);
    expect(result.ratio).toBeNull();
    expect(result.overBudget).toBe(true);
    expect(result.actualDifficulty).toBe('high');
  });
});

describe('troubleshooting 提示（城主指南「解决问题」）', () => {
  it('生物数超过角色数两倍时提示「大量生物」，正好两倍不提示', () => {
    const nine = assessEncounter(input({ monsters: [{ cr: '0', count: 9 }] }));
    expect(nine.notes.some((n) => n.includes('两倍'))).toBe(true);
    const eight = assessEncounter(input({ monsters: [{ cr: '0', count: 8 }] }));
    expect(eight.notes.some((n) => n.includes('两倍'))).toBe(false);
  });

  it('出现 CR 高于队伍等级的怪物时提示「强大生物」，点名怪物的名字', () => {
    const result = assessEncounter(input({ monsters: [{ cr: '2', count: 1, name: '食人魔' }] }));
    const note = result.notes.find((n) => n.includes('高于队伍等级'));
    expect(note).toBeDefined();
    expect(note).toContain('食人魔');
    expect(note).toContain('CR 2');
  });

  it('CR 等于队伍等级不算「高于」，不提示', () => {
    const result = assessEncounter(input({ monsters: [{ cr: '1', count: 1 }] }));
    expect(result.notes.some((n) => n.includes('高于队伍等级'))).toBe(false);
  });

  it('混级队伍取队内最高等级作参照（[1,5] 遇 CR 4 不提示、CR 6 提示）', () => {
    const crLow = assessEncounter({
      partyLevels: [1, 5],
      difficulty: 'low',
      monsters: [{ cr: '4', count: 1 }],
    });
    expect(crLow.notes.some((n) => n.includes('高于队伍等级'))).toBe(false);
    const crHigh = assessEncounter({
      partyLevels: [1, 5],
      difficulty: 'low',
      monsters: [{ cr: '6', count: 1 }],
    });
    expect(crHigh.notes.some((n) => n.includes('高于队伍等级'))).toBe(true);
  });

  it('强大生物超过 3 种时提示里只列前 3 种，并补「等 N 项」', () => {
    const result = assessEncounter(
      input({
        monsters: [
          { cr: '2', count: 1, name: '甲' },
          { cr: '3', count: 1, name: '乙' },
          { cr: '4', count: 1, name: '丙' },
          { cr: '5', count: 1, name: '丁' },
        ],
      }),
    );
    const note = result.notes.find((n) => n.includes('高于队伍等级')) ?? '';
    expect(note).toContain('甲 (CR 2)');
    expect(note).toContain('等 4 项');
    expect(note).not.toContain('丁 (CR 5)');
  });

  it('提示超过 160 字时截断（契约上限：note ≤160）', () => {
    const longName = '怪'.repeat(60);
    const result = assessEncounter(
      input({
        monsters: [
          { cr: '2', count: 1, name: longName },
          { cr: '3', count: 1, name: longName },
          { cr: '4', count: 1, name: longName },
        ],
      }),
    );
    const note = result.notes.find((n) => n.includes('高于队伍等级')) ?? '';
    expect(note.length).toBe(160);
    expect(note.endsWith('…')).toBe(true);
  });

  it('四条提示可以同时出现，且顺序稳定', () => {
    const result = assessEncounter(
      input({
        monsters: [
          { cr: '2', count: 1, name: '食人魔' },
          { cr: 'boss', count: 2 },
          { cr: '0', count: 9 },
        ],
      }),
    );
    expect(result.notes).toHaveLength(4);
    expect(result.notes[0]).toContain('超出');
    expect(result.notes[1]).toContain('无法识别');
    expect(result.notes[2]).toContain('两倍');
    expect(result.notes[3]).toContain('高于队伍等级');
  });

  it('干净的一场遭遇（恰好卡预算）没有提示', () => {
    const result = assessEncounter(input({ monsters: [{ cr: '1/2', count: 2 }] }));
    expect(result.notes).toEqual([]);
  });
});

describe('契约与纯度', () => {
  it('输出能过 EncounterAssessmentSchema（含极端输入）', () => {
    const samples: EncounterInput[] = [
      input(),
      input({ monsters: [{ cr: '1/2', count: 2 }] }),
      input({
        monsters: [
          { cr: '30', count: 50 },
          { cr: 'boss', count: 2 },
          { cr: 'cr99', count: 1 },
        ],
      }),
      { partyLevels: [], difficulty: 'moderate', monsters: [] },
    ];
    for (const sample of samples) {
      const result = assessEncounter(sample);
      expect(() => EncounterAssessmentSchema.parse(result)).not.toThrow();
      for (const note of result.notes) expect(note.length).toBeLessThanOrEqual(160);
      expect(result.notes.length).toBeLessThanOrEqual(10);
    }
  });

  it('不修改入参，且同样输入永远同样输出', () => {
    const sample = input({
      monsters: [
        { cr: '1', count: 2 },
        { cr: 'boss', count: 1 },
      ],
    });
    const snapshot = JSON.parse(JSON.stringify(sample)) as unknown;
    const a = assessEncounter(sample);
    const b = assessEncounter(sample);
    expect(JSON.parse(JSON.stringify(sample))).toEqual(snapshot);
    expect(a).toEqual(b);
  });
});
