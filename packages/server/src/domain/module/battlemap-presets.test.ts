import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BattleMapPresetFileSchema } from '@behindveil/shared';
import { createDataLayout, type DataLayout } from '../../adapters/storage/layout.js';
import { loadBattleMapPresets } from './library.js';

/**
 * 模组地图预设装载（M17 续作）。
 *
 * `battlemaps.json` 是可选的：没有 = 该模组没预置地图（不是错误），
 * 坏文件 = 忽略而不是让整局起不来。这两条都要钉住，否则用户自制模组
 * 写错一个字段就会开不了团。
 */

let dir: string;
let layout: DataLayout;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bv-presets-'));
  layout = createDataLayout(dir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function writePresets(moduleId: string, payload: unknown): Promise<void> {
  const moduleDir = join(layout.modulesDir, moduleId);
  await mkdir(moduleDir, { recursive: true });
  await writeFile(join(moduleDir, 'battlemaps.json'), JSON.stringify(payload), 'utf8');
}

const VALID = {
  version: 1,
  maps: [
    {
      id: 'cragmaw-hideout',
      name: '鸦爪巢穴',
      asset: 'maps/Cragmaw Hideout (Player).webp',
      cols: 18,
      rows: 12,
      ftPerCell: 5,
    },
    {
      id: 'phandalin',
      name: '凡达林镇',
      asset: 'maps/Phandalin (Player).webp',
      cols: 18,
      rows: 12,
      hint: '城镇图',
    },
  ],
};

describe('BattleMapPresetFileSchema', () => {
  it('合法文件解析通过，ftPerCell 缺省 5', () => {
    const parsed = BattleMapPresetFileSchema.safeParse(VALID);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.maps[1]?.ftPerCell).toBe(5);
  });

  it('格数越界被拒', () => {
    const bad = { maps: [{ ...VALID.maps[0], cols: 2 }] };
    expect(BattleMapPresetFileSchema.safeParse(bad).success).toBe(false);
  });

  it('maps 必须是数组且有限量', () => {
    expect(BattleMapPresetFileSchema.safeParse({ maps: [] }).success).toBe(true);
    expect(BattleMapPresetFileSchema.safeParse({}).success).toBe(false);
  });
});

describe('loadBattleMapPresets', () => {
  it('没有 battlemaps.json → 空数组（不是错误）', async () => {
    expect(await loadBattleMapPresets(layout, 'lost-mine-of-phandelver-5e')).toEqual([]);
  });

  it('合法文件 → 按顺序返回预设', async () => {
    await writePresets('lmop', VALID);
    const maps = await loadBattleMapPresets(layout, 'lmop');
    expect(maps).toHaveLength(2);
    expect(maps[0]?.id).toBe('cragmaw-hideout');
    expect(maps[1]?.ftPerCell).toBe(5);
  });

  it('坏文件 → 忽略并返回空（不让整局起不来）', async () => {
    await writePresets('broken', { maps: [{ id: 'x' }] });
    expect(await loadBattleMapPresets(layout, 'broken')).toEqual([]);
  });

  it('非法模组 id（路径穿越）→ 空数组', async () => {
    expect(await loadBattleMapPresets(layout, '../etc')).toEqual([]);
  });

  it('带 pois/hazards 的预设原样返回', async () => {
    await writePresets('full', {
      maps: [
        {
          ...VALID.maps[0],
          pois: [{ id: 'p1', name: '石山旅店', kind: 'town', cell: { col: 3, row: 3 }, acts: [] }],
          hazards: [
            {
              id: 'h1',
              name: '绊网',
              kind: 'trap',
              cell: { col: 5, row: 5 },
              revealed: false,
              spent: false,
            },
          ],
        },
      ],
    });
    const maps = await loadBattleMapPresets(layout, 'full');
    expect(maps[0]?.pois?.[0]?.name).toBe('石山旅店');
    expect(maps[0]?.hazards?.[0]?.dc).toBeUndefined();
  });
});
