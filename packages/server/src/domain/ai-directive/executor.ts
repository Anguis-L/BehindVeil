import type {
  AttackPlan,
  CheckOp,
  ConditionState,
  CoverKind,
  DiceKind,
  StateBoard,
} from '@behindveil/shared';
import type { ParsedRoll } from '../dice/evaluator.js';
import type { Monsters } from '@behindveil/shared';
import { planAttack } from '../combat/attack.js';
import { rollDice } from '../dice/evaluator.js';
import { createCsprngRandom, type RandomSource } from '../dice/random.js';
import { DiceExpressionError, parseDiceExpr } from '../dice/parser.js';
import { DND5E_DEFAULT_DC, createRuleBook } from '../rulebook/index.js';
import type { RuleBook } from '../rulebook/types.js';
import { resolvePc } from '../stateboard/roster.js';
import { resolveCheck } from '../combat/resolve-check.js';
import { armorClassOf } from '../battlemap/opportunity.js';
import { spellEffectsOf } from '../combat/condition-source.js';
import { attackBonusExprOf, checkBonusExprOf, saveBonusExprOf } from '../combat/spell-effects.js';
import type {
  CheckDirective,
  DamageDirective,
  HealDirective,
  ResourceDirective,
  SanityDirective,
} from './schema.js';

/** 名册查询产物：found=false 区分查无人/查无技能（KP 告警文案需要） */
export type RosterLookup =
  | {
      found: true;
      value: number;
      name: string;
      /**
       * 5e 卡的熟练加值（M14 战斗修正，可选）：**攻击检定**要额外加它。
       *
       * 名册的 value 是「属性修正（+ 技能熟练时再加 PB）」，而 kind='attack'
       * 传进来的 skill 是属性名（力量/敏捷），永远不会出现在 proficientSkills 里，
       * 因此攻击骰此前一直少算 +2 —— 命中率被系统性压低（2026-10-28 实测：
       * 一章 6 次攻击只中 1 次，且 20 轮里零伤害）。
       */
      proficiencyBonus?: number;
    }
  | { found: false; reason: 'pc-not-found' | 'skill-not-found' };

/**
 * PC 名册端口（T-M3-03）。
 * v1 由 `stateboard/roster.stub.ts` 提供内存实现（@temp T-M3-03a），
 * M5 T-M5-04 真实名册落地后按本端口结构化替换。
 */
export interface PcRoster {
  skillValue(target: string, skill: string): RosterLookup;
  /**
   * 攻击兜底（可选，M15）：技能名查不到且 kind='attack' 时用它掷攻击。
   * 缺省时行为不变（查无技能即失败）。
   */
  attackValue?(target: string): RosterLookup;
}

export interface CheckExecutorDeps {
  /** 目标 PC 所在状态板（附加骰的唯一读取口径要它；缺省视为未载入 → 不加附加骰） */
  board?: StateBoard;
  roster: PcRoster;
  /**
   * 状态板里的怪物集合（M15，可选）：`check` 的 target 为 `mon:<id>` 时，
   * 用该怪物的 attackBonus 掷攻击，而不是被打 PC 的属性。
   */
  monsters?: Monsters;
  /**
   * 攻击环境上下文（M19 续作，可选）：给了就走完整攻击引擎 `planAttack`
   * （掩体后的 AC、倒地/隐形/麻痹等优劣势、远程射程带、力竭惩罚、自动重击）。
   *
   * **缺省时行为与旧实现完全一致**（裸 `1d20+攻击加值>=DC`）——这是向后兼容的硬约束，
   * 网关未接上地图/状态板时不应因为多了这个参数而改变任何一次掷骰。
   */
  attackContext?: AttackContext;
  rulebook?: RuleBook;
  random?: RandomSource;
}

/**
 * 攻击环境上下文（由调用方从地图与状态板现取，AI 指令碰不到这些数值）。
 *
 * 之所以由调用方喂：`executeCheck` 只拿得到名册/怪物集合，拿不到地图格子与目标状态；
 * 而这些恰是掩体、射程、倒地优势的必要输入。全部是**服务端权威数据**，
 * AI 在指令块里只能声明「谁攻击谁」，不能声明 AC 或距离。
 */
