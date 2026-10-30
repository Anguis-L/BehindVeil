import type {
  ClassDefinition,
  CombatAdvice,
  CombatSuggestion,
  Monster,
  SpellLibrary,
  StateBoard,
} from '@behindveil/shared';
import { SPELL_SLOT_RESOURCE_NAMES } from '@behindveil/shared';
import { maxSpellLevelFor } from './spells.js';

/**
 * 战斗辅助建议（M16）。
 *
 * 用户诉求：「战斗过程，需要有辅助建议」。这里给的是**确定性建议**——由服务端
 * 根据状态板的真实数字算出来，不经过 LLM，所以不会编造（也不会因为模型状态好坏
 * 时有时无）。KP 的叙事归叙事，这一层负责「这一步能怎么打」。
 *
 * 只做三件事：
 * 1. **局面评估**：血量比例、危险度、敌我数量；
 * 2. **目标选择**：优先打哪个（残血可收割 / 低 AC 好命中）；
 * 3. **动作经济建议**：主行动/附赠/移动该怎么花，以及何时该撤。
 *
 * 刻意不做：不推荐具体骰子结果、不宣布命中、不替玩家决定——只是把选项与理由摆出来。
 */

/** 危险度阈值 */
export const DANGER_THRESHOLDS = {
  critical: 0.25,
  dangerous: 0.5,
  cautious: 0.75,
} as const;

export interface CombatAdviceInput {
  board: StateBoard;
  /** 咨询者所在状态板的 key */
  pcKey: string;
  /** 该 PC 的职业定义（可选：没有就少给职业相关建议） */
  cls?: ClassDefinition;
  inInitiative?: boolean;
  /**
   * 法术机制库（M24，可选）：给了就能报出**具体法术名**与剩余法术位，
   * 而不是「考虑用范围法术」这种念目录的建议。
   *
   * 为什么是入参而不是在这里 await：本函数是同步纯函数（可测、无 IO），
   * 装载数据是调用方的职责——与 `recommend.ts` 的 `spells?:` 同一模式。
   */
  spellLibrary?: SpellLibrary;
}

function hpRatioOf(board: StateBoard, pcKey: string): number {
  const pc = board.pcs[pcKey];
  if (!pc) return 1;
  const sheet = pc.sheet;
  if (sheet.rulebook !== 'dnd5e') return 1;
  const max = sheet.hp.max;
  if (max <= 0) return 1;
  return Math.max(0, Math.min(1, sheet.hp.current / max));
}

/** 场上还活着的怪物 */
export function aliveMonsters(board: StateBoard): Monster[] {
  return Object.values(board.monsters ?? {}).filter((m) => m.hp.current > 0);
}

/** 一条「具名范围法术」建议所需的全部事实 */
export interface NamedAreaSpell {
  /** 法术 id（施法事件用它） */
  id: string;
  /** 中文名（界面与提示用） */
  name: string;
  /** 法术环阶 */
  level: number;
  /** 该环阶还剩几个法术位 */
  remaining: number;
}

/**
 * 挑出这个角色**现在真的能施**的范围法术（M24）。
 *
 * 判据四条，缺一不可：
 * 1. 在角色的职业法术列表里（`spell.classes` 含该 classId）
 * 2. 有 `area`（范围效应）——单体法术不在「打一群」的候选里
 * 3. 角色等级够（`maxSpellLevelFor`）——不能推荐一个 5 级法师还施不了的法术
 * 4. 该环阶还有法术位余额（`SPELL_SLOT_RESOURCE_NAMES` 约定名）
 *
 * 排序：环阶升序（省位优先）→ 名称。**不按「伤害期望」排**——那需要知道敌人血量与
 * 抗性，属于越界计算；这里只回答「有哪几道能打」，选哪道是玩家的事。
 */
export function namedAreaSpells(
  board: StateBoard,
  pcKey: string,
  library?: SpellLibrary,
): NamedAreaSpell[] {
  if (library === undefined) return [];
  const pc = board.pcs[pcKey];
  if (pc === undefined || pc.sheet.rulebook !== 'dnd5e') return [];
  const sheet = pc.sheet;
  const classId = sheet.classId;
  if (classId === undefined) return [];
  const level = sheet.level ?? 1;
  const maxLevel = maxSpellLevelFor(classId, level);

  const out: NamedAreaSpell[] = [];
  for (const spell of library.spells) {
    if (spell.area === undefined) continue;
    if (!spell.classes.includes(classId)) continue;
    // 戏法（0 环）也算：不耗位，是最省的清场手段
    if (spell.level > maxLevel) continue;
    const slotName = SPELL_SLOT_RESOURCE_NAMES[spell.level];
    const remaining =
      spell.level === 0
        ? Number.POSITIVE_INFINITY
        : slotName === undefined
          ? 0
          : (pc.resources.find((r) => r.name === slotName)?.current ?? 0);
    if (remaining <= 0) continue;
    out.push({
      id: spell.id,
      name: spell.name,
      level: spell.level,
      // 戏法不耗位，报一个大数会让提示看起来像 bug；统一按「不耗位」展示
      remaining: spell.level === 0 ? 0 : remaining,
    });
  }

  return out.sort((a, b) => {
    if (a.level !== b.level) return a.level - b.level;
    return a.name.localeCompare(b.name, 'zh');
  });
}

