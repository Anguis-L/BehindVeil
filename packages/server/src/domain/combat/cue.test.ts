import { describe, expect, it } from 'vitest';
import { COMBAT_CUE_HEADER, renderCombatCue } from './cue.js';

/**
 * 战斗叙述提示（M18 续作）。
 *
 * 这段文本直接决定叙述质量，三类翻车必须钉住：
 * ① 模型复述骰点数字（DMG 要求用伤势代替）
 * ② 模型顺手推进剧情
 * ③ 模型替玩家做决定
 */

describe('renderCombatCue', () => {
  const base = {
    actorName: '地精武者 1',
    actionLabel: '近战攻击 阿尔德里克',
    rationale: '已经在触及范围内，直接攻击阿尔德里克',
    notes: ['攻击 阿尔德里克 命中（12 vs AC 8）', '造成 6 点伤害（剩余 34）'],
  };

  it('包含行动者、动作与机械结果', () => {
    const text = renderCombatCue(base);
    expect(text).toContain(COMBAT_CUE_HEADER);
    expect(text).toContain('地精武者 1');
    expect(text).toContain('近战攻击 阿尔德里克');
    expect(text).toContain('造成 6 点伤害');
  });

  it('明确禁止复述骰点数字（用伤势代替）', () => {
    const text = renderCombatCue(base);
    expect(text).toContain('用伤势与动作描写代替数字');
    expect(text).toContain('不要把骰点结果念一遍');
  });

  it('明确禁止推进剧情与替玩家决定', () => {
    const text = renderCombatCue(base);
    expect(text).toContain('不要推进剧情');
    expect(text).toContain('不要替玩家做决定');
    expect(text).toContain('不要替其他怪物行动');
  });

  it('带上字数要求（与既有 250–400 字约束一致）', () => {
    expect(renderCombatCue(base)).toContain('250–400 字');
  });

  it('有风险时写进去，没风险时不留空行', () => {
    const withRisk = renderCombatCue({ ...base, risk: '移动会离开阿尔德里克的触及范围' });
    expect(withRisk).toContain('伴随的风险');
    expect(withRisk).toContain('触及范围');

    const withoutRisk = renderCombatCue(base);
    expect(withoutRisk).not.toContain('伴随的风险');
  });

  it('没有机械结果时（如原地戒备）也能生成合法提示', () => {
    const text = renderCombatCue({ ...base, notes: [] });
    expect(text).toContain('地精武者 1');
    expect(text).not.toContain('机械结果');
  });

  it('空风险字符串不产生空行', () => {
    expect(renderCombatCue({ ...base, risk: '' })).not.toContain('伴随的风险');
  });
});