export interface AttackContext {
  /** 目标 AC（卡面值，未含掩体——掩体加值由引擎按 cover 叠加） */
  ac: number;
  /** 目标的结构化状态（倒地 → 5 尺内优势；隐形 → 劣势；麻痹/昏迷 → 自动重击） */
  conditions?: ConditionState[];
  /** 目标掩体（缺省无掩体） */
  cover?: CoverKind;
  /** 双方距离（尺，缺省 5） */
  distanceFt?: number;
  /** 攻击者触及范围（尺，缺省 5） */
  reachFt?: number;
  /** 远程攻击的射程（尺）；近战不传 */
  ranged?: { normalFt: number; longFt: number };
  /** 攻击者 5 尺内是否有能看到它且未失能的敌人（远程近身劣势） */
  enemyWithin5ft?: boolean;
}

/**
 * 用状态板上下文拼出一次攻击判定（M19 续作）。
 *
 * 攻击者侧的状态暂时留空：怪物没有状态建模，PC 的结构化状态又不在 `executeCheck`
 * 的依赖里。宁可少算一项，也不把「当前目标的状态」误当攻击者状态——那会反向给优势。
 */
function planFromContext(
  attackBonus: number,
  ctx: AttackContext,
  /** **攻击者**身上的附加骰（灾祸术 `-1d4` 等，P2-12）：带符号进骰式 */
  bonusExpr?: string,
): AttackPlan {
  return planAttack({
    attacker: { conditions: [], attackBonus },
    defender: { conditions: ctx.conditions ?? [], ac: ctx.ac },
    cover: ctx.cover ?? 'none',
    distanceFt: ctx.distanceFt ?? 5,
    reachFt: ctx.reachFt ?? 5,
    // 近战武器攻击要校验触及（P0-12）：上下文里给了 `ranged` 时 planAttack 会走远程那支，
    // 这个标志只在「没给 ranged」时生效（近战），与 `socket.ts` 的 combat:attack 同一口径。
    // ⚠️ 生产环境目前**没有任何调用方传 `attackContext`**（只有测试传）⇒ AI 攻击在 production
    // 走的还是旧路径 `1d20+bonus>=DC`、拿不到距离。这里先接好，等网关接上上下文即自动生效。
    enforceMeleeReach: true,
    ...(bonusExpr !== undefined ? { bonusExpr } : {}),
    ...(ctx.ranged !== undefined ? { ranged: ctx.ranged } : {}),
    ...(ctx.enemyWithin5ft !== undefined ? { enemyWithin5ft: ctx.enemyWithin5ft } : {}),
  });
}

/** 攻击者身上的附加骰（灾祸术等，P2-12）；没板就没有附加骰（零迁移） */
function bonusExprFor(deps: CheckExecutorDeps, target: string): string | undefined {
  const board = deps.board;
  if (board === undefined) return undefined;
  return attackBonusExprOf(board, board.map, target);
}

export type CheckExecution =
  | {
      ok: true;
      /** 服务端一站式掷骰产物：expr 为 `1d100<=技能值`，check 含 outcome/grade（audit 由 T-M4-01 补） */
      roll: ParsedRoll;
      /** PC 展示名与技能值（SystemMsg 回注文案 / DiceMsg 卡片用） */
      pcName: string;
      skillValue: number;
      /**
       * **用掉了「一次性」法术效果的令牌**（P2-12）：神导术/抵抗术这一类
       * `expiresOn: 'used'` 的效果，在**本次**检定/豁免用掉之后必须清除——
       * 由调用方（loop）走 `consumeSpellEffect` 端口落板并播报，**不能只标记一下**
       * （清了却不告诉玩家，下一次检定没加成时会以为引擎坏了）。
       */
      useSpellEffectTokenId?: string;
      /**
       * 判定说明（P0-13）：例如「攻击检定的目标值取目标 AC（15）；KP 给的 dc 已不再用于攻击检定（未采用）」。
       * 由调用方（loop）拼进回注文案 —— 缺省不传 ⇒ 输出与旧实现逐字段一致 ✓。
       */
      notes?: string[];
    }
  | { ok: false; code: 'E-AI-01'; reason: string };

/** 未装配规则书时（单测/裸调）按 COC7 判定；规则书无状态，模块级复用避免每次重建 */
const DEFAULT_RULEBOOK = createRuleBook('coc7');

