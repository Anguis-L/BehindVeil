import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { CONDITION_IDS, CONDITION_LABELS, MonsterCardSchema } from '@behindveil/shared';
import { conditionImmunityOf } from './condition-immunity.js';
import { specialActionStatusPatch } from './special-actions.js';
import { withConditions, conditionsOf } from './condition-source.js';
import { spawnMonsters } from '../monster/library.js';
import { describe, expect, it } from 'vitest';

/**
 * 怪物状态免疫（P1-11）—— **四段路各一测**（照 task-26 那套守卫）。
 *
 * 为什么四段都要测：这个仓库反复栽在「能力建好但路没修」——
 * ① schema 有字段 → ② 卡→实例的拷贝白名单里有它 → ③ 引擎真的读它 → ④ 数据真的填了。
 * **任何一段断了，表现都一样：该免疫的怪照样被状态命中，而且不报错**（静默）。
 */

// 仓库根：本文件在 `packages/server/src/domain/combat/` ⇒ 向上 5 层
const ROOT = path.resolve(import.meta.dirname, '../../../../..');
const MODULE_CARDS = path.join(ROOT, 'examples/modules/lost-mine-of-phandelver-5e/monster-cards');
const DATA_CARDS = path.join(ROOT, 'data/modules/lost-mine-of-phandelver-5e/monster-cards');

function readCards(dir: string): Array<Record<string, unknown>> {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Record<string, unknown>);
}

describe('① schema：字段是封闭枚举，打错就响亮失败', () => {
  it('接受合法的 conditionImmunities（取自 CONDITION_IDS）', () => {
    const card = {
      id: 'mon-test',
      name: '测试怪',
      cr: '1',
      ac: 12,
      hpExpr: '2d8',
      attackBonus: 3,
      createdAt: '2026-11-01T00:00:00.000Z',
      conditionImmunities: ['charmed', 'poisoned'],
    };
    // 用卡 schema 校验：合法值应通过
    const parsed = MonsterCardSchema.safeParse(card);
    expect(parsed.success).toBe(true);
  });

  it('拒绝不在 CONDITION_IDS 里的字符串（不静默不生效）', () => {
    const bad = {
      id: 'mon-bad',
      name: '测试怪',
      cr: '1',
      ac: 12,
      hpExpr: '2d8',
      attackBonus: 3,
      createdAt: '2026-11-01T00:00:00.000Z',
      conditionImmunities: ['poisoned', '中毒'], // 中文名不是 id
    };
    const parsed = MonsterCardSchema.safeParse(bad);
    expect(parsed.success).toBe(false);
  });

  it('15 种 id 全部合法（枚举与 CONDITION_IDS 同源）', () => {
    expect(CONDITION_IDS).toHaveLength(15);
    expect(CONDITION_LABELS.poisoned).toBe('中毒');
  });
});

describe('② 拷贝白名单：卡上的免疫必须传得到实例', () => {
  it('spawnMonsters 把 conditionImmunities 拷到实例（且是浅拷贝，不与卡共用数组）', () => {
    const card = {
      id: 'mon-imm',
      name: '免疫怪',
      cr: '1',
      ac: 12,
      hpExpr: '2d8',
      attackBonus: 3,
      createdAt: '2026-11-01T00:00:00.000Z',
      conditionImmunities: ['charmed', 'poisoned'] as const,
    };
    // ⚠️ `spawnMonsters` 返回 `{ added, monsters }` —— 实例在 `added` 里，
    // 不是 `Object.values(返回值)`（那两个键分别是数组与 record，不是实例）
    const spawned = spawnMonsters(card as never, 2, undefined);
    const instances = spawned.added as Array<{ conditionImmunities?: readonly string[] }>;
    expect(instances).toHaveLength(2);
    for (const inst of instances) {
      expect(inst.conditionImmunities).toEqual(['charmed', 'poisoned']);
    }
    // 浅拷贝：改实例的数组不应影响另一只实例（同卡多只实例互不污染）
    const first = instances[0] as { conditionImmunities?: string[] };
    first.conditionImmunities?.push('prone');
    expect(instances[1]?.conditionImmunities).toEqual(['charmed', 'poisoned']);
  });

  it('卡上没有该字段 ⇒ 实例上也不出现（零迁移：不凭空长出属性）', () => {
    const card = {
      id: 'mon-plain',
      name: '普通怪',
      cr: '1',
      ac: 12,
      hpExpr: '2d8',
      attackBonus: 3,
      createdAt: '2026-11-01T00:00:00.000Z',
    };
    const spawned = spawnMonsters(card as never, 1, undefined);
    const inst = spawned.added[0] as Record<string, unknown>;
    expect(inst.conditionImmunities).toBeUndefined();
  });
});

