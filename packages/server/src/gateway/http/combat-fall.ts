import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ConditionState, StateBoard, StatePatch } from '@behindveil/shared';
import type { DataLayout } from '../../adapters/storage/layout.js';
import { applyFalling } from '../../domain/combat/hazards.js';
import { createDiceAuditor } from '../../domain/dice/audit.js';
import { rollDice } from '../../domain/dice/evaluator.js';
import { createCsprngRandom } from '../../domain/dice/random.js';
import { createRuleBook, ruleBookIdOf } from '../../domain/rulebook/index.js';
import { readRoomFile } from '../../domain/session/rooms.js';
import { readSession } from '../../domain/session/sessions.js';
import { applyStatePatch, readStateBoard, saveStateBoard } from '../../domain/stateboard/board.js';
import { planDamage } from '../../domain/stateboard/damage-apply.js';

/**
 * 坠落接口（M22 / T-M22-01）：把 Host 声明的落差结算成「掷 Nd6 → 掉血 → 倒地」。
 *
 * 背景：`domain/combat/hazards.ts` 的 `applyFalling()` 此前零调用方——坠落伤害这条
 * 规则从来没算过。本路由是它唯一的消费方。
 *
 * ## 口径：落差由 Host 声明，不是地图算的（重要）
 *
 * 本项目地图**没有高度模型**（ADR 排除了 3D 与逐格地形，见 `00.development`
 * 边界变更），所以「他掉下去了，落差 20 尺」由 Host 用一句话裁出来——这正是桌面
 * 跑团 DM 的真实裁决方式，不是妥协。**不要**给地图加高度字段：一旦加了，就要维护
 * 每格高差、飞行/攀爬/落点判定，等于把被 ADR 排除的 3D 从后门放回来。
 *
 * ## 两条红线
 *
 * 1. **掷骰必须 CSPRNG + 审计**：Nd6 走 `rollDice(createCsprngRandom())` 并
 *    `recordDice` 落 `data/logs/audit-dice.jsonl`（CODING_STANDARDS §2.2 服务端权威），
 *    绝不 `Math.random`、也不接受客户端传骰值。
 * 2. **规则口径归代码**：落差 → 伤害骰/倒地全部交给 `applyFalling()`（每 10 尺 1d6、
 *    上限 20d6、不足 10 尺无伤害因此不倒地），本路由只做编排与落板。
 *
 * 鉴权沿用管理面口径（与 combat-recovery.ts / dnd2024.ts 同一把锁）：
 * AIDLE_ADMIN_TOKEN 设置后要求 `X-Admin-Token` 头，未设置则放行。
 */

/** 请求体：只接受单个令牌 + Host 声明的落差（尺） */
const FallBodySchema = z.object({
  /** 目标令牌：pc:<key> 或 mon:<id> */
  tokenId: z.string().min(1),
  /** 落差（尺），0..500；每 10 尺 1 颗 d6，上限 20 颗（200 尺封顶） */
  feet: z.number().int().min(0).max(500),
});

/** 倒地状态（规则书：落地时获得倒地，除非它不受坠落伤害） */
const PRONE_CONDITION: ConditionState = { id: 'prone', label: '倒地' };

function firstIssueMessage(error: z.ZodError): string {
  const issue = error.issues[0]!;
  const path = issue.path.join('.');
  return path === '' ? issue.message : path + ': ' + issue.message;
}

export interface CombatFallRouteDeps {
  layout: DataLayout;
  /** undefined 表示管理面不启用门禁（与 dnd2024.ts 同源） */
  adminToken?: string;
}

/**
 * 给「伤害落板 patch」补上倒地状态。
 *
 * 与 `condition-source.ts` 的读取口径一一对应：
 * - PC 的状态写状态板 `board.pcs[key].conditions`；
 * - 怪物没有角色卡，状态挂在地图令牌 `token.conditions`（地图整表替换）。
 *
 * 已有 `prone` 时不重复加（避免同一状态刷出两条）。
 */
function withProneCondition(
  board: StateBoard,
  tokenId: string,
  damagePatch: StatePatch,
): StatePatch {
  if (tokenId.startsWith('pc:')) {
    const key = tokenId.slice('pc:'.length);
    const entry = damagePatch.pcs?.[key];
    if (entry === undefined) return damagePatch;
    if (entry.conditions.some((c) => c.id === 'prone')) return damagePatch;
    return {
      ...damagePatch,
      pcs: {
        ...damagePatch.pcs,
        [key]: { ...entry, conditions: [...entry.conditions, PRONE_CONDITION] },
      },
    };
  }

  const map = board.map;
  const token = map?.tokens.find((t) => t.id === tokenId);
  if (map === undefined || token === undefined) {
    // 调用方已校验过怪物在地图上（否则不给掷骰），这里只是类型收窄的兜底
    return damagePatch;
  }
  const conditions = token.conditions ?? [];
  if (conditions.some((c) => c.id === 'prone')) return damagePatch;
  return {
    ...damagePatch,
    map: {
      ...map,
      tokens: map.tokens.map((t) =>
        t.id === tokenId ? { ...t, conditions: [...conditions, PRONE_CONDITION] } : t,
      ),
    },
  };
}

