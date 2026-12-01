import { describe, expect, it } from 'vitest';
import type { Resource, Spell } from '@behindveil/shared';
import {
  availableSlotLevels,
  buildCastRequest,
  castTargetHintOf,
  classCanCast,
  formatCastResult,
  slotCurrentOf,
  spellOptionLabel,
  spellOptionsFor,
} from './spell-tools.js';

/**
 * 施法界面数据层（M24）。
 *
 * 这里只测「怎么筛、怎么排版、怎么拼请求」——**不测任何规则计算**：
 * 豁免 DC、攻击加值、伤害骰、范围覆盖全在服务端。界面唯一做的判断是灰显，
 * 目的是让玩家少点一次无效按钮，不是替代服务端裁决。
 */

const spell = (over: Partial<Spell> = {}): Spell => ({
  id: 'fireball',
  name: '火球术',
  enName: 'Fireball',
  level: 3,
  school: '塑能',
  classes: ['sorcerer', 'wizard'],
  castingTime: { kind: 'action', text: '动作' },
  range: { kind: 'ranged', ft: 150, text: '150尺' },
  components: { v: true, s: true, m: true },
  duration: { concentration: false, text: '立即' },
  ritual: false,
  resolution: 'save',
  save: { ability: 'dex', halfOnSuccess: true },
  damage: { expr: '8d6', type: 'fire', upcastPerLevel: '1d6' },
  // 火球术是球状范围法术；范围字段决定界面标「范围」、也决定施法请求要传源点
  area: { shape: 'sphere', ft: 20, originIncluded: true },
  targeting: 'point',
  reviewed: true,
  ...over,
});

const fireBolt = (): Spell =>
  spell({
    id: 'fire-bolt',
    name: '火焰箭',
    level: 0,
    resolution: 'attack',
    attackKind: 'ranged',
    damage: { expr: '1d10', type: 'fire', cantrip: { '5': '2d10', '11': '3d10', '17': '4d10' } },
    range: { kind: 'ranged', ft: 120, text: '120尺' },
    targeting: 'creature',
  });

const resources = (list: Array<[string, number, number]>): Resource[] =>
  list.map(([name, current, max]) => ({ name, current, max, resetOn: 'long_rest' }));

const wizardSlots = (): Resource[] =>
  resources([
    ['一环法术位', 4, 4],
    ['二环法术位', 3, 3],
    ['三环法术位', 2, 2],
  ]);

describe('classCanCast', () => {
  it('法术在职业列表里才可施', () => {
    expect(classCanCast(spell(), 'wizard')).toBe(true);
    expect(classCanCast(spell(), 'sorcerer')).toBe(true);
    expect(classCanCast(spell(), 'bard')).toBe(false);
  });

  it('角色没填职业 → 不可施（不猜）', () => {
    expect(classCanCast(spell(), undefined)).toBe(false);
  });

  it('classes 为空数组的法术对六职业都不可施（但不该崩）', () => {
    expect(classCanCast(spell({ classes: [] }), 'wizard')).toBe(false);
  });
});

describe('slotCurrentOf', () => {
  it('按约定资源名读余额', () => {
    expect(slotCurrentOf(wizardSlots(), 1)).toBe(4);
    expect(slotCurrentOf(wizardSlots(), 3)).toBe(2);
  });

  it('没有该环资源 → 0', () => {
    expect(slotCurrentOf(wizardSlots(), 5)).toBe(0);
    expect(slotCurrentOf([], 1)).toBe(0);
  });

  it('戏法（0 环）没有资源名 → 0', () => {
    expect(slotCurrentOf(wizardSlots(), 0)).toBe(0);
  });
});

