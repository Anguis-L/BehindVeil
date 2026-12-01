import { describe, expect, it } from 'vitest';
import type { CombatAdvice, LevelUpAdvice } from '@behindveil/shared';
import {
  abilitiesOf,
  adviseSubjectsOf,
  CLASS_LABELS,
  combatRows,
  dangerLabel,
  fetchCombatAdvice,
  fetchLevelUpAdvice,
  kindLabel,
  levelUpPc,
  levelUpRows,
  priorityBadge,
} from './dnd2024.js';

/**
 * 规则辅助面板的数据层（M16 前端）。
 *
 * 这层决定「界面上显示什么、按什么顺序、空的时候说什么」——错了玩家会
 * 看到误导性建议或一片空白，所以逐条验证。
 */

const BOARD = {
  pcs: {
    m1: {
      sheet: {
        rulebook: 'dnd5e',
        playerName: '阿尔德里克',
        classId: 'fighter',
        level: 3,
        abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
      },
    },
    m2: {
      sheet: {
        rulebook: 'dnd5e',
        playerName: '莉亚',
        classId: 'wizard',
        level: 2,
        // 缺 abilities：面板要能兜底
      },
    },
    m3: {
      sheet: { rulebook: 'dnd5e', playerName: '旧卡战士' },
    },
    m4: {
      sheet: { rulebook: 'coc7', playerName: '调查员' },
    },
  },
};

describe('adviseSubjectsOf', () => {
  it('只收 5e 且带 classId 的角色', () => {
    const list = adviseSubjectsOf(BOARD);
    expect(list.map((s) => s.name)).toEqual(['阿尔德里克', '莉亚']);
  });

  it('标签含职业中文名与等级', () => {
    const list = adviseSubjectsOf(BOARD);
    const fighter = list.find((s) => s.key === 'm1');
    expect(fighter?.label).toBe('阿尔德里克 · 战士 3 级');
  });

  it('空状态板返回空数组', () => {
    expect(adviseSubjectsOf(null)).toEqual([]);
    expect(adviseSubjectsOf({})).toEqual([]);
  });

  it('等级越界被钳到 1..20', () => {
    const list = adviseSubjectsOf({
      pcs: { x: { sheet: { rulebook: 'dnd5e', playerName: 'X', classId: 'bard', level: 99 } } },
    });
    expect(list[0]?.level).toBe(20);
  });
});

describe('CLASS_LABELS', () => {
  it('六个职业都有中文名', () => {
    for (const id of ['fighter', 'bard', 'wizard', 'sorcerer', 'druid', 'paladin']) {
      expect(CLASS_LABELS[id]).toBeTruthy();
    }
  });
});

describe('priorityBadge / kindLabel', () => {
  it('优先级映射', () => {
    expect(priorityBadge('high')).toEqual({ text: '优先', tone: 'strong' });
    expect(priorityBadge('normal').text).toBe('推荐');
    expect(priorityBadge('low').tone).toBe('muted');
  });

  it('类别映射为中文', () => {
    expect(kindLabel('ability')).toBe('属性');
    expect(kindLabel('feat')).toBe('专长');
    expect(kindLabel('feature')).toBe('特性');
    expect(kindLabel('spell')).toBe('法术');
  });
});

const ADVICE: LevelUpAdvice = {
  plan: {
    classId: 'fighter',
    fromLevel: 3,
    toLevel: 4,
    xpNeeded: 2700,
    pb: 2,
    features: ['属性值提升'],
    fixedHpGain: 6,
    recommendedHpGain: 8,
    grantsAbilityScoreIncrease: true,
  },
  abilitySuggestions: [
    {
      ability: 'str',
      label: '力量',
      current: 16,
      target: 18,
      primary: true,
      reason: '主属性决定命中',
    },
    {
      ability: 'con',
      label: '体质',
      current: 14,
      target: 16,
      primary: false,
      reason: '体质影响生命值',
    },
  ],
  suggestions: [
    {
      kind: 'spell',
      title: '法术：护盾术',
      reason: '防护系最直接的价值是少挨伤害',
      priority: 'low',
    },
    { kind: 'feature', title: '属性值提升', reason: '优先推偶数档', priority: 'high' },
  ],
  headline: '升到 4 级：建议 +2 力量',
};

