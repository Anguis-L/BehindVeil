import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * M14 叙事红线静态检查（T-M14-10 / 决议 2，FR-44 / ADR-4-05）。
 *
 * 决议 2 写死的红线：`scene`/`facts` 只承载**叙事性事实**（地点、时间、公开描述、
 * 已知线索），**不得承载数值、概率或判定结论**。数值永远走 check/damage/heal/
 * sanity/resource 由服务端掷骰。
 *
 * 与 initiative-redline.test.ts 同一手法：直接扫源码，不依赖 lint 配置是否生效。
 * 三层设防：
 *   1. **Schema 侧**：narrative 指令的 Schema 定义区内不得出现数值字段名
 *      （hp/san/dc/value/amount/dice/roll/total/current/max）；
 *   2. **命名侧**：全仓不得出现「自动推进剧情」语义的命名——决议 3 已否决
 *      定时器型 KP 主动回合，推进只能在玩家发言后的下一轮注入约束；
 *   3. **写路径侧**：narrative 相关代码不得碰 initiative / currentIdx。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 决议 3 否决的「自动推进/定时回合」语义命名 */
const FORBIDDEN_AUTO_ADVANCE =
  /\b(autoAdvanceNarrative|autoAdvanceAct|advanceAct|advanceBeat|autoBeat|tickNarrative|timerBeat|scheduleBeat|autoPlay|autoNarrate|idlePrompt)\b/i;

/** 数值字段名（红线：不得出现在 narrative 的 Schema 内） */
const NUMERIC_FIELD_NAMES = [
  'hp',
  'san',
  'dc',
  'value',
  'amount',
  'dice',
  'roll',
  'total',
  'current',
  'max',
];

async function sourceFiles(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (
        (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) ||
        entry.name.endsWith('.vue')
      ) {
        const rel = path.relative(ROOT, full).replaceAll('\\', '/');
        files.set(rel, await readFile(full, 'utf8'));
      }
    }
  }
  for (const pkg of ['shared', 'server', 'web']) {
    await walk(path.join(ROOT, 'packages', pkg, 'src'));
  }
  return files;
}

describe('M14 叙事红线（决议 2：只写叙事，不写数值）', () => {
  it('全仓扫到了三个包的源码（防夹具静默失效）', async () => {
    const files = await sourceFiles();
    expect(files.size).toBeGreaterThan(50);
  });

  it('narrative 指令的 Schema 定义内不出现数值字段名', async () => {
    const files = await sourceFiles();
    const schemaFile = 'packages/server/src/domain/ai-directive/schema.ts';
    const code = files.get(schemaFile);
    expect(code, `${schemaFile} 不存在`).toBeDefined();

    // 截取 NarrativeDirectiveSchema 及其邻近的 ScenePatchSchema 定义区
    const src = code ?? '';
    const start = src.indexOf('ScenePatchSchema');
    const end = src.indexOf('export type NarrativeDirective');
    expect(start, '找不到 ScenePatchSchema').toBeGreaterThan(-1);
    expect(end, '找不到 NarrativeDirective 类型导出').toBeGreaterThan(start);
    const region = src.slice(start, end);

    const offenders = NUMERIC_FIELD_NAMES.filter((field) =>
      // 形如 `field:` 的对象键（即某个数值字段真的进了 schema）
      new RegExp(`\\b${field}\\s*:`).test(region),
    );
    expect(
      offenders,
      `narrative Schema 内出现数值字段（决议 2 红线：scene/facts 只承载叙事性事实）：${offenders.join(', ')}`,
    ).toEqual([]);
  });

  it('narrative 指令只允许 scene / facts / actId / beatId / label 这几个键', async () => {
    const files = await sourceFiles();
    const src = files.get('packages/server/src/domain/ai-directive/schema.ts') ?? '';
    const start = src.indexOf('export const NarrativeDirectiveSchema');
    const end = src.indexOf('export type NarrativeDirective');
    const region = src.slice(start, end);

    // 抓取 strictObject 内的顶层键
    const keys = [...region.matchAll(/^\s{2}(\w+):/gm)].map((m) => m[1]);
    const allowed = new Set(['op', 'scene', 'facts', 'actId', 'beatId', 'label']);
    const unexpected = keys.filter((k) => !allowed.has(k));
    expect(
      unexpected,
      `narrative 指令出现未预期字段（新增字段须同步评估是否违反决议 2 红线）：${unexpected.join(', ')}`,
    ).toEqual([]);
  });

  it('全仓无自动推进剧情的语义命名（决议 3：不引入定时器主动回合）', async () => {
    const files = await sourceFiles();
    const offenders = [...files.entries()]
      .filter(([, code]) => FORBIDDEN_AUTO_ADVANCE.test(code))
      .map(([rel]) => rel);
    expect(
      offenders,
      `出现自动推进语义命名（决议 3 已否决定时器型 KP 主动回合，推进只能在玩家发言后的下一轮注入约束）：\n${offenders.join('\n')}`,
    ).toEqual([]);
  });

  it('narrative 写路径不碰先攻看板（initiative 仍只有 Host 手动写）', async () => {
    const files = await sourceFiles();
    const rel = 'packages/server/src/domain/narrative/input.ts';
    const code = files.get(rel);
    expect(code, `${rel} 不存在`).toBeDefined();
    expect(/initiative|currentIdx/i.test(code ?? ''), '叙事装配模块出现先攻字段').toBe(false);
  });

  it('叙事状态补丁不产生 pcs（数值通道分离的结构保证）', async () => {
    const files = await sourceFiles();
    const src = files.get('packages/server/src/domain/stateboard/engine-writes.ts') ?? '';
    const start = src.indexOf('export function narrativePatch');
    const end = src.indexOf('// ---- ', start + 10);
    const region = src.slice(start, end === -1 ? undefined : end);
    expect(region.length, '找不到 narrativePatch 实现').toBeGreaterThan(100);
    // patch 对象里不得出现 pcs 键
    expect(/\bpcs\s*:/.test(region), 'narrativePatch 的补丁里出现 pcs（数值通道被混入）').toBe(
      false,
    );
  });
});