describe('spellOptionLabel', () => {
  it('环阶 + 名称 + 学派', () => {
    expect(spellOptionLabel(spell())).toBe('三环 · 火球术（塑能，范围）');
  });

  it('专注与仪式会标出来（玩家要提前知道会被打断）', () => {
    const bless = spell({
      name: '祝福术',
      level: 1,
      school: '惑控',
      duration: { concentration: true, rounds: 10, text: '专注，至多1分钟' },
      ritual: true,
      area: undefined,
      resolution: 'utility',
    });
    expect(spellOptionLabel(bless)).toBe('一环 · 祝福术（惑控，专注，仪式）');
  });

  it('戏法显示「戏法」而不是「零环」', () => {
    expect(spellOptionLabel(fireBolt())).toContain('戏法');
  });
});

describe('spellOptionsFor', () => {
  it('按环阶升序、同环按名称排（界面不会每次刷新乱跳）', () => {
    const spells = [
      spell({ id: 'a', name: '乙法术', level: 3 }),
      spell({ id: 'b', name: '甲法术', level: 1 }),
      spell({ id: 'c', name: '丙法术', level: 1 }),
    ];
    const options = spellOptionsFor({
      spells,
      classId: 'wizard',
      level: 5,
      resources: wizardSlots(),
    });
    expect(options.map((o) => o.spell.level)).toEqual([1, 1, 3]);
    expect(options[0]!.spell.name).toBe('丙法术');
  });

  it('法术位够、等级够、职业对 → 可用', () => {
    const options = spellOptionsFor({
      spells: [spell()],
      classId: 'wizard',
      level: 5,
      resources: wizardSlots(),
    });
    expect(options[0]!.enabled).toBe(true);
    expect(options[0]!.hint).toBe('');
  });

  it('不是自己职业的法术 → 置灰并说明（不隐藏，玩家要能看见）', () => {
    const options = spellOptionsFor({
      spells: [spell()],
      classId: 'bard',
      level: 5,
      resources: wizardSlots(),
    });
    expect(options).toHaveLength(1);
    expect(options[0]!.enabled).toBe(false);
    expect(options[0]!.hint).toContain('不在你的职业法术列表');
  });

  it('等级不够 → 置灰', () => {
    const options = spellOptionsFor({
      spells: [spell()],
      classId: 'wizard',
      level: 2,
      resources: wizardSlots(),
    });
    expect(options[0]!.enabled).toBe(false);
    expect(options[0]!.hint).toContain('等级还施展不了');
  });

  it('没有该环法术位 → 置灰并说明（不是整个隐藏）', () => {
    const options = spellOptionsFor({
      spells: [spell()],
      classId: 'wizard',
      level: 5,
      resources: resources([['一环法术位', 4, 4]]),
    });
    expect(options[0]!.enabled).toBe(false);
    expect(options[0]!.hint).toContain('没有可用的三环法术位');
  });

  it('戏法永远可用（不耗位）', () => {
    const options = spellOptionsFor({
      spells: [fireBolt()],
      classId: 'wizard',
      level: 1,
      resources: [],
    });
    expect(options[0]!.enabled).toBe(true);
  });

  it('本回合已耗过法术位 → 非戏法都置灰（规则书每回合至多一个）', () => {
    const options = spellOptionsFor({
      spells: [spell(), fireBolt()],
      classId: 'wizard',
      level: 5,
      resources: wizardSlots(),
      slotUsedThisTurn: 1,
    });
    const fireballOption = options.find((o) => o.spell.level === 3)!;
    const cantripOption = options.find((o) => o.spell.level === 0)!;
    expect(fireballOption.enabled).toBe(false);
    expect(fireballOption.hint).toContain('每回合至多一个');
    // 戏法不耗位，仍可用
    expect(cantripOption.enabled).toBe(true);
  });

  it('空列表返回空数组（不崩）', () => {
    expect(
      spellOptionsFor({ spells: [], classId: 'wizard', level: 5, resources: wizardSlots() }),
    ).toEqual([]);
  });
});

