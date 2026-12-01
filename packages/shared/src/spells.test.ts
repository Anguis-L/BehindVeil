import { describe, expect, it } from 'vitest';
import {
  concentrationDc,
  spellAttackBonus,
  spellSaveDc,
  cantripDamageExpr,
  upcastDamageExpr,
  canCastAtLevel,
  spellSlotLevelFor,
  targetingOf,
  CAST_TARGET_OVERRIDES,
  castAllowsDowned,
  castNeedsTokenTarget,
  castTargetSideOf,
  SPELL_SLOT_RESOURCE_NAMES,
  type Spell,
} from '@behindveil/shared';

/**
 * 法术契约的纯函数测试（M24）。
 *
 * 数值全部来自规则书原文，逐条钉住：
 * - 法术豁免 DC = 8 + 施法属性调整值 + 熟练加值
 * - 法术攻击加值 = 施法属性调整值 + 熟练加值
 * - 维持专注的体质豁免 DC = max(10, floor(伤害/2))，**上限 30**
 * - 戏法强化按**角色总等级** 5/11/17 三档
 */

const fireBolt = (): Spell => ({
  id: 'fire-bolt',
  name: '火焰箭',
  enName: 'Fire Bolt',
  level: 0,
  school: '塑能',
  classes: ['sorcerer', 'wizard'],
  castingTime: { kind: 'action', text: '动作' },
  range: { kind: 'ranged', ft: 120, text: '120尺' },
  components: { v: true, s: true, m: false },
  duration: { concentration: false, text: '立即' },
  ritual: false,
  resolution: 'attack',
  attackKind: 'ranged',
  damage: {
    expr: '1d10',
    type: 'fire',
    cantrip: { '5': '2d10', '11': '3d10', '17': '4d10' },
  },
  targeting: 'creature',
  reviewed: true,
});

describe('规则书公式', () => {
  it('法术豁免 DC = 8 + 施法属性调整值 + 熟练加值', () => {
    // 智力 16（+3）、5 级（熟练 +3）→ 8 + 3 + 3 = 14
    expect(spellSaveDc(3, 3)).toBe(14);
    // 智力 20（+5）、17 级（熟练 +6）→ 8 + 5 + 6 = 19
    expect(spellSaveDc(5, 6)).toBe(19);
    // 负调整值也照算：体质 8（-1）、1 级（+2）→ 9
    expect(spellSaveDc(-1, 2)).toBe(9);
  });

  it('法术攻击加值 = 施法属性调整值 + 熟练加值', () => {
    expect(spellAttackBonus(3, 3)).toBe(6);
    expect(spellAttackBonus(5, 6)).toBe(11);
    expect(spellAttackBonus(-1, 2)).toBe(1);
  });
});

describe('专注豁免 DC（规则书：max(10, 伤害一半)，上限 30）', () => {
  it('小伤害走 10 的下限', () => {
    expect(concentrationDc(0)).toBe(10);
    expect(concentrationDc(1)).toBe(10);
    expect(concentrationDc(19)).toBe(10);
    // 20 的一半是 10，与下限相等
    expect(concentrationDc(20)).toBe(10);
  });

  it('伤害一半超过 10 时按一半（向下取整）', () => {
    expect(concentrationDc(22)).toBe(11);
    expect(concentrationDc(30)).toBe(15);
    // 奇数向下取整：31 → 15
    expect(concentrationDc(31)).toBe(15);
  });

  it('上限 30 —— 规则书原文「DC至高为30」', () => {
    expect(concentrationDc(60)).toBe(30);
    expect(concentrationDc(61)).toBe(30);
    expect(concentrationDc(200)).toBe(30);
    // 恰好到顶：59 → floor(29.5) = 29，60 → 30
    expect(concentrationDc(59)).toBe(29);
  });

  it('负数伤害按 0 处理（防御性，不该发生）', () => {
    expect(concentrationDc(-5)).toBe(10);
  });
});

