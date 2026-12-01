import { describe, expect, it } from 'vitest';
import {
  ACTION_KINDS,
  COMBAT_SURPRISE_SIDES,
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
  formatCombatEnd,
  formatEncounterAssessment,
  formatInitiativeEntries,
  formatMobResult,
  INCAPACITATED_HINT,
  isIncapacitated,
  mobResolveRequest,
  parseMonsterDrafts,
  parsePartyLevels,
  SURPRISE_OPTIONS,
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
  it('满资源时动作栏按钮全部可用（排除了 2 个有专属入口/纯陷阱的项）', () => {
    const list = actionButtons(emptyTurnSlots());
    // 刻意不在动作栏的两种：
    // - `cast-bonus`（附赠动作施法）走 combat:cast（要选法术/环阶/目标）；
    // - `attack`（攻击）走 combat:attack（要选目标、由服务端掷骰）——动作栏里那个只扣动作不掷骰，
    //   是纯陷阱（2026-11-01 Lead 实测白烧一次动作）。
    expect(list).toHaveLength(ACTION_KINDS.length - 2);
    expect(list.some((b) => b.kind === 'cast-bonus')).toBe(false);
    expect(list.every((b) => b.enabled)).toBe(true);
    expect(list.every((b) => b.hint === '')).toBe(true);
  });

  it('附赠动作施法不出现在动作按钮里（它有自己的入口）', () => {
    const list = actionButtons(emptyTurnSlots());
    expect(list.map((b) => b.kind)).not.toContain('cast-bonus');
    // 但动作表里确实有这一项（服务端按它扣附赠动作槽）
    expect(ACTION_KINDS).toContain('cast-bonus');
  });

  it('攻击不出现在动作栏（攻击唯一入口是右侧攻击面板，防同名按钮白烧动作）', () => {
    const list = actionButtons(emptyTurnSlots());
    expect(list.map((b) => b.kind)).not.toContain('attack');
    // 动作表里仍有 attack（服务端 spendTokenAction 认识它），只是不该给按钮
    expect(ACTION_KINDS).toContain('attack');
  });

  it('动作已用：动作类按钮全部不可用，并给出原因', () => {
    const slots: TurnSlots = { ...emptyTurnSlots(), actionUsed: true };
    const list = actionButtons(slots);
    const dash = list.find((b) => b.kind === 'dash');
    expect(dash?.enabled).toBe(false);
    expect(dash?.hint).toBe('本回合动作已用完');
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

// ---- 遭遇开始/结束与先攻（M23 / T-M23-06c）----

describe('SURPRISE_OPTIONS', () => {
  it('三档突袭与 shared 枚举一一对应', () => {
    expect(SURPRISE_OPTIONS.map((o) => o.side)).toEqual([...COMBAT_SURPRISE_SIDES]);
    expect(SURPRISE_OPTIONS).toHaveLength(3);
  });

  it('每档都有可读中文名', () => {
    expect(SURPRISE_OPTIONS[0]).toEqual({ side: 'none', label: '无突袭' });
    expect(SURPRISE_OPTIONS[1]?.label).toContain('PC');
    expect(SURPRISE_OPTIONS[2]?.label).toContain('怪物');
  });
});

describe('formatInitiativeEntries', () => {
  it('按给定顺序编号成多行文本（服务端已降序，前端不重排）', () => {
    const text = formatInitiativeEntries([
      { ref: 'pc:m1', label: '阿尔德里克', roll: 18 },
      { ref: 'mon:g1', label: '地精', roll: 12 },
      { ref: 'mon:g2', label: '地精', roll: 7 },
    ]);
    expect(text).toBe('1. 阿尔德里克 18\n2. 地精 12\n3. 地精 7');
  });

  it('单条也编号', () => {
    expect(formatInitiativeEntries([{ ref: 'pc:m1', label: '莉亚', roll: 3 }])).toBe('1. 莉亚 3');
  });

  it('空数组给提示（场上没有可掷先攻的参战者）', () => {
    expect(formatInitiativeEntries([])).toBe('场上没有可掷先攻的参战者');
  });

  it('null/undefined（没回包）也走空名单提示，不崩', () => {
    expect(formatInitiativeEntries(null)).toBe('场上没有可掷先攻的参战者');
    expect(formatInitiativeEntries(undefined)).toBe('场上没有可掷先攻的参战者');
  });

  it('负数/零先攻照样显示（不替服务端过滤）', () => {
    expect(formatInitiativeEntries([{ ref: 'mon:x', label: '僵尸', roll: -1 }])).toBe('1. 僵尸 -1');
  });
});

describe('formatCombatEnd', () => {
  it('已发放：总额 + 每人 + 人数（人数取 awarded.length）', () => {
    expect(
      formatCombatEnd({ ok: true, totalXp: 50, perPc: 50, awarded: ['m1'], skipped: [] }),
    ).toBe('共 50 XP，每人 50（已发放给 1 人）');
    expect(
      formatCombatEnd({ ok: true, totalXp: 120, perPc: 30, awarded: ['m1', 'm2', 'm3'] }),
    ).toBe('共 120 XP，每人 30（已发放给 3 人）');
  });

  it('未发放（awardXp=false）：只报总额', () => {
    expect(formatCombatEnd({ ok: true, totalXp: 50, perPc: 50, awarded: [], skipped: [] })).toBe(
      '共 50 XP（未发放）',
    );
    expect(formatCombatEnd({ ok: true, totalXp: 0, perPc: 0 })).toBe('共 0 XP（未发放）');
  });

  it('有 skipped 时附注几只没计入', () => {
    expect(
      formatCombatEnd({
        ok: true,
        totalXp: 200,
        perPc: 100,
        awarded: ['m1', 'm2'],
        skipped: ['史莱姆（无 CR）', '巨魔（CR ???）'],
      }),
    ).toBe('共 200 XP，每人 100（已发放给 2 人）；2 只缺 CR 未计入');
  });

  it('未发放且有 skipped：两个附注同时出现', () => {
    expect(formatCombatEnd({ ok: true, totalXp: 10, perPc: 0, skipped: ['老鼠（无 CR）'] })).toBe(
      '共 10 XP（未发放）；1 只缺 CR 未计入',
    );
  });

  it('失败：直接显示服务端 message（例如还有活怪）', () => {
    expect(
      formatCombatEnd({ ok: false, message: '还有 2 只怪物存活（地精、地精），不能结束遭遇' }),
    ).toBe('还有 2 只怪物存活（地精、地精），不能结束遭遇');
  });

  it('失败但没 message：给兜底文案', () => {
    expect(formatCombatEnd({ ok: false })).toBe('结束遭遇失败');
  });

  it('没有回包：给可读提示，不崩', () => {
    expect(formatCombatEnd(null)).toBe('结束遭遇未返回结果');
    expect(formatCombatEnd(undefined)).toBe('结束遭遇未返回结果');
  });
});
