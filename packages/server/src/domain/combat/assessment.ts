import {
  BLOODIED_RATIO,
  distanceFt,
  type BattleMapState,
  type CombatantState,
  type CombatSituation,
  type MoraleState,
  type StateBoard,
  type TokenState,
} from '@behindveil/shared';
import { armorClassOf, attackBonusOf, damageExprOf } from '../battlemap/opportunity.js';

/**
 * 战斗态势评估（M18）。
 *
 * 把状态板 + 地图压成一份「这只怪物此刻看到的世界」：谁在哪、多远、还剩多少血、
 * 是死是活、该不该跑。全部是确定性计算——**没有任何 LLM 参与**，
 * 因为「它还剩几滴血」这种事让模型猜就会出错。
 *
 * 规则口径（5e 2024）：
 * - 浴血（bloodied）= 生命值 ≤ 上限一半
 * - 士气（城主指南「战斗或者逃跑」）：怪物开始其回合时已经浴血，且超过半数盟友
 *   死亡或失能，而对方无人倒下 → 很可能逃跑；浴血且恐慌 → 也可能逃跑
 */

export const DEFAULT_REACH_FT = 5;

function hpOf(board: StateBoard, tokenId: string): { current: number; max: number } {
  if (tokenId.startsWith('mon:')) {
    const mon = board.monsters?.[tokenId.slice('mon:'.length)];
    return mon?.hp ?? { current: 0, max: 1 };
  }
  const sheet = board.pcs[tokenId.slice('pc:'.length)]?.sheet;
  if (sheet === undefined || sheet.rulebook !== 'dnd5e') return { current: 0, max: 1 };
  return sheet.hp;
}

function nameOf(board: StateBoard, tokenId: string): string {
  if (tokenId.startsWith('mon:')) {
    return board.monsters?.[tokenId.slice('mon:'.length)]?.name ?? tokenId;
  }
  const sheet = board.pcs[tokenId.slice('pc:'.length)]?.sheet;
  if (sheet === undefined) return tokenId;
  return sheet.playerName ?? tokenId;
}

/** 浴血判定：0 血不算「浴血」而是「倒下」 */
export function isBloodied(hp: { current: number; max: number }): boolean {
  if (hp.current <= 0) return false;
  return hp.current <= Math.floor(hp.max * BLOODIED_RATIO);
}

function tokenOf(map: BattleMapState, tokenId: string): TokenState | undefined {
  return map.tokens.find((t) => t.id === tokenId);
}

function isPcToken(tokenId: string): boolean {
  return tokenId.startsWith('pc:');
}

function toCombatant(
  board: StateBoard,
  map: BattleMapState,
  tokenId: string,
  actorCell: { col: number; row: number },
): CombatantState {
  const hp = hpOf(board, tokenId);
  const cell = tokenOf(map, tokenId)?.cell ?? { col: 0, row: 0 };
  return {
    tokenId,
    name: nameOf(board, tokenId),
    isPc: isPcToken(tokenId),
    hp,
    ac: armorClassOf(board, tokenId),
    distanceFt: distanceFt(actorCell, cell, map.grid.ftPerCell),
    down: hp.current <= 0,
    bloodied: isBloodied(hp),
  };
}

/**
 * 士气判定（城主指南「战斗或者逃跑」）。
 *
 * 只实现条款里明确的两条中的第一条 + 一条「明显劣势」兜底：
 * ① 浴血 + 超过半数盟友倒下 + 对方无人倒下 → 该跑
 * ② 浴血 + 恐慌：恐慌是状态，怪物侧暂未建模（状态板只给 PC 记 conditions），
 *    留 `bloodied-frightened` 枚举位以便日后接上，不假装现在就能判。
 * ③ 兜底：浴血且被两个以上敌人贴身、且没有盟友 → 也该跑
 */
export function assessMorale(input: {
  actor: { hp: { current: number; max: number } };
  allies: CombatantState[];
  enemies: CombatantState[];
}): MoraleState {
  const { actor, allies, enemies } = input;
  const actorBloodied = isBloodied(actor.hp);
  if (!actorBloodied) {
    return { shouldFlee: false, reason: '', rule: 'none' };
  }
  const alliesDown = allies.filter((a) => a.down).length;
  const enemiesDown = enemies.filter((e) => e.down).length;
  const totalAllies = allies.length;

  // ① 浴血 + 超过半数盟友倒下 + 对方无人倒下
  if (totalAllies > 0 && alliesDown > totalAllies / 2 && enemiesDown === 0) {
    return {
      shouldFlee: true,
      reason: `已浴血，盟友倒下 ${alliesDown}/${totalAllies}，而对方无人倒下`,
      rule: 'bloodied-allies-down',
    };
  }

  // ③ 浴血 + 无盟友 + 被两个以上敌人贴身
  const adjacentEnemies = enemies.filter((e) => !e.down && e.distanceFt <= DEFAULT_REACH_FT).length;
  if (totalAllies === 0 && adjacentEnemies >= 2) {
    return {
      shouldFlee: true,
      reason: `已浴血且被 ${adjacentEnemies} 名敌人贴身，没有盟友`,
      rule: 'outnumbered',
    };
  }

  return { shouldFlee: false, reason: '', rule: 'none' };
}

/** 构建行动者的战斗态势；令牌不存在或没有地图时返回 null */
export function buildCombatSituation(
  board: StateBoard,
  map: BattleMapState | undefined,
  actorTokenId: string,
): CombatSituation | null {
  if (map === undefined) return null;
  const token = tokenOf(map, actorTokenId);
  if (token === undefined) return null;

  const actorIsPc = isPcToken(actorTokenId);
  const others = map.tokens.filter((t) => t.id !== actorTokenId);
  const enemies = others
    .filter((t) => isPcToken(t.id) !== actorIsPc)
    .map((t) => toCombatant(board, map, t.id, token.cell));
  const allies = others
    .filter((t) => isPcToken(t.id) === actorIsPc)
    .map((t) => toCombatant(board, map, t.id, token.cell));

  const actorHp = hpOf(board, actorTokenId);
  const morale = assessMorale({
    actor: { hp: actorHp },
    allies,
    enemies,
  });

  return {
    actor: {
      tokenId: actorTokenId,
      name: nameOf(board, actorTokenId),
      hp: actorHp,
      ac: armorClassOf(board, actorTokenId),
      attackBonus: attackBonusOf(board, actorTokenId),
      ...(damageExprOf(board, actorTokenId) !== undefined
        ? { damageExpr: damageExprOf(board, actorTokenId) }
        : {}),
      bloodied: isBloodied(actorHp),
      remainingFt: Math.max(0, token.speedFt - token.movedFt),
      reachFt: DEFAULT_REACH_FT,
    },
    enemies,
    allies,
    morale,
    grid: { cols: map.grid.cols, rows: map.grid.rows, ftPerCell: map.grid.ftPerCell },
  };
}