export function registerCombatFallRoutes(app: FastifyInstance, deps: CombatFallRouteDeps): void {
  const { layout, adminToken } = deps;

  // 骰子审计流水：与网关同一份 data/logs/audit-dice.jsonl。路由级单实例，关服统一关闭。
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

  app.post('/rooms/:roomId/combat/fall', { preHandler: requireAdmin }, async (req, reply) => {
    const { roomId } = req.params as { roomId: string };

    const parsed = FallBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'E-RULE-01', message: firstIssueMessage(parsed.error) });
    }
    const { tokenId, feet } = parsed.data;

    // ① 房间与会话：没有活跃会话就没有可写的状态板
    const room = await readRoomFile(layout, roomId);
    if (!room) return reply.code(404).send({ code: 'E-ROOM-01', message: '房间不存在' });
    if (!room.activeSessionId) {
      return reply.code(400).send({ code: 'E-RULE-01', message: '尚未开团，没有可结算的令牌' });
    }
    const session = await readSession(layout, roomId, room.activeSessionId);
    if (!session) return reply.code(404).send({ code: 'E-ROOM-01', message: '会话不存在' });

    // ② tokenId 只接受 pc:<key> / mon:<id>
    if (!/^(?:pc|mon):.+$/.test(tokenId)) {
      return reply
        .code(400)
        .send({ code: 'E-RULE-01', message: 'tokenId 必须形如 pc:<key> 或 mon:<id>' });
    }

    const board = await readStateBoard(layout, roomId, room.activeSessionId);
    const isPc = tokenId.startsWith('pc:');
    const key = isPc ? tokenId.slice('pc:'.length) : tokenId.slice('mon:'.length);

    // ③ 令牌必须真实存在；PC 还必须是 5e 卡（坠落伤害按 5e 生命值结算）
    if (isPc) {
      const pc = board.pcs[key];
      if (pc === undefined) {
        return reply.code(400).send({ code: 'E-RULE-01', message: '状态板上找不到该角色' });
      }
      if (pc.sheet.rulebook !== 'dnd5e') {
        return reply.code(400).send({ code: 'E-RULE-01', message: '只有 5e 角色卡适用坠落伤害' });
      }
    } else if (board.monsters?.[key] === undefined) {
      return reply.code(400).send({ code: 'E-RULE-01', message: '状态板上找不到该怪物' });
    }

    // ④ 规则口径：每 10 尺 1d6、上限 20d6；不足 10 尺无伤害，因此也不倒地
    const { expr, prone } = applyFalling({ feet });
    if (expr === null) {
      return { ok: true, expr: null, damage: 0, prone: false };
    }

    // ⑤ 怪物的倒地状态只能写地图令牌：地图/棋子缺失就无从记录，掷骰前拒绝
    if (!isPc) {
      const token = board.map?.tokens.find((t) => t.id === tokenId);
      if (token === undefined) {
        return reply
          .code(400)
          .send({ code: 'E-RULE-01', message: '地图上没有这个棋子，无法记录倒地状态' });
      }
    }

    // ⑥ 掷 Nd6（服务端 CSPRNG）并落审计；规则书仅用于会话一致性（无判定后缀）
    const rulebook = createRuleBook(ruleBookIdOf(session.rulebook), {
      nat20Rule: session.settings.nat20Rule,
      genericRule: session.genericRule,
    });
    const roll = rollDice(expr, { random: createCsprngRandom(), rulebook });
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

    // ⑦ 伤害落板：统一走 planDamage（pc/mon 分流、临时血吸收、0 血昏迷、过量伤害即死
    //    都在 hpPatch / monsterHpPatch 里，本路由不重写规则）
    const plan = planDamage(board, tokenId, 'damage', roll);
    if (!plan.ok) {
      const message =
        plan.reason === 'pc-not-found' || plan.reason === 'monster-not-found'
          ? '状态板上找不到该令牌'
          : plan.reason === 'rulebook-mismatch'
            ? '只有 5e 角色卡适用坠落伤害'
            : '无法在该目标身上结算伤害';
      return reply.code(400).send({ code: 'E-RULE-01', message });
    }

    // ⑧ 倒地：伤害落地后追加（不是「伤害前先倒地」），已有倒地不重复
    const patch = prone ? withProneCondition(board, tokenId, plan.patch) : plan.patch;
    const lock = applyStatePatch(board, patch, board.version);
    if (!lock.ok) {
      return reply.code(409).send({ code: 'E-ST-01', message: '状态板版本冲突，请重试' });
    }
    await saveStateBoard(layout, roomId, room.activeSessionId, lock.next);

    // damage = 本次实际落地的伤害量（含被临时生命值吸收的部分；真实掉血看 before/after）
    return { ok: true, expr, damage: plan.applied, prone };
  });
}
