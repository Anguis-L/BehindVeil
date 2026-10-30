import { describe, expect, it } from 'vitest';
import type { Spell } from '@behindveil/shared';
import {
  canCastReaction,
  describeReactionTrigger,
  isReactionSpell,
  reactionTriggeredBy,
  type ReactionEvent,
} from './reaction.js';

/**
 * 反应法术的可用性判定（M24）。
 *
 * 规则书里施法时间为「反应」的法术全库只有 4 条，每条对应一个触发时机：
 * 护盾术（被攻击命中 / 成为魔法飞弹目标）、羽落术（坠落）、
 * 炼狱叱喝（受到 60 尺内可见生物伤害）、法术反制（看见 60 尺内生物施法）。
 *
 * 这一层的意义：之前只拒绝了「用动作施放反应法术」，但没回答**什么时候可以施**。
 */

const spell = (over: Partial<Spell>): Spell => ({
  id: 'shield',
  name: '护盾术',
  enName: 'Shield',
  level: 1,
  school: '防护',
  classes: ['sorcerer', 'wizard'],
  castingTime: {
    kind: 'reaction',
    text: '反应，当你被攻击命中时执行',
    triggerKind: 'hit-by-attack',
  },
  range: { kind: 'self', text: '自身' },
  components: { v: true, s: true, m: false },
  duration: { concentration: false, rounds: 1, text: '1轮' },
  ritual: false,
  resolution: 'utility',
  targeting: 'self',
  reviewed: true,
  ...over,
});

const shield = (): Spell => spell({});
const featherFall = (): Spell =>
  spell({
    id: 'feather-fall',
    name: '羽落术',
    level: 1,
    castingTime: {
      kind: 'reaction',
      text: '反应，你或距你60尺内的可见生物坠落时可用',
      triggerKind: 'falling',
    },
    range: { kind: 'ranged', ft: 60, text: '60尺' },
  });
const hellishRebuke = (): Spell =>
  spell({
    id: 'hellish-rebuke',
    name: '炼狱叱喝',
    level: 1,
    castingTime: {
      kind: 'reaction',
      text: '反应，当你受到来自60尺内你可见生物的伤害时执行。',
      triggerKind: 'damaged-by-visible-creature',
    },
    range: { kind: 'ranged', ft: 60, text: '60尺' },
  });
const counterspell = (): Spell =>
  spell({
    id: 'counterspell',
    name: '法术反制',
    level: 3,
    castingTime: {
      kind: 'reaction',
      text: '反应，当你看见60尺内一名生物施展一道具有言语、姿势或材料成分的法术时可用',
      triggerKind: 'creature-casts-spell',
    },
    range: { kind: 'ranged', ft: 60, text: '60尺' },
  });

describe('isReactionSpell', () => {
  it('反应法术返回 true，其余 false', () => {
    expect(isReactionSpell(shield())).toBe(true);
    expect(isReactionSpell(spell({ castingTime: { kind: 'action', text: '动作' } }))).toBe(false);
    expect(isReactionSpell(spell({ castingTime: { kind: 'bonus', text: '附赠动作' } }))).toBe(
      false,
    );
  });
});

