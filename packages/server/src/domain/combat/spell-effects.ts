import type {
  BattleMapState,
  ConditionId,
  DamageType,
  SpellEffect,
  StateBoard,
  StateBoardPc,
} from '@behindveil/shared';
import { CONDITION_LABELS } from '@behindveil/shared';
import { sumBonusExpr } from './bonus-expr.js';
import { spellEffectsOf } from './condition-source.js';

/**
 * 法术效果映射表（M25 / P2-9）。
 *
 * ## 为什么需要这一层
 * `cast.ts` 的房规 R3 写着「`utility` 法术只记账、不产生数值，效果由 KP 叙事表达」——
 * 对 `detect magic` / `light` / `prestidigitation` 这类**叙述性**法术是正确的；
 * 但对 `bless`（攻击与豁免 **+1d4**）、`shield of faith`（**AC +2**）、`mage armor`
 * （**AC = 13 + 敏捷**）、`aid`（生命上限 **+5**）这类**效果本身就是数字**的法术，
 * 让 KP「叙事裁决」等于**要求 LLM 凭空产生数值**——那正是本项目存在的理由所要避免的。
 *
 * ## 为什么是服务端一张表（而不是数据侧加字段）
 * 数据侧加 `effectKind: 'narrative'|'numeric'` 只能回答「**是不是**数值型」，
 * **回答不了「是什么数值」**——`+2 AC` / 麻痹 / `13+敏捷` 终究要落在服务端。
 * 两处都写只会多一处分歧点。所以：**效果表收在这里一处、按 `spell.id` 查，
 * 不在表上的一律走 R3（行为不变）**，与 `item-effects.ts` 同一口径。
 *
 * ## 版本口径
 * 本仓法术数据是 `dnd2024` 一套（`examples/dnd2024/spells/`），LMoP 原文只有模组正文、
 * 不含法术描述，所以下面每条数值按**数据文件 + 5e 2024 口径**落地并逐条注明。
 * 2014 与 2024 在这几条上的加值相同（虔诚护盾 +2、法师护甲 13+敏捷、援助术 +5）。
 *
 * ## 本轮不做（并写清为什么）
 * - **`shield`（护盾术）**：AC +5，但它是**反应 + 1 轮**——本仓**没有反应窗口**
 *   （`action-economy` 有反应槽，但没有「被命中时」的触发时机）。给它常驻 +5
 *   **就是错的数值**，所以不做。
 * - **`bless`（祝福术）**：要求**每一次攻击检定与豁免**都多掷一颗 d4；落点要同时动
 *   `resolveAttack` / `resolveSave` 的**全部**调用点，而怪物特殊动作那 4 处
 *   `resolveSave` 在 `special-actions.ts`（本轮不可改）。只改一半 = 「打法术豁免有 +1d4、
 *   吃吐息没有」——正是我们一直在消灭的半成品。**形状**：两个入口各加一个「附加骰式」
 *   输入（`bonusExpr`）+ 一条守卫（凡 `resolveSave(`/`resolveAttack(` 都必须透传），
 *   再一次性接完全部路径。**本轮不落半成品**（与 P2-8「最后一发 d20」同一处置口径）。
 */

/** 一条已实现的法术效果 */
export interface SpellEffectMapping {
  /** **规范 id**（英文，与 `mechanics.json` 的 `id` 一致）：写进 `spellEffects[].id` 用它，重施替换才稳 */
  id: string;
  /**
   * 中文名（与 `mechanics.json` 的 `name` 一致）。
   *
   * **为什么必须两种都能查**：真实链路里 `resolveCast` 拿到的 `Spell.id` 是**中文名**
   * （`定身类人`）而不是英文 id——2026-10-31 实测：只按英文 id 查表 → 判成
   * `narrative-by-design` → **对怪物施放的定身类人什么都没落**，同一行还播「由 KP 叙事裁决」。
   */
  name: string;
  /** 展示名（进播报与 `spellEffects[].label`） */
  label: string;
  /** 需要**目标豁免失败**才生效（`hold person` / `blindness` 的 `resolution` 是 `save`） */
  requiresFailedSave: boolean;
  /** 施加的状态（`rounds` 只是展示值：本仓无定时器，重掷由 KP/Host 推进） */
  conditions?: ReadonlyArray<{ id: ConditionId; rounds?: number; note?: string }>;
  /** 需要施法者选一个状态时给的备选（目盲/耳聋） */
  choices?: ReadonlyArray<{ id: ConditionId; label: string }>;
  /** 挂到**施法者**身上的持续效果模板（AC / 生命上限） */
  effect?: {
    acBonus?: number;
    /** 由敏捷实时算的**设定值**（法师护甲）；与 `acBonus` 语义不同 */
    acSetFromDex?: boolean;
    hpMaxBonus?: number;
    /**
     * **攻击检定与豁免各多掷一颗的骰式**（祝福术 = `1d4`，P2-10）：进
     * `resolveAttack` / `resolveSave` 的 `bonusExpr`，是**独立一条骰**而非加值。
     */
    attackSaveBonusExpr?: string;
    /** **只给豁免**的附加骰（抵抗术 `1d4`） */
    saveBonusExpr?: string;
    /** **只给检定（技能/属性）**的附加骰（神导术 `1d4`） */
    checkBonusExpr?: string;
    /**
     * **伤害抗性**（防护毒素 = `['poison']`，P2-14）：与物品抗性**取并集**、不覆盖
     * （`applyDamageRules` 本就是合并语义）。读取口径见 `spellResistancesOf`。
     */
    resistances?: readonly DamageType[];
    /**
     * **豁免优势的范围**（防护毒素 = `['poison']`，P2-14）：只对**中毒**豁免给优势。
     * 消费方是 `item-effects.ts` 的 `saveAdvantageAgainst`（新增的那一档），
     * 由**效应来源**给出 `cause: 'poison'`——**不泛化成「凡毒伤一律给优势」**。
     */
    saveAdvantageAgainst?: readonly string[];
    expiresOn: 'long_rest' | 'short_rest' | 'concentration' | 'used';
    note?: string;
  };
  /**
   * **终止目标身上的状态**（P2-14）：次等复原术 / 防护毒素这类「结束一个状态」的法术。
   *
   * **只列原文写明的那些 id**——多列一个就是「比原文强」。原文（PHB 2024 法术详述/二环.htm）：
   * - 次等复原术：`目盲，耳聋，麻痹 或 中毒`（就这 4 个）；
   * - 防护毒素：`并结束其陷入的中毒状态`（就这 1 个）。
   */
  removesConditions?: readonly ConditionId[];
  /** 解除的粒度（默认 `'one'`；`'all'` = 全部压制，见 `SpellEffectMapping.removesMode`） */
  removesMode?: 'one' | 'all';
  /**
   * **豁免自动成功的条件**（P2-19）：目前只有 `'sleep-immune'`（睡眠术原文
   * *「不需要睡眠的生物（例如精灵）或免疫力竭状态的生物**自动成功**」*）。
   * 判据**来自卡上的数据** `sleepImmune`——引擎**不写死任何生物类型**
   * （亡灵/精灵是「不需要睡眠」，不是引擎里的名单）。
   */
  autoSucceedIf?: 'sleep-immune';
  /** 写进注释/播报的一条说明（含版本口径） */
  note: string;
}

