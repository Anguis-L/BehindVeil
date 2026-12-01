import { describe, expect, it } from 'vitest';
import { repairJson } from './repair.js';

/**
 * T-M3-01：JSON 容错修复（TDD §5.4「去注释/尾逗号修复」）。
 * 对应 TC-FR-05-002。修复为尽力而为：不可修复输入原样返回，交给 JSON.parse 报错。
 */

/** 修复后必须能被 JSON.parse 接受且语义等于期望对象 */
function expectRepairsTo(src: string, expected: unknown): void {
  expect(JSON.parse(repairJson(src))).toEqual(expected);
}

describe('尾逗号修复（TC-FR-05-002）', () => {
  it.each([
    ['{"op":"check",}', { op: 'check' }],
    ['{"a":[1,2,]}', { a: [1, 2] }],
    ['{"a":[1,2,],}', { a: [1, 2] }],
    ['{"op":"check",\n}', { op: 'check' }], // 逗号后跨行
    ['[1, 2, 3  ,  ]', [1, 2, 3]],
  ])('repairJson(%j) 可解析', (src, expected) => {
    expectRepairsTo(src, expected);
  });

  it('字符串内的逗号+右括号序列不受尾逗号修复误伤', () => {
    expectRepairsTo('{"label": "翻查, }书桌", "op": "check"}', {
      label: '翻查, }书桌',
      op: 'check',
    });
  });
});

describe('注释剥离（TC-FR-05-002）', () => {
  it.each([
    ['{\n// 这是说明\n"op": "check"\n}', { op: 'check' }],
    ['{"op": "check" /* 行内说明 */}', { op: 'check' }],
    ['{"op": "check"} // 行尾说明', { op: 'check' }],
    ['{ /* 多行\n   注释 */ "op": "check" }', { op: 'check' }],
  ])('repairJson(%j) 可解析', (src, expected) => {
    expectRepairsTo(src, expected);
  });

  it('字符串内的 // 与 /* 不被当作注释', () => {
    expectRepairsTo('{"a": "http://x", "b": "路径/*-copy"}', {
      a: 'http://x',
      b: '路径/*-copy',
    });
  });

  it('转义引号内的注释符号不终止字符串', () => {
    expectRepairsTo('{"a": "他说 \\"// 别信\\"", "op": "check"}', {
      a: '他说 "// 别信"',
      op: 'check',
    });
  });

  it('未闭合块注释吞到末尾（尽力而为）', () => {
    expect(JSON.parse(repairJson('{"op": "check"} /* 尾部说明未闭合'))).toEqual({ op: 'check' });
  });
});

describe('组合与边界（TC-FR-05-002）', () => {
  it('尾逗号 + 注释 + 多余空白一次修复', () => {
    expectRepairsTo(
      [
        '{',
        '  // 检定指令',
        '  "op": "check",',
        '  "target": "pc:alice", /* 目标 */',
        '  "skill": "侦查",',
        '}',
      ].join('\n'),
      { op: 'check', target: 'pc:alice', skill: '侦查' },
    );
  });

  it('合法 JSON 原样通过（幂等）', () => {
    const src = '{"op":"check","skill":"侦查"}';
    expect(repairJson(src)).toBe(src);
  });

  it('未闭合字符串原样返回（修复不猜内容）', () => {
    const src = '{"op": "che';
    expect(repairJson(src)).toBe(src);
  });

  it('孤立斜杠按普通字符处理', () => {
    expectRepairsTo('{"a": "1/2", "op": "check"}', { a: '1/2', op: 'check' });
  });
});

/**
 * 2026-11-03 真实浏览器试跑实测：模型在一个指令块里写完 JSON 后**又补了一段说明**，
 * `JSON.parse` 报 `Unexpected non-whitespace character after JSON at position N (line 2 column 1)`
 * ⇒ 指令剥离修不动、尾逗号修复也修不动 ⇒ **整块作废**（同回合指令一条都没执行，
 * 叙事照常播出）。这一组钉住「JSON 后跟多余内容」必须能修回来。
 */
describe('JSON 之后多出的内容（2026-11-03 真实模型实测）', () => {
  it('JSON 后跟一行说明文字 ⇒ 只取前面的 JSON', () => {
    expectRepairsTo('{"op": "check"}\n这是模型的说明文字', { op: 'check' });
  });

  it('JSON 后跟第二个 JSON ⇒ 只取第一个（一个指令块 = 一个指令）', () => {
    expectRepairsTo('{"op": "check"}\n{"op": "damage"}', { op: 'check' });
  });

  it('两个 JSON 挤在同一行（无空白分隔）⇒ 只取第一个', () => {
    expectRepairsTo('{"op": "check"}{"op": "damage"}', { op: 'check' });
  });

  it('尾逗号 + JSON 后跟说明 ⇒ 两层修复叠加后仍可解析', () => {
    expectRepairsTo('{"op": "check",}\n说明', { op: 'check' });
  });

  it('块内说明性注释不会把 JSON 值截断在错误的位置', () => {
    expectRepairsTo('{"op": "check"} // 补充说明\n还有一行', { op: 'check' });
  });

  it('字符串里的括号不参与深度计数（label 含 } 也能正确截断）', () => {
    expectRepairsTo('{"label": "撬开锁扣}", "op": "check"}\n说明', {
      label: '撬开锁扣}',
      op: 'check',
    });
  });

  it('转义引号内的引号不误判字符串边界', () => {
    // ⚠️ 期望值里的 `}` 是**字符串内容的一部分**（`他说"走开"}`），
    //    不是 JSON 的收尾符 —— 深度计数必须把它算在字符串内，否则会提前截断。
    expectRepairsTo('{"label": "他说\\"走开\\"}", "op": "check"}\n说明', {
      label: '他说"走开"}',
      op: 'check',
    });
  });

  it('没有完整 JSON 值时原样返回（不猜内容，交给 JSON.parse 报错留档）', () => {
    const src = '{"op": "check"'; // 未闭合
    expect(repairJson(src)).toBe(src);
  });

  it('JSON 数组被完整保留（数组本身是一个合法值）', () => {
    expectRepairsTo('[{"op": "check"}]', [{ op: 'check' }]);
  });
});
