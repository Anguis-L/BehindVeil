import {
  SPELL_LEVEL_LABELS,
  SPELL_SLOT_RESOURCE_NAMES,
  canCastAtLevel,
  targetingOf,
  type CastTargetSide,
  type Dnd2024ClassId,
  type Resource,
  type Spell,
} from '@behindveil/shared';
import type { ApiResult, FetchDeps } from './dnd2024.js';
import { adminRequestJson } from './http.js';

/**
 * 施法界面的数据层（M24）。
 *
 * 按 web 包约定：可测逻辑放 `.ts`，`.vue` 只做渲染。这里只做三件事：
 * 1. 把「法术库 + 角色的法术位余额 + 职业」筛成**这个人现在能施的法术**；
 * 2. 把法术翻译成下拉选项的文字（环阶、学派、要不要专注）；
 * 3. 拼 `combat:cast` 的请求体。
 *
 * **这里不做任何规则计算**：豁免 DC、攻击加值、伤害骰、范围覆盖全由服务端算。
 * 前端唯一做的「判断」是**灰显**——把明显施不出来的法术置灰并说明原因，
 * 让玩家少点一次无效按钮；真正的拒绝仍由服务端裁决（界面不能比服务端更严）。
 */

/** 法术库接口的返回（`GET /dnd2024/spells`） */
export interface SpellLibraryResponse {
  source?: string;
  spells: Spell[];
}

/** 一个可选法术的展示数据 */
export interface SpellOptionView {
  spell: Spell;
  /** 下拉里显示的一行字（环阶 + 名称 + 学派 + 专注提示） */
  label: string;
  /** 这个角色现在能不能施 */
  enabled: boolean;
  /** 不能施的原因；能施时为空串 */
  hint: string;
}

/**
 * 该角色的施法职业能否施这道法术（按法术的 `classes` 判定）。
 *
 * 六职业以外的职业（牧师/游侠/魔契师等）不在本轮数据范围，因此 `classes` 为空数组的
 * 法术对任何六职业角色都不可选——但**不隐藏**，仍列出来并说明「不属于你的职业法术列表」，
 * 因为玩家/ KP 可能通过其他特性拿到它（规则书里这种来源很多）。
 */
export function classCanCast(spell: Spell, classId: Dnd2024ClassId | undefined): boolean {
  if (classId === undefined) return false;
  return spell.classes.includes(classId);
}

/**
 * 该角色某环阶还剩几个法术位。
 *
 * 与 `domain/dnd2024/spellcasting.ts` 的 `slotBalanceOf` 同一口径（按约定资源名匹配），
 * 但前端不能 import 服务端包，所以这里独立实现一次——**只有这一处重复**，
 * 且口径由 `SPELL_SLOT_RESOURCE_NAMES` 这个共享常量保证不会漂移。
 */
export function slotCurrentOf(resources: readonly Resource[], spellLevel: number): number {
  const name = SPELL_SLOT_RESOURCE_NAMES[spellLevel];
  if (name === undefined) return 0;
  return resources.find((r) => r.name === name)?.current ?? 0;
}

/** 下拉里的一行字：`三环 · 火球术（塑能，专注）` 这类 */
export function spellOptionLabel(spell: Spell): string {
  const level = SPELL_LEVEL_LABELS[spell.level] ?? `${spell.level} 环`;
  const parts: string[] = [spell.school];
  if (spell.duration.concentration) parts.push('专注');
  if (spell.ritual) parts.push('仪式');
  if (spell.area !== undefined) parts.push('范围');
  return `${level} · ${spell.name}（${parts.join('，')}）`;
}

/**
 * 把法术库筛成「这个角色现在能施的法术」列表。
 *
 * 排序：环阶升序 → 中文名（保证同样的输入给同样的顺序，界面不会每次刷新都乱跳）。
 *
 * 判「能施」的三个条件（任一不满足就置灰并给出可读原因）：
 * 1. 属于该角色的职业法术列表
 * 2. 该角色有这个环阶的法术位余额（戏法不需要）
 * 3. 环阶校验通过（`canCastAtLevel`，即不能用低环位施高环法术）
 *
 * 刻意**不**按「法术位已用完」整体隐藏——玩家需要看到「我没位了」这个事实，
 * 而不是面对一个空列表猜为什么。
 */