/**
 * 已实现的法术效果（按 `spell.id` 查）。**不在表上的一律走 R3**。
 *
 * 只收 LMoP 1–5 级真实会用到的、且**能复用既有机制**的：
 * 结构化状态（`conditionsOf`）、AC 汇总（`armorClassOf`）、生命上限（`hpMaxReduction` 同口径）。
 */
export const SPELL_EFFECTS: Readonly<Record<string, SpellEffectMapping>> = {
  'hold-person': {
    label: '定身类人',
    id: 'hold-person',
    name: '定身类人',
    requiresFailedSave: true,
    conditions: [
      {
        id: 'paralyzed',
        rounds: 10,
        note: '专注至多 1 分钟；每回合结束可重掷豁免（本仓无定时器，由 KP/Host 推进）',
      },
    ],
    note: '5e 2024：感知豁免失败 → 麻痹；升环每高一环多一个目标（目标数由施法流程决定）',
  },
  'blindness-deafness': {
    label: '目盲术/耳聋术',
    id: 'blindness-deafness',
    name: '目盲术/耳聋术',
    requiresFailedSave: true,
    conditions: [
      { id: 'blinded', rounds: 10, note: '体质豁免失败 → 目盲（施法者选择目盲或耳聋）' },
    ],
    choices: [
      { id: 'blinded', label: '目盲' },
      { id: 'deafened', label: '耳聋' },
    ],
    note: '5e 2024：施法者选「目盲」或「耳聋」；本仓默认取第一个，可用 effectChoice 指定',
  },
  'shield-of-faith': {
    label: '虔诚护盾',
    id: 'shield-of-faith',
    name: '虔诚护盾',
    requiresFailedSave: false,
    effect: { acBonus: 2, expiresOn: 'concentration', note: '专注，至多 10 分钟' },
    note: '5e 2024：AC **+2**（附赠动作、专注）',
  },
  'mage-armor': {
    label: '法师护甲',
    id: 'mage-armor',
    name: '法师护甲',
    requiresFailedSave: false,
    // `acSetFromDex`：AC = 13 + 敏捷调整值（**设定值**，与 `acBonus` 不是一回事）
    effect: { acSetFromDex: true, expiresOn: 'long_rest', note: '8 小时' },
    note: '5e 2024：无甲时 AC = **13 + 敏捷调整值**（设定值，不叠加护甲）',
  },
  aid: {
    label: '援助术',
    id: 'aid',
    name: '援助术',
    requiresFailedSave: false,
    effect: { hpMaxBonus: 5, expiresOn: 'long_rest', note: '8 小时' },
    note: '5e 2024：生命上限**与当前生命值**各 +5',
  },
  bless: {
    label: '祝福术',
    id: 'bless',
    name: '祝福术',
    requiresFailedSave: false,
    /**
     * **攻击与豁免各多一颗 d4**（P2-10）。
     *
     * 数值口径：5e 2024《玩家手册》「祝福术」——目标数**至多 3 个生物**，
     * 每次攻击检定与豁免各 +1d4；专注，至多 1 分钟。
     * **2014 与 2024 在这三条上相同**（3 个目标 / +1d4 / 专注 1 分钟），所以不做版本分支。
     * 升环只加目标数、不改骰面（升环增量由施法流程按目标数落地）。
     *
     * `expiresOn: 'concentration'`：专注结束即失效（与 task-23 的虔诚护盾同一口径；
     * 长休同样清除——**不会留下永远清不掉的效果**）。
     */
    effect: {
      attackSaveBonusExpr: '1d4',
      expiresOn: 'concentration',
      note: '专注，至多 1 分钟；至多 3 个生物（2014 与 2024 同）',
    },
    note: '5e 2024：攻击检定与豁免**各 +1d4**，至多 3 个目标，专注至多 1 分钟',
  },
  guidance: {
    label: '神导术',
    id: 'guidance',
    name: '神导术',
    requiresFailedSave: false,
    /**
     * 目标**一次属性检定** +1d4。
     * 口径（5e 2024《玩家手册》「神导术」）：接触、专注至多 1 分钟；目标在法术结束**之前**
     * 的下一次属性检定上 +1d4 —— 即**用掉即结束**（2014 同）。
     * `expiresOn: 'used'` = 用掉那一次后立刻清除；**同时**仍随专注结束与长休清除（两条路都要有，
     * 否则「挂着不用」的神导术会永远留着 —— 那是比原文强的偏差）。
     */
    effect: {
      checkBonusExpr: '1d4',
      expiresOn: 'used',
      note: '专注，至多 1 分钟；用掉一次检定后结束',
    },
    note: '5e 2024：下一次属性检定 +1d4，用掉即结束（2014 同）',
  },
  resistance: {
    label: '抵抗术',
    id: 'resistance',
    name: '抵抗术',
    requiresFailedSave: false,
    effect: {
      saveBonusExpr: '1d4',
      expiresOn: 'used',
      note: '专注，至多 1 分钟；用掉一次豁免后结束',
    },
    note: '5e 2024：下一次豁免 +1d4，用掉即结束（2014 同）',
  },
  bane: {
    label: '灾祸术',
    id: 'bane',
    name: '灾祸术',
    requiresFailedSave: true,
    /**
     * **敌人**的攻击检定与豁免 **-1d4**（祝福术的反面）。
     * 口径（5e 2024《玩家手册》「灾祸术」）：魅力豁免失败 → 目标在其攻击检定与豁免上 -1d4；
     * 至多 3 个生物（升环每环 +1），专注至多 1 分钟（2014 同）。
     * **负骰带符号**：拼进骰式是 `1d20+5-1d4>=15` —— 审计里看得见那颗 d4，而不是固定加值。
     */
    effect: {
      attackSaveBonusExpr: '-1d4',
      expiresOn: 'concentration',
      note: '专注，至多 1 分钟；至多 3 个生物（2014 与 2024 同）',
    },
    note: '5e 2024：魅力豁免失败 → 攻击检定与豁免 **-1d4**，专注至多 1 分钟',
  },
  'lesser-restoration': {
    label: '次等复原术',
    id: 'lesser-restoration',
    name: '次等复原术',
    requiresFailedSave: false,
    /**
     * **终止目标身上的一个状态**：原文只列 `目盲 / 耳聋 / 麻痹 / 中毒` 四个
     * （PHB 2024「法术详述/二环.htm」：*terminate one condition: blinded, deafened, paralyzed, or poisoned*）。
     * **多解任何一个都是「比原文强」**——`exhaustion`/`petrified`/`charmed` 一律不动。
     * 顺序就是**原文自身的列举顺序**（有出处，不是随手排）：见 `RESTORABLE_CONDITION_IDS`。
     */
    removesConditions: ['blinded', 'deafened', 'paralyzed', 'poisoned'],
    note: '5e 2024（PHB 法术详述·二环）：附赠动作、触碰；终止 目盲/耳聋/麻痹/中毒 **之一**',
  },
  'protection-from-poison': {
    label: '防护毒素',
    id: 'protection-from-poison',
    name: '防护毒素',
    requiresFailedSave: false,
    /**
     * 原文（PHB 2024「法术详述/二环.htm」）：*You touch a creature and **end the poisoned
     * condition** on it. For the duration, the target has **advantage on saving throws made to
     * avoid or end the poisoned condition**, and it has **resistance to poison damage**.*
     * —— 所以它是**三件事**：① 结束中毒状态 ✓ ② 对中毒豁免有优势 ✓ ③ 毒素伤害抗性 ✓。
     * 持续 **1 小时、非专注**（2014 同）→ `expiresOn: 'short_rest'`（见 schema 注释里的三条理由）。
     */
    removesConditions: ['poisoned'],
    effect: {
      resistances: ['poison'],
      saveAdvantageAgainst: ['poison'],
      expiresOn: 'short_rest',
      note: '1 小时；非专注（本仓以「短休」为锚，见 `expiresOn` 注释）',
    },
    note: '5e 2024（PHB 法术详述·二环）：结束中毒 + 对中毒豁免优势 + 毒素伤害抗性；1 小时、非专注',
  },
  /**
   * ---- P2-16：把「**豁免失败就上状态**」用满（一次一批，不再一条条手写）----
   *
   * 每条的 `conditions` / `rounds` / 到期口径都**逐条回核 PHB 2024 中文 chm**
   * （`00.development/refs/DND5e_chm_full/玩家手册2024/法术详述/{0环,一环,二环,三环}.htm`，GBK）。
   * 原文口径抄在每条自己的注释里——**改判据之前先回去看那一页**。
   *
   * 关于「每回合可再过一次豁免」（`sleep` 的第二段、`slow`、`fear`、`tasha` 都有）：
   * **本轮不做**，因为引擎**没有重掷落点**（全仓只有两处 `note` 提到它；
   * `tickConditionRounds` 只递减 `rounds`）——要做得引入「回合开始/结束重掷钩子 + 记住施法者 DC」，
   * 与本仓「无定时器、推进只来自 Host」的口径正面冲突。**只落「第一次失败」的结果**。
   */
  sleep: {
    label: '睡眠术',
    id: 'sleep',
    name: '睡眠术',
    requiresFailedSave: true,
    /**
     * 原文：*每个你选择的生物都必须成功通过一次**感知**豁免否则直到其下个回合结束陷入**失能**状态。
     * 在其下个回合结束时，它必须重复此豁免。如果目标**第二次**豁免失败，目标在持续时间内陷入**昏迷**状态。*
     * → 第一次失败 = **失能**（`rounds: 1` = 「直到其下个回合结束」）。
     * ⚠️ **不顺手给昏迷**：那需要「每回合重掷」这一层（见上面 P2-16 的说明），给了就是**比原文强**。
     * ⚠️ 未建模：原文「不需要睡眠/免疫力竭的生物（亡灵、精灵等）**自动成功**」——本仓没有该免疫数据。
     */
    conditions: [{ id: 'incapacitated', rounds: 1, note: '直到其下个回合结束（原文）' }],
    effect: { expiresOn: 'concentration', note: '专注，至多 1 分钟' },
    autoSucceedIf: 'sleep-immune',
    note: '5e 2024：感知豁免失败 → 失能（第二次失败才是昏迷；重掷层本轮不做）',
  },
  'color-spray': {
    label: '七彩喷射',
    id: 'color-spray',
    name: '七彩喷射',
    requiresFailedSave: true,
    /**
     * 原文：*你射出一道炫目的闪耀彩光。以你为源点的 15 尺**锥状**区域内的每个生物必须成功通过一次
     * **体质**豁免，否则陷入**目盲**状态，持续至下个你的回合结束。*
     * ⚠️ **2024 版没有 `stunned` 分支**（那是 2014 的记忆）——按 2024 只落目盲。
     */
    conditions: [{ id: 'blinded', rounds: 1, note: '至下个你的回合结束（原文）' }],
    note: '5e 2024：体质豁免失败 → 目盲至你下个回合结束（无 stunned 分支）',
  },
  command: {
    label: '命令术',
    id: 'command',
    name: '命令术',
    requiresFailedSave: true,
    /**
     * 原文 5 个选项：*过来 Approach / 放下 Drop / 走开 Flee / **趴下 Grovel**（目标陷入**倒地**状态
     * 并结束自己的回合）/ 立定 Halt*。其余 4 个是**行为指令**（移动 / 丢东西 / 不动作）✗
     * 本仓没有「行为指令」机制 → **只做「趴下」**，落 `prone`（`rounds: 1`：`立即` 的法术只影响其下一回合）。
     */
    conditions: [
      { id: 'prone', rounds: 1, note: '原文「趴下 Grovel」；其余选项是行为指令（未建模）' },
    ],
    note: '5e 2024：感知豁免失败 → 按命令行事；本仓只建模「趴下」 → 倒地',
  },
  'charm-person': {
    label: '魅惑类人',
    id: 'charm-person',
    name: '魅惑类人',
    requiresFailedSave: true,
    /**
     * 原文：*迫使该生物进行一次**感知**豁免…如果它豁免失败，它陷入**魅惑**状态直到法术结束，
     * 或者直到你或你的同伴对它造成伤害*；持续 **1 小时、非专注**。
     * → `expiresOn: 'short_rest'`（1 小时 = 短休下限 ✓ 见 `SpellEffectSchema` 的档位说明）。
     * ⚠️ 未建模：原文的「如果你或同伴正在与它战斗，这次豁免具有**优势**」。
     */
    conditions: [{ id: 'charmed', note: '直到法术结束或受到你/同伴的伤害（原文）' }],
    effect: { expiresOn: 'short_rest', note: '1 小时；非专注' },
    note: '5e 2024：感知豁免失败 → 魅惑；1 小时非专注（战斗中的豁免优势未建模）',
  },
  suggestion: {
    label: '暗示术',
    id: 'suggestion',
    name: '暗示术',
    requiresFailedSave: true,
    /** 原文：*目标必须成功通过一次**感知**豁免，否则在法术持续时间内陷入**魅惑***；**专注，至多 8 小时**。 */
    conditions: [{ id: 'charmed', note: '直到法术结束或受到伤害（原文）' }],
    effect: { expiresOn: 'concentration', note: '专注，至多 8 小时' },
    note: '5e 2024：感知豁免失败 → 魅惑，专注至多 8 小时',
  },
  fear: {
    label: '恐惧术',
    id: 'fear',
    name: '恐惧术',
    requiresFailedSave: true,
    /** 原文：*30 尺锥状区域内所有生物必须通过一次**感知**豁免，豁免失败者…在持续时间内陷入**恐慌**状态*。 */
    conditions: [{ id: 'frightened', note: '专注，至多 1 分钟（原文）' }],
    effect: { expiresOn: 'concentration', note: '专注，至多 1 分钟' },
    note: '5e 2024：感知豁免失败 → 恐慌（须执行疾走远离，未建模）',
  },
  'hypnotic-pattern': {
    label: '催眠图纹',
    id: 'hypnotic-pattern',
    name: '催眠图纹',
    requiresFailedSave: true,
    /**
     * 原文：*迫使区域内每个看到它的生物进行一次**感知**豁免，豁免失败者将在法术持续时间内陷入**魅惑**状态。
     * 在被该法术魅惑期间，被该法术魅惑的生物陷入**失能**状态，且速度降为 0。*
     * → **两个状态都给**（别只落一个）。
     */
    conditions: [
      { id: 'charmed', note: '专注，至多 1 分钟（原文）' },
      { id: 'incapacitated', note: '被本法术魅惑期间（原文）' },
    ],
    effect: { expiresOn: 'concentration', note: '专注，至多 1 分钟' },
    note: '5e 2024：感知豁免失败 → 魅惑 **+ 失能**（速度 0 未建模）',
  },
  'tasha-s-hideous-laughter': {
    label: '塔莎狂笑术',
    id: 'tasha-s-hideous-laughter',
    name: '塔莎狂笑术',
    requiresFailedSave: true,
    /** 原文：*豁免失败，目标在持续时间内陷入**失能**和**倒地**状态*；专注，至多 1 分钟。 */
    conditions: [
      { id: 'incapacitated', note: '专注，至多 1 分钟（原文）' },
      { id: 'prone', note: '且无法自行结束倒地（原文）' },
    ],
    effect: { expiresOn: 'concentration', note: '专注，至多 1 分钟' },
    note: '5e 2024：感知豁免失败 → 失能 + 倒地，专注',
  },
  grease: {
    label: '油腻术',
    id: 'grease',
    name: '油腻术',
    requiresFailedSave: true,
    /**
     * 原文：*油脂出现时，站在其范围内的每个生物必须成功通过一次**敏捷**豁免，否则陷入**倒地**状态…
     * 进入该区域或在区域内结束其回合的生物也必须进行该敏捷豁免*；持续 **1 分钟、非专注**。
     * → `rounds: 10`（1 分钟 = 10 轮；引擎的 `conditions.rounds` 由 `tickConditionRounds`
     * **逐回合递减** → 是真到期，不是「永不消失」）。
     * ⚠️ 未建模：「进入区域 / 在区域内结束回合再豁免」（区域触发）——只做**施法瞬间**那一次。
     */
    conditions: [{ id: 'prone', rounds: 10, note: '1 分钟（原文）；区域触发未建模' }],
    note: '5e 2024：敏捷豁免失败 → 倒地；1 分钟（= 10 轮，逐回合递减）',
  },
  'calm-emotions': {
    label: '安定心神',
    id: 'calm-emotions',
    name: '安定心神',
    requiresFailedSave: true,
    /**
     * 原文：*每个类人生物必须成功通过一次**魅力**豁免，否则将受下列效应之一影响…
     * 直到法术结束，该生物**免疫**魅惑和恐慌状态。如果该生物**已经**陷入魅惑或恐慌状态，
     * 则这些状态在持续时间内被**压制**。*
     * → 是**解除/压制**，不是施加 ✓（别搞反）。本仓没有「免疫」层 → 用「压制 = 移除直至到期」近似，
     * 差别写在这里。**全部**压制（不是二选一）：`removesMode: 'all'`。
     */
    removesConditions: ['charmed', 'frightened'],
    removesMode: 'all',
    effect: { expiresOn: 'concentration', note: '专注，至多 1 分钟（压制期）' },
    note: '5e 2024：魅力豁免失败 → 免疫/压制 魅惑与恐慌（免疫层未建模，以压制近似）',
  },
} as const;

