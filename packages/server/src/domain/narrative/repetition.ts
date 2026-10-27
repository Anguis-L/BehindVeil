import type { Message } from '@behindveil/shared';

/**
 * 叙事反模板化检测（M14 / T-M14-04，FR-43 / ADR-4-04）。
 *
 * 来自真团反馈的具体毛病：KP 会在每段结尾甩同一套「你想怎么做？」选项清单，
 * 句式几乎逐字重复。这既是体验问题，也让玩家觉得「KP 在套模板」。
 *
 * 本模块是**服务端确定性检测器**（不调 LLM、不加延迟），产出两条东西：
 * 1. `reasons`：命中了哪几条规则（进 trace / KP 控制台，便于解释）；
 * 2. `constraint`：一段可直接注入 system 的约束文本（S1.5 消费），
 *    把「最近用过的收尾句式」摆给模型看——预防优于事后纠正。
 *
 * 刻意只做可判定的规则，不做「文风好不好」这种主观判断。
 */

/** 判定重复时回看最近几段叙事 */
export const REPEAT_WINDOW = 3;

/** 公共子串长度阈值（≥ 这么多字连续相同才算复读） */
export const COMMON_SUBSTRING_MIN = 12;

/** 公共子串占较短段的比例上限 */
export const COMMON_SUBSTRING_RATIO_MAX = 0.2;

/** R1：连续两段收尾逐字相同的判定长度下限（太短的不算，避免「天亮了」这类正常短句误报） */
const ENDING_MIN_LEN = 6;

export interface RepetitionReport {
  /** 是否命中任一规则 */
  repeat: boolean;
  /** 命中的规则说明（人话，进 trace） */
  reasons: string[];
  /** 最近几段的收尾句（注入约束时展示给模型） */
  recentEndings: string[];
  /** 可直接拼进 system 的约束文本；无需提示时为空串 */
  constraint: string;
}

const CLEAN_REPORT: RepetitionReport = {
  repeat: false,
  reasons: [],
  recentEndings: [],
  constraint: '',
};

/** 取叙述消息（KP 产出），按时间正序 */
function narrations(messages: Message[]): string[] {
  return messages
    .filter((m) => m.type === 'narration')
    .map((m) => (m.content ?? '').trim())
    .filter((t) => t !== '');
}

/** 取一段叙事的收尾句：最后一行里最后一句（按中英文句末符号切） */
export function endingOf(text: string): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const lastLine = lines[lines.length - 1] ?? '';
  const parts = lastLine.split(/(?<=[。！？!?…])/).map((s) => s.trim());
  const last = parts.filter((s) => s !== '').pop() ?? lastLine;
  // 只去掉句末的句号与空白，保留问号/叹号——它们是「模板式提问收尾」的判定依据
  return last.replace(/[。\s]+$/u, '');
}

/** 最长公共子串长度（动态规划；段落长度在几百字级别，O(n·m) 可接受） */
export function longestCommonSubstring(a: string, b: string): number {
  if (a === '' || b === '') return 0;
  const prev = new Array<number>(b.length + 1).fill(0);
  let best = 0;
  for (let i = 1; i <= a.length; i += 1) {
    let diag = 0;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = prev[j]!;
      if (a[i - 1] === b[j - 1]) {
        prev[j] = diag + 1;
        if (prev[j]! > best) best = prev[j]!;
        diag = tmp;
      } else {
        prev[j] = 0;
        diag = tmp;
      }
    }
  }
  return best;
}

/** R5：中英夹杂（同一行里出现连续 3+ 拉丁字母的词，且该行有中文） */
const LATIN_WORD = /[A-Za-z]{3,}/;
const HAS_HAN = /\p{Script=Han}/u;
export function hasMixedLanguage(text: string): boolean {
  for (const line of text.split('\n')) {
    if (HAS_HAN.test(line) && LATIN_WORD.test(line)) {
      // 排除纯规则缩写（DC/HP/AC/XP/CR 之类已由 3+ 字母过滤掉大部分）
      const withoutRules = line.replace(/\b(DC|HP|AC|XP|CR|PC|NPC|GM|KP)\b/g, '');
      if (HAS_HAN.test(withoutRules) && LATIN_WORD.test(withoutRules)) return true;
    }
  }
  return false;
}

