import {
  emptyDeathSaveState,
  type Resource,
  type StateBoard,
  type StatePatch,
} from '@behindveil/shared';
import { damageWhileDying, healResetsDeathSaves, isMassiveDamage } from '../combat/death.js';
import type { ParsedRoll } from '../dice/evaluator.js';
import type { RuleBook } from '../rulebook/types.js';

/**
 * 引擎写路径（T-M5-08 / T-M8-03/04，FR-05/09/25/27）：规则效果 → 状态板 patch。
 * 「规则效果闭环写状态板」的落位：数值由规则引擎按服务端掷骰产生，LLM 全程不介入
 * （CODING_STANDARDS §2.2 服务端权威）。
 *
 * 刻意保持纯函数：骰由调用方掷好传入（ParsedRoll 带原始骰值，与消息链路共用
 * 审计留痕；本模块不掷骰、不做 IO）。指令 op 由 loop 侧装配后经 applyStatePatch
 * （board.ts）走与 Host 相同的乐观锁写路径落盘广播（TC-FR-09-003「引擎路径可写」）。
 * 规则书不匹配（如 COC 卡收到 damage/heal、5e 卡收到 sanity）返回 rulebook-mismatch，
 * 由调用方归 E-AI-01 拒绝（设计 §5.4 防呆）。
 */

export type SanityPatchResult =
  | { ok: true; patch: StatePatch; loss: number; lossExpr: string; desc: string }
  | {
      ok: false;
      reason: 'pc-not-found' | 'sanity-rule-missing' | 'rulebook-mismatch';
    };

/**
 * 理智扣除 → state patch（FR-27）：SAN 检定骰值（d100 原始值）交规则书 sanityRule
 * 查损失表达式（损失数值以 lossRoll 为准——调用方对该表达式掷出的服务端骰）。
 * SAN 最低扣到 0（COC7：理智归零即永久疯狂，状态标注留规则书后续细化）。
 * 仅 COC7 卡有 san 字段；5e 卡 → rulebook-mismatch。
 */
export function sanityLossPatch(
  board: StateBoard,
  target: string,
  sanRoll: number,
  lossRoll: ParsedRoll,
  rulebook: RuleBook,
): SanityPatchResult {
  const pc = board.pcs[target];
  if (!pc) return { ok: false, reason: 'pc-not-found' };
  if (pc.sheet.rulebook !== 'coc7') return { ok: false, reason: 'rulebook-mismatch' };
  if (!rulebook.sanityRule) return { ok: false, reason: 'sanity-rule-missing' };

  const { loss, desc } = rulebook.sanityRule(sanRoll, pc.sheet.san);
  const applied = Math.min(lossRoll.total, pc.sheet.san);
  return {
    ok: true,
    loss: applied,
    lossExpr: loss,
    desc,
    patch: {
      pcs: {
        [target]: {
          sheet: { ...pc.sheet, san: pc.sheet.san - applied },
          conditions: pc.conditions,
          resources: pc.resources,
        },
      },
    },
  };
}

export type HpPatchResult =
  | { ok: true; patch: StatePatch; applied: number }
  | { ok: false; reason: 'pc-not-found' | 'rulebook-mismatch' };

