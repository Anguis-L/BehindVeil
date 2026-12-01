import {
  TOKEN_MON_PREFIX,
  monsterSaveBonusOf,
  type BattleMapState,
  type Cell,
  type ConditionState,
  type DamageType,
  type Monster,
  type MonsterAction,
  type StateBoard,
  type StatePatch,
  type TacticalOption,
} from '@behindveil/shared';
import type { AreaInput } from './area.js';
import { tokensInArea } from './area.js';
import { applyDamageRules } from './attack.js';
import { armorClassOf } from '../battlemap/opportunity.js';
import { conditionsOf, withConditions } from './condition-source.js';
import { damageOnSuccessfulSave } from './hazards.js';
import { resolveSave } from './resolve-save.js';
import { saveBonusExprOf, spellResistancesOf } from './spell-effects.js';
import { SCORE } from './tactics.js';
import { dnd5eSaveModifier } from '../rulebook/dnd5e.js';

/**
 * 怪物特殊动作的域逻辑（M25 / P1-1）：吐息、凝视、眼波、生命汲取。
 *
 * 依据 5e 2024 怪物数据卡（本地参考文本逐条回核，见 `monster-cards.test.ts`），
 * 把「不是一砍」的动作收成纯函数：**只算「该掷什么、掷完怎么算」，不掷骰**——
 * 面值一律由网关的 CSPRNG 骰子引擎产生并落审计流水（CODING_STANDARDS §2.2）。
 *
 * 复用而不是重写（这是本模块存在的理由）：
 * - 覆盖判定 → `area.ts` 的 `tokensInArea`（ADR-2026-10-30 R1「格心落在区域内」）；
 * - 豁免 → `resolve-save.ts` 的 `resolveSave`（掩体/力竭/麻痹自动失败都在里面）；
 * - 成功时的伤害 → `hazards.ts` 的 `damageOnSuccessfulSave`（三支的唯一判据：成功即免 / 成功半伤，
 *   与陷阱、网关法术同一口径）；
 * - 抗性/免疫/易伤 → `attack.ts` 的 `applyDamageRules`（**按现状无条件判定**，
 *   不引入「魔法攻击」概念——那条留给魔法物品任务）。
 *
 * 三条规则口径写在这里，别处不要重复实现：
 * 1. **区域型只掷一次伤害**：锥形吐息对区域内每个生物各掷豁免，伤害骰**共享一次**；
 * 2. **区域型不看全掩体**：`resolveSave` 的 `blocked`（全掩体不可被选为目标）只对
 *    单体目标生效——锥形已经把人罩住了，全掩体不是「不在区域里」；
 * 3. **怪物没有属性数据**：怪物的豁免按 +0 掷并在文案里如实标注（不替它编六维）。
 */

/** 待掷的一条骰子（网关按顺序掷，结果按顺序回传） */
export interface PlannedRoll {
  purpose: 'save' | 'rider-save' | 'damage' | 'attack';
  expr: string;
  /** 归属目标令牌（区域型的伤害骰没有归属） */
  tokenId?: string;
  /** 可读标签（进骰卡与审计备注） */
  label: string;
}

/** 计划命中的目标 */
export interface PlannedTarget {
  tokenId: string;
  cell: Cell;
  ft: number;
}

export interface SpecialActionPlan {
  action: MonsterAction;
  targets: PlannedTarget[];
  rolls: PlannedRoll[];
  /** 射线分配（仅 `kind==='rays'`）：哪一道打谁 */
  rays: Array<{ rayId: string; rayName: string; tokenId: string }>;
}

export type SpecialRefusal =
  | 'action-not-found'
  | 'no-target'
  | 'target-out-of-range'
  | 'actor-not-on-map'
  | 'action-shape-incomplete';

export type PlanResult =
  { ok: true; plan: SpecialActionPlan } | { ok: false; reason: SpecialRefusal; message: string };

export interface PlanInput {
  action: MonsterAction;
  actorTokenId: string;
  board: StateBoard;
  map: BattleMapState;
  /**
   * 调用方（KP 回合）选定的目标。
   * 区域型（`area`）忽略它——覆盖谁由 `tokensInArea` 算；单体凝视/射线/攻击必需。
   */
  targetTokenIds?: readonly string[];
  /**
   * 每个目标的豁免优/劣势（M25 / P2-2，可选）。
   *
   * 为什么要从外面传：**龙卫**给的是「对龙的吐息武器的豁免有优势」，而「谁穿了龙卫、
   * 来源是不是龙的吐息」是**网关**才有的信息（角色卡的 `items` + 怪物实例的 `type` 与
   * 动作的 `breath`）。本模块保持纯函数——不读角色卡、不认识物品，只把调用方算好的
   * 优/劣势喂给 `resolveSave`（它本就有 `mode` 入口，注释写着「由调用方给定」）。
   */
  saveModes?: Readonly<Record<string, 'normal' | 'advantage' | 'disadvantage'>>;
}

function cellOf(map: BattleMapState, tokenId: string): Cell | undefined {
  return map.tokens.find((t) => t.id === tokenId)?.cell;
}

/** 令牌显示名：PC 读角色名、怪物读实例名，找不到时回落到令牌 id */
function nameOf(board: StateBoard, tokenId: string): string {
  if (tokenId.startsWith('pc:')) {
    const sheet = board.pcs[tokenId.slice('pc:'.length)]?.sheet;
    return sheet?.playerName ?? tokenId;
  }
  if (tokenId.startsWith(TOKEN_MON_PREFIX)) {
    return board.monsters?.[tokenId.slice(TOKEN_MON_PREFIX.length)]?.name ?? tokenId;
  }
  return tokenId;
}