/**
 * 「规则上有数值但引擎尚未实现」的已知清单（P2-9 的第二类提示）。
 *
 * 为什么要显式列出来：`utility` 里混着两种完全不同的东西——
 * 「规则上本来就没有数值」（`detect magic`，播报「由 KP 叙事表达」是**对的**）
 * 与「规则上有数值、我们还没做」（`bless`，必须说清是**引擎尚未实现**）。
 * **把两者播成同一句话，等于把「设计如此」和「我们没做」混为一谈。**
 */
export const NUMERIC_NOT_MODELED: ReadonlySet<string> = new Set([
  // bless（P2-10）、guidance / resistance / bane（P2-12）已做完整 → 从这里移出，进 SPELL_EFFECTS
  'shield', // AC +5（需要反应窗口）
  'heroism', // 免疫恐慌 + 每回合临时生命
  'divine-favor', // 武器伤害 +1d4
  'sanctuary', // 攻击者需豁免否则改目标
  'protection-from-evil-and-good', // 对特定类型攻击劣势/免疫
]);

/** `/` 的**中文名**版本（真实链路传中文名，见 `spellModelStatus` 的注释） */
export const NUMERIC_NOT_MODELED_NAMES: ReadonlySet<string> = new Set([
  // 祝福术（P2-10）、神导术/抵抗术/灾祸术（P2-12）已实现，故不在本清单
  '护盾术',
  '英雄气概',
  '神恩',
  '庇护术',
  '防护善恶',
]);

