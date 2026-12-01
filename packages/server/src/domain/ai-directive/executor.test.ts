import { describe, expect, it } from 'vitest';
import { GenericRuleSchema } from '@behindveil/shared';
import {
  executeCheck,
  executeHp,
  executeResource,
  type AttackContext,
  type CheckExecutorDeps,
  type PcRoster,
} from './executor.js';
import type { CheckDirective } from './schema.js';
import type { RandomSource } from '../dice/random.js';
import { createRuleBook } from '../rulebook/index.js';
import { createStateBoardRoster } from '../stateboard/roster.js';
import type { StateBoard } from '@behindveil/shared';

/**
 * T-M3-03：检定执行器（TDD §5.4）。
 * AI 只传技能名——技能值取自名册、骰式由服务端拼出（TC-FR-05-008 的执行侧根基）；
 * 掷骰与判定走 P 轨道引擎（固定随机源下结果确定，TC-NFR-04-003 可测性）。
 */

/** 固定随机源：int 恒返回 n（1d100 场景即骰值 n） */
const fixed = (n: number): RandomSource => ({ int: () => n });

const rosterOf = (value: number): PcRoster => ({
  skillValue: () => ({ found: true, value, name: '爱丽丝' }),
});

const directive = (over: Partial<CheckDirective> = {}): CheckDirective => ({
  op: 'check',
  target: 'pc:alice',
  skill: '侦查',
  difficulty: 'normal',
  ...over,
});

const deps = (over: Partial<CheckExecutorDeps> = {}): CheckExecutorDeps => ({
  roster: rosterOf(60),
  random: fixed(40),
  ...over,
});

describe('技能值取自名册（防篡改根基）', () => {
  it('骰式由服务端拼出：1d100<=名册值，check.target 即技能值', () => {
    const result = executeCheck(directive(), deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.roll.expr).toBe('1d100<=60');
    expect(result.roll.check).toMatchObject({
      rulebook: 'coc7',
      kind: 'skill',
      target: 60,
      difficulty: 'normal',
    });
    expect(result.pcName).toBe('爱丽丝');
    expect(result.skillValue).toBe(60);
  });

  it('名册值变化直接改变判定目标（指令无法介入数值）', () => {
    const result = executeCheck(directive(), deps({ roster: rosterOf(35) }));
    expect(result.ok && result.roll.expr).toBe('1d100<=35');
  });

  it('原始骰值与总数落盘可复算（审计口径）', () => {
    const result = executeCheck(directive(), deps());
    expect(result.ok && result.roll.rolls).toEqual([[40]]);
    expect(result.ok && result.roll.total).toBe(40);
  });
});

describe('难度档传递（COC7 判定表，P 轨道）', () => {
  it('roll 40 / 技能 60：normal 成功（普通档）', () => {
    const result = executeCheck(directive(), deps());
    expect(result.ok && result.roll.check?.outcome).toBe('success');
    expect(result.ok && result.roll.check?.grade).toBe('normal');
  });

  it('roll 40 / 技能 60：hard 失败（40 > 60/2）', () => {
    const result = executeCheck(directive({ difficulty: 'hard' }), deps());
    expect(result.ok && result.roll.check?.outcome).toBe('fail');
  });

  it('roll 25 / 技能 60：hard 成功（困难档）', () => {
    const result = executeCheck(directive({ difficulty: 'hard' }), deps({ random: fixed(25) }));
    expect(result.ok && result.roll.check).toMatchObject({ outcome: 'success', grade: 'hard' });
  });

  it('roll 1：大成功（criticalMax=1）', () => {
    const result = executeCheck(directive(), deps({ random: fixed(1) }));
    expect(result.ok && result.roll.check?.outcome).toBe('critical');
  });

  it('roll 100 / 技能 60（≥50）：大失败（fumbleHighSkill=100）', () => {
    const result = executeCheck(directive(), deps({ random: fixed(100) }));
    expect(result.ok && result.roll.check?.outcome).toBe('fumble');
  });
});