/**
 * 目标的豁免基础修正。
 *
 * PC：`dnd5eSaveModifier`（属性调整值 + 熟练 + 物品豁免加值）。
 *
 * 怪物（P1-10 修）：**卡上直写最终值**（`MonsterSchema.saveBonus`，源头＝LMoP 附录数据块，
 * 如邪恶法师 `豁免 INT +5, WIS +3`）—— 与法术结算的 `CastTargetInput.saveBonus` **同名同形状** ✓。
 * **卡上没有 ⇒ 保持 +0 并原样保留那条 reason**（旧卡/模组外的卡行为逐字不变 ✓ 零迁移）。
 *
 * ⚠️ 在此之前这里**永远**返回 +0 ——「替它编一个 CON 调整值才是真的错」这个理由本身是对的
 * （它防的是**编数据** ✗），但我们**有源头** ⇒ 把源头填进卡，就不再需要编 ✓。
 * ⚠️ 本函数不是唯一路径：法术走 `cast.ts` 的 `saveModifierOf`（由 `castTargetOf` 透传）、
 * 陷阱与专注豁免在 `socket.ts` —— 四处**都**读 `monsterSaveBonusOf`（判据一处 ✓）。
 */
function saveBaseOf(
  board: StateBoard,
  tokenId: string,
  ability: Parameters<typeof dnd5eSaveModifier>[1],
): { base: number; reasons: string[] } {
  const reasons: string[] = [];
  if (tokenId.startsWith('pc:')) {
    const sheet = board.pcs[tokenId.slice('pc:'.length)]?.sheet;
    if (sheet !== undefined && sheet.rulebook === 'dnd5e') {
      return { base: dnd5eSaveModifier(sheet, ability), reasons };
    }
    reasons.push('目标不是 5e 卡，豁免按 +0 计');
    return { base: 0, reasons };
  }
  const monster = board.monsters?.[tokenId.slice(TOKEN_MON_PREFIX.length)];
  const bonus = monsterSaveBonusOf(monster, ability);
  if (bonus !== undefined) {
    // 如实标注**这个数是从哪来的**（与「按 +0 计」同一条传统：别让玩家猜）
    reasons.push(
      `${nameOf(board, tokenId)} 的 ${ability.toUpperCase()} 豁免按卡上的 ${bonus >= 0 ? '+' : ''}${bonus} 计`,
    );
    return { base: bonus, reasons };
  }
  reasons.push('怪物数据卡没有六维，豁免按 +0 计');
  return { base: 0, reasons };
}

/**
 * 规划一次特殊动作：算出**命中哪些目标**与**要掷哪些骰子**。
 *
 * 返回的顺序约定（网关必须按序掷、按序回传）：
 * - `save`：先每个目标的豁免骰（按 `targets` 顺序），最后一条共享伤害骰（若有）；
 * - `rays`：逐道「目标豁免 → 该道伤害」；
 * - `attack`：攻击骰 → 伤害骰 → 命中后 rider 的豁免骰。
 */