/**
 * 检定执行器（T-M3-03，TDD §5.4）。
 *
 * AI 只传技能名与目标 PC（CheckDirective，Schema 层已拒一切数值字段）——
 * 技能值在此从名册取出，骰式由服务端拼成 `1d100<=技能值` 交 P 轨道引擎掷骰判定。
 * 数值全程不出自 LLM（CODING_STANDARDS §2.2 服务端权威，TC-FR-05-008 防篡改）。
 * 名册查无 PC / 无此技能属 AI 产出无效指令，归 E-AI-01，由调用方计入 R-01。
 */
export function executeCheck(directive: CheckDirective, deps: CheckExecutorDeps): CheckExecution {
  // 怪物发起攻击（M15）：target = mon:<id>，骰式用怪物的攻击加值。
  if (directive.target.startsWith('mon:')) {
    const id = directive.target.slice('mon:'.length);
    const monster = deps.monsters?.[id];
    if (!monster) {
      return { ok: false, code: 'E-AI-01', reason: `桌上没有这只怪物：${directive.target}` };
    }
    // M19 续作（只做加法）：调用方给了攻击上下文时走完整攻击引擎（掩体后的 AC、
    // 倒地/隐形/麻痹等优劣势、远程射程带、力竭惩罚、自动重击）。
    // 未给时下面的旧路径**原样保留**，骰式与判定不变（向后兼容）。
    const attackContext = deps.attackContext;
    if (attackContext !== undefined) {
      const plan = planFromContext(
        monster.attackBonus,
        attackContext,
        bonusExprFor(deps, directive.target),
      );
      if (plan.blocked !== undefined) {
        return { ok: false, code: 'E-AI-01', reason: plan.blocked };
      }
      const roll = rollDice(plan.expr, {
        random: deps.random ?? createCsprngRandom(),
        rulebook: deps.rulebook ?? DEFAULT_RULEBOOK,
        kind: 'attack',
      });
      return { ok: true, roll, pcName: monster.name, skillValue: monster.attackBonus };
    }
    /**
     * P0-13：**怪物攻击的目标值同样只能取目标 AC** —— 这是第二条路（`target=mon:` 在这里
     * 提前 return，不走下面 5e 分支）✗。只修下面那一处就是「修一半」。
     * 仅对 `kind:'attack'` 生效；非攻击的历史行为原样保留（这条分支也服务 COC7 之类）。
     */
    if (directive.kind === 'attack') {
      const board = deps.board;
      if (board === undefined) {
        return {
          ok: false,
          code: 'E-AI-01',
          reason: '攻击检定需要状态板才能取目标 AC（当前没有状态板）',
        };
      }
      const defender = directive.defender;
      if (defender === undefined) {
        return {
          ok: false,
          code: 'E-AI-01',
          reason:
            '攻击检定必须给 `defender`（挨打者的令牌 id，如 `pc:m1` / `mon:<id>`）。`target` 是出手者，不是挨打者。',
        };
      }
      const targetAc = armorClassOf(board, defender);
      const expr = `1d20${modSuffix(monster.attackBonus)}>=${targetAc}`;
      const roll = rollDice(expr, {
        random: deps.random ?? createCsprngRandom(),
        rulebook: deps.rulebook ?? DEFAULT_RULEBOOK,
        kind: 'attack',
      });
      return {
        ok: true,
        roll,
        pcName: monster.name,
        skillValue: monster.attackBonus,
        ...(directive.dc !== undefined
          ? {
              notes: [
                `攻击检定的目标值取目标 AC（${targetAc}）；KP 给的 dc 已不再用于攻击检定（未采用）`,
              ],
            }
          : {}),
      };
    }
    const dc = directive.dc ?? DND5E_DEFAULT_DC[directive.difficulty];
    const expr = `1d20${modSuffix(monster.attackBonus)}>=${dc}`;
    const roll = rollDice(expr, {
      random: deps.random ?? createCsprngRandom(),
      rulebook: deps.rulebook ?? DEFAULT_RULEBOOK,
      kind: 'attack',
    });
    return { ok: true, roll, pcName: monster.name, skillValue: monster.attackBonus };
  }

  let lookup = deps.roster.skillValue(directive.target, directive.skill);
  // 攻击兜底（M15）：KP 常把「攻击」「近战」当技能名写，名册里没有这个键。
  // 5e 口径下武器攻击用力量/敏捷取高 + 熟练，所以回退到 attackValue 而不是直接失败。
  if (!lookup.found && directive.kind === 'attack' && deps.roster.attackValue) {
    lookup = deps.roster.attackValue(directive.target);
  }
  if (!lookup.found) {
    return {
      ok: false,
      code: 'E-AI-01',
      reason:
        lookup.reason === 'pc-not-found'
          ? `名册查无 PC：${directive.target}`
          : `PC ${directive.target} 无技能：${directive.skill}`,
    };
  }

  const rulebook = deps.rulebook ?? DEFAULT_RULEBOOK;
  // 骰式随规则书分流（v2 FR-24 / v3 FR-40）：COC7 是「d100 与技能值比小」，
  // 5e 是「d20+修正 够不够 DC」，generic 按 KP 配置的骰型与方向。三种情况的数值
  // 都来自名册（5e/generic 的修正值由服务端从卡面现取），AI 一律不传数值。
  let expr: string;
  /** 本次检定是否用掉了「一次性」法术效果（神导术/抵抗术）→ 交 loop 落板 + 播报 */
  let usedEffectTokenId: string | undefined;
  /**
   * 需要**明确告知**玩家的判定说明（P0-13）：如「攻击检定取了目标 AC，KP 给的 dc 未采用」。
   * 由 loop 拼进 `ai_directive_result` 文案 —— **不静默** ✓（静默是这一年一直在杀的东西）。
   */
  const notes: string[] = [];
  let kind: DiceKind;
  if (rulebook.id === 'generic') {
    const config = rulebook.genericConfig;
    // 工厂契约：id='generic' 必带配置（createRuleBook 已把关），断言仅供类型收窄
    if (!config) throw new RangeError('generic 规则书缺少 genericRule 配置');
    if (directive.dc === undefined) {
      return {
        ok: false,
        code: 'E-AI-01',
        reason: 'generic 规则书检定必须带 dc（自定义判定表无官方缺省目标值，KP 未给）',
      };
    }
    expr = modCheckExpr(config.dice, lookup.value, config.op, directive.dc);
    kind =
      directive.kind && config.kinds.includes(directive.kind)
        ? directive.kind
        : (config.kinds[0] ?? 'check');
  } else if (rulebook.id === 'dnd5e') {
    // 攻击检定额外加熟练加值（5e：攻击掷 d20 + 属性修正 + 熟练加值）。
    // 名册的 value 只含属性修正（attack 传的是属性名，不在 proficientSkills 里），
    // 所以这里补上 PB；豁免/属性/技能检定的口径不变。
    const pb = directive.kind === 'attack' ? (lookup.proficiencyBonus ?? 0) : 0;
    // M19 续作（只做加法）：PC 发起攻击且调用方给了攻击上下文时，用完整攻击引擎
    // 替代裸 d20（掩体后的 AC、目标状态造成的优劣势、远程射程带、力竭、自动重击）。
    // 攻击加值仍是「名册修正 + 熟练加值」——引擎不引入任何 AI 传进来的数值。
    // 未给 attackContext（或不是攻击类检定）时走下面的旧路径，骰式完全不变。
    const attackContext = deps.attackContext;
    if (directive.kind === 'attack' && attackContext !== undefined) {
      const plan = planFromContext(
        lookup.value + pb,
        attackContext,
        bonusExprFor(deps, directive.target),
      );
      if (plan.blocked !== undefined) {
        return { ok: false, code: 'E-AI-01', reason: plan.blocked };
      }
      expr = plan.expr;
    } else if (directive.kind === 'attack') {
      /**
       * 攻击检定的目标值 **只能**取目标 AC（P0-13）。
       *
       * 修之前：这里落进下面的 `else`，用 `directive.dc ?? 默认档` 当目标值 ✗
       * ⇒ **AI 能决定「打不打得中」的门槛**（`AGENTS.md`：不得让 LLM 产生判定结果）。
       * 现在：`defender` → 状态板上那个令牌 → `armorClassOf`（与 `combat:attack` **同一口径**，
       * 不新写一份 AC 计算 ✓）。**拿不到就明确失败，绝不回落 `directive.dc`** ✗。
       */
      const board = deps.board;
      if (board === undefined) {
        return {
          ok: false,
          code: 'E-AI-01',
          reason: '攻击检定需要状态板才能取目标 AC（当前没有状态板）',
        };
      }
      const defender = directive.defender;
      if (defender === undefined) {
        // 正常路径下 Schema 已拦（superRefine）；这是执行器的兜底，报错必须可操作——
        // 它的读者是「刚写错的那个 LLM」。
        return {
          ok: false,
          code: 'E-AI-01',
          reason:
            '攻击检定必须给 `defender`（挨打者的令牌 id，如 `pc:m1` / `mon:<id>`）。`target` 是出手者，不是挨打者。',
        };
      }
      const targetAc = armorClassOf(board, defender);
      const attackBonusExpr = checkBonusExprOf(board, board.map, directive.target);
      const plan = resolveCheck({
        base: lookup.value + pb,
        // **目标值 = 目标 AC**，不是 directive.dc ✓
        dc: targetAc,
        ...(attackBonusExpr !== undefined ? { bonusExpr: attackBonusExpr } : {}),
      });
      expr = plan.expr;
      usedEffectTokenId = usedSpellEffectToken(board, directive.target);
      // 过渡期：KP 仍可能按旧习惯带 dc。**忽略它，但说出来**（不静默 ✓）。
      if (directive.dc !== undefined) {
        notes.push(
          `攻击检定的目标值取目标 AC（${targetAc}）；KP 给的 dc 已不再用于攻击检定（未采用）`,
        );
      }
    } else {
      // P2-12：检定走**唯一入口** `resolveCheck`（拼法与旧 `d20CheckExpr` 逐字相同），
      // 附加骰（神导术的一次性 `+1d4` / 抵抗术的豁免 `+1d4`）从**唯一读取口径**取。
      // 目标若是「被灾祸术」的怪物，惩罚骰（`-1d4`）同样会出现在骰式里（骰式原文可见）。
      const board = deps.board;
      const isSave = directive.kind === 'save';
      const bonusExpr =
        board === undefined
          ? undefined
          : isSave
            ? saveBonusExprOf(board, board.map, directive.target)
            : checkBonusExprOf(board, board.map, directive.target);
      const plan = resolveCheck({
        base: lookup.value + pb,
        dc: directive.dc ?? DND5E_DEFAULT_DC[directive.difficulty],
        ...(bonusExpr !== undefined ? { bonusExpr } : {}),
      });
      expr = plan.expr;
      usedEffectTokenId = usedSpellEffectToken(board, directive.target);
    }
    kind = directive.kind ?? 'ability';
  } else {
    expr = `1d100<=${lookup.value}`;
    kind = 'skill';
  }

  const roll = rollDice(expr, {
    random: deps.random ?? createCsprngRandom(),
    rulebook,
    kind,
    difficulty: directive.difficulty,
  });
  return {
    ok: true,
    roll,
    pcName: lookup.name,
    skillValue: lookup.value,
    ...(usedEffectTokenId !== undefined ? { useSpellEffectTokenId: usedEffectTokenId } : {}),
    ...(notes.length > 0 ? { notes } : {}),
  };
}