describe('buildCastRequest', () => {
  it('法术 id 与自身环阶', () => {
    const req = buildCastRequest({
      spell: spell(),
      casterTokenId: 'pc:m1',
      targetTokenId: 'mon:goblin',
    });
    expect(req.spell).toBe('fireball');
    expect(req.slotLevel).toBe(3);
    expect(req.targetTokenIds).toEqual(['mon:goblin']);
  });

  it('戏法传 0 环位', () => {
    const req = buildCastRequest({ spell: fireBolt(), targetTokenId: 'mon:goblin' });
    expect(req.slotLevel).toBe(0);
  });

  it('升环时用玩家选的环阶', () => {
    const req = buildCastRequest({ spell: spell(), slotLevel: 5, targetTokenId: 'mon:goblin' });
    expect(req.slotLevel).toBe(5);
  });

  it('自身法术不传目标（否则服务端会拒「自身法术不能指定其他目标」）', () => {
    const selfSpell = spell({ range: { kind: 'self', text: '自身' }, targeting: 'self' });
    const req = buildCastRequest({ spell: selfSpell, targetTokenId: 'mon:goblin' });
    expect(req.targetTokenIds).toBeUndefined();
  });

  it('范围法术传源点（服务端据此算覆盖了谁）', () => {
    const req = buildCastRequest({
      spell: spell(),
      targetTokenId: 'mon:goblin',
      originCell: { col: 3, row: 4 },
    });
    expect(req.originCell).toEqual({ col: 3, row: 4 });
  });

  it('锥状/线状传方向', () => {
    const req = buildCastRequest({
      spell: spell(),
      targetTokenId: 'mon:goblin',
      directionRad: 1.5,
    });
    expect(req.directionRad).toBe(1.5);
  });

  it('仪式施法标记传过去', () => {
    const ritual = spell({ ritual: true });
    const req = buildCastRequest({ spell: ritual, useRitual: true, targetTokenId: 'mon:goblin' });
    expect(req.useRitual).toBe(true);
  });
});

describe('availableSlotLevels', () => {
  it('从法术自身环阶到有余额的更高环', () => {
    const levels = availableSlotLevels(spell(), wizardSlots());
    expect(levels.map((l) => l.level)).toEqual([3]);
  });

  it('有更高环位时列出来（升环是玩家的选择）', () => {
    const slots = resources([
      ['三环法术位', 2, 2],
      ['四环法术位', 1, 1],
      ['五环法术位', 1, 1],
    ]);
    const levels = availableSlotLevels(spell(), slots);
    expect(levels.map((l) => l.level)).toEqual([3, 4, 5]);
    expect(levels[1]!.label).toContain('剩 1');
  });

  it('戏法没有环阶可选（不耗位）', () => {
    expect(availableSlotLevels(fireBolt(), wizardSlots())).toEqual([]);
  });

  it('全部为空 → 空数组', () => {
    expect(availableSlotLevels(spell(), [])).toEqual([]);
  });
});

