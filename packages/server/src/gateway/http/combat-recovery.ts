import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { stableRecovery } from '../../domain/combat/death.js';
import { createDiceAuditor } from '../../domain/dice/audit.js';
import { rollDice } from '../../domain/dice/evaluator.js';
import { createCsprngRandom } from '../../domain/dice/random.js';
import { createRuleBook, ruleBookIdOf } from '../../domain/rulebook/index.js';
import { readRoomFile } from '../../domain/session/rooms.js';
import { readSession } from '../../domain/session/sessions.js';
import { applyStatePatch, readStateBoard, saveStateBoard } from '../../domain/stateboard/board.js';
import { hpPatch } from '../../domain/stateboard/engine-writes.js';

/**
 * 稳定恢复接口（M21，T-M21-04）：把「伤势稳定的角色经过 1d4 小时后恢复 1 点生命」
 * 做成可被 Host 显式触发的一次结算。
 *
 * 背景：`domain/combat/death.ts` 的 `stableRecovery()` 此前零调用方——稳定只写在
 * 死亡豁免计数上，角色永远不会「醒」。本路由是它唯一的调用点。
 *
 * 两条红线：
 * 1. **不掷骰的地方不掷，掷骰的地方必须 CSPRNG**：1d4 走 `rollDice(..., random:
 *    createCsprngRandom())` 并 `recordDice` 落审计（CODING_STANDARDS §2.2 服务端权威），
 *    绝不 `Math.random`、也不接受客户端传小时数。
 * 2. **不引入定时器**：恢复由 Host 手动触发，不按真实时间自动推进（ADR-3-06 / M14 决议 3）。
 *    规则书里「1d4 小时后」是叙事时间，服务端只结算这一次，何时推进由 Host 决定。
 *
 * 鉴权沿用管理面口径（与 combat-tools.ts / monsters.ts 同一把锁）：
 * AIDLE_ADMIN_TOKEN 设置后要求 `X-Admin-Token` 头，未设置则放行。
 */

/** 请求体：**只接受显式的单个 tokenId**，不做批量（避免一次误触恢复全队） */
const RecoverStableBodySchema = z.object({
  tokenId: z.string().min(1),
});

function firstIssueMessage(error: z.ZodError): string {
  const issue = error.issues[0]!;
  const path = issue.path.join('.');
  return path === '' ? issue.message : path + ': ' + issue.message;
}

export interface CombatRecoveryRouteDeps {
  layout: DataLayout;
  /** undefined 表示管理面不启用门禁（与 dnd2024.ts 同源） */
  adminToken?: string;
}

export function registerCombatRecoveryRoutes(
  app: FastifyInstance,
  deps: CombatRecoveryRouteDeps,
): void {
  const { layout, adminToken } = deps;

  // 骰子审计流水：与网关同一份 data/logs/audit-dice.jsonl。
  // 路由级单实例（懒打开文件句柄），关服时统一关闭，避免每次请求泄漏句柄。
  const auditor = createDiceAuditor(layout);
  app.addHook('onClose', async () => {
    await auditor.close();
  });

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

  app.post(
    '/rooms/:roomId/combat/recover-stable',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { roomId } = req.params as { roomId: string };

      const parsed = RecoverStableBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ code: 'E-RULE-01', message: firstIssueMessage(parsed.error) });
      }
      const { tokenId } = parsed.data;

      // ① 房间与会话：没有活跃会话就没有可写的状态板
      const room = await readRoomFile(layout, roomId);
      if (!room) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
      if (!room.activeSessionId) {
        return reply.code(400).send({ code: 'E-RULE-01', message: '尚未开团，没有可恢复的角色' });
      }
      const session = await readSession(layout, roomId, room.activeSessionId);
      if (!session) return reply.code(404).send({ code: 'E-ROOM-01', message: '会话不存在' });

      // ② tokenId 只接受角色令牌 pc:<key>
      if (!tokenId.startsWith('pc:')) {
        return reply
          .code(400)
          .send({ code: 'E-RULE-01', message: 'tokenId 必须形如 pc:<key>（本接口只恢复角色）' });
      }
      const key = tokenId.slice('pc:'.length);
      if (key === '') {
        return reply.code(400).send({ code: 'E-RULE-01', message: 'tokenId 缺少角色键' });
      }

      // ③ 角色卡校验：必须是 5e 卡、0 血、已稳定且未死亡
      const board = await readStateBoard(layout, roomId, room.activeSessionId);
      const pc = board.pcs[key];
      if (!pc) {
        return reply.code(400).send({ code: 'E-RULE-01', message: '状态板上找不到该角色' });
      }
      const sheet = pc.sheet;
      if (sheet.rulebook !== 'dnd5e') {
        return reply.code(400).send({ code: 'E-RULE-01', message: '只有 5e 角色卡适用稳定恢复' });
      }
      if (sheet.hp.current !== 0) {
        return reply
          .code(400)
          .send({ code: 'E-RULE-01', message: `角色生命值为 ${sheet.hp.current}，不需要稳定恢复` });
      }
      const deathSaves = sheet.deathSaves;
      if (deathSaves?.dead === true) {
        return reply.code(400).send({ code: 'E-RULE-01', message: '角色已经死亡，无法恢复' });
      }
      if (deathSaves?.stable !== true) {
        return reply
          .code(400)
          .send({ code: 'E-RULE-01', message: '角色伤势尚未稳定，不能进行稳定恢复' });
      }

      // ④ 掷 1d4（服务端 CSPRNG）并落审计。规则书仅用于会话一致性，1d4 无判定后缀。
      const rulebook = createRuleBook(ruleBookIdOf(session.rulebook), {
        nat20Rule: session.settings.nat20Rule,
        genericRule: session.genericRule,
      });
      const roll = rollDice('1d4', { random: createCsprngRandom(), rulebook });
      await auditor.record({
        roomId,
        sessionId: room.activeSessionId,
        actor: null,
        hidden: false,
        expr: roll.expr,
        rolls: roll.rolls,
        kept: roll.kept,
        total: roll.total,
        check: roll.check,
      });

      // ⑤ 小时数取**单颗 d4 的实际面值**：1d4 无调整值，roll.total 即该面值。
      //    （`ParsedRoll.raw` 是表达式原文 `"1d4"`，不是数字，不能拿它算小时。）
      const { hours } = stableRecovery(roll.total);

      // ⑥ 落板：治疗 1 点 → HP=1；hpPatch 在「0 血 → 有血」时会顺带清空死亡豁免、
      //    移除 unconscious（engine-writes.ts 的既有口径，此处不重复实现）。
      const patched = hpPatch(board, key, 'heal', { ...roll, total: 1 });
      if (!patched.ok) {
        // pc 已在上面校验过存在且为 5e 卡，理论上不会走到这里；防御性兜底避免 500
        return reply.code(400).send({ code: 'E-RULE-01', message: '无法结算该角色的生命值' });
      }
      const lock = applyStatePatch(board, patched.patch, board.version);
      if (!lock.ok) {
        return reply.code(409).send({ code: 'E-ST-01', message: '状态板版本冲突，请重试' });
      }
      await saveStateBoard(layout, roomId, room.activeSessionId, lock.next);

      return { ok: true, hours, hp: 1 };
    },
  );
}