/** 修正值后缀：0 → 空串，正数 → `+n`，负数 → `-n`（骰式文法不接受 `+-`） */
function modSuffix(modifier: number): string {
  if (modifier === 0) return '';
  return modifier > 0 ? `+${modifier}` : `${modifier}`;
}

/**
 * 这个目标身上有没有**一次性**（`expiresOn: 'used'`）的法术效果？
 * 有 → 返回它的令牌 id，供 loop 在掷完骰后**清除**并播报「已用于本次检定」。
 *
 * 判据是效果自己的 `expiresOn`（数据事实），不是一张法术名单。
 */
function usedSpellEffectToken(board: StateBoard | undefined, tokenId: string): string | undefined {
  if (board === undefined) return undefined;
  return spellEffectsOf(board, board.map, tokenId).some((e) => e.expiresOn === 'used')
    ? tokenId
    : undefined;
}

/** generic 检定骰式：`<主骰>+修正<op>目标`；修正口径与 d20CheckExpr 相同 */
function modCheckExpr(dice: string, modifier: number, op: CheckOp, target: number): string {
  const mod = modifier === 0 ? '' : modifier > 0 ? `+${modifier}` : `${modifier}`;
  return `${dice}${mod}${op}${target}`;
}

// ---- 数值效果执行器（T-M8-03/04，FR-25/27，设计 §5.4）----

