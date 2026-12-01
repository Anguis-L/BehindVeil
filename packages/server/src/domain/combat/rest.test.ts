import { describe, expect, it } from 'vitest';
import type {
  Condition,
  DeathSaveState,
  Resource,
  StateBoardPc,
  StatePatch,
} from '@behindveil/shared';
import {
  hitDicePoolOf,
  hitDieHeal,
  LONG_REST_INTERVAL_MS,
  planLongRest,
  planShortRest,
} from './rest.js';

/**
 * 短休 / 长休结算（M25 / P0-1）。
 *
 * 这些用例覆盖「数值与记账」本身——骰面由调用方（网关）用 CSPRNG 掷好后传入，
 * 本模块不掷骰、不做 IO（与 engine-writes.ts 同一口径）。
 */

const NOW_MS = Date.parse('2026-10-31T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;

/** 造一张最小 5e 卡（字段与 Dnd5eSheetSchema 对齐） */
function pcWith(over: {
  hp?: { max: number; current: number };
  tempHp?: number;
  deathSaves?: DeathSaveState;
  level?: number;
  resources?: Resource[];
  conditions?: Condition[];
  hitDice?: { total: number; used: number };
  lastLongRestAt?: string;
  classId?: 'fighter' | 'wizard';
  /** 生命上限被削减的量（P1-1 怨灵生命汲取，会话态字段） */
  hpMaxReduction?: number;
}): StateBoardPc {
  const pc: StateBoardPc = {
    sheet: {
      rulebook: 'dnd5e',
      playerName: '阿尔德里克',
      occupation: '战士',
      abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
      proficiencyBonus: 2,
      ac: 16,
      hp: over.hp ?? { max: 20, current: 4 },
      ...(over.tempHp !== undefined ? { tempHp: over.tempHp } : {}),
      ...(over.deathSaves !== undefined ? { deathSaves: over.deathSaves } : {}),
      proficientSkills: [],
      proficientSaves: [],
      classId: over.classId ?? 'fighter',
      level: over.level ?? 3,
    },
    conditions: over.conditions ?? [],
    resources: over.resources ?? [],
  };
  // 生命骰/上次长休是可选字段：只有显式给了才写（模拟旧存档 / 新存档两种形态）
  if (over.hitDice !== undefined) pc.hitDice = over.hitDice;
  if (over.lastLongRestAt !== undefined) pc.lastLongRestAt = over.lastLongRestAt;
  if (over.hpMaxReduction !== undefined) pc.hpMaxReduction = over.hpMaxReduction;
  return pc;
}

function patchedPc(patch: StatePatch, key: string): StateBoardPc {
  const pc = patch.pcs?.[key];
  if (pc === undefined) throw new Error('patch 缺少该角色的整条记录');
  return pc;
}

function patchedSheet(patch: StatePatch, key: string) {
  const pc = patchedPc(patch, key);
  if (pc.sheet.rulebook !== 'dnd5e') throw new Error('patch 里的卡不是 5e 卡');
  return pc.sheet;
}

const SLOT: Resource = { name: '一环法术位', current: 0, max: 3, resetOn: 'long_rest' };
const ARROWS: Resource = { name: '箭矢', current: 5, max: 20, resetOn: 'none' };
const SECOND_WIND: Resource = { name: '回气', current: 0, max: 1, resetOn: 'short_rest' };

describe('生命骰池（hitDicePoolOf）', () => {
  it('旧存档没有 hitDice 字段时按「总颗数 = 等级、一颗未花」初始化', () => {
    expect(hitDicePoolOf(pcWith({}), 3)).toEqual({ total: 3, used: 0 });
    expect(hitDicePoolOf(pcWith({}), 1)).toEqual({ total: 1, used: 0 });
  });

  it('已有字段时按字段取值', () => {
    expect(hitDicePoolOf(pcWith({ hitDice: { total: 5, used: 4 } }), 3)).toEqual({
      total: 5,
      used: 4,
    });
  });
});

describe('每颗生命骰的回血量（hitDieHeal）', () => {
  it('骰值 + CON 调整值', () => {
    expect(hitDieHeal(6, 2)).toBe(8);
    expect(hitDieHeal(10, 0)).toBe(10);
  });

  it('CON 为负时每颗最少回 1 点', () => {
    expect(hitDieHeal(1, -5)).toBe(1);
    expect(hitDieHeal(3, -4)).toBe(1);
    expect(hitDieHeal(4, -3)).toBe(1);
  });
});

describe('短休（planShortRest）', () => {
  it('花 N 颗回血、记账生命骰，并把 short_rest 资源回满', () => {
    const pc = pcWith({ hp: { max: 20, current: 4 }, resources: [SECOND_WIND, SLOT, ARROWS] });
    const out = planShortRest({
      key: 'k',
      pc,
      level: 3,
      hitDie: 10,
      conMod: 2,
      faces: [7, 3],
    });
    if (!out.ok) throw new Error('短休不应被拒：' + out.message);

    // 每颗 = 骰值 + 2：(7+2) + (3+2) = 14
    expect(out.heal).toBe(14);
    expect(out.hpBefore).toBe(4);
    expect(out.hpAfter).toBe(18);
    expect(out.spend).toBe(2);
    expect(out.dieFace).toBe(10);
    expect(out.poolBefore).toEqual({ total: 3, used: 0 });
    expect(out.poolAfter).toEqual({ total: 3, used: 2 });
    expect(out.restoredResources).toEqual(['回气']);

    const sheet = patchedSheet(out.patch, 'k');
    expect(sheet.hp.current).toBe(18);
    const next = patchedPc(out.patch, 'k');
    expect(next.hitDice).toEqual({ total: 3, used: 2 });
    expect(next.resources.find((r) => r.name === '回气')?.current).toBe(1);
    // 长休资源与 resetOn=none 资源都不该被短休碰
    expect(next.resources.find((r) => r.name === '一环法术位')?.current).toBe(0);
    expect(next.resources.find((r) => r.name === '箭矢')?.current).toBe(5);
    // 临时生命值不是短休产物，保持原样
    expect(sheet.tempHp).toBeUndefined();
    expect(out.summary).toContain('花费 2 颗生命骰');
    expect(out.summary).toContain('恢复 14 点');
    expect(out.summary).toContain('HP 4 → 18');
    expect(out.summary).toContain('回气回满');
  });

  it('回血不超过生命值上限，且报告的是实际恢复量', () => {
    const out = planShortRest({
      key: 'k',
      pc: pcWith({ hp: { max: 20, current: 19 } }),
      level: 3,
      hitDie: 10,
      conMod: 2,
      faces: [10],
    });
    if (!out.ok) throw new Error('短休不应被拒');
    expect(out.heal).toBe(1);
    expect(out.hpAfter).toBe(20);
    expect(patchedSheet(out.patch, 'k').hp.current).toBe(20);
  });

  it('花 0 颗合法：只刷新 short_rest 资源，不动 HP 与生命骰', () => {
    const out = planShortRest({
      key: 'k',
      pc: pcWith({
        hp: { max: 20, current: 4 },
        resources: [SECOND_WIND, SLOT],
        hitDice: { total: 3, used: 1 },
      }),
      level: 3,
      hitDie: 10,
      conMod: 2,
      faces: [],
    });
    if (!out.ok) throw new Error('短休不应被拒：' + out.message);
    expect(out.spend).toBe(0);
    expect(out.heal).toBe(0);
    expect(out.hpAfter).toBe(4);
    expect(out.poolAfter).toEqual({ total: 3, used: 1 });
    expect(out.restoredResources).toEqual(['回气']);
    expect(out.summary).toContain('未花生命骰');
  });

  it('花超过剩余颗数被拒（生命骰耗尽）', () => {
    const out = planShortRest({
      key: 'k',
      pc: pcWith({ hitDice: { total: 3, used: 2 } }),
      level: 3,
      hitDie: 10,
      conMod: 2,
      faces: [4, 5],
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toBe('not-enough-hit-dice');
    expect(out.message).toContain('生命骰');
  });

  it('要花骰但生命骰面未知（角色卡缺 classId）被拒，而不是瞎猜骰面', () => {
    const out = planShortRest({
      key: 'k',
      pc: pcWith({}),
      level: 3,
      hitDie: null,
      conMod: 2,
      faces: [4],
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toBe('hit-die-unknown');
    expect(out.message).toContain('生命骰');
    // 不花骰时不受影响（classId 缺失只是不能花骰）
    const free = planShortRest({
      key: 'k',
      pc: pcWith({}),
      level: 3,
      hitDie: null,
      conMod: 2,
      faces: [],
    });
    expect(free.ok).toBe(true);
  });

  it('旧存档（无 hitDice 字段）不炸，并在落板时补上新字段', () => {
    const out = planShortRest({
      key: 'k',
      pc: pcWith({ hp: { max: 20, current: 4 } }),
      level: 3,
      hitDie: 10,
      conMod: 1,
      faces: [6],
    });
    if (!out.ok) throw new Error('旧存档短休不应被拒');
    expect(out.poolBefore).toEqual({ total: 3, used: 0 });
    expect(patchedPc(out.patch, 'k').hitDice).toEqual({ total: 3, used: 1 });
  });

  it('0 血角色被骰子治好后脱离昏迷、死亡豁免清零', () => {
    const out = planShortRest({
      key: 'k',
      pc: pcWith({
        hp: { max: 20, current: 0 },
        deathSaves: { successes: 2, failures: 1, stable: true, dead: false },
        conditions: [{ id: 'unconscious', label: '昏迷' }, { label: '浑身是泥' }],
      }),
      level: 3,
      hitDie: 10,
      conMod: 1,
      faces: [8],
    });
    if (!out.ok) throw new Error('短休不应被拒');
    const next = patchedPc(out.patch, 'k');
    expect(next.sheet.rulebook).toBe('dnd5e');
    if (next.sheet.rulebook !== 'dnd5e') return;
    expect(next.sheet.hp.current).toBe(9);
    expect(next.sheet.deathSaves).toEqual({
      successes: 0,
      failures: 0,
      stable: false,
      dead: false,
    });
    expect(next.conditions.some((c) => c.id === 'unconscious')).toBe(false);
    // 自由文本状态不受影响
    expect(next.conditions.some((c) => c.label === '浑身是泥')).toBe(true);
  });

  it('COC 卡被拒（rulebook-mismatch）', () => {
    const coc: StateBoardPc = {
      sheet: {
        rulebook: 'coc7',
        playerName: '调查员',
        occupation: '记者',
        str: 10,
        con: 10,
        siz: 10,
        dex: 10,
        app: 10,
        int: 10,
        pow: 10,
        edu: 10,
        luck: 10,
        hp: 10,
        mp: 10,
        san: 50,
        db: '0',
        build: '0',
        skills: {},
      },
      conditions: [],
      resources: [],
    };
    const out = planShortRest({ key: 'k', pc: coc, level: 1, hitDie: 8, conMod: 0, faces: [4] });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toBe('rulebook-mismatch');
  });
});

describe('长休（planLongRest）', () => {
  it('回满 HP、清临时血与死亡豁免、恢复一半生命骰、重置 long_rest 资源、力竭降 1 级', () => {
    const out = planLongRest({
      key: 'k',
      pc: pcWith({
        hp: { max: 20, current: 3 },
        tempHp: 5,
        deathSaves: { successes: 1, failures: 2, stable: false, dead: false },
        hitDice: { total: 5, used: 4 },
        resources: [SLOT, ARROWS, SECOND_WIND],
        conditions: [
          { id: 'exhaustion', label: '力竭', level: 2 },
          { id: 'unconscious', label: '昏迷' },
        ],
      }),
      level: 5,
      nowMs: NOW_MS,
    });
    if (!out.ok) throw new Error('长休不应被拒：' + out.message);

    const sheet = patchedSheet(out.patch, 'k');
    expect(sheet.hp.current).toBe(20);
    expect(sheet.tempHp).toBe(0);
    expect(sheet.deathSaves).toEqual({ successes: 0, failures: 0, stable: false, dead: false });
    expect(out.restoredResources).toEqual(['一环法术位']);

    const next = patchedPc(out.patch, 'k');
    // 恢复一半（向下取整，至少 1 颗）：total 5 → 2 颗
    expect(next.hitDice).toEqual({ total: 5, used: 2 });
    expect(next.resources.find((r) => r.name === '箭矢')?.current).toBe(5);
    expect(next.resources.find((r) => r.name === '回气')?.current).toBe(0);
    expect(next.lastLongRestAt).toBe(new Date(NOW_MS).toISOString());
    // 力竭 2 → 1，昏迷被清（HP 已回满）
    const exhaustion = next.conditions.find((c) => c.id === 'exhaustion');
    expect(exhaustion?.level).toBe(1);
    expect(next.conditions.some((c) => c.id === 'unconscious')).toBe(false);
    expect(out.summary).toContain('长休');
    expect(out.summary).toContain('HP 3 → 20');
    expect(out.summary).toContain('力竭 -1');
  });

  it('力竭 1 级在长休后被整条移除（schema 下限为 1）', () => {
    const out = planLongRest({
      key: 'k',
      pc: pcWith({ conditions: [{ id: 'exhaustion', label: '力竭', level: 1 }] }),
      level: 3,
      nowMs: NOW_MS,
    });
    if (!out.ok) throw new Error('长休不应被拒');
    const next = patchedPc(out.patch, 'k');
    expect(next.conditions.some((c) => c.id === 'exhaustion')).toBe(false);
  });

  it('生命骰一颗未花时不倒扣（used 保持 0）', () => {
    const out = planLongRest({
      key: 'k',
      pc: pcWith({ hitDice: { total: 4, used: 0 } }),
      level: 4,
      nowMs: NOW_MS,
    });
    if (!out.ok) throw new Error('长休不应被拒');
    expect(patchedPc(out.patch, 'k').hitDice).toEqual({ total: 4, used: 0 });
  });

  it('总颗数为 1 且已花掉时，长休仍按「至少 1 颗」退还', () => {
    const out = planLongRest({
      key: 'k',
      pc: pcWith({ hitDice: { total: 1, used: 1 } }),
      level: 1,
      nowMs: NOW_MS,
    });
    if (!out.ok) throw new Error('长休不应被拒');
    expect(patchedPc(out.patch, 'k').hitDice).toEqual({ total: 1, used: 0 });
  });

  it('24 小时内第二次长休被拒', () => {
    const out = planLongRest({
      key: 'k',
      pc: pcWith({ lastLongRestAt: new Date(NOW_MS - HOUR_MS).toISOString() }),
      level: 3,
      nowMs: NOW_MS,
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toBe('long-rest-too-soon');
    expect(out.message).toContain('24 小时');
  });

  it('超过 24 小时后可以再长休', () => {
    const out = planLongRest({
      key: 'k',
      pc: pcWith({ lastLongRestAt: new Date(NOW_MS - LONG_REST_INTERVAL_MS - 1000).toISOString() }),
      level: 3,
      nowMs: NOW_MS,
    });
    expect(out.ok).toBe(true);
  });

  it('时间戳不可解析时按「没有记录」处理（不炸）', () => {
    const out = planLongRest({
      key: 'k',
      pc: pcWith({ lastLongRestAt: '不是时间' }),
      level: 3,
      nowMs: NOW_MS,
    });
    expect(out.ok).toBe(true);
  });

  it('已死亡角色不能靠长休复活', () => {
    const out = planLongRest({
      key: 'k',
      pc: pcWith({
        hp: { max: 20, current: 0 },
        deathSaves: { successes: 0, failures: 3, stable: false, dead: true },
      }),
      level: 3,
      nowMs: NOW_MS,
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toBe('already-dead');
  });

  it('旧存档（无 hitDice / 无 lastLongRestAt）不炸，并补上新字段', () => {
    const out = planLongRest({ key: 'k', pc: pcWith({}), level: 1, nowMs: NOW_MS });
    if (!out.ok) throw new Error('旧存档长休不应被拒');
    const next = patchedPc(out.patch, 'k');
    expect(next.hitDice).toEqual({ total: 1, used: 0 });
    expect(next.lastLongRestAt).toBe(new Date(NOW_MS).toISOString());
  });

  it('COC 卡被拒（rulebook-mismatch）', () => {
    const coc: StateBoardPc = {
      sheet: {
        rulebook: 'coc7',
        playerName: '调查员',
        occupation: '记者',
        str: 10,
        con: 10,
        siz: 10,
        dex: 10,
        app: 10,
        int: 10,
        pow: 10,
        edu: 10,
        luck: 10,
        hp: 10,
        mp: 10,
        san: 50,
        db: '0',
        build: '0',
        skills: {},
      },
      conditions: [],
      resources: [],
    };
    const out = planLongRest({ key: 'k', pc: coc, level: 1, nowMs: NOW_MS });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toBe('rulebook-mismatch');
  });
});

/**
 * 生命上限削减的复原（M25 / P1-1，怨灵「生命汲取」）。
 *
 * 规则口径：命中后豁免失败 → 生命上限减去本次伤害，**持续到目标完成一次长休**。
 * 削减量真的记在 `sheet.hp.max` 上，`hpMaxReduction` 只记「减了多少」供长休复原；
 * 因此这里要钉住三件事：长休复原、短休**不**复原、没有该字段时行为与从前逐字段一致。
 */
describe('生命上限削减（怨灵生命汲取）与休息', () => {
  /** 被生命汲取打到一半的战士：原本 20 上限，吃了 8 点 → 上限 12、当前 12 */
  const wounded = (): StateBoardPc =>
    pcWith({ hp: { max: 12, current: 12 }, hpMaxReduction: 8, level: 3 });

  it('长休把上限复原、按复原后的上限回满，并移除该字段', () => {
    const out = planLongRest({ key: 'k', pc: wounded(), level: 3, nowMs: NOW_MS });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const sheet = patchedSheet(out.patch, 'k');
    expect(sheet.hp).toEqual({ max: 20, current: 20 });
    // 复原即清零：字段整体消失，而不是留一个 0
    expect(patchedPc(out.patch, 'k').hpMaxReduction).toBeUndefined();
    expect(out.summary).toContain('生命上限复原 +8');
  });

  it('短休**不**复原（原文只认长休）', () => {
    const out = planShortRest({
      key: 'k',
      pc: wounded(),
      level: 3,
      hitDie: 10,
      conMod: 2,
      faces: [],
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const pc = patchedPc(out.patch, 'k');
    expect(pc.hpMaxReduction).toBe(8);
    expect(pc.sheet.rulebook === 'dnd5e' && pc.sheet.hp.max).toBe(12);
  });

  it('没有该字段时（旧存档 / 未被汲取过）长休行为与从前逐字段一致', () => {
    const clean = pcWith({ hp: { max: 20, current: 3 }, level: 3 });
    const out = planLongRest({ key: 'k', pc: clean, level: 3, nowMs: NOW_MS });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const sheet = patchedSheet(out.patch, 'k');
    expect(sheet.hp).toEqual({ max: 20, current: 20 }); // 不凭空回涨
    expect(patchedPc(out.patch, 'k').hpMaxReduction).toBeUndefined(); // 不凭空长字段
    expect(out.summary).not.toContain('生命上限');
  });
});