/**
 * 按「法术对象」判状态：**id 与中文名都试**。
 *
 * 为什么不是多余的一层：实测（2026-10-31，`probe-cast-ack.mjs` 真实链路）里
 * `resolveCast` 拿到的 `Spell.id` **既不是** `mechanics.json` 的英文 id **也不是**
 * 映射表的中文名，只按 `id` 查表会判成 `narrative-by-design` —— 于是
 * 「对怪物施放的定身类人什么都没落」，同一行还播「由 KP 叙事裁决」。
 * 两个都试之后，无论上游给的是 id、中文名还是别的 slug，只要 `name` 对得上就能命中。
 */
export function spellModelStatusOf(spell: {
  id: string;
  name: string;
  /** 治疗模型（`cast.ts` 的 `healing` 分支）；判据是**数据事实**，不是一张治疗法术名单 */
  healing?: unknown;
  /**
   * 数据的结算方式（P1-12）：`save`/`attack`/`auto`/`utility`。
   * 网关三个分支就按它分流 ⇒ 分类判据与网关**同源** ✓（不再用「在不在表里」✗）。
   */
  resolution?: string;
  /**
   * 结算时有没有数值（P1-12）：`spell.damage !== undefined`。
   * 网关「掷不掷伤害骰」的真实条件就是它 ⇒ 同样是**数据字段** ✓。
   */
  damage?: unknown;
}): SpellModelStatus {
  const byId = spellModelStatus(spell.id, {
    ...(spell.resolution !== undefined ? { resolution: spell.resolution } : {}),
    hasDamage: spell.damage !== undefined,
  });
  if (byId.kind !== 'narrative-by-design' && byId.kind !== 'numeric-not-modeled') return byId;
  const byName = spellModelStatus(spell.name, {
    ...(spell.resolution !== undefined ? { resolution: spell.resolution } : {}),
    hasDamage: spell.damage !== undefined,
  });
  if (byName.kind !== 'narrative-by-design' && byName.kind !== 'numeric-not-modeled') return byName;
  /**
   * **第三种模型**：被 `cast.ts` 的 `healing` 分支建模的治疗法术
   * （`cure-wounds` / `healing-word` / `prayer-of-healing` / `aura-of-vitality` /
   * `mass-healing-word` / `mass-cure-wounds` / `regenerate`，共 7 条）。
   *
   * 为什么要在这里判：它们的数值模型**不在 `SPELL_EFFECTS` 里**，于是老分类把它们
   * 全判成 `narrative-by-design` → 播「引擎不产生数值」，而同一屏上引擎刚回了 11 点血。
   * **判据必须是数据事实（`healing` 是否存在），不能是第二张治疗法术名单**：
   * `cast.ts` 已经按 `healing` 建模，**播报与结算必须用同一个事实**。
   */
  if (spell.healing !== undefined) return { kind: 'modeled-healing' };
  // 都没命中时，以「非叙述性」的那一类为准（宁可提示「尚未实现」，也不要假装由 KP 叙事）
  return byId.kind === 'narrative-by-design' ? byName : byId;
}

