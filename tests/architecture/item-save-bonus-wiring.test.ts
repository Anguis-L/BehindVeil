import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Dnd5eAbility, Dnd5eSheet } from '@behindveil/shared';
import { dnd5eSaveModifier } from '../../packages/server/src/domain/rulebook/dnd5e.js';

/**
 * 「物品豁免加值」的接线红线（M25 / P2-7：防护戒指 +1）。
 *
 * ## 为什么**不能**照搬上一轮那条切片守卫
 * 上一轮（`dragon-breath-wiring.test.ts`，龙卫优势）按 `resolveSave({` 切片、逐片要求
 * 含 `mode:`——那条能成立**只因为 `mode` 是 `resolveSave` 的实参**，所以「漏传」在
 * 源码里表现为「那一小段里没有 `mode:`」。
 *
 * **豁免加值不是参数**：它由推导本体 `dnd5eSaveModifier` 从 `sheet.items` 内部读，
 * 调用点**一个参数都不用传**。于是「某条路径漏了加值」在源码里**根本看不出来**——
 * 切片法在这里是**假绿**（切片里有 `mode:` 不代表有物品加值），所以必须换判定方式：
 *
 * 1. **推导本体**：`dnd5eSaveModifier` 必须调用 `saveBonusFrom`（唯一的注入点）；
 * 2. **禁止内联绕过**：凡含 `resolveSave(` 的文件，其 `base` 不允许自己用
 *    `abilityModifier(...)` / `abilities[...]` 现算——那正是这次被改掉的两处
 *    （`socket.ts` 陷阱豁免 1769 / 受伤维持专注 2446）；
 * 3. **行为表**：对六个属性逐个断言「戴戒指 = 不戴 + 1」（「所有豁免」是原文口径），
 *    路径级覆盖由网关端到端用例负责（`combat-gateway.test.ts` 的「物品效果」一节）。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

function read(rel: string): string {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

function stripComments(code: string): string {
  let out = '';
  let i = 0;
  let str: string | null = null;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (str !== null) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 2;
        continue;
      }
      if (ch === str) str = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      str = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      const end = code.indexOf('\n', i);
      i = end === -1 ? code.length : end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end === -1 ? code.length : end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 所有含 `resolveSave(` 的非测试源文件（豁免路径的清单本身就该是被扫描出来的） */
function filesCallingResolveSave(): string[] {
  const dirs = ['packages/server/src'];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        walk(rel);
      } else if (entry.name.endsWith('.ts') && !entry.name.includes('.test.')) {
        if (read(rel).includes('resolveSave(')) out.push(rel);
      }
    }
  };
  for (const d of dirs) walk(d);
  return out.sort();
}

/** `resolveSave({...})` 的每一段实参文本 */
function resolveSaveChunks(code: string): string[] {
  const parts = stripComments(code).split('resolveSave({');
  const chunks: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    const body = parts[i] ?? '';
    const end = body.indexOf('});');
    chunks.push(end === -1 ? body : body.slice(0, end));
  }
  return chunks;
}

const sheetWith = (items: Dnd5eSheet['items']): Dnd5eSheet =>
  ({
    rulebook: 'dnd5e',
    playerName: '测试',
    occupation: '',
    abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
    proficiencyBonus: 2,
    ac: 16,
    hp: { max: 40, current: 40 },
    proficientSkills: [],
    proficientSaves: [],
    items,
  }) as Dnd5eSheet;

describe('物品豁免加值：接线红线（P2-7 防护戒指）', () => {
  it('推导本体必须调用 saveBonusFrom（唯一的注入点）', () => {
    const dnd5e = stripComments(read('packages/server/src/domain/rulebook/dnd5e.ts'));
    const fn = dnd5e.slice(dnd5e.indexOf('export function dnd5eSaveModifier'));
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(body).toContain('saveBonusFrom');
  });

  it('禁止内联绕过：每个 resolveSave 的 base 都不许自己现算属性调整值', () => {
    const offenders: string[] = [];
    for (const rel of filesCallingResolveSave()) {
      for (const chunk of resolveSaveChunks(read(rel))) {
        const baseLine = chunk
          .split('\n')
          .filter((l) => /(^|\s)base\s*[:=]/.test(l) || /base\s*\?\?|base\s*,/.test(l))
          .join(' ');
        // `base` 是裸值（变量名）时看不出来源，只能在「base: 表达式」里查内联
        const baseExpr = chunk.match(/base\s*:\s*([^,\n]+)/)?.[1] ?? '';
        if (/abilityModifier\(|abilities\[/.test(baseExpr)) offenders.push(`${rel} :: ${baseExpr}`);
        void baseLine;
      }
    }
    expect(
      offenders,
      `内联算豁免基数的地方（应改成 dnd5eSaveModifier）：${offenders.join(' | ')}`,
    ).toEqual([]);
  });

  it('socket.ts 那两处内联豁免已改成走同一推导（回归钉）', () => {
    const socket = stripComments(read('packages/server/src/gateway/socket.ts'));
    // 陷阱豁免 + 受伤维持专注：都必须出现 dnd5eSaveModifier
    expect(socket.match(/dnd5eSaveModifier\(/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it('行为表：「所有豁免」= 六个属性逐个 +1（原文口径）', () => {
    const abilities: Dnd5eAbility[] = ['str', 'dex', 'con', 'int', 'wis', 'cha'];
    const bare = sheetWith(undefined);
    const ring = sheetWith([
      { name: '防护戒指', equipped: true, acBonus: 1, itemId: 'ring-of-protection' },
    ]);
    for (const ability of abilities) {
      expect(dnd5eSaveModifier(ring, ability), ability).toBe(dnd5eSaveModifier(bare, ability) + 1);
    }
  });
});
