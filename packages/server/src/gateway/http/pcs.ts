import {
  PCSheetSchema,
  ROSTER_EDIT_BLOCKED_MESSAGE,
  readCardExtensions,
  type StateBoard,
  type StateBoardPc,
} from '@behindveil/shared';
import { makeRequireAdmin } from './admin-gate.js';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { readCard } from '../../domain/character/library.js';
import { passivePerceptionOf, skillValidationErrorOfSheet } from '../../domain/rulebook/dnd5e.js';
import { loadSpellSlots } from '../../domain/dnd2024/spells.js';
import { slotResourcesFrom } from '../../domain/dnd2024/spellcasting.js';
import { readMembers } from '../../domain/session/members.js';
import { readRoomFile } from '../../domain/session/rooms.js';
import { syncTokens } from '../../domain/battlemap/map.js';
import { applyStatePatch, readStateBoard, saveStateBoard } from '../../domain/stateboard/board.js';
import { FACTS_MAX_ENTRIES } from '../../domain/stateboard/engine-writes.js';
import {
  declarePc,
  readRoomRoster,
  undeclarePc,
  type DeclaredPc,
} from '../../domain/stateboard/declare.js';

/**
 * PC 声明 REST（T-M5-04，FR-01/08，SDD §5.1 开团流程）。
 *
 * 声明收敛在 Host 侧（管理面口径，与 rooms.ts 管理组一致：X-Admin-Token 门禁）——
 * v1 的写权限哲学是 Host/引擎可写（TC-FR-09-003），玩家声明由 Host 代录：
 * 玩家导入卡到卡库或报数值，Host 绑定到成员。两条声明路径：
 * - { cardId }：从卡库读玩家卡，取 extensions.aidle.pcSheet（FR-08 导入卡进名册）；
 * - { sheet }：无卡速建表直填（SDD §5.1「填写速建表」）。
 *
 * 声明属开团前准备态（rooms/:id/roster.json），开团时由 createSession 装配进
 * 状态板初始 pcs；响应体统一 AppError 形状。
 */

const DeclarePcSchema = z
  .object({
    cardId: z.string().min(1).optional(),
    sheet: PCSheetSchema.optional(),
  })
  .refine((v) => (v.cardId !== undefined) !== (v.sheet !== undefined), {
    message: 'cardId 与 sheet 二选一',
  });

function firstIssueMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  const path = issue ? issue.path.join('.') : '';
  return issue ? `${path || '(根)'}: ${issue.message}` : '请求体不合法';
}

export interface PcRouteDeps {
  layout: DataLayout;
  /** 决议 ②：来自 AIDLE_ADMIN_TOKEN；undefined 表示管理面不启用门禁 */
  adminToken: string | undefined;
}