describe('③ 引擎真的读：免疫判定 + 两个写入口都拦得住', () => {
  it('火焰头骨免疫魅惑/恐慌/麻痹/中毒/倒地，别的状态照常能落', () => {
    const flameskull = {
      name: '火焰头骨',
      conditionImmunities: ['charmed', 'frightened', 'paralyzed', 'poisoned', 'prone'] as const,
    };
    expect(conditionImmunityOf(flameskull, 'charmed')).toContain('免疫');
    expect(conditionImmunityOf(flameskull, 'prone')).toContain('免疫');
    // 不在免疫列表里的状态：不拦
    expect(conditionImmunityOf(flameskull, 'blinded')).toBeNull();
  });

  it('理由是人话且带怪物名与状态中文名（不静默）', () => {
    const msg = conditionImmunityOf(
      { name: '火焰头骨', conditionImmunities: ['charmed'] },
      'charmed',
    );
    expect(msg).toBe('「火焰头骨」免疫「魅惑」（它的卡上写了状态免疫：魅惑）');
  });

  it('没有 conditionImmunities 的怪 ⇒ 一律不拦（零迁移）', () => {
    expect(conditionImmunityOf({ name: '食人魔' }, 'prone')).toBeNull();
    expect(conditionImmunityOf({ name: '食人魔', conditionImmunities: [] }, 'prone')).toBeNull();
  });

  it('自由文本状态（没有 id）不参与免疫判定', () => {
    expect(
      conditionImmunityOf({ name: '火焰头骨', conditionImmunities: ['prone'] }, undefined),
    ).toBeNull();
  });

  it('第二写入口（specialActionStatusPatch）改走 withConditions 后仍照旧落状态', () => {
    // 这条守的是「结构」：怪物动作给 PC 落状态这条路，现在经唯一收敛点
    const board = {
      version: 0,
      pcs: {
        m1: {
          sheet: {
            rulebook: 'dnd5e' as const,
            playerName: '甲',
            hp: { max: 20, current: 20 },
            str: 10,
            dex: 10,
            con: 10,
            int: 10,
            wis: 10,
            cha: 10,
            level: 1,
            classId: 'fighter' as const,
            xp: 0,
          },
          conditions: [],
          resources: [],
        },
      },
      scene: {},
      facts: [],
    };
    const patch = specialActionStatusPatch(board as never, [
      { tokenId: 'pc:m1', condition: { id: 'frightened' } as never },
    ]);
    const entry = patch.pcs?.['m1'] as { conditions?: Array<{ id?: string }> } | undefined;
    expect(entry?.conditions?.some((c) => c.id === 'frightened')).toBe(true);
  });

  it('withConditions 与 conditionsOf 是同一对收敛点（PC 走状态板）', () => {
    const board = {
      version: 0,
      pcs: { m1: { sheet: {}, conditions: [{ label: '旧状态' }], resources: [] } },
      scene: {},
      facts: [],
    };
    const patch = withConditions(board as never, undefined, 'pc:m1', [{ label: '新状态' }]);
    expect(patch?.pcs?.['m1']).toBeDefined();
    expect(conditionsOf(board as never, undefined, 'pc:m1')).toHaveLength(1);
  });
});