/**
 * 「引擎对这条法术做了什么」的状态——**五种**（数值模型有四处来源）。
 *
 * - `modeled`：模型在 `SPELL_EFFECTS`（AC / 生命上限 / 状态 / 攻击附加骰…），网关按表落板；
 * - `modeled-healing`：模型在 **`cast.ts` 的 `healing` 分支**（治疗法术那 7 条）：
 *   由 `cast` 结算、网关落板。**必须与 `narrative-by-design` 分开**——否则会播
 *   「引擎不产生数值」，而同一屏上引擎刚回了 11 点血（2026-11-01 的真实缺陷 P0-9）；
 * - `modeled-by-resolution`（**P1-12 新增**）：**数据自己声明了结算方式，而网关确实按它算**
 *   （`resolution ∈ {save,attack,auto}` **且有 `damage`**）⇒ 网关会真的掷伤害骰并落血。
 *   这一类**不许播任何「没做」提示**（它明明做了 ✗）；
 * - `narrative-by-design`：规则上本来就没有数值（**数据里 `resolution === 'utility'`**），
 *   交 KP 叙事**是正确行为**；
 * - `numeric-not-modeled`：规则上有数值、我们还没做（诚实标注，不是假装没有）。
 */
export type SpellModelStatus =
  | { kind: 'modeled'; mapping: SpellEffectMapping }
  | { kind: 'modeled-healing' }
  | { kind: 'modeled-by-resolution' }
  | { kind: 'narrative-by-design' }
  | { kind: 'numeric-not-modeled' };

/**
 * **网关真的会结算的法术结算方式**（P1-12）。
 *
 * 这三者与 `handleCombatCast` 的三个分支**逐一对应**（`attack` / `save` / `auto`）——
 * 由 `tests/architecture/spell-status-wiring.test.ts` 钉住「这个集合与网关分支一致」，
 * **不是**「在不在某张表里」（那正是 P1-12 的错因 ✗）。
 */
export const SETTLED_BY_RESOLUTION = new Set(['save', 'attack', 'auto']);

/**
 * 这条法术属于哪一类（决定玩家侧看到哪种提示）。
 *
 * ## P1-12 修的是什么
 * 原来第三支是**兜底**（「其余一律叙述性」）却被当成**分类结论** ✗ ——
 * 后果：**168 条规则上明明有数值的法术**（圣火术 / 火弩术 / 燃烧之手…）被判成
 * 「引擎不产生数值」，而其中**大部分网关刚刚正确掷骰落了血** ⇒
 * **一边落血、一边告诉全桌「引擎不管数值」** ✗（Lead 真实 UI 实测）。
 *
 * ## 现在的判据：**数据字段**，不是「在不在某张表里」
 * `resolution` 说明「这条法术怎么结算」，`damage` 说明「结算时有没有数值」——
 * 两者都在 `mechanics.json` 里，**与网关分支的条件同源** ✓。
 *
 * ⚠️ **为什么还要求 `damage`**：`resolution ∈ {save,attack,auto}` 只是必要条件 ✗ ——
 * 有 54 条（如 `hold-monster`/`dominate-person`/`banishment`/`counterspell`）
 * **会掷一次豁免/攻击骰，但之后什么都不落** ⇒ 对它们说「引擎尚未实现」**才是诚实的** ✓。
 *
 * ⚠️ **显式名单（`NUMERIC_NOT_MODELED`）排在 `damage` 判定之前**：
 * `sanctuary` 恰好是 `save` 型且**有** `damage` 字段，但它**故意没做**（语义比数值复杂）⇒
 * 必须仍判 `numeric-not-modeled` ✓（保住既有断言，见 `spell-effects.test.ts`）。
 *
 * @param spellId 英文 id **或**中文名（真实链路传中文名，两种都试）
 * @param opts.resolution 数据里的 `resolution`（缺省视为 `utility` = 最保守）
 * @param opts.hasDamage 数据里有没有 `damage`（网关「掷不掷伤害骰」的真实条件）
 */
export function spellModelStatus(
  spellId: string,
  opts: {
    /** `resolution` 字段（数据里必有；缺省视为 `utility` = 最保守） */
    resolution?: string;
    /** `damage` 字段是否存在 */
    hasDamage?: boolean;
  } = {},
): SpellModelStatus {
  // 真实链路传进来的是**中文名**（`resolveCast` 的 `Spell.id`），所以两种都要认
  const mapping =
    SPELL_EFFECTS[spellId] ?? Object.values(SPELL_EFFECTS).find((m) => m.name === spellId);
  if (mapping !== undefined) return { kind: 'modeled', mapping };
  if (NUMERIC_NOT_MODELED.has(spellId) || NUMERIC_NOT_MODELED_NAMES.has(spellId)) {
    return { kind: 'numeric-not-modeled' };
  }
  const resolution = opts.resolution ?? 'utility';
  if (SETTLED_BY_RESOLUTION.has(resolution)) {
    // 数据声明了结算方式，**且**结算时真的有数值 ⇒ 网关会掷骰落血 ✓
    return opts.hasDamage === true
      ? { kind: 'modeled-by-resolution' }
      : { kind: 'numeric-not-modeled' };
  }
  return { kind: 'narrative-by-design' };
}

