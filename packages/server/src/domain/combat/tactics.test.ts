import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { BattleMapState, ConditionState, Monster, StateBoard } from '@behindveil/shared';
import { buildCombatSituation } from './assessment.js';
import { chooseOption, generateOptions, stepAway, stepToward } from './tactics.js';

/**
 * KP 战术候选与打分（M18）。
 *
 * 这是「KP 决策模型」的本体：候选生成错、打分错，怪物就会做蠢事
 * （站着挨打、放着残血不打、该跑不跑）。每条优先级都要钉住。
 */

const GRID = { cols: 12, rows: 8, ftPerCell: 5 };

function mapWith(
  tokens: Array<{
    id: string;
    col: number;
    row: number;
    /** 体型（P2-25）：缺省 1 —— 既有调用与既有行为完全不变 ✓ */
    size?: number;
    conditions?: ConditionState[];
  }>,
): BattleMapState {
  return {
    name: '测试图',
    asset: 'a.webp',
    grid: GRID,
    tokens: tokens.map((t) => ({
      id: t.id,
      cell: { col: t.col, row: t.row },
      size: t.size ?? 1,
      speedFt: 30,
      movedFt: 0,
      ...(t.conditions !== undefined ? { conditions: t.conditions } : {}),
    })),
    hazards: [],
    pois: [],
    playerVisible: true,
  };
}

/**
 * 守卫（P2-25）：生产代码里**不许再出现「硬编码 1×1」的占位 / 界内判定**。
 *
 * 「修完这一处，生产代码里 1×1 假设归零」是一句**可断言的**话 ⇒ 把它变成守卫，
 * 否则下一个人会在新的地方再写一次（本任务就是这样才发现两处额外残留的 ✓）。
 *
 * 两条纪律，各防一种假绿：
 * - **按结构判，不按字面串**：`size: 1` / `size:1` / `size = 1` / `{ size: 1 }` 都要逮住
 *   ⇒ 用**括号配平**取调用实参，再看那个位置上的表达式**是不是字面量 `1`**
 *   （本仓在这条上栽过：用「切到第一个 `})`」的写法误报过 ✓）；
 * - **反向自检**：断言确实扫到了**带变量的那种写法**（`cellsOverlap({ cell, size }`）——
 *   否则一个路径写错、什么都没扫到的扫描器会**恒绿** ✗。
 */
