import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseSkillProficiencies, skillProficiencyTextOf } from '@behindveil/shared';

/**
 * 职业技能熟练：可选清单（M25 / P2-13）。
 *
 * ## 现场
 * `bard.json` 的 `skillProficiencies` 写的是 **「任选3项（见第一章）」——一句指路的话**，
 * 其余 6 个职业都是枚举。后果：**诗人在界面上拿不到可选技能清单**（别的职业都能列出来）。
 *
 * ## 回核原文（不凭记忆）
 * `00.development/refs/DND5e_chm_full/玩家手册2024/角色职业/吟游诗人/吟游诗人.htm`
 * 的「吟游诗人核心特质」表写着：
 * ```
 * 技能熟练Skill Proficiencies  任选3项 （见第一章）
 * ```
 * 而「第一章」的技能表（`进行游戏/熟练.htm`）恰好就是那 **18 项** →
 * 即「**任意 3 项技能**」，所以数据里把 18 项列全（不是子集）。
 *
 * ## 这个文件守什么
 * 1. 两种写法都可解析：**枚举**（`运动、察觉`）与**可选**（`任选3项：…`）；
 * 2. 指路的话与空串**响亮报错**（不许再让「一句话」静默变成「没有可选技能」）；
 * 3. **所有职业**（examples 与 data 两处）的 `skillProficiencies` 都能解析，且每个名字都能被
 *    引擎查到（接 task-31 的技能表）；
 * 4. 界面那一步真能列出「任选 3 项 + 18 项候选」。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_DIST = path.join(ROOT, 'packages/server/dist');

const { unknownSkillNamesOf } = (await import(
  pathToFileURL(path.join(SERVER_DIST, 'domain/rulebook/dnd5e.js')).href
)) as { unknownSkillNamesOf(skills: readonly string[]): string[] };

const { classSkillProficiencyRows, fetchClassProficiencyText } = (await import(
  pathToFileURL(path.join(ROOT, 'packages/web/src/pc-sheet.ts')).href
)) as {
  classSkillProficiencyRows(text: string): Array<{
    label: string;
    value: string;
    note?: string;
    tone?: string;
  }>;
  fetchClassProficiencyText(input: {
    classId: string;
    adminToken: string;
    fetchImpl?: typeof fetch;
  }): Promise<{ ok: boolean; text?: string; message?: string }>;
};

/** 18 项技能（PHB 2024「技能」表，与 task-31 的引擎表逐条同源） */
const EIGHTEEN_SKILLS = [
  '特技',
  '驯兽',
  '奥秘',
  '运动',
  '欺瞒',
  '历史',
  '洞悉',
  '威吓',
  '调查',
  '医药',
  '自然',
  '察觉',
  '表演',
  '游说',
  '宗教',
  '巧手',
  '隐匿',
  '求生',
];

const classFile = (dir: string, id: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path.join(ROOT, dir, 'dnd2024/classes', `${id}.json`), 'utf8')) as Record<
    string,
    unknown
  >;

describe('技能熟练的两种写法：枚举 / 可选', () => {
  it('枚举：字符串本身就是清单', () => {
    const parsed = parseSkillProficiencies('运动、察觉、历史、游说');
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.value).toEqual({
      kind: 'fixed',
      skills: ['运动', '察觉', '历史', '游说'],
    });
  });

  it('可选：`选择2项：…` / `任选3项：…` 都认，数量也解析出来', () => {
    const a = parseSkillProficiencies('选择2项：运动、洞悉、威吓');
    expect(a.ok && a.value).toEqual({ kind: 'choose', count: 2, skills: ['运动', '洞悉', '威吓'] });
    const b = parseSkillProficiencies('任选3项：特技、驯兽、奥秘');
    expect(b.ok && b.value).toEqual({ kind: 'choose', count: 3, skills: ['特技', '驯兽', '奥秘'] });
  });

  it('指路的话（旧 bard 写法）→ 响亮报错，并引用原文', () => {
    const parsed = parseSkillProficiencies('任选3项（见第一章）');
    expect(parsed.ok).toBe(false);
    expect(parsed.ok === false && parsed.message).toContain('任选3项（见第一章）');
    expect(parsed.ok === false && parsed.message).toMatch(/技能名|清单/);
  });

  it('空串 → 报错（不能悄悄当成「没有可选技能」）', () => {
    const parsed = parseSkillProficiencies('   ');
    expect(parsed.ok).toBe(false);
    expect(parsed.ok === false && parsed.message).toContain('空');
  });

  it('数量与候选数对不上 → 报错', () => {
    const parsed = parseSkillProficiencies('任选3项：运动、察觉');
    expect(parsed.ok).toBe(false);
    expect(parsed.ok === false && parsed.message).toContain('对不上');
  });

  it('反向写法（形状 → 人话）与解析口径一致', () => {
    expect(skillProficiencyTextOf({ kind: 'fixed', skills: ['运动'] })).toBe('运动');
    expect(skillProficiencyTextOf({ kind: 'choose', count: 3, skills: ['运动', '察觉'] })).toBe(
      '任选 3 项：运动、察觉',
    );
  });
});