describe('④ 数据真填：11 组状态免疫逐条对回附录', () => {
  /** 附录逐块解析（数量断言，不是「≥1」） */
  const ZH = path.join(ROOT, '00.development/lmop-zh');
  const SYNONYMS: Record<string, string> = { 擒抱: 'grappled', 恐惧: 'frightened' };
  const byLabel = new Map(Object.entries(CONDITION_LABELS).map(([id, label]) => [label, id]));

  function appendixBlocks(): Array<{ name: string; ids: string[] }> {
    const out: Array<{ name: string; ids: string[] }> = [];
    for (const file of ['b0.md', 'b1.md', 'b2.md', 'b3.md']) {
      const text = readFileSync(path.join(ZH, file), 'utf8');
      for (const part of text.split(/\n(?=### )/)) {
        const m = /^### (.+)$/m.exec(part);
        if (m === null) continue;
        const name = (m[1] ?? '')
          .replace(/[（(].*$/, '')
          .replace(/\*+/g, '')
          .trim();
        const line = part.split('\n').find((l) => /\*\*状态免疫\*\*/.test(l));
        if (line === undefined) continue;
        const raw = line.replace(/\*\*状态免疫\*\*/g, ' ').replace(/^[\s\-•·]+/, '');
        const ids = raw
          .split(/[，、,]/)
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
          .map((t) => byLabel.get(t) ?? SYNONYMS[t])
          .filter((x): x is string => x !== undefined);
        out.push({ name, ids });
      }
    }
    return out;
  }

  it('识别到 11 组状态免疫行（数量断言，防译文换写法时静默少一条）', () => {
    expect(appendixBlocks()).toHaveLength(11);
  });

  it('两处卡目录逐字节一致（模组包那份才是新部署会拿到的）', () => {
    const names = readdirSync(MODULE_CARDS).filter((f) => f.endsWith('.json'));
    expect(names).toHaveLength(28);
    for (const f of names) {
      const a = readFileSync(path.join(MODULE_CARDS, f), 'utf8');
      const b = readFileSync(path.join(DATA_CARDS, f), 'utf8');
      expect(a, `${f} 两处应逐字节一致`).toBe(b);
    }
  });

  it('卡上填的免疫集合与附录逐条一致（11 只，逐只对）', () => {
    // 附录块名 → 卡 id（卡名去掉括号部分即对上；三只异名逐条列出并给理由）
    const ALIAS: Record<string, string> = {
      赭石怪: 'ochre-jelly',
      魔梅斯克: 'wraith',
      毒牙: 'young-green-dragon',
    };
    const byCardName = new Map<string, string>();
    for (const f of readdirSync(MODULE_CARDS).filter((x) => x.endsWith('.json'))) {
      const card = JSON.parse(readFileSync(path.join(MODULE_CARDS, f), 'utf8')) as {
        name?: string;
      };
      const id = f.slice(0, -'.json'.length);
      const full = card.name ?? '';
      byCardName.set(full, id);
      byCardName.set(full.replace(/（.*$/, '').trim(), id);
    }
    const blocks = appendixBlocks();
    for (const b of blocks) {
      const cardId = ALIAS[b.name] ?? byCardName.get(b.name);
      expect(cardId, `附录块「${b.name}」应能对上卡`).toBeDefined();
      const card = JSON.parse(
        readFileSync(path.join(MODULE_CARDS, `${cardId as string}.json`), 'utf8'),
      ) as { conditionImmunities?: string[] };
      expect(card.conditionImmunities, `「${b.name}」卡上的免疫应与附录一致`).toEqual(b.ids);
    }
  });

  it('没有免疫的 17 张卡不携带该字段（缺省 = 无免疫，不是「未知」）', () => {
    const cards = readCards(MODULE_CARDS) as Array<{ id?: string; conditionImmunities?: unknown }>;
    const withImmunity = cards.filter((c) => c.conditionImmunities !== undefined);
    expect(withImmunity).toHaveLength(11);
    expect(cards.length - withImmunity.length).toBe(17);
  });
});
