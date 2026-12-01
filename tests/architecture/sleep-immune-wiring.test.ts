import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MonsterSchema } from '@behindveil/shared';

/**
 * P2-19 接线红线：**睡眠术的免疫子句**（`sleepImmune`）不能是个「永远为空的字段」。
 *
 * 为什么单列一条守卫：Lead 在 task-38 里点破的正是这一类——
 * **引擎读一个字段，而没有任何数据会设它**，与「副 Host 面板看得见却点不动」
 * 「`/pc-cards` 有 REST 没界面」「施法面板选不到目标」**是同一类**：
 * **能力建好了，但通向它的路没有修**。
 *
 * 所以这条守卫钉住**四段路**都必须通：
 * 1. **schema** 有这个字段（卡与实例两侧）；
 * 2. **卡 → 实例的拷贝白名单**里有它（否则放桌后实例上永远是 `undefined`）；
 * 3. **网关真的读它**（`sleepImmuneOf`）；
 * 4. **数据里真的有卡填了它**（`data/monster-cards/` + `examples/monster-cards/` 至少各一张）。
 *
 * 出处与判据见 `packages/shared/src/monster.ts` 的字段注释（原文三条引文都在那儿）。
 */

const ROOT = path.resolve(__dirname, '../..');
const LIBRARY = path.join(ROOT, 'packages/server/src/domain/monster/library.ts');
const SOCKET = path.join(ROOT, 'packages/server/src/gateway/socket.ts');

/** 从源码里去掉注释（避免注释里出现字段名就让守卫假绿） */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('P2-19 睡眠免疫：四段路都要通（否则字段是死的）', () => {
  it('① schema：实例侧接受 `sleepImmune`（卡侧由 ② 的白名单覆盖）', () => {
    // 用**最小合法实例**（卡用的是 `hpExpr`，与实例的 `hp` 不同，别拿卡直接 parse）
    const base = {
      id: 'x',
      name: 'x',
      ac: 1,
      hp: { max: 1, current: 1 },
      attackBonus: 1,
    };
    expect(MonsterSchema.parse({ ...base, sleepImmune: true }).sleepImmune).toBe(true);
    expect(MonsterSchema.parse({ ...base }).sleepImmune).toBeUndefined();
  });

  it('② 卡 → 实例拷贝白名单里有它（`library.ts` 的唯一一处）', () => {
    const code = stripComments(readFileSync(LIBRARY, 'utf8'));
    // 类型清单 + 收集器各一处；少任一处，卡上填了也传不到实例
    expect(code, '类型清单缺 sleepImmune').toContain("'sleepImmune'");
    expect(code, '收集器缺 sleepImmune').toMatch(/card\.sleepImmune !== undefined/);
  });

  it('③ 网关真的读它（不是只写在 schema 里）', () => {
    const code = stripComments(readFileSync(SOCKET, 'utf8'));
    expect(code, 'socket 没有读 sleepImmune').toMatch(/sleepImmuneOf\(/);
    expect(code, 'socket 没有把它接到「自动成功」上').toContain("autoSucceedIf === 'sleep-immune'");
  });

  it('④ 数据里真的有卡填了它（两处卡库各至少 1 张）', () => {
    for (const [dir, label] of [
      ['data/monster-cards', 'data'],
      ['examples/monster-cards', 'examples'],
    ] as const) {
      const full = path.join(ROOT, dir);
      const withFlag = readdirSync(full)
        .filter((f) => f.endsWith('.json'))
        .filter((f) => {
          const raw = readFileSync(path.join(full, f), 'utf8');
          try {
            return JSON.parse(raw).sleepImmune === true;
          } catch {
            return false;
          }
        });
      expect(
        withFlag.length,
        `${label} 卡库里没有任何卡带 sleepImmune（字段又成死的了）`,
      ).toBeGreaterThan(0);
    }
  });
});
