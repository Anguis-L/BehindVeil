import { distanceFt, type BattleMapState, type Cell, type TokenState } from '@behindveil/shared';

/**
 * 借机攻击预览（E6）：移动**之前**告诉玩家「这一步会触发谁的借机攻击」。
 *
 * ## 为什么前端要算一遍
 * 服务端 `domain/battlemap/opportunity.ts` 的 `opportunityAttackers` 是**权威**：
 * 移动落地后由它决定谁打谁、掷什么骰。前端算一遍只是为了**预告**——
 * 让玩家在点下移动之前就知道「我这一走会被咬一口」。
 *
 * ## 口径与服务端的对应关系（**逐条核对过**）
 * | 判定 | 服务端 | 本模块 |
 * |---|---|---|
 * | 敌对关系 | `isOpposing`：`pc:` 与 `mon:` 互为敌对 | `isOpposing`（同一条规则） |
 * | 触及范围 | `reachFt`（默认 5 尺） | `ftPerCell`（5 尺 = 1 格） |
 * | 距离 | `distanceFt`（对角按一格算） | `distanceFt`（**同一个 shared 函数**） |
 * | 触发条件 | 起点在范围内 **且** 终点不在范围内 | 同 |
 * | 撤离豁免 | `disengage === true` ⇒ 直接返回空 | 同 |
 *
 * ## ⚠️ 已知的**有意**差异：PC 作为攻击者时不显示数值
 * 服务端给 PC 算攻击加值要走一整套 5e 武器口径
 * （`weaponOf` → `weaponAttackBonus` → `abilityMod` → `effectiveStr` → `applySpellAc`…），
 * 其中 `effectiveStr`（力量手套）、`applySpellAc`（法术 AC）等**在 server 包内**
 * （`domain/combat/item-effects.ts`、`domain/combat/spell-effects.ts`），
 * `packages/shared` 引不到 ⇒ **前端复刻一套必然与服务端漂移**。
 *
 * ⇒ 所以：**PC 作为攻击者时只显示「敌对角色」，不编攻击加值与伤害骰式**。
 * **宁可不显示数值，也不要显示和服务端不一样的数值**——
 * 后者会让玩家按错的数值做决策，比没有预览更糟。
 *
 * **怪物作为攻击者时**的攻击加值 / 伤害骰式 / 名字**全部取自状态板**
 * （`board.monsters[id]` 的 `attackBonus` / `damageExpr` / `name`），
 * 与服务端 `opportunityAttackers` 读的是**同一个字段** ⇒ 逐项相同 ✓
 * （一致性由 `00.development/m25/probe-opportunity-parity.mjs` 实测核对）。
 *
 * ## ⚠️ 已知的**有意**差异之二：预告的是「规则判定」，不是「结算结果」
 * 服务端 `resolveOpportunityAttacks` 在掷骰前还会跳过两类令牌：
 * ① 已被打倒的敌人（0 血）；② 反应槽已用完的敌人。
 * 这两条**在服务端那一层**判定，本模块**不重复实现**——
 * 反应槽是回合态、随时在变，前端读到的是**上一次广播**的快照，
 * 拿它当权威反而会误报（「它反应已用完」可能下一条广播就变了）。
 *
 * ⇒ 但**已打倒的怪物**是**稳定事实**（HP 只减不增，除非治疗），
 * 而它会让玩家看到「这只已经死了的怪还要咬我」的假警报 ⇒
 * 前端**过滤掉 0 血的怪物**（见 `monsterHpOf`）。这与服务端
 * `resolveOpportunityAttacks` 的 `hp.current <= 0 → continue` **同口径**，
 * 只是提前了一步，不改变「谁会打」的判定集合。
 *
 * ⚠️ **注意**：服务端 `opportunityAttackers` **本身不**过滤 0 血怪物
 * （它的单测明确记录了这条边界：「已经被打倒的敌人仍会触发？」→ 会）。
 * 所以「触发集合」在这一点上**前端比服务端少一项**——
 * 这是**有意的**：服务端那一项到结算时会被跳过，预告它等于预报一件不会发生的事。
 * 跨包核对脚本把这个差异**单列标注**（不算失败）。
 */

/** 服务端 `DEFAULT_REACH_FT`：触及范围默认 5 尺 */
export const DEFAULT_REACH_FT = 5;

