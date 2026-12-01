import { describe, expect, it } from 'vitest';
import type { StateBoard } from '@behindveil/shared';
import { createStateBoardRoster, pcRosterText } from './roster.js';
import type { PcRoster } from '../ai-directive/executor.js';

/**
 * T-M5-04：真实 PC 名册（T-M3-03a 内存 stub 的结构化替换）。
 * 取值路径与 stub 同语义：命中携带展示名 / 查无人 / 查无技能；
 * 新增：playerName 回退（AI 指令块里可读的标识是名字，memberId 是 nanoid）、
 * 状态板未载入（undefined）兜底。
 */

const boardOf = (pcs: StateBoard['pcs']): StateBoard => ({
  version: 3,
  pcs,
  scene: { name: '', time: '', publicDesc: '' },
  facts: [],
  updatedAt: '1970-01-01T00:00:00.000Z',
});

const ALICE = {
  sheet: {
    rulebook: 'coc7',
    playerName: '爱丽丝',
    occupation: '记者',
    str: 50,
    con: 60,
    siz: 55,
    dex: 70,
    app: 50,
    int: 75,
    pow: 55,
    edu: 80,
    luck: 40,
    hp: 11,
    mp: 11,
    san: 55,
    db: '0',
    build: '0',
    skills: { 侦查: 60, 图书馆使用: 50 },
  },
  conditions: [],
  resources: [],
} satisfies StateBoard['pcs'][string];
const BOB = {
  sheet: {
    rulebook: 'coc7',
    playerName: '鲍勃',
    occupation: '医生',
    str: 60,
    con: 65,
    siz: 60,
    dex: 50,
    app: 45,
    int: 70,
    pow: 60,
    edu: 75,
    luck: 50,
    hp: 12,
    mp: 12,
    san: 60,
    db: '1d4',
    build: '1',
    skills: { 聆听: 55, 急救: 50 },
  },
  conditions: [{ label: '轻伤' }],
  resources: [],
} satisfies StateBoard['pcs'][string];

/** 5e 卡（T-M8-02）：敏捷系远程游荡者轮廓——敏捷 16（+3）、察觉熟练、运动不熟练 */
const EIN = {
  sheet: {
    rulebook: 'dnd5e',
    playerName: '艾恩',
    occupation: '游荡者',
    abilities: { str: 10, dex: 16, con: 12, int: 13, wis: 16, cha: 8 },
    proficiencyBonus: 2,
    ac: 15,
    hp: { max: 22, current: 22 },
    proficientSkills: ['察觉', 'Athletics'],
    proficientSaves: ['dex', 'int'],
  },
  conditions: [],
  resources: [],
} satisfies StateBoard['pcs'][string];

describe('createStateBoardRoster（T-M5-04）', () => {
  it('实现 PcRoster 端口', () => {
    const roster: PcRoster = createStateBoardRoster(boardOf({ m1: ALICE }));
    expect(roster.skillValue).toBeTypeOf('function');
  });

  it('memberId 精确命中：取状态板技能值并携带展示名', () => {
    expect(createStateBoardRoster(boardOf({ m1: ALICE })).skillValue('pc:m1', '侦查')).toEqual({
      found: true,
      value: 60,
      name: '爱丽丝',
    });
  });

  it('playerName 回退命中（AI 用叙事名取值）', () => {
    expect(createStateBoardRoster(boardOf({ m1: ALICE })).skillValue('pc:爱丽丝', '侦查')).toEqual({
      found: true,
      value: 60,
      name: '爱丽丝',
    });
  });

  it('memberId 优先于同名 PC 名', () => {
    const roster = createStateBoardRoster(
      boardOf({
        m1: ALICE,
        m2: { sheet: { ...ALICE.sheet, skills: { 侦查: 35 } }, conditions: [], resources: [] },
      }),
    );
    expect(roster.skillValue('pc:m2', '侦查')).toMatchObject({ value: 35 });
  });

  it('多 PC 各自按 playerName 命中，互不串值', () => {
    const roster = createStateBoardRoster(boardOf({ m1: ALICE, m2: BOB }));
    expect(roster.skillValue('pc:鲍勃', '聆听')).toMatchObject({ found: true, value: 55 });
    expect(roster.skillValue('pc:爱丽丝', '聆听')).toEqual({
      found: false,
      reason: 'skill-not-found',
    });
  });

  it.each([
    ['不存在的 PC', 'pc:carol', '侦查'],
    ['无 pc: 前缀的目标', '爱丽丝', '侦查'],
  ])('%s → pc-not-found', (_name, target, skill) => {
    expect(createStateBoardRoster(boardOf({ m1: ALICE })).skillValue(target, skill)).toEqual({
      found: false,
      reason: 'pc-not-found',
    });
  });

  it('存在的 PC 无此技能 → skill-not-found（数值仍不出自 AI）', () => {
    expect(createStateBoardRoster(boardOf({ m1: ALICE })).skillValue('pc:m1', '攀爬')).toEqual({
      found: false,
      reason: 'skill-not-found',
    });
  });

  it('状态板未载入（undefined）→ 一律 pc-not-found，不抛错', () => {
    expect(createStateBoardRoster(undefined).skillValue('pc:m1', '侦查')).toEqual({
      found: false,
      reason: 'pc-not-found',
    });
  });
});