/**
 * 伤害/治疗 → state patch（FR-25）：amountRoll 为调用方对指令 expr 掷出的服务端骰。
 *
 * 伤害按规则书「临时生命值」口径结算：**临时生命值先吸收伤害**（被吸收的部分不动
 * 真实生命），吸收后临时生命值归零，剩下的才扣 `hp.current`；治疗一律只加真实生命，
 * 不碰临时生命值（临时生命值只由特定效果给予，不能被治疗叠上去）。
 *
 * 死亡链条（T-M21-01/02/03）也挂在这里——本函数是唯一落血入口：
 * - 昏迷中再受伤：在既有死亡豁免记录上记失败（重击两次），累到三次失败即死；
 *   伤害 ≥ 生命值上限直接死亡（`damageWhileDying`）。
 * - 过量伤害即死：伤害把生命值打到 0 后余量仍 ≥ 生命值上限 → 死亡（`isMassiveDamage`）。
 * - 恢复任意生命值：脱离昏迷并清零死亡豁免计数（`healResetsDeathSaves`）。
 *
 * `hp.current = clamp(current ∓ 真实伤害, 0, hp.max)`（下限 0、上限 max）；`applied`
 * 为实际落在角色身上的伤害/治疗量（伤害含临时生命值吸收掉的那部分，供回注文案区分
 * 「溢出治疗/过量伤害」）。仅 5e 卡有 hp.max/current 结构；COC 卡 → rulebook-mismatch。
 *
 * `opts.critical`：这次伤害是否来自重击，只影响「昏迷中受伤记几次失败」（重击两次）。
 */
export function hpPatch(
  board: StateBoard,
  target: string,
  kind: 'damage' | 'heal',
  amountRoll: ParsedRoll,
  opts?: { critical?: boolean },
): HpPatchResult {
  const pc = board.pcs[target];
  if (!pc) return { ok: false, reason: 'pc-not-found' };
  if (pc.sheet.rulebook !== 'dnd5e') return { ok: false, reason: 'rulebook-mismatch' };

  const { max, current } = pc.sheet.hp;
  const existingDeathSaves = pc.sheet.deathSaves;
  // 临时生命值先吸收伤害：只有原卡本来就有 tempHp 字段时才回写，旧卡（无该字段）的
  // patch 与改造前逐字段一致（回归钉）。
  const tempHp = pc.sheet.tempHp ?? 0;
  const damage = kind === 'damage' ? Math.max(0, amountRoll.total) : 0;
  const absorbed = Math.min(tempHp, damage);
  // 打到真实生命上的伤害：临时生命值吸收掉的那部分不算「打到身上」——即死阈值与
  // 昏迷中受伤的失败计数都只看这一份（重击仍按 opts.critical 记两次失败）。
  const hpDamage = kind === 'damage' ? amountRoll.total - absorbed : 0;
  const delta = kind === 'damage' ? -hpDamage : amountRoll.total;
  const next = Math.min(Math.max(current + delta, 0), max);
  // 真实生命实际减少量：决定「0 血转昏迷」是不是一次新的转换（见下）
  const realHpLost = current - next;

  let conditions = pc.conditions;
  let sheet = {
    ...pc.sheet,
    hp: { ...pc.sheet.hp, current: next },
    ...(kind === 'damage' && pc.sheet.tempHp !== undefined ? { tempHp: tempHp - absorbed } : {}),
  };

  // 昏迷中再受伤（T-M21-01）：依 5e 2024「生命值降至 0 点」，0 血期间受到伤害记
  // 一次失败（重击两次），伤害 ≥ 生命值上限则直接死亡。只在**已有死亡豁免记录**时
  // 走：在既有记录上推进，不重新初始化计数，也不对 hp 做 clamp（本来就在 0）。
  if (kind === 'damage' && current === 0 && existingDeathSaves !== undefined) {
    const outcome = damageWhileDying(existingDeathSaves, hpDamage, {
      critical: opts?.critical === true,
      hpMax: max,
    });
    sheet = { ...sheet, deathSaves: outcome.state };
  } else if (kind === 'damage' && next === 0 && (realHpLost > 0 || absorbed === 0)) {
    // 既有逻辑（M19）：第一次被打到 0 → 补昏迷 + 初始化死亡豁免。
    // 触发口径：真实生命确实被打到 0（realHpLost > 0）；或者这次伤害根本没碰临时
    // 生命值（absorbed === 0，行为与改造前完全一致）。若临时生命值把这次伤害全部
    // 吸收、真实生命一点没掉，就不算新的「打到 0 血」事件，不重复初始化
    // （否则会把已累计的失败次数抹回 0）。
    const hasUnconscious = conditions.some((c) => c.id === 'unconscious');
    if (!hasUnconscious) {
      conditions = [...conditions, { id: 'unconscious' as const, label: '昏迷' }];
    }
    if (sheet.deathSaves === undefined || sheet.deathSaves.dead !== true) {
      sheet = { ...sheet, deathSaves: emptyDeathSaveState() };
    }
  }

  // 过量伤害即死（T-M21-02）：伤害把生命值打到 0 后余量仍 ≥ 生命值上限 → 立即死亡。
  // 判据用「扣之前的真实生命」与「打到真实生命上的伤害」；hp 照旧置 0。
  if (kind === 'damage' && isMassiveDamage({ hpBefore: current, hpMax: max, damage: hpDamage })) {
    const base = sheet.deathSaves ?? emptyDeathSaveState();
    sheet = { ...sheet, deathSaves: { ...base, dead: true } };
    // 死亡的落地形态是「0 血 + 昏迷」，保持「0 血必有昏迷标记」的既有不变量
    if (!conditions.some((c) => c.id === 'unconscious')) {
      conditions = [...conditions, { id: 'unconscious' as const, label: '昏迷' }];
    }
  }

  // 恢复任意生命值：脱离昏迷并清空死亡豁免计数（规则书：恢复任意生命值时计数归零）
  if (next > 0 && current === 0) {
    conditions = conditions.filter((c) => c.id !== 'unconscious');
    sheet = { ...sheet, deathSaves: healResetsDeathSaves() };
  }

  return {
    ok: true,
    // 伤害的实际落点 = 临时生命值吸收量 + 真实生命减少量；治疗为真实生命增加量。
    applied: kind === 'damage' ? absorbed + realHpLost : Math.abs(next - current),
    patch: {
      pcs: {
        [target]: {
          sheet,
          conditions,
          resources: pc.resources,
        },
      },
    },
  };
}