export interface EffectExecutorDeps {
  /** 目标 PC 所在状态板（数值权威源）；缺省视为未载入 */
  board?: StateBoard;
  rulebook?: RuleBook;
  random?: RandomSource;
}

export type HpExecution =
  | {
      ok: true;
      pcName: string;
      /** 目标在状态板内的键（引擎写板按此定位） */
      key: string;
      /** 服务端掷出的效果骰（无判定后缀 → check=null，与检定骰同一审计通道） */
      roll: ParsedRoll;
    }
  | { ok: false; code: 'E-AI-01'; reason: string };

/**
 * 伤害/治疗执行器（FR-25）：AI 只传表达式与目标，面值由服务端 CSPRNG 掷出；
 * HP 写入由网关在房间队列内对**当前板**现算 clamp（同一轮多条效果指令依次累加，
 * 不吃前条效果落盘前的过期快照）。此处只做防呆校验 + 掷骰：COC 卡（无 hp.max/current
 * 结构）在掷骰前即拒（E-AI-01 防呆，设计 §5.4 第 5 步），不产生任何骰值。
 */
export function executeHp(
  directive: DamageDirective | HealDirective,
  deps: EffectExecutorDeps,
): HpExecution {
  const board = deps.board;

  // 怪物受伤（M15）：target = mon:<id>，直接在这只怪物身上结算。
  // 与 PC 分支的区别：怪物没有规则书概念，也不受「5e 卡」限制。
  if (directive.target.startsWith('mon:')) {
    const id = directive.target.slice('mon:'.length);
    const monster = board?.monsters?.[id];
    if (!board || !monster) {
      return { ok: false, code: 'E-AI-01', reason: `桌上没有这只怪物：${directive.target}` };
    }
    if (directive.op === 'heal') {
      return { ok: false, code: 'E-AI-01', reason: '治疗只对 PC 生效，怪物不需要回血' };
    }
    const rulebook = deps.rulebook ?? DEFAULT_RULEBOOK;
    let roll: ParsedRoll;
    try {
      const parsed = parseDiceExpr(directive.expr);
      if (parsed.check) {
        return {
          ok: false,
          code: 'E-AI-01',
          reason: `伤害表达式不应带判定后缀：${directive.expr}`,
        };
      }
      roll = rollDice(directive.expr, { random: deps.random ?? createCsprngRandom(), rulebook });
    } catch {
      return { ok: false, code: 'E-AI-01', reason: `无效的伤害表达式：${directive.expr}` };
    }
    return { ok: true, key: `mon:${id}`, pcName: monster.name, roll };
  }

  const resolved = resolvePc(board, directive.target.slice('pc:'.length));
  if (!board || !resolved) {
    return { ok: false, code: 'E-AI-01', reason: `名册查无 PC：${directive.target}` };
  }
  const sheet = resolved.pc.sheet;
  if (sheet.rulebook !== 'dnd5e') {
    return {
      ok: false,
      code: 'E-AI-01',
      reason: `${sheet.playerName} 的角色卡不是 5e 卡，伤害/治疗仅对 5e 卡生效`,
    };
  }

  const rulebook = deps.rulebook ?? DEFAULT_RULEBOOK;
  let roll: ParsedRoll;
  try {
    const parsed = parseDiceExpr(directive.expr);
    if (parsed.check) {
      return {
        ok: false,
        code: 'E-AI-01',
        reason: `伤害/治疗表达式不应带判定后缀：${directive.expr}`,
      };
    }
    roll = rollDice(directive.expr, { random: deps.random ?? createCsprngRandom(), rulebook });
  } catch (err) {
    if (err instanceof DiceExpressionError) {
      return { ok: false, code: 'E-AI-01', reason: `无效的伤害/治疗表达式：${directive.expr}` };
    }
    throw err;
  }
  return { ok: true, pcName: sheet.playerName, key: resolved.key, roll };
}

