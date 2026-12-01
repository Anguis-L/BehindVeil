import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDataLayout, type DataLayout } from '../adapters/storage/layout.js';
import { JsonStore } from '../adapters/storage/json-store.js';
import { appendMessage } from '../domain/session/messages.js';
import { createRoom } from '../domain/session/rooms.js';
import { createSession } from '../domain/session/sessions.js';
import { buildPreviewTrace } from './preview.js';

/**
 * KP prompt 预览单测（T-M2-05，FR-13）：从落盘状态组装 PipelineInput 跑完整管线。
 * 覆盖：默认 KP 卡与 COC7 速查、房间级手编世界书命中（D-08）、synopsis 注入（D-01）、
 * 指定 seq 的时点预览（TC-FR-13-002）、世界书校验失败拒绝。
 */

const settings = {
  provider: 'openai-compat',
  model: 'deepseek-chat',
  temperature: 0.7,
  maxHistoryMessages: 2,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
  contextWindowTokens: 32_768,
  outputReserveTokens: 2_048,
};

let dataDir: string;
let layout: DataLayout;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'bv-preview-'));
  layout = createDataLayout(dataDir);
});

/** 清理带超时竞速（沙箱 rm 会挂起，见 worldbook/store.test.ts 同款说明） */
async function rmQuietly(dir: string): Promise<void> {
  await Promise.race([
    rm(dir, { recursive: true, force: true }).catch(() => undefined),
    new Promise((r) => setTimeout(r, 2_000)),
  ]);
}

afterEach(async () => {
  await rmQuietly(dataDir);
});

async function seedRoom(): Promise<{ roomId: string; sessionId: string }> {
  const room = await createRoom(layout, { name: '预览房' });
  const session = await createSession(layout, room.id, { moduleId: 'mod-1', settings });
  return { roomId: room.id, sessionId: session.id };
}

async function appendIc(
  roomId: string,
  sessionId: string,
  seq: number,
  content: string,
): Promise<void> {
  await appendMessage(layout, roomId, sessionId, {
    seq,
    ts: '2026-09-25T00:00:00.000Z',
    sessionId,
    type: 'ic',
    senderId: 'mem_1',
    content,
  });
}

