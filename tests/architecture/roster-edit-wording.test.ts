import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROSTER_EDIT_BLOCKED_MESSAGE, rosterEditBlockReason } from '@behindveil/shared';

/**
 * 「开团后能不能改名册」的**判据与措辞只有一份**（P1-8 / P2-21）。
 *
 * ## 为什么要钉这条
 *
 * 这条规则**三处都要说同一句话**：界面（禁用原因 / tooltip）、服务端（名册操作的 409）、
 * `sync-to-board` 的 409。而这条缺陷**整个就是从「同一件事在不同地方有不同说法」来的** ——
 * UI 禁用了它自己 tooltip 推荐的路径、服务端 404 又在教同一条走不通的路。
 *
 * 所以 canonical（判据 + 那一句文案）住在 `packages/shared/src/roster-edit.ts`，**三处都引用它**。
 * 本用例钉的**不是**「两份拷贝是否逐字一致」（那等于把「两处真源」制度化 ——
 * 本仓在 task-34 已经因为这个理由删掉过一条同形的用例），而是：
 * **除了 canonical 那一份，别处不许再出现第二份**（字面量或重新实现）。
 *
 * （P2-21 落地时 web 那份暂时还是副本，当时这里有一条「过渡守卫」断言两份逐字一致；
 * 收尾把 web 改成 `export … from '@behindveil/shared'` 之后，**那条过渡用例已按约定删除**，
 * 换成下面这条更强的「不许有第二份」。）
 */

const ROOT = path.resolve(__dirname, '../..');
const SHARED_CANON = path.join(ROOT, 'packages/shared/src/roster-edit.ts');
const SERVER_PCS = path.join(ROOT, 'packages/server/src/gateway/http/pcs.ts');
const WEB_STORE = path.join(ROOT, 'packages/web/src/stores/session.ts');

/** 去掉注释（避免注释里出现同一句话就让断言假绿） */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('P2-21 名册操作的判据与措辞：全仓只有一份（shared）', () => {
  it('canonical：判据的三个态 + 文案必须给出「为什么」与「该走哪条路」', () => {
    expect(rosterEditBlockReason({ sessionActive: true, alreadyOnBoard: true })).toBe(
      ROSTER_EDIT_BLOCKED_MESSAGE,
    );
    // 未开团、以及开团后还没进会话的成员（中途加入者）都必须放行
    expect(rosterEditBlockReason({ sessionActive: true, alreadyOnBoard: false })).toBeNull();
    expect(rosterEditBlockReason({ sessionActive: false, alreadyOnBoard: true })).toBeNull();
    expect(ROSTER_EDIT_BLOCKED_MESSAGE).toContain('重开团');
    expect(ROSTER_EDIT_BLOCKED_MESSAGE).toContain('状态板');
  });

  it('canonical 文件确实定义了这个常量（防止守卫被搬空）', () => {
    const canon = stripComments(readFileSync(SHARED_CANON, 'utf8'));
    expect(canon).toContain('export const ROSTER_EDIT_BLOCKED_MESSAGE');
  });

  it('服务端**引用常量**，不许自己抄一份字面量', () => {
    const code = stripComments(readFileSync(SERVER_PCS, 'utf8'));
    expect(code).toContain('ROSTER_EDIT_BLOCKED_MESSAGE');
    expect(code, '服务端出现了第二份字面量（那就是两处真源）').not.toContain(
      ROSTER_EDIT_BLOCKED_MESSAGE,
    );
  });

  it('界面**引用共享层**，本文件里不留第二份字面量', () => {
    const web = stripComments(readFileSync(WEB_STORE, 'utf8'));
    expect(web, '界面应当从 @behindveil/shared 取判据').toContain('rosterEditBlockReason');
    expect(web, '界面应当 import/re-export 共享层，而不是自己实现').toMatch(
      /from '@behindveil\/shared'/,
    );
    expect(web, '界面出现了第二份字面量（P2-21 的收尾就是把它删掉）').not.toContain(
      ROSTER_EDIT_BLOCKED_MESSAGE,
    );
  });
});