export type SanityExecution =
  | {
      ok: true;
      pcName: string;
      /** 目标在状态板内的键 */
      key: string;
      /** SAN 检定骰（1d100<=san，判定交规则书） */
      checkRoll: ParsedRoll;
    }
  | { ok: false; code: 'E-AI-01'; reason: string };

/**
 * 理智检定执行器（FR-27，v1 欠账 b 的接线）：掷 SAN 检定（判定交规则书）。
 * 损失表档位与 SAN 扣减在网关队列内对**当前板**现算（sanityRule 的档位以当前 SAN
 * 为判定目标——同一轮多次理智检定必须逐条基于最新值）；KP 显式 loss 表达式随端口
 * 透传，仍由服务端掷骰。仅 COC7 卡 + 有 sanityRule 能力的规则书，掷骰前即拒
 * （E-AI-01 防呆）。
 */
export function executeSanity(
  directive: SanityDirective,
  deps: EffectExecutorDeps,
): SanityExecution {
  const board = deps.board;

  const resolved = resolvePc(board, directive.target.slice('pc:'.length));
  if (!board || !resolved) {
    return { ok: false, code: 'E-AI-01', reason: `名册查无 PC：${directive.target}` };
  }
  const sheet = resolved.pc.sheet;
  if (sheet.rulebook !== 'coc7') {
    return {
      ok: false,
      code: 'E-AI-01',
      reason: `${sheet.playerName} 的角色卡不是 COC7 卡，理智检定仅对 COC7 卡生效`,
    };
  }
  const rulebook = deps.rulebook ?? DEFAULT_RULEBOOK;
  if (!rulebook.sanityRule) {
    return { ok: false, code: 'E-AI-01', reason: '规则书不支持理智检定（无 sanityRule）' };
  }

  const random = deps.random ?? createCsprngRandom();
  const checkRoll = rollDice(`1d100<=${sheet.san}`, { random, rulebook, kind: 'sanity' });
  return { ok: true, pcName: sheet.playerName, key: resolved.key, checkRoll };
}

