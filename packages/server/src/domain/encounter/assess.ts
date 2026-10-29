import {
  ENCOUNTER_DIFFICULTY_LABELS,
  type EncounterAssessment,
  type EncounterDifficulty,
  type EncounterInput,
  xpBudget,
  xpForCr,
} from '@behindveil/shared';

/**
 * 战斗遭遇构建评估（M19 续作，5e 2024《城主指南》「战斗遭遇」）。
 *
 * 规则书给的是三步：
 * 1. 选难度（低 / 中等 / 高）；
 * 2. 查「人均经验值预算表」× 小队人数 = 这场遭遇的 XP 预算；
 * 3. 花预算：每个生物按数据卡的 XP 价值扣，花到不超过预算为止。
 *
 * 这里只做**确定性记账**：预算、已花、剩余、实际难度，外加几条可读提醒。
 * 不掷骰、不调 LLM、不读写文件——「这只怪值多少 XP」是表里的数字，不是模型编的
 * （CODING_STANDARDS §2.2 服务端权威）。
 */

/** 契约上限：EncounterAssessmentSchema 的 note ≤160 字、notes ≤10 条 */
const NOTE_MAX_CHARS = 160;
const NOTES_MAX = 10;

/** 非整数的挑战等级只有这三档；其余都是整数（0–30） */
const FRACTION_CR: Readonly<Record<string, number>> = {
  '1/8': 0.125,
  '1/4': 0.25,
  '1/2': 0.5,
};

/** 挑战等级字符串 → 数值（1/8 → 0.125），用于「CR 是否高于队伍等级」的比较 */
function crNumber(cr: string): number {
  const text = cr.trim();
  return FRACTION_CR[text] ?? Number(text);
}

/**
 * 反推实际难度。
 *
 * 规则书只教「按目标难度查预算」，没教「已经花掉这么多 XP 时该算几档」，这里定口径：
 * 把花费依次对着**整支小队**低/中等难度下的整队预算比，
 *   花费 ≤ 低难度整队预算   → low
 *   花费 ≤ 中等难度整队预算 → moderate
 *   其余（含花超）          → high
 *
 * 用整队预算（xpBudget(levels, …) 逐人求和）而不是「人均预算 × 某个平均等级」：
 * 混级队伍按人均折算会失真，而整队预算与「第 2 步算出来的预算」是同一把尺子——
 * 花到正好等于目标难度预算时，反推结果必然回到该难度。
 */
function actualDifficultyOf(levels: readonly number[], spent: number): EncounterDifficulty {
  if (spent <= xpBudget(levels, 'low')) return 'low';
  if (spent <= xpBudget(levels, 'moderate')) return 'moderate';
  return 'high';
}

/** 列一段可读清单；超出 limit 时补「等 N 项」，避免 note 被长清单撑爆 */
function listLabels(labels: readonly string[], limit = 3): string {
  const head = labels.slice(0, limit).join('、');
  return labels.length > limit ? `${head} 等 ${labels.length} 项` : head;
}

function clip(text: string): string {
  return text.length <= NOTE_MAX_CHARS ? text : `${text.slice(0, NOTE_MAX_CHARS - 1)}…`;
}

/**
 * 评估一场战斗遭遇：预算花得怎么样、实际算几档、有什么该提醒的。
 *
 * 无法识别的挑战等级**不当作 0 XP 静默吞掉**——它进 unknownCrs 并在提示里点名，
 * 因为「算不出来的花费」和「花费为 0」是两件事，前者会让预算看起来宽松得多。
 */
export function assessEncounter(input: EncounterInput): EncounterAssessment {
  const { partyLevels, difficulty, monsters } = input;
  // 「同等级预算」这一档的参照物：整队在各难度下的预算（见 actualDifficultyOf 注释）
  const budget = xpBudget(partyLevels, difficulty);

  let spent = 0;
  let creatureCount = 0;
  const unknownCrs: string[] = [];
  /** 挑战等级高于队伍等级的怪物（记 CR 与可选名字，供「强大生物」提示用） */
  const powerful: string[] = [];
  const partySize = partyLevels.length;
  const highestLevel = partyLevels.reduce((n, lv) => Math.max(n, lv), 0);

  for (const monster of monsters) {
    creatureCount += monster.count;
    const xp = xpForCr(monster.cr);
    if (xp === null) {
      const label = monster.cr.trim();
      // 同一种无法识别的 CR 只报一次（重复条目对使用者没有信息量）
      if (!unknownCrs.includes(label)) unknownCrs.push(label);
      continue;
    }
    spent += xp * monster.count;

    const cr = crNumber(monster.cr);
    if (cr > highestLevel) {
      const name = monster.name === undefined ? '' : `${monster.name} `;
      powerful.push(`${name}(CR ${monster.cr.trim()})`);
    }
  }

  const remaining = budget - spent;
  const overBudget = spent > budget;
  const ratio = budget > 0 ? Math.round((spent / budget) * 100) / 100 : null;
  const actualDifficulty = actualDifficultyOf(partyLevels, spent);

  const notes: string[] = [];

  // ① 超预算（规则书「花费尽可能多的经验值但不要超出预算」）
  if (overBudget) {
    notes.push(
      clip(
        `超出「${ENCOUNTER_DIFFICULTY_LABELS[difficulty]}」预算 ${spent - budget} 点经验值` +
          `（花费 ${spent} / 预算 ${budget}），可减少生物或换更弱的生物`,
      ),
    );
  }

  // ② 无法识别的挑战等级（不静默丢弃）
  if (unknownCrs.length > 0) {
    notes.push(
      clip(
        `挑战等级无法识别：${listLabels(unknownCrs)}（未计入花费），` +
          '可用 0 / 1/8 / 1/4 / 1/2 / 1~30',
      ),
    );
  }

  // ③ 大量生物（规则书：生物数量高于角色数量的两倍时，要混入可轻松击败的弱小生物）
  if (creatureCount > partySize * 2) {
    notes.push(
      clip(
        `生物共 ${creatureCount} 只，超过角色数 ${partySize} 的两倍：` +
          '生物越多，越可能靠运气打出高额伤害，建议混入一些容易被击败的弱小生物',
      ),
    );
  }

  // ④ 强大生物（规则书：CR 高于小队等级的生物可能一个动作就打倒一名角色）
  if (powerful.length > 0) {
    notes.push(
      clip(
        `出现挑战等级高于队伍等级（${highestLevel} 级）的怪物：${listLabels(powerful)}，` +
          '它可能在单个动作里打倒一名角色',
      ),
    );
  }

  return {
    budget,
    spent,
    remaining,
    ratio,
    actualDifficulty,
    overBudget,
    unknownCrs,
    notes: notes.slice(0, NOTES_MAX),
  };
}