describe('戏法强化（按角色总等级 5/11/17）', () => {
  const dmg = fireBolt().damage!;

  it('各档取不超过当前等级的最高档', () => {
    expect(cantripDamageExpr(dmg, 1)).toBe('1d10');
    expect(cantripDamageExpr(dmg, 4)).toBe('1d10');
    expect(cantripDamageExpr(dmg, 5)).toBe('2d10');
    expect(cantripDamageExpr(dmg, 10)).toBe('2d10');
    expect(cantripDamageExpr(dmg, 11)).toBe('3d10');
    expect(cantripDamageExpr(dmg, 16)).toBe('3d10');
    expect(cantripDamageExpr(dmg, 17)).toBe('4d10');
    expect(cantripDamageExpr(dmg, 20)).toBe('4d10');
  });

  it('没有强化表时永远返回基础骰式', () => {
    expect(cantripDamageExpr({ expr: '1d8', type: 'fire' }, 20)).toBe('1d8');
  });

  it('强化表缺档时退回已抽到的最高档（不退回基础值）', () => {
    const partial = { expr: '1d6', type: 'acid' as const, cantrip: { '5': '2d6' } };
    expect(cantripDamageExpr(partial, 5)).toBe('2d6');
    // 11 级档位缺失：伤害只会随等级单调上升，绝不会退回 1d6，
    // 因此按「已抽到的最高档」处理，而不是退回基础骰式。
    expect(cantripDamageExpr(partial, 11)).toBe('2d6');
    expect(cantripDamageExpr(partial, 17)).toBe('2d6');
  });
});

describe('升环施法', () => {
  it('单一骰式增量按超出的环数叠加', () => {
    // 火球术 8d6，每高一环 +1d6；三环位 → 8d6，五环位 → 10d6
    expect(upcastDamageExpr('8d6', '1d6', 3, 3)).toBe('8d6');
    expect(upcastDamageExpr('8d6', '1d6', 4, 3)).toBe('9d6');
    expect(upcastDamageExpr('8d6', '1d6', 5, 3)).toBe('10d6');
    expect(upcastDamageExpr('8d6', '1d6', 9, 3)).toBe('14d6');
  });

  it('保留基础骰式的调整值部分', () => {
    expect(upcastDamageExpr('1d4+1', '1d4', 2, 1)).toBe('2d4+1');
  });

  it('骰面不同则追加独立骰组（不合并）', () => {
    expect(upcastDamageExpr('1d8', '1d6', 3, 1)).toBe('1d8+2d6');
  });

  it('定值增量追加到调整值', () => {
    // 虚假生命：每高一环临时生命 +5
    expect(upcastDamageExpr('1d4', '5', 3, 1)).toBe('1d4+10');
  });

  it('没有增量 / 未升环时原样返回', () => {
    expect(upcastDamageExpr('8d6', undefined, 5, 3)).toBe('8d6');
    expect(upcastDamageExpr('8d6', '1d6', 3, 3)).toBe('8d6');
    // 低环（不该发生）不产生负增量
    expect(upcastDamageExpr('8d6', '1d6', 2, 3)).toBe('8d6');
  });

  it('抽不出增量的复合描述按原样处理，不瞎猜', () => {
    expect(upcastDamageExpr('2d6', undefined, 9, 1)).toBe('2d6');
  });
});

describe('targetingOf（数据缺失时的兜底口径）', () => {
  it('数据给了就直接用', () => {
    expect(targetingOf({ ...fireBolt(), targeting: 'creatures' })).toBe('creatures');
  });

  it('有 area 就是「一点」——即使 range.kind 是 self', () => {
    // 雷鸣波/燃烧之手这类：源点在自己身上，但效应是范围铺开。
    // 判成 self 会让它们「不能指定目标」，实战里直接施不出来（实测踩过）。
    const thunderwave: Spell = {
      ...fireBolt(),
      level: 1,
      range: { kind: 'self', text: '自身' },
      area: { shape: 'cube', ft: 15, originIncluded: false },
      targeting: undefined,
      resolution: 'save',
      save: { ability: 'con', halfOnSuccess: true },
    };
    expect(targetingOf(thunderwave)).toBe('point');
  });

  it('没有 area 且 range=self 才是自身', () => {
    const selfOnly: Spell = {
      ...fireBolt(),
      range: { kind: 'self', text: '自身' },
      area: undefined,
      targeting: undefined,
    };
    expect(targetingOf(selfOnly)).toBe('self');
  });

  it('其余按「一名生物」（触碰与指定距离的单体法术占绝大多数）', () => {
    const plain: Spell = { ...fireBolt(), targeting: undefined, area: undefined };
    expect(targetingOf(plain)).toBe('creature');
    const touch: Spell = { ...plain, range: { kind: 'touch', text: '触碰' } };
    expect(targetingOf(touch)).toBe('creature');
  });
});

/**
 * 施法目标侧（M25 / P1-6）。
 *
 * 这组用例的价值在于**它是界面唯一的目标判据**：界面上没有别的办法指定目标
 * （不能手输令牌 id、不能点棋子当目标），所以「没列出来」= 「施不了」——
 * 判错一侧就是**把法术拦死**，不是「少列一个」。因此这里既要钉住数据派生的通例，
 * 也要逐条钉住那 6 条**抽取噪声的显式覆盖**。
 */