export function planSpecialAction(input: PlanInput): PlanResult {
  const { action, actorTokenId, board, map } = input;
  const actorCell = cellOf(map, actorTokenId);
  if (actorCell === undefined) {
    return { ok: false, reason: 'actor-not-on-map', message: '施动者不在战术地图上，无法判断覆盖' };
  }

  const rolls: PlannedRoll[] = [];
  const targets: PlannedTarget[] = [];
  const rays: SpecialActionPlan['rays'] = [];

  if (action.kind === 'save' && action.area !== undefined) {
    // 锥/线要有方向：KP 选定的「瞄谁」就是方向（`targetTokenIds[0]`）。
    // 不瞄就没有覆盖——不能替 KP 挑一个方向，那等于替他做战术决定。
    const aimId = input.targetTokenIds?.[0];
    const aimCell = aimId === undefined ? undefined : cellOf(map, aimId);
    if (aimId === undefined || aimCell === undefined) {
      return { ok: false, reason: 'no-target', message: `${action.name}：没有指定瞄准的目标` };
    }
    const directionRad = Math.atan2(aimCell.row - actorCell.row, aimCell.col - actorCell.col);
    const area: AreaInput = { area: action.area, origin: actorCell, directionRad };
    const covered = tokensInArea(map.tokens, area, map.grid).filter(
      (hit) => hit.token.id !== actorTokenId,
    );
    if (covered.length === 0) {
      return { ok: false, reason: 'no-target', message: `${action.name}：区域内没有其他生物` };
    }
    const save = action.save;
    if (save === undefined) {
      return { ok: false, reason: 'action-shape-incomplete', message: `${action.name} 缺豁免条款` };
    }
    for (const hit of covered) {
      targets.push({ tokenId: hit.token.id, cell: hit.token.cell, ft: hit.ft });
      const { base, reasons } = saveBaseOf(board, hit.token.id, save.ability);
      // 祝福术等：豁免额外一颗骰（P2-10）——**防守方**（正在豁免的这个令牌）身上的效果
      const bonusExpr = saveBonusExprOf(board, map, hit.token.id);
      const plan = resolveSave({
        base,
        ability: save.ability,
        conditions: conditionsOf(board, map, hit.token.id),
        dc: save.dc,
        ...(bonusExpr !== undefined ? { bonusExpr } : {}),
        ...(input.saveModes?.[hit.token.id] !== undefined
          ? { mode: input.saveModes[hit.token.id] }
          : {}),
      });
      // 区域型不看全掩体（见模块注释第 2 条）：罩住了就是罩住了
      rolls.push({
        purpose: 'save',
        tokenId: hit.token.id,
        expr: plan.expr,
        label: `${nameOf(board, hit.token.id)} 豁免 DC ${save.dc}${reasons.length > 0 ? `（${reasons.join('；')}）` : ''}`,
      });
    }
    if (action.damage !== undefined) {
      rolls.push({ purpose: 'damage', expr: action.damage.expr, label: `${action.name} 伤害` });
    }
    return { ok: true, plan: { action, targets, rolls, rays } };
  }

  if (action.kind === 'rays') {
    const rayList = action.rays ?? [];
    const count = Math.min(action.raysPerTurn ?? 1, rayList.length);
    const chosen = (input.targetTokenIds ?? []).slice(0, count);
    if (chosen.length === 0) {
      return { ok: false, reason: 'no-target', message: `${action.name}：没有选定射线目标` };
    }
    for (let i = 0; i < chosen.length; i += 1) {
      const tokenId = chosen[i] as string;
      const ray = rayList[i];
      if (ray === undefined) break;
      const cell = cellOf(map, tokenId);
      if (cell === undefined) continue;
      const { base, reasons } = saveBaseOf(board, tokenId, ray.save.ability);
      // 祝福术等：豁免额外一颗骰（P2-10）——防守方
      const bonusExpr = saveBonusExprOf(board, map, tokenId);
      const plan = resolveSave({
        base,
        ability: ray.save.ability,
        conditions: conditionsOf(board, map, tokenId),
        dc: ray.save.dc,
        ...(bonusExpr !== undefined ? { bonusExpr } : {}),
        ...(input.saveModes?.[tokenId] !== undefined ? { mode: input.saveModes[tokenId] } : {}),
      });
      if (plan.blocked !== undefined) continue; // 单体目标：全掩体就是选不中
      const ft =
        Math.max(Math.abs(cell.col - actorCell.col), Math.abs(cell.row - actorCell.row)) *
        map.grid.ftPerCell;
      targets.push({ tokenId, cell, ft });
      rays.push({ rayId: ray.id, rayName: ray.name, tokenId });
      rolls.push({
        purpose: 'save',
        tokenId,
        expr: plan.expr,
        label: `${ray.name}：${nameOf(board, tokenId)} 豁免 DC ${ray.save.dc}${reasons.length > 0 ? `（${reasons.join('；')}）` : ''}`,
      });
      if (ray.damage !== undefined) {
        rolls.push({
          purpose: 'damage',
          tokenId,
          expr: ray.damage.expr,
          label: `${ray.name} 伤害`,
        });
      }
    }
    if (targets.length === 0) {
      return {
        ok: false,
        reason: 'target-out-of-range',
        message: `${action.name}：没有可命中的目标`,
      };
    }
    return { ok: true, plan: { action, targets, rolls, rays } };
  }

  // kind === 'save' 且无区域：单体强制豁免（诺西克腐化凝视这类）
  if (action.kind === 'save') {
    const tokenId = input.targetTokenIds?.[0];
    if (tokenId === undefined) {
      return { ok: false, reason: 'no-target', message: `${action.name}：没有选定目标` };
    }
    const cell = cellOf(map, tokenId);
    if (cell === undefined) {
      return {
        ok: false,
        reason: 'target-out-of-range',
        message: `${action.name}：目标不在战术地图上`,
      };
    }
    const ft =
      Math.max(Math.abs(cell.col - actorCell.col), Math.abs(cell.row - actorCell.row)) *
      map.grid.ftPerCell;
    if (action.rangeFt !== undefined && ft > action.rangeFt) {
      return {
        ok: false,
        reason: 'target-out-of-range',
        message: `${action.name}：目标在 ${ft} 尺外，超出 ${action.rangeFt} 尺射程`,
      };
    }
    const save = action.save;
    if (save === undefined) {
      return { ok: false, reason: 'action-shape-incomplete', message: `${action.name} 缺豁免条款` };
    }
    const { base, reasons } = saveBaseOf(board, tokenId, save.ability);
    // 祝福术等：豁免额外一颗骰（P2-10）——防守方
    const bonusExpr = saveBonusExprOf(board, map, tokenId);
    const plan = resolveSave({
      base,
      ability: save.ability,
      conditions: conditionsOf(board, map, tokenId),
      dc: save.dc,
      ...(bonusExpr !== undefined ? { bonusExpr } : {}),
      ...(input.saveModes?.[tokenId] !== undefined ? { mode: input.saveModes[tokenId] } : {}),
    });
    if (plan.blocked !== undefined) {
      return {
        ok: false,
        reason: 'target-out-of-range',
        message: `${action.name}：${plan.blocked}`,
      };
    }
    targets.push({ tokenId, cell, ft });
    rolls.push({
      purpose: 'save',
      tokenId,
      expr: plan.expr,
      label: `${nameOf(board, tokenId)} 豁免 DC ${save.dc}${reasons.length > 0 ? `（${reasons.join('；')}）` : ''}`,
    });
    if (action.damage !== undefined) {
      rolls.push({
        purpose: 'damage',
        tokenId,
        expr: action.damage.expr,
        label: `${action.name} 伤害`,
      });
    }
    return { ok: true, plan: { action, targets, rolls, rays } };
  }

  // kind === 'attack'：命中链路 + 命中后的 rider（生命汲取）
  const tokenId = input.targetTokenIds?.[0];
  if (tokenId === undefined) {
    return { ok: false, reason: 'no-target', message: `${action.name}：没有选定目标` };
  }
  const cell = cellOf(map, tokenId);
  if (cell === undefined) {
    return {
      ok: false,
      reason: 'target-out-of-range',
      message: `${action.name}：目标不在战术地图上`,
    };
  }
  targets.push({ tokenId, cell, ft: 0 });
  rolls.push({
    purpose: 'attack',
    tokenId,
    expr: `1d20+${action.attackBonus ?? 0}>=${armorClassOf(board, tokenId)}`,
    label: `${action.name}：攻击 ${nameOf(board, tokenId)}`,
  });
  if (action.damage !== undefined) {
    rolls.push({
      purpose: 'damage',
      tokenId,
      expr: action.damage.expr,
      label: `${action.name} 伤害`,
    });
  }
  if (action.rider !== undefined) {
    const { base, reasons } = saveBaseOf(board, tokenId, action.rider.save.ability);
    // 祝福术等：rider 豁免也额外一颗骰（P2-10）——防守方
    const bonusExpr = saveBonusExprOf(board, map, tokenId);
    const plan = resolveSave({
      base,
      ability: action.rider.save.ability,
      conditions: conditionsOf(board, map, tokenId),
      dc: action.rider.save.dc,
      ...(bonusExpr !== undefined ? { bonusExpr } : {}),
      ...(input.saveModes?.[tokenId] !== undefined ? { mode: input.saveModes[tokenId] } : {}),
    });
    rolls.push({
      purpose: 'rider-save',
      tokenId,
      expr: plan.expr,
      label: `${nameOf(board, tokenId)} 抵抗 ${action.name}：DC ${action.rider.save.dc}${reasons.length > 0 ? `（${reasons.join('；')}）` : ''}`,
    });
  }
  return { ok: true, plan: { action, targets, rolls, rays } };
}

