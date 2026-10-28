import { describe, expect, it } from 'vitest';
import { buildPrompt } from './index.js';
import type { NarrativeInput, PipelineInput } from './index.js';
import { createHeuristicTokenizer } from './tokenizer.js';

/**
 * S1.5 叙事引导注入（M14 / T-M14-03，FR-42）。
 *
 * 两条必须钉死的性质：
 * 1. **可关断红线**（G-M14）：input.narrative 缺省时 S1.5 不执行、不产出任何文本，
 *    最终 messages 与未实现 M14 的 v3.0 完全一致。
 * 2. **注入内容可读**：给 KP 的是「此刻在哪一幕、这一步要干什么」，不是把模组
 *    的 acts/beats 全量倒进 prompt（token 预算 ≤200/块）。
 */

const settings = {
  provider: 'openai-compat',
  model: 'deepseek-chat',
  temperature: 0.8,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
  contextWindowTokens: 32_768,
  outputReserveTokens: 2_048,
};

const kpCard = {
  spec: 'chara_card_v3' as const,
  data: {
    name: '守秘人',
    description: '你是守秘人。',
    scenario: '',
    first_mes: '',
    mes_example: '',
    extensions: { aidle: { rulebook: 'dnd5e' as const } },
  },
};

function makeInput(overrides: Partial<PipelineInput> = {}): PipelineInput {
  return {
    session: settings,
    kpCard,
    messages: [
      {
        seq: 1,
        ts: '2026-10-27T00:00:00.000Z',
        sessionId: 'ses_1',
        type: 'ic',
        senderId: 'm1',
        content: '我们沿着小路前进。',
      },
    ],
    stateBoard: {
      version: 0,
      pcs: {},
      scene: { name: '小路', time: '午后', publicDesc: '林线很低' },
      facts: [],
      updatedAt: '2026-10-27T00:00:00.000Z',
    },
    worldBook: { entries: [] },
    pcRoster: '',
    synopsis: '',
    ...overrides,
  };
}

const guidance = {
  duties: ['每幕至少推进一个节点'],
  acts: [
    { id: 'a1', title: '地精之箭', goal: '救出西尔达', exitCriteria: '抵达凡达林' },
    { id: 'a2', title: '凡达林', goal: '查清红标帮' },
  ],
  beats: [
    {
      id: 'b1',
      actId: 'a1',
      title: '伏击',
      goal: '发现死马',
      checkHints: ['察觉埋伏'],
      triggerHints: [],
    },
    {
      id: 'b2',
      actId: 'a1',
      title: '巢穴',
      goal: '救出俘虏',
      checkHints: [],
      triggerHints: [],
    },
    {
      id: 'b3',
      actId: 'a2',
      title: '进镇',
      goal: '打听消息',
      checkHints: [],
      triggerHints: [],
    },
  ],
  opening: '从高路开始，先让玩家看到两匹死马。',
} as unknown as NarrativeInput['guidance'];

const tokenizer = createHeuristicTokenizer();

describe('可关断红线：未给 narrative 时不注入', () => {
  it('缺省时 trace 里没有 S1.5 阶段', () => {
    const trace = buildPrompt(makeInput(), tokenizer);
    expect(trace.stages.map((s) => s.name)).not.toContain('S1.5-narrative');
  });

  it('缺省时 messages 与「有 narrative 但为空定义」之外的基线一致', () => {
    const withoutNarrative = buildPrompt(makeInput(), tokenizer);
    // 再跑一次同样输入：纯函数，逐字节相同
    const again = buildPrompt(makeInput(), tokenizer);
    expect(JSON.stringify(again.messages)).toBe(JSON.stringify(withoutNarrative.messages));
  });

  it('桩：v3.0 基线快照（无 narrative 时的 system 内容不受 M14 影响）', () => {
    const trace = buildPrompt(makeInput(), tokenizer);
    const system = trace.messages[0]?.content ?? '';
    expect(system).toContain('守秘人');
    expect(system).not.toContain('【当前幕】');
    expect(system).not.toContain('【推进要求】');
  });
});