describe('施法目标侧 castTargetSideOf（M25 / P1-6）', () => {
  /** 按数据形状造法术：只填这组判据用得到的字段 */
  const spellLike = (over: Partial<Spell> & { id: string }): Spell => ({ ...fireBolt(), ...over });

  it('治疗与增益 → ally（healing 有值，或 resolution=utility）', () => {
    expect(
      castTargetSideOf(
        spellLike({ id: 'cure-wounds', level: 1, resolution: 'utility', healing: { expr: '2d8' } }),
      ),
    ).toBe('ally');
    expect(castTargetSideOf(spellLike({ id: 'healing-word', healing: { expr: '2d4' } }))).toBe(
      'ally',
    );
    // 祝福术没有 healing 字段，靠 resolution=utility 判进 ally —— 这正是本次要修的
    expect(castTargetSideOf(spellLike({ id: 'bless', resolution: 'utility' }))).toBe('ally');
    expect(castTargetSideOf(spellLike({ id: 'heroism', resolution: 'utility' }))).toBe('ally');
    expect(castTargetSideOf(spellLike({ id: 'mage-armor', resolution: 'utility' }))).toBe('ally');
  });

  it('伤害与控制 → enemy（attack / save / auto，含无伤害的 debuff）', () => {
    expect(castTargetSideOf(spellLike({ id: 'guiding-bolt', resolution: 'attack' }))).toBe('enemy');
    expect(
      castTargetSideOf(
        spellLike({
          id: 'fireball',
          resolution: 'save',
          damage: { expr: '8d6', type: 'fire' },
          area: { shape: 'sphere', ft: 20, originIncluded: true },
        }),
      ),
    ).toBe('enemy');
    expect(castTargetSideOf(spellLike({ id: 'magic-missile', resolution: 'auto' }))).toBe('enemy');
    // 无伤害的 debuff（灾祸术）也是 enemy —— 数据里它没有 damage 字段
    const bane = spellLike({ id: 'bane', resolution: 'save', damage: undefined });
    expect(bane.damage).toBeUndefined();
    expect(castTargetSideOf(bane)).toBe('enemy');
  });

  it('targeting=self → self（不需要挑目标）', () => {
    expect(
      castTargetSideOf(spellLike({ id: 'shield', resolution: 'utility', targeting: 'self' })),
    ).toBe('self');
    // 自身增益/自身伤害（至圣斩）都不该出现目标下拉
    expect(
      castTargetSideOf(spellLike({ id: 'divine-smite', resolution: 'auto', targeting: 'self' })),
    ).toBe('self');
  });

  it('targeting=object → object（目标不是棋子，界面要给解释而不是灰按钮）', () => {
    expect(
      castTargetSideOf(spellLike({ id: 'mending', resolution: 'utility', targeting: 'object' })),
    ).toBe('object');
    expect(
      castTargetSideOf(
        spellLike({ id: 'magic-weapon', resolution: 'utility', targeting: 'object' }),
      ),
    ).toBe('object');
  });

  it('castAllowsDowned：治疗/增益侧要能救倒下的人；伤害侧不打尸体', () => {
    expect(castAllowsDowned(spellLike({ id: 'cure-wounds', healing: { expr: '2d8' } }))).toBe(true);
    expect(castAllowsDowned(spellLike({ id: 'bless', resolution: 'utility' }))).toBe(true);
    expect(castAllowsDowned(spellLike({ id: 'fireball', resolution: 'save' }))).toBe(false);
    expect(castAllowsDowned(spellLike({ id: 'guiding-bolt', resolution: 'attack' }))).toBe(false);
  });

  it('castNeedsTokenTarget：self 之外都要挑目标（object 也算，只是没有可选的棋子）', () => {
    expect(
      castNeedsTokenTarget(spellLike({ id: 'shield', resolution: 'utility', targeting: 'self' })),
    ).toBe(false);
    expect(castNeedsTokenTarget(spellLike({ id: 'bless', resolution: 'utility' }))).toBe(true);
    expect(
      castNeedsTokenTarget(
        spellLike({ id: 'mending', resolution: 'utility', targeting: 'object' }),
      ),
    ).toBe(true);
  });

  /**
   * 6 条抽取噪声：**数据说一套、规则是另一套**。
   *
   * 每条都同时断言「数据长什么样」与「我们判成哪一侧」——这样后来人看到用例就知道
   * 这是有意的覆盖，而不是把数据读错了。
   */
  it('sanctuary（庇护术）：数据是 save，但豁免由**攻击者**掷 → ally', () => {
    const sanctuary = spellLike({ id: 'sanctuary', resolution: 'save', targeting: 'creature' });
    expect(sanctuary.resolution).toBe('save'); // 数据确实像敌对
    expect(castTargetSideOf(sanctuary)).toBe('ally');
    expect(castAllowsDowned(sanctuary)).toBe(true);
  });

  it('seeming（伪装术）：数据是 save|creatures，实际伪装盟友 → ally', () => {
    const seeming = spellLike({ id: 'seeming', resolution: 'save', targeting: 'creatures' });
    expect(seeming.resolution).toBe('save');
    expect(castTargetSideOf(seeming)).toBe('ally');
  });

  it('calm-emotions（安定心神）：数据是 save|point，实际安抚盟友 → ally', () => {
    const calm = spellLike({ id: 'calm-emotions', resolution: 'save', targeting: 'point' });
    expect(calm.resolution).toBe('save');
    expect(castTargetSideOf(calm)).toBe('ally');
  });

  it('maze（迷宫术）：数据是 utility|creature，实际放逐一个生物 → enemy', () => {
    const maze = spellLike({ id: 'maze', resolution: 'utility', targeting: 'creature' });
    expect(maze.resolution).toBe('utility'); // 按通例会被判成 ally
    expect(castTargetSideOf(maze)).toBe('enemy');
    expect(castAllowsDowned(maze)).toBe(false);
  });

  it('awaken（启智术）：目标是 GM 侧的野兽/植物（本仓里就是 mon: 令牌）→ enemy', () => {
    const awaken = spellLike({ id: 'awaken', resolution: 'utility', targeting: 'creature' });
    expect(awaken.resolution).toBe('utility');
    expect(castTargetSideOf(awaken)).toBe('enemy');
  });

  it('animate-dead（活化死尸）：目标是**尸体** = 倒下的棋子 → enemy 侧 + 允许倒下', () => {
    const animate = spellLike({ id: 'animate-dead', resolution: 'utility', targeting: 'creature' });
    expect(animate.resolution).toBe('utility');
    expect(castTargetSideOf(animate)).toBe('enemy');
    // 与其它伤害类相反：它**要**倒下的棋子（尸体）
    expect(castAllowsDowned(animate)).toBe(true);
  });

  it('覆盖表只覆盖这 6 条（多一条就是无意中改了别的法术的判据）', () => {
    expect(Object.keys(CAST_TARGET_OVERRIDES).sort()).toEqual([
      'animate-dead',
      'awaken',
      'calm-emotions',
      'maze',
      'sanctuary',
      'seeming',
    ]);
  });
});

