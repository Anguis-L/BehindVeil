import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ABILITY_KEYS,
  DND2024_CLASS_IDS,
  type AbilityKey,
  type CharacterBuild,
  type Dnd2024ClassId,
} from '@behindveil/shared';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { loadDnd2024Data } from '../../domain/dnd2024/library.js';
import { recommendLevelUp, xpProgress } from '../../domain/dnd2024/recommend.js';
import {
  abilityModifier,
  levelForXp,
  maxHpAtLevel,
  planLevelUp,
  proficiencyBonus,
  xpForLevel,
} from '../../domain/dnd2024/progression.js';
import { adviseCombat } from '../../domain/dnd2024/combat-advisor.js';
import {
  loadClassSpells,
  loadSpellLibrary,
  maxSpellLevelFor,
} from '../../domain/dnd2024/spells.js';
import { loadSubclasses, subclassLevelOf } from '../../domain/dnd2024/subclasses.js';
import { readRoomFile } from '../../domain/session/rooms.js';
import { readStateBoard } from '../../domain/stateboard/board.js';
import { readRoomRoster } from '../../domain/stateboard/declare.js';

/**
 * D&D 2024 规则接口（M16）。
 *
 * 提供三类能力：
 * - 规则数据查询（职业/升级表）：只读，供前端展示与调试；
 * - 升级建议：给定职业与当前属性，返回确定值 + 推荐（含理由）；
 * - 战斗建议：读状态板真实数字，返回局面评估与动作建议。
 *
 * 全部不需要 AI 参与，也不写任何状态——这是「规则交给代码」的落点。
 */

const AbilitiesSchema = z.object({
  str: z.number().int(),
  dex: z.number().int(),
  con: z.number().int(),
  int: z.number().int(),
  wis: z.number().int(),
  cha: z.number().int(),
});

const BuildSchema = z.object({
  classId: z.enum(DND2024_CLASS_IDS),
  level: z.number().int().min(1).max(20),
  xp: z.number().int().nonnegative().optional(),
  subclass: z.string().max(40).optional(),
  abilityScoreIncreases: z.partialRecord(z.enum(ABILITY_KEYS), z.number().int()).optional(),
  feats: z.array(z.string().max(60)).optional(),
});

const LevelUpAdviceRequestSchema = z.object({
  build: BuildSchema,
  abilities: AbilitiesSchema,
});

function firstIssueMessage(error: z.ZodError): string {
  // 带字段路径：只说「Invalid option」玩家不知道哪一项错了
  const issue = error.issues[0];
  if (!issue) return '请求体不合法';
  const path = issue.path.join('.');
  return path === '' ? issue.message : path + ': ' + issue.message;
}

export interface Dnd2024RouteDeps {
  layout: DataLayout;
  adminToken?: string;
}

