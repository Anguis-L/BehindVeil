import type { PCSheet } from '@behindveil/shared';
import type { StateBoardPc } from '@behindveil/shared';

/**
 * 「把状态板上的角色变成一张卡」——**会话态与角色模板的边界**（2026-11-05）。
 *
 * ## 这条边界为什么必须显式存在
 *
 * `save-to-card` 原来只读**名册**（`roster.json`），而名册是**开团那一刻**的快照。
 * 于是开团后玩家在状态板上做的事——**升级**（`level-up` 只写 `board.pcs`）、
 * 改装备、加魔法物品——**全都不在名册里** ⇒ 存卡存的是「旧声明」，
 * 而玩家期待的是「我现在的样子」⇒ 存出来的卡等级/熟练/生命上限全是旧的。
 *
 * ⇒ 改成**读当前会话的状态板**。但状态板上的 sheet **混着会话态**：
 * HP 当前值、临时生命、死亡豁免、法术带来的生命上限加成、生命上限削减……
 * 这些**不该**进卡（卡是「下一场开局的角色模板」，不是「这一场的存档」）。
 *
 * ## 三类字段的处置
 *
 * | 类别 | 例子 | 处置 |
 * |---|---|---|
 * | **角色模板**（该带走） | 六维、熟练加值、等级、职业、装备、物品、`hp.max` | 原样带走 |
 * | **开局即满**（该重置） | `hp.current`、`tempHp`、`deathSaves` | 重置（`normalizeSheetForCard`） |
 * | **会话态**（该还原） | 法术带来的 `hp.max` 加成、生命上限削减 | **还原回模板值** |
 *
 * ## 「会话态还原」是最容易被漏掉的一类
 *
 * `aid`（援助术）把 `hp.max` **真的加上去**（+5），`hpMaxReduction`（生命汲取）
 * 把 `hp.max` **真的减下去**。这两个都写在 `sheet.hp.max` 里——
 * **光看 sheet 分不出「这个上限是模板的还是这一场被改过的」**。
 * ⇒ 必须拿**名册里的原始声明**当基准，把差值加回去。
 *
 * ⚠️ 这也说明了一件事：**「读状态板」不能无脑照抄**，
 * 得**同时读名册**当基准，否则会把一场戏的临时加成固化成角色模板。
 */

/** 5e 的 `hp.max` 在这一场被会话态改过多少（正=加成，负=削减） */
export interface SheetDrift {
  /** 生命上限的漂移量（`板上的 hp.max` − `模板的 hp.max`） */
  hpMaxDelta: number;
}

/**
 * 当前会话把 `hp.max` 改动了多少。
 *
 * - `aid`（援助术）：`+5`，到期时 `clearSpellEffects` 会把它退回去；
 * - `hpMaxReduction`（生命汲取）：`−N`，**长休**才复原。
 *
 * ⚠️ **两个来源可能同时存在**，所以是相加而不是取其一。
 * 判据**不重写**：`spellEffects` 的 `hpMaxBonus` 就在效果条目里（唯一真源）。
 */
export function sheetDriftOf(pc: StateBoardPc): SheetDrift {
  const spellBonus = (pc.spellEffects ?? []).reduce((sum, e) => sum + (e.hpMaxBonus ?? 0), 0);
  const reduction = Math.max(0, Math.trunc(pc.hpMaxReduction ?? 0));
  return { hpMaxDelta: spellBonus - reduction };
}

/**
 * 从状态板条目导出「可以存成卡」的角色模板。
 *
 * @param pc 状态板上的该成员条目（**当前会话**的状态）
 * @param templateSheet 名册里的**原始声明**（模板基准）；传 `undefined` 表示没有基准可用
 *   （例如该成员从未声明过、只存在于状态板）
 *
 * @returns 可以进卡的 sheet（**仍需**过 `normalizeSheetForCard` 重置开局值）
 */
export function cardSheetOf(pc: StateBoardPc, templateSheet: PCSheet | undefined): PCSheet {
  const sheet = pc.sheet;
  if (sheet.rulebook !== 'dnd5e') return sheet;

  /**
   * 生命上限还原成**模板值**。
   *
   * 有基准就用基准（准确）；没有基准就**不动**——
   * 宁可存下一个带临时加成的上限，也不要凭空造一个「减掉漂移量」的错上限。
   */
  let hp = sheet.hp;
  if (templateSheet !== undefined && templateSheet.rulebook === 'dnd5e') {
    const drift = sheetDriftOf(pc);
    if (drift.hpMaxDelta !== 0) {
      const templateMax = templateSheet.hp.max;
      hp = { max: templateMax, current: sheet.hp.current };
    }
  }

  /**
   * 死亡豁免与临时生命**是会话态**，不进卡。
   *
   * 理由：它们描述的是「这一场打到哪儿了」，
   * 而卡是「下一场开局的样子」⇒ 让 `normalizeSheetForCard` 统一重置。
   * ⚠️ 这里**只删会话态字段**，不碰模板字段——
   * `normalizeSheetForCard` 负责把 HP 当前值拉满。
   */
  const { deathSaves: _deathSaves, tempHp: _tempHp, ...rest } = sheet;

  return { ...rest, hp } as PCSheet;
}
