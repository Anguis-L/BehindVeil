import type { StateBoard, StatePatch } from '@behindveil/shared';
import type { ParsedRoll } from '../dice/evaluator.js';
import { hpPatch, monsterHpPatch } from './engine-writes.js';

/**
 * 伤害/治疗落板的统一入口（T-M20-02）。
 *
 * 全仓「掉落血」有四条来源（KP 怪物回合命中、借机攻击、陷阱、AI 指令），历史上
 * 每一处都各自按 `pc:` / `mon:` 分流到 `hpPatch` / `monsterHpPatch` 再拼 patch。
 * 本模块只做这两件事：**按令牌前缀分流**、**把两种返回归一成同一形状**。
 *
 * 三条硬边界：
 * 1. 规则（含「临时生命值先吸收伤害」「0 血转昏迷」「clamp」）的唯一真相是
 *    `hpPatch` / `monsterHpPatch`——本函数**不重写**它们的内部逻辑，只透传结果。
 * 2. 本模块是纯函数：不掷骰、不做任何 IO（CODING_STANDARDS §2.2 服务端权威）。
 * 3. `applied` 沿用 hpPatch 口径 = 临时生命值吸收量 + 真实生命减少量（见 hpPatch
 *    注释）；调用方拼文案时不要把它当成「真实掉血」，真实掉血用 before → after。
 */
export type PlanDamageResult =
  | {
      ok: true;
      target: 'pc' | 'monster';
      patch: StatePatch;
      applied: number;
      before: number;
      after: number;
      name: string;
    }
  | {
      ok: false;
      reason: 'pc-not-found' | 'monster-not-found' | 'rulebook-mismatch' | 'heal-on-monster';
    };

/**
 * 计算一次伤害/治疗的落板 patch（纯函数）。
 *
 * - `tokenId` 形如 `pc:<memberId>` 或 `mon:<monsterId>`（地图令牌 id 一律带前缀，
 *   见 battlemap/map.ts 的 tokenIdOfPc/tokenIdOfMonster）。以 `mon:` 开头走怪物，
 *   其余一律按 PC 处理（与既有调用点的分流口径一致）。
 * - `opts.critical`：这次伤害是否来自重击。只对 PC 有意义（0 血期间受伤记两次失败，
 *   见 hpPatch），怪物分支忽略——怪物没有死亡豁免。
 * - PC：`before/after` 是真实生命值（`sheet.hp.current`），`applied` 含临时血吸收量。
 * - 怪物：`before/after` 取自 monsterHpPatch，`applied` 归一为 before − after
 *   （怪物无临时血，二者一致）。
 * - `name`：PC 取 `playerName`，怪物取 `monster.name`。
 */
export function planDamage(
  board: StateBoard,
  tokenId: string,
  kind: 'damage' | 'heal',
  roll: ParsedRoll,
  opts?: { critical?: boolean },
): PlanDamageResult {
  if (tokenId.startsWith('mon:')) {
    // 怪物伤害不涉及死亡豁免，opts 直接忽略
    return planMonsterDamage(board, tokenId, kind, roll);
  }
  return planPcDamage(board, tokenId, kind, roll, opts);
}

function planPcDamage(
  board: StateBoard,
  tokenId: string,
  kind: 'damage' | 'heal',
  roll: ParsedRoll,
  opts?: { critical?: boolean },
): PlanDamageResult {
  const key = tokenId.startsWith('pc:') ? tokenId.slice('pc:'.length) : tokenId;
  const pc = board.pcs[key];
  if (pc === undefined) return { ok: false, reason: 'pc-not-found' };

  const produced = hpPatch(board, key, kind, roll, opts);
  if (!produced.ok) return { ok: false, reason: produced.reason };

  // hpPatch 成功即代表这是 5e 卡，patch 里是该 PC 的新整条记录；
  // 这里只是把 after 从 patch 读出来（不自己再算一遍 clamp / 临时血）。
  const nextSheet = produced.patch.pcs?.[key]?.sheet;
  if (pc.sheet.rulebook !== 'dnd5e' || nextSheet === undefined || nextSheet.rulebook !== 'dnd5e') {
    return { ok: false, reason: 'rulebook-mismatch' };
  }

  return {
    ok: true,
    target: 'pc',
    patch: produced.patch,
    applied: produced.applied,
    before: pc.sheet.hp.current,
    after: nextSheet.hp.current,
    name: pc.sheet.playerName,
  };
}

function planMonsterDamage(
  board: StateBoard,
  tokenId: string,
  kind: 'damage' | 'heal',
  roll: ParsedRoll,
): PlanDamageResult {
  const produced = monsterHpPatch(board, tokenId, kind, roll);
  if (!produced.ok) return { ok: false, reason: produced.reason };

  return {
    ok: true,
    target: 'monster',
    patch: produced.patch,
    applied: produced.before - produced.after,
    before: produced.before,
    after: produced.after,
    name: produced.name,
  };
}
