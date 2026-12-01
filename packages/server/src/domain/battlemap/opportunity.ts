import {
  distanceFt,
  type BattleMapState,
  type Cell,
  type Monster,
  type PcWeapon,
  type StateBoard,
} from '@behindveil/shared';
import { equippedItemAcBonus, weaponAttackBonus, weaponDamageExpr } from '../combat/magic-items.js';
import { effectiveStr } from '../combat/item-effects.js';
import { applySpellAc } from '../combat/spell-effects.js';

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
 * 取 PC 当前持用的武器（M20 / T-M20-13）。
 *
 * 选择口径：`sheet.equippedWeapon` 按名字匹配；匹配不到或缺省时取清单第一件。
 * 没有武器清单（旧卡）时返回 `undefined`，调用方退回旧的保守兜底——
 * 这样所有存量卡的行为一字不变。
 */
export function weaponOf(board: StateBoard, tokenId: string): PcWeapon | undefined {
  if (!tokenId.startsWith('pc:')) return undefined;
  const sheet = board.pcs[tokenId.slice('pc:'.length)]?.sheet;
  if (sheet === undefined || sheet.rulebook !== 'dnd5e') return undefined;
  const list = sheet.weapons ?? [];
  if (list.length === 0) return undefined;
  const equipped = sheet.equippedWeapon;
  const byName = equipped !== undefined ? list.find((w) => w.name === equipped) : undefined;
  return byName ?? list[0];
}

/** 属性调整值：5e 口径 floor((分数-10)/2) */
function abilityMod(score: number): number {
  return Math.floor((score - 10) / 2);
}

/**
 * 攻击加值：怪物取卡上的 attackBonus；PC 按 5e 武器攻击口径
 * （力量/敏捷取高 + 熟练加值）——与执行器的攻击兜底同一套算法。
 *
 * 有武器清单时以武器为准（M20 / T-M20-13）：远程武器默认用敏捷，否则用力量，
 * 可用 `ability` 显式覆盖（如灵巧武器）。没有清单时退回旧口径。
 *
 * 魔法武器（M25 / P1-2）：武器的 `magicBonus` 加在这里——它是攻击检定的唯一入口，
 * 改这一处就同时管住借机攻击、AI 指令与网关的 `combat:attack`。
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
  const weapon = weaponOf(board, tokenId);
  if (weapon !== undefined) {
    const ability = weapon.ability ?? (weapon.rangeFt !== undefined ? 'dex' : 'str');
    // 力量手套（P2-7）：力量取值走 `effectiveStr`，否则攻击加值读的是穿手套前的力量
    const score =
      ability === 'str' ? effectiveStr(sheet.items, sheet.abilities.str) : sheet.abilities[ability];
    return abilityMod(score) + sheet.proficiencyBonus + weaponAttackBonus(weapon);
  }
  return (
    Math.max(
      abilityMod(effectiveStr(sheet.items, sheet.abilities.str)),
      abilityMod(sheet.abilities.dex),
    ) + sheet.proficiencyBonus
  );
}

/**
 * 防御方的 AC。
 *
 * 怪物用卡上的 `ac`；PC 用卡上 `ac` + **已装备魔法物品的 AC 加值**（M25 / P1-2，
 * 如龙卫 +1 胸甲、防护戒指）。未装备的物品不算——「捡到 ≠ 戴上」。
 *
 * **法术 AC（M25 / P2-9，2026-10-31 获 Lead 批准的 1 处例外）**：`spellEffects` 里的
 * `acBonus`（虔诚护盾 +2，加值）与 `acSet`（法师护甲 = 13 + 敏捷，**设定值**）在这里合成
 * ——**这是 AC 的唯一推导处**，不在这里合成就得在别处另算一份（「第二处口径」）。
 * `applySpellAc` 是纯函数：`max(基础, acSet) + ΣacBonus`。
 * 没有 `spellEffects` 的旧卡 → 逐字段不变（用例钉住）。
 */
export function armorClassOf(board: StateBoard, tokenId: string): number {
  if (tokenId.startsWith('mon:')) {
    const monId = tokenId.slice('mon:'.length);
    return board.monsters?.[monId]?.ac ?? 10;
  }
  const key = tokenId.slice('pc:'.length);
  const pc = board.pcs[key];
  const sheet = pc?.sheet;
  if (sheet === undefined) return 10;
  if (sheet.rulebook !== 'dnd5e') return 10;
  const base = sheet.ac + equippedItemAcBonus(sheet.items);
  return applySpellAc({
    base,
    spellEffects: pc?.spellEffects,
    dexMod: abilityMod(sheet.abilities.dex),
  });
}

/**
 * 伤害骰式：怪物取卡上 `damageExpr`；PC 有武器清单时取武器（+N 武器把魔法加值
 * 并进骰式，如 `1d8+3+1`），否则 1d8 + 力量修正（保守兜底）。
 */
export function damageExprOf(board: StateBoard, tokenId: string): string | undefined {
  if (tokenId.startsWith('mon:')) {
    const monId = tokenId.slice('mon:'.length);
    return board.monsters?.[monId]?.damageExpr;
  }
  const weapon = weaponOf(board, tokenId);
  if (weapon !== undefined) return weaponDamageExpr(weapon.damageExpr, weapon);
  const key = tokenId.slice('pc:'.length);
  const sheet = board.pcs[key]?.sheet;
  if (sheet === undefined || sheet.rulebook !== 'dnd5e') return undefined;
  const mod = abilityMod(effectiveStr(sheet.items, sheet.abilities.str));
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
