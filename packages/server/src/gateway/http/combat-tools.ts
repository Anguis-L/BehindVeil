import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { EncounterInputSchema, MobResolveInputSchema } from '@behindveil/shared';
import { assessEncounter } from '../../domain/encounter/assess.js';
import { resolveMobAttack } from '../../domain/mob/resolve.js';

/**
 * 战斗工具接口（M19 续作）：遭遇构建评估 + 怪群结算。
 *
 * 两个端点都是**纯计算**：不读盘、不写状态、不掷骰、不调 LLM。
 * 「这场遭遇花超没有」「8 只地精大约能打中几次」全部由规则表算出来，
 * 前端与 KP prompt 只消费结果（CODING_STANDARDS §2.2 服务端权威）。
 *
 * 鉴权沿用管理面口径（与 dnd2024.ts / rooms.ts 同一把锁）：
 * AIDLE_ADMIN_TOKEN 设置后要求 `X-Admin-Token` 头，未设置则放行。
 *
 * 请求体只用共享契约里的 Zod Schema 解析，类型从 schema 推导，不手写重复类型。
 */

function firstIssueMessage(error: z.ZodError): string {
  // Zod 契约：失败时 issues 非空。带字段路径——只说「Invalid option」使用者不知道哪一项错了
  const issue = error.issues[0]!;
  const path = issue.path.join('.');
  return path === '' ? issue.message : path + ': ' + issue.message;
}

export interface CombatToolsRouteDeps {
  /** undefined 表示管理面不启用门禁（与 dnd2024.ts 同源） */
  adminToken?: string;
}

export function registerCombatToolsRoutes(app: FastifyInstance, deps: CombatToolsRouteDeps): void {
  const { adminToken } = deps;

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

  /** 遭遇构建评估：预算 / 花费 / 剩余 / 实际难度 / 可读提示 */
  app.post('/combat/encounter/assess', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = EncounterInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-RULE-01', message: firstIssueMessage(parsed.error) });
    }
    return assessEncounter(parsed.data);
  });

  /** 怪群结算：所需骰值 / 成功数 / 伤害均值估算 */
  app.post('/combat/mob/resolve', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = MobResolveInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-RULE-01', message: firstIssueMessage(parsed.error) });
    }
    return resolveMobAttack(parsed.data);
  });
}