/**
 * 选优先目标：
 * 1. 能一击打死的（当前 HP 最低）—— 少一个敌人等于少一次攻击；
 * 2. 同样残血时，选 AC 更低的（更容易打中）。
 */
export function pickFocusTarget(monsters: Monster[]): Monster | null {
  if (monsters.length === 0) return null;
  const sorted = [...monsters].sort((a, b) => {
    if (a.hp.current !== b.hp.current) return a.hp.current - b.hp.current;
    return a.ac - b.ac;
  });
  return sorted[0] ?? null;
}

/** 危险度分档 */
export function dangerOf(
  hpRatio: number,
  enemyCount: number,
  allyCount: number,
): CombatAdvice['assessment']['danger'] {
  if (hpRatio <= DANGER_THRESHOLDS.critical) return 'critical';
  if (hpRatio <= DANGER_THRESHOLDS.dangerous) return 'dangerous';
  if (hpRatio <= DANGER_THRESHOLDS.cautious || enemyCount > allyCount * 2) return 'cautious';
  return 'safe';
}

/** 生成战斗建议 */
export function adviseCombat(input: CombatAdviceInput): CombatAdvice {
  const { board, pcKey, cls, inInitiative, spellLibrary } = input;
  const pc = board.pcs[pcKey];
  const monsters = aliveMonsters(board);
  const aliveAllies = Object.values(board.pcs).filter((p) => {
    if (p.sheet.rulebook !== 'dnd5e') return true;
    return p.sheet.hp.current > 0;
  }).length;
  const hpRatio = hpRatioOf(board, pcKey);
  const danger = dangerOf(hpRatio, monsters.length, aliveAllies);
  const focus = pickFocusTarget(monsters);
  const suggestions: CombatSuggestion[] = [];

  const sheet = pc?.sheet;
  const pcAc = sheet?.rulebook === 'dnd5e' ? sheet.ac : null;
  const pcHp = sheet?.rulebook === 'dnd5e' ? sheet.hp : null;
  // 敌人打你有多容易：用场上最高攻击加值对着自己的 AC 算一次，比空口说「小心」有用
  const worstAttackBonus = monsters.reduce((n, m) => Math.max(n, m.attackBonus), 0);

  // ---- 危险时的保命建议 ----
  if (danger === 'critical') {
    suggestions.push({
      slot: 'action',
      title: '先脱离接触：撤离或喝治疗药水',
      reason: `当前只剩 ${pcHp ? `${pcHp.current}/${pcHp.max}` : '少量'} 生命值，再吃一次命中就会倒下；撤离动作能避免借机攻击`,
      priority: 'high',
    });
  } else if (danger === 'dangerous') {
    suggestions.push({
      slot: 'bonus',
      title: '用附赠动作回血或调整站位',
      reason: '血量过半损失后，先把命保住比多打一轮更划算；能用的附赠治疗/回气先花掉',
      priority: 'high',
    });
  }

  // ---- 目标选择 ----
  if (focus !== null) {
    suggestions.push({
      slot: 'action',
      title: `集中火力打「${focus.name}」（HP ${focus.hp.current}/${focus.hp.max}，AC ${focus.ac}）`,
      reason:
        focus.hp.current <= 8
          ? '它已经残血，这一击很可能直接减员——敌人少一个，本轮就少一次攻击'
          : '它是场上最脆弱的目标；先减少敌人数量，比均匀削血更安全',
      priority: 'high',
    });
  }

  // ---- AC 太高的应对 ----
  if (focus !== null && /战士/.test(cls?.name ?? '') && focus.ac >= 17) {
    suggestions.push({
      slot: 'action',
      title: '对高 AC 目标改换策略：找优势或换队友的法术',
      reason: `目标 AC ${focus.ac} 偏高，硬砍命中率不佳；用协助动作给同伴优势、或用控制法术让它无法行动更稳`,
      priority: 'normal',
    });
  }

  // ---- 数量劣势 ----
  if (monsters.length > aliveAllies) {
    suggestions.push({
      slot: 'move',
      title: '别站进包围圈：找掩体或窄口',
      reason: `场上敌人 ${monsters.length} 个、己方 ${aliveAllies} 人；被围住会让每次行动都吃借机攻击`,
      priority: 'normal',
    });
  }

  // ---- 施法者：多敌人时给出**具名**的范围/控制法术（M24）----
  // 以前这条只会说「考虑范围/控制法术」，那不是建议，是把规则书目录念一遍。
  // 现在数据齐了：按学派挑出该角色**真的有法术位**的范围法术，报出名字与剩余位。
  if (cls?.spellcasting && monsters.length >= 3) {
    const named = namedAreaSpells(board, pcKey, spellLibrary);
    if (named.length > 0) {
      const top = named[0]!;
      suggestions.push({
        slot: 'action',
        title: `用 ${top.name}（${top.level} 环，剩 ${top.remaining} 位）打这一群`,
        reason:
          `敌人有 ${monsters.length} 个，${top.name} 是范围法术，一个动作能同时影响多个目标；` +
          `你现在还有 ${top.remaining} 个${top.level} 环法术位` +
          (named.length > 1
            ? `（备选：${named
                .slice(1, 3)
                .map((n) => n.name)
                .join('、')}）`
            : ''),
        priority: 'high',
      });
    } else {
      suggestions.push({
        slot: 'action',
        title: '考虑范围/控制法术而不是单体伤害',
        reason: `敌人有 ${monsters.length} 个，一个控制或范围法术能同时影响多个目标，比单点输出更值（你没有可用的范围法术位，或职业表里没有范围法术）`,
        priority: 'normal',
      });
    }
  }

  // ---- 挨打风险（有怪物且知道 AC 时）----
  if (monsters.length > 0 && pcAc !== null) {
    const needed = pcAc - worstAttackBonus;
    if (needed <= 5) {
      suggestions.push({
        slot: 'move',
        title: '你很容易被打中：优先找掩体或让队友挡在前面',
        reason:
          '场上最高攻击加值 +' +
          worstAttackBonus +
          ' 对你的 AC ' +
          pcAc +
          '，对方掷 d20 ≥ ' +
          Math.max(2, needed) +
          ' 就命中',
        priority: danger === 'critical' || danger === 'dangerous' ? 'high' : 'normal',
      });
    }
  }

  // ---- 动作经济提醒 ----
  if (inInitiative) {
    suggestions.push({
      slot: 'bonus',
      title: '附赠动作别浪费',
      reason: '每回合的附赠动作是白送的行动；回气/喝药/换武器/指挥同伴都属于这一类',
      priority: 'low',
    });
    suggestions.push({
      slot: 'move',
      title: '移动可以拆开用',
      reason: '可以打一下再退，或者先移动到有利位置再攻击——不必一次走完',
      priority: 'low',
    });
  }

  // ---- 无人可打 ----
  if (monsters.length === 0) {
    suggestions.push({
      slot: 'action',
      title: '场上没有活着的敌人',
      reason: '可以搜刮、包扎、或被 KP 推进到下一段剧情',
      priority: 'normal',
    });
  }

  const assessment = {
    hpRatio: Math.round(hpRatio * 100) / 100,
    danger,
    odds: `${aliveAllies} 名队友 vs ${monsters.length} 个敌人`,
    focusTarget: focus?.id ?? null,
  };

  const headline =
    monsters.length === 0
      ? '战斗已结束'
      : danger === 'critical'
        ? `危险：只剩 ${Math.round(hpRatio * 100)}% 生命值，优先脱离接触`
        : danger === 'dangerous'
          ? '吃紧：先保命再还手，优先用附赠动作回血'
          : focus !== null
            ? `局势可控：集中打「${focus.name}」先减员`
            : '局势可控';

  return { assessment, suggestions, headline };
}

/** AC 参考：给出「命中这个 AC 需要掷多少」的直观提示（帮助玩家判断难度） */
export function hitChanceHint(attackBonus: number, targetAc: number): string {
  const needed = targetAc - attackBonus;
  if (needed <= 2) return '几乎必中';
  if (needed <= 8) return `需要 d20 ≥ ${needed}`;
  if (needed <= 15) return `需要 d20 ≥ ${needed}（偏低）`;
  return `需要 d20 ≥ ${needed}（很难命中，换策略）`;
}
