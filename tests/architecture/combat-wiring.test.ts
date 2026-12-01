import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * T-M20-14：战斗规则接线红线（「规则函数不得只有测试在调用」）。
 *
 * 病史（这条测试为什么存在）：本仓库反复出现「规则写好了但没人调用」——
 * `turn.ts` 234 行零 import、`attack-extras.ts` 至今零消费方、
 * `dodging` / `dashBonusFt` / `disengaged` / `reactionUsed` 写进状态却没人读。
 * 只靠自觉与 code review 守不住，所以把「必须有人接线」变成可执行断言。
 *
 * 手法照抄 `initiative-redline.test.ts` / `dependency-direction.test.ts`：
 * 直接扫 `packages/{server,shared}/src` 的源码（去掉注释），不依赖 ESLint 是否生效。
 *
 * 三道设防：
 *   1. 清单覆盖：工单指定的 13 个规则函数必须都在 `REQUIRED_CONSUMERS` 里；
 *   2. 必须被 export：每个名字都要在源码里有 `export` 声明（防改名/删除后静默失效）；
 *   3. 必须有消费方：定义文件之外，至少有一个非测试文件在**代码里**引用它，
 *      且实际消费方集合与白名单完全一致（新增/删除接线都要有意识地改本清单）。
 *
 * 「引用」以去注释后的源码里出现该标识符为准：文件头的说明文字里提到函数名不算接线。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 必须被接线的 13 个战斗规则函数（工单 T-M20-14 指定） */
const REQUIRED_NAMES = [
  'resolveAttack',
  'applyResolvedDamage',
  'planDamage',
  'planAttack',
  'applyDamageRules',
  'conditionsOf',
  'spendTokenAction',
  'spendTokenReaction',
  'resolveSave',
  'weaponOf',
  'attackBonusOf',
  'damageExprOf',
  'armorClassOf',
] as const;

/**
 * 每个规则函数允许（= 必须）的消费方文件（相对仓库根，/ 分隔）。
 *
 * 这张表是「接线事实」的显式快照：新增消费方是好事，但要同步改这里；
 * 消费方消失说明接线被拆了，同样会让测试变红。
 */
const REQUIRED_CONSUMERS: Record<string, readonly string[]> = {
  // M24：法术攻击也走 resolveAttack（掩体/优劣势/力竭/自动重击复用同一套引擎）
  resolveAttack: [
    'packages/server/src/domain/combat/cast.ts',
    'packages/server/src/gateway/socket.ts',
  ],
  applyResolvedDamage: ['packages/server/src/gateway/socket.ts'],
  // T-M22-01 坠落路由也走 planDamage（掉血口径与战斗内一致）
  planDamage: [
    'packages/server/src/gateway/http/combat-fall.ts',
    'packages/server/src/gateway/socket.ts',
  ],
  planAttack: [
    'packages/server/src/domain/ai-directive/executor.ts',
    'packages/server/src/domain/combat/attack-extras.ts',
    'packages/server/src/domain/combat/resolve-attack.ts',
    'packages/server/src/gateway/socket.ts',
  ],
  // M25 / P1-1：怪物特殊动作（吐息/凝视/眼波/生命汲取）也走这一套——
  // 「成功豁免减半之后再套抗性」的顺序只能有一处实现
  applyDamageRules: [
    'packages/server/src/domain/combat/resolve-attack.ts',
    'packages/server/src/domain/combat/special-actions.ts',
    'packages/server/src/gateway/socket.ts',
  ],
  // M25 / P1-1：特殊动作的豁免要看目标当前状态（力竭改修正；麻痹等自动失败）
  conditionsOf: [
    'packages/server/src/domain/combat/special-actions.ts',
    'packages/server/src/domain/combat/tactics.ts',
    'packages/server/src/gateway/socket.ts',
  ],
  spendTokenAction: ['packages/server/src/gateway/socket.ts'],
  spendTokenReaction: ['packages/server/src/gateway/socket.ts'],
  // M24：法术豁免也走 resolveSave（掩体敏捷加值/力竭/自动失败复用同一套引擎）
  // M25 / P1-1：怪物特殊动作的豁免（毒息区域、凝视单体、生命汲取 rider）同样走它
  resolveSave: [
    'packages/server/src/domain/combat/cast.ts',
    'packages/server/src/domain/combat/special-actions.ts',
    'packages/server/src/gateway/socket.ts',
  ],
  weaponOf: ['packages/server/src/gateway/socket.ts'],
  attackBonusOf: [
    'packages/server/src/domain/combat/assessment.ts',
    'packages/server/src/gateway/socket.ts',
  ],
  damageExprOf: [
    'packages/server/src/domain/combat/assessment.ts',
    'packages/server/src/gateway/socket.ts',
  ],
  // M25 / P1-1：`kind:'attack'` 的特殊动作（生命汲取）要按目标 AC 拼攻击骰——
  // 这是全仓第 3 处消费点，也只有这一处（save/rays 家族不需要 AC）
  // P0-13 追加第 4 处：AI 指令的攻击检定也取目标 AC（`executor.ts` 的 attack 分支）
  armorClassOf: [
    'packages/server/src/domain/ai-directive/executor.ts',
    'packages/server/src/domain/combat/assessment.ts',
    'packages/server/src/domain/combat/special-actions.ts',
    'packages/server/src/gateway/socket.ts',
  ],
};