/** 预览用的最小输入（前端拿得到的那部分） */
export interface OpportunityPreviewInput {
  /** 地图（令牌与网格） */
  map: BattleMapState;
  /** 状态板：怪物条目（攻击加值 / 伤害骰式 / 名字 / 当前血量） */
  monsters?: Record<
    string,
    { name?: string; attackBonus?: number; damageExpr?: string; hp?: { current: number } }
  >;
  /** 状态板：PC 条目（当前血量；用来判断敌对 PC 是否已倒下） */
  pcs?: Record<string, { hp?: { current: number } }>;
  /** 移动者令牌 id */
  moverId: string;
  /** 移动起点 */
  from: Cell;
  /** 移动终点 */
  to: Cell;
  /**
   * 撤离（Disengage）：本次移动不触发借机攻击。
   *
   * ⚠️ **这里必须是「服务端真的会给免借机豁免」的口径**，不是「界面勾了那个框」。
   * 服务端 `handleMapMove` 的豁免条件是
   * `slotDisengage || (isHost && data.disengage === true)`——
   * **普通玩家勾了复选框也拿不到豁免**（那只是客户端的一个声明）。
   * 前端若照抄「勾了就不触发」，会给普通玩家一个**假的承诺**：
   * 界面说「不会触发借机攻击」，实际被咬了 ⇒ 比没有预览更糟。
   * ⇒ 调用方（面板）必须按**同一口径**算好再传进来（见面板的 `disengageExempt`）。
   */
  disengage?: boolean;
  /**
   * 移动者**已经花过撤离动作**（令牌 `slots.disengaged`）。
   *
   * 这是服务端认的**主要**豁免来源：玩家点「撤离」动作后，槽位被置上，
   * 本回合剩余移动都不触发借机攻击。⇒ 前端必须把它算进去，
   * 否则会出现「明明点了撤离，界面还说会被咬」。
   */
  disengagedSlot?: boolean;
  /**
   * 移动者是否**已经失能**（麻痹/震慑/石化/昏迷）。
   *
   * 失能者不能使用反应 ⇒ 借机攻击**根本轮不到它出手**。
   * 服务端 `spendTokenReaction` 在失能时直接拒绝（`incapacitated`），
   * 于是 `resolveOpportunityAttacks` 会记「反应已用完」并跳过——**等效于不触发**。
   * ⇒ 前端据此不再预告（否则预告一件不会发生的事）。
   */
  moverIncapacitated?: boolean;
}

/** 预览里的一条借机攻击者 */
export interface OpportunityPreviewEntry {
  /** 攻击者令牌 id */
  tokenId: string;
  /** 显示名 */
  name: string;
  /** 攻击加值；`undefined` = 前端不编（PC 作为攻击者，见模块注释） */
  attackBonus?: number;
  /** 伤害骰式；`undefined` = 没有或前端不编 */
  damageExpr?: string;
  /** 起点时的距离（尺），便于叙述「它从几步外扑上来」 */
  ft: number;
}

/**
 * 敌对判定：**PC 与怪物互为敌对**。
 *
 * 与服务端 `isOpposing` 同一口径（`pc:` 前缀 vs `mon:` 前缀）。
 */
export function isOpposing(a: string, b: string): boolean {
  const aPc = a.startsWith('pc:');
  const bPc = b.startsWith('pc:');
  return aPc !== bPc;
}

/**
 * 找出这一步会触发借机攻击的令牌（**预告**，不决定是否真的发生）。
 *
 * 判定与服务端 `opportunityAttackers` 同口径：
 * 「起点在敌对令牌的触及范围内 **且** 终点不在范围内」⇒ 该敌对令牌可以借机攻击。
 *
 * ⚠️ **移动路径不做逐格模拟**（服务端同样如此，ADR 已排除寻路）：
 * 只看起点与终点。
 *
 * ⚠️ **触及范围按 5 尺算，不读怪物卡上的 `reachFt`**：
 * 服务端 `opportunityAttackers` 的 `reachFt` 入参默认 5（`DEFAULT_REACH_FT`），
 * 而网关 `handleMapMove` **当前调用时没有传** ⇒ 服务端实际用的也是 5 尺。
 * 怪物卡上的 `reachFt`（如长臂猿 10 尺）**服务端借机判定并没有读**
 * （它只被 `tactics.ts` / `special-actions.ts` 的攻击候选读）⇒
 * 前端这里也**只按 5 尺算**，与服务端一致。
 * ⚠️ 别在这里「顺手」改成读卡上的 `reachFt`——那会让预告比服务端更宽，
 * 反而制造「界面说会被咬、实际没有」的不一致。
 */