export type ResourceExecution =
  | {
      ok: true;
      pcName: string;
      /** 目标在状态板内的键 */
      key: string;
      /** 命中的资源名（回注文案用；与指令同名，大小写与空白均已 trim） */
      name: string;
      delta: number;
    }
  | { ok: false; code: 'E-AI-01'; reason: string };

/**
 * 资源计数器执行器（T-M12-02，FR-38）：**不掷骰**——法术位/箭矢的消耗是确定的「几个」，
 * 没有随机结构（区别于 damage/heal 的表达式）。此处只做防呆：PC 存在、资源名存在、
 * 且资源确实有可变动空间（已满还让恢复 / 已空还让消耗 = AI 表达自相矛盾，归 E-AI-01
 * 并由 KP 告警，不静默 clamp 成零变动）。实际 clamp 落板在网关队列内的 resourcePatch。
 */
export function executeResource(
  directive: ResourceDirective,
  deps: EffectExecutorDeps,
): ResourceExecution {
  const board = deps.board;
  const resolved = board ? resolvePc(board, directive.target.slice('pc:'.length)) : null;
  if (!board || !resolved) {
    return { ok: false, code: 'E-AI-01', reason: `名册查无 PC：${directive.target}` };
  }
  const resource = resolved.pc.resources.find((r) => r.name === directive.name);
  if (!resource) {
    return {
      ok: false,
      code: 'E-AI-01',
      reason: `${resolved.pc.sheet.playerName} 没有名为「${directive.name}」的资源计数器`,
    };
  }
  if (directive.delta === 0) {
    return { ok: false, code: 'E-AI-01', reason: `资源变动量为 0，指令无意义：${directive.name}` };
  }
  const target = resource.current + directive.delta;
  if (target < 0) {
    return {
      ok: false,
      code: 'E-AI-01',
      reason: `「${directive.name}」余量不足（当前 ${resource.current}，需消耗 ${Math.abs(directive.delta)}）`,
    };
  }
  if (target > resource.max) {
    return {
      ok: false,
      code: 'E-AI-01',
      reason: `「${directive.name}」恢复量超过上限（当前 ${resource.current}，上限 ${resource.max}）`,
    };
  }
  return {
    ok: true,
    pcName: resolved.pc.sheet.playerName,
    key: resolved.key,
    name: directive.name,
    delta: directive.delta,
  };
}