/** 校验范围：工单要求的 13 个 + 清单里实际写到的（多写一个没接线的假名字也会被逐条检查） */
const ALL_NAMES = [...new Set([...REQUIRED_NAMES, ...Object.keys(REQUIRED_CONSUMERS)])].sort();

/** 相对仓库根（/ 分隔）→ 已去掉注释的源码 */
let SOURCES = new Map<string, string>();

/**
 * 去掉注释：注释里举例的函数名不算接线。
 * 字符串字面量原样保留（与既有架构用例同口径），避免把字符串里的 `//` 误当注释。
 */
function stripComments(code: string): string {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const char = code[i];
    const next = code[i + 1];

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
    if (char === '"' || char === "'" || char === '`') {
      const quote = char;
      out += char;
      i += 1;
      while (i < code.length && code[i] !== quote) {
        if (code[i] === '\\') {
          out += code.slice(i, i + 2);
          i += 2;
        } else {
          out += code[i];
          i += 1;
        }
      }
      if (i < code.length) {
        out += code[i];
        i += 1;
      }
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
}

async function loadSources(): Promise<Map<string, string>> {
  const files = new Map<string, string>();

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        const rel = path.relative(ROOT, full).replaceAll('\\', '/');
        files.set(rel, stripComments(await readFile(full, 'utf8')));
      }
    }
  }

  for (const pkg of ['server', 'shared']) {
    await walk(path.join(ROOT, 'packages', pkg, 'src'));
  }
  return files;
}

/** 代码里是否引用了该标识符（词边界，避免 resolveAttack 命中 applyResolveAttackX） */
function references(code: string, name: string): boolean {
  return new RegExp(`\\b${name}\\b`).test(code);
}

/** 是否有 `export` 声明：`export function name` / `export const name` / `export { name }` 等 */
function exportDeclaration(name: string): RegExp {
  return new RegExp(
    `\\bexport\\s+(?:async\\s+)?(?:function|const|let|var|class)\\s+${name}\\b` +
      `|\\bexport\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`,
  );
}

/** 该名字在源码里的定义文件（相对路径） */
function definitionFiles(name: string): string[] {
  return [...SOURCES.entries()]
    .filter(([, code]) => exportDeclaration(name).test(code))
    .map(([rel]) => rel);
}

/** 定义文件之外、在代码里引用该名字的非测试文件（已排序） */
function consumerFiles(name: string): string[] {
  const defining = new Set(definitionFiles(name));
  return [...SOURCES.entries()]
    .filter(([rel, code]) => !defining.has(rel) && references(code, name))
    .map(([rel]) => rel)
    .sort();
}

beforeAll(async () => {
  SOURCES = await loadSources();
});

describe('战斗规则接线红线（T-M20-14）', () => {
  it('扫到了 server + shared 的非测试源码（防夹具静默失效）', () => {
    expect(SOURCES.size).toBeGreaterThan(50);
    for (const pkg of ['packages/server/src/', 'packages/shared/src/']) {
      expect(
        [...SOURCES.keys()].some((rel) => rel.startsWith(pkg)),
        pkg,
      ).toBe(true);
    }
  });

  it('清单覆盖工单指定的 13 个规则函数（缺一个就说明误删）', () => {
    for (const name of REQUIRED_NAMES) {
      expect(REQUIRED_CONSUMERS[name], `REQUIRED_CONSUMERS 缺少：${name}`).toBeDefined();
      expect(
        REQUIRED_CONSUMERS[name]?.length ?? 0,
        `${name} 的消费方白名单为空——没有接线就不该进清单`,
      ).toBeGreaterThan(0);
    }
  });

  it.each(ALL_NAMES)('%s 在源码里被 export（防改名/删除后静默失效）', (name) => {
    const defining = definitionFiles(name);
    expect(
      defining,
      `${name} 在 packages/{server,shared}/src 里找不到 export 声明（被改名或删除了？）`,
    ).not.toEqual([]);
  });

  it.each(ALL_NAMES)('%s 有非测试消费方，且与清单一致', (name) => {
    const actual = consumerFiles(name);
    const expected = [...(REQUIRED_CONSUMERS[name] ?? [])].sort();

    // 红线本体：定义文件之外必须至少有一个非测试文件在代码里引用它
    expect(
      actual,
      `「${name}」只有定义、没有非测试消费方（红线：规则函数不得只有测试在调）。\n` +
        '若是新增规则，请先把它接进真实调用链；确属暂未接线就不要放进 REQUIRED_CONSUMERS。',
    ).not.toEqual([]);

    // 白名单即事实快照：新增/删除接线都要有意识地更新本文件
    expect(
      actual,
      `「${name}」的消费方与清单不一致：\n实际：${actual.join(', ') || '（无）'}\n` +
        `清单：${expected.join(', ') || '（无）'}\n` +
        '新增接线是好事，但请同步更新 tests/architecture/combat-wiring.test.ts 的 REQUIRED_CONSUMERS。',
    ).toEqual(expected);
  });
});
