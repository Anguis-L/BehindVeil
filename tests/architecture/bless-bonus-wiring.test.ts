import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 祝福术（`bless`）× 「附加骰」的接线红线（M25 / P2-10）。
 *
 * ## 为什么这条守卫是本任务的核心交付物
 *
 * 祝福术的效果是「**每一次攻击检定与豁免**都多掷一颗 d4」。它不是一个可以在一处
 * 落地的效果——它必须**同时**穿过两个入口（`resolveAttack` / `resolveSave`）
 * 与**全部**调用点（玩家攻击、法术攻击、法术豁免、陷阱豁免、专注豁免、
 * 以及 `special-actions.ts` 的区域/射线/单体/rider 那 4 处**怪物特殊动作**）。
 *
 * **只改一半比不做更糟**：那会变成「打法术豁免有 +1d4、吃龙的吐息没有」——
 * 数值不一致且不可预测。而「漏了一处」这件事**测试往往照不到**（谁也不会为每条路径
 * 都写一遍），所以必须有一条**结构性的**守卫：**凡调用点都必须透传 `bonusExpr`**，
 * 将来新增路径忘了传 → 这里立刻红灯，而不是等玩家在牌桌上发现数值不对。
 *
 * 手法照 `tests/architecture/dragon-breath-wiring.test.ts`（同一套：扫源码、去注释）。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = 'packages/server/src';

/** 定义处：这两个文件**提供**入口，不是调用点 */
const DEFINING = new Set([
  'packages/server/src/domain/combat/resolve-save.ts',
  'packages/server/src/domain/combat/resolve-attack.ts',
]);

/** 去掉注释（注释里提到函数名不算接线）；字符串字面量原样保留 */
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
 * 把 `resolveSave({` / `resolveAttack({` 的每一处调用切成「整个对象字面量」。
 *
 * **不能用「到第一个 `})` 为止」那条老写法**——它会在这里提前截断：调用里常有
 * `...(x !== undefined ? { a: x } : {})` 这种**嵌套** `{}`，而 `{}),` 里就出现了 `})`，
 * 于是 `bonusExpr` 被切到窗口之外、守卫**误报**（本任务实测踩到）。这里按花括号配平。
 */
function entryCalls(
  code: string,
  // `planAttack` 也是掷骰入口：灾祸术这种「挂在敌人身上的负骰」如果漏了它，
  // 就会出现「豁免那条有惩罚骰、攻击那条没有」的假象（P2-12 真链路抓到过一次）。
  names: string[] = ['resolveSave', 'resolveAttack', 'planAttack', 'resolveCheck'],
): { name: string; body: string }[] {
  const calls: { name: string; body: string }[] = [];
  for (const name of names) {
    let idx = code.indexOf(`${name}({`);
    while (idx !== -1) {
      const start = idx + name.length + 1; // 指向 '{'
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
      calls.push({ name, body: code.slice(start, i + 1) });
      idx = code.indexOf(`${name}({`, i);
    }
  }
  return calls;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (['node_modules', 'dist'].includes(entry.name)) continue;
      out.push(...sourceFiles(rel));
    } else if (entry.name.endsWith('.ts') && !entry.name.includes('.test.')) {
      out.push(rel);
    }
  }
  return out;
}

const FILES = sourceFiles(SRC);