describe('守卫（P2-25）：生产代码不许硬编码 1×1 的占位/界内判定', () => {
  const ROOT = fileURLToPath(new URL('../../../../..', import.meta.url));
  const SCAN_ROOTS = ['packages/server/src', 'packages/shared/src'];

  function walk(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(full);
    }
    return out;
  }

  /** 去掉注释：注释里出现同一串会让守卫假绿 */
  function stripComments(code: string): string {
    return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  }

  /** 取 `fn(` 的**配平**实参原文（不是「切到第一个 `})`」——那会误报） */
  function callArgsOf(code: string, fn: string): string[] {
    const out: string[] = [];
    const re = new RegExp(`(?<!function\\s)\\b${fn}\\s*\\(`, 'g');
    for (const m of code.matchAll(re)) {
      const start = (m.index ?? 0) + m[0].length;
      let depth = 1;
      let i = start;
      let inStr: string | null = null;
      for (; i < code.length; i += 1) {
        const ch = code[i];
        if (inStr !== null) {
          if (ch === '\\') i += 1;
          else if (ch === inStr) inStr = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') inStr = ch;
        else if (ch === '(' || ch === '{' || ch === '[') depth += 1;
        else if (ch === ')' || ch === '}' || ch === ']') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      out.push(code.slice(start, i));
    }
    return out;
  }

  /** 顶层逗号切分（忽略括号/花括号里的逗号） */
  function splitTopLevel(args: string): string[] {
    const out: string[] = [];
    let depth = 0;
    let current = '';
    let inStr: string | null = null;
    for (let i = 0; i < args.length; i += 1) {
      const ch = args[i]!;
      if (inStr !== null) {
        current += ch;
        if (ch === '\\') {
          current += args[i + 1] ?? '';
          i += 1;
        } else if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') inStr = ch;
      else if (ch === '(' || ch === '{' || ch === '[') depth += 1;
      else if (ch === ')' || ch === '}' || ch === ']') depth -= 1;
      if (ch === ',' && depth === 0) {
        out.push(current);
        current = '';
        continue;
      }
      current += ch;
    }
    out.push(current);
    return out;
  }

  /** 这个表达式是不是**字面量 1**（结构判据：空白/写法变体都算） */
  const isLiteralOne = (expr: string | undefined): boolean =>
    expr !== undefined && /^1$/.test(expr.trim());

  it('`cellsOverlap` 的 `size`、`cellInBounds` 的 size 实参都不许是字面量 1', () => {
    let sawVariableSize = 0; // 反向自检用
    const offenders: string[] = [];

    for (const root of SCAN_ROOTS) {
      for (const file of walk(path.join(ROOT, root))) {
        const code = stripComments(readFileSync(file, 'utf8'));
        const rel = path.relative(ROOT, file);

        for (const args of callArgsOf(code, 'cellsOverlap')) {
          const first = splitTopLevel(args)[0] ?? '';
          const m = /\bsize\s*[:=]\s*([^,}]+)/.exec(first);
          if (m === null) continue;
          if (isLiteralOne(m[1]))
            offenders.push(`${rel}: cellsOverlap({ …, size: ${m[1]!.trim()} })`);
          else sawVariableSize += 1;
        }

        for (const args of callArgsOf(code, 'cellInBounds')) {
          const third = splitTopLevel(args)[2];
          if (third === undefined) continue;
          if (isLiteralOne(third)) offenders.push(`${rel}: cellInBounds(…, ${third.trim()})`);
          else sawVariableSize += 1;
        }
      }
    }

    expect(
      sawVariableSize,
      '反向自检：一个「带变量的 size」都没扫到 ⇒ 扫描器很可能是坏的（路径/配平写错会恒绿）',
    ).toBeGreaterThan(0);
    expect(offenders, `生产代码里还有硬编码 1×1 的判定：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('更强的一条：不许出现**硬编码**的 size=1（局部声明 / 对象字面量；参数默认值不算）', () => {
    /**
     * 为什么补这条（**是反向验证逼出来的**）：上一条只看**调用点传的实参**，
     * 而我拆修复时写成 `const size = 1;`（调用点参数仍是变量 ✓）—— **守卫没响** ✗。
     * ⇒ 「只在调用点判」漏掉了「本地变量被写死 1」这一半 ✗。
     *
     * ⚠️ **第一版这条我写宽了，它误报了** ✗：`\bsize\s*[:=]\s*1\b` 会把
     * **参数默认值**也逮住 —— 而 `firstFreeCell(…, size = 1)` 与 `cellInBounds(cell, grid, size = 1)`
     * 正是**规范写法**（「缺省 = 1」就是这个项目的口径 ✓）。
     * **误报的守卫比没有守卫更糟**（它训练人忽略它 ✓）⇒ 收紧成**硬编码**的两种形状：
     * - **局部声明**：`const|let|var size = 1` ✓（**这就是反向验证用的那种写法** ✓）；
     * - **对象字面量/字面量类型**：`size: 1` ✓（task-44 修掉的 `place()` 里原来就是 `size: 1` ✓）。
     * 参数默认值两种都不匹配 ✓（没有 `const` 且用 `=` 而非 `:` ✓）。
     *
     * 报错信息给**片段**而不是行号：行号是在「去注释后的文本」上算的 ⇒ **会偏移** ✗
     * （我第一版就报了假行号 ✓）。
     */
    const hits: string[] = [];
    for (const root of SCAN_ROOTS) {
      for (const file of walk(path.join(ROOT, root))) {
        const code = stripComments(readFileSync(file, 'utf8'));
        for (const m of code.matchAll(/(?:const|let|var)\s+size\s*=\s*1\b|\bsize\s*:\s*1\b/g)) {
          const i = m.index ?? 0;
          hits.push(
            `${path.relative(ROOT, file)} → …${code.slice(Math.max(0, i - 40), i + 20).replace(/\s+/g, ' ')}…`,
          );
        }
      }
    }
    expect(hits, `生产代码里不该出现硬编码的 size=1：\n${hits.join('\n')}`).toEqual([]);
  });
});

/**
 * P2-25：**AI 走位必须按走位者自己的体型算**（不是硬编码 1×1）。
 *
 * 现场（task-44 的清单里查实、按当时边界留未修）：`tactics.ts` 的 `isFree` 把 `size` 写死 1 ✗，
 * `cellInBounds(cell, grid, 1)` 同病 ✗ ⇒ **同一只怪「被摆的时候占 2×2、自己走的时候按 1×1」** ✗：
 * 大怪会踩进与自己/别人的占地重叠的格子，或锚格在界内、**整块其实出界**也被判可走。
 * 而 task-44 已把摆位改成按体型 ⇒ **这一处不修就是「同一问题两套判据」** ✗。
 *
 * **每条构造都要能区分新旧**（否则不算判别性断言）：
 * 旧写法会走进去/走到边，新写法不会。
 */
describe('stepToward / isFree：走位按体型（P2-25）', () => {
  it('① 大怪不会走向一个会与自己/别人占地重叠的格子（旧写法会走进去）', () => {
    /**
     * 龙 2×2 锚在 (0,0)；一只 1×1 挡在 **(2,1)**；目标在右方。
     * - 旧写法（按 1×1 判）：(1,0) 的**锚格**空着 ⇒ 放行 ⇒ 龙走到 (1,0)，
     *   而它的真实占地是 (1,0)(2,0)(1,1)**(2,1)** ⇒ **压住那只 1×1** ✗；
     * - 新写法：`isFree((1,0))` 按 size 2 算 ⇒ 与 (2,1) 重叠 ⇒ 不放行 ⇒ **停在原地** ✓。
     */
    const map = mapWith([
      { id: 'mon:dragon', col: 0, row: 0, size: 2 },
      { id: 'mon:blocker', col: 2, row: 1, size: 1 },
    ]);
    const res = stepToward(map, { col: 0, row: 0 }, { col: 9, row: 0 }, 6, 'mon:dragon');
    expect(res.cell, '不许压到那只 1×1，只能停在原地').toEqual({ col: 0, row: 0 });
    expect(res.steps).toBe(0);
  });

  it('② 大怪不会被判「整块界内」而其实越界（边界那一格要提前一格停）', () => {
    /**
     * 龙 2×2 从 (0,0) 一路向右走，目标在地图外。
     * - 旧写法：只要**锚格**在界内就放行 ⇒ 能走到 `col = cols-1 = 11` ✗
     *   —— 而 2×2 从 (11,0) 会伸到 col 12 ⇒ **整块出界** ✗；
     * - 新写法：按要求 col+1 也在界内 ⇒ **停在 col 10** ✓。
     */
    const map = mapWith([{ id: 'mon:dragon', col: 0, row: 0, size: 2 }]);
    const res = stepToward(map, { col: 0, row: 0 }, { col: 99, row: 0 }, 20, 'mon:dragon');
    expect(res.cell.col, `整块必须留在图内（${GRID.cols} 列 ⇒ 最大锚列 ${GRID.cols - 2}）`).toBe(
      GRID.cols - 2,
    );
  });

  it('③ **防「修成不动」**：有大怪的地方足够时，它必须真的走起来', () => {
    const map = mapWith([{ id: 'mon:dragon', col: 0, row: 0, size: 2 }]);
    const res = stepToward(map, { col: 0, row: 0 }, { col: 4, row: 0 }, 6, 'mon:dragon');
    expect(res.steps, '没有阻挡时必须照常前进').toBe(4);
    expect(res.cell).toEqual({ col: 4, row: 0 });
  });

  it('④ size 1 的怪照旧（不回归）', () => {
    const map = mapWith([
      { id: 'mon:goblin', col: 0, row: 0, size: 1 },
      { id: 'mon:blocker', col: 1, row: 0, size: 1 },
    ]);
    // 1×1 的正前方被挡 ⇒ 停住（与改造前同结论）
    expect(stepToward(map, { col: 0, row: 0 }, { col: 5, row: 0 }, 5, 'mon:goblin').steps).toBe(0);
    // 让开之后照常走满预算
    const clear = mapWith([{ id: 'mon:goblin', col: 0, row: 0, size: 1 }]);
    expect(stepToward(clear, { col: 0, row: 0 }, { col: 5, row: 0 }, 5, 'mon:goblin').steps).toBe(
      5,
    );
  });
});

const FIGHTER = {
  rulebook: 'dnd5e' as const,
  playerName: '阿尔德里克',
  occupation: '',
  abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
  proficiencyBonus: 2,
  ac: 18,
  hp: { max: 28, current: 28 },
  proficientSkills: [],
  proficientSaves: [],
};

function goblin(over: Partial<Monster> = {}): Monster {
  return {
    id: 'g1',
    name: '地精',
    ac: 15,
    hp: { max: 7, current: 7 },
    attackBonus: 4,
    damageExpr: '1d6+2',
    ...over,
  };
}

function boardWith(over: Partial<StateBoard> = {}): StateBoard {
  return {
    version: 1,
    pcs: { m1: { sheet: FIGHTER, conditions: [], resources: [] } },
    scene: { name: '', time: '', publicDesc: '' },
    facts: [],
    monsters: { g1: goblin() },
    updatedAt: '2026-10-29T00:00:00.000Z',
    ...over,
  };
}

function plan(
  map: BattleMapState,
  board: StateBoard,
  actorId = 'mon:g1',
): ReturnType<typeof generateOptions> {
  const situation = buildCombatSituation(board, map, actorId);
  if (situation === null) throw new Error('态势构建失败');
  const actorCell = map.tokens.find((t) => t.id === actorId)!.cell;
  return generateOptions({ situation, map, board, actorCell });
}

describe('stepToward / stepAway', () => {
  it('朝目标直线走满预算', () => {
    const map = mapWith([{ id: 'mon:g1', col: 0, row: 0 }]);
    const r = stepToward(map, { col: 0, row: 0 }, { col: 6, row: 0 }, 6, 'mon:g1');
    expect(r.cell).toEqual({ col: 6, row: 0 });
    expect(r.steps).toBe(6);
  });

  it('被占格挡住就停在前一格', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 3, row: 0 },
    ]);
    const r = stepToward(map, { col: 0, row: 0 }, { col: 6, row: 0 }, 6, 'mon:g1');
    expect(r.cell).toEqual({ col: 2, row: 0 });
    expect(r.steps).toBe(2);
  });

  it('不出界', () => {
    const map = mapWith([{ id: 'mon:g1', col: 10, row: 7 }]);
    const r = stepToward(map, { col: 10, row: 7 }, { col: 99, row: 99 }, 6, 'mon:g1');
    expect(r.cell.col).toBeLessThan(GRID.cols);
    expect(r.cell.row).toBeLessThan(GRID.rows);
  });

  it('背向威胁移动', () => {
    const map = mapWith([{ id: 'mon:g1', col: 5, row: 5 }]);
    const r = stepAway(map, { col: 5, row: 5 }, { col: 6, row: 5 }, 3, 'mon:g1');
    expect(r.cell.col).toBe(2);
  });
});

describe('generateOptions（决策优先级）', () => {
  it('敌人在触及内 → 直接攻击，分数最高', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const options = plan(map, boardWith());
    const best = chooseOption(options);
    expect(best?.kind).toBe('attack-melee');
    expect(best?.targetTokenId).toBe('pc:m1');
    expect(best?.moveFt).toBe(0);
    expect(best?.rationale).toContain('触及');
  });

  it('优先打残血目标（战果最大）', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
      { id: 'pc:m2', col: 4, row: 5 },
    ]);
    const board = boardWith({
      pcs: {
        m1: { sheet: FIGHTER, conditions: [], resources: [] },
        m2: {
          sheet: { ...FIGHTER, playerName: '莉亚', hp: { max: 28, current: 4 } },
          conditions: [],
          resources: [],
        },
      },
    });
    const best = chooseOption(plan(map, board));
    expect(best?.targetTokenId).toBe('pc:m2');
    expect(best?.rationale).toContain('浴血');
  });

  it('够不着但能走到身边 → 移动 + 攻击', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 4, row: 0 },
    ]);
    const options = plan(map, boardWith());
    const best = chooseOption(options);
    expect(best?.kind).toBe('attack-melee');
    expect(best?.toCell).toBeDefined();
    expect(best?.moveFt).toBeGreaterThan(0);
    // 落点必须贴住目标（相邻格）
    const spot = best!.toCell!;
    expect(Math.max(Math.abs(spot.col - 4), Math.abs(spot.row - 0))).toBe(1);
  });

  it('完全够不着 → 接近或疾走，且不攻击', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 11, row: 7 },
    ]);
    const options = plan(map, boardWith());
    const kinds = options.map((o) => o.kind);
    expect(kinds).toContain('approach');
    expect(kinds).toContain('dash');
    expect(options.some((o) => o.kind === 'attack-melee')).toBe(false);
  });

  it('够不着时优先疾走（疾走能多走一倍，靠近会永远追不上）', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 15, row: 7 },
    ]);
    const options = plan(map, boardWith());
    const dash = options.find((o) => o.kind === 'dash');
    const approach = options.find((o) => o.kind === 'approach');
    expect(dash).toBeDefined();
    if (dash === undefined) return;
    expect(dash.score).toBeGreaterThan(approach?.score ?? 0);
    expect(chooseOption(options)?.kind).toBe('dash');
  });

  it('士气成立 → 逃跑优先于攻击', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'mon:g2', col: 5, row: 6 },
      { id: 'mon:g3', col: 5, row: 4 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const board = boardWith({
      monsters: {
        g1: goblin({ hp: { max: 7, current: 3 } }), // 浴血
        g2: goblin({ id: 'g2', hp: { max: 7, current: 0 } }), // 倒下
        g3: goblin({ id: 'g3', hp: { max: 7, current: 0 } }), // 倒下
      },
    });
    const options = plan(map, board);
    const best = chooseOption(options);
    expect(best?.kind).toBe('flee');
    expect(best?.rationale).toContain('士气');
    expect(options.some((o) => o.kind === 'parley')).toBe(true);
  });

  it('浴血被贴身 → 提供撤离选项', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const board = boardWith({ monsters: { g1: goblin({ hp: { max: 7, current: 3 } }) } });
    const options = plan(map, board);
    const disengage = options.find((o) => o.kind === 'disengage');
    expect(disengage).toBeDefined();
    expect(disengage?.rationale).toContain('借机攻击');
  });

  it('被两人贴身 → 提供回避选项', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
      { id: 'pc:m2', col: 4, row: 5 },
    ]);
    const board = boardWith({
      pcs: {
        m1: { sheet: FIGHTER, conditions: [], resources: [] },
        m2: { sheet: { ...FIGHTER, playerName: '莉亚' }, conditions: [], resources: [] },
      },
    });
    const options = plan(map, board);
    expect(options.some((o) => o.kind === 'dodge')).toBe(true);
  });

  it('移动会离开别人触及范围时标注借机风险并扣分', () => {
    // 地精被两名 PC 夹住，想走去打更远的一个 → 会引发借机
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
      { id: 'pc:m2', col: 0, row: 0 },
    ]);
    const board = boardWith({
      pcs: {
        m1: { sheet: FIGHTER, conditions: [], resources: [] },
        m2: { sheet: { ...FIGHTER, playerName: '莉亚' }, conditions: [], resources: [] },
      },
    });
    const options = plan(map, board);
    const charge = options.find((o) => o.id === 'charge-pc:m2');
    expect(charge).toBeDefined();
    expect(charge?.risk).toContain('借机攻击');
    // 同一个目标若已贴身，分数应高于需要冒险的冲锋
    const inReach = options.find((o) => o.id === 'attack-pc:m1');
    expect(inReach?.score ?? 0).toBeGreaterThan(charge?.score ?? 0);
  });

  it('候选按分数降序排列', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 6, row: 0 },
    ]);
    const options = plan(map, boardWith());
    for (let i = 1; i < options.length; i += 1) {
      expect(options[i - 1]!.score).toBeGreaterThanOrEqual(options[i]!.score);
    }
  });

  it('没有任何敌人时给出兜底候选（候选不能为空）', () => {
    const map = mapWith([{ id: 'mon:g1', col: 5, row: 5 }]);
    const options = plan(map, boardWith({ pcs: {} }));
    expect(options).toHaveLength(1);
    expect(options[0]?.kind).toBe('hold');
  });

  it('倒下的敌人不作为目标', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
      { id: 'pc:m2', col: 4, row: 5 },
    ]);
    const board = boardWith({
      pcs: {
        m1: { sheet: { ...FIGHTER, hp: { max: 28, current: 0 } }, conditions: [], resources: [] },
        m2: { sheet: { ...FIGHTER, playerName: '莉亚' }, conditions: [], resources: [] },
      },
    });
    const options = plan(map, board);
    expect(options.some((o) => o.targetTokenId === 'pc:m1')).toBe(false);
    expect(options.some((o) => o.targetTokenId === 'pc:m2')).toBe(true);
  });
});

describe('generateOptions（吃行动者状态，T-M22-07）', () => {
  it('失能的怪：只返回一条 hold（kind=hold），不生成任何动作类候选', () => {
    // 怪物状态在令牌上（见 condition-source.ts）；即便敌人就在触及内也不能攻击
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5, conditions: [{ id: 'incapacitated', label: '失能' }] },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const options = plan(map, boardWith());
    expect(options).toHaveLength(1);
    expect(options[0]?.kind).toBe('hold');
    expect(options[0]?.rationale).toContain('失能');
  });

  it('失能压过士气：该跑的怪也得留在原地（只一条 hold）', () => {
    // 与「士气成立 → 逃跑优先」同一夹具，只给行动者加失能：逃跑必须被压掉
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5, conditions: [{ id: 'incapacitated', label: '失能' }] },
      { id: 'mon:g2', col: 5, row: 6 },
      { id: 'mon:g3', col: 5, row: 4 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const board = boardWith({
      monsters: {
        g1: goblin({ hp: { max: 7, current: 3 } }), // 浴血，本会触发士气逃跑
        g2: goblin({ id: 'g2', hp: { max: 7, current: 0 } }),
        g3: goblin({ id: 'g3', hp: { max: 7, current: 0 } }),
      },
    });
    const options = plan(map, board);
    expect(options).toHaveLength(1);
    expect(options[0]?.kind).toBe('hold');
  });

  it('PC 行动者的状态从状态板读：失能的 PC 也只剩 hold', () => {
    // 与怪物相反，PC 的状态在状态板上（condition-source.ts 的两处来源口径）
    const map = mapWith([
      { id: 'pc:m1', col: 5, row: 5 },
      { id: 'mon:g1', col: 6, row: 5 },
    ]);
    const board = boardWith({
      pcs: {
        m1: { sheet: FIGHTER, conditions: [{ id: 'incapacitated', label: '失能' }], resources: [] },
      },
      monsters: { g1: goblin() },
    });
    const options = plan(map, board, 'pc:m1');
    expect(options).toHaveLength(1);
    expect(options[0]?.kind).toBe('hold');
  });

  it('被擒抱（速度 0）：不生成任何移动类候选，目标在触及内仍可近战攻击', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5, conditions: [{ id: 'grappled', label: '受擒' }] },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const options = plan(map, boardWith());
    const ids = options.map((o) => o.id);
    expect(ids).not.toContain('approach-pc:m1');
    expect(ids).not.toContain('dash-pc:m1');
    expect(ids).not.toContain('charge-pc:m1');
    expect(ids).toContain('attack-pc:m1');
  });

  it('被擒抱（速度 0）且目标够不着：没有任何移动候选，只剩 hold', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0, conditions: [{ id: 'grappled', label: '受擒' }] },
      { id: 'pc:m1', col: 11, row: 7 },
    ]);
    const options = plan(map, boardWith());
    expect(options).toHaveLength(1);
    expect(options[0]?.kind).toBe('hold');
  });

  it('被束缚（restrained，速度 0）同样不移动，但贴身仍能攻击', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5, conditions: [{ id: 'restrained', label: '束缚' }] },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const options = plan(map, boardWith());
    const ids = options.map((o) => o.id);
    expect(ids).not.toContain('approach-pc:m1');
    expect(ids).not.toContain('dash-pc:m1');
    expect(ids).not.toContain('charge-pc:m1');
    expect(ids).toContain('attack-pc:m1');
  });
});

describe('generateOptions（回归钉：无状态时候选 id 与改造前一致）', () => {
  it('贴身 → 直接攻击', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    expect(plan(map, boardWith()).map((o) => o.id)).toEqual(['attack-pc:m1']);
  });

  it('够得着（需移动一步）→ 冲上去打', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 6, row: 0 },
    ]);
    expect(plan(map, boardWith()).map((o) => o.id)).toEqual(['charge-pc:m1']);
  });

  it('完全够不着 → 疾走 + 接近', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 11, row: 7 },
    ]);
    expect(plan(map, boardWith()).map((o) => o.id)).toEqual(['dash-pc:m1', 'approach-pc:m1']);
  });

  it('士气成立 → 逃跑优先（flee/parley/攻击/撤离）', () => {
    const map = mapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'mon:g2', col: 5, row: 6 },
      { id: 'mon:g3', col: 5, row: 4 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const board = boardWith({
      monsters: {
        g1: goblin({ hp: { max: 7, current: 3 } }),
        g2: goblin({ id: 'g2', hp: { max: 7, current: 0 } }),
        g3: goblin({ id: 'g3', hp: { max: 7, current: 0 } }),
      },
    });
    expect(plan(map, board).map((o) => o.id)).toEqual([
      'flee',
      'parley',
      'attack-pc:m1',
      'disengage',
    ]);
  });
});

/**
 * 远程攻击候选（M22 / T-M22-08）。
 *
 * 以前 `attack-ranged` 这个 kind 只声明、永不产生，带弓的怪一律冲脸。
 * 口径：超过触及、仍在长射程内 → 直接射击，不再生成冲锋类候选；
 * 超过长射程 → 只能靠近/疾走；没有 ranged 数据 → 行为与改造前一致。
 */
describe('generateOptions：远程攻击候选（T-M22-08）', () => {
  /** 大图：12×8 的默认图放不下 80 尺的射程用例（最大对角 55 尺） */
  const BIG_GRID = { cols: 20, rows: 16, ftPerCell: 5 };

  function bigMapWith(tokens: Array<{ id: string; col: number; row: number }>): BattleMapState {
    return {
      name: '测试图',
      asset: 'a.webp',
      grid: BIG_GRID,
      tokens: tokens.map((t) => ({
        id: t.id,
        cell: { col: t.col, row: t.row },
        size: 1,
        speedFt: 30,
        movedFt: 0,
      })),
      hazards: [],
      pois: [],
      playerVisible: true,
    };
  }

  /** 带弓的地精：常规 20 尺 / 长射程 60 尺 */
  function archerBoard(): StateBoard {
    return boardWith({ monsters: { g1: goblin({ ranged: { normalFt: 20, longFt: 60 } }) } });
  }

  it('40 尺（>触及、<=长射程）→ 生成 attack-ranged，且不再生成冲锋/疾走', () => {
    const map = bigMapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 8, row: 0 }, // 8 格 = 40 尺
    ]);
    const options = plan(map, archerBoard());
    expect(options.some((o) => o.kind === 'attack-ranged')).toBe(true);
    const ids = options.map((o) => o.id);
    expect(ids.some((id) => id.startsWith('charge-'))).toBe(false);
    expect(ids).not.toContain('dash-pc:m1');
    expect(ids).not.toContain('approach-pc:m1');
  });

  it('15 尺（常规射程内）→ attack-ranged，rationale 说「常规射程内」', () => {
    const map = bigMapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 3, row: 0 }, // 15 尺
    ]);
    const options = plan(map, archerBoard());
    const shot = options.find((o) => o.kind === 'attack-ranged');
    expect(shot).toBeDefined();
    expect(shot?.rationale).toContain('常规射程内');
    expect(shot?.moveFt).toBe(0);
    expect(chooseOption(options)?.kind).toBe('attack-ranged');
  });

  it('80 尺（>长射程）→ 不生成 attack-ranged，仍生成 approach/dash', () => {
    const map = bigMapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 16, row: 0 }, // 16 格 = 80 尺
    ]);
    const options = plan(map, archerBoard());
    expect(options.some((o) => o.kind === 'attack-ranged')).toBe(false);
    const kinds = options.map((o) => o.kind);
    expect(kinds).toContain('approach');
    expect(kinds).toContain('dash');
  });

  it('没有 ranged 字段 → 候选 id 与改造前一致（回归钉）', () => {
    // 同一 40 尺夹具，换成普通地精（无 ranged）：仍走「够不着就疾走/接近」
    const map = bigMapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 8, row: 0 },
    ]);
    expect(plan(map, boardWith()).map((o) => o.id)).toEqual(['dash-pc:m1', 'approach-pc:m1']);
    // 既有小图夹具（与 T-M22-07 回归钉同口径）
    const small = mapWith([
      { id: 'mon:g1', col: 0, row: 0 },
      { id: 'pc:m1', col: 11, row: 7 },
    ]);
    expect(plan(small, boardWith()).map((o) => o.id)).toEqual(['dash-pc:m1', 'approach-pc:m1']);
  });

  it('目标贴身（<=触及）→ 远程怪也走 attack-melee（回归钉）', () => {
    const map = bigMapWith([
      { id: 'mon:g1', col: 5, row: 5 },
      { id: 'pc:m1', col: 6, row: 5 },
    ]);
    const options = plan(map, archerBoard());
    expect(options.map((o) => o.kind)).toContain('attack-melee');
    expect(options.some((o) => o.kind === 'attack-ranged')).toBe(false);
  });
});