describe('buildPreviewTrace（FR-13）', () => {
  it('从落盘状态组装完整管线：模组缺失回退默认 KP 卡 + COC7 速查 + 消息历史', async () => {
    const { roomId, sessionId } = await seedRoom();
    await appendIc(roomId, sessionId, 1, '我进入宅邸。');

    const trace = await buildPreviewTrace(layout, roomId, sessionId);

    expect(trace.stages).toHaveLength(7);
    const system = trace.messages[0]?.content ?? '';
    expect(system).toContain('守秘人（KP）');
    expect(system).toContain('COC7');
    const user = trace.messages[1]?.content ?? '';
    expect(user).toContain('我进入宅邸。');
  });

  it('KP 卡取会话所装模组：generic 模组的速查与人格进 S1（2026-10-07 修复）', async () => {
    // 落一个 generic 示例模组（manifest + 三件套），会话 moduleRef 指向它
    await mkdir(path.join(dataDir, 'modules', 'mod-generic'), { recursive: true });
    await writeFile(
      path.join(dataDir, 'modules', 'mod-generic', 'manifest.json'),
      JSON.stringify({
        id: 'mod-generic',
        name: '测试generic模组',
        version: '1.0.0',
        rulebook: 'generic',
        apiVersion: '1',
        entry: {
          kpCard: 'kp-card.json',
          worldBook: 'worldbook.json',
          initState: 'init-state.json',
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(dataDir, 'modules', 'mod-generic', 'kp-card.json'),
      JSON.stringify({
        spec: 'chara_card_v3',
        data: {
          name: '守塔学徒',
          description: '你是「测试generic模组」的守秘人：三档判定，10 起大成。',
          scenario: '雾夜灯塔',
          first_mes: '你爬上旋梯。',
          mes_example: '',
          extensions: {
            aidle: {
              rulebook: 'generic',
              genericRule: {
                dice: '2d6',
                op: '>=',
                grades: [{ name: 'critical', when: 'total>=10' }],
              },
            },
          },
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(dataDir, 'modules', 'mod-generic', 'worldbook.json'),
      JSON.stringify({ entries: [] }),
      'utf8',
    );
    await writeFile(
      path.join(dataDir, 'modules', 'mod-generic', 'init-state.json'),
      JSON.stringify({ scene: { name: '', time: '', publicDesc: '' }, facts: [], opening: '' }),
      'utf8',
    );
    const room = await createRoom(layout, { name: '模组房' });
    const session = await createSession(layout, room.id, { moduleId: 'mod-generic', settings });

    const trace = await buildPreviewTrace(layout, room.id, session.id);

    const system = trace.messages[0]?.content ?? '';
    // 人格来自模组 KP 卡，而非内置默认卡
    expect(system).toContain('三档判定，10 起大成');
    expect(system).not.toContain('守秘人（KP）');
    // 规则书速查按模组卡配置生成（generic），不再是 COC7 固定文案
    expect(system).toContain('检定速查（generic');
    expect(system).toContain('total>=10 → critical');
    expect(system).not.toContain('检定速查（COC7）');
  });

  it('房间级手编世界书参与扫描（D-08 载入链路）', async () => {
    const { roomId, sessionId } = await seedRoom();
    await mkdir(path.join(dataDir, 'rooms', roomId), { recursive: true });
    await writeFile(
      layout.worldbookFile(roomId),
      JSON.stringify({
        entries: [
          {
            uid: 1,
            key: ['宅邸'],
            keysecondary: [],
            selectiveLogic: 0,
            content: '宅邸的镜子是通往异界的门。',
            position: 'after_char',
            order: 0,
            constant: false,
            disabled: false,
          },
        ],
      }),
      'utf8',
    );
    await appendIc(roomId, sessionId, 1, '我推开宅邸大门。');

    const trace = await buildPreviewTrace(layout, roomId, sessionId);

    expect(trace.stages[2]?.detail).toMatchObject({ hitUids: [1] });
    expect(trace.messages[0]?.content).toContain('通往异界的门');
  });

  it('超窗时注入 Host 手编 synopsis（决议 D-01）', async () => {
    const { roomId, sessionId } = await seedRoom();
    for (let seq = 1; seq <= 3; seq += 1)
      await appendIc(roomId, sessionId, seq, `第 ${seq} 条对话`);
    // D-01：Host 直接手编 session.json 的 synopsis 字段
    const sessionFile = layout.sessionFile(roomId, sessionId);
    const raw = (await new JsonStore(sessionFile).read()) as Record<string, unknown>;
    await new JsonStore(sessionFile).write({ ...raw, synopsis: '此前：调查员们在码头汇合。' });

    const trace = await buildPreviewTrace(layout, roomId, sessionId);

    const user = trace.messages[1]?.content ?? '';
    expect(user).toContain('【剧情梗概】\n此前：调查员们在码头汇合。');
    expect(user).not.toContain('第 1 条对话');
    expect(user).toContain('第 3 条对话');
  });

  it('指定 seq 的时点预览（TC-FR-13-002）：仅取 seq ≤ 指定值的消息', async () => {
    const { roomId, sessionId } = await seedRoom();
    for (let seq = 1; seq <= 3; seq += 1)
      await appendIc(roomId, sessionId, seq, `第 ${seq} 条对话`);

    const trace = await buildPreviewTrace(layout, roomId, sessionId, { seq: 2 });

    const user = trace.messages[1]?.content ?? '';
    expect(user).toContain('第 2 条对话');
    expect(user).not.toContain('第 3 条对话');
  });

  it('世界书校验失败 → 抛错（载入时拦截，错误带 uid 定位）', async () => {
    const { roomId, sessionId } = await seedRoom();
    await mkdir(path.join(dataDir, 'rooms', roomId), { recursive: true });
    await writeFile(
      layout.worldbookFile(roomId),
      JSON.stringify({
        entries: [
          {
            uid: 1,
            key: ['x'],
            keysecondary: [],
            selectiveLogic: 0,
            content: '',
            position: 'at_depth',
            order: 0,
            constant: false,
            disabled: false,
          },
        ],
      }),
      'utf8',
    );

    await expect(buildPreviewTrace(layout, roomId, sessionId)).rejects.toThrow('uid=1');
  });

  it('会话不存在 → 抛错', async () => {
    await expect(buildPreviewTrace(layout, 'room-x', 'ses-x')).rejects.toThrow('会话不存在');
  });

  /**
   * 模组世界书参与扫描（2026-10-31 修复）。
   *
   * 修的是什么：管线 S3 此前只读房间级 `data/rooms/<id>/worldbook.json`，**模组自带的
   * 世界书一条也进不了 prompt**。实测 LMoP：S3 trace `entryCount: 0`，33 条世界书
   * （含 27 条 kpOnly 模组真相）全部缺席；而「复制到房间层」是手工操作，没人点过就等于没有。
   */
  it('模组自带世界书参与扫描（修前 entryCount=0）', async () => {
    // 落一个最小可装载模组，世界书里放一条会被关键词命中的条目
    await mkdir(path.join(dataDir, 'modules', 'mod-wb'), { recursive: true });
    await writeFile(
      path.join(dataDir, 'modules', 'mod-wb', 'manifest.json'),
      JSON.stringify({
        id: 'mod-wb',
        name: '世界书合并测试模组',
        version: '1.0.0',
        rulebook: 'dnd5e',
        apiVersion: '1',
        entry: {
          kpCard: 'kp-card.json',
          worldBook: 'worldbook.json',
          initState: 'init-state.json',
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(dataDir, 'modules', 'mod-wb', 'kp-card.json'),
      JSON.stringify({
        spec: 'chara_card_v3',
        data: {
          name: 'KP',
          description: '测试守秘人',
          scenario: '',
          first_mes: '',
          mes_example: '',
          extensions: { aidle: { rulebook: 'dnd5e' } },
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(dataDir, 'modules', 'mod-wb', 'worldbook.json'),
      JSON.stringify({
        entries: [
          {
            uid: 1,
            key: ['死马'],
            keysecondary: [],
            selectiveLogic: 0,
            content: '路上的死马身上插着黑羽箭，鞍袋被洗劫。',
            position: 'before_char',
            order: 10,
            weight: 100,
            constant: false,
            disabled: false,
          },
        ],
      }),
      'utf8',
    );
    await writeFile(
      path.join(dataDir, 'modules', 'mod-wb', 'init-state.json'),
      JSON.stringify({ scene: { name: '', time: '', publicDesc: '' }, facts: [], opening: '' }),
      'utf8',
    );

    const room = await createRoom(layout, { name: '模组世界书房' });
    const session = await createSession(layout, room.id, { moduleId: 'mod-wb', settings });
    await appendIc(room.id, session.id, 1, '我们看看那两匹死马。');

    const trace = await buildPreviewTrace(layout, room.id, session.id);

    // S3 阶段第 3 位（S1/S1.5/S2 之后）：模组条目必须在候选集里
    const scan = trace.stages[2]?.detail as { entryCount?: number; hitUids?: number[] };
    expect(scan.entryCount, '模组世界书必须被扫描（修前是 0）').toBe(1);
    expect(scan.hitUids).toContain(1);
    // 且正文真的进了 system 段
    expect(trace.messages[0]?.content).toContain('黑羽箭');
  });

  /**
   * PC 名册进 prompt（2026-10-31 修复）：修前 `pcRoster` 硬编码空串，
   * KP 不知道 `pc:<标识>` 该填什么，实测用昵称当 target → 全部 E-AI-01 打回。
   */
  it('PC 名册进 user 段：给出 playerName 与 memberId', async () => {
    const room = await createRoom(layout, { name: '名册房' });
    // 直接写一份带 PC 的初始状态板（开团装配路径已在别处覆盖，这里只验管线接线）
    const session = await createSession(layout, room.id, { moduleId: 'mod-1', settings });
    await new JsonStore(layout.stateFile(room.id, session.id)).write({
      schemaVersion: 2,
      version: 0,
      pcs: {
        m_abc: {
          sheet: {
            rulebook: 'dnd5e',
            playerName: '阿尔德里克',
            occupation: '战士',
            abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
            proficiencyBonus: 2,
            ac: 18,
            hp: { max: 28, current: 28 },
            proficientSkills: [],
            proficientSaves: [],
          },
          conditions: [],
          resources: [],
        },
      },
      scene: { name: '路上', time: '', publicDesc: '' },
      facts: [],
      updatedAt: '2026-10-31T00:00:00.000Z',
    });
    await appendIc(room.id, session.id, 1, '我看看四周。');

    const trace = await buildPreviewTrace(layout, room.id, session.id);
    const user = trace.messages[1]?.content ?? '';
    expect(user, '名册块必须存在（修前 pcRoster 恒为空串）').toContain('【PC 名册】');
    expect(user).toContain('阿尔德里克');
    expect(user, 'memberId 也要给（同名角色时这是唯一可靠的标识）').toContain('m_abc');
  });
});