export type ResourcePatchResult =
  | { ok: true; patch: StatePatch; before: number; after: number; resource: Resource }
  | { ok: false; reason: 'pc-not-found' | 'resource-not-found' };

/**
 * 资源计数器变动 → state patch（T-M12-02，FR-38）：
 * `current = clamp(current + delta, 0, max)`，applied 为 clamp 后实际变动量。
 *
 * 与 HP 同款纯函数：不掷骰、不做 IO，patch 交 applyStatePatch 走与 Host 相同的
 * 乐观锁写路径。**整体覆盖语义**（patch.pcs[key] 替换整条 PC）因此必须带上
 * conditions 与 resources 原值——漏带会把 Host 维护的资源一并抹掉。
 */
export function resourcePatch(
  board: StateBoard,
  target: string,
  name: string,
  delta: number,
): ResourcePatchResult {
  const pc = board.pcs[target];
  if (!pc) return { ok: false, reason: 'pc-not-found' };
  const index = pc.resources.findIndex((r) => r.name === name);
  const current = pc.resources[index];
  if (index < 0 || !current) return { ok: false, reason: 'resource-not-found' };

  const next = Math.min(Math.max(current.current + delta, 0), current.max);
  const updated: Resource = { ...current, current: next };
  const resources = [...pc.resources];
  resources[index] = updated;
  return {
    ok: true,
    before: current.current,
    after: next,
    resource: updated,
    patch: {
      pcs: {
        [target]: { sheet: pc.sheet, conditions: pc.conditions, resources },
      },
    },
  };
}

// ---- 叙事状态写入（M14 / T-M14-05，FR-44 / ADR-4-05）----

/** facts 总量上限（决议 2 建议 ≤30 条）；超出时保留最早的，丢弃本条新增 */
export const FACTS_MAX_ENTRIES = 30;

