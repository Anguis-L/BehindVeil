import { describe, expect, it } from 'vitest';
import {
  ACTION_KINDS,
  ENCOUNTER_DIFFICULTY_LABELS,
  emptyTurnSlots,
  type EncounterAssessment,
  type MobResolveResult,
  type TurnSlots,
} from '@behindveil/shared';
import {
  actionButtons,
  assessEncounterRequest,
  deathSaveSummary,
  fetchEncounterAssessment,
  fetchMobResolve,
  formatEncounterAssessment,
  formatMobResult,
  INCAPACITATED_HINT,
  isIncapacitated,
  mobResolveRequest,
  parseMonsterDrafts,
  parsePartyLevels,
  turnStatusRows,
} from './combat-tools.js';

/**
 * 战斗工具数据层（M19 续作前端）。
 *
 * 这层决定「界面给不给点、点下去发什么、回来的数字怎么排版」——
 * 错了要么玩家点不动按钮，要么界面显示的数字与服务端不一致，
 * 所以每条分支都钉住。
 */

describe('actionButtons', () => {
  it('满资源时全部动作可用（14 项标准动作）', () => {
    const list = actionButtons(emptyTurnSlots());
    expect(list).toHaveLength(ACTION_KINDS.length);
    expect(list.every((b) => b.enabled)).toBe(true);
    expect(list.every((b) => b.hint === '')).toBe(true);
  });

  it('动作已用：动作类按钮全部不可用，并给出原因', () => {
    const slots: TurnSlots = { ...emptyTurnSlots(), actionUsed: true };
    const list = actionButtons(slots);
    const attack = list.find((b) => b.kind === 'attack');
    expect(attack?.enabled).toBe(false);
    expect(attack?.hint).toBe('本回合动作已用完');
  });

  it('失能时全部不可用（哪怕资源槽是满的）', () => {
    const list = actionButtons(emptyTurnSlots(), { incapacitated: true });
    expect(list.every((b) => b.enabled === false)).toBe(true);
    expect(list.every((b) => b.hint === INCAPACITATED_HINT)).toBe(true);
  });

  it('资源槽未追踪（undefined）时不拦人：全部可用', () => {
    const list = actionButtons(undefined);
    expect(list.every((b) => b.enabled)).toBe(true);
  });

  it('按钮带标签与效果要点（文案取自共享契约，不另写一套）', () => {
    const list = actionButtons(emptyTurnSlots());
    const dash = list.find((b) => b.kind === 'dash');
    expect(dash?.label).toBe('疾走');
    expect(dash?.effect).toContain('移动力');
  });
});

describe('isIncapacitated', () => {
  it('失能及其派生状态都算（麻痹/震慑/石化/昏迷）', () => {
    for (const id of [
      'incapacitated',
      'paralyzed',
      'stunned',
      'petrified',
      'unconscious',
    ] as const) {
      expect(isIncapacitated([{ id }])).toBe(true);
    }
  });

  it('没有 id 的自由文本状态不算，空/未定义返回 false', () => {
    expect(isIncapacitated([{ label: '浑身是血' }])).toBe(false);
    expect(isIncapacitated([{ id: 'prone' }])).toBe(false);
    expect(isIncapacitated([])).toBe(false);
    expect(isIncapacitated(undefined)).toBe(false);
  });
});

describe('turnStatusRows', () => {
  it('未追踪资源槽时返回空（界面不渲染这一段）', () => {
    expect(turnStatusRows(undefined)).toEqual([]);
  });

  it('满资源时三项都是可用', () => {
    const rows = turnStatusRows(emptyTurnSlots());
    expect(rows.map((r) => r.label)).toEqual(['动作', '附赠动作', '反应']);
    expect(rows.every((r) => r.value === '可用')).toBe(true);
  });

  it('已用项标成 used，疾走/撤离/回避各自追加一行', () => {
    const rows = turnStatusRows({
      ...emptyTurnSlots(),
      actionUsed: true,
      dashBonusFt: 30,
      disengaged: true,
      dodging: true,
    });
    expect(rows.find((r) => r.label === '动作')?.tone).toBe('used');
    expect(rows.find((r) => r.label === '疾走加成')?.value).toBe('30 尺');
    expect(rows.some((r) => r.label === '撤离')).toBe(true);
    expect(rows.some((r) => r.label === '回避')).toBe(true);
  });
});