export function registerDnd2024Routes(app: FastifyInstance, deps: Dnd2024RouteDeps): void {
  const { layout, adminToken } = deps;

  const requireAdmin = async (
    req: { headers: Record<string, unknown> },
    reply: { code(statusCode: number): { send(payload: unknown): unknown } },
  ): Promise<unknown> => {
    if (adminToken === undefined) return undefined;
    if (req.headers['x-admin-token'] !== adminToken) {
      return reply.code(401).send({ code: 'E-RULE-01', message: '管理面需要 X-Admin-Token 令牌' });
    }
    return undefined;
  };

  /** 职业一览（前端选择器用，只给摘要） */
  app.get('/dnd2024/classes', { preHandler: requireAdmin }, async () => {
    const data = await loadDnd2024Data(layout);
    return [...data.classes.values()].map((c) => ({
      id: c.id,
      name: c.name,
      hitDie: c.hitDie,
      primaryAbility: c.primaryAbility,
      spellcasting: c.spellcasting ?? null,
      featureCount: c.levels.reduce((n, l) => n + l.features.length, 0),
    }));
  });

  /** 单个职业完整数据（含 20 级特性表） */
  app.get('/dnd2024/classes/:classId', { preHandler: requireAdmin }, async (req, reply) => {
    const { classId } = req.params as { classId: string };
    if (!DND2024_CLASS_IDS.includes(classId as Dnd2024ClassId)) {
      return reply.code(404).send({ code: 'E-RULE-01', message: `未知职业：${classId}` });
    }
    const data = await loadDnd2024Data(layout);
    const cls = data.classes.get(classId as Dnd2024ClassId);
    if (!cls) {
      return reply.code(404).send({ code: 'E-RULE-01', message: '职业数据未装载' });
    }
    return cls;
  });

  /** 升级总表（XP 阈值 + 固定生命值） */
  app.get('/dnd2024/progression', { preHandler: requireAdmin }, async (_req, reply) => {
    const data = await loadDnd2024Data(layout);
    if (!data.progression) {
      return reply.code(404).send({ code: 'E-RULE-01', message: '升级表未装载' });
    }
    return data.progression;
  });

  /** 某职业的子职列表（只含特性名与等级） */
  app.get(
    '/dnd2024/classes/:classId/subclasses',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { classId } = req.params as { classId: string };
      if (!DND2024_CLASS_IDS.includes(classId as Dnd2024ClassId)) {
        return reply.code(404).send({ code: 'E-RULE-01', message: `未知职业：${classId}` });
      }
      const subs = await loadSubclasses(layout, classId as Dnd2024ClassId);
      if (subs.length === 0) {
        return reply.code(404).send({ code: 'E-RULE-01', message: '子职数据未装载' });
      }
      return {
        classId,
        subclassLevel: subclassLevelOf(subs),
        total: subs.length,
        subclasses: subs.map((s) => ({
          id: s.id,
          name: s.name,
          featureLevels: [...new Set(s.features.map((f) => f.level))].sort((a, b) => a - b),
          features: s.features,
        })),
      };
    },
  );

  /** 某职业的法术表（只含名称与结构：环阶/学派/专注/仪式） */
  app.get('/dnd2024/classes/:classId/spells', { preHandler: requireAdmin }, async (req, reply) => {
    const { classId } = req.params as { classId: string };
    if (!DND2024_CLASS_IDS.includes(classId as Dnd2024ClassId)) {
      return reply.code(404).send({ code: 'E-RULE-01', message: `未知职业：${classId}` });
    }
    const data = await loadDnd2024Data(layout);
    const cls = data.classes.get(classId as Dnd2024ClassId);
    if (!cls?.spellcasting) {
      return reply.code(404).send({ code: 'E-RULE-01', message: '该职业不是施法者' });
    }
    const list = await loadClassSpells(layout, classId as Dnd2024ClassId);
    if (!list) {
      return reply.code(404).send({ code: 'E-RULE-01', message: '法术表未装载' });
    }
    return {
      classId: list.classId,
      name: list.name,
      total: list.spells.length,
      byLevel: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((lv) => ({
        level: lv,
        count: list.spells.filter((s) => s.level === lv).length,
      })),
      spells: list.spells,
    };
  });

  /**
   * 法术机制库（M24）：391 条法术的完整机制字段，供施法界面选法术。
   *
   * 与 `/dnd2024/classes/:classId/spells`（职业法术列表，M16）不同：这个接口给的是
   * 「这道法术怎么算」（施法时间/距离/成分/持续时间/豁免/攻击/伤害/效应区域/升环），
   * 界面据此渲染施法下拉与置灰原因。
   *
   * 可选按职业过滤：`?classId=wizard` 只回法师能用的法术（含六职业外的法术时
   * `classes` 为空数组，仍会返回——玩家可能通过其他特性拿到）。
   */
  app.get('/dnd2024/spells', { preHandler: requireAdmin }, async (req, reply) => {
    const query = req.query as { classId?: string; level?: string };
    const library = await loadSpellLibrary(layout);
    if (library === null) {
      return reply.code(404).send({ code: 'E-RULE-01', message: '法术机制库未装载' });
    }
    let spells = library.spells;
    if (query.classId !== undefined) {
      if (!DND2024_CLASS_IDS.includes(query.classId as Dnd2024ClassId)) {
        return reply.code(404).send({ code: 'E-RULE-01', message: `未知职业：${query.classId}` });
      }
      spells = spells.filter((s) => s.classes.includes(query.classId as Dnd2024ClassId));
    }
    if (query.level !== undefined) {
      const level = Number(query.level);
      if (!Number.isInteger(level) || level < 0 || level > 9) {
        return reply.code(400).send({ code: 'E-RULE-01', message: `非法环阶：${query.level}` });
      }
      spells = spells.filter((s) => s.level === level);
    }
    return {
      source: library.source,
      generatedAt: library.generatedAt,
      total: spells.length,
      spells,
    };
  });

  /**
   * 升级建议：给确定值（生命值/熟练加值/新特性）+ 推荐（含理由）。
   *
   * 不写任何状态——真正升级要玩家/ Host 改卡，这里只负责「怎么升更好」。
   */
  app.post('/dnd2024/level-up/advice', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = LevelUpAdviceRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-RULE-01', message: firstIssueMessage(parsed.error) });
    }
    const data = await loadDnd2024Data(layout);
    if (!data.progression) {
      return reply.code(404).send({ code: 'E-RULE-01', message: '升级表未装载' });
    }
    const cls = data.classes.get(parsed.data.build.classId);
    if (!cls) {
      return reply.code(404).send({ code: 'E-RULE-01', message: '职业数据未装载' });
    }
    if (parsed.data.build.level >= 20) {
      return reply.code(400).send({ code: 'E-RULE-01', message: '已满级（20），无更高等级' });
    }
    const abilities = parsed.data.abilities as Record<AbilityKey, number>;
    // 有法术表就推荐具体法术名（施法者才有），没有就退回方向性提示
    const spellList = cls.spellcasting
      ? await loadClassSpells(layout, parsed.data.build.classId)
      : null;
    const subclasses = await loadSubclasses(layout, parsed.data.build.classId);
    const advice = recommendLevelUp({
      cls,
      table: data.progression,
      build: {
        ...parsed.data.build,
        xp: parsed.data.build.xp ?? 0,
        feats: parsed.data.build.feats ?? [],
      } as CharacterBuild,
      abilities,
      ...(spellList ? { spells: spellList } : {}),
      ...(subclasses.length > 0 ? { subclasses } : {}),
    });
    // 附带「升完级后的确定性数值」——前端直接展示，不需要自己算
    const conMod = abilityModifier(abilities.con);
    const nextLevel = parsed.data.build.level + 1;
    return {
      ...advice,
      derived: {
        xpForNext: xpForLevel(nextLevel, data.progression),
        levelForCurrentXp: levelForXp(parsed.data.build.xp ?? 0, data.progression),
        pb: proficiencyBonus(nextLevel, data.progression),
        maxHp: maxHpAtLevel(cls, data.progression, nextLevel, conMod),
        progress: xpProgress(parsed.data.build.xp ?? 0, data.progression),
        maxSpellLevel: cls.spellcasting
          ? maxSpellLevelFor(parsed.data.build.classId, nextLevel)
          : 0,
        subclassLevel: subclasses.length > 0 ? subclassLevelOf(subclasses) : null,
      },
    };
  });

  /** 单次升级的纯数值计划（不含建议，给自动化用） */
  app.post('/dnd2024/level-up/plan', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = z
      .object({
        classId: z.enum(DND2024_CLASS_IDS),
        level: z.number().int().min(1).max(19),
        con: z.number().int(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-RULE-01', message: firstIssueMessage(parsed.error) });
    }
    const data = await loadDnd2024Data(layout);
    if (!data.progression) {
      return reply.code(404).send({ code: 'E-RULE-01', message: '升级表未装载' });
    }
    const cls = data.classes.get(parsed.data.classId);
    if (!cls) return reply.code(404).send({ code: 'E-RULE-01', message: '职业数据未装载' });
    return planLevelUp(cls, data.progression, parsed.data.level, abilityModifier(parsed.data.con));
  });

  /**
   * 战斗建议：读房间当前状态板，给这名 PC 出建议。
   *
   * 建议全部由服务端算（不调 LLM），所以不会编数字。
   */
  app.post('/rooms/:roomId/combat/advice', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    const parsed = z.object({ pcKey: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-RULE-01', message: firstIssueMessage(parsed.error) });
    }
    const room = await readRoomFile(layout, roomId);
    if (!room?.activeSessionId) {
      return reply.code(400).send({ code: 'E-ROOM-01', message: '尚未开团，没有可分析的状态板' });
    }
    const board = await readStateBoard(layout, roomId, room.activeSessionId);
    let pc = board.pcs[parsed.data.pcKey];
    // 会话开始后才声明/载入的角色只进房间名册、还没进状态板：
    // 这时也要能给建议，否则「中途加入的玩家」永远拿不到战斗辅助。
    let effectiveBoard = board;
    if (!pc) {
      const roster = await readRoomRoster(layout, roomId);
      const declared = roster.pcs[parsed.data.pcKey];
      if (!declared) {
        return reply.code(404).send({ code: 'E-RULE-01', message: '该成员尚未声明角色' });
      }
      const synthesized = {
        sheet: declared.sheet,
        conditions: [],
        resources: [],
      } as (typeof board.pcs)[string];
      pc = synthesized;
      effectiveBoard = { ...board, pcs: { ...board.pcs, [parsed.data.pcKey]: synthesized } };
    }
    const data = await loadDnd2024Data(layout);
    const sheet = pc.sheet;
    const cls =
      sheet.rulebook === 'dnd5e' && sheet.classId !== undefined
        ? data.classes.get(sheet.classId)
        : undefined;
    // 法术机制库（M24）：有它才能给出**具体法术名**与剩余法术位，
    // 而不是「考虑用范围法术」这种念目录的建议。缺失时退回旧文案，不影响接口可用性。
    const spellLibrary = (await loadSpellLibrary(layout)) ?? undefined;
    return adviseCombat({
      board: effectiveBoard,
      pcKey: parsed.data.pcKey,
      ...(cls ? { cls } : {}),
      inInitiative: (board.scene.initiative?.order.length ?? 0) > 0,
      ...(spellLibrary !== undefined ? { spellLibrary } : {}),
    });
  });
}
