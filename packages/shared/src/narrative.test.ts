import { describe, expect, it } from 'vitest';
import {
  CharacterCardV3Schema,
  AidleCardExtensionsSchema,
  SessionSchema,
  SessionSettingsSchema,
} from './domain.js';
import {
  NarrativeGuidanceSchema,
  NarrativeProgressSchema,
  emptyNarrativeProgress,
} from './narrative.js';

/**
 * M14 契约层（T-M14-02/03）。
 *
 * 核心要求是**向后兼容**（决议 4）：不填 narrative 的旧卡、缺 narrativeProgress
 * 的旧存档都必须照常解析，行为等同 v3.0。这里把「不填也能过」钉成测试。
 */

function baseCard(extensions: unknown): unknown {
  return {
    spec: 'chara_card_v3',
    data: {
      name: '守秘人',
      description: '你是守秘人。',
      scenario: '',
      first_mes: '',
      mes_example: '',
      extensions,
    },
  };
}

describe('NarrativeGuidanceSchema', () => {
  it('空对象合法（所有字段都有缺省）', () => {
    const parsed = NarrativeGuidanceSchema.parse({});
    expect(parsed.acts).toEqual([]);
    expect(parsed.beats).toEqual([]);
    expect(parsed.duties).toEqual([]);
    expect(parsed.opening).toBe('');
  });

  it('完整模组：幕 + 节点 + 职责 + 护栏', () => {
    const parsed = NarrativeGuidanceSchema.parse({
      duties: ['每幕至少推进一个节点'],
      acts: [{ id: 'act1', title: '地精之箭', goal: '救出西尔达', exitCriteria: '抵达凡达林' }],
      beats: [
        {
          id: 'b1',
          actId: 'act1',
          title: '伏击',
          goal: '让玩家发现死马',
          checkHints: ['察觉埋伏 DC13'],
          adviseCheck: true,
        },
      ],
      styleGuards: { repeatWindow: 4 },
      opening: '从高路开始。',
    });
    expect(parsed.acts).toHaveLength(1);
    expect(parsed.beats[0]?.actId).toBe('act1');
    expect(parsed.styleGuards?.repeatWindow).toBe(4);
    // 未显式给的护栏取缺省
    expect(parsed.styleGuards?.forbidVerbatimRepeat).toBe(true);
  });

  it('beat 指向不存在的 act 时报错（模组作者最常见的引用错误）', () => {
    const r = NarrativeGuidanceSchema.safeParse({
      acts: [{ id: 'act1', title: 'A', goal: 'g' }],
      beats: [{ id: 'b1', actId: 'act-typo', title: 'B', goal: 'g' }],
    });
    expect(r.success).toBe(false);
    const msg = r.success ? '' : r.error.issues.map((i) => i.message).join(';');
    expect(msg).toContain('act-typo');
  });

  it('重复 act id 报错', () => {
    const r = NarrativeGuidanceSchema.safeParse({
      acts: [
        { id: 'dup', title: 'A', goal: 'g' },
        { id: 'dup', title: 'B', goal: 'g' },
      ],
    });
    expect(r.success).toBe(false);
    expect(r.success ? '' : r.error.issues.map((i) => i.message).join(';')).toContain('重复');
  });

  it('重复 beat id 报错', () => {
    const r = NarrativeGuidanceSchema.safeParse({
      acts: [{ id: 'a', title: 'A', goal: 'g' }],
      beats: [
        { id: 'dup', actId: 'a', title: 'B1', goal: 'g' },
        { id: 'dup', actId: 'a', title: 'B2', goal: 'g' },
      ],
    });
    expect(r.success).toBe(false);
  });

  it('不含任何数值字段（决议 2 红线：只承载叙事结构）', () => {
    const parsed = NarrativeGuidanceSchema.parse({
      acts: [{ id: 'a', title: 'A', goal: 'g' }],
      beats: [{ id: 'b', actId: 'a', title: 'B', goal: 'g' }],
    });
    // 契约形状里不该出现 hp/dc/roll 之类；这里做结构断言
    const keys = Object.keys(parsed);
    expect(keys).not.toContain('hp');
    expect(keys).not.toContain('dc');
    const beatKeys = Object.keys(parsed.beats[0] ?? {});
    for (const forbidden of ['hp', 'san', 'current', 'value', 'amount', 'dc', 'dice', 'roll']) {
      expect(beatKeys).not.toContain(forbidden);
    }
  });
});