describe('reactionTriggeredBy', () => {
  it('护盾术：被攻击命中时可用', () => {
    const r = reactionTriggeredBy(shield(), { event: 'hit-by-attack' });
    expect(r.allowed).toBe(true);
    expect(r.triggerLabel).toContain('被攻击命中');
  });

  it('护盾术：成为魔法飞弹的目标也可用（规则书原文是「或」）', () => {
    // 数据里只存主触发（被攻击命中），但魔法飞弹是原文明确写出的第二种情形
    const r = reactionTriggeredBy(shield(), { event: 'targeted-by-magic-missile' });
    expect(r.allowed).toBe(true);
  });

  it('护盾术：其它事件不可用（不能随便声称触发）', () => {
    const r = reactionTriggeredBy(shield(), { event: 'falling' });
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain('只能在');
  });

  it('羽落术：坠落时可用', () => {
    expect(reactionTriggeredBy(featherFall(), { event: 'falling' }).allowed).toBe(true);
  });

  it('羽落术：超出 60 尺不可用（规则书「距你60尺内」）', () => {
    const r = reactionTriggeredBy(featherFall(), { event: 'falling', distanceFt: 100 });
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain('60 尺');
  });

  it('羽落术：看不见目标不可用', () => {
    const r = reactionTriggeredBy(featherFall(), { event: 'falling', visible: false });
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain('看不见');
  });

  it('炼狱叱喝：受到伤害且来源 60 尺内可见时可用', () => {
    const r = reactionTriggeredBy(hellishRebuke(), {
      event: 'damaged-by-visible-creature',
      distanceFt: 30,
      visible: true,
    });
    expect(r.allowed).toBe(true);
  });

  it('炼狱叱喝：伤害来源太远不可用', () => {
    const r = reactionTriggeredBy(hellishRebuke(), {
      event: 'damaged-by-visible-creature',
      distanceFt: 90,
    });
    expect(r.allowed).toBe(false);
  });

  it('法术反制：看见 60 尺内生物施法时可用', () => {
    const r = reactionTriggeredBy(counterspell(), {
      event: 'creature-casts-spell',
      distanceFt: 30,
      visible: true,
    });
    expect(r.allowed).toBe(true);
  });

  it('法术反制：没人施法时不可用', () => {
    expect(reactionTriggeredBy(counterspell(), { event: 'hit-by-attack' }).allowed).toBe(false);
  });

  it('没有结构化触发条件 → 明确说无法自动判定（不瞎猜）', () => {
    const unknown = spell({ castingTime: { kind: 'reaction', text: '反应' } });
    const r = reactionTriggeredBy(unknown, { event: 'hit-by-attack' });
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain('无法自动判定');
  });

  it('距离缺省时不做额外限制（调用方没给就是没判）', () => {
    const r = reactionTriggeredBy(featherFall(), { event: 'falling' });
    expect(r.allowed).toBe(true);
  });
});

describe('canCastReaction', () => {
  it('触发满足 + 反应未用 → 可施', () => {
    const r = canCastReaction({ spell: shield(), ctx: { event: 'hit-by-attack' } });
    expect(r.allowed).toBe(true);
  });

  it('反应已用 → 不可施（每轮只有一个反应）', () => {
    const r = canCastReaction({
      spell: shield(),
      ctx: { event: 'hit-by-attack' },
      reactionUsed: true,
    });
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain('每轮只有一个反应');
  });

  it('失能 → 不可施（先判失能，再判触发）', () => {
    const r = canCastReaction({
      spell: shield(),
      ctx: { event: 'hit-by-attack' },
      incapacitated: true,
    });
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain('失能');
  });

  it('失能且反应也用过 → 报失能（失能是更前置的原因）', () => {
    const r = canCastReaction({
      spell: shield(),
      ctx: { event: 'hit-by-attack' },
      incapacitated: true,
      reactionUsed: true,
    });
    expect(r.reason).toContain('失能');
  });

  it('触发未满足 → 不可施（即使反应还没用）', () => {
    const r = canCastReaction({ spell: shield(), ctx: { event: 'falling' } });
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain('只能在');
  });
});

describe('describeReactionTrigger', () => {
  it('给出可读的触发条件说明', () => {
    expect(describeReactionTrigger(shield())).toContain('护盾术');
    expect(describeReactionTrigger(shield())).toContain('被攻击命中');
    expect(describeReactionTrigger(featherFall())).toContain('坠落');
  });

  it('未结构化时如实说明', () => {
    const unknown = spell({ castingTime: { kind: 'reaction', text: '反应' } });
    expect(describeReactionTrigger(unknown)).toContain('未结构化');
  });
});

describe('四种反应法术的触发条件互不串线', () => {
  const cases: Array<[Spell, ReactionEvent]> = [
    [shield(), 'hit-by-attack'],
    [featherFall(), 'falling'],
    [hellishRebuke(), 'damaged-by-visible-creature'],
    [counterspell(), 'creature-casts-spell'],
  ];

  it('每种触发只让自己的法术可用，其它三道不可用', () => {
    for (const [own, event] of cases) {
      const ownResult = reactionTriggeredBy(own, { event, distanceFt: 30, visible: true });
      expect(ownResult.allowed, own.name).toBe(true);
      for (const [other] of cases) {
        if (other.id === own.id) continue;
        const otherResult = reactionTriggeredBy(other, { event, distanceFt: 30, visible: true });
        expect(otherResult.allowed, `${other.name} 不该被 ${event} 触发`).toBe(false);
      }
    }
  });
});