export function spellOptionsFor(input: {
  spells: readonly Spell[];
  classId: Dnd2024ClassId | undefined;
  level: number;
  resources: readonly Resource[];
  /** 本回合是否已消耗过法术位（规则书：每回合至多一个） */
  slotUsedThisTurn?: number;
}): SpellOptionView[] {
  const { spells, classId, level, resources, slotUsedThisTurn } = input;

  const views = spells.map((spell) => {
    const label = spellOptionLabel(spell);
    if (!classCanCast(spell, classId)) {
      return {
        spell,
        label,
        enabled: false,
        hint: `${spell.name}不在你的职业法术列表中`,
      };
    }

    // 戏法不耗位，永远可选（只受失能影响，而失能由整块面板灰掉）
    if (spell.level === 0) {
      return { spell, label, enabled: true, hint: '' };
    }

    if (level < spell.level) {
      return {
        spell,
        label,
        enabled: false,
        hint: `你的等级还施展不了${SPELL_LEVEL_LABELS[spell.level] ?? ''}法术`,
      };
    }

    const current = slotCurrentOf(resources, spell.level);
    if (current <= 0) {
      return {
        spell,
        label,
        enabled: false,
        hint: `没有可用的${SPELL_LEVEL_LABELS[spell.level] ?? ''}法术位`,
      };
    }

    if (slotUsedThisTurn !== undefined && slotUsedThisTurn > 0) {
      return {
        spell,
        label,
        enabled: false,
        hint: '本回合已消耗过法术位（每回合至多一个）',
      };
    }

    // 环阶校验：用自身环阶一定合法；这里再确认一次是防数据异常（如 level > 9）
    const check = canCastAtLevel(spell, spell.level);
    if (!check.ok) return { spell, label, enabled: false, hint: check.reason };

    return { spell, label, enabled: true, hint: '' };
  });

  return views.sort((a, b) => {
    if (a.spell.level !== b.spell.level) return a.spell.level - b.spell.level;
    return a.spell.name.localeCompare(b.spell.name, 'zh');
  });
}

/** 施法请求体（与 `combat:cast` 的 payload 一致；这里只做拼装，不做裁决） */
export interface CastRequest {
  spell: string;
  casterTokenId?: string;
  slotLevel?: number;
  useRitual?: boolean;
  targetTokenIds?: string[];
  originCell?: { col: number; row: number };
  directionRad?: number;
}

/**
 * 拼一次施法请求。
 *
 * 三条规则（都只是「怎么填字段」，不是规则计算）：
 * 1. 目标形态是 `self` 时**不传目标**（否则服务端会拒「自身法术不能指定其他目标」）；
 * 2. 戏法传 `slotLevel: 0`；其余传法术自身环阶（升环由玩家在界面上显式选更高环）；
 * 3. 范围法术把**源点**传过去（`originCell`），服务端据此算覆盖了谁。
 */
export function buildCastRequest(input: {
  spell: Spell;
  casterTokenId?: string;
  /** 玩家选的环阶（升环）；缺省用法术自身环阶 */
  slotLevel?: number;
  useRitual?: boolean;
  /** 玩家选的目标令牌 */
  targetTokenId?: string;
  /** 范围法术的源点（缺省用目标格） */
  originCell?: { col: number; row: number };
  directionRad?: number;
}): CastRequest {
  const { spell, casterTokenId, slotLevel, useRitual, targetTokenId, originCell, directionRad } =
    input;
  const targeting = targetingOf(spell);
  const request: CastRequest = {
    spell: spell.id,
    slotLevel: spell.level === 0 ? 0 : (slotLevel ?? spell.level),
  };
  if (casterTokenId !== undefined) request.casterTokenId = casterTokenId;
  if (useRitual === true) request.useRitual = true;
  if (targeting !== 'self' && targetTokenId !== undefined) {
    request.targetTokenIds = [targetTokenId];
  }
  if (spell.area !== undefined && originCell !== undefined) request.originCell = originCell;
  if (directionRad !== undefined) request.directionRad = directionRad;
  return request;
}

/** 可选环阶（升环用）：从法术自身环阶到 9 环，只保留角色有余额的那些 */
export function availableSlotLevels(
  spell: Spell,
  resources: readonly Resource[],
): Array<{ level: number; label: string; current: number }> {
  if (spell.level === 0) return [];
  const out: Array<{ level: number; label: string; current: number }> = [];
  for (let level = spell.level; level <= 9; level += 1) {
    const current = slotCurrentOf(resources, level);
    if (current <= 0) continue;
    out.push({
      level,
      label: `${SPELL_LEVEL_LABELS[level] ?? `${level} 环`}（剩 ${current}）`,
      current,
    });
  }
  return out;
}

