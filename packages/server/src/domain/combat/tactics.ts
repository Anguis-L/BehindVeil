import {
  TOKEN_MON_PREFIX,
  cellInBounds,
  cellsOverlap,
  distanceFt,
  type BattleMapState,
  type Cell,
  type CombatSituation,
  type StateBoard,
  type TacticalOption,
} from '@behindveil/shared';
import { opportunityAttackers } from '../battlemap/opportunity.js';
// 「这只令牌在哪、有多大」的既有唯一读法（`tokenOf`）——走位要按**它自己的**体型判，
// 不新写一套查找，也不把 size 从外面传进来（少一个参数就少一处可能漏传）
import { tokenOf } from '../battlemap/map.js';
import { conditionsOf } from './condition-source.js';
import { effectsOf } from './conditions.js';

/**
 * KP 战术候选生成与打分（M18）。
 *
 * 这是「KP 的决策模型」本体：给定态势，枚举这只怪物这一回合**能做**的事，
 * 按规则口径给每件事打分，取最高分执行。全部确定性、可单测——
 * LLM 只拿结果去叙述，不参与「该不该打」的判断。
 *
 * 打分不是玄学，每一条都能对上规则：
 * - 士气判定成立时，逃跑优先于一切（城主指南「战斗或者逃跑」）
 * - 已经在触及内 → 直接攻击；目标优先挑残血/低甲的（战果最大）
 * - 够不着但移动力能到 → 移动后攻击；若移动会离开别人触及范围，
 *   按「借机攻击」条款计入风险并扣分
 * - 完全够不着 → 接近（保留动作）或疾走（额外移动 = 速度）
 * - 被围且残血 → 撤离（移动不引发借机攻击）或回避（攻击者劣势）
 */

export const SCORE = {
  flee: 100,
  parley: 90,
  attackInReach: 70,
  attackAfterMove: 64,
  disengage: 52,
  dodge: 46,
  // 够不着时「疾走」应当优于「单纯靠近」：疾走能多走一倍，
  // 而单纯靠近只是把动作浪费掉（2026-10-29 实测：地精在 75 尺外选了靠近，
  // 等于每回合少走 30 尺，永远追不上）
  dash: 44,
  approach: 30,
  hold: 1,
} as const;

/** 目标价值：残血与低甲更值得打 */
function targetBonus(enemy: { hp: { current: number; max: number }; ac: number }): number {
  let bonus = 0;
  if (enemy.hp.current <= 0) return -1000;
  if (enemy.hp.current <= Math.floor(enemy.hp.max * 0.5)) bonus += 8;
  if (enemy.hp.current <= 3) bonus += 6;
  if (enemy.ac <= 12) bonus += 4;
  return bonus;
}

/**
 * 目标价值加分的上限（由 `targetBonus` 自己算出来，不手抄）。
 *
 * 用「最惨的目标」探一次：残血（+8）+ 濒死（+6）+ 低甲（+4）= 18。
 * 特殊动作的分数封顶要压在这个上限之上，否则大招连普通攻击都赢不了
 * （见 `special-actions.ts` 的 `SPECIAL_ACTION_SCORE_CAP` 与它的约束用例）。
 */
export const TARGET_BONUS_MAX = targetBonus({ hp: { current: 1, max: 100 }, ac: 1 });

/** 普通攻击（含目标价值）能达到的最高分——特殊动作封顶必须**高于**它 */
export const MAX_IN_REACH_ATTACK_SCORE = SCORE.attackInReach + TARGET_BONUS_MAX;

/**
 * 记一笔**已知的口径局限**（M25 / P1-3 复核结论，刻意不修）：
 *
 * 现在的评分用「目标数 / 单体 / 是否有 rider」当价值代理，**没有算两件事**：
 *
 * 1. **替代成本**：怪物的特殊动作替代的是**整个攻击动作**，而攻击动作在 `attacksPerTurn > 1`
 *    时是好几次攻击（毒牙 = 啮咬 + 两次爪击）。拿「毒息 70」去和「单次攻击 70」比是
 *    口径不对的——方向上**偏保守**：毒息打一个目标 12d6（均 42）远优于一次啮咬（均 15），
 *    但按当前口径它永远选不上。
 * 2. **期望伤害**：`targetBonus` 只加在普通攻击上，特殊动作拿不到。「两个残血低甲目标」
 *    时普攻得 70+18=88 > 毒息 82 → 怪物会去咬而不是吐息两个人，与直觉相反。
 *
 * 两个方向一个偏保守、一个偏激进，说明**不是加个常数能修的**；正确做法是把两边都换成
 * **每动作期望伤害**比较（特殊动作：目标数 × 均伤 × 豁免折减；普通攻击：
 * `attacksPerTurn` × 命中率 × 均伤）。那是设计级改动（会改变**所有**怪物的行为），
 * 留待有真实对局数据后再评估——在那之前不要往这里加手调常数。
 */