/** 一条已掷出的骰子结果（按 `plan.rolls` 顺序回传） */
export interface RolledResult {
  total: number;
  /** 带判定后缀的骰子（豁免/攻击）的成功与否；伤害骰为 undefined */
  success?: boolean;
  /** 重击（攻击骰 `critical`） */
  critical?: boolean;
}

export interface TargetOutcome {
  tokenId: string;
  /** 豁免：掷出值与是否成功（自动失败按失败计） */
  saveRolled?: number;
  saveSuccess?: boolean;
  /** 命中（仅 attack 家族） */
  hit?: boolean;
  /** 伤害：原始值 → 半伤后 → 套完抗性后的最终值 */
  rawDamage?: number;
  halved?: boolean;
  finalDamage?: number;
  /** 失败时附加的状态 */
  condition?: MonsterAction['condition'];
  /** rider：生命上限要削减的量（= 本次实际受到的伤害） */
  hpMaxReduction?: number;
  /** 可读过程（进骰卡、审计与 prompt） */
  steps: string[];
}

export interface OutcomeResult {
  outcomes: TargetOutcome[];
  /** 整条动作的一句话总结 */
  summary: string;
}

export interface OutcomeInput {
  plan: SpecialActionPlan;
  rolled: readonly RolledResult[];
  board: StateBoard;
}

function defensesOf(board: StateBoard, tokenId: string) {
  /**
   * P2-14：**法术带来的抗性**（防护毒素 = 毒素抗性）与卡上的抗性**取并集、不覆盖**
   * （`applyDamageRules` 的合并本就是既有语义）。PC 目标也要走这条——防护毒素的
   * 抗性就在 PC 身上。
   */
  const fromSpells = spellResistancesOf(board, board.map, tokenId);
  if (!tokenId.startsWith(TOKEN_MON_PREFIX)) {
    return fromSpells.length === 0 ? {} : { resistances: fromSpells };
  }
  const monster = board.monsters?.[tokenId.slice(TOKEN_MON_PREFIX.length)];
  const merged = [...new Set([...(monster?.resistances ?? []), ...fromSpells])];
  return {
    ...(merged.length > 0 ? { resistances: merged } : {}),
    ...(monster?.immunities !== undefined ? { immunities: monster.immunities } : {}),
    ...(monster?.vulnerabilities !== undefined ? { vulnerabilities: monster.vulnerabilities } : {}),
  };
}

/**
 * 把掷骰结果折算成每个目标的最终效果（纯函数，不落板）。
 *
 * 顺序严格照规则书：**先掷伤害 → 成功豁免减半（向下取整）→ 再套抗性/免疫/易伤**。
 * `applyDamageRules` 内部的减半**不**复用——那是抗性减半，与「豁免成功减半」是两回事，
 * 两者叠加时顺序不同就会算错（12d6 掷 42 → 半伤 21 → 抗性 10，而不是 42 → 抗性 21 → 半伤 10）。
 */
