import { describe, expect, it } from 'vitest';
import type { BattleMapState } from '@behindveil/shared';
import {
  isOpposing,
  opportunityPreviewEntries,
  opportunityPreviewLine,
  opportunityPreviewText,
  type OpportunityPreviewInput,
} from './opportunity-preview.js';

/**
 * 借机攻击预览（E6）的前端单测。
 *
 * 判据与**服务端** `domain/battlemap/opportunity.ts` 的 `opportunityAttackers` 同口径：
 * 起点在敌对令牌触及范围内、终点不在 ⇒ 触发借机攻击。
 *
 * 跨包一致性由 `00.development/m25/probe-opportunity-parity.mjs` 实测核对
 * （同一组输入跑前端与服务端，逐项比对）—— 单测钉住**规则口径**，探针钉住**跨包一致**。
 */

const GRID = { cols: 20, rows: 12, ftPerCell: 5 };

function mapWith(tokens: BattleMapState['tokens']): BattleMapState {
  return {
    name: '测试图',
    asset: 'maps/test.webp',
    grid: GRID,
    tokens,
    hazards: [],
    pois: [],
    playerVisible: true,
  };
}

function token(id: string, col: number, row: number) {
  return {
    id,
    cell: { col, row },
    size: 1,
    speedFt: 30,
    movedFt: 0,
  };
}

/** 标准夹具：PC 在 (2,2)，怪物在 (3,2)（贴脸，5 尺内） */
function baseInput(over: Partial<OpportunityPreviewInput> = {}): OpportunityPreviewInput {
  return {
    map: mapWith([token('pc:p1', 2, 2), token('mon:g1', 3, 2)]),
    monsters: { g1: { name: '地精', attackBonus: 4, damageExpr: '1d6+2' } },
    moverId: 'pc:p1',
    from: { col: 2, row: 2 },
    to: { col: 6, row: 2 },
    ...over,
  };
}
describe('isOpposing（敌对判定）', () => {
  it('PC 与怪物互为敌对', () => {
    expect(isOpposing('pc:a', 'mon:b')).toBe(true);
    expect(isOpposing('mon:b', 'pc:a')).toBe(true);
  });

  it('同类不互为敌对', () => {
    expect(isOpposing('pc:a', 'pc:b')).toBe(false);
    expect(isOpposing('mon:a', 'mon:b')).toBe(false);
  });
});

describe('opportunityPreviewEntries（借机攻击预告）', () => {
  it('移出敌对令牌的触及范围 ⇒ 命中借机攻击者', () => {
    const entries = opportunityPreviewEntries(baseInput());
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ tokenId: 'mon:g1', name: '地精', attackBonus: 4 });
    expect(entries[0]?.damageExpr).toBe('1d6+2');
  });

  it('终点仍在触及范围内 ⇒ 不触发', () => {
    // 从 (2,2) 移到 (3,2)：仍在怪物 1 格（5 尺）内
    const entries = opportunityPreviewEntries(baseInput({ to: { col: 3, row: 2 } }));
    expect(entries).toEqual([]);
  });

  it('起点与终点都不在触及范围内 ⇒ 不触发', () => {
    const input = baseInput({
      map: mapWith([token('pc:p1', 10, 5), token('mon:g1', 2, 1)]),
      from: { col: 10, row: 5 },
      to: { col: 14, row: 5 },
    });
    expect(opportunityPreviewEntries(input)).toEqual([]);
  });

  it('撤离声明 ⇒ 不触发（与服务端 disengage 同一口径）', () => {
    expect(opportunityPreviewEntries(baseInput({ disengage: true }))).toEqual([]);
  });

  /**
   * 免借机的**真正**口径在调用方（面板）：服务端只认
   * 「花过撤离动作」或「Host 的临场豁免」——普通玩家勾复选框服务端不认。
   * 这一条钉住本模块的职责边界：**豁免标志由调用方按服务端口径算好传进来**，
   * 本模块只照着执行（`disengage === true` ⇒ 不触发）。
   */
  it('调用方没给豁免标志 ⇒ 照常触发（豁免判定不在本模块）', () => {
    expect(opportunityPreviewEntries(baseInput())).toHaveLength(1);
  });

  it('PC 与 PC 不互为敌对 ⇒ 不触发', () => {
    const input = baseInput({
      map: mapWith([token('pc:p1', 2, 2), token('pc:p2', 3, 2)]),
    });
    expect(opportunityPreviewEntries(input)).toEqual([]);
  });

  it('PC 与怪物互为敌对 ⇒ 触发（怪物移动时 PC 也会借机攻击）', () => {
    const input = baseInput({
      map: mapWith([token('pc:p1', 2, 2), token('mon:g1', 3, 2)]),
      moverId: 'mon:g1',
      from: { col: 3, row: 2 },
      to: { col: 7, row: 2 },
    });
    const entries = opportunityPreviewEntries(input);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.tokenId).toBe('pc:p1');
  });

  it('PC 作为攻击者时不编攻击加值与伤害骰式（前端不编与服务端不同的数值）', () => {
    const input = baseInput({
      map: mapWith([token('pc:p1', 2, 2), token('mon:g1', 3, 2)]),
      moverId: 'mon:g1',
      from: { col: 3, row: 2 },
      to: { col: 7, row: 2 },
    });
    const entries = opportunityPreviewEntries(input);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.attackBonus).toBeUndefined();
    expect(entries[0]?.damageExpr).toBeUndefined();
    expect(entries[0]?.name).toBe('敌对角色');
  });

  it('起点时的距离被记下来（便于叙述「它从几步外扑上来」）', () => {
    const entries = opportunityPreviewEntries(baseInput());
    expect(entries[0]?.ft).toBe(5);
  });

  it('多个敌对令牌都会列出（每个都可能借机攻击）', () => {
    const input = baseInput({
      map: mapWith([token('pc:p1', 2, 2), token('mon:g1', 3, 2), token('mon:g2', 2, 3)]),
      monsters: {
        g1: { name: '地精', attackBonus: 4, damageExpr: '1d6+2' },
        g2: { name: '地精喽啰', attackBonus: 4, damageExpr: '1d4+2' },
      },
    });
    const entries = opportunityPreviewEntries(input);
    expect(entries.map((e) => e.tokenId).sort()).toEqual(['mon:g1', 'mon:g2']);
  });
});

