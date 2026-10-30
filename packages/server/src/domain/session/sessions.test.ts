import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDataLayout } from '../../adapters/storage/layout.js';
import { JsonStore } from '../../adapters/storage/json-store.js';
import { declarePc } from '../stateboard/declare.js';
import { createRoom, readRoomFile } from './rooms.js';
import {
  createSession,
  endSession,
  listSessions,
  readSession,
  setActiveSession,
} from './sessions.js';

/**
 * T-M1-01/07：Session 仓库（TDD §3.1/§6、FR-11 一房多会话）。
 * 开新会话自动结束当前活跃会话；activeSessionId 指向唯一活跃会话。
 */

const created: string[] = [];

async function makeLayout() {
  const root = await mkdtemp(path.join(tmpdir(), 'bv-sessions-'));
  created.push(root);
  return createDataLayout(root);
}

const settings = {
  provider: 'openai-compat',
  model: 'deepseek-chat',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
  contextWindowTokens: 32_768,
  outputReserveTokens: 2_048,
};

afterAll(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('createSession（T-M1-01/07）', () => {
  it('房间不存在 → 抛错', async () => {
    const layout = await makeLayout();
    await expect(createSession(layout, 'missing', { moduleId: 'mod-1', settings })).rejects.toThrow(
      /房间不存在/,
    );
  });

  it('首次开团：session.json + 初始 state.json 落盘，activeSessionId 指向新会话', async () => {
    const layout = await makeLayout();
    const room = await createRoom(layout, { name: 'A' });

    const session = await createSession(layout, room.id, { moduleId: 'mod-1', settings });

    expect(session.id).toMatch(/^s_/);
    expect(session.roomId).toBe(room.id);
    expect(session.moduleRef).toBe('mod-1');
    expect(session.endedAt).toBeNull();
    expect(session.stateBoardVersion).toBe(0);
    expect(session.settings).toEqual(settings);

    const back = await readSession(layout, room.id, session.id);
    expect(back?.id).toBe(session.id);

    const stateBoard = await new JsonStore(layout.stateFile(room.id, session.id)).read();
    expect(stateBoard).toMatchObject({ version: 0, pcs: {}, facts: [] });

    const roomAfter = await readRoomFile(layout, room.id);
    expect(roomAfter?.activeSessionId).toBe(session.id);
  });

  it('已有活跃会话时开新团：旧会话 endedAt 落今，活跃指针切换', async () => {
    const layout = await makeLayout();
    const room = await createRoom(layout, { name: 'A' });
    const first = await createSession(layout, room.id, { moduleId: 'mod-1', settings });

    const second = await createSession(layout, room.id, { moduleId: 'mod-2', settings });

    const firstAfter = await readSession(layout, room.id, first.id);
    expect(firstAfter?.endedAt).not.toBeNull();
    expect(second.endedAt).toBeNull();

    const roomAfter = await readRoomFile(layout, room.id);
    expect(roomAfter?.activeSessionId).toBe(second.id);
  });

  it('T-M5-04：开团前声明的 PC 装配进状态板初始 pcs（SDD §5.1）', async () => {
    const layout = await makeLayout();
    const room = await createRoom(layout, { name: 'A' });
    await declarePc(layout, room.id, 'm1', {
      sheet: {
        rulebook: 'coc7',
        playerName: '爱丽丝',
        occupation: '记者',
        str: 50,
        con: 60,
        siz: 55,
        dex: 70,
        app: 50,
        int: 75,
        pow: 55,
        edu: 80,
        luck: 40,
        hp: 11,
        mp: 11,
        san: 55,
        db: '0',
        build: '0',
        skills: { 侦查: 60 },
      },
      source: 'manual',
    });

    const session = await createSession(layout, room.id, { moduleId: 'mod-1', settings });

    const stateBoard = await new JsonStore(layout.stateFile(room.id, session.id)).read();
    expect(stateBoard).toMatchObject({
      version: 0,
      pcs: { m1: { sheet: { playerName: '爱丽丝' }, conditions: [], resources: [] } },
    });
  });

  it('M24：施法者开团时按规则书表把法术位铺进 resources', async () => {
    const layout = await makeLayout();
    // 需要法术位表才能铺：把仓库里的 spell-slots.json 拷进临时 data 目录
    const { mkdir, copyFile } = await import('node:fs/promises');
    const dnd = path.join(layout.root, 'dnd2024');
    await mkdir(dnd, { recursive: true });
    await copyFile(
      path.join(process.cwd(), 'examples', 'dnd2024', 'spell-slots.json'),
      path.join(dnd, 'spell-slots.json'),
    );

    const room = await createRoom(layout, { name: 'A' });
    await declarePc(layout, room.id, 'm1', {
      sheet: {
        rulebook: 'dnd5e',
        playerName: '法师',
        occupation: '法师 5',
        abilities: { str: 8, dex: 12, con: 12, int: 16, wis: 10, cha: 8 },
        proficiencyBonus: 3,
        ac: 12,
        hp: { max: 22, current: 22 },
        proficientSkills: [],
        proficientSaves: ['int', 'wis'],
        classId: 'wizard',
        level: 5,
      },
      source: 'manual',
    });

    const session = await createSession(layout, room.id, { moduleId: 'mod-1', settings });
    const stateBoard = (await new JsonStore(layout.stateFile(room.id, session.id)).read()) as {
      pcs: Record<string, { resources: Array<{ name: string; current: number; max: number }> }>;
    };
    const resources = stateBoard.pcs['m1']!.resources;
    // 5 级法师：一环 4 / 二环 3 / 三环 2（规则书表），且长休恢复
    expect(resources.map((r) => [r.name, r.current, r.max])).toEqual([
      ['一环法术位', 4, 4],
      ['二环法术位', 3, 3],
      ['三环法术位', 2, 2],
    ]);
  });

  it('M24：非施法者 / 无规则数据时不铺法术位，也不影响开团', async () => {
    const layout = await makeLayout();
    const room = await createRoom(layout, { name: 'A' });
    await declarePc(layout, room.id, 'm1', {
      sheet: {
        rulebook: 'dnd5e',
        playerName: '战士',
        occupation: '战士 3',
        abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
        proficiencyBonus: 2,
        ac: 18,
        hp: { max: 28, current: 28 },
        proficientSkills: [],
        proficientSaves: ['str', 'con'],
        classId: 'fighter',
        level: 3,
      },
      source: 'manual',
    });

    const session = await createSession(layout, room.id, { moduleId: 'mod-1', settings });
    const stateBoard = (await new JsonStore(layout.stateFile(room.id, session.id)).read()) as {
      pcs: Record<string, { resources: unknown[] }>;
    };
    // 战系没有法术位；而且这个临时目录里没有 spell-slots.json，也不能因此开团失败
    expect(stateBoard.pcs['m1']!.resources).toEqual([]);
  });

  it('无声明开团：初始 pcs 为空（速建表未录不影响开团）', async () => {
    const layout = await makeLayout();
    const room = await createRoom(layout, { name: 'A' });
    const session = await createSession(layout, room.id, { moduleId: 'mod-1', settings });
    const stateBoard = await new JsonStore(layout.stateFile(room.id, session.id)).read();
    expect(stateBoard).toMatchObject({ version: 0, pcs: {} });
  });

  it('T-M5-05：模组 init-state 的 scene/facts 合入状态板初始值（TC-FR-10-003）', async () => {
    const layout = await makeLayout();
    const room = await createRoom(layout, { name: 'A' });
    const session = await createSession(layout, room.id, {
      moduleId: 'mod-1',
      settings,
      initState: {
        scene: { name: '营地', time: '1931 年南极夏', publicDesc: '风雪刚停。' },
        facts: ['营地补给只够三天'],
        opening: '以无线电杂音开场。',
      },
    });
    const stateBoard = await new JsonStore(layout.stateFile(room.id, session.id)).read();
    expect(stateBoard).toMatchObject({
      version: 0,
      scene: { name: '营地', time: '1931 年南极夏', publicDesc: '风雪刚停。' },
      facts: ['营地补给只够三天'],
    });
  });
});

describe('readSession / listSessions', () => {
  it('缺失的 session → null', async () => {
    const layout = await makeLayout();
    const room = await createRoom(layout, { name: 'A' });
    expect(await readSession(layout, room.id, 's_missing')).toBeNull();
  });

  it('sessionsDir 不存在（从未开团）→ 空数组', async () => {
    const layout = await makeLayout();
    expect(await listSessions(layout, 'room-1')).toEqual([]);
  });

  it('按 startedAt 升序列出全部会话', async () => {
    const layout = await makeLayout();
    const room = await createRoom(layout, { name: 'A' });
    const a = await createSession(layout, room.id, { moduleId: 'mod-1', settings });
    const b = await createSession(layout, room.id, { moduleId: 'mod-1', settings });

    const sessions = await listSessions(layout, room.id);
    expect(sessions.map((s) => s.id).sort()).toEqual([a.id, b.id].sort());
    // 同毫秒创建时 startedAt 可能相等，只断言非降序
    const started = sessions.map((s) => s.startedAt);
    expect([...started].sort((x, y) => x.localeCompare(y))).toEqual(started);
  });
});

describe('endSession（T-M1-07）/ setActiveSession（FR-11 连载复播）', () => {
  it('结束活跃会话：endedAt 落今且 activeSessionId 清空', async () => {
    const layout = await makeLayout();
    const room = await createRoom(layout, { name: 'A' });
    const session = await createSession(layout, room.id, { moduleId: 'mod-1', settings });

    const ended = await endSession(layout, room.id, session.id);

    expect(ended?.endedAt).not.toBeNull();
    const roomAfter = await readRoomFile(layout, room.id);
    expect(roomAfter?.activeSessionId).toBeNull();
  });

  it('结束非活跃会话：只置 endedAt，不动活跃指针', async () => {
    const layout = await makeLayout();
    const room = await createRoom(layout, { name: 'A' });
    const first = await createSession(layout, room.id, { moduleId: 'mod-1', settings }); // 开新团时被结束
    const second = await createSession(layout, room.id, { moduleId: 'mod-1', settings }); // 当前活跃
    await setActiveSession(layout, room.id, first.id); // 复播旧团：活跃指针挪到 first

    const ended = await endSession(layout, room.id, second.id);

    expect(ended?.endedAt).not.toBeNull();
    const roomAfter = await readRoomFile(layout, room.id);
    expect(roomAfter?.activeSessionId).toBe(first.id);
  });

  it('重复 end 幂等：endedAt 不变', async () => {
    const layout = await makeLayout();
    const room = await createRoom(layout, { name: 'A' });
    const session = await createSession(layout, room.id, { moduleId: 'mod-1', settings });
    const first = await endSession(layout, room.id, session.id);

    const again = await endSession(layout, room.id, session.id);

    expect(again?.endedAt).toBe(first?.endedAt);
  });

  it('未知会话 → null', async () => {
    const layout = await makeLayout();
    const room = await createRoom(layout, { name: 'A' });
    expect(await endSession(layout, room.id, 's_missing')).toBeNull();
  });

  it('切换活跃会话到旧会话（复播）；未知会话 → null', async () => {
    const layout = await makeLayout();
    const room = await createRoom(layout, { name: 'A' });
    const first = await createSession(layout, room.id, { moduleId: 'mod-1', settings });
    await createSession(layout, room.id, { moduleId: 'mod-1', settings }); // 第二团成为活跃

    const switched = await setActiveSession(layout, room.id, first.id);
    expect(switched?.id).toBe(first.id);
    const roomAfter = await readRoomFile(layout, room.id);
    expect(roomAfter?.activeSessionId).toBe(first.id);

    expect(await setActiveSession(layout, room.id, 's_missing')).toBeNull();
  });
});