describe('祝福术 × 附加骰：接线红线（P2-10）', () => {
  it('凡 `resolveSave` / `resolveAttack` 的调用点都必须透传 `bonusExpr`（含 special-actions 那 4 处）', () => {
    const missing: string[] = [];
    let checked = 0;
    for (const rel of FILES) {
      if (DEFINING.has(rel)) continue;
      const code = stripComments(readFileSync(path.join(ROOT, rel), 'utf8'));
      for (const call of entryCalls(code)) {
        checked += 1;
        if (!call.body.includes('bonusExpr')) missing.push(`${rel}: ${call.name}`);
      }
    }
    // 至少覆盖：cast 2 处、special-actions 4 处、socket 3 处 → 9 处
    expect(checked, '调用点数量异常（是不是有人把入口换了？）').toBeGreaterThanOrEqual(9);
    expect(missing, `没透传 bonusExpr 的调用点：${missing.join('、')}`).toEqual([]);
  });

  it('`special-actions.ts` 的 4 处豁免都透传了（区域 / 射线 / 单体 / rider）', () => {
    const code = stripComments(
      readFileSync(path.join(ROOT, 'packages/server/src/domain/combat/special-actions.ts'), 'utf8'),
    );
    const calls = entryCalls(code).filter((c) => c.name === 'resolveSave');
    expect(calls.length).toBeGreaterThanOrEqual(4);
    const missing = calls.filter((c) => !c.body.includes('bonusExpr'));
    expect(missing, '怪物特殊动作漏传 bonusExpr（「只改一半」的入口）').toEqual([]);
  });

  it('唯一读取口径：三个 `*BonusExprOf` 只定义在 spell-effects.ts，别处不许自己读附加骰字段', () => {
    const spellEffects = stripComments(
      readFileSync(path.join(ROOT, 'packages/server/src/domain/combat/spell-effects.ts'), 'utf8'),
    );
    for (const fn of ['attackBonusExprOf', 'saveBonusExprOf', 'checkBonusExprOf']) {
      expect(spellEffects, `${fn} 应定义在 spell-effects.ts`).toContain(`export function ${fn}`);
    }
    const offenders = FILES.filter((rel) => {
      if (rel.endsWith('domain/combat/spell-effects.ts')) return false;
      // `socket.ts` 的**唯一**例外：清「一次性效果」时为了**播报**要取那条法术的骰式原文
      //（「神导术的 +1d4 已用于本次检定」）——**只读来显示，不参与任何判定**。
      if (rel.endsWith('gateway/socket.ts')) return false;
      const code = stripComments(readFileSync(path.join(ROOT, rel), 'utf8'));
      // 只认**字段读取**；`saveBonusExprOf` / `checkBonusExprOf` 这些**函数名**才是口径，必须放行
      return /(attackSaveBonusExpr|saveBonusExpr|checkBonusExpr)(?!Of)/.test(code);
    });
    expect(
      offenders,
      `这些文件自己读了附加骰字段（应改用 *BonusExprOf）：${offenders.join('、')}`,
    ).toEqual([]);
  });

  it('检定入口与两个掷骰入口**同一条守卫**：`resolveCheck` 只在 resolve-check.ts 定义，调用点必须透传', () => {
    const entry = stripComments(
      readFileSync(path.join(ROOT, 'packages/server/src/domain/combat/resolve-check.ts'), 'utf8'),
    );
    expect(entry, '检定入口应定义在 resolve-check.ts（唯一真源）').toContain(
      'export function resolveCheck',
    );
    let checked = 0;
    const missing: string[] = [];
    for (const rel of FILES) {
      const code = stripComments(readFileSync(path.join(ROOT, rel), 'utf8'));
      for (const call of entryCalls(code, ['resolveCheck'])) {
        checked += 1;
        if (!call.body.includes('bonusExpr')) missing.push(rel);
      }
    }
    expect(
      checked,
      'KP 检定入口（executor.ts）应至少有一处 resolveCheck 调用',
    ).toBeGreaterThanOrEqual(1);
    expect(missing, `没透传 bonusExpr 的 resolveCheck 调用：${missing.join('、')}`).toEqual([]);
  });

  it('纯函数层拿得到口径：`socket.ts` 的 resolveCast 调用里按 kind 选读取口径', () => {
    const socket = stripComments(
      readFileSync(path.join(ROOT, 'packages/server/src/gateway/socket.ts'), 'utf8'),
    );
    expect(/resolveCast\(\{[\s\S]{0,700}bonusExprOf/.test(socket)).toBe(true);
    // 网关侧调用点：攻击用 `attackBonusExprOf`、豁免（陷阱/专注/法术）用 `saveBonusExprOf`
    expect(socket).toContain('attackBonusExprOf(board, board.map');
    expect(socket).toContain('saveBonusExprOf(board, board.map');
    expect(socket).toContain('saveBonusExprOf(mapLock.next');
  });
});