describe('名册查询失败 → E-AI-01（不计入 R-01 成功）', () => {
  it.each([
    [
      '查无 PC',
      {
        skillValue: () => ({ found: false, reason: 'pc-not-found' }),
      } as PcRoster,
      '查无 PC',
    ],
    [
      '无此技能',
      {
        skillValue: () => ({ found: false, reason: 'skill-not-found' }),
      } as PcRoster,
      '无技能',
    ],
  ])('%s → 拒绝执行且原因可读', (_name, roster, reasonPart) => {
    const result = executeCheck(directive(), deps({ roster }));
    expect(result).toMatchObject({ ok: false, code: 'E-AI-01' });
    if (!result.ok) expect(result.reason).toContain(reasonPart);
  });

  it('失败分支不产出掷骰结果（不掷骰的接口前提）', () => {
    const result = executeCheck(
      directive(),
      deps({ roster: { skillValue: () => ({ found: false, reason: 'pc-not-found' }) } }),
    );
    expect('roll' in result).toBe(false);
  });
});

describe('generic 规则书检定（v3 FR-40：骰型/方向全配置化）', () => {
  const genericBook = createRuleBook('generic', {
    genericRule: GenericRuleSchema.parse({
      dice: '2d6',
      op: '>=',
      kinds: ['check', 'save'],
      grades: [{ name: 'critical', when: 'total>=10' }],
    }),
  });

  it('骰式 = 主骰+名册修正+配置方向+指令 dc；修正为 0 省略、为负带减号', () => {
    const result = executeCheck(
      directive({ dc: 7 }),
      deps({ roster: rosterOf(2), rulebook: genericBook }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.roll.expr).toBe('2d6+2>=7');
    expect(result.roll.check).toMatchObject({
      rulebook: 'generic',
      kind: 'check',
      target: 7,
      op: '>=',
    });

    const zero = executeCheck(
      directive({ dc: 7 }),
      deps({ roster: rosterOf(0), rulebook: genericBook }),
    );
    expect(zero.ok && zero.roll.expr).toBe('2d6>=7');
    const negative = executeCheck(
      directive({ dc: 7 }),
      deps({ roster: rosterOf(-1), rulebook: genericBook }),
    );
    expect(negative.ok && negative.roll.expr).toBe('2d6-1>=7');
  });

  it('档表快照随判定记录落流水（audit-replay 复现凭据）', () => {
    const result = executeCheck(
      directive({ dc: 7 }),
      deps({ roster: rosterOf(2), rulebook: genericBook }),
    );
    expect(result.ok && result.roll.check?.genericGrades).toEqual([
      { name: 'critical', when: 'total>=10' },
    ]);
  });

  it('不带 dc → E-AI-01（generic 无官方缺省目标值，不发明数值）', () => {
    const result = executeCheck(directive(), deps({ roster: rosterOf(2), rulebook: genericBook }));
    expect(result).toMatchObject({ ok: false, code: 'E-AI-01' });
    if (!result.ok) expect(result.reason).toContain('dc');
  });

  it('kind 取指令值（须在配置 kinds 内），否则缺省 kinds[0]', () => {
    const asSave = executeCheck(
      directive({ dc: 7, kind: 'save' }),
      deps({ roster: rosterOf(2), rulebook: genericBook }),
    );
    expect(asSave.ok && asSave.roll.check?.kind).toBe('save');
    const outOfSet = executeCheck(
      directive({ dc: 7, kind: 'attack' }),
      deps({ roster: rosterOf(2), rulebook: genericBook }),
    );
    expect(outOfSet.ok && outOfSet.roll.check?.kind).toBe('check');
  });
});

const GOBLIN = {
  id: 'goblin-1',
  name: '地精',
  ac: 15,
  hp: { max: 7, current: 7 },
  attackBonus: 4,
  damageExpr: '1d6+2',
};

const dnd5eBook = createRuleBook('dnd5e');

/**
 * 最小状态板（P0-13）：攻击检定的目标值必须取**目标 AC**，所以执行器需要状态板。
 * 一个 PC `alice`（AC 可调）+ 上面那只 GOBLIN（AC 15）。
 */
const boardWithAlice = (aliceAc = 15): StateBoard => ({
  version: 1,
  pcs: {
    alice: {
      sheet: {
        rulebook: 'dnd5e',
        playerName: '爱丽丝',
        occupation: '',
        abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
        proficiencyBonus: 2,
        ac: aliceAc,
        hp: { max: 10, current: 10 },
        proficientSkills: [],
        proficientSaves: [],
      },
      conditions: [],
      resources: [],
    },
  },
  scene: { name: '', time: '', publicDesc: '' },
  facts: [],
  monsters: { 'goblin-1': GOBLIN },
  updatedAt: '2026-01-01T00:00:00.000Z',
});

describe('5e 攻击检定加熟练加值（M14 战斗修正）', () => {
  const dnd5eDeps = (proficiencyBonus: number | undefined) =>
    deps({
      roster: {
        skillValue: () => ({ found: true, value: 3, name: '阿尔德里克', proficiencyBonus }),
      },
      rulebook: dnd5eBook,
      random: fixed(10),
      board: boardWithAlice(15),
    });

  it('attack 加 PB：属性修正 3 + 熟练 2 → 1d20+5（目标值 = 地精 AC 15）', () => {
    const r = executeCheck(
      directive({ dc: 15, kind: 'attack', skill: '力量', defender: 'mon:goblin-1' }),
      dnd5eDeps(2),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.roll.expr).toBe('1d20+5>=15');
  });

  it('技能/属性/豁免不加 PB（避免重复加成）', () => {
    for (const kind of ['ability', 'save'] as const) {
      const r = executeCheck(directive({ dc: 15, kind, skill: '力量' }), dnd5eDeps(2));
      expect(r.ok && r.roll.expr, kind).toBe('1d20+3>=15');
    }
    const noKind = executeCheck(directive({ dc: 15, skill: '力量' }), dnd5eDeps(2));
    expect(noKind.ok && noKind.roll.expr).toBe('1d20+3>=15');
  });

  it('名册没给 PB 时攻击不加（向后兼容旧名册实现）', () => {
    const r = executeCheck(
      directive({ dc: 15, kind: 'attack', defender: 'mon:goblin-1' }),
      dnd5eDeps(undefined),
    );
    expect(r.ok && r.roll.expr).toBe('1d20+3>=15');
  });

  it('COC7/generic 不受影响（PB 只在 5e 攻击分支用）', () => {
    const r = executeCheck(directive(), deps({ roster: rosterOf(60) }));
    expect(r.ok && r.roll.expr).toBe('1d100<=60');
  });
});

describe('默认依赖装配', () => {
  it('缺省即真实名册（状态板实现）+ CSPRNG + COC7：产物形状完整（不校验具体骰值）', () => {
    const board: StateBoard = {
      version: 0,
      pcs: {
        alice: {
          sheet: {
            rulebook: 'coc7',
            playerName: '爱丽丝',
            occupation: '',
            str: 0,
            con: 0,
            siz: 0,
            dex: 0,
            app: 0,
            int: 0,
            pow: 0,
            edu: 0,
            luck: 0,
            hp: 0,
            mp: 0,
            san: 0,
            db: '0',
            build: '0',
            skills: { 侦查: 60 },
          },
          conditions: [],
          resources: [],
        },
      },
      scene: { name: '', time: '', publicDesc: '' },
      facts: [],
      updatedAt: '1970-01-01T00:00:00.000Z',
    };
    const result = executeCheck(directive(), { roster: createStateBoardRoster(board) });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.roll.expr).toBe('1d100<=60');
    expect(result.roll.check).not.toBeNull();
    expect(result.roll.rolls[0]).toHaveLength(1);
  });
});