export function applySpecialActionRolls(input: OutcomeInput): OutcomeResult {
  const { plan, rolled, board } = input;
  const byTarget = new Map<string, TargetOutcome>();
  const ensure = (tokenId: string): TargetOutcome => {
    const existing = byTarget.get(tokenId);
    if (existing !== undefined) return existing;
    const fresh: TargetOutcome = { tokenId, steps: [] };
    byTarget.set(tokenId, fresh);
    return fresh;
  };

  for (const target of plan.targets) ensure(target.tokenId);

  // 区域型的共享伤害骰：解析成「一个数字」，再按每个目标的豁免决定是否减半
  let areaDamage: number | undefined;

  plan.rolls.forEach((roll, index) => {
    const result = rolled[index];
    if (result === undefined) return;
    const outcome = roll.tokenId !== undefined ? ensure(roll.tokenId) : undefined;

    switch (roll.purpose) {
      case 'save': {
        if (outcome === undefined) return;
        outcome.saveRolled = result.total;
        outcome.saveSuccess = result.success === true;
        outcome.steps.push(
          `${roll.label}：掷出 ${result.total}（${result.success === true ? '成功' : '失败'}）`,
        );
        break;
      }
      case 'rider-save': {
        if (outcome === undefined) return;
        outcome.saveRolled = result.total;
        outcome.saveSuccess = result.success === true;
        outcome.steps.push(
          `${roll.label}：掷出 ${result.total}（${result.success === true ? '成功' : '失败'}）`,
        );
        break;
      }
      case 'attack': {
        if (outcome === undefined) return;
        const hit = result.success === true || result.critical === true;
        outcome.hit = hit;
        outcome.steps.push(`${roll.label}：掷出 ${result.total}（${hit ? '命中' : '未命中'}）`);
        break;
      }
      case 'damage': {
        outcome?.steps.push(`${roll.label}：${roll.expr} = ${result.total}`);
        if (outcome === undefined) areaDamage = result.total;
        else outcome.rawDamage = result.total;
        break;
      }
    }
  });

  const action = plan.action;
  for (const target of plan.targets) {
    const outcome = ensure(target.tokenId);
    const isAttack = action.kind === 'attack';
    // 攻击型：未命中就没有后续（伤害、rider 都不发生）
    const proceeded = !isAttack || outcome.hit === true;
    /**
     * 成功豁免减半：**只由「伤害自己声明了 halfOnSuccess」的动作决定**。
     * 射线逐道带自己的声明；区域/单体看动作的 `damage`。
     * ⚠️ 不能拿「rider 豁免成功」当减半条件——怨灵生命汲取的 rider 只减生命上限，
     * 伤害是全额（这是规则，不是我们想当然）。
     *
     * ⚠️ **P0-14 修**：这里原来写作 `halveOnSave ? halveDamageOnSave(raw, true) : raw` ✗ ——
     * **只有两支**，于是「豁免成功且 `halfOnSuccess` 缺省（= **成功即免**）」落进 `else`
     * 打了**全额** ✗。实测反例：**诺西克腐化凝视**原文「必须成功通过一次 DC 12 的体质豁免
     * 检定以抵抗此魔法，**否则**受到 10（3d6）死灵伤害」⇒ 成功 = 抵抗住 = **0** ✓，而引擎打了 10 ✗。
     * 现在成功时的伤害一律走 `damageOnSuccessfulSave`（**与网关法术那条同一判据** ✓）。
     *
     * ⚠️ **但先要问「这次的豁免管不管伤害」** ✗：`attack` 型的 `outcome.saveSuccess` 来自
     * **rider 豁免**（怨灵生命汲取：命中后 DC 13 体质豁免，只管「生命上限是否削减」，
     * **伤害是命中即全额**）⇒ 拿它 gate 伤害会把命中的 16 点算成 0 ✗
     * （**我第一版就这么错了，现有用例逮住** ✓ —— 这条注释就是那次教训）。
     * 只有 `save`（单体/区域强制豁免）与 `rays`（每道射线自带豁免）的伤害由豁免决定 ✓。
     */
    const halfFlag =
      action.kind === 'rays'
        ? rayHalfOnSuccess(plan, target.tokenId)
        : action.damage?.halfOnSuccess === true;
    const damageGatedBySave = action.kind === 'save' || action.kind === 'rays';
    const raw = outcome.rawDamage ?? areaDamage;
    if (proceeded && raw !== undefined) {
      // 区域型的伤害是共享一次掷骰：每个目标的「原始伤害」都记这笔，便于逐目标核对
      if (outcome.rawDamage === undefined) outcome.rawDamage = raw;
      const savedForReal = damageGatedBySave && outcome.saveSuccess === true;
      const afterSave = savedForReal ? damageOnSuccessfulSave(raw, halfFlag) : Math.max(0, raw);
      outcome.halved = savedForReal && halfFlag;
      const rules = applyDamageRules({
        total: afterSave,
        ...(action.kind === 'rays'
          ? rayDamageType(plan, target.tokenId)
          : action.damage !== undefined
            ? { damageType: action.damage.type }
            : {}),
        ...defensesOf(board, target.tokenId),
      });
      outcome.finalDamage = rules.hpDamage;
      outcome.steps.push(
        !savedForReal
          ? `伤害 ${afterSave}`
          : halfFlag
            ? `豁免成功：伤害减半（${raw} → ${afterSave}）`
            : `豁免成功：未受伤害（${raw} → 0）`,
      );
    }
    // 状态：失败才附加（攻击型还要先命中）
    const condition =
      action.kind === 'rays' ? rayCondition(plan, target.tokenId) : action.condition;
    if (proceeded && condition !== undefined && outcome.saveSuccess !== true) {
      outcome.condition = condition;
      outcome.steps.push(`附加状态：${condition.id}`);
    }
    // rider：生命上限削减（怨灵生命汲取），命中 + 豁免失败才生效
    if (
      isAttack &&
      action.rider?.effect === 'reduce-hp-max' &&
      outcome.hit === true &&
      outcome.saveSuccess !== true
    ) {
      const applied = outcome.finalDamage ?? 0;
      if (applied > 0) {
        outcome.hpMaxReduction = applied;
        outcome.steps.push(`生命上限降低 ${applied}（持续到长休）`);
      }
    }
  }

  const outcomes = [...byTarget.values()];
  const totalDamage = outcomes.reduce((sum, o) => sum + (o.finalDamage ?? 0), 0);
  const summary = `${action.name}：命中 ${outcomes.length} 个目标${totalDamage > 0 ? `，共 ${totalDamage} 点伤害` : ''}`;
  return { outcomes, summary };
}

function rayOf(plan: SpecialActionPlan, tokenId: string) {
  const assigned = plan.rays.find((r) => r.tokenId === tokenId);
  if (assigned === undefined) return undefined;
  return plan.action.rays?.find((r) => r.id === assigned.rayId);
}

function rayHalfOnSuccess(plan: SpecialActionPlan, tokenId: string): boolean {
  return rayOf(plan, tokenId)?.damage?.halfOnSuccess === true;
}

