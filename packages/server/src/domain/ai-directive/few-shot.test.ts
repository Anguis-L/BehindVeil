import { describe, expect, it } from 'vitest';
import { DirectiveStreamScanner, type DirectiveScanEvent } from './scan.js';
import { FEW_SHOT_EXAMPLES, MAX_CHECKS_PER_TURN, NO_MORE_CHECKS_META } from './loop.js';
import { META_INSTRUCTION } from '../../pipeline/stages.js';

/**
 * 少样本示例自检（2026-10-27，magpie 接入实测后补）。
 *
 * 背景：一级降级会把这些示例作为 system 消息追加给模型，等于「告诉模型怎么写」。
 * 如果示例本身不合 schema，就是在教错——实测里攻击被写成 {"op":"attack"}
 * 而旧示例只有 check 一条，模型降级一轮后仍写错，直接触发二级降级停用协议。
 *
 * 这里把「示例必须真的能被扫描器解析并过 schema」钉成测试：
 * 以后谁改示例改错了，这里先红。
 *
 * 注意：扫描器内部已做 schema 校验，不合法的块会产 `rejected` / `parse-error`
 * 而不是 `directive`，所以「全部块都是 directive」即等价于「全部过 schema」。
 */

/** 把示例文本整段喂给扫描器，收集事件 */
function scan(text: string): DirectiveScanEvent[] {
  const scanner = new DirectiveStreamScanner();
  const events = [...scanner.feed(text), ...scanner.flush()];
  return events;
}

function directivesOf(text: string): Array<Extract<DirectiveScanEvent, { kind: 'directive' }>> {
  return scan(text).filter(
    (e): e is Extract<DirectiveScanEvent, { kind: 'directive' }> => e.kind === 'directive',
  );
}

describe('FEW_SHOT_EXAMPLES 自检', () => {
  it('示例里有四类指令（技能检定 / 攻击 / 伤害 / 叙事状态）', () => {
    const blocks = directivesOf(FEW_SHOT_EXAMPLES);
    expect(blocks.length).toBeGreaterThanOrEqual(4);
  });

  it('示例中每个指令块都能被扫描器解出并通过 schema', () => {
    const events = scan(FEW_SHOT_EXAMPLES);
    const bad = events.filter((e) => e.kind !== 'directive');
    // 示例里不该出现任何解析失败/白名单拒绝/截断
    expect(bad, `示例里有非法块：${JSON.stringify(bad)}`).toEqual([]);
  });

  it('示例明确教了攻击的正确写法（check + kind:attack + defender，且不给 dc）', () => {
    const directives = directivesOf(FEW_SHOT_EXAMPLES).map((e) => e.directive);
    const attack = directives.find((d) => d.op === 'check' && d.kind === 'attack');
    expect(attack, '示例缺少攻击写法').toBeDefined();
    // P0-13：攻击必须给 defender（挨打者），且**不能**再教 dc（目标值由服务端取目标 AC）
    expect(attack && 'defender' in attack ? attack.defender : undefined).toBeTypeOf('string');
    expect(attack && 'dc' in attack ? attack.dc : undefined).toBeUndefined();
  });

  it('示例不教 op:"attack" 这种不存在的写法，但要明说没有它', () => {
    // 文本里不该出现会被模型照抄的 op:"attack"
    expect(FEW_SHOT_EXAMPLES).not.toMatch(/"op"\s*:\s*"attack"/);
    // 但要显式告诉模型「没有 op:attack」这回事，避免它自己猜
    expect(FEW_SHOT_EXAMPLES).toContain('op:"attack"');
  });

  it('示例示教了 narrative 写法且带 beatId（否则进度永远推不动）', () => {
    const directives = directivesOf(FEW_SHOT_EXAMPLES).map((e) => e.directive);
    const narrative = directives.find((d) => d.op === 'narrative');
    expect(narrative, '示例缺少 narrative 写法').toBeDefined();
    expect(narrative && 'beatId' in narrative ? narrative.beatId : undefined).toBeTypeOf('string');
  });

  it('示例里伤害用骰式而非结果值（服务端权威）', () => {
    const directives = directivesOf(FEW_SHOT_EXAMPLES).map((e) => e.directive);
    const dmg = directives.find((d) => d.op === 'damage');
    expect(dmg).toBeDefined();
    expect(dmg && 'expr' in dmg ? dmg.expr : '').toMatch(/\d+d\d+/);
  });

  it('示例的 check 指令带合法 difficulty（字段拼错会被 schema 拒）', () => {
    const directives = directivesOf(FEW_SHOT_EXAMPLES).map((e) => e.directive);
    const checks = directives.filter((d) => d.op === 'check');
    expect(checks.length).toBeGreaterThanOrEqual(2);
    for (const c of checks) {
      if ('difficulty' in c && c.difficulty !== undefined) {
        expect(['normal', 'hard', 'extreme']).toContain(c.difficulty);
      }
    }
  });
});

/**
 * P0-13 提示词内容守卫。
 *
 * 提示词的效果**无法测正确性**（只能看线上模型行为），但**内容必须可断言** ✓。
 * 两个方向都要断言（只测一个方向 = 假绿）：
 * 1. **加了** `defender`（告诉 LLM 怎么写）；
 * 2. **删了**教 dc 的三处（`dc 填目标护甲` / `dc 填怪物 AC` / `dc 填目标 PC 的 AC`）——
 *    **后者才是让 LLM 不再填 dc 的那一半** ✓（加了 defender 不等于删了旧教法）。
 */
describe('P0-13 META_INSTRUCTION 内容守卫（两个方向）', () => {
  it('含 defender（攻击要写挨打者）', () => {
    expect(META_INSTRUCTION).toContain('defender');
  });

  it('不再教「dc 填目标护甲 / dc 填怪物 AC / dc 填目标 PC 的 AC」这三处', () => {
    for (const bad of ['dc 填目标护甲', 'dc 填怪物 AC', 'dc 填目标 PC 的 AC']) {
      expect(META_INSTRUCTION, `提示词仍在教「${bad}」⇒ LLM 会继续填 dc`).not.toContain(bad);
    }
  });

  it('仍保留「同一轮最多 N 条指令」（同文件既有的另一条不变式，别被这次改动带红）', () => {
    expect(META_INSTRUCTION).toContain('最多 ' + MAX_CHECKS_PER_TURN + ' 条指令');
  });
});

describe('收尾元指令不变式', () => {
  it('收尾指令要求纯叙事、不再输出指令块', () => {
    expect(NO_MORE_CHECKS_META).toContain('禁止再输出 aidle 指令块');
    expect(NO_MORE_CHECKS_META).toContain('纯叙事');
  });

  it('元指令里写明的上限与常量一致（防两处漂移）', () => {
    // 2026-10-28 踩过：把常量 3→6 改了，元指令里的「最多 3 条」忘改，
    // 模型被告知的上限和实际执行上限不一致。
    expect(META_INSTRUCTION).toContain('最多 ' + MAX_CHECKS_PER_TURN + ' 条指令');
  });

  it('每轮指令上限为 6（多敌人遭遇：3 战斗者 × 攻击+伤害）', () => {
    expect(MAX_CHECKS_PER_TURN).toBe(6);
  });
});