describe('executeResource（T-M12-02，FR-38）', () => {
  /** 最小 COC 板 + 指定资源（爱丽丝） */
  const resBoard = (
    resources: Array<{ name: string; current: number; max: number }>,
  ): StateBoard => ({
    version: 0,
    pcs: {
      m1: {
        sheet: {
          rulebook: 'coc7',
          playerName: '爱丽丝',
          occupation: '',
          str: 0,
          con: 0,
          siz: 0,
          dex: 0,
          app: 0,
          int: 0,
          pow: 0,
          edu: 0,
          luck: 0,
          hp: 0,
          mp: 0,
          san: 0,
          db: '0',
          build: '0',
          skills: { 侦查: 60 },
        },
        conditions: [],
        resources: resources.map((r) => ({ ...r, resetOn: 'none' as const })),
      },
    },
    scene: { name: '', time: '', publicDesc: '' },
    facts: [],
    updatedAt: '1970-01-01T00:00:00.000Z',
  });

  it('合法消耗 → 带 key/name/delta，且不掷骰（本指令无随机结构）', () => {
    const result = executeResource(
      { op: 'resource', target: 'pc:m1', name: '箭矢', delta: -2 },
      { board: resBoard([{ name: '箭矢', current: 10, max: 20 }]) },
    );
    expect(result).toEqual({ ok: true, pcName: '爱丽丝', key: 'm1', name: '箭矢', delta: -2 });
  });

  it('余量不足 → E-AI-01（不静默 clamp 成 0，KP 需知情）', () => {
    const result = executeResource(
      { op: 'resource', target: 'pc:m1', name: '箭矢', delta: -5 },
      { board: resBoard([{ name: '箭矢', current: 2, max: 20 }]) },
    );
    expect(result).toMatchObject({ ok: false, code: 'E-AI-01' });
    if (!result.ok) expect(result.reason).toContain('余量不足');
  });

  it('恢复超上限 → E-AI-01', () => {
    const result = executeResource(
      { op: 'resource', target: 'pc:m1', name: '一环法术位', delta: 3 },
      { board: resBoard([{ name: '一环法术位', current: 2, max: 3 }]) },
    );
    expect(result).toMatchObject({ ok: false, code: 'E-AI-01' });
    if (!result.ok) expect(result.reason).toContain('上限');
  });

  it('资源不存在 / PC 不存在 / delta 为 0 → E-AI-01', () => {
    const deps = { board: resBoard([{ name: '箭矢', current: 5, max: 20 }]) };
    expect(
      executeResource({ op: 'resource', target: 'pc:m1', name: '不存在', delta: -1 }, deps),
    ).toMatchObject({ ok: false });
    expect(
      executeResource({ op: 'resource', target: 'pc:m9', name: '箭矢', delta: -1 }, deps),
    ).toMatchObject({ ok: false });
    expect(
      executeResource({ op: 'resource', target: 'pc:m1', name: '箭矢', delta: 0 }, deps),
    ).toMatchObject({ ok: false });
  });
});