describe('诗人：可选清单补齐（回核原文）', () => {
  it('bard.json 是「任选 3 项」，候选就是那 18 项技能', () => {
    for (const dir of ['examples', 'data']) {
      const bard = classFile(dir, 'bard');
      const parsed = parseSkillProficiencies(String(bard['skillProficiencies'] ?? ''));
      expect(parsed.ok, `${dir}/bard.json 解析失败`).toBe(true);
      expect(parsed.ok && parsed.value.kind).toBe('choose');
      expect(parsed.ok && parsed.value.kind === 'choose' && parsed.value.count).toBe(3);
      expect(parsed.ok && parsed.value.skills).toEqual(EIGHTEEN_SKILLS);
    }
  });

  it('examples 与 data 的 bard.json 逐字节一致', () => {
    const a = readFileSync(path.join(ROOT, 'examples/dnd2024/classes/bard.json'));
    const b = readFileSync(path.join(ROOT, 'data/dnd2024/classes/bard.json'));
    expect(a.equals(b)).toBe(true);
  });

  it('其余 6 个职业的可选清单不受影响（表驱动逐条）', () => {
    const expected: Record<string, { count: number; skills: string[] }> = {
      cleric: { count: 2, skills: ['历史', '洞悉', '医药', '游说', '宗教'] },
      druid: {
        count: 2,
        skills: ['奥秘', '驯兽', '洞悉', '医药', '自然', '察觉', '宗教', '求生'],
      },
      fighter: {
        count: 2,
        skills: ['特技', '驯兽', '运动', '历史', '洞悉', '威吓', '游说', '察觉', '求生'],
      },
      paladin: { count: 2, skills: ['运动', '洞悉', '威吓', '医药', '游说', '宗教'] },
      rogue: {
        count: 4,
        skills: ['特技', '运动', '欺瞒', '洞悉', '威吓', '调查', '察觉', '游说', '巧手', '隐匿'],
      },
      sorcerer: { count: 2, skills: ['奥秘', '欺瞒', '洞悉', '威吓', '游说', '宗教'] },
    };
    for (const [id, want] of Object.entries(expected)) {
      const parsed = parseSkillProficiencies(
        String(classFile('examples', id)['skillProficiencies']),
      );
      expect(parsed.ok, `${id} 解析失败`).toBe(true);
      expect(parsed.ok && parsed.value.kind, id).toBe('choose');
      expect(parsed.ok && parsed.value.kind === 'choose' && parsed.value.count, id).toBe(
        want.count,
      );
      expect(parsed.ok && parsed.value.skills, id).toEqual(want.skills);
    }
  });
});

describe('守卫：所有职业的 skillProficiencies 都能解析（不许再有指路的话）', () => {
  it('examples 与 data 的每个职业都解析成功，且每个名字引擎都认得', () => {
    const ids = ['bard', 'cleric', 'druid', 'fighter', 'paladin', 'rogue', 'sorcerer', 'wizard'];
    for (const dir of ['examples', 'data']) {
      for (const id of ids) {
        const text = String(classFile(dir, id)['skillProficiencies'] ?? '');
        const parsed = parseSkillProficiencies(text);
        expect(parsed.ok, `${dir}/${id}: 「${text}」解析失败`).toBe(true);
        if (parsed.ok) {
          expect(unknownSkillNamesOf(parsed.value.skills), `${dir}/${id}`).toEqual([]);
        }
      }
    }
  });
});

describe('界面：真能列出「任选 3 项 + 候选」', () => {
  it('诗人那行带着「任选 3 项」与 18 项候选', () => {
    const bard = classFile('examples', 'bard');
    const rows = classSkillProficiencyRows(String(bard['skillProficiencies']));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.label).toBe('技能熟练（任选 3 项）');
    expect(rows[0]!.value).toBe(EIGHTEEN_SKILLS.join('、'));
    expect(rows[0]!.note).toBe('共 18 项可选');
  });

  it('枚举职业照原样列出', () => {
    const rows = classSkillProficiencyRows('运动、察觉、历史');
    expect(rows).toEqual([{ label: '技能熟练', value: '运动、察觉、历史' }]);
  });

  it('解析不出来 → warn 行把原因写在界面上（不是空白）', () => {
    const rows = classSkillProficiencyRows('任选3项（见第一章）');
    expect(rows[0]!.tone).toBe('warn');
    expect(rows[0]!.value).toContain('任选3项（见第一章）');
  });

  it('拉职业数据的请求形状（URL / 令牌头 / 失败原因）', async () => {
    const calls: Array<{ url: string; token: string | null }> = [];
    const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(url), token: headers['X-Admin-Token'] ?? null });
      return new Response(JSON.stringify({ skillProficiencies: '任选3项：特技、驯兽、奥秘' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const ok = await fetchClassProficiencyText({
      classId: 'bard',
      adminToken: 'tok-1',
      fetchImpl: fakeFetch,
    });
    expect(ok.ok).toBe(true);
    expect(ok.text).toBe('任选3项：特技、驯兽、奥秘');
    expect(calls[0]!.url).toBe('/dnd2024/classes/bard');
    expect(calls[0]!.token).toBe('tok-1');

    const missing = await fetchClassProficiencyText({
      classId: 'bard',
      adminToken: '',
      fetchImpl: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
    });
    expect(missing.ok).toBe(false);
    expect(missing.message).toContain('skillProficiencies');
  });
});