describe('5e 名册取值分流（T-M8-02，修正值服务端现算）', () => {
  it('熟练技能：属性调整值 + 熟练加值（察觉 = wis(16)=+3 + 2 = +5）', () => {
    expect(createStateBoardRoster(boardOf({ m1: EIN })).skillValue('pc:m1', '察觉')).toEqual({
      found: true,
      value: 5,
      name: '艾恩',
      // M14：名册同时返回熟练加值，攻击检定（kind=attack）要用它
      proficiencyBonus: 2,
    });
  });

  it('不熟练技能：仅属性调整值（隐匿 = dex(16)=+3）', () => {
    expect(createStateBoardRoster(boardOf({ m1: EIN })).skillValue('pc:m1', '隐匿')).toMatchObject({
      found: true,
      value: 3,
    });
  });

  it('英文技能名规范化命中（Athletics 熟练，大小写与键名归一）', () => {
    expect(createStateBoardRoster(boardOf({ m1: EIN })).skillValue('pc:m1', 'athletics')).toEqual({
      found: true,
      value: 2, // str(10)=+0 + 熟练 2
      name: '艾恩',
      proficiencyBonus: 2,
    });
  });

  it('六维本身可直接当检定项（力量 = +0，不叠加熟练加值）', () => {
    expect(createStateBoardRoster(boardOf({ m1: EIN })).skillValue('pc:m1', '力量')).toMatchObject({
      found: true,
      value: 0,
    });
  });

  it('认不出的技能 → skill-not-found（数值不出自 AI）', () => {
    expect(createStateBoardRoster(boardOf({ m1: EIN })).skillValue('pc:m1', '计算机')).toEqual({
      found: false,
      reason: 'skill-not-found',
    });
  });
});

/**
 * PC 名册文本（2026-10-31 修复）。
 *
 * 修的是什么：`preview.ts` 里 `pcRoster` 一直硬编码空串（注释写着「随 T-M5-10 评估」，
 * 此后没人回来填）。后果是 KP 完全不知道 `pc:<标识>` 该填什么——实测开团后 KP 用玩家
 * 昵称当 target，指令全被打回 `E-AI-01 名册查无 PC:pc:探测者`，整轮检定失败。
 */
describe('pcRosterText（PC 名册进 prompt）', () => {
  it('同时给出 playerName 与 memberId —— KP 两种标识都能填', () => {
    const text = pcRosterText(boardOf({ m1: ALICE }));
    expect(text).toContain('爱丽丝');
    expect(text).toContain('m1');
  });

  it('带职业（KP 用来判断谁能开锁、谁能施法）', () => {
    expect(pcRosterText(boardOf({ m1: EIN }))).toContain('游荡者');
  });

  it('多 PC 每个一行（名册是可解析的行格式，不是散文）', () => {
    const text = pcRosterText(boardOf({ m1: ALICE, m2: EIN }));
    expect(text.split('\n')).toHaveLength(2);
  });

  it('空板 / 未载入 → 空串（S6 不 push 名册块，不产生空标题）', () => {
    expect(pcRosterText(boardOf({}))).toBe('');
    expect(pcRosterText(undefined)).toBe('');
  });

  it('playerName 恰好等于 memberId 时不重复写两遍', () => {
    const pc = { ...ALICE, sheet: { ...ALICE.sheet, playerName: 'm1' } };
    const text = pcRosterText(boardOf({ m1: pc }));
    expect(text).toContain('m1');
    expect(text).not.toContain('m1｜m1');
  });
});