describe('formatCastResult', () => {
  it('失败时回可读原因', () => {
    expect(formatCastResult({ ok: false, message: '没有可用的三环法术位' })).toBe(
      '没有可用的三环法术位',
    );
  });

  it('成功时拼出法术/耗位/目标/伤害', () => {
    const text = formatCastResult({
      ok: true,
      result: {
        spell: '火球术',
        level: 3,
        slotLevelUsed: 3,
        concentration: false,
        targets: ['地精'],
        damage: 12,
        steps: [],
        rolls: [],
      },
    });
    expect(text).toContain('火球术');
    expect(text).toContain('耗三环位');
    expect(text).toContain('地精');
    expect(text).toContain('12 点伤害');
  });

  it('戏法标明不耗位', () => {
    const text = formatCastResult({
      ok: true,
      result: {
        spell: '火焰箭',
        level: 0,
        slotLevelUsed: 0,
        concentration: false,
        targets: ['地精'],
        damage: 5,
        steps: [],
        rolls: [],
      },
    });
    expect(text).toContain('戏法不耗位');
  });

  it('仪式标明不耗位', () => {
    const text = formatCastResult({
      ok: true,
      result: {
        spell: '警报术',
        level: 1,
        slotLevelUsed: 0,
        concentration: false,
        targets: [],
        damage: 0,
        steps: [],
        rolls: [],
      },
    });
    expect(text).toContain('仪式不耗位');
  });

  it('专注会提示', () => {
    const text = formatCastResult({
      ok: true,
      result: {
        spell: '祝福术',
        level: 1,
        slotLevelUsed: 1,
        concentration: true,
        targets: [],
        damage: 0,
        steps: [],
        rolls: [],
      },
    });
    expect(text).toContain('已建立专注');
  });

  it('掷骰结果附在后面', () => {
    const text = formatCastResult({
      ok: true,
      result: {
        spell: '火球术',
        level: 3,
        slotLevelUsed: 3,
        concentration: false,
        targets: ['地精'],
        damage: 12,
        steps: [],
        rolls: ['地精 豁免失败（8 vs DC 15）'],
      },
    });
    expect(text).toContain('豁免失败');
  });

  it('null / undefined 返回空串（不抛错）', () => {
    expect(formatCastResult(null)).toBe('');
    expect(formatCastResult(undefined)).toBe('');
  });
});

/**
 * 「没有可选目标」那句提示（M25 / P1-6）。
 *
 * 这组用例守的是「**页面上必须有字**」：旧行为是下拉不渲染 + 按钮禁用 + 一句解释都没有，
 * 玩家只能对着灰按钮猜。四类场景必须给**互不相同**的话（迷糊的通用文案等于没说）。
 */
describe('castTargetHintOf', () => {
  const base = {
    spellName: '祝福术',
    side: 'ally' as const,
    candidateCount: 0,
    allyTotal: 1,
    enemyTotal: 0,
    enemyAlive: 0,
  };

  it('有可选目标 / 自身法术 → 不提示（不制造噪音）', () => {
    expect(castTargetHintOf({ ...base, candidateCount: 2 })).toBeNull();
    expect(castTargetHintOf({ ...base, side: 'self' })).toBeNull();
  });

  it('增益类没有盟友 → 说清「没有同阵营的棋子」', () => {
    const hint = castTargetHintOf({ ...base, spellName: '祝福术', allyTotal: 0 });
    expect(hint).toContain('祝福术');
    expect(hint).toContain('盟友');
    expect(hint).toContain('同阵营');
  });

  it('增益类只剩倒下的自己 → 说清「你先倒下」并指出找队友', () => {
    const hint = castTargetHintOf({ ...base, spellName: '疗伤术', allyTotal: 1 });
    expect(hint).toContain('倒下');
    expect(hint).toContain('队友');
  });

  it('伤害类没有敌人 → 与「增益类没有盟友」不是同一句', () => {
    const noEnemy = castTargetHintOf({
      ...base,
      spellName: '火焰球',
      side: 'enemy',
      enemyTotal: 0,
      enemyAlive: 0,
    });
    const noAlly = castTargetHintOf({ ...base, spellName: '祝福术' });
    expect(noEnemy).toContain('没有敌人');
    expect(noEnemy).not.toBe(noAlly);
    expect(noAlly).not.toContain('没有敌人');
  });

  it('伤害类敌人全倒下 → 点明「都已倒下」（不是「没有敌人」）', () => {
    const hint = castTargetHintOf({
      ...base,
      spellName: '火焰球',
      side: 'enemy',
      enemyTotal: 2,
      enemyAlive: 0,
    });
    expect(hint).toContain('都已倒下');
    expect(hint).not.toContain('没有敌人');
  });

  it('物件目标 → 说清「棋盘上没有物件令牌」并指出归属（Host 管理面）', () => {
    const hint = castTargetHintOf({ ...base, spellName: '修复术', side: 'object' });
    expect(hint).toContain('物件');
    expect(hint).toContain('Host');
  });
});