describe('法术位记账', () => {
  it('戏法与仪式不耗位', () => {
    expect(spellSlotLevelFor(fireBolt())).toBe(0);
    const ritualSpell: Spell = {
      ...fireBolt(),
      level: 1,
      ritual: true,
      resolution: 'utility',
    };
    expect(spellSlotLevelFor(ritualSpell)).toBe(1);
    expect(spellSlotLevelFor(ritualSpell, true)).toBe(0);
    // 没有仪式版的法术，useRitual 传 true 也照常耗位（canCastAtLevel 会先拒）
    const noRitual: Spell = { ...fireBolt(), level: 1, ritual: false };
    expect(spellSlotLevelFor(noRitual, true)).toBe(1);
  });

  it('资源名约定与既有 StateBoardPc.resources 一致', () => {
    expect(SPELL_SLOT_RESOURCE_NAMES[1]).toBe('一环法术位');
    expect(SPELL_SLOT_RESOURCE_NAMES[9]).toBe('九环法术位');
    // 戏法不耗位，不该有「零环法术位」这种资源名
    expect(SPELL_SLOT_RESOURCE_NAMES[0]).toBeUndefined();
  });
});

describe('canCastAtLevel', () => {
  const level1: Spell = { ...fireBolt(), level: 1, resolution: 'utility', ritual: false };

  it('戏法任意环阶都能施（本来就不耗位）', () => {
    expect(canCastAtLevel(fireBolt(), 0).ok).toBe(true);
    expect(canCastAtLevel(fireBolt(), 9).ok).toBe(true);
  });

  it('不能用低环位施展高环法术', () => {
    const r = canCastAtLevel(level1, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('一环法术');
  });

  it('用更高环位施展合法（升环）', () => {
    expect(canCastAtLevel(level1, 1).ok).toBe(true);
    expect(canCastAtLevel(level1, 5).ok).toBe(true);
  });

  it('仪式：没有仪式版的法术不能走仪式', () => {
    const r = canCastAtLevel(level1, 1, true);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('仪式');
  });

  it('仪式：有仪式版则合法且不耗位', () => {
    const ritual: Spell = { ...level1, ritual: true };
    expect(canCastAtLevel(ritual, 1, true).ok).toBe(true);
  });

  it('超过九环直接拒', () => {
    const r = canCastAtLevel(level1, 10);
    expect(r.ok).toBe(false);
  });
});