/**
 * 这一格对**走位者自己**算不算空位（M25 / P2-25）。
 *
 * ## 为什么必须问「它自己的体型」
 *
 * 这里原来把 `size` **写死成 1** ✗ —— 而 task-44 已经把**摆位**改成按体型算了
 * （`placeToken` / `firstFreeCell` / `syncTokens` / `initMap` / `rebuildTokens`）⇒
 * 于是同一只怪 **「被摆的时候占 2×2、自己走的时候按 1×1」** ✗：
 * - **大怪会踩进一个与自己/别人的占地重叠的格子** ✗（AI 走位是真玩法，玩家看得见）；
 * - **`cellInBounds(cell, grid, 1)`** 同病 ⇒ 锚格在界内、**整块其实出界**也被判「可走」✗。
 *
 * ## 判据从哪来（**不加参数**）
 *
 * 从 `map.tokens` 里读**走位者自己**的 `size`（`tokenOf`，既有唯一读法 ✓）。
 * **有意不加 `size` 参数**：task-44 那条教训是「**入参类型不收 size ⇒ 调用方想传也传不进来**」，
 * 反过来说 —— **能不加参数就不加，少一处可能漏传的接线** ✓。
 * 缺省仍是 1（老数据/普通棋子行为不变 ✓）。
 *
 * `excludeId` 的语义在 size 2 下依然正确：排除的是「自己」，而 `cellsOverlap` 只拿**别人**比 ✓。
 */
function isFree(map: BattleMapState, cell: Cell, excludeId: string): boolean {
  const size = tokenOf(map, excludeId)?.size ?? 1;
  if (!cellInBounds(cell, map.grid, size)) return false;
  return !map.tokens.some((t) => t.id !== excludeId && cellsOverlap({ cell, size }, t));
}

/**
 * 朝目标走最多 budget 格，返回实际能到达的最后一格（不寻路，走直线）。
 *
 * 刻意不做 A*：ADR 明确排除寻路。直线走不过去就停在原地——
 * 这比「绕一圈」更符合桌面跑团「DM 一句话说它冲过来」的粒度。
 */
export function stepToward(
  map: BattleMapState,
  from: Cell,
  target: Cell,
  budgetCells: number,
  excludeId: string,
): { cell: Cell; steps: number } {
  let current = { ...from };
  let steps = 0;
  for (let i = 0; i < budgetCells; i += 1) {
    const dx = Math.sign(target.col - current.col);
    const dy = Math.sign(target.row - current.row);
    if (dx === 0 && dy === 0) break;
    const next = { col: current.col + dx, row: current.row + dy };
    if (!isFree(map, next, excludeId)) break;
    current = next;
    steps += 1;
  }
  return { cell: current, steps };
}

/** 背向威胁走最多 budget 格 */
export function stepAway(
  map: BattleMapState,
  from: Cell,
  threat: Cell,
  budgetCells: number,
  excludeId: string,
): { cell: Cell; steps: number } {
  const away = {
    col: from.col + Math.sign(from.col - threat.col) * budgetCells,
    row: from.row + Math.sign(from.row - threat.row) * budgetCells,
  };
  // 如果与威胁同一格（不该发生），退向地图角落
  const target = away.col === from.col && away.row === from.row ? { col: 0, row: 0 } : away;
  return stepToward(map, from, target, budgetCells, excludeId);
}

/**
 * 找出「贴着目标」的一个空位（用来落位后攻击）。
 *
 * ⚠️ **已知且可接受的不最优**（P2-25 查实，**有意不改**）：候选格是围绕**目标锚格**的 8 格 ✗ ——
 * 对一只 2×2 的目标，「贴身」按原文应当是围绕它的**整块占地**。
 *
 * 为什么判定可接受（行为链，不是「以后再管」）：
 * - 修好 `isFree` 之后，**AI 不可能站进 2×2 目标的占地里** ✓
 *   （目标的 8 邻格里包含「落在它占地内」的那些格 ⇒ `isFree` 会因与目标重叠而拒 ✓）；
 * - 于是最坏结果只是**它可能贴着大怪的角、而不是贴着整块** ——
 *   **仍然共边或共角 ⇒ 仍是「相邻」** ✓，**不构成错，只是不最优** ✗；
 * - 而改它的代价是**重新定义「相邻」并回核本函数的全部调用者** ⇒ 远超本任务 ✓。
 *
 * **将来要改的话**：先回核 `adjacentFreeCell` 的所有调用者（它只服务「落位后攻击」这一条路），
 * 再决定「相邻」是否要按整块占地算 —— **别顺手改** ✓。
 */