describe('怪物目标（M15 战斗闭环）', () => {
  it('怪物发起攻击：用它的攻击加值掷，而不是被打 PC 的属性', () => {
    const r = executeCheck(
      directive({
        target: 'mon:goblin-1',
        skill: '弯刀',
        kind: 'attack',
        dc: 16,
        defender: 'pc:alice',
      }),
      deps({
        monsters: { 'goblin-1': GOBLIN },
        rulebook: dnd5eBook,
        random: fixed(10),
        board: boardWithAlice(16),
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // attackBonus 4 + d20 面值 10 → 骰式应为 1d20+4>=16（目标值 = 被打 PC 的 AC 16）
    expect(r.roll.expr).toBe('1d20+4>=16');
    expect(r.pcName).toBe('地精');
  });

  it('怪物攻击加值为 0 时骰式不带符号（骰式文法不接受 +0 之外的多余符号）', () => {
    const zero = { ...GOBLIN, attackBonus: 0 };
    const r = executeCheck(
      directive({
        target: 'mon:goblin-1',
        skill: '抓咬',
        kind: 'attack',
        dc: 12,
        defender: 'pc:alice',
      }),
      deps({
        monsters: { 'goblin-1': zero },
        rulebook: dnd5eBook,
        random: fixed(10),
        board: boardWithAlice(12),
      }),
    );
    expect(r.ok && r.roll.expr).toBe('1d20>=12');
  });

  it('桌上没有这只怪物 → E-AI-01（不静默掷骰）', () => {
    const r = executeCheck(
      directive({ target: 'mon:ghost', skill: '抓咬', kind: 'attack', dc: 12 }),
      deps({ monsters: {}, rulebook: dnd5eBook }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('桌上没有这只怪物');
  });

  it('PC 攻击怪物：damage 指向 mon:<id> 并掷出伤害', () => {
    const board = {
      version: 1,
      pcs: {},
      scene: { name: '', time: '', publicDesc: '' },
      facts: [],
      monsters: { 'goblin-1': GOBLIN },
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const r = executeHp(
      { op: 'damage', target: 'mon:goblin-1', expr: '1d8+3' },
      { board, rulebook: dnd5eBook, random: fixed(4) },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.key).toBe('mon:goblin-1');
    expect(r.roll.total).toBe(7);
    expect(r.pcName).toBe('地精');
  });

  it('对怪物治疗被拒（怪物不需要回血）', () => {
    const board = {
      version: 1,
      pcs: {},
      scene: { name: '', time: '', publicDesc: '' },
      facts: [],
      monsters: { 'goblin-1': GOBLIN },
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const r = executeHp(
      { op: 'heal', target: 'mon:goblin-1', expr: '1d4' },
      { board, rulebook: dnd5eBook, random: fixed(2) },
    );
    expect(r.ok).toBe(false);
  });
});

describe('攻击技能名兜底（M15）', () => {
  const withAttackValue = (value: number, pb: number, skillFound = false): PcRoster => ({
    skillValue: () =>
      skillFound
        ? { found: true, value, name: '阿尔德里克', proficiencyBonus: pb }
        : { found: false, reason: 'skill-not-found' },
    attackValue: () => ({ found: true, value, name: '阿尔德里克', proficiencyBonus: pb }),
  });

  it('技能名「攻击」查不到时，攻击回退到力量/敏捷 + 熟练（而不是直接失败）', () => {
    const r = executeCheck(
      directive({
        target: 'pc:alice',
        skill: '攻击',
        kind: 'attack',
        dc: 15,
        defender: 'mon:goblin-1',
      }),
      deps({
        roster: withAttackValue(3, 2),
        rulebook: dnd5eBook,
        random: fixed(10),
        board: boardWithAlice(15),
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.roll.expr).toBe('1d20+5>=15');
  });

  it('非攻击检定不回退（潜行查不到就是查不到）', () => {
    const r = executeCheck(
      directive({ target: 'pc:alice', skill: '不存在的技能', kind: 'ability', dc: 15 }),
      deps({ roster: withAttackValue(3, 2), rulebook: dnd5eBook }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('无技能');
  });

  it('名册没有 attackValue 实现时保持旧行为（向后兼容）', () => {
    const r = executeCheck(
      directive({
        target: 'pc:alice',
        skill: '攻击',
        kind: 'attack',
        dc: 15,
        defender: 'mon:goblin-1',
      }),
      deps({ roster: rosterOf(60), rulebook: dnd5eBook, board: boardWithAlice(15) }),
    );
    // rosterOf 恒返回 found:true，所以这里会正常掷——只验证不抛错
    expect(r.ok).toBe(true);
  });
});

/**
 * M19 续作：AI 指令里的攻击不再掷裸 d20，而是走完整攻击引擎（`planAttack`）。
 *
 * 只有调用方显式提供 `attackContext` 时才切换；不提供时上面的既有用例就是回归钉。
 * 引擎所需的 AC / 距离 / 掩体 / 目标状态全部由调用方从状态板与地图现取——
 * AI 指令本身仍然只声明「谁攻击谁」。
 */
describe('攻击上下文（M19 续作：AI 攻击走引擎）', () => {
  /** 怪物攻击 + 攻击上下文：AC 15 + 地精 +4 + 固定 d20=10 */
  const goblinDeps = (attackContext: AttackContext, random = fixed(10)): CheckExecutorDeps =>
    deps({ monsters: { 'goblin-1': GOBLIN }, rulebook: dnd5eBook, random, attackContext });

  const monsterAttack = (over: Partial<CheckDirective> = {}): CheckDirective =>
    directive({ target: 'mon:goblin-1', skill: '弯刀', kind: 'attack', dc: 16, ...over });

  /** PC 攻击 + 攻击上下文：名册属性修正 3 + 熟练 2 = 攻击加值 +5 */
  const pcDeps = (attackContext?: AttackContext, random = fixed(10)): CheckExecutorDeps =>
    deps({
      roster: {
        skillValue: () => ({ found: true, value: 3, name: '阿尔德里克', proficiencyBonus: 2 }),
      },
      rulebook: dnd5eBook,
      random,
      attackContext,
    });

  it('怪物攻击带上下文：半掩体把 AC 从 15 抬到 17，骰式与判定目标都变', () => {
    const r = executeCheck(monsterAttack(), goblinDeps({ ac: 15, cover: 'half' }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.roll.raw).toBe('1d20+4>=17');
    expect(r.roll.check?.target).toBe(17);
    expect(r.pcName).toBe('地精');
  });

  it('怪物攻击带上下文：目标倒地且 5 尺内 → 优势（引擎展开为 2d20kh1）', () => {
    const r = executeCheck(
      monsterAttack(),
      goblinDeps({ ac: 15, conditions: [{ id: 'prone', label: '倒地' }], distanceFt: 5 }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.roll.raw).toBe('1d20+4>=15 adv');
    expect(r.roll.expr).toBe('2d20kh1+4>=15');
  });

  it('怪物攻击带上下文：超最大射程 → blocked（E-AI-01，且不掷骰）', () => {
    const r = executeCheck(
      monsterAttack(),
      goblinDeps({ ac: 15, distanceFt: 400, ranged: { normalFt: 80, longFt: 320 } }),
    );
    expect(r).toMatchObject({ ok: false, code: 'E-AI-01' });
    if (!r.ok) expect(r.reason).toContain('最大射程');
    expect('roll' in r).toBe(false);
  });

  it('怪物攻击带上下文：目标全掩体 → blocked', () => {
    const r = executeCheck(monsterAttack(), goblinDeps({ ac: 15, cover: 'total' }));
    expect(r).toMatchObject({ ok: false, code: 'E-AI-01' });
    if (!r.ok) expect(r.reason).toContain('全掩体');
  });

  it('不带上下文的怪物攻击：目标值同样取**目标 AC**（第二条路径也要修，别只修 PC 那条）', () => {
    const r = executeCheck(
      directive({
        target: 'mon:goblin-1',
        skill: '弯刀',
        kind: 'attack',
        dc: 10,
        defender: 'pc:alice',
      }),
      deps({
        monsters: { 'goblin-1': GOBLIN },
        rulebook: dnd5eBook,
        random: fixed(10),
        board: boardWithAlice(16),
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // dc=10 被忽略，取目标 AC 16
    expect(r.roll.expr).toBe('1d20+4>=16');
    expect(r.notes?.join('')).toContain('未采用');
  });

  it('PC 攻击带上下文：用引擎替代裸 d20（掩体抬 AC、优劣势进骰式）', () => {
    const covered = executeCheck(
      directive({ dc: 15, kind: 'attack', skill: '力量' }),
      pcDeps({ ac: 15, cover: 'half' }),
    );
    expect(covered.ok).toBe(true);
    if (!covered.ok) return;
    expect(covered.roll.raw).toBe('1d20+5>=17');

    const prone = executeCheck(
      directive({ dc: 15, kind: 'attack', skill: '力量' }),
      pcDeps({ ac: 15, conditions: [{ id: 'prone', label: '倒地' }], distanceFt: 5 }),
    );
    expect(prone.ok).toBe(true);
    if (!prone.ok) return;
    expect(prone.roll.raw).toBe('1d20+5>=15 adv');
  });

  it('【P0-13 核心】攻击不带上下文时：目标值取**目标 AC**，不是 KP 给的 dc', () => {
    // dc=10（远低于 AC）、目标 AC=15 ⇒ 骰式必须是 >=15，不能是 >=10
    const r = executeCheck(
      directive({ dc: 10, kind: 'attack', skill: '力量', defender: 'mon:goblin-1' }),
      deps({
        roster: {
          skillValue: () => ({ found: true, value: 3, name: '阿尔德里克', proficiencyBonus: 2 }),
        },
        rulebook: dnd5eBook,
        random: fixed(10),
        board: boardWithAlice(15),
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.roll.expr, '打不打得中不能由 LLM 的 dc 决定').toBe('1d20+5>=15');
    // 不静默：把「dc 未采用」说出来
    expect(r.notes?.join('')).toContain('未采用');
  });

  it('【P0-13 该通的通】完整攻击指令（含 defender）⇒ 走通，目标值 = 目标 AC', () => {
    const r = executeCheck(
      directive({ kind: 'attack', skill: '力量', defender: 'pc:alice', target: 'mon:goblin-1' }),
      deps({ monsters: { 'goblin-1': GOBLIN }, board: boardWithAlice(16), rulebook: dnd5eBook }),
    );
    expect(r.ok, '不给 dc 也必须能跑（这才是「钥匙还在」）').toBe(true);
    if (!r.ok) return;
    expect(r.roll.expr).toBe('1d20+4>=16');
  });

  it('【P0-13】攻击缺 defender ⇒ E-AI-01，且 reason 必须能让 LLM 自己改正', () => {
    const r = executeCheck(
      directive({ kind: 'attack', skill: '力量', target: 'pc:alice' }),
      deps({ rulebook: dnd5eBook, board: boardWithAlice(15) }),
    );
    expect(r).toMatchObject({ ok: false, code: 'E-AI-01' });
    if (r.ok) return;
    expect(r.reason).toContain('defender');
    expect(r.reason).toContain('是出手者');
  });

  it('【P0-13】攻击但无状态板 ⇒ E-AI-01（不回落 dc）', () => {
    const r = executeCheck(
      directive({ kind: 'attack', skill: '力量', defender: 'mon:goblin-1', dc: 10 }),
      deps({ rulebook: dnd5eBook, board: undefined }),
    );
    expect(r).toMatchObject({ ok: false, code: 'E-AI-01' });
    if (r.ok) return;
    expect(r.reason).toContain('状态板');
  });

  it('【P0-13 防回归】非攻击检定仍用 KP 的 dc（叙事权不变）', () => {
    const r = executeCheck(
      directive({ dc: 12, kind: 'ability', skill: '力量' }),
      deps({
        roster: {
          skillValue: () => ({ found: true, value: 3, name: '阿尔德里克', proficiencyBonus: 2 }),
        },
        rulebook: dnd5eBook,
        random: fixed(10),
        board: boardWithAlice(15),
      }),
    );
    expect(r.ok && r.roll.expr).toBe('1d20+3>=12');
  });

  it('PC 攻击带上下文但被挡（全掩体）→ E-AI-01 且不掷骰', () => {
    const r = executeCheck(
      directive({ dc: 15, kind: 'attack', skill: '力量' }),
      pcDeps({ ac: 15, cover: 'total' }),
    );
    expect(r).toMatchObject({ ok: false, code: 'E-AI-01' });
    if (!r.ok) expect(r.reason).toContain('全掩体');
    expect('roll' in r).toBe(false);
  });

  it('非攻击类检定忽略攻击上下文（豁免/属性检定口径不变）', () => {
    for (const kind of ['ability', 'save'] as const) {
      const r = executeCheck(
        directive({ dc: 15, kind, skill: '力量' }),
        pcDeps({ ac: 15, cover: 'half' }),
      );
      expect(r.ok && r.roll.raw, kind).toBe('1d20+3>=15');
    }
  });

  it('COC7 规则书下攻击上下文不生效（引擎只服务 5e，非 5e 行为不变）', () => {
    const r = executeCheck(
      directive({ kind: 'attack', skill: '格斗' }),
      deps({ roster: rosterOf(60), attackContext: { ac: 15, cover: 'half' } }),
    );
    expect(r.ok && r.roll.raw).toBe('1d100<=60');
  });

  it('上下文里的敌人贴身会触发远程近身劣势（优劣势由引擎判）', () => {
    const r = executeCheck(
      monsterAttack(),
      goblinDeps({
        ac: 15,
        distanceFt: 30,
        ranged: { normalFt: 80, longFt: 320 },
        enemyWithin5ft: true,
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.roll.raw).toBe('1d20+4>=15 dis');
  });
});
