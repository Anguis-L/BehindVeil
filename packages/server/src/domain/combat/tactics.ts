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

const SCORE = {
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

function isFree(map: BattleMapState, cell: Cell, excludeId: string): boolean {
  if (!cellInBounds(cell, map.grid, 1)) return false;
  return !map.tokens.some((t) => t.id !== excludeId && cellsOverlap({ cell, size: 1 }, t));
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

/** 找出「贴着目标」的一个空位（用来落位后攻击） */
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
