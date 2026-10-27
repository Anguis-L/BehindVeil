import { describe, expect, it } from 'vitest';
import { NarrativeDirectiveSchema } from './schema.js';
import { validateDirective } from './validate.js';

/**
 * `narrative` op 的数值红线（M14 / T-M14-05，决议 2）。
 *
 * 这是「叙事交给 LLM，规则交给代码」在 M14 上的具体落点：KP 可以声明
 * 「换了个地方」「记下一件事」，但**不能借这个通道写任何数值**。
 * strictObject 是防线的第一层——夹带 hp/dc/value 等字段一律拒。
 */

describe('NarrativeDirectiveSchema 合法形状', () => {
  it('只写 scene', () => {
    const r = NarrativeDirectiveSchema.safeParse({
      op: 'narrative',
      scene: { name: '鸦爪洞穴·洞口', time: '入夜' },
    });
    expect(r.success).toBe(true);
  });

  it('只写 facts', () => {
    const r = NarrativeDirectiveSchema.safeParse({
      op: 'narrative',
      facts: ['西尔达被救出', '克拉格已死'],
    });
    expect(r.success).toBe(true);
  });

  it('只推进 beatId', () => {
    expect(NarrativeDirectiveSchema.safeParse({ op: 'narrative', beatId: 'b1' }).success).toBe(
      true,
    );
  });

  it('三者同时给', () => {
    const r = NarrativeDirectiveSchema.safeParse({
      op: 'narrative',
      scene: { name: '凡达林', publicDesc: '镇上很安静' },
      facts: ['队伍抵达凡达林'],
      actId: 'a2',
      beatId: 'b3',
      label: '进镇',
    });
    expect(r.success).toBe(true);
  });
});

describe('数值红线：夹带数值一律拒绝', () => {
  const forbidden = [
    { hp: 10 },
    { san: 50 },
    { dc: 15 },
    { value: 3 },
    { amount: -2 },
    { dice: '1d6' },
    { roll: 12 },
    { total: 18 },
    { current: 5 },
    { max: 20 },
  ];

  for (const payload of forbidden) {
    it(`op 层夹带 ${Object.keys(payload)[0]} 被拒`, () => {
      const r = NarrativeDirectiveSchema.safeParse({ op: 'narrative', ...payload });
      expect(r.success).toBe(false);
    });
  }

  it('scene 内层夹带 hp 被拒（内层也是 strictObject）', () => {
    const r = NarrativeDirectiveSchema.safeParse({
      op: 'narrative',
      scene: { name: '某地', hp: 5 },
    });
    expect(r.success).toBe(false);
  });

  it('facts 里塞数值文本是允许的（那是叙事文本，不是结构化数值）', () => {
    // 事实条目是纯文本，KP 写「西尔达只剩一口气」这类描述没问题；
    // 红线约束的是**结构化数值字段**，不是自然语言内容。
    const r = NarrativeDirectiveSchema.safeParse({
      op: 'narrative',
      facts: ['队伍损失惨重，只剩三人还能战斗'],
    });
    expect(r.success).toBe(true);
  });
});

describe('字段上限', () => {
  it('facts 单次最多 6 条', () => {
    const facts = Array.from({ length: 7 }, (_, i) => `事实${i}`);
    expect(NarrativeDirectiveSchema.safeParse({ op: 'narrative', facts }).success).toBe(false);
  });

  it('单条事实超过 120 字被拒', () => {
    const long = '很'.repeat(121);
    expect(NarrativeDirectiveSchema.safeParse({ op: 'narrative', facts: [long] }).success).toBe(
      false,
    );
  });

  it('空事实被拒', () => {
    expect(NarrativeDirectiveSchema.safeParse({ op: 'narrative', facts: ['  '] }).success).toBe(
      false,
    );
  });
});

describe('validateDirective 集成', () => {
  it('narrative 进入白名单', () => {
    const r = validateDirective({ op: 'narrative', facts: ['队伍进入洞穴'] });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.directive.op).toBe('narrative');
  });

  it('夹带数值时给出 E-AI-01 且理由可读', () => {
    const r = validateDirective({ op: 'narrative', facts: ['x'], hp: 3 });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('E-AI-01');
      expect(r.reason).toContain('字段校验失败');
    }
  });

  it('白名单文案含 narrative（未知 op 的错误提示要能引导模型）', () => {
    const r = validateDirective({ op: 'narrate' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('narrative');
  });
});