/** 结算结果：要落到状态板上的东西（**不含骰子**——数值都由服务端现算，见各条注释） */
export interface SpellEffectPlan {
  /** 施加的状态（已含 `effectChoice` 的选择结果） */
  conditions: WantedCondition[];
  /** 挂到施法者身上的持续效果（AC / 生命上限），`undefined` = 没有 */
  effect?: Omit<SpellEffect, 'id' | 'label'> & { id: string; label: string };
  /**
   * **要终止的状态清单**（P2-14）：由施法方调用 `planLesserRestoration` 按目标现状挑一个。
   * 为什么由调用方挑：终止**已经挂在目标身上的**状态需要目标的现状，而本函数是纯函数、
   * 拿不到板。这里只声明「**可解哪些**」。
   */
  removesConditions?: readonly ConditionId[];
  /** 解除的粒度（默认 `'one'`；`'all'` = 全部压制，见 `SpellEffectMapping.removesMode`） */
  removesMode?: 'one' | 'all';
  /** 进播报/审计的一句话 */
  explanation: string;
}

/**
 * 规划「这次施法要改什么」——**纯函数**，不掷骰、不做 IO。
 *
 * `saveFailed`：目标的豁免是否失败。`hold person` / `blindness` 是 `save` 法术，
 * **成功豁免就什么都不发生**（这不是「没模型」，是规则）；因此调用方必须把豁免结果传进来。
 * `effectChoice`：`blindness-deafness` 的「目盲/耳聋」选择（状态名，不是数值）。
 */
export function planSpellEffects(input: {
  spellId: string;
  /** 中文名（可选）：真实链路里 id 不可靠，名字往往才是对得上的那个 */
  spellName?: string;
  saveFailed: boolean;
  effectChoice?: string;
  /** 施法者的敏捷调整值（法师护甲的 `acSet` 由它现算；由服务端从角色卡取） */
  casterDexMod: number;
}): SpellEffectPlan | null {
  const status = spellModelStatusOf({
    id: input.spellId,
    name: input.spellName ?? input.spellId,
  });
  if (status.kind !== 'modeled') return null;
  const mapping = status.mapping;

  /** 效果的载体（用**规范 id**，这样重施替换/长休清理都不受中文名影响） */
  const base = { id: mapping.id, label: mapping.label };

  if (input.saveFailed) {
    const chosen =
      mapping.choices !== undefined && input.effectChoice !== undefined
        ? mapping.choices.find((c) => (c.id as string) === input.effectChoice)
        : undefined;
    const conditions: WantedCondition[] =
      chosen !== undefined
        ? [
            {
              id: chosen.id,
              label: CONDITION_LABELS[chosen.id] ?? chosen.label,
              rounds: 10,
              note: `${chosen.label}（施法者选择）`,
            },
          ]
        : (mapping.conditions ?? []).map((c) => ({
            ...c,
            // `label` 是 `ConditionStateSchema` 的必填项——缺了它整条补丁会被**静默拒掉**
            label: CONDITION_LABELS[c.id] ?? c.id,
          }));
    if (conditions.length > 0) {
      return {
        conditions,
        explanation: `${mapping.label}：目标豁免失败 → ${conditions.map((c) => c.id).join('、')}`,
      };
    }
  }

  if (mapping.effect !== undefined) {
    const { acSetFromDex, ...rest } = mapping.effect;
    /** 法师护甲：AC = 13 + 敏捷调整值（**设定值**，不是加值） */
    const acSet = acSetFromDex === true ? 13 + input.casterDexMod : undefined;
    /** 同一条法术可能**既**挂效果**又**终止状态（防护毒素就是：结束中毒 + 抗性 + 豁免优势） */
    const removal = mapping.removesConditions;
    return {
      conditions: [],
      ...(removal !== undefined ? { removesConditions: removal } : {}),
      ...(removal !== undefined && mapping.removesMode !== undefined
        ? { removesMode: mapping.removesMode }
        : {}),
      effect: {
        ...base,
        ...(rest.acBonus !== undefined ? { acBonus: rest.acBonus } : {}),
        ...(acSet !== undefined ? { acSet } : {}),
        ...(rest.hpMaxBonus !== undefined ? { hpMaxBonus: rest.hpMaxBonus } : {}),
        ...(rest.attackSaveBonusExpr !== undefined
          ? { attackSaveBonusExpr: rest.attackSaveBonusExpr }
          : {}),
        ...(rest.saveBonusExpr !== undefined ? { saveBonusExpr: rest.saveBonusExpr } : {}),
        ...(rest.checkBonusExpr !== undefined ? { checkBonusExpr: rest.checkBonusExpr } : {}),
        ...(rest.resistances !== undefined ? { resistances: [...rest.resistances] } : {}),
        ...(rest.saveAdvantageAgainst !== undefined
          ? { saveAdvantageAgainst: [...rest.saveAdvantageAgainst] }
          : {}),
        expiresOn: rest.expiresOn,
        ...(rest.note !== undefined ? { note: rest.note } : {}),
      },
      explanation:
        `${mapping.label}：` +
        [
          rest.acBonus !== undefined ? `AC +${rest.acBonus}` : '',
          acSet !== undefined ? `AC 设为 ${acSet}（13 + 敏捷 ${input.casterDexMod}）` : '',
          rest.hpMaxBonus !== undefined ? `生命上限与当前 +${rest.hpMaxBonus}` : '',
          rest.attackSaveBonusExpr !== undefined
            ? `攻击检定与豁免各 ${rest.attackSaveBonusExpr}`
            : '',
          rest.saveBonusExpr !== undefined ? `豁免 ${rest.saveBonusExpr}` : '',
          rest.checkBonusExpr !== undefined ? `检定 ${rest.checkBonusExpr}` : '',
          rest.resistances !== undefined && rest.resistances.length > 0
            ? `抗性 ${rest.resistances.join('、')}`
            : '',
          rest.saveAdvantageAgainst !== undefined && rest.saveAdvantageAgainst.length > 0
            ? `对 ${rest.saveAdvantageAgainst.join('、')} 的豁免优势`
            : '',
          removal !== undefined && removal.length > 0
            ? `并终止目标身上的 ${removal.map((id) => CONDITION_LABELS[id] ?? id).join('、')} 状态`
            : '',
          `持续：${
            rest.expiresOn === 'long_rest'
              ? '至长休'
              : rest.expiresOn === 'short_rest'
                ? '至短休（原文 1 小时）'
                : rest.expiresOn === 'used'
                  ? '用掉一次即结束'
                  : '专注结束'
          }`,
        ]
          .filter((x) => x !== '')
          .join('、'),
    };
  }

  /**
   * **只终止状态、不挂效果**的那一类（次等复原术）。
   *
   * 实际「解掉哪一个」由调用方按目标现状决定（`planLesserRestoration`）——
   * 这里只回报「这条法术**可解**哪些」。
   */
  if (mapping.removesConditions !== undefined) {
    const removable = mapping.removesConditions;
    return {
      conditions: [],
      removesConditions: removable,
      ...(mapping.removesMode !== undefined ? { removesMode: mapping.removesMode } : {}),
      explanation:
        `${mapping.label}：终止目标身上的**一个**状态（可解：` +
        `${removable.map((id) => CONDITION_LABELS[id] ?? id).join('、')}）`,
    };
  }

  /** 已建模但这次什么都没发生（如 `hold person` 目标豁免成功） */
  return { conditions: [], explanation: `${mapping.label}：豁免成功，本次无数值效果` };
}