function adjacentFreeCell(
  map: BattleMapState,
  target: Cell,
  from: Cell,
  excludeId: string,
): Cell | null {
  const candidates: Cell[] = [];
  for (let dc = -1; dc <= 1; dc += 1) {
    for (let dr = -1; dr <= 1; dr += 1) {
      if (dc === 0 && dr === 0) continue;
      candidates.push({ col: target.col + dc, row: target.row + dr });
    }
  }
  const free = candidates.filter((c) => isFree(map, c, excludeId));
  if (free.length === 0) return null;
  // 优先选离自己起点最近的空位（少走路）
  free.sort((a, b) => {
    const da = Math.abs(a.col - from.col) + Math.abs(a.row - from.row);
    const db = Math.abs(b.col - from.col) + Math.abs(b.row - from.row);
    return da - db;
  });
  return free[0] ?? null;
}

/** 移动这一步会不会吃到借机攻击（离开别人触及范围） */
function opportunityRisk(
  board: StateBoard,
  map: BattleMapState,
  actorTokenId: string,
  from: Cell,
  to: Cell,
): string | undefined {
  if (from.col === to.col && from.row === to.row) return undefined;
  const attackers = opportunityAttackers({
    map,
    board,
    moverId: actorTokenId,
    from,
    to,
  });
  if (attackers.length === 0) return undefined;
  return `移动会离开 ${attackers.map((a) => a.name).join('、')} 的触及范围，可能触发借机攻击`;
}

export interface TacticsInput {
  situation: CombatSituation;
  map: BattleMapState;
  board: StateBoard;
  actorCell: Cell;
}

