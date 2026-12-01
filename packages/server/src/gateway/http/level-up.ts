import type { FastifyInstance } from 'fastify';
import { makeRequireAdmin } from './admin-gate.js';
import { z } from 'zod';
import type { StateBoardPc } from '@behindveil/shared';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { loadDnd2024Data } from '../../domain/dnd2024/library.js';
import { applyLevelUp } from '../../domain/dnd2024/level-up.js';
import { loadSpellSlots } from '../../domain/dnd2024/spells.js';
import { readRoomFile } from '../../domain/session/rooms.js';
import { applyStatePatch, readStateBoard, saveStateBoard } from '../../domain/stateboard/board.js';

/**
 * 升级写路径（M25 / P0-2）：`POST /rooms/:roomId/pcs/:memberId/level-up`。
 *
 * ## 为什么是 REST 而不是 socket 事件
 *
 * 1. 升级是 Host 的**低频管理动作**（一幕一次），不是每回合都发生的桌上动作；
 * 2. 同一族的 `/dnd2024/level-up/advice` 与 `/plan` 已经在 REST 侧，放在一起口径统一；
 * 3. 另一条工作线正在 `protocol.ts` 里加休息事件——REST 端点天然避开那处冲突。
 *
 * ## 红线
 *
 * 客户端**不能传任何数值**：body 只有 `toLevel`（一个「升到几级」的意图），等级、熟练
 * 加值、生命值、法术位全部由服务端按 `data/dnd2024` 的规则表算出（CODING_STANDARDS §2.2）。
 *
 * ## 与建议接口的分工
 *
 * `/dnd2024/level-up/advice` 回答「这一级该拿什么专长/加点」（可以争论）；
 * 本路由回答「把等级真的加上去」（不可争论）。升级**不要求 XP 达标**——按幕升级的
 * 模组（LMoP）由 Host 在幕末点一下，XP 只是记录，不是门槛。
 *
 * 鉴权沿用管理面口径（与 combat-recovery.ts / monsters.ts 同一把锁）：
 * AIDLE_ADMIN_TOKEN 设置后要求 `X-Admin-Token` 头，未设置则放行。
 */

/** 请求体只允许一个意图：升到几级。缺省 = 当前 +1 */
const LevelUpBodySchema = z.object({
  toLevel: z.number().int().optional(),
});

function firstIssueMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return '请求体不合法';
  const path = issue.path.join('.');
  return path === '' ? issue.message : `${path}: ${issue.message}`;
}

export interface LevelUpRouteDeps {
  layout: DataLayout;
  /** undefined 表示管理面不启用门禁（与 dnd2024.ts 同源） */
  adminToken?: string;
}

export function registerLevelUpRoutes(app: FastifyInstance, deps: LevelUpRouteDeps): void {
  const { layout, adminToken } = deps;

  const requireAdmin = makeRequireAdmin(adminToken);

  app.post(
    '/rooms/:roomId/pcs/:memberId/level-up',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { roomId, memberId } = req.params as { roomId: string; memberId: string };

      const parsed = LevelUpBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ code: 'E-RULE-01', message: firstIssueMessage(parsed.error) });
      }

      // ① 房间与会话：没有活跃会话就没有可写的状态板
      const room = await readRoomFile(layout, roomId);
      if (!room) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
      if (!room.activeSessionId) {
        return reply.code(400).send({ code: 'E-RULE-01', message: '尚未开团，没有可升级的角色' });
      }

      // ② 角色必须在状态板上（开团前声明的 PC 在开团时才进板）
      const board = await readStateBoard(layout, roomId, room.activeSessionId);
      const pc = board.pcs[memberId];
      if (!pc) {
        return reply.code(400).send({
          code: 'E-RULE-01',
          message: '状态板上找不到该角色（开团前声明的角色要开团后才进状态板）',
        });
      }
      const sheet = pc.sheet;
      if (sheet.rulebook !== 'dnd5e') {
        return reply.code(400).send({ code: 'E-RULE-01', message: '只有 D&D 5e 角色卡能升级' });
      }
      // 缺职业就缺生命骰与固定生命值：不猜（猜一份等于服务端编数值）
      const classId = sheet.classId;
      if (classId === undefined) {
        return reply.code(400).send({
          code: 'E-RULE-01',
          message:
            '这张角色卡没有填职业（classId），无法确定生命骰与升级数值；请先在角色卡上补职业',
        });
      }

      // ③ 规则数据：升级表与职业表缺一不可
      const data = await loadDnd2024Data(layout);
      if (!data.progression) {
        return reply.code(404).send({ code: 'E-RULE-01', message: '升级表未装载' });
      }
      const cls = data.classes.get(classId);
      if (!cls) {
        return reply.code(404).send({ code: 'E-RULE-01', message: `职业数据未装载：${classId}` });
      }

      // ④ 算升级（跳级/降级/越界在这里被拒，且拒绝时不产生任何副作用）
      const slots = await loadSpellSlots(layout);
      const result = applyLevelUp({
        sheet,
        resources: pc.resources,
        cls,
        table: data.progression,
        slots,
        ...(parsed.data.toLevel !== undefined ? { toLevel: parsed.data.toLevel } : {}),
      });
      if (!result.ok) {
        return reply.code(400).send({ code: 'E-RULE-01', message: result.reason });
      }

      // ⑤ 落板：整体覆盖该 PC 一条，但**从现有条目展开**——`hitDice` / `lastLongRestAt`
      //    是休息系统的字段，只带 sheet+resources 会把它们静默抹掉（pcs 是同键整体覆盖语义）
      const nextPc: StateBoardPc = { ...pc, sheet: result.sheet, resources: result.resources };
      if (pc.hitDice !== undefined) {
        // 每升一级多一颗生命骰（5e）；已花颗数不动
        nextPc.hitDice = { total: Math.min(20, pc.hitDice.total + 1), used: pc.hitDice.used };
      }
      const lock = applyStatePatch(board, { pcs: { [memberId]: nextPc } }, board.version);
      if (!lock.ok) {
        return reply.code(409).send({ code: 'E-ST-01', message: '状态板版本冲突，请重试' });
      }
      await saveStateBoard(layout, roomId, room.activeSessionId, lock.next);

      return {
        ok: true,
        memberId,
        classId: result.sheet.classId,
        fromLevel: result.fromLevel,
        toLevel: result.toLevel,
        pb: { from: result.pbFrom, to: result.pbTo },
        hp: {
          maxFrom: result.hpMaxFrom,
          maxTo: result.hpMaxTo,
          current: result.sheet.hp.current,
          gained: result.hpGained,
        },
        slots: result.slots,
        slotsRebuilt: result.slotsRebuilt,
        features: result.features,
        summary: result.summary,
      };
    },
  );
}
