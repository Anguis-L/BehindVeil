/**
 * 战斗叙述提示（M18 续作）。
 *
 * KP 决策执行完之后，服务端已经知道「谁做了什么、命中了没有、掉了几点血」。
 * 这一段把机械结果翻成一句**给模型看的指令**，让它只叙述这一个动作，
 * 而不是替玩家推进剧情或替别的怪物行动。
 *
 * 为什么单独成文件：这段文本直接决定叙述质量，而且最容易出三类问题——
 * ① 模型把骰点数字念一遍（DMG「战斗中的叙述」明确要求用伤势代替数字）
 * ② 模型顺手推进剧情（一个动作变成一段过场）
 * ③ 模型替玩家做决定（越过玩家能动性）
 * 所以它是纯函数、有单测钉住。
 */

export interface CombatCue {
  /** 行动者名字 */
  actorName: string;
  /** 行动标签（如「近战攻击 阿尔德里克」） */
  actionLabel: string;
  /** 为什么这么做（来自候选的打分理由） */
  rationale: string;
  /** 机械结果（命中/伤害/移动距离），已由服务端算出 */
  notes: string[];
  /** 该动作的风险（如「移动会引发借机攻击」） */
  risk?: string;
}

export const COMBAT_CUE_HEADER = '【本轮是战斗动作的叙述】';

/**
 * 生成注入给模型的 system 指令。
 *
 * 刻意把「机械结果」原样给它（它需要知道命中与否），但**明确禁止复述骰点数字**：
 * 玩家已经在骰子卡上看到了，叙述里再念一遍只会把画面感冲掉。
 */
export function renderCombatCue(cue: CombatCue): string {
  const lines: string[] = [];
  lines.push(COMBAT_CUE_HEADER);
  lines.push(`刚刚发生的动作：${cue.actorName} 执行「${cue.actionLabel}」。`);
  lines.push(`它的动机：${cue.rationale}`);
  if (cue.notes.length > 0) {
    lines.push(`机械结果：${cue.notes.join('；')}`);
  }
  if (cue.risk !== undefined && cue.risk !== '') {
    lines.push(`伴随的风险：${cue.risk}`);
  }
  lines.push('请只叙述这一个动作的后果，遵守以下要求：');
  lines.push('- 用伤势与动作描写代替数字，不要把骰点结果念一遍');
  lines.push('- 不要推进剧情、不要替玩家做决定、不要替其他怪物行动');
  lines.push('- 250–400 字，紧接上文，不要重复前文已经写过的画面');
  return lines.join('\n');
}