describe('levelUpRows', () => {
  it('属性行显示数值变化并标出主属性', () => {
    const v = levelUpRows(ADVICE);
    expect(v.abilityRows[0]?.title).toBe('力量：16 → 18');
    expect(v.abilityRows[0]?.badge).toBe('主属性');
    expect(v.abilityRows[1]?.badge).toBe('补强');
  });

  it('其它建议按优先级排序（high 在前）', () => {
    const v = levelUpRows(ADVICE);
    expect(v.otherRows[0]?.title).toBe('属性值提升');
    expect(v.otherRows[0]?.badge).toContain('优先');
    expect(v.otherRows[1]?.badge).toContain('可选');
  });

  it('派生数值四项齐全', () => {
    const v = levelUpRows(ADVICE);
    expect(v.derived.map((d) => d.label)).toEqual(['升到', '所需 XP', '熟练加值', '生命值']);
    expect(v.derived[0]?.value).toBe('4 级');
    expect(v.derived[3]?.value).toBe('+8');
  });

  it('没有任何建议时 empty=true（界面据此显示「已满/无需选择」）', () => {
    const v = levelUpRows({
      ...ADVICE,
      abilitySuggestions: [],
      suggestions: [],
    });
    expect(v.empty).toBe(true);
  });

  it('每条都带理由（空理由等于没建议）', () => {
    const v = levelUpRows(ADVICE);
    for (const row of [...v.abilityRows, ...v.otherRows]) {
      expect(row.reason.length).toBeGreaterThan(4);
    }
  });
});

describe('dangerLabel', () => {
  it('四档都有中文与色调', () => {
    expect(dangerLabel('safe')).toEqual({ text: '安全', tone: 'good' });
    expect(dangerLabel('cautious').tone).toBe('warn');
    expect(dangerLabel('dangerous').text).toBe('吃紧');
    expect(dangerLabel('critical')).toEqual({ text: '危险', tone: 'bad' });
  });
});

const COMBAT: CombatAdvice = {
  assessment: {
    hpRatio: 0.43,
    danger: 'dangerous',
    odds: '1 名队友 vs 3 个敌人',
    focusTarget: 'goblin-2',
  },
  suggestions: [
    { slot: 'move', title: '别站进包围圈', reason: '三人围住会吃借机', priority: 'normal' },
    { slot: 'bonus', title: '用附赠动作回血', reason: '先把命保住', priority: 'high' },
  ],
  headline: '吃紧：先保命再还手',
};

describe('combatRows', () => {
  it('排序后 high 在前，并标出动作类型', () => {
    const v = combatRows(COMBAT);
    expect(v.rows[0]?.title).toBe('用附赠动作回血');
    expect(v.rows[0]?.badge).toContain('附赠');
    expect(v.rows[1]?.badge).toContain('移动');
  });

  it('统计里生命值按百分比取整', () => {
    const v = combatRows(COMBAT);
    expect(v.stats.find((s) => s.label === '生命值')?.value).toBe('43%');
  });

  it('危险度与目标透出', () => {
    const v = combatRows(COMBAT);
    expect(v.danger.text).toBe('吃紧');
    expect(v.focusName).toBe('goblin-2');
  });
});

describe('abilitiesOf', () => {
  it('正常取六维', () => {
    expect(abilitiesOf(BOARD, 'm1')).toEqual({
      str: 16,
      dex: 12,
      con: 14,
      int: 10,
      wis: 13,
      cha: 8,
    });
  });

  it('缺 abilities 时全部兜底为 10（否则接口会 400）', () => {
    expect(abilitiesOf(BOARD, 'm2').str).toBe(10);
  });

  it('未知 key 也返回完整六项', () => {
    expect(Object.keys(abilitiesOf(BOARD, 'nobody'))).toHaveLength(6);
  });
});

