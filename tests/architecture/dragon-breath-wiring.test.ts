import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 「龙的吐息 × 龙卫」的接线红线（M25 / P2-2）。
 *
 * 为什么需要：**龙卫只覆盖「具有龙类型生物的吐息武器」的豁免**，而这个窄口径要生效，
 * 必须走一条长链——`socket.ts` 算出谁穿了龙卫 → `planSpecialAction({saveModes})` →
 * 4 处 `resolveSave({..., mode})` → 骰式里出现优势。**任何一环漏掉都是静默失效**
 * （机制写了、路径没通），正是上一轮 `chooseOption` 的病：候选生成了、排序没跟上。
 *
 * 手法照 `tests/architecture/combat-wiring.test.ts`：直接扫源码（去注释），不依赖
 * 谁记得住。三道设防：
 *   1. **唯一判定入口**：`isDragonBreath` 只定义在 `item-effects.ts`；`special-actions.ts`
 *      里不许自己写 `'dragon'`（否则就是第二处口径）；
 *   2. **透传不许漏**：`special-actions.ts` 里**每一处** `resolveSave({` 都必须传 `mode:`；
 *   3. **网关必须把模式喂进去**：`socket.ts` 的 `planSpecialAction({...})` 调用里必须有 `saveModes`。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ITEMS = 'packages/server/src/domain/combat/item-effects.ts';
const SPECIAL = 'packages/server/src/domain/combat/special-actions.ts';
const SOCKET = 'packages/server/src/gateway/socket.ts';

function read(rel: string): string {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

/** 去掉注释（注释里提到函数名不算接线；字符串字面量原样保留，与既有架构用例同口径） */
function stripComments(code: string): string {
  let out = '';
  let i = 0;
  let inString: string | null = null;
  while (i < code.length) {
    const char = code[i];
    const next = code[i + 1];
    if (inString !== null) {
      out += char;
      if (char === '\\') {
        out += next ?? '';
        i += 2;
        continue;
      }
      if (char === inString) inString = null;
      i += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      inString = char;
      out += char;
      i += 1;
      continue;
    }
    if (char === '/' && next === '/') {
      const end = code.indexOf('\n', i);
      i = end === -1 ? code.length : end;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end === -1 ? code.length : end + 2;
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
}

/**
 * 把 `resolveSave({` 的每一处调用切成「整个对象字面量」。
 *
 * **2026-10-31 修**：原写法「到第一个 `})` 为止」会在调用里出现**嵌套** `{}` 时提前截断——
 * `...(x !== undefined ? { a: x } : {})` 的 `{}),` 里就含 `})`。P2-10 给 `resolveSave`
 * 加了 `bonusExpr` 透传后，`mode:` 被切到窗口之外 → 这条守卫**误报**。
 * 改成按花括号配平（与 `bless-bonus-wiring.test.ts` 同一手法）。
 */
function resolveSaveCalls(code: string): string[] {
  const calls: string[] = [];
  let idx = code.indexOf('resolveSave({');
  while (idx !== -1) {
    const start = idx + 'resolveSave'.length + 1; // 指向 '{'
    let depth = 0;
    let i = start;
    for (; i < code.length; i += 1) {
      const char = code[i];
      if (char === '{') depth += 1;
      else if (char === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    calls.push(code.slice(start, i + 1));
    idx = code.indexOf('resolveSave({', i);
  }
  return calls;
}

describe('龙的吐息 × 龙卫：接线红线', () => {
  it('唯一判定入口：isDragonBreath 定义在 item-effects.ts，special-actions.ts 不许自己写 dragon', () => {
    expect(stripComments(read(ITEMS))).toContain('export function isDragonBreath');
    // 「第二处口径」的红线：吐息/龙的判定只能在 item-effects.ts 里
    expect(stripComments(read(SPECIAL))).not.toContain(`'dragon'`);
  });

  it('透传不许漏：special-actions.ts 每一处 resolveSave 调用都传了 mode', () => {
    const calls = resolveSaveCalls(stripComments(read(SPECIAL)));
    expect(calls.length).toBeGreaterThanOrEqual(4); // 区域 / 射线 / 单体 / rider
    const missing = calls.filter((call) => !call.includes('mode:'));
    expect(missing, `没传 mode 的 resolveSave 调用：${missing.length} 处`).toEqual([]);
  });

  it('网关把模式喂进去：planSpecialAction 调用里带 saveModes', () => {
    const socket = stripComments(read(SOCKET));
    expect(socket).toContain('isDragonBreath');
    expect(socket).toContain('wearsItem');
    expect(/planSpecialAction\(\{[\s\S]{0,600}saveModes/.test(socket)).toBe(true);
  });
});
