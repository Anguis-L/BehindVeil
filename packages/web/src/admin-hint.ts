/**
 * 管理面 401 的**唯一**人话文案（M25 / P2-15）。
 *
 * ## 为什么单独一个文件
 * 这句话以前在**两处**逐字写着（`stores/session.ts` 私有 const + `monster-tools.ts` 的
 * `MONSTER_TOKEN_HINT`），还有一条用例断言「两份**逐字相同**」——那等于把「两处真源」
 * 制度化：**一致性靠运行期断言维持，而不是靠类型系统**。
 * 现在只有这一处定义，两边都 import（一致是**编译期事实**）。
 *
 * ## 它对应什么
 * 服务端门禁（`packages/server/src/gateway/http/admin-gate.ts`）在设了 `AIDLE_ADMIN_TOKEN`
 * 的部署里，对没带 `X-Admin-Token` 的管理请求回 **401 `E-ROOM-01`**。
 * ⚠️ 那条注释里写明的边界在这儿也成立：**副 Host 是牌桌级角色，部署令牌是部署级凭证**，
 * 所以在设了令牌的部署里副 Host 点管理动作也会被 401 挡住——**这不是 bug**，
 * 界面要做的就是把这句话说清楚（「去 KP 控制台填令牌」），而不是丢一个裸失败。
 */
export const ADMIN_TOKEN_HINT = '需要管理令牌，请在 KP 控制台填写';
