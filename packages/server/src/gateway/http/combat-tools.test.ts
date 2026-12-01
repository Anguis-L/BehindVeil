import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EncounterAssessmentSchema,
  MobResolveResultSchema,
  type EncounterAssessment,
  type MobResolveResult,
} from '@behindveil/shared';
import { registerCombatToolsRoutes } from './combat-tools.js';

/**
 * 战斗工具接口（M19 续作）：`POST /combat/encounter/assess` 与 `POST /combat/mob/resolve`。
 *
 * 这两个端点不读盘、不改状态（纯计算），所以测试不需要数据目录：
 * 只钉出口三件事——正常返回能过共享契约、校验失败能定位字段、管理面门控与其它路由同口径。
 * 数值本身由 domain/encounter 与 domain/mob 的测试钉死。
 */

const ADMIN_TOKEN = 'secret-combat-tools-123';

let app: FastifyInstance;
let secured: FastifyInstance;

beforeAll(async () => {
  app = Fastify({ logger: false });
  registerCombatToolsRoutes(app, {});
  await app.ready();

  secured = Fastify({ logger: false });
  registerCombatToolsRoutes(secured, { adminToken: ADMIN_TOKEN });
  await secured.ready();
});

afterAll(async () => {
  await Promise.all([app.close(), secured.close()]);
});

const ENCOUNTER_BODY = {
  partyLevels: [3, 3, 3, 3, 3],
  difficulty: 'moderate',
  monsters: [
    { cr: '2', count: 2 },
    { cr: '1/8', count: 9 },
  ],
};

describe('POST /combat/encounter/assess', () => {
  it('规则书范例 2：预算 1125、花费 1125、实际中等难度', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/combat/encounter/assess',
      payload: ENCOUNTER_BODY,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as EncounterAssessment;
    expect(() => EncounterAssessmentSchema.parse(body)).not.toThrow();
    expect(body.budget).toBe(1125);
    expect(body.spent).toBe(1125);
    expect(body.remaining).toBe(0);
    expect(body.ratio).toBe(1);
    expect(body.actualDifficulty).toBe('moderate');
    expect(body.overBudget).toBe(false);
    expect(body.unknownCrs).toEqual([]);
  });

  it('无法识别的 CR 会出现在 unknownCrs 与 notes 里（不静默丢弃）', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/combat/encounter/assess',
      payload: {
        partyLevels: [1, 1, 1, 1],
        difficulty: 'low',
        monsters: [{ cr: 'boss', count: 1 }],
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as EncounterAssessment;
    expect(body.unknownCrs).toEqual(['boss']);
    expect(body.notes.some((n) => n.includes('boss'))).toBe(true);
  });

  it('难度枚举不合法 → 400 且消息带字段路径', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/combat/encounter/assess',
      payload: { ...ENCOUNTER_BODY, difficulty: 'deadly' },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code: string; message: string };
    expect(body.code).toBe('E-RULE-01');
    expect(body.message).toContain('difficulty');
  });

  it('小队为空 → 400 且消息带 partyLevels', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/combat/encounter/assess',
      payload: { partyLevels: [], difficulty: 'low', monsters: [] },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { message: string };
    expect(body.message).toContain('partyLevels');
  });

  it('顶层不是对象（字段路径为空）→ 400 且消息不硬拼空路径', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/combat/encounter/assess',
      payload: [],
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code: string; message: string };
    expect(body.code).toBe('E-RULE-01');
    expect(body.message.length).toBeGreaterThan(0);
    expect(body.message).not.toContain('partyLevels');
  });
});

describe('POST /combat/mob/resolve', () => {
  it('丧尸 +3 打 AC18、8 只一组：需要 15、命中 2、预计 11 点伤害', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/combat/mob/resolve',
      payload: { target: 18, bonus: 3, count: 8, damageExpr: '1d6+2' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as MobResolveResult;
    expect(() => MobResolveResultSchema.parse(body)).not.toThrow();
    expect(body.requiredRoll).toBe(15);
    expect(body.row).toBe(15);
    expect(body.successes).toBe(2);
    expect(body.count).toBe(8);
    expect(body.rate).toBe(0.3);
    // 2 × 5.5 = 11（精确值，向下取整不损失）
    expect(body.estimatedDamage).toBe(11);
    expect(body.note.length).toBeGreaterThan(0);
  });

  it('省略 mode 时按通常情况结算（Zod 默认值生效）', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/combat/mob/resolve',
      payload: { target: 18, bonus: 3, count: 8 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as MobResolveResult;
    expect(body.row).toBe(15);
    expect(body.estimatedDamage).toBeNull();
    expect(body.note).not.toContain('优势');
    expect(body.note).not.toContain('劣势');
  });

  it('目标值为 0 → 400 且消息带 target', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/combat/mob/resolve',
      payload: { target: 0, bonus: 3, count: 8 },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code: string; message: string };
    expect(body.code).toBe('E-RULE-01');
    expect(body.message).toContain('target');
  });
});

describe('管理面门控（与 dnd2024.ts 同口径）', () => {
  it('未设置 adminToken 时放行', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/combat/mob/resolve',
      payload: { target: 18, bonus: 3, count: 8 },
    });
    expect(res.statusCode).toBe(200);
  });

  it('设置了 adminToken 后：无令牌 → 401，错令牌 → 401', async () => {
    const noToken = await secured.inject({
      method: 'POST',
      url: '/combat/encounter/assess',
      payload: ENCOUNTER_BODY,
    });
    expect(noToken.statusCode).toBe(401);
    // 门禁是**跨路由的唯一实现**（M25 / P2-15）：code 统一为 `E-ROOM-01`。
    // 这里原本断言 `E-RULE-01`——那正是「同一规则抄 16 份」漂出来的 7 种 code 之一
    // （E-CARD-01 / E-LLM-01 / E-MOD-01 / E-MON-01 / E-PC-01 / E-RULE-01 / E-ROOM-01）。
    expect(noToken.json()).toMatchObject({ code: 'E-ROOM-01' });

    const wrongToken = await secured.inject({
      method: 'POST',
      url: '/combat/mob/resolve',
      payload: { target: 18, bonus: 3, count: 8 },
      headers: { 'x-admin-token': 'nope' },
    });
    expect(wrongToken.statusCode).toBe(401);
  });

  it('带正确令牌时两个端点都放行', async () => {
    const headers = { 'x-admin-token': ADMIN_TOKEN };
    const assess = await secured.inject({
      method: 'POST',
      url: '/combat/encounter/assess',
      payload: ENCOUNTER_BODY,
      headers,
    });
    expect(assess.statusCode).toBe(200);
    expect((assess.json() as EncounterAssessment).budget).toBe(1125);

    const mob = await secured.inject({
      method: 'POST',
      url: '/combat/mob/resolve',
      payload: { target: 18, bonus: 3, count: 8 },
      headers,
    });
    expect(mob.statusCode).toBe(200);
    expect((mob.json() as MobResolveResult).successes).toBe(2);
  });
});