function rayCondition(plan: SpecialActionPlan, tokenId: string): MonsterAction['condition'] {
  return rayOf(plan, tokenId)?.condition;
}

/** 该目标中的那一道射线的伤害类型（射线各自带类型，动作层没有） */
function rayDamageType(plan: SpecialActionPlan, tokenId: string): { damageType?: DamageType } {
  const type = rayOf(plan, tokenId)?.damage?.type;
  return type === undefined ? {} : { damageType: type };
}

/**
 * 状态补丁：把「附加状态」与「生命上限削减」落成状态板补丁（纯函数）。
 *
 * 伤害不走这里——它由网关的 `landSpellDamage` / `planDamage` 落（既有落血路径，
 * 抗性/临时血/昏迷一条龙）。本函数只负责 `conditions` 与 `hpMaxReduction`：
 * - 状态按 `ConditionSchema` 落（`rounds` 只记数字，**不建计时器**，ADR-3-06）；
 * - 生命上限削减**真的减在 `sheet.hp.max` 上**，并把削减量累加到 `hpMaxReduction`，
 *   长休时按它复原（见 `rest.ts`）；上限降到低于当前值时把当前值一并压下去
 *   （「当前血量不可能高于上限」）。
 *
 * ## 状态一律走 `withConditions`（P1-11 修的结构问题）
 * 本函数**曾经**手写 `conditions: [...pc.conditions, ...added]` —— 那是**第二个状态写入口**，
 * 绕过 `domain/combat/condition-source.ts` 的 `withConditions`（唯一写侧收敛点）。
 * 后果不是「功能坏了」，而是**「唯一收敛点」这句话变成假的**：下一批人按那句话去改
 * 免疫/去重/计时，就会漏掉这一条路（与我们杀了一年的「同一件事两处实现」同形）。
 * 现在：读 `conditionsOf`、写 `withConditions`，**不再手写前缀判断**。
 *
 * ⚠️ **已知的能力缺失（不在本任务修）**：`TOKEN_MON_PREFIX` 分支**只改 hp、不加条件** ——
 * 即「怪物动作给怪物自己落状态」这条路本来就不成立。它是**独立缺口**（P1-11 实测上报），
 * 与免疫拦截无关；免疫拦截在这个分支目前是 no-op（怪物根本没有被落过状态）。
 */
export function specialActionStatusPatch(
  board: StateBoard,
  applies: readonly {
    tokenId: string;
    condition?: MonsterAction['condition'];
    /** 本次实际受到的伤害（由网关按落板结果给：临时血吸收 + 真实掉血） */
    hpMaxReduction?: number;
  }[],
  /** 战术地图：PC 目标不需要；写怪物令牌时若缺省则该条跳过（`withConditions` 同口径） */
  map?: BattleMapState,
): StatePatch {
  let pcs: NonNullable<StatePatch['pcs']> | undefined;
  const monsters: NonNullable<StatePatch['monsters']> = {};

  for (const apply of applies) {
    const reduction = Math.max(0, Math.trunc(apply.hpMaxReduction ?? 0));
    const condition = apply.condition;
    if (reduction === 0 && condition === undefined) continue;

    if (apply.tokenId.startsWith('pc:')) {
      const key = apply.tokenId.slice('pc:'.length);
      const pc = board.pcs[key];
      if (pc === undefined || pc.sheet.rulebook !== 'dnd5e') continue;
      const added: ConditionState[] = condition === undefined ? [] : [conditionStateOf(condition)];
      const max = pc.sheet.hp.max - reduction;
      const current = Math.min(pc.sheet.hp.current, Math.max(0, max));
      // ① 状态**走唯一写入口**（`conditionsOf` 读 / `withConditions` 写）——
      //    曾经这里是手写的 `conditions: [...pc.conditions, ...added]`，那是第二个写入口
      //    （见函数头注释）。先经收敛点算出「带状态的条目」，再叠本函数独有的 HP 语义。
      const patch =
        added.length > 0
          ? withConditions(board, map, apply.tokenId, [
              ...conditionsOf(board, map, apply.tokenId),
              ...added,
            ])
          : null;
      const withConditionsPc = patch?.pcs?.[key];
      // ② HP 上限削减是本函数的实例语义（不是状态，`withConditions` 不管它）
      pcs = {
        ...pcs,
        [key]: {
          ...(withConditionsPc ?? pc),
          sheet: { ...pc.sheet, hp: { max, current } },
          ...(reduction > 0 ? { hpMaxReduction: (pc.hpMaxReduction ?? 0) + reduction } : {}),
        },
      };
      continue;
    }

    if (apply.tokenId.startsWith(TOKEN_MON_PREFIX)) {
      const key = apply.tokenId.slice(TOKEN_MON_PREFIX.length);
      const monster = board.monsters?.[key];
      if (monster === undefined) continue;
      monsters[key] = {
        ...monster,
        // 怪物不吃状态板 PC 层字段：削减直接减在上限上（怪物没有长休复原口径，如实记在播报里）
        hp: { max: Math.max(0, monster.hp.max - reduction), current: monster.hp.current },
      };
    }
  }

  return {
    ...(pcs !== undefined && Object.keys(pcs).length > 0 ? { pcs } : {}),
    ...(Object.keys(monsters).length > 0 ? { monsters } : {}),
  };
}

function conditionStateOf(condition: NonNullable<MonsterAction['condition']>): ConditionState {
  return {
    label: condition.note ?? condition.id,
    id: condition.id,
    ...(condition.rounds !== undefined ? { rounds: condition.rounds } : {}),
  };
}