/**
 * 法术 AC 的**唯一**合成处（`armorClassOf` 调用它）。
 *
 * 语义（与 `SpellEffectSchema` 的注释一致）：
 * - `acSet` 是**设定值**：先与基础 AC 取 `max`（已有更好的护甲时**不降低**）；
 * - `acBonus` 是**加值**：在设定值之后**相加**（多个来源累加）。
 *
 * 这是 M25 / P2-9 里唯一需要动 `armorClassOf` 的一处（已获 Lead 批准），
 * 因为「AC 的唯一推导处」只有一个：不在这里合成，就得在别处另算一份。
 */
export function applySpellAc(input: {
  base: number;
  spellEffects: readonly Pick<SpellEffect, 'acBonus' | 'acSet'>[] | undefined;
  dexMod: number;
}): number {
  const effects = input.spellEffects ?? [];
  void input.dexMod;
  const set = effects
    .map((e) => e.acSet)
    .filter((v): v is number => v !== undefined)
    .reduce<number | undefined>(
      (best, v) => (best === undefined || v > best ? v : best),
      undefined,
    );
  const bonus = effects.reduce((sum, e) => sum + (e.acBonus ?? 0), 0);
  return Math.max(input.base, set ?? input.base) + bonus;
}

/** 一条待施加的状态（与 `planSpellEffects` 的输出粒度一致） */
export interface WantedCondition {
  id: ConditionId;
  /**
   * 展示名（**必需**）：`ConditionStateSchema` 要求 `label`，缺了它
   * `applyStatePatch` 会**静默拒掉整条补丁**——2026-10-31 的实测缺陷正是这样：
   * 对地精放定身类人，豁免明明失败，怪物的 `conditions` 却是 `null`。
   */
  label: string;
  rounds?: number;
  note?: string;
}

/**
 * 把「要施加的状态」并进目标现有状态：**同 id 不重复加**（连放两次定身类人不会出现
 * 两条麻痹），并保留原有其它状态。
 *
 * 用途：`PC` 与**怪物**两处状态容器共用这一条合并逻辑；写到哪个容器由
 * `condition-source.ts` 的 `withConditions` 决定（读 `conditionsOf` / 写 `withConditions`
 * 是同一收敛点）。加它是为了修 2026-10-31 的实测缺陷：当时只有
 * `applySpellEffects(pc, …)` 一个落点，**对怪物施放的定身类人/目盲术静默无效**。
 */
export function mergeConditions<T extends { id?: string }>(
  current: readonly T[],
  wanted: readonly WantedCondition[],
): Array<T | WantedCondition> {
  const out: Array<T | WantedCondition> = [...current];
  for (const condition of wanted) {
    if (!out.some((c) => c.id === condition.id)) out.push(condition);
  }
  return out;
}

/**
 * **可被「解除状态」类法术终止的 id**（P2-14）——只放**原文写明**的那些。
 *
 * 出处（PHB 2024「法术详述/二环.htm」，GBK 原文）：
 * - 次等复原术 *Lesser Restoration*：`终止正影响它的一种状态： 目盲 ， 耳聋 ， 麻痹 或 中毒`；
 * - 防护毒素 *Protection from Poison*：`你触碰一名生物并结束其陷入的 中毒 状态`。
 *
 * **顺序就是原文的列举顺序**（次等复原术未指定时的兜底按它走）——将来有人要改顺序，
 * 请先回到那一页确认，**不要随手排**。
 */
export const RESTORABLE_CONDITION_IDS: readonly ConditionId[] = [
  'blinded',
  'deafened',
  'paralyzed',
  'poisoned',
];

/**
 * 「解除状态」法术要终止**哪一个**（P2-14 的 A.3 决定：**可选 + 确定性兜底**）。
 *
 * - 施法者给了 `wantedId`（`combat:cast` 的 `conditionId`）→ 只认它：
 *   不在 `removable` 清单里 → `rejected`（**明确拒绝，不静默**）；
 *   在清单里但目标身上没有 → `rejected`（同样说清）；
 * - 没给 → 按**原文自身的列举顺序**取第一个存在的（`removable` 的顺序，即
 *   `RESTORABLE_CONDITION_IDS` 的顺序）——**确定、可测、绝不随机**；
 * - 一个可解的都没有 → 只回 `remaining: []`（调用方照常消耗法术，但播报说清
 *   「目标身上没有可解的状态」，**不假装解掉了什么**）。
 *
 * **纯函数**：只拿「目标现有状态」与「可解清单」，回「怎么改」——落板与播报由调用方做。
 */
export function planLesserRestoration(
  current: readonly { id?: string }[],
  removable: readonly ConditionId[],
  wantedId?: string,
): { removed?: ConditionId; remaining: ConditionId[]; rejected?: string } {
  const present = removable.filter((id) => current.some((c) => c.id === id));
  if (wantedId !== undefined) {
    const wanted = removable.find((id) => id === wantedId);
    if (wanted === undefined) {
      return {
        remaining: present,
        rejected: `这个状态不能用本法术解除：${wantedId}（可解：${removable.join('、')}）`,
      };
    }
    if (!present.includes(wanted)) {
      return { remaining: present, rejected: `目标身上没有这个状态：${wantedId}` };
    }
    return { removed: wanted, remaining: present.filter((id) => id !== wanted) };
  }
  const first = present[0];
  return first === undefined
    ? { remaining: [] }
    : { removed: first, remaining: present.filter((id) => id !== first) };
}

/**
 * 目标身上的**伤害抗性**（防护毒素 = `poison`）——只经 `spellEffectsOf` 读。
 *
 * 语义是**并集**：调用方把它与角色卡/怪物卡已有的抗性**合并后**再喂给伤害判定
 * （`applyDamageRules` 的合并本就是既有语义，见 `item-effects-staff.test.ts` 的多条并存证据），
 * **不覆盖**任何既有抗性。
 */
export function spellResistancesOf(
  board: StateBoard,
  map: BattleMapState | undefined,
  tokenId: string,
): DamageType[] {
  return [...new Set(spellEffectsOf(board, map, tokenId).flatMap((e) => e.resistances ?? []))];
}

/**
 * 目标身上「**豁免优势**」的法术来源（防护毒素 = `['poison']`）。
 * 交给 `item-effects.ts` 的 `saveAdvantageAgainst` 消费（`cause: 'poison'` 由**效应来源**给出）。
 */
export function spellSaveAdvantageSourcesOf(
  board: StateBoard,
  map: BattleMapState | undefined,
  tokenId: string,
): SpellEffect[] {
  return spellEffectsOf(board, map, tokenId).filter((e) => e.saveAdvantageAgainst !== undefined);
}

/**
 * 某个令牌身上「**攻击检定**的附加骰」之和（祝福术 `1d4` / 灾祸术 `-1d4`）；没有则 `undefined`。
 *
 * 读取的**唯一口径**是 `condition-source.ts` 的 `spellEffectsOf`
 * （PC 进状态板、怪物挂令牌）——**这里不手写 `pc:` / `mon:` 前缀判断**：
 * `conditionsOf` 那边已经吃过这个亏（历史上各自手写前缀，漏掉了怪物身上的状态）。
 */