describe('向后兼容（决议 4：不 bump MODULE_API_VERSION）', () => {
  it('旧卡 extensions 不带 narrative 照常解析', () => {
    const r = CharacterCardV3Schema.safeParse(baseCard({ aidle: { rulebook: 'dnd5e' } }));
    expect(r.success).toBe(true);
    expect(r.success ? r.data.data.extensions.aidle?.narrative : 'x').toBeUndefined();
  });

  it('新卡带 narrative 也能解析', () => {
    const r = CharacterCardV3Schema.safeParse(
      baseCard({
        aidle: {
          rulebook: 'dnd5e',
          narrative: { acts: [{ id: 'a', title: 'A', goal: 'g' }] },
        },
      }),
    );
    expect(r.success).toBe(true);
    expect(r.success ? r.data.data.extensions.aidle?.narrative?.acts : []).toHaveLength(1);
  });

  it('extensions 为空对象照常解析（既存契约：extensions 本身是必填键）', () => {
    // 注意：CharacterCardV3Schema.data.extensions 是必填的 looseObject，
    // 缺整个键会解析失败——这是 v3.0 既存契约，与 M14 无关，这里只钉住
    // 「空 extensions 可用」这条模组作者实际会遇到的最小形状。
    const r = CharacterCardV3Schema.safeParse(baseCard({}));
    expect(r.success).toBe(true);
    expect(r.success ? r.data.data.extensions.aidle : 'x').toBeUndefined();
  });

  it('AidleCardExtensionsSchema 单独解析旧形状', () => {
    expect(AidleCardExtensionsSchema.safeParse({ rulebook: 'coc7' }).success).toBe(true);
  });
});

describe('会话字段（T-M14-03 / T-M14-05）', () => {
  const baseSession = {
    id: 's_1',
    roomId: 'r_1',
    moduleRef: 'lmop@1.0.0',
    startedAt: '2026-10-27T00:00:00.000Z',
    endedAt: null,
    stateBoardVersion: 0,
    settings: {
      provider: 'openai-compat',
      model: 'm',
      temperature: 0.7,
      maxHistoryMessages: 40,
      worldBookBudgetTokens: 2000,
      scanDepth: 4,
    },
  };

  it('旧会话无 narrativeProgress 照常解析', () => {
    const r = SessionSchema.safeParse(baseSession);
    expect(r.success).toBe(true);
    expect(r.success ? r.data.narrativeProgress : 'x').toBeUndefined();
  });

  it('带 narrativeProgress 可解析', () => {
    const r = SessionSchema.safeParse({
      ...baseSession,
      narrativeProgress: { actId: 'a1', beatId: 'b1', visited: ['b0'] },
    });
    expect(r.success).toBe(true);
    expect(r.success ? r.data.narrativeProgress?.visited : []).toEqual(['b0']);
  });

  it('settings 的 narrativeGuidance / autoApplyFacts 均可选', () => {
    const old = SessionSettingsSchema.safeParse(baseSession.settings);
    expect(old.success).toBe(true);
    expect(old.success ? old.data.narrativeGuidance : 'x').toBeUndefined();

    const on = SessionSettingsSchema.safeParse({
      ...baseSession.settings,
      narrativeGuidance: true,
      autoApplyFacts: false,
    });
    expect(on.success).toBe(true);
    expect(on.success ? on.data.narrativeGuidance : false).toBe(true);
    expect(on.success ? on.data.autoApplyFacts : true).toBe(false);
  });
});

describe('NarrativeProgressSchema', () => {
  it('空进度形状', () => {
    const p = emptyNarrativeProgress();
    expect(p.actId).toBeNull();
    expect(p.beatId).toBeNull();
    expect(p.visited).toEqual([]);
    expect(NarrativeProgressSchema.safeParse(p).success).toBe(true);
  });

  it('updatedBy 只允许 kp / host（决议 1：Host 可覆盖）', () => {
    expect(
      NarrativeProgressSchema.safeParse({
        actId: 'a',
        beatId: null,
        visited: [],
        updatedBy: 'host',
      }).success,
    ).toBe(true);
    expect(
      NarrativeProgressSchema.safeParse({
        actId: 'a',
        beatId: null,
        visited: [],
        updatedBy: 'ai',
      }).success,
    ).toBe(false);
  });
});