describe('deathSaveSummary', () => {
  it('非 5e 卡或没有记录时返回 null（界面不显示）', () => {
    expect(deathSaveSummary(null)).toBeNull();
    expect(deathSaveSummary({ rulebook: 'coc7' })).toBeNull();
    expect(deathSaveSummary({ rulebook: 'dnd5e' })).toBeNull();
  });

  it('计数转成三个方块，并给出一句话状态', () => {
    const s = deathSaveSummary({
      rulebook: 'dnd5e',
      deathSaves: { successes: 2, failures: 1, stable: false, dead: false },
    });
    expect(s?.successPips).toEqual([true, true, false]);
    expect(s?.failurePips).toEqual([true, false, false]);
    expect(s?.status).toBe('濒死：成功 2 / 失败 1');
    expect(s?.tone).toBe('warn');
  });

  it('零计数时提示还没掷过', () => {
    const s = deathSaveSummary({
      rulebook: 'dnd5e',
      deathSaves: { successes: 0, failures: 0, stable: false, dead: false },
    });
    expect(s?.status).toBe('濒死：尚未掷死亡豁免');
  });

  it('稳定与死亡各有专属文案与色调', () => {
    const stable = deathSaveSummary({
      rulebook: 'dnd5e',
      deathSaves: { successes: 3, failures: 0, stable: true, dead: false },
    });
    expect(stable?.status).toContain('伤势稳定');
    expect(stable?.tone).toBe('good');

    const dead = deathSaveSummary({
      rulebook: 'dnd5e',
      deathSaves: { successes: 1, failures: 3, stable: false, dead: true },
    });
    expect(dead?.status).toBe('已死亡');
    expect(dead?.tone).toBe('bad');
  });

  it('计数越界被钳到 0..3（坏数据不炸界面）', () => {
    const s = deathSaveSummary({
      rulebook: 'dnd5e',
      deathSaves: { successes: 9, failures: -2, stable: false, dead: false },
    });
    expect(s?.successes).toBe(3);
    expect(s?.failures).toBe(0);
    expect(s?.successPips).toEqual([true, true, true]);
  });
});

describe('parsePartyLevels / parseMonsterDrafts', () => {
  it('逗号/斜杠/空白分隔都能解析，重复等级保留', () => {
    expect(parsePartyLevels('3, 3、2/1 4')).toEqual([3, 3, 2, 1, 4]);
  });

  it('非法项丢弃，越界钳到 1..20', () => {
    expect(parsePartyLevels('abc, 0, 99')).toEqual([1, 20]);
    expect(parsePartyLevels('')).toEqual([]);
  });

  it('空 CR 行跳过（那是还没填的输入框），填错的原样发给服务端', () => {
    const rows = parseMonsterDrafts([
      { cr: '', count: '2', name: '' },
      { cr: '1/2', count: '3', name: '地精' },
      { cr: 'abc', count: '1', name: '' },
    ]);
    expect(rows).toEqual([
      { cr: '1/2', count: 3, name: '地精' },
      { cr: 'abc', count: 1 },
    ]);
  });

  it('数量非法时兜底为 1，超界钳到 50', () => {
    const rows = parseMonsterDrafts([
      { cr: '1', count: 'x', name: '' },
      { cr: '1', count: '999', name: '' },
    ]);
    expect(rows.map((r) => r.count)).toEqual([1, 50]);
  });
});

describe('assessEncounterRequest / mobResolveRequest', () => {
  it('遭遇请求体把等级与怪物行原样拼好', () => {
    const body = assessEncounterRequest(
      [3, 3, 3],
      'moderate',
      parseMonsterDrafts([{ cr: '1', count: '3', name: '兽人' }]),
    );
    expect(body).toEqual({
      partyLevels: [3, 3, 3],
      difficulty: 'moderate',
      monsters: [{ cr: '1', count: 3, name: '兽人' }],
    });
  });

  it('遭遇请求体把等级钳到 1..20，最多 8 人', () => {
    const body = assessEncounterRequest([0, 99, 5, 5, 5, 5, 5, 5, 5, 5], 'low', []);
    expect(body.partyLevels).toEqual([1, 20, 5, 5, 5, 5, 5, 5]);
  });

  it('怪群请求体：没填伤害式就不带这个字段（不是空串）', () => {
    expect(mobResolveRequest({ target: 18, bonus: 4, count: 8 })).toEqual({
      target: 18,
      bonus: 4,
      count: 8,
      mode: 'normal',
    });
    expect(mobResolveRequest({ target: 18, bonus: 4, count: 8, damageExpr: '  ' })).toEqual({
      target: 18,
      bonus: 4,
      count: 8,
      mode: 'normal',
    });
  });

  it('怪群请求体带模式与伤害式', () => {
    expect(
      mobResolveRequest({
        target: 15,
        bonus: 2,
        count: 10,
        mode: 'advantage',
        damageExpr: '1d6+2',
      }),
    ).toEqual({ target: 15, bonus: 2, count: 10, mode: 'advantage', damageExpr: '1d6+2' });
  });
});

const ASSESSMENT: EncounterAssessment = {
  budget: 1125,
  spent: 900,
  remaining: 225,
  ratio: 0.8,
  actualDifficulty: 'moderate',
  overBudget: false,
  unknownCrs: [],
  notes: [],
};