/** 生成全部候选并按分数降序排列 */
export function generateOptions(input: TacticsInput): TacticalOption[] {
  const { situation, map, board, actorCell } = input;
  const actorId = situation.actor.tokenId;
  const ftPerCell = situation.grid.ftPerCell;
  const budgetCells = Math.floor(situation.actor.remainingFt / ftPerCell);
  const options: TacticalOption[] = [];
  const aliveEnemies = situation.enemies.filter((e) => !e.down);

  const push = (opt: {
    id: string;
    kind: TacticalOption['kind'];
    label: string;
    rationale: string;
    targetTokenId?: string;
    toCell?: Cell;
    moveFt?: number;
    usesAction?: boolean;
    risk?: string;
    score: number;
  }): void => {
    options.push({
      id: opt.id,
      kind: opt.kind,
      label: opt.label,
      rationale: opt.rationale,
      ...(opt.targetTokenId !== undefined ? { targetTokenId: opt.targetTokenId } : {}),
      ...(opt.toCell !== undefined ? { toCell: opt.toCell } : {}),
      moveFt: opt.moveFt ?? 0,
      usesAction: opt.usesAction ?? true,
      ...(opt.risk !== undefined ? { risk: opt.risk } : {}),
      score: opt.score,
    });
  };

  // ⓪ 行动者的状态（唯一来源见 condition-source.ts）：失能就什么都做不了，
  // 速度归零就一步也挪不动。以前这里完全不看状态，导致「被定住的怪还在满场跑」。
  const actorEffects = effectsOf(conditionsOf(board, map, actorId));

  // 失能（含派生失能的麻痹/震慑/石化/昏迷）：规则书「失能」条款——不能执行动作、
  // 附赠动作或反应。必须压过士气逃跑（逃跑本身也是动作），所以放在最前面直接返回。
  if (actorEffects.incapacitated) {
    push({
      id: 'hold',
      kind: 'hold',
      label: '原地戒备',
      rationale: '处于失能状态，无法执行动作、附赠动作或反应，本回合不能行动',
      usesAction: false,
      score: SCORE.hold,
    });
    return options;
  }

  // 速度归零（受擒/束缚/麻痹/震慑/石化/昏迷）：还能打触及内的目标，但任何移动候选都不该出现
  const canMove = !actorEffects.speedZero;

  // 行动者的远程攻击数据（M22 / T-M22-08）：怪物卡上的 `ranged{normalFt,longFt}` 与 `reachFt`。
  // 以前这里完全不看远程，导致带弓的怪一律冲脸。PC 没有远程武器数据 → ranged 为 undefined，
  // 行为与改造前逐字一致（回归口径）。触及缺省 5 尺，与既有近战判定同口径。
  const actorMonster = actorId.startsWith(TOKEN_MON_PREFIX)
    ? board.monsters?.[actorId.slice(TOKEN_MON_PREFIX.length)]
    : undefined;
  const ranged = actorMonster?.ranged;
  const actorReachFt = actorMonster?.reachFt ?? 5;

  // ① 士气：该跑就跑（条款优先于一切战术考量）
  if (situation.morale.shouldFlee) {
    const nearest = aliveEnemies[0];
    // 速度归零时「逃跑」的移动部分不成立：保留逃跑意图，但不生成落点与位移
    const away = canMove
      ? nearest
        ? stepAway(
            map,
            actorCell,
            tokenOfCell(map, nearest.tokenId, actorCell),
            budgetCells,
            actorId,
          )
        : { cell: actorCell, steps: 0 }
      : null;
    push({
      id: 'flee',
      kind: 'flee',
      label: '脱离战斗逃跑',
      rationale: canMove
        ? `士气判定成立（${situation.morale.reason}）：求生本能会让它放弃这场战斗`
        : `士气判定成立（${situation.morale.reason}），但速度已归零，想跑也挪不动`,
      ...(nearest ? { targetTokenId: nearest.tokenId } : {}),
      ...(away !== null ? { toCell: away.cell } : {}),
      moveFt: away !== null ? away.steps * ftPerCell : 0,
      usesAction: true,
      score: SCORE.flee,
    });
    push({
      id: 'parley',
      kind: 'parley',
      label: '举手投降/提出谈和',
      rationale: '智能生物在快输时会试图以非暴力方式结束冲突（谈和）',
      usesAction: true,
      score: SCORE.parley,
    });
  }

  // ② 攻击：逐个敌人评估
  for (const enemy of aliveEnemies) {
    const enemyCell = tokenOfCell(map, enemy.tokenId, actorCell);
    const distFt = distanceFt(actorCell, enemyCell, ftPerCell);
    const bonus = targetBonus(enemy);

    if (distFt <= situation.actor.reachFt) {
      push({
        id: `attack-${enemy.tokenId}`,
        kind: 'attack-melee',
        label: `近战攻击 ${enemy.name}`,
        rationale:
          enemy.hp.current <= Math.floor(enemy.hp.max * 0.5)
            ? `${enemy.name} 已浴血，优先解决受伤的目标`
            : `已经在触及范围内，直接攻击${enemy.name}`,
        targetTokenId: enemy.tokenId,
        moveFt: 0,
        usesAction: true,
        score: SCORE.attackInReach + bonus,
      });
      continue;
    }

    // 远程攻击（M22 / T-M22-08）：超过触及、但在长射程内 → 直接射击。
    // 用 continue 吃掉后面的 charge-/approach/dash：射程内不该冲脸（本次要修的问题）。
    // 放在 canMove 判定之前：射击不是移动，速度归零（受擒/束缚）时仍可射击。
    // 分数沿用「已在触及内直接攻击」档（SCORE.attackInReach）：远程不耗移动、
    // 也不比近战差，不该被疾走/逼近的分数盖过；不动 SCORE 表。
    if (ranged !== undefined && distFt > actorReachFt && distFt <= ranged.longFt) {
      const inNormalRange = distFt <= ranged.normalFt;
      push({
        id: `ranged-${enemy.tokenId}`,
        kind: 'attack-ranged',
        label: `远程射击 ${enemy.name}`,
        rationale: inNormalRange
          ? `距离 ${distFt} 尺，在常规射程内（${ranged.normalFt} 尺）：直接远程射击${enemy.name}`
          : `距离 ${distFt} 尺，超出常规射程（常规 ${ranged.normalFt} 尺，攻击有劣势）：仍可直接远程射击${enemy.name}`,
        targetTokenId: enemy.tokenId,
        moveFt: 0,
        usesAction: true,
        score: SCORE.attackInReach + bonus,
      });
      continue;
    }

    // 速度归零：够不着也挪不过去，本回合不生成 charge-/approach/dash 这类移动候选
    if (!canMove) continue;

    // 移动后能否进入触及
    const spot = adjacentFreeCell(map, enemyCell, actorCell, actorId);
    if (spot !== null) {
      const moveFt = distanceFt(actorCell, spot, ftPerCell);
      if (moveFt <= situation.actor.remainingFt) {
        const risk = opportunityRisk(board, map, actorId, actorCell, spot);
        push({
          id: `charge-${enemy.tokenId}`,
          kind: 'attack-melee',
          label: `移动到 ${enemy.name} 身边并攻击`,
          rationale: `移动 ${moveFt} 尺可以进入触及范围，然后发动攻击`,
          targetTokenId: enemy.tokenId,
          toCell: spot,
          moveFt,
          usesAction: true,
          ...(risk !== undefined ? { risk } : {}),
          score: SCORE.attackAfterMove + bonus - (risk !== undefined ? 10 : 0),
        });
        continue;
      }
    }

    // 够不着：接近或疾走
    const step = stepToward(map, actorCell, enemyCell, budgetCells, actorId);
    const afterFt = distanceFt(step.cell, enemyCell, ftPerCell);
    if (step.steps > 0) {
      push({
        id: `approach-${enemy.tokenId}`,
        kind: 'approach',
        label: `向 ${enemy.name} 靠近 ${step.steps * ftPerCell} 尺`,
        rationale: `还差 ${distFt} 尺，本回合先缩短距离到 ${afterFt} 尺`,
        targetTokenId: enemy.tokenId,
        toCell: step.cell,
        moveFt: step.steps * ftPerCell,
        usesAction: false,
        score: SCORE.approach + Math.min(10, step.steps),
      });
    }
    // 疾走：额外移动 = 速度（这里按「再走一倍剩余」近似，实际由 Host/引擎扣动作）
    const dashStep = stepToward(map, actorCell, enemyCell, budgetCells * 2, actorId);
    if (dashStep.steps > step.steps) {
      push({
        id: `dash-${enemy.tokenId}`,
        kind: 'dash',
        label: `疾走冲向 ${enemy.name}`,
        rationale: `距离太远，疾走可以额外获得等于速度的移动力（${dashStep.steps * ftPerCell} 尺）`,
        targetTokenId: enemy.tokenId,
        toCell: dashStep.cell,
        moveFt: dashStep.steps * ftPerCell,
        usesAction: true,
        score: SCORE.dash,
      });
    }
  }

  // ③ 残血脱身：撤离（移动不引发借机攻击）
  const adjacentEnemies = aliveEnemies.filter((e) => e.distanceFt <= situation.actor.reachFt);
  if (canMove && situation.actor.bloodied && adjacentEnemies.length > 0 && budgetCells > 0) {
    const nearest = adjacentEnemies[0]!;
    const away = stepAway(
      map,
      actorCell,
      tokenOfCell(map, nearest.tokenId, actorCell),
      budgetCells,
      actorId,
    );
    push({
      id: 'disengage',
      kind: 'disengage',
      label: '撤离（撤出近身，不引发借机攻击）',
      rationale: '已浴血且被贴身：撤离动作让本次移动不引发借机攻击，先保住性命',
      toCell: away.cell,
      moveFt: away.steps * ftPerCell,
      usesAction: true,
      score: SCORE.disengage,
    });
  }

  // ④ 被围：回避（攻击者劣势）
  if (adjacentEnemies.length >= 2) {
    push({
      id: 'dodge',
      kind: 'dodge',
      label: '回避（拖住对方）',
      rationale: `被 ${adjacentEnemies.length} 名敌人贴身：回避让针对它的攻击检定具有劣势`,
      usesAction: true,
      score: SCORE.dodge + (situation.actor.bloodied ? 6 : 0),
    });
  }

  // ⑤ 兜底：什么都不做（不该发生，但候选不能为空）
  if (options.length === 0) {
    push({
      id: 'hold',
      kind: 'hold',
      label: '原地戒备',
      rationale: '没有可执行的战术选择，原地戒备',
      usesAction: false,
      score: SCORE.hold,
    });
  }

  // 稳定排序：分数降序，同分保持生成顺序
  return options
    .map((o, index) => ({ o, index }))
    .sort((a, b) => b.o.score - a.o.score || a.index - b.index)
    .map((entry) => entry.o);
}

/** 取某令牌所在格；找不到就用行动者所在格兜底（避免 undefined 传播） */
function tokenOfCell(map: BattleMapState, tokenId: string, fallback: Cell): Cell {
  return map.tokens.find((t) => t.id === tokenId)?.cell ?? fallback;
}

/** 选出最优候选（分数最高，同分取先生成） */
export function chooseOption(options: TacticalOption[]): TacticalOption | null {
  return options[0] ?? null;
}

/** 每回合攻击次数（多动作/multiattack，M19 续作）：夹在 1–6，缺省 1 */
export function attacksPerTurnOf(monster: { attacksPerTurn?: number } | undefined): number {
  const n = monster?.attacksPerTurn ?? 1;
  return Math.max(1, Math.min(6, Math.trunc(n)));
}

/** 攻击动作标签：多次攻击时带次数 */
export function attackLabel(base: string, times: number): string {
  return times > 1 ? base + ' ×' + times : base;
}