/**
 * 「已倒下 / 已失能」这两档：服务端在**结算层**跳过，前端提前不预告。
 *
 * 为什么值得单独钉：这两条是「规则判定集合」与「实际会出手」之间的落差。
 * 前端若照抄服务端的**判定集合**，就会预报一件根本不会发生的事
 * （「这只已经死了的怪还要咬我」）——那比没有预览更糟。
 */
describe('已倒下 / 已失能：预告要过滤掉不会出手的令牌', () => {
  it('0 血的怪物不预告（服务端结算层会跳过它）', () => {
    const input = baseInput({
      monsters: {
        g1: { name: '地精', attackBonus: 4, damageExpr: '1d6+2', hp: { current: 0 } },
      },
    });
    expect(opportunityPreviewEntries(input)).toEqual([]);
  });

  it('还有血的怪物照常预告', () => {
    const input = baseInput({
      monsters: {
        g1: { name: '地精', attackBonus: 4, damageExpr: '1d6+2', hp: { current: 3 } },
      },
    });
    expect(opportunityPreviewEntries(input)).toHaveLength(1);
  });

  it('查不到血量 ⇒ 不臆断它倒了（照常预告）', () => {
    const input = baseInput({ monsters: { g1: { name: '地精', attackBonus: 4 } } });
    expect(opportunityPreviewEntries(input)).toHaveLength(1);
  });

  it('0 血的敌对 PC 也不预告', () => {
    const input = baseInput({
      map: mapWith([token('pc:p1', 2, 2), token('pc:p2', 3, 2)]),
      pcs: { p2: { hp: { current: 0 } } },
    });
    // PC 与 PC 本来就不互为敌对 ⇒ 顺带钉住「不因为倒下才排除」
    expect(opportunityPreviewEntries(input)).toEqual([]);
  });

  it('移动者失能 ⇒ 用不了反应 ⇒ 借机攻击轮不到它出手', () => {
    const input = baseInput({ moverIncapacitated: true });
    expect(opportunityPreviewEntries(input)).toEqual([]);
  });
});

describe('文案', () => {
  it('怪物那侧带攻击加值与伤害骰式', () => {
    const line = opportunityPreviewLine({
      tokenId: 'mon:g1',
      name: '地精',
      attackBonus: 4,
      damageExpr: '1d6+2',
      ft: 5,
    });
    expect(line).toBe('地精（攻击 +4，伤害 1d6+2）');
  });

  it('没有数值时不留空括号', () => {
    const line = opportunityPreviewLine({ tokenId: 'pc:p1', name: '敌对角色', ft: 5 });
    expect(line).toBe('敌对角色');
  });

  it('没有借机攻击者 ⇒ 空串（界面不显示占位）', () => {
    expect(opportunityPreviewText([], false)).toBe('');
  });

  it('免借机 ⇒ 明确说「不会触发」', () => {
    expect(opportunityPreviewText([], true)).toContain('不会触发借机攻击');
  });

  it('免借机优先于「谁会打」（免了就是不会有）', () => {
    const entries = opportunityPreviewEntries(baseInput());
    expect(opportunityPreviewText(entries, true)).toContain('不会触发借机攻击');
  });

  it('不豁免时**不**说「不会触发」（不能给假承诺）', () => {
    const entries = opportunityPreviewEntries(baseInput());
    expect(opportunityPreviewText(entries, false)).not.toContain('不会触发');
  });

  it('有借机攻击者 ⇒ 一句话说清谁会打', () => {
    const entries = opportunityPreviewEntries(baseInput());
    const text = opportunityPreviewText(entries, false);
    expect(text).toContain('地精');
    expect(text).toContain('借机攻击');
  });
});