describe('formatEncounterAssessment', () => {
  it('三行读数：预算/花费/结余、使用率、实际难度', () => {
    const lines = formatEncounterAssessment(ASSESSMENT);
    expect(lines[0]).toBe('预算 1125 XP · 已花 900 XP · 结余 225 XP');
    expect(lines[1]).toBe('预算使用 80%');
    expect(lines[2]).toBe(`实际难度：${ENCOUNTER_DIFFICULTY_LABELS.moderate}`);
  });

  it('超预算与实际难度一起标出来', () => {
    const lines = formatEncounterAssessment({
      ...ASSESSMENT,
      spent: 1500,
      remaining: -375,
      overBudget: true,
      actualDifficulty: 'high',
    });
    expect(lines[2]).toBe('实际难度：高难度（超出预算）');
  });

  it('预算为 0（ratio null）时不编造使用率', () => {
    const lines = formatEncounterAssessment({ ...ASSESSMENT, budget: 0, ratio: null });
    expect(lines.some((l) => l.includes('预算使用'))).toBe(false);
  });

  it('无法识别的 CR 与 notes 逐条落到行里', () => {
    const lines = formatEncounterAssessment({
      ...ASSESSMENT,
      unknownCrs: ['abc'],
      notes: ['生物数超过角色数的两倍'],
    });
    expect(lines).toContain('无法识别的挑战等级：abc');
    expect(lines).toContain('生物数超过角色数的两倍');
  });
});

const MOB: MobResolveResult = {
  requiredRoll: 14,
  row: 14,
  successes: 1,
  count: 8,
  rate: 0.35,
  estimatedDamage: 6,
  note: '8 只地精（+4）打 AC18：需要 14，命中 1/8',
};

describe('formatMobResult', () => {
  it('所需骰值 + 命中数 + 预计伤害 + 服务端说明', () => {
    const lines = formatMobResult(MOB);
    expect(lines[0]).toBe('需要骰值 14（结算表第 14 行）');
    expect(lines[1]).toBe('命中 1/8（约 35%）');
    expect(lines[2]).toBe('预计伤害 6 点');
    expect(lines[3]).toBe(MOB.note);
  });

  it('劣势无对应行时说明按不命中处理', () => {
    const lines = formatMobResult({ ...MOB, row: null, successes: 0, rate: 0 });
    expect(lines[0]).toContain('按不命中处理');
  });

  it('没有伤害式时不显示预计伤害', () => {
    const lines = formatMobResult({ ...MOB, estimatedDamage: null });
    expect(lines.some((l) => l.includes('预计伤害'))).toBe(false);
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

  it('遭遇评估：POST 正确 URL，body 就是请求体，带管理令牌头', async () => {
    let seen: { url: string; body: string; headers: Record<string, string> } | null = null;
    const impl = (async (url: string, init: RequestInit) => {
      seen = {
        url: String(url),
        body: String(init.body),
        headers: (init.headers ?? {}) as Record<string, string>,
      };
      return new Response(JSON.stringify(ASSESSMENT), { status: 200 });
    }) as unknown as typeof fetch;

    const body = assessEncounterRequest([3, 3, 3], 'moderate', [{ cr: '1', count: 3 }]);
    const res = await fetchEncounterAssessment(body, { adminToken: 'tok', fetchImpl: impl });
    expect(res.ok).toBe(true);
    expect(seen!.url).toBe('/combat/encounter/assess');
    expect(JSON.parse(seen!.body)).toEqual(body);
    expect(seen!.headers['X-Admin-Token']).toBe('tok');
  });

  it('怪群结算：POST 正确 URL，无令牌时不带 X-Admin-Token', async () => {
    let seen: { url: string; headers: Record<string, string> } | null = null;
    const impl = (async (url: string, init: RequestInit) => {
      seen = { url: String(url), headers: (init.headers ?? {}) as Record<string, string> };
      return new Response(JSON.stringify(MOB), { status: 200 });
    }) as unknown as typeof fetch;

    const res = await fetchMobResolve(
      mobResolveRequest({ target: 18, bonus: 4, count: 8, damageExpr: '1d6' }),
      { adminToken: '', fetchImpl: impl },
    );
    expect(res.ok).toBe(true);
    expect(seen!.url).toBe('/combat/mob/resolve');
    expect(seen!.headers['X-Admin-Token']).toBeUndefined();
  });

  it('服务端 400 时把校验消息透出（不吞错）', async () => {
    const res = await fetchEncounterAssessment(
      { partyLevels: [1], difficulty: 'low', monsters: [] },
      {
        adminToken: '',
        fetchImpl: fakeFetch({ code: 'E-VALID-01', message: 'partyLevels 至少 1 项' }, 400),
      },
    );
    expect(res.ok).toBe(false);
    expect(res.message).toBe('partyLevels 至少 1 项');
  });

  it('非 JSON 错误体时给状态码文案', async () => {
    const res = await fetchMobResolve(
      { target: 18, bonus: 4, count: 8, mode: 'normal' },
      { adminToken: '', fetchImpl: fakeFetch('boom', 500) },
    );
    expect(res.ok).toBe(false);
    expect(res.message).toContain('500');
  });

  it('网络异常转成人话', async () => {
    const impl = (async () => {
      throw new Error('Failed to fetch');
    }) as unknown as typeof fetch;
    const res = await fetchMobResolve(
      { target: 18, bonus: 4, count: 8, mode: 'normal' },
      { adminToken: '', fetchImpl: impl },
    );
    expect(res.ok).toBe(false);
    expect(res.message).toBe('Failed to fetch');
  });
});