export function attackBonusExprOf(
  board: StateBoard,
  map: BattleMapState | undefined,
  tokenId: string,
): string | undefined {
  return sumBonusExpr(spellEffectsOf(board, map, tokenId).map((e) => e.attackSaveBonusExpr));
}

/**
 * 「**豁免**的附加骰」之和：祝福术/灾祸术（攻击**与**豁免）∪ 抵抗术（**只**豁免）。
 * 同样只经 `spellEffectsOf` 读。
 */
export function saveBonusExprOf(
  board: StateBoard,
  map: BattleMapState | undefined,
  tokenId: string,
): string | undefined {
  const effects = spellEffectsOf(board, map, tokenId);
  return sumBonusExpr([
    ...effects.map((e) => e.attackSaveBonusExpr),
    ...effects.map((e) => e.saveBonusExpr),
  ]);
}

/** 「**检定（技能/属性）**的附加骰」之和（神导术 `1d4`）；只经 `spellEffectsOf` 读 */
export function checkBonusExprOf(
  board: StateBoard,
  map: BattleMapState | undefined,
  tokenId: string,
): string | undefined {
  return sumBonusExpr(spellEffectsOf(board, map, tokenId).map((e) => e.checkBonusExpr));
}

/** 到期档（`SpellEffect.expiresOn` 的取值） */
export type Expiry = 'long_rest' | 'short_rest' | 'concentration' | 'used';
/** 「什么时候清」的档位（一次休息 / 专注结束） */
export type ExpiryWhen = 'long_rest' | 'short_rest' | 'concentration';

/**
 * **唯一的到期判据**（P2-19）：这次 `when` 要不要清掉「到期档 = `expiry`」的东西。
 *
 * `spellEffects` 与 `conditions` **都走它**（**两处消费、一处判定**）。语义与改造前逐字一致：
 * - `long_rest` 清**全部**；
 * - `short_rest` 清 `short_rest` + `used`；
 * - `concentration` 清 `concentration` + `used`（一次性法术本身也挂专注）。
 */
export function clearedAt(expiry: Expiry | undefined, when: ExpiryWhen): boolean {
  if (expiry === undefined) return false;
  if (when === 'long_rest') return true;
  if (when === 'short_rest') return expiry === 'short_rest' || expiry === 'used';
  return expiry === 'concentration' || expiry === 'used';
}

/**
 * 某个法术落下的东西挂在哪一档（**唯一真源 = `SPELL_EFFECTS`**）。
 * 条件只带 `spellId`，靠它反查——**不要在各处再抄一份法术名单**。
 */
export function spellExpiresOn(spellId: string): Expiry | undefined {
  const mapping =
    SPELL_EFFECTS[spellId] ?? Object.values(SPELL_EFFECTS).find((m) => m.name === spellId);
  return mapping?.effect?.expiresOn;
}

/**
 * 这次到期要不要清掉**这条条件**（P2-19）。
 * **没有 `spellId` 的旧条件（Host 手写的自由文本）一律不动** → 零迁移；
 * `rounds` 型条件走 `tickConditionRounds`，**不归这里管**（别抢它的活）。
 */
export function conditionExpiresAt(condition: { spellId?: string }, when: ExpiryWhen): boolean {
  if (condition.spellId === undefined) return false;
  return clearedAt(spellExpiresOn(condition.spellId), when);
}

/**
 * 该清掉哪些效果（`when` 是唯一过期末源）。
 *
 * - `long_rest`：清**全部**；
 * - `concentration`：清 `concentration` **与 `used`** —— 一次性的神导术/抵抗术
 *   **本身也是专注法术**（专注 1 分钟），专注结束时它当然也该没（P2-12 明确要求「两条路都要有」；
 *   只做「用掉即清」会让挂着不用的神导术永远留着，那是比原文强的偏差）；
 * - `used`：只清 `used`（用掉那一次检定/豁免之后）。
 *
 * ⚠️ 判据**不再写在这里**——它统一走 `clearedAt`（条件也走同一个判据，见 `conditionExpiresAt`）。
 */
export function clearSpellEffects(
  spellEffects: readonly SpellEffect[] | undefined,
  when: 'long_rest' | 'short_rest' | 'concentration' | 'used',
): { spellEffects: SpellEffect[] | undefined; clearedHpMaxBonus: number } {
  if (spellEffects === undefined || spellEffects.length === 0) {
    return {
      spellEffects: spellEffects === undefined ? undefined : [...spellEffects],
      clearedHpMaxBonus: 0,
    };
  }
  const keep = spellEffects.filter((e) => {
    if (when === 'used') return e.expiresOn !== 'used';
    return !clearedAt(e.expiresOn, when); // **唯一判据**（与条件共用）
  });
  const clearedHpMaxBonus = spellEffects
    .filter((e) => !keep.includes(e))
    .reduce((sum, e) => sum + (e.hpMaxBonus ?? 0), 0);
  return {
    spellEffects: keep.length === 0 ? undefined : keep,
    clearedHpMaxBonus,
  };
}

/**
 * 把一次施法的结果落到 PC 上（**会话态**，不改 `Dnd5eSheet` 的真相字段）。
 *
 * - 状态：追加到 `conditions`（同 id 不重复加，避免「连放两次定身类人」出现两条麻痹）；
 * - 持续效果：同 `id` **替换**（重施不叠加，与 5e「同名法术不叠加」一致）；
 * - 援助术：生命上限**与当前值**各 +5（原文两者都加）。
 *   `hp.max` 是**真的**加上去（与 `hpMaxReduction` 同口径：治疗截断、血条、`hpPatch`
 *   都自然尊重它），过期时由调用方按 `clearSpellEffects().clearedHpMaxBonus` 回退。
 */
export function applySpellEffects(pc: StateBoardPc, plan: SpellEffectPlan): StateBoardPc {
  const conditions = [...pc.conditions];
  for (const wanted of plan.conditions) {
    if (!conditions.some((c) => c.id === wanted.id)) {
      conditions.push(wanted as (typeof conditions)[number]);
    }
  }

  const existing = pc.spellEffects ?? [];
  const effects: SpellEffect[] =
    plan.effect === undefined
      ? existing
      : [...existing.filter((e) => e.id !== plan.effect?.id), plan.effect];

  const sheet = pc.sheet;
  const hpBonus = plan.effect?.hpMaxBonus ?? 0;
  const nextSheet = // 类型由字段推断（`StateBoardPc['sheet']` 是「5e 或 CoC」联合类型）
    hpBonus > 0 && sheet.rulebook === 'dnd5e'
      ? { ...sheet, hp: { max: sheet.hp.max + hpBonus, current: sheet.hp.current + hpBonus } }
      : sheet;

  return {
    ...pc,
    conditions,
    sheet: nextSheet,
    ...(effects.length > 0 ? { spellEffects: effects } : {}),
  };
}