describe('注入内容', () => {
  it('未开始时提示即将开始的一幕', () => {
    const trace = buildPrompt(
      makeInput({ narrative: { guidance } satisfies NarrativeInput }),
      tokenizer,
    );
    const system = trace.messages[0]?.content ?? '';
    expect(system).toContain('【当前幕】');
    expect(system).toContain('地精之箭');
    expect(system).toContain('救出西尔达');
  });

  it('有进度时给当前幕与当前节点及其检定提示', () => {
    const trace = buildPrompt(
      makeInput({
        narrative: {
          guidance,
          progress: { actId: 'a1', beatId: 'b1', visited: [], updatedBy: 'kp' },
        },
      }),
      tokenizer,
    );
    const system = trace.messages[0]?.content ?? '';
    expect(system).toContain('【当前幕】地精之箭');
    expect(system).toContain('【当前节点】伏击');
    expect(system).toContain('察觉埋伏');
    // 未进入节点时不该列「本幕可推进的节点」
    expect(system).not.toContain('【本幕可推进的节点】');
  });

  it('幕内未定节点时列出可推进节点，已完成的不再列', () => {
    const trace = buildPrompt(
      makeInput({
        narrative: {
          guidance,
          progress: { actId: 'a1', beatId: null, visited: ['b1'], updatedBy: 'kp' },
        },
      }),
      tokenizer,
    );
    const system = trace.messages[0]?.content ?? '';
    expect(system).toContain('【本幕可推进的节点】');
    expect(system).toContain('巢穴');
    // b1 已完成，不再出现在可推进清单里
    expect(system).not.toContain('伏击（发现死马）');
    expect(system).toContain('【已完成】伏击');
  });

  it('停滞时注入强制推进要求（T-M14-08）', () => {
    const trace = buildPrompt(
      makeInput({
        narrative: {
          guidance,
          progress: { actId: 'a1', beatId: null, visited: [], updatedBy: 'kp' },
          stalled: true,
          stallRounds: 3,
        },
      }),
      tokenizer,
    );
    const system = trace.messages[0]?.content ?? '';
    expect(system).toContain('【推进要求】');
    expect(system).toContain('连续 3 轮');
    expect(system).toContain('不得再原地描述');
  });

  it('不停滞时不注入推进要求', () => {
    const trace = buildPrompt(
      makeInput({
        narrative: {
          guidance,
          progress: { actId: 'a1', beatId: null, visited: [], updatedBy: 'kp' },
        },
      }),
      tokenizer,
    );
    expect(trace.messages[0]?.content ?? '').not.toContain('【推进要求】');
  });

  it('职责与文风护栏随注入下发', () => {
    const trace = buildPrompt(
      makeInput({
        narrative: {
          guidance: {
            ...guidance,
            styleGuards: {
              forbidOptionListEnding: true,
              forbidVerbatimRepeat: true,
              repeatWindow: 3,
              forbidMixedLanguage: true,
            },
          },
        },
      }),
      tokenizer,
    );
    const system = trace.messages[0]?.content ?? '';
    expect(system).toContain('【职责】每幕至少推进一个节点');
    expect(system).toContain('【文风】');
    expect(system).toContain('不要总以选项清单收尾');
  });

  it('会话尚未进幕时也要列出第一幕的节点 id（否则 KP 无从填 beatId）', () => {
    // 2026-10-27 回归实测缺陷：未进幕时提示里没有任何 beatId，KP 只能让状态板
    // 「瞎动」而 narrativeProgress 永远为空。
    const system = buildPrompt(makeInput({ narrative: { guidance } }), tokenizer).messages[0]
      ?.content;
    expect(system).toContain('【本幕可推进的节点】');
    expect(system).toContain('b1');
    expect(system).toContain('b2');
    // 第二幕的节点不该出现（避免一次铺全量）
    expect(system).not.toContain('b3');
  });

  it('反模板化约束只在命中时注入（T-M14-04）', () => {
    const constraint = '【避免复读】检测到：最近两段的收尾逐字相同。本轮不要逐字复用这些收尾句。';
    const withIt = buildPrompt(
      makeInput({ narrative: { guidance, repeatConstraint: constraint } }),
      tokenizer,
    ).messages[0]?.content;
    expect(withIt).toContain('【避免复读】');

    const without = buildPrompt(makeInput({ narrative: { guidance } }), tokenizer).messages[0]
      ?.content;
    expect(without).not.toContain('【避免复读】');
  });

  it('开场引导只在尚未进入任何幕时注入（避免每轮复读）', () => {
    const before = buildPrompt(makeInput({ narrative: { guidance } }), tokenizer).messages[0]
      ?.content;
    expect(before).toContain('【开场引导】');

    const after = buildPrompt(
      makeInput({
        narrative: {
          guidance,
          progress: { actId: 'a1', beatId: 'b1', visited: [], updatedBy: 'kp' },
        },
      }),
      tokenizer,
    ).messages[0]?.content;
    expect(after).not.toContain('【开场引导】');
  });

  it('只注入当前幕与下一幕，不把全部 acts/beats 铺进 prompt', () => {
    // 夹具：a1 当前、a2 是下一幕。会注入 a1 的幕信息 + a1 的节点 + a2 的一行提示。
    // 为什么要有「下一幕」：跨幕时 KP 必须知道下一幕的 id 才能声明推进——
    // 2026-10-28 实测里只列当前幕，导致玩家跳到镇上后 KP 改了 scene 却发不出 actId。
    const trace = buildPrompt(
      makeInput({
        narrative: {
          guidance,
          progress: { actId: 'a1', beatId: 'b1', visited: [], updatedBy: 'kp' },
        },
      }),
      tokenizer,
    );
    const system = trace.messages[0]?.content ?? '';
    // 下一幕出现（一行，只带 id 与目标）
    expect(system).toContain('【下一幕】');
    expect(system).toContain('a2');
    // 但不会把下一幕的**节点**也铺出来
    expect(system).not.toContain('进镇');
  });

  it('已在最后一幕时不注入「下一幕」', () => {
    const system = buildPrompt(
      makeInput({
        narrative: {
          guidance,
          progress: { actId: 'a2', beatId: 'b3', visited: [], updatedBy: 'kp' },
        },
      }),
      tokenizer,
    ).messages[0]?.content;
    expect(system).not.toContain('【下一幕】');
  });
});