describe('HTTP 调用', () => {
  function fakeFetch(payload: unknown, status = 200): typeof fetch {
    return (async () =>
      new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;
  }

  it('升级建议：POST 正确 URL 与 body', async () => {
    let seen: { url: string; body: string } | null = null;
    const impl = (async (url: string, init: RequestInit) => {
      seen = { url: String(url), body: String(init.body) };
      return new Response(JSON.stringify(ADVICE), { status: 200 });
    }) as unknown as typeof fetch;

    const res = await fetchLevelUpAdvice(
      { classId: 'fighter', level: 3, abilities: { str: 16 } },
      { adminToken: 'tok', fetchImpl: impl },
    );
    expect(res.ok).toBe(true);
    expect(seen!.url).toBe('/dnd2024/level-up/advice');
    expect(JSON.parse(seen!.body)).toMatchObject({
      build: { classId: 'fighter', level: 3 },
    });
  });

  it('战斗建议：URL 带 roomId，body 带 pcKey', async () => {
    let seen: string | null = null;
    const impl = (async (url: string) => {
      seen = String(url);
      return new Response(JSON.stringify(COMBAT), { status: 200 });
    }) as unknown as typeof fetch;
    const res = await fetchCombatAdvice('room-1', 'm1', { adminToken: '', fetchImpl: impl });
    expect(res.ok).toBe(true);
    expect(seen).toBe('/rooms/room-1/combat/advice');
  });

  it('服务端错误时把 message 透出（不吞错）', async () => {
    const res = await fetchCombatAdvice('r', 'm1', {
      adminToken: '',
      fetchImpl: fakeFetch({ code: 'E-RULE-01', message: '该成员尚未声明角色' }, 404),
    });
    expect(res.ok).toBe(false);
    expect(res.message).toBe('该成员尚未声明角色');
  });

  it('非 JSON 错误体时给状态码文案', async () => {
    const res = await fetchCombatAdvice('r', 'm1', {
      adminToken: '',
      fetchImpl: fakeFetch('boom', 500),
    });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('500');
  });

  it('网络异常转成人话', async () => {
    const impl = (async () => {
      throw new Error('Failed to fetch');
    }) as unknown as typeof fetch;
    const res = await fetchCombatAdvice('r', 'm1', { adminToken: '', fetchImpl: impl });
    expect(res.ok).toBe(false);
    expect(res.message).toBe('Failed to fetch');
  });

  it('升级写卡：POST 到升级端点，带令牌、空 body，并把服务端摘要透出', async () => {
    let seen: { url: string; token: string | undefined; body: string } | null = null;
    const applied = {
      ok: true,
      memberId: 'm1',
      classId: 'wizard',
      fromLevel: 1,
      toLevel: 2,
      pb: { from: 2, to: 2 },
      hp: { maxFrom: 8, maxTo: 14, current: 14, gained: 6 },
      slots: [{ name: '一环法术位', current: 3, max: 3 }],
      slotsRebuilt: true,
      features: ['学者'],
      summary: '升到 2 级：HP 8→14，熟练 +2→+2，一环法术位 3/3，新特性：学者',
    };
    const impl = (async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      seen = { url: String(url), token: headers['X-Admin-Token'], body: String(init.body) };
      return new Response(JSON.stringify(applied), { status: 200 });
    }) as unknown as typeof fetch;

    const res = await levelUpPc('room-1', 'm1', { adminToken: 'tok', fetchImpl: impl });
    expect(res.ok).toBe(true);
    expect(seen!.url).toBe('/rooms/room-1/pcs/m1/level-up');
    expect(seen!.token).toBe('tok');
    // 客户端只能声明「升谁」，一个数值都不许传
    expect(JSON.parse(seen!.body)).toEqual({});
    expect(res.data?.summary).toContain('升到 2 级');
  });

  it('升级被服务端拒绝时把原因透出（跳级/降级/非 Host）', async () => {
    const res = await levelUpPc('r', 'm1', {
      adminToken: '',
      fetchImpl: fakeFetch({ code: 'E-RULE-01', message: '不能跳级：当前 1 级' }, 400),
    });
    expect(res.ok).toBe(false);
    expect(res.message).toBe('不能跳级：当前 1 级');
  });
});