export type NarrativePatchResult =
  | { ok: true; patch: StatePatch; addedFacts: string[]; sceneChanged: boolean }
  | { ok: false; reason: 'nothing-to-apply' };

/**
 * KP 声明的 scene/facts → state patch（纯函数，不掷骰、不做 IO）。
 *
 * 三条落地规则：
 * 1. **scene 局部合并**：只覆盖指令给了的字段，未给的保持原值（否则 KP 只想改时间
 *    却会把场景名抹掉）。
 * 2. **facts 去重 + 上限**：与既有事实逐字相同的不重复追加；总量达 FACTS_MAX_ENTRIES
 *    后不再追加（保留早期事实，因为那才是「故事已发生」的沉淀）。
 * 3. **数值一律不碰**：patch 只带 scene/facts，不带 pcs——HP/资源/先攻照旧走各自 op。
 */
export function narrativePatch(
  board: StateBoard,
  scene: { name?: string; time?: string; publicDesc?: string } | undefined,
  facts: string[] | undefined,
): NarrativePatchResult {
  const existing = new Set(board.facts.map((f) => f.trim()));
  const addedFacts: string[] = [];
  for (const raw of facts ?? []) {
    const fact = raw.trim();
    if (fact === '' || existing.has(fact)) continue;
    if (board.facts.length + addedFacts.length >= FACTS_MAX_ENTRIES) break;
    existing.add(fact);
    addedFacts.push(fact);
  }

  const sceneChanged =
    scene !== undefined &&
    ((scene.name !== undefined && scene.name !== board.scene.name) ||
      (scene.time !== undefined && scene.time !== board.scene.time) ||
      (scene.publicDesc !== undefined && scene.publicDesc !== board.scene.publicDesc));

  if (!sceneChanged && addedFacts.length === 0) {
    return { ok: false, reason: 'nothing-to-apply' };
  }

  const nextScene = sceneChanged
    ? {
        ...board.scene,
        ...(scene?.name !== undefined ? { name: scene.name } : {}),
        ...(scene?.time !== undefined ? { time: scene.time } : {}),
        ...(scene?.publicDesc !== undefined ? { publicDesc: scene.publicDesc } : {}),
      }
    : board.scene;

  return {
    ok: true,
    addedFacts,
    sceneChanged,
    patch: {
      ...(sceneChanged ? { scene: nextScene } : {}),
      ...(addedFacts.length > 0 ? { facts: [...board.facts, ...addedFacts] } : {}),
    },
  };
}

// ---- 怪物血量（M15 战斗闭环）----

export type MonsterHpPatchResult =
  | {
      ok: true;
      patch: StatePatch;
      before: number;
      after: number;
      name: string;
    }
  | { ok: false; reason: 'monster-not-found' | 'heal-on-monster' };

/**
 * 怪物受伤 → state patch（纯函数，不掷骰）。
 *
 * `key` 形如 `mon:<id>`。HP clamp 到 [0, max]；归零不自动移出桌上——
 * 由 KP 用 narrative 或 Host 手动移除，避免「血量到 0 就从玩家视野里消失」
 * 这种突兀行为（尸体通常还要留在场景里）。
 */
export function monsterHpPatch(
  board: StateBoard,
  key: string,
  op: 'damage' | 'heal',
  roll: ParsedRoll,
): MonsterHpPatchResult {
  if (op === 'heal') return { ok: false, reason: 'heal-on-monster' };
  const id = key.startsWith('mon:') ? key.slice('mon:'.length) : key;
  const monster = board.monsters?.[id];
  if (!monster) return { ok: false, reason: 'monster-not-found' };

  const before = monster.hp.current;
  const after = Math.min(Math.max(before - roll.total, 0), monster.hp.max);
  return {
    ok: true,
    before,
    after,
    name: monster.name,
    patch: {
      monsters: { ...board.monsters, [id]: { ...monster, hp: { ...monster.hp, current: after } } },
    },
  };
}