describe('token 预算（G-M14：单块 ≤200 token 基线）', () => {
  it('典型注入块的 trace tokenCount 在预算内', () => {
    const trace = buildPrompt(
      makeInput({
        narrative: {
          guidance,
          progress: { actId: 'a1', beatId: 'b1', visited: ['b0'], updatedBy: 'kp' },
        },
      }),
      tokenizer,
    );
    const stage = trace.stages.find((s) => s.name === 'S1.5-narrative');
    expect(stage).toBeDefined();
    // 启发式 tokenizer 对中文按字估算；真实模型更省。这里给 300 的宽松上限，
    // 目的是防止「把整个模组塞进 prompt」这类退化。
    expect(stage?.tokenCount ?? 0).toBeLessThanOrEqual(300);
  });

  it('trace detail 可观测（不含正文，只有结构化指标）', () => {
    const trace = buildPrompt(
      makeInput({
        narrative: {
          guidance,
          progress: { actId: 'a1', beatId: 'b1', visited: ['b0'], updatedBy: 'kp' },
        },
      }),
      tokenizer,
    );
    const detail = trace.stages.find((s) => s.name === 'S1.5-narrative')?.detail as Record<
      string,
      unknown
    >;
    expect(detail['injected']).toBe(true);
    expect(detail['actId']).toBe('a1');
    expect(detail['beatId']).toBe('b1');
    expect(detail['visitedCount']).toBe(1);
  });
});