export function registerPcRoutes(app: FastifyInstance, deps: PcRouteDeps): void {
  const { layout, adminToken } = deps;

  const requireAdmin = makeRequireAdmin(adminToken);

  /**
   * 「当前会话」的**唯一读法**（未开团 → `null`）：**把 `sessionId` 与状态板一起带出来**。
   *
   * 为什么不只返回 board：调用方随后还要用 `sessionId` 落板（`saveStateBoard`）。
   * 若让调用方自己再读一次 `room.activeSessionId`，同一个事实就有两处读法
   * ——**这条缺陷的病根正是「同一件事在不同地方各有各的说法」**。
   */
  async function activeSessionBoardOf(
    layout: DataLayout,
    roomId: string,
    room: { activeSessionId?: string | null },
  ): Promise<{ sessionId: string; board: StateBoard } | null> {
    const sessionId = room.activeSessionId;
    if (!sessionId) return null;
    return { sessionId, board: await readStateBoard(layout, roomId, sessionId) };
  }

  /**
   * **唯一判据**：这个成员是不是已经在当前会话的板上。
   *
   * `sync-to-board` 的 **409** 与 PUT/DELETE 的**名册守卫**都调它。
   * ⚠️ 共用的是**判据**、不是**文案**：两个端点拒绝的**理由不同**
   * （同步是「会覆盖会话态数据」；名册操作是「对本场角色无影响」），
   * 所以各说各的话——但它们**落在同一个判定上**。
   */
  function alreadyOnActiveBoard(board: StateBoard | null | undefined, memberId: string): boolean {
    return board !== null && board !== undefined && board.pcs[memberId] !== undefined;
  }

  /**
   * 名册操作（声明 / 撤销）的**唯一守卫**（P2-21）：被拒时返回给用户看的那句话，放行返回 `null`。
   *
   * ## 它为什么存在
   *
   * 这条不变量原先**由两层各自维护**（UI 的成员粒度禁用 + `sync` 的 409），**服务端自己不拦**：
   * 任何一层将来被改动（有人放开 UI 禁用、或加第三个入口）→ 服务端照收 201 →
   * **名册变了、本场角色仍是旧的、没有任何人报错**——正是本项目反复在杀的**静默无效**。
   * ⇒ **不变量应当落在它该在的层上成立，而不是靠所有调用方各自记得。**
   *
   * ## 三条不回归（其中第三条是这套设计能否成立的前提）
   *
   * 1. **未开团** → 放行（`activeSessionId` 为空，开团那一刻一并装配）✓；
   * 2. **开团后、该成员还没进会话**（中途加入者）→ **放行** ✓ —— 这是 P1-8 刚打开的那条路，
   *    **绝不能为加守卫而把它关回去**；
   * 3. **会话结束后**（`endSession` 会清空 `activeSessionId`，见 `domain/session/sessions.ts`）
   *    → **自动放行** ✓ —— 没有这一条，守卫会把人**锁死**：开团期间连名册都改不了，
   *    而 LMoP 是**连续多幕**，Host 为下一场调整名册是正常路径。
   *
   * 文案取自共享层（`@behindveil/shared` 的 `ROSTER_EDIT_BLOCKED_MESSAGE`）——**与界面禁用原因同源**。
   */
  /**
   * 卡上**算出来的只读值**（P2-26）—— 目前只有被动察觉。
   *
   * 为什么单独一个函数、且返回 `{ derived }` 而不是把字段摊平：
   * - **摊平会让它看起来像 `sheet` 的一部分** ⇒ 下一个人会以为它可写、可编辑 ✗；
   * - 放进 `derived` 下，语义就是「这些不是存下来的，是每次现算的」✓。
   *
   * **值必须来自 `passivePerceptionOf`**（唯一实现）——**不在这里手算** ✗
   * （否则响应里那个字段与引擎里的推导会开始漂，而那正是我们杀了一年的病）。
   * 非 dnd5e 卡（COC7 / generic）没有「被动察觉」这个口径 ⇒ **不出现 `derived` 字段**（零迁移）。
   */
  function derivedFieldsOf(sheet: unknown): { derived?: { passivePerception: number } } {
    if (
      typeof sheet !== 'object' ||
      sheet === null ||
      (sheet as { rulebook?: unknown }).rulebook !== 'dnd5e'
    ) {
      return {};
    }
    return { derived: { passivePerception: passivePerceptionOf(sheet as never) } };
  }

  async function rosterEditRefusal(
    layout: DataLayout,
    roomId: string,
    room: { activeSessionId?: string | null },
    memberId: string,
  ): Promise<string | null> {
    const active = await activeSessionBoardOf(layout, roomId, room);
    return alreadyOnActiveBoard(active?.board, memberId) ? ROSTER_EDIT_BLOCKED_MESSAGE : null;
  }

  app.get('/rooms/:roomId/pcs', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId } = req.params as { roomId: string };
    if (!(await readRoomFile(layout, roomId))) {
      return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    }
    const roster = await readRoomRoster(layout, roomId);
    return Object.entries(roster.pcs).map(([memberId, declared]) => ({
      memberId,
      ...declared,
      /**
       * **派生只读值**（P2-26）—— 刻意放在 `derived` 下、**不混进 `sheet`**：
       * 它是**算出来的**，不是存下来的；放进 `sheet` 会让下一个人以为它可写 ✗
       * （「可编辑的派生值 = 允许它与源头不一致」，那正是我们杀了一年的病）。
       *
       * 值来自 `passivePerceptionOf(sheet)`（**唯一实现**，`domain/rulebook/dnd5e.ts`）——
       * **不在这里手算一遍** ✗（否则两份实现会开始漂）。非 dnd5e 卡（COC7/generic）没有这个口径 ⇒ 不出现该字段。
       *
       * ⚠️ 它**不是突袭判定**：`combat:start` 的 `surprise` 由 Host 手选
       * （引擎有意不从被动感知推导）。这里只是**给 Host 一个可查的数**。
       */
      ...derivedFieldsOf(declared.sheet),
    }));
  });

  app.put('/rooms/:roomId/pcs/:memberId', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId, memberId } = req.params as { roomId: string; memberId: string };
    const room = await readRoomFile(layout, roomId);
    if (!room) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    const members = await readMembers(layout, roomId);
    if (!members.some((m) => m.id === memberId)) {
      return reply.code(400).send({ code: 'E-ROOM-01', message: '成员不存在：先进房再声明 PC' });
    }
    /**
     * P2-21 服务端硬守卫：开团后、且这个成员**已在当前会话的板上** → 409 拒绝。
     *
     * ⚠️ **放在 payload 解析之前是有意的**：拒绝的是「**对这个成员做名册操作**」这件事本身，
     * **与 payload 是否合法无关**——放在后面就留了一个「改 payload 绕过守卫」的形状。
     * （未开团 / 开团后还没进会话的成员都照旧放行，见 `rosterEditRefusal`。）
     */
    const refusal = await rosterEditRefusal(layout, roomId, room, memberId);
    if (refusal !== null) {
      return reply.code(409).send({ code: 'E-ROOM-01', message: refusal });
    }
    const parsed = DeclarePcSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-ROOM-01', message: firstIssueMessage(parsed.error) });
    }

    let declared: DeclaredPc;
    if (parsed.data.cardId !== undefined) {
      const found = await readCard(layout, parsed.data.cardId);
      if (!found) {
        return reply.code(400).send({ code: 'E-CARD-01', message: '角色卡不存在' });
      }
      const sheet = readCardExtensions(found.card).pcSheet;
      if (!sheet) {
        return reply.code(400).send({
          code: 'E-CARD-01',
          message: '该卡不带 pcSheet（KP 卡或社区卡未扩展），不能声明为 PC',
        });
      }
      declared = { sheet, source: 'card', cardId: found.entry.id };
    } else {
      declared = { sheet: parsed.data.sheet as DeclaredPc['sheet'], source: 'manual' };
    }

    // 技能名必须被引擎认识（M25 / P0-10）：认不出的名字过去会被当成「没有这个熟练项」
    // **静默失效**——玩家花了熟练位却拿不到加值。这里响亮拒绝，并给出人话与建议写法。
    const skillError = skillValidationErrorOfSheet(declared.sheet);
    if (skillError !== null) {
      return reply.code(400).send({ code: 'E-CARD-01', message: skillError });
    }

    const roster = await declarePc(layout, roomId, memberId, declared);
    const saved = roster.pcs[memberId];
    return reply.code(201).send({ memberId, ...saved });
  });

  app.delete('/rooms/:roomId/pcs/:memberId', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId, memberId } = req.params as { roomId: string; memberId: string };
    const room = await readRoomFile(layout, roomId);
    if (!room) {
      return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    }
    /**
     * 顺序有意：**先答「有没有可撤的」（404），再答「该不该撤」（409）**。
     * 404 是「没有这个东西」，409 是「有、但不该动」——先答前者更准确，
     * 也保住了本端点既有的 404 语义（「该成员未声明 PC」）。
     */
    const roster = await readRoomRoster(layout, roomId);
    if (roster.pcs[memberId] === undefined) {
      return reply.code(404).send({ code: 'E-ROOM-01', message: '该成员未声明 PC' });
    }
    const refusal = await rosterEditRefusal(layout, roomId, room, memberId);
    if (refusal !== null) {
      return reply.code(409).send({ code: 'E-ROOM-01', message: refusal });
    }
    if (!(await undeclarePc(layout, roomId, memberId))) {
      return reply.code(404).send({ code: 'E-ROOM-01', message: '该成员未声明 PC' });
    }
    return reply.code(204).send();
  });

  /**
   * 名册卡 → 当前状态板（M25 逃生门 C）。
   *
   * ## 为什么需要这个端点
   *
   * `PUT /rooms/:roomId/pcs/:memberId` 写的是**开团前准备态**（`roster.json`），
   * 状态板只在 `createSession` 时装配一次（见本文件顶部口径）。后果：开团后中途
   * 加入的玩家把卡绑进名册，界面显示成功，**当前会话里却始终没有这个人**——升级
   * 端点回「状态板上找不到该角色」、施法与休息也说「没有法术位/解析不到生命骰」。
   * 而平台本身是承认中途加入的（`dnd2024.ts` 的战斗建议专门为「会话开始后才声明的
   * 角色」写了名册回退，注释写着「否则中途加入的玩家永远拿不到战斗辅助」）。
   *
   * 本端点就是那把钥匙：Host 显式点一次，服务端按**与开团同一套口径**装配这名 PC
   * （sheet + 法术位铺底，见下），并走 `applyStatePatch` 的乐观锁落板。
   *
   * ## 已在板上时**拒绝**而不是覆盖
   *
   * 名册里只有那张角色卡，**没有会话态**：当前 HP、已消耗的法术位、身上的状态、
   * 生命骰池、上次长休时间都不在名册里。若允许覆盖，Host 一次误点就会把玩家掉了的
   * 血、花掉的法术位与状态全抹掉——不可逆的静默损失。而本端点要解决的真实场景
   * （中途加入）恰好是「板上还没有这个人」。所以：
   * - 板上没有该 memberId → 装配并落板（正常路径）；
   * - 板上已有该 memberId → 409 + 可读原因。改数值用状态板（既有编辑），换卡用重开团。
   *
   * ## 审计
   *
   * 服务端在状态板上追加一条 `已确立事实`（`【名册同步】…`）：它持久化、看板可见、
   * 并随 S2 进 prompt，KP 立刻知道这个人到场了。**没有**写成消息流里的一条 system
   * 消息——`seq` 由网关串行队列分配（`socket.ts`，本路由拿不到那把队列），从 REST
   * 侧另起一套 seq 会和网关的下一次 append 撞号，破坏 append-only 不变式。
   */
  app.post(
    '/rooms/:roomId/pcs/:memberId/sync-to-board',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { roomId, memberId } = req.params as { roomId: string; memberId: string };
      const room = await readRoomFile(layout, roomId);
      if (!room) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });

      // 「当前会话」走**共用读法**：`sessionId` 与状态板一次带出（未开团 → null）
      const active = await activeSessionBoardOf(layout, roomId, room);
      if (active === null) {
        return reply.code(400).send({
          code: 'E-ROOM-01',
          message: '尚未开团：声明的角色会在开团时自动进状态板，无需同步',
        });
      }
      const { sessionId, board } = active;

      const roster = await readRoomRoster(layout, roomId);
      const declared = roster.pcs[memberId];
      if (!declared) {
        // 文案必须与 UI **逐字**同一口径（P1-8）：这条 404 曾经在教人走一条 UI 禁用了的路。
        // 现在界面在开团后确实能声明（按**成员**粒度放行），所以这里就指名那两个按钮。
        return reply.code(404).send({
          code: 'E-ROOM-01',
          message:
            '该成员还没有声明的角色：先在「角色卡」面板用一张玩家卡（「用卡声明」）或用速建表（「用速建表声明」）把它绑到这个成员，再点该行的「同步进当前会话」',
        });
      }

      if (alreadyOnActiveBoard(board, memberId)) {
        return reply.code(409).send({
          code: 'E-ROOM-01',
          message:
            '状态板里已经有这个角色：同步只搬「名册里的角色卡」，会覆盖当前 HP/法术位/状态等会话态数据，因此拒绝。改数值请用状态板；要换卡请重开团。',
        });
      }

      // 与开团同一口径（sessions.ts 的 initialResourcesOf）：只有「5e + 填了 classId」的
      // 角色才按规则书铺法术位；规则数据缺失时静默跳过（返回空数组），不影响同步本身。
      const sheet = declared.sheet;
      const slotTable = await loadSpellSlots(layout).catch(() => null);
      const resources =
        sheet.rulebook === 'dnd5e' && sheet.classId !== undefined
          ? slotResourcesFrom(slotTable, sheet.classId, sheet.level ?? 1)
          : [];

      // 名册没有会话态字段（hitDice / lastLongRestAt）：新到场的人按「干净入场」装配
      const pc: StateBoardPc = { sheet, conditions: [], resources };
      const auditText = `【名册同步】Host 把名册里的角色「${sheet.playerName}」同步进当前会话`;

      /**
       * ⚠️ **同步进来的 PC 必须同时拿到地图棋子**（2026-11-04 修）。
       *
       * 现场（真实浏览器试跑实测）：Host 在开团后把一个玩家的名册卡「同步进当前会话」，
       * 接口回 201、玩家**出现在状态板上**了，但**地图上没有他的棋子** ——
       * 于是这个玩家在战术地图上**看不见、选不中、动不了**，
       * 而状态板里他明明在册 ⇒ **两处事实不一致**（静默的半失败）。
       *
       * 根因：`syncTokens`（板面 PC/怪物 ↔ 地图令牌对齐）只在**移动**那条路径上被调
       * （`gateway/socket.ts` 的 `handleMapMove`），`sync-to-board` 这条路径**从没调过它**。
       *
       * ⇒ 这里补上，**与移动路径同一口径**（同一个 `syncTokens`、同一份体型/速度来源）✓。
       */
      const mapPatch =
        board.map === undefined
          ? {}
          : {
              map: syncTokens(
                board.map,
                [...Object.keys(board.pcs).map((id) => ({ id })), { id: memberId }],
                Object.values(board.monsters ?? {}).map((m) => ({
                  id: m.id,
                  ...(m.speedFt !== undefined ? { speedFt: m.speedFt } : {}),
                  ...(m.size !== undefined ? { size: m.size } : {}),
                })),
              ),
            };

      const lock = applyStatePatch(
        board,
        {
          pcs: { [memberId]: pc },
          // 事实有上限（FACTS_MAX_ENTRIES），满了就不再追加——与引擎写路径同一口径，
          // 不因为一次同步而把别人的线索挤出板外
          ...(board.facts.length < FACTS_MAX_ENTRIES ? { facts: [...board.facts, auditText] } : {}),
          ...mapPatch,
        },
        board.version,
      );
      if (!lock.ok) {
        return reply.code(409).send({ code: 'E-ST-01', message: '状态板版本冲突，请重试' });
      }
      await saveStateBoard(layout, roomId, sessionId, lock.next);

      const slotText =
        resources.length > 0 ? `，并按开团口径铺好 ${resources.length} 个环阶的法术位` : '';
      return {
        ok: true,
        memberId,
        playerName: sheet.playerName,
        resources,
        audit: { appended: lock.next.facts.length > board.facts.length, text: auditText },
        notice: `已把「${sheet.playerName}」同步进当前会话${slotText}`,
      };
    },
  );
}