/** 充能门槛（`min` 缺省视为不可充能 → 永不恢复） */
export function rechargeMinOf(action: MonsterAction): number | null {
  return action.recharge?.min ?? null;
}

/**
 * 怪物回合开始时的充能掷骰（5e 口径）。
 *
 * 只掷**已花掉且声明了充能**的动作；`face ≥ min` 即恢复。**不掷骰**：面值由调用方
 * （网关 CSPRNG）传入。返回新的「仍在充能」清单与本次恢复的动作 id。
 */
export function applyRechargeRolls(
  monster: Pick<Monster, 'actions' | 'rechargeSpent'>,
  faces: readonly { actionId: string; face: number }[],
): { spent: string[]; recovered: string[] } {
  const spent = [...(monster.rechargeSpent ?? [])];
  const recovered: string[] = [];
  for (const roll of faces) {
    const action = monster.actions?.find((a) => a.id === roll.actionId);
    if (action === undefined) continue;
    const min = rechargeMinOf(action);
    if (min === null) continue;
    if (Math.trunc(roll.face) >= min) recovered.push(action.id);
  }
  return { spent: spent.filter((id) => !recovered.includes(id)), recovered };
}

/** 这只怪物这一回合可以用的特殊动作（充能中的不算） */
export function readyActions(monster: Pick<Monster, 'actions' | 'rechargeSpent'>): MonsterAction[] {
  const spent = monster.rechargeSpent ?? [];
  return (monster.actions ?? []).filter((a) => !spent.includes(a.id));
}

export interface OptionInput {
  monster: Monster;
  actorTokenId: string;
  board: StateBoard;
  map: BattleMapState;
  /** 场上敌人（供打分与目标选择）：按「最有价值」排序由调用方决定，本函数取前几个 */
  enemies: readonly { tokenId: string }[];
}

/**
 * 特殊动作的分数封顶（M25 / P1-3）。
 *
 * 两条约束**同时**成立，而区间 (88, 90) 里只有 89 这一个整数：
 * - **必须低于 `parley`（90）**：`tactics.ts` 自己声明「士气判定成立时，逃跑优先于一切」，
 *   而没封顶时锥内 3 人 → 毒息 94 > parley 90、4 人 → 106 > flee 100——等于让大招压过士气，
 *   那是实现与既有口径的冲突，不是调参；
 * - **必须高于普通攻击的上限**（`MAX_IN_REACH_ATTACK_SCORE` = 70 + 18 = 88）：否则大招
 *   连普通攻击都赢不了，「覆盖多目标」的战术价值就白算了。
 *
 * 写成 `SCORE.parley - 1` 而不是字面量 89：将来谁调 `parley`/`flee` 的分，封顶跟着走；
 * 常量约束用例会把「落到区间外」变成红灯，而不是静默失配。
 */
export const SPECIAL_ACTION_SCORE_CAP = SCORE.parley - 1;

/** 封顶只压上限，不动其余分数（低分候选之间的相对关系不变） */
function capScore(score: number): number {
  return Math.min(score, SPECIAL_ACTION_SCORE_CAP);
}

/**
 * 合并「普通战术候选」与「特殊动作候选」（M25 / P1-3）。
 *
 * 排序口径沿用 `generateOptions` 的既有约定，并补一条**显式**规则：
 * 1. 分数降序；
 * 2. **同分时特殊动作排后**——原来这靠「特殊候选恰好是追加在末尾」这个巧合成立
 *    （`chooseOption` 取 `options[0]`），哪天有人调整合并顺序就会静默翻转；
 * 3. 其余同分保持生成顺序（稳定）。
 *
 * 为什么选「同分排后」而不是「必须严格高于最优普攻」：前者只改排序、分数语义不变，
 * 候选仍可见、Host 仍能改选；后者会让一个与普攻同分的候选**榜上有名却永不入选**，
 * 在 UI 上是骗人的。
 */
export function mergeTacticalOptions(
  generated: readonly TacticalOption[],
  special: readonly TacticalOption[],
): TacticalOption[] {
  const merged = [
    ...generated.map((option, index) => ({ option, index })),
    ...special.map((option, index) => ({ option, index: generated.length + index })),
  ];
  // 协议里候选上限是 8（`CombatPlanSchema.options`），排序后砍尾——留下的必是最高分
  return merged
    .sort(
      (a, b) =>
        b.option.score - a.option.score ||
        // 同分时**按 kind 判定**（而不是「来自哪个参数」）：无论候选从哪一路进来，
        // `kind === 'special'` 都排在普通动作之后——规则写在 kind 上，语义才不会被调用顺序左右
        Number(a.option.kind === 'special') - Number(b.option.kind === 'special') ||
        a.index - b.index,
    )
    .slice(0, 8)
    .map((entry) => entry.option);
}

/**
 * 生成特殊动作候选（供 KP 战术列表）。
 *
 * 打分口径（与 `tactics.ts` 的既有档位同一量纲，且**统一受 `SPECIAL_ACTION_SCORE_CAP` 封顶**）：
 * - 区域型：`70 + 12 ×（区域内的敌人数 − 1）`，锥内还有盟友则扣 20（把队友烧了不是好战术）；
 * - 单体（凝视/射线/攻击型）：`70`（射线可覆盖 2 个目标时 +6；生命汲取带 rider +6）。
 *
 * 充能中的动作**不生成候选**（而不是生成一个必失败的分支）——KP 看不到用不了的招。
 */
