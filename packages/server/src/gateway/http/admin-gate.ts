import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * 管理面门禁（部署级凭证）——**唯一实现**（M25 / P2-15）。
 *
 * ## 为什么要有这个文件
 * 这段逻辑此前在 `gateway/http/` 下**每个路由文件各抄一份**（16 个文件）。
 * 后果不是「丑」：**改一次策略要改 16 个文件，漏一个就是一处不受管辖的管理接口，
 * 而它不会报错，只会静默放行**——与 `itemId` 枚举漂移、`Content-Type` 第二份拷贝是同一类病。
 *
 * 而且**它已经漂了**：抽出来的时候发现，16 份里的 `code` 分成 7 种
 * （`E-ROOM-01`×6、`E-RULE-01`×4、`E-CARD-01`、`E-LLM-01`、`E-MOD-01`、`E-MON-01`、`E-PC-01`），
 * 只有 `message` 逐字一样。统一取 `E-ROOM-01`（多数派，也是决议 ② 的出处那个文件）。
 * 所以「16 份逐字相同」本身就是个**没被验证过**的印象——这正是要靠唯一实现消灭的东西。
 *
 * ## 口径（决议 ②）
 * - `AIDLE_ADMIN_TOKEN` **未设**（undefined）→ 门禁不启用，**全部管理接口放行**
 *   （零配置自托管）；
 * - **设了** → 除 `/healthz`（存活探针）以外的管理接口都要 `X-Admin-Token` 头且逐字相等；
 *   不对就 **401 `E-ROOM-01` + 「管理面需要 X-Admin-Token 令牌」**。
 *   ⚠️ 文案与 code **别改**：UI 的 401 提示与用例都认它（`packages/web/src/admin-hint.ts` 是文案的那一端）。
 *
 * ## ⚠️ 一条容易误判的边界：**副 Host 与部署令牌不是同一层**
 * - `AIDLE_ADMIN_TOKEN` 是**部署级**凭证——管的是「谁能碰管理面」；
 * - 副 Host 是**牌桌级**角色——管的是「谁能裁决这一桌」。
 *
 * 所以：**在设了部署令牌的部署里，副 Host 点管理动作会被 401 挡住——这不是缺陷，是既定边界**
 * （`rooms.ts` 里那条决议注释就是它的出处）。
 * **不要**在这里给副 Host 开后门：那属于**权限裁决**，不归门禁层；把两个层次混在一起，
 * 后果是「部署令牌」这套凭证的语义悄悄变成「牌桌身份」，再也说不清谁能碰管理面。
 *
 * **真要把两者打通，正确入口是牌桌级角色的判定**（`rooms.ts` / `socket.ts` 里 host / co-host
 * 的身份解析）——即先产品裁决「副 Host 算不算管理面操作者」，再决定它要不要出示令牌。
 * 改这一层之前，UI 侧的正确做法是**把人话提示给到位**（见 `admin-hint.ts`）。
 *
 * ## 用法（每个路由文件只留一行接线）
 * ```ts
 * const { layout, adminToken } = deps;
 * const requireAdmin = makeRequireAdmin(adminToken);
 * app.post('/x', { preHandler: requireAdmin }, handler);
 * ```
 */
export type AdminPreHandler = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

/** 按部署令牌造一个 preHandler；`undefined` = 门禁不启用（全部放行） */
export function makeRequireAdmin(adminToken: string | undefined): AdminPreHandler {
  return async (req, reply) => {
    if (adminToken === undefined) return undefined;
    if (req.headers['x-admin-token'] !== adminToken) {
      return reply.code(401).send({ code: 'E-ROOM-01', message: '管理面需要 X-Admin-Token 令牌' });
    }
    return undefined;
  };
}