export function opportunityPreviewEntries(
  input: OpportunityPreviewInput,
): OpportunityPreviewEntry[] {
  const { map, moverId, from, to } = input;
  // 撤离豁免：服务端 `handleMapMove` 只认「真花过撤离动作」或「Host 的临场豁免」。
  // 调用方按同一口径把 `disengage` 传进来 ⇒ 这里与 `opportunityAttackers`
  // 的 `if (input.disengage === true) return []` 逐字同义。
  if (input.disengage === true) return [];
  // 失能者用不了反应 ⇒ 借机攻击轮不到它出手（服务端 `spendTokenReaction` 拒绝失能者）。
  if (input.moverIncapacitated === true) return [];

  const reach = DEFAULT_REACH_FT;
  const ftPerCell = map.grid.ftPerCell;

  return map.tokens
    .filter((t) => t.id !== moverId && isOpposing(t.id, moverId))
    .filter((t) => {
      const wasNear = distanceFt(t.cell, from, ftPerCell) <= reach;
      const stillNear = distanceFt(t.cell, to, ftPerCell) <= reach;
      return wasNear && !stillNear;
    })
    .filter((t) => !isDefeated(t, input))
    .map((t) => {
      const ft = distanceFt(t.cell, from, ftPerCell);
      if (!t.id.startsWith('mon:')) {
        // PC 作为攻击者 ⇒ 不编数值（见模块注释「已知的有意差异」）
        return { tokenId: t.id, name: '敌对角色', ft };
      }
      const monId = t.id.slice('mon:'.length);
      const mon = input.monsters?.[monId];
      return {
        tokenId: t.id,
        name: mon?.name ?? monId,
        ...(mon?.attackBonus !== undefined ? { attackBonus: mon.attackBonus } : {}),
        ...(mon?.damageExpr !== undefined ? { damageExpr: mon.damageExpr } : {}),
        ft,
      };
    });
}

/**
 * 这个敌对令牌**是不是已经倒下**（0 血 ⇒ 不会出手）。
 *
 * 与服务端 `resolveOpportunityAttacks` 的「倒下的敌人不再出手」同一口径
 * （`mon.hp.current <= 0 → continue`）。PC 侧看状态板 `sheet.hp.current`，
 * 怪物侧看 `board.monsters[id].hp.current`。
 *
 * ⚠️ 服务端 `opportunityAttackers` **不**做这个过滤（它的判定集合里仍含 0 血怪物，
 * 到结算层才跳过）。前端提前过滤是为了**不预报一件不会发生的事**，
 * 是**有意的**更严格，跨包核对脚本单列标注。
 */
function isDefeated(token: TokenState, input: OpportunityPreviewInput): boolean {
  if (token.id.startsWith('mon:')) {
    const mon = input.monsters?.[token.id.slice('mon:'.length)];
    // 查不到血量 ⇒ 不臆断它倒了（服务端同样：查不到就不跳过）
    return mon?.hp !== undefined && mon.hp.current <= 0;
  }
  // PC：状态板里的 hp 才是权威（前端拿得到 `board.pcs[key].sheet.hp.current`）
  const pc = input.pcs?.[token.id.slice('pc:'.length)];
  return pc?.hp !== undefined && pc.hp.current <= 0;
}

/** 一条借机攻击者的人话描述（与服务端 `opportunityPreview` 的措辞同款） */
export function opportunityPreviewLine(entry: OpportunityPreviewEntry): string {
  const parts: string[] = [];
  if (entry.attackBonus !== undefined) parts.push(`攻击 +${entry.attackBonus}`);
  if (entry.damageExpr !== undefined) parts.push(`伤害 ${entry.damageExpr}`);
  const detail = parts.length === 0 ? '' : `（${parts.join('，')}）`;
  return `${entry.name}${detail}`;
}

/**
 * 整个预览的**一句话**（界面提示用）。
 *
 * - 没有借机攻击者 ⇒ 空串（界面不显示任何东西，别用「无」占位）。
 * - 免借机 ⇒ 明确的「不会触发」提示（玩家要知道自己勾的撤离在起作用）。
 *
 * @param exempt 移动者**这次移动是否真的免借机**（与服务端同一口径，见
 *   `OpportunityPreviewInput.disengage`）。传 false 时**不显示**「不会触发」——
 *   否则会给普通玩家一个假承诺（普通玩家勾复选框服务端并不认）。
 */
export function opportunityPreviewText(
  entries: readonly OpportunityPreviewEntry[],
  exempt: boolean,
): string {
  if (exempt) return '已声明撤离：本次移动不会触发借机攻击';
  if (entries.length === 0) return '';
  const lines = entries.map(opportunityPreviewLine);
  return `这一步会触发借机攻击：${lines.join('；')}`;
}