export function specialActionOptions(input: OptionInput): TacticalOption[] {
  const { monster, actorTokenId, board, map, enemies } = input;
  const actorCell = map.tokens.find((t) => t.id === actorTokenId)?.cell;
  if (actorCell === undefined) return [];
  const enemyIds = new Set(enemies.map((e) => e.tokenId));
  const cellOfToken = (tokenId: string) => cellOf(map, tokenId);
  const ftOf = (tokenId: string): number | null => {
    const cell = cellOfToken(tokenId);
    if (cell === undefined) return null;
    return (
      Math.max(Math.abs(cell.col - actorCell.col), Math.abs(cell.row - actorCell.row)) *
      map.grid.ftPerCell
    );
  };
  const options: TacticalOption[] = [];

  for (const action of readyActions(monster)) {
    if (action.kind === 'save' && action.area !== undefined) {
      // 区域型：**逐一向每个敌人瞄准**，取覆盖敌人最多（且不误伤）的那个方向；
      // 锥/线没有方向就没有覆盖，所以方向必须由「瞄谁」给出，并在候选里带上。
      let best: { aim: string; hits: string[]; friendly: string[]; score: number } | null = null;
      for (const enemy of enemies) {
        if (cellOfToken(enemy.tokenId) === undefined) continue;
        const aimCell = cellOfToken(enemy.tokenId) as Cell;
        const directionRad = Math.atan2(aimCell.row - actorCell.row, aimCell.col - actorCell.col);
        const covered = tokensInArea(
          map.tokens,
          { area: action.area, origin: actorCell, directionRad },
          map.grid,
        )
          .map((hit) => hit.token.id)
          .filter((id) => id !== actorTokenId);
        const hits = covered.filter((id) => enemyIds.has(id));
        if (hits.length === 0) continue;
        const friendly = covered.filter((id) => !enemyIds.has(id));
        const score = capScore(70 + 12 * (hits.length - 1) - (friendly.length > 0 ? 20 : 0));
        if (best === null || score > best.score)
          best = { aim: enemy.tokenId, hits, friendly, score };
      }
      if (best === null) continue;
      options.push({
        id: `special:${action.id}`,
        kind: 'special',
        actionId: action.id,
        targetTokenId: best.aim,
        label: `${action.name}（${best.hits.length} 个目标）`,
        rationale: `朝向 ${nameOf(board, best.aim)} 施放 ${describeSpecialAction(action)}，覆盖 ${best.hits.length} 名敌人${best.friendly.length > 0 ? `，并波及 ${best.friendly.length} 名友军` : ''}`,
        ...(best.friendly.length > 0
          ? { risk: `区域内还有 ${best.friendly.length} 名友军，会一并被罩住` }
          : {}),
        moveFt: 0,
        usesAction: true,
        score: best.score,
      });
      continue;
    }

    if (action.kind === 'rays') {
      const inRange = enemies.filter((e) => {
        const ft = ftOf(e.tokenId);
        return ft !== null && (action.rangeFt === undefined || ft <= action.rangeFt);
      });
      const chosen = inRange.slice(0, action.raysPerTurn ?? 1);
      if (chosen.length === 0) continue;
      options.push({
        id: `special:${action.id}`,
        kind: 'special',
        actionId: action.id,
        targetTokenId: chosen[0]?.tokenId,
        label: `${action.name}（${action.raysPerTurn ?? 1} 道）`,
        rationale: `对 ${chosen.length} 名目标各放一道射线，每道各自豁免`,
        moveFt: 0,
        usesAction: true,
        score: capScore(70 + (chosen.length > 1 ? 6 : 0)),
      });
      continue;
    }

    // 单体强制豁免（凝视）：同射程口径
    if (action.kind === 'save') {
      const target = enemies.find((e) => {
        const ft = ftOf(e.tokenId);
        return ft !== null && (action.rangeFt === undefined || ft <= action.rangeFt);
      });
      if (target === undefined) continue;
      options.push({
        id: `special:${action.id}`,
        kind: 'special',
        actionId: action.id,
        targetTokenId: target.tokenId,
        label: action.name,
        rationale: `${describeSpecialAction(action)}强制 ${nameOf(board, target.tokenId)} 做豁免，失败受 ${action.damage?.expr ?? '效果'}`,
        moveFt: 0,
        usesAction: true,
        score: capScore(70),
      });
      continue;
    }

    // attack 型（生命汲取）：与普通攻击同一量纲，带 rider 时略高
    const inReach = enemies.filter((e) => {
      const ft = ftOf(e.tokenId);
      return ft !== null && ft <= (monster.reachFt ?? 5);
    });
    const first = inReach[0];
    if (first === undefined) continue;
    options.push({
      id: `special:${action.id}`,
      kind: 'special',
      actionId: action.id,
      targetTokenId: first.tokenId,
      label: action.name,
      rationale:
        action.rider?.effect === 'reduce-hp-max'
          ? '命中后还要过豁免：失败则生命上限一并降低（持续到长休）'
          : '用这个动作替代普通攻击',
      moveFt: 0,
      usesAction: true,
      score: capScore(action.rider?.effect === 'reduce-hp-max' ? 76 : 70),
    });
  }
  return options;
}

/** 区域描述（进 prompt / 骰卡文案）：`30 尺锥`、`90 尺内 2 道射线` */
export function describeSpecialAction(action: MonsterAction): string {
  if (action.area !== undefined) {
    const shape: Record<string, string> = {
      sphere: '球状',
      cone: '锥',
      cube: '立方',
      cylinder: '柱',
      line: '线',
      aura: '光环',
    };
    return `${action.area.ft} 尺${shape[action.area.shape] ?? action.area.shape}`;
  }
  if (action.kind === 'rays')
    return `${action.rangeFt ?? '?'} 尺内 ${action.raysPerTurn ?? 1} 道射线`;
  return action.rangeFt !== undefined ? `${action.rangeFt} 尺内单体` : '触及内单体';
}