/** R4：疑问式收尾（「你想…？」这类把选择权丢回玩家的模板） */
export function isPromptEnding(ending: string): boolean {
  return /(你(想|要|打算|准备|会)(怎么|如何|做)|接下来(怎么|你)|怎么办)[^。]*[？?]?$/u.test(ending);
}

/** R3：同一 emoji 前缀在单段内出现多次 */
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu;
export function repeatedEmoji(text: string): string | null {
  const all = text.match(EMOJI_RE) ?? [];
  if (all.length < 2) return null;
  const count = new Map<string, number>();
  for (const e of all) count.set(e, (count.get(e) ?? 0) + 1);
  for (const [e, n] of count) if (n >= 2) return e;
  return null;
}

/**
 * 检测最近若干段叙事是否在复读，并生成约束文本。
 *
 * 只看**最近 REPEAT_WINDOW 段**：长团里早期用过的句式早就不在上下文里了，
 * 再拿它约束模型没有意义。
 */
export function detectRepetition(messages: Message[]): RepetitionReport {
  const recent = narrations(messages).slice(-(REPEAT_WINDOW + 1));
  if (recent.length < 2) {
    // 段数不够也可能有单段内的模板问题（emoji / 中英夹杂）
    const last = recent[recent.length - 1];
    if (last === undefined) return CLEAN_REPORT;
    const reasons: string[] = [];
    const emoji = repeatedEmoji(last);
    if (emoji !== null) reasons.push(`同一 emoji「${emoji}」在单段内重复`);
    if (hasMixedLanguage(last)) reasons.push('段落内中英夹杂');
    if (reasons.length === 0) return CLEAN_REPORT;
    return {
      repeat: true,
      reasons,
      recentEndings: [endingOf(last)],
      constraint: buildConstraint([endingOf(last)], reasons),
    };
  }

  const reasons: string[] = [];
  const endings = recent.map(endingOf);
  const last = recent[recent.length - 1]!;
  const prev = recent[recent.length - 2]!;

  // R1：连续两段收尾逐字相同
  const lastEnd = endings[endings.length - 1]!;
  const prevEnd = endings[endings.length - 2]!;
  if (lastEnd.length >= ENDING_MIN_LEN && lastEnd === prevEnd) {
    reasons.push('最近两段的收尾逐字相同');
  }

  // R2：与最近几段有长公共子串
  for (const earlier of recent.slice(0, -1)) {
    const lcs = longestCommonSubstring(last, earlier);
    const shorter = Math.min(last.length, earlier.length);
    if (lcs >= COMMON_SUBSTRING_MIN && lcs / Math.max(shorter, 1) > COMMON_SUBSTRING_RATIO_MAX) {
      reasons.push(`与前面某段有 ${lcs} 字连续相同`);
      break;
    }
  }

  // R4：疑问式收尾连续出现
  const promptEndings = endings.filter(isPromptEnding).length;
  if (promptEndings >= 2 && isPromptEnding(lastEnd)) {
    reasons.push('连续以「你想怎么做」式提问收尾');
  }

  // R3 / R5：单段内的问题
  const emoji = repeatedEmoji(last);
  if (emoji !== null) reasons.push(`同一 emoji「${emoji}」在单段内重复`);
  if (hasMixedLanguage(last)) reasons.push('段落内中英夹杂');
  if (prev.trim() === last.trim()) reasons.push('最近两段叙事完全相同');

  if (reasons.length === 0) return CLEAN_REPORT;
  return {
    repeat: true,
    reasons,
    recentEndings: endings.slice(-REPEAT_WINDOW),
    constraint: buildConstraint(endings.slice(-REPEAT_WINDOW), reasons),
  };
}

function buildConstraint(endings: string[], reasons: string[]): string {
  const lines = ['【避免复读】'];
  if (reasons.length > 0) lines.push(`检测到：${reasons.join('；')}。`);
  if (endings.length > 0) {
    lines.push(`最近几段收尾句式：${endings.map((e) => `「${e}」`).join('')}`);
    lines.push('本轮不要逐字复用这些收尾句，也不要以选项清单收尾；用新的事件或局面推进。');
  }
  return lines.join('');
}
