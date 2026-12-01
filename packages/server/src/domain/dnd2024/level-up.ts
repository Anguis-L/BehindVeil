import {
  SPELL_SLOT_RESOURCE_NAMES,
  type ClassDefinition,
  type Dnd5eSheet,
  type ProgressionTable,
  type Resource,
  type SpellSlotTable,
} from '@behindveil/shared';
import { abilityModifier, planLevelUp, proficiencyBonus } from './progression.js';
import { slotResourcesFrom } from './spellcasting.js';

/**
 * 升级的**写路径计算**（M25 / P0-2）。
 *
 * ## 为什么需要它
 *
 * `Dnd5eSheet.level` 在此之前是只读字段：`/dnd2024/level-up/advice` 与 `/plan` 只会
 * 告诉玩家「升到 2 级该拿什么」，**没有任何代码把等级真的加上去**。按幕升级的模组
 * （LMoP：一幕末升 2 级 … 结束 5 级）因此全程停在 1 级，后半段的 CR3–4 遭遇全失衡。
 *
 * 这里只做「把确定值算出来并写进卡」，**不做**专长/属性点/子职的选择——那是建议层
 * （`recommend.ts`）的事，两者刻意分开：建议可以争论，等级与生命值不能。
 *
 * ## 数值口径（全部来自规则表，客户端一个数都传不进来）
 *
 * - `level`：+1（一次只升一级；跳级/降级/越界由本函数拒绝）。
 * - 熟练加值：`proficiencyBonus(toLevel, table)`，与 `planLevelUp` / 建议接口同源。
 * - 生命值上限：加上 `planLevelUp(...).recommendedHpGain`（职业固定值 + 体质调整，
 *   负体质时每级至少 +1）。**加增量而不是重算**：卡上写死的 HP 是团里的既成事实，
 *   重算会把 Host 手工修正过的手感抹掉。
 * - 法术位：施法职业用 `slotResourcesFrom` 按新等级重建（旧余额被替换 = 升级即回满）；
 *   非施法职业、或法术位表未装载时原样不动（算不出就别动，见 CODING_STANDARDS §1.1）。
 */

/** 法术位资源名（用于把 `resources` 里的法术位条目与其它资源分开） */
const SLOT_RESOURCE_NAMES: ReadonlySet<string> = new Set(Object.values(SPELL_SLOT_RESOURCE_NAMES));

export interface LevelUpInput {
  sheet: Dnd5eSheet;
  /** 状态板上的资源余额（法术位与其他资源混在一起） */
  resources: readonly Resource[];
  cls: ClassDefinition;
  table: ProgressionTable;
  /** 法术位表；缺失（未装载）时不动 `resources` */
  slots: SpellSlotTable | null;
  /** 目标等级；缺省 = 当前 +1 */
  toLevel?: number;
}

export interface LevelUpResult {
  ok: true;
  /** 升级后的角色卡（调用方整条写回状态板） */
  sheet: Dnd5eSheet;
  /** 升级后的资源（法术位已按新等级重建） */
  resources: Resource[];
  fromLevel: number;
  toLevel: number;
  /** 卡上原来的熟练加值 */
  pbFrom: number;
  /** 按新等级算出的熟练加值 */
  pbTo: number;
  hpGained: number;
  hpMaxFrom: number;
  hpMaxTo: number;
  /** 新法术位（空数组 = 非施法职业或法术位表缺失） */
  slots: Resource[];
  slotsRebuilt: boolean;
  /** 新等级获得的职业特性名 */
  features: string[];
  /** 人读摘要（进界面/系统提示） */
  summary: string;
}

export type LevelUpOutcome = LevelUpResult | { ok: false; reason: string };

/** 一次升级：把等级、熟练、生命值与法术位一起推上去 */
export function applyLevelUp(input: LevelUpInput): LevelUpOutcome {
  const { sheet, cls, table } = input;
  const fromLevel = sheet.level ?? 1;
  const toLevel = input.toLevel ?? fromLevel + 1;

  // 顺序有意如此：先答「到底能不能升」，再算数值——错的分支不能产生任何副作用
  if (fromLevel >= 20) {
    return { ok: false, reason: `角色已经是 ${fromLevel} 级（满级 20），没有更高的等级` };
  }
  if (toLevel > 20) {
    return { ok: false, reason: `目标等级 ${toLevel} 超过 20：5e 的等级上限是 20` };
  }
  if (toLevel <= fromLevel) {
    return {
      ok: false,
      reason: `不能降级：当前 ${fromLevel} 级，请求的是 ${toLevel} 级（升级只前进）`,
    };
  }
  if (toLevel !== fromLevel + 1) {
    return {
      ok: false,
      reason: `不能跳级：当前 ${fromLevel} 级，一次只能升到 ${fromLevel + 1} 级（要连升请逐级点）`,
    };
  }

  const plan = planLevelUp(cls, table, fromLevel, abilityModifier(sheet.abilities.con));
  const pbTo = proficiencyBonus(toLevel, table);
  const hpMaxFrom = sheet.hp.max;
  const hpGained = plan.recommendedHpGain;
  const hpMaxTo = hpMaxFrom + hpGained;

  const isCaster = cls.spellcasting !== undefined;
  // 法术位表缺失时不动 resources：算不出新表就别删旧余额（CODING_STANDARDS §1.1「不要靠假设推进」）
  const slotsRebuilt = isCaster && input.slots !== null;
  let slots: Resource[] = [];
  let resources = [...input.resources];
  if (isCaster && input.slots !== null) {
    slots = slotResourcesFrom(input.slots, cls.id, toLevel);
    resources = [...input.resources.filter((r) => !SLOT_RESOURCE_NAMES.has(r.name)), ...slots];
  }

  const slotText =
    slotsRebuilt && slots.length > 0
      ? `，${slots.map((s) => `${s.name} ${s.current}/${s.max}`).join('、')}`
      : '';
  const featureText = plan.features.length > 0 ? `，新特性：${plan.features.join('、')}` : '';

  return {
    ok: true,
    sheet: {
      ...sheet,
      level: toLevel,
      proficiencyBonus: pbTo,
      // 升级回血：current 同步加上增量，但不超过新上限（异常卡也收敛到合法态）
      hp: { max: hpMaxTo, current: Math.min(hpMaxTo, sheet.hp.current + hpGained) },
    },
    resources,
    fromLevel,
    toLevel,
    pbFrom: sheet.proficiencyBonus,
    pbTo,
    hpGained,
    hpMaxFrom,
    hpMaxTo,
    slots,
    slotsRebuilt,
    features: plan.features,
    summary: `升到 ${toLevel} 级：HP ${hpMaxFrom}→${hpMaxTo}，熟练 +${sheet.proficiencyBonus}→+${pbTo}${slotText}${featureText}`,
  };
}