/** 施法结果的一行中文（来自 ack，不做任何规则计算） */
export function formatCastResult(
  resp:
    | {
        ok?: boolean;
        message?: string;
        result?: {
          spell: string;
          level: number;
          slotLevelUsed: number;
          concentration: boolean;
          targets: string[];
          damage: number;
          steps: string[];
          rolls: string[];
        };
      }
    | null
    | undefined,
): string {
  if (resp === null || resp === undefined) return '';
  if (resp.ok === false) return resp.message ?? '施法失败';
  const result = resp.result;
  if (result === undefined) return '施法完成';

  const parts: string[] = [`${result.spell}`];
  if (result.slotLevelUsed > 0) {
    parts.push(`耗${SPELL_LEVEL_LABELS[result.slotLevelUsed] ?? ''}位`);
  } else if (result.level === 0) {
    parts.push('戏法不耗位');
  } else {
    parts.push('仪式不耗位');
  }
  if (result.targets.length > 0) parts.push(`目标：${result.targets.join('、')}`);
  if (result.damage > 0) parts.push(`共 ${result.damage} 点伤害`);
  if (result.concentration) parts.push('已建立专注');
  const head = parts.join(' · ');
  return result.rolls.length > 0 ? `${head}\n${result.rolls.join('\n')}` : head;
}

/**
 * 「这次施法没有可选目标」时，施法块自己该说的那句话（M25 / P1-6）。
 *
 * ## 为什么必须有这句
 * 旧代码：目标下拉的条件是 `castNeedsTarget && castTargets.length > 0`，而按钮的禁用
 * 条件是 `castNeedsTarget && castTarget === ''`——**需要目标但一个可用目标都没有**时，
 * 下拉不渲染、按钮禁用、**页面上一个字都没有**。玩家只能对着一个灰按钮猜，
 * 而旁边「附近没有可攻击的敌对目标」那句是**攻击块**的，不是这一块的。
 *
 * ## 为什么要分侧
 * 「没有可指定的敌人」与「没有可指定的盟友」是两件事，给同一句话等于没说：
 * 前者玩家该去结束遭遇/换个法术，后者玩家该确认自己还在场上、队友有没有令牌。
 * `object` 侧（修复术/魔法武器这类）还要说清「棋盘上没有物件令牌」——
 * 那不是玩家的操作问题，是本仓暂时没有的模型。
 *
 * 返回 `null` 表示**不需要提示**（有可选目标，或这道法术本来就不挑目标）。
 */
export function castTargetHintOf(input: {
  spellName: string;
  side: CastTargetSide;
  /** 当前可选目标数（`castCandidates` 的结果长度） */
  candidateCount: number;
  /** 同阵营棋子总数（含倒下的，不含施法者自己） */
  allyTotal: number;
  /** 敌对棋子总数（含倒下的） */
  enemyTotal: number;
  /** 敌对且未倒下的数量 */
  enemyAlive: number;
}): string | null {
  const { spellName, side, candidateCount } = input;
  if (side === 'self' || candidateCount > 0) return null;

  if (side === 'object') {
    return `「${spellName}」的目标是**物件**（修复术、魔法武器、活化物品这类），棋盘上没有可指定的物件令牌——这类法术暂时只能由 Host 在管理面处理。`;
  }
  if (side === 'ally') {
    if (input.allyTotal === 0) {
      return `「${spellName}」需要有可指定的盟友（或你自己）：棋盘上现在没有同阵营的棋子。`;
    }
    // 同阵营还有别人却一个都列不出来，只可能是「只有你自己、而你已倒下」
    return `「${spellName}」需要有可指定的盟友（或你自己），而你现在处于倒下状态——先让队友把你救起来。`;
  }
  // enemy
  if (input.enemyTotal === 0) {
    return `「${spellName}」需要有可指定的敌对棋子：棋盘上现在没有敌人（先让 Host 放怪或结束遭遇）。`;
  }
  if (input.enemyAlive === 0) {
    return `「${spellName}」的目标是敌对棋子，而场上的敌人**都已倒下**——这类法术不指定倒下的目标。`;
  }
  return `「${spellName}」现在没有可指定的敌对棋子。`;
}

/**
 * 拉取法术库（`GET /dnd2024/spells`；需要管理令牌）。
 *
 * 与其它管理面接口同一出口：`http.ts` 的 `adminRequestJson`
 * （头拼装与错误翻译只有那一处实现；本文件原先内联的那份已删）。
 *
 * ⚠️ **行为变化（M25 / P2-18，有意为之）**：此前这里对非 401 的错误**只回状态码**
 * （`请求失败（500）`），把服务端给的 `message` 丢了；现在统一成
 * 「**服务端 message 优先**」——与其余 6 处同口径。
 */
export async function fetchSpellLibrary(deps: FetchDeps): Promise<ApiResult<SpellLibraryResponse>> {
  return adminRequestJson<SpellLibraryResponse>('/dnd2024/spells', {}, deps);
}
