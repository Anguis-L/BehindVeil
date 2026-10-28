import {
  distanceFt,
  type BattleMapState,
  type Cell,
  type Monster,
  type StateBoard,
} from '@behindveil/shared';

/**
 * 机会攻击判定（M17 续作）。
 *
 * 5e 口径：一个生物用移动离开另一个生物的**触及范围**时，后者可以用反应打一次
 * 借机攻击。撤离（Disengage）动作可以让这次移动不触发。
 *
 * 本模块只做**判定**（谁被谁打），掷骰与伤害由网关用既有 CSPCSPRNG 通道完成：
 * 保持「域层纯函数、掷骰在网关」的分层，和 map.ts 一致。
 *
 * 简化口径（写清楚以免误解）：
 * - 触及范围按 `reachFt`（默认 5 尺，即相邻格）；不做长触及武器的区分。
 * - 只看**起点是否在范围内、终点是否还在范围内**；移动路径是否穿过范围
 *   不做逐格模拟（那需要寻路，ADR 明确排除）。
 * - 一次移动只触发一轮：同一个敌人不会因为「离开再进入」重复打。
 */

export const DEFAULT_REACH_FT = 5;

export interface OpportunityAttacker {
  /** 攻击者令牌 id（mon: / pc:） */
  tokenId: string;
  name: string;
  /** 攻击加值（怪物用 attackBonus；PC 用攻击兜底值） */
  attackBonus: number;
  /** 伤害表达式（可为空：无伤害时只叙事） */
  damageExpr?: string;
  /** 距离（便于叙述「它从 5 尺外扑上来」） */
  ft: number;
}

/** 该令牌是否属于「会做借机攻击的一方」——怪物与 PC 都会 */
function isOpposing(a: string, b: string): boolean {
  const aPc = a.startsWith('pc:');
  const bPc = b.startsWith('pc:');
  return aPc !== bPc;
}

function nameOf(board: StateBoard, tokenId: string): string {
  if (tokenId.startsWith('pc:')) {
    const key = tokenId.slice('pc:'.length);
    const sheet = board.pcs[key]?.sheet;
    if (sheet === undefined) return key;
    return sheet.playerName ?? key;
  }
  const monId = tokenId.slice('mon:'.length);
  return board.monsters?.[monId]?.name ?? monId;
}

/**
 * 攻击加值：怪物取卡上的 attackBonus；PC 按 5e 武器攻击口径
 * （力量/敏捷取高 + 熟练加值）——与执行器的攻击兜底同一套算法。
 */
export function attackBonusOf(board: StateBoard, tokenId: string): number {
  if (tokenId.startsWith('mon:')) {
    const monId = tokenId.slice('mon:'.length);
    const mon: Monster | undefined = board.monsters?.[monId];
    return mon?.attackBonus ?? 0;
  }
  const key = tokenId.slice('pc:'.length);
  const sheet = board.pcs[key]?.sheet;
  if (sheet === undefined || sheet.rulebook !== 'dnd5e') return 0;
  const mod = (score: number): number => Math.floor((score - 10) / 2);
  return Math.max(mod(sheet.abilities.str), mod(sheet.abilities.dex)) + sheet.proficiencyBonus;
}

/** 防御方的 AC（怪物用卡上的 ac；PC 用卡上 ac） */
export function armorClassOf(board: StateBoard, tokenId: string): number {
  if (tokenId.startsWith('mon:')) {
    const monId = tokenId.slice('mon:'.length);
    return board.monsters?.[monId]?.ac ?? 10;
  }
  const key = tokenId.slice('pc:'.length);
  const sheet = board.pcs[key]?.sheet;
  if (sheet === undefined) return 10;
  return sheet.rulebook === 'dnd5e' ? sheet.ac : 10;
}

/** 伤害骰式：怪物取卡上 damageExpr；PC 默认 1d8+属性修正（无武器数据时的保守值） */
export function damageExprOf(board: StateBoard, tokenId: string): string | undefined {
  if (tokenId.startsWith('mon:')) {
    const monId = tokenId.slice('mon:'.length);
    return board.monsters?.[monId]?.damageExpr;
  }
  const key = tokenId.slice('pc:'.length);
  const sheet = board.pcs[key]?.sheet;
  if (sheet === undefined || sheet.rulebook !== 'dnd5e') return undefined;
  const mod = Math.floor((sheet.abilities.str - 10) / 2);
  return mod >= 0 ? `1d8+${mod}` : `1d8${mod}`;
}

export interface OpportunityInput {
  map: BattleMapState;
  board: StateBoard;
  /** 移动者令牌 id */
  moverId: string;
  from: Cell;
  to: Cell;
  /** 撤离（Disengage）：本次移动不触发借机攻击 */
  disengage?: boolean;
  reachFt?: number;
}

/**
 * 找出会因为这次移动而获得借机攻击的令牌。
 *
 * 判定：移动者对某敌对令牌「起点在触及内、终点在触及外」→ 该敌对令牌攻击移动者。
 */
export function opportunityAttackers(input: OpportunityInput): OpportunityAttacker[] {
  const { map, board, moverId, from, to } = input;
  if (input.disengage === true) return [];
  const reach = input.reachFt ?? DEFAULT_REACH_FT;
  const ftPerCell = map.grid.ftPerCell;

  return map.tokens
    .filter((t) => t.id !== moverId && isOpposing(t.id, moverId))
    .filter((t) => {
      const wasNear = distanceFt(t.cell, from, ftPerCell) <= reach;
      const stillNear = distanceFt(t.cell, to, ftPerCell) <= reach;
      return wasNear && !stillNear;
    })
    .map((t) => {
      const bonus = attackBonusOf(board, t.id);
      const dmg = damageExprOf(board, t.id);
      return {
        tokenId: t.id,
        name: nameOf(board, t.id),
        attackBonus: bonus,
        ...(dmg !== undefined ? { damageExpr: dmg } : {}),
        ft: distanceFt(t.cell, from, ftPerCell),
      };
    });
}

/** 界面上提前告诉玩家「这一步会触发谁的借机攻击」 */
export function opportunityPreview(input: OpportunityInput): string[] {
  return opportunityAttackers(input).map(
    (a) =>
      `${a.name}（攻击 +${a.attackBonus}${a.damageExpr === undefined ? '' : `，伤害 ${a.damageExpr}`}）`,
  );
}
