import { CHECK_DIFFICULTIES } from '@behindveil/shared';
import { z } from 'zod';

/**
 * AI 指令块 Schema（T-M3-01，TDD §5.4）。
 *
 * AI 叙事流中 ```aidle fenced 块承载的 JSON 对象。v1 op 白名单仅 `check`（T-M3-02）：
 * AI 只传技能名与目标 PC，不传任何数值——技能值由服务端从状态板/名册取
 * （CODING_STANDARDS §2.2 服务端权威，TC-FR-05-008 防篡改）。
 * strictObject 拒绝未知字段：AI 夹带 skillValue 等数值字段直接白名单拒绝，不掷骰。
 */

/** PC 目标引用：`pc:` 前缀 + 非空标识。前缀校验在此，存在性校验归检定执行器（名册查无此人时报错） */
const PcTargetSchema = z
  .string()
  .trim()
  .regex(/^pc:.+$/, 'target 必须是 "pc:<标识>" 形式');

/**
 * 怪物目标（M15 战斗闭环）：`mon:<实例 id>`，如 `mon:goblin-1`。
 *
 * 两种用途要分清（同一字段两个角色，靠 op 区分）：
 * - `check` 的 target 是**掷骰方**——传 mon: 表示由这只怪物发起攻击
 *   （骰式用它的 attackBonus，而不是被打 PC 的属性）；
 * - `damage` 的 target 是**受伤方**——传 mon: 表示怪物掉血。
 *
 * 没有怪物实体之前，KP 只能把「玩家打中地精」的伤害算到玩家自己头上，
 * 而「地精打玩家」又用被打玩家的属性掷骰（2026-10-28 实测两支都犯过）。
 */
const MonTargetSchema = z
  .string()
  .trim()
  .regex(/^mon:.+$/, 'target 必须是 "pc:<标识>" 或 "mon:<怪物标识>" 形式');

/** 可作掷骰方/受伤方的目标：PC 或怪物 */
const AnyTargetSchema = z.union([PcTargetSchema, MonTargetSchema]);

/** 5e 判定种类（FR-21）：AI 需指定攻击才能触发 nat20/nat1 面值规则 */
const DND5E_CHECK_KINDS = ['ability', 'save', 'attack', 'initiative'] as const;

export const CheckDirectiveSchema = z
  .strictObject({
    op: z.literal('check'),
    /**
     * 掷骰方：传 pc: 取该 PC 的技能/属性修正；传 mon: 表示怪物发起攻击
     * （用怪物的攻击加值，skill 字段此时可写「攻击」等说明性内容）。
     */
    target: AnyTargetSchema,
    /** 技能名，如「侦查」/「察觉」；数值不入指令 */
    skill: z.string().trim().min(1),
    /** 成功档位，缺省 normal（COC7 常规成功；5e 用来推定缺省 DC） */
    difficulty: z.enum(CHECK_DIFFICULTIES).default('normal'),
    /**
     * 5e 判定种类（缺省 ability）：显式给 attack 才会启用 nat20 必中 / nat1 必失。
     * COC7 忽略此字段（恒按技能检定判定）。
     */
    kind: z.enum(DND5E_CHECK_KINDS).optional(),
    /**
     * 5e 的目标值（DC；**非攻击检定**用）。**攻击检定不再用它** ✗ ——
     * 攻击的目标值由服务端取**目标 AC**（`armorClassOf(board, defender)`，P0-13）。
     * 过渡期 KP 仍可能带 `dc` 过来：**忽略 + 播报说明**（不拒绝、不静默）。
     */
    dc: z.number().int().optional(),
    /**
     * **被打者**（P0-13，仅 `kind:'attack'` 必填）：`pc:<标识>` 或 `mon:<实例 id>`。
     *
     * 语义与 `target` 严格分开：`target` 永远是**掷骰方**（出手者），本字段才是**挨打者**。
     * 为什么必须由指令给出：攻击检定的目标值必须是**目标的真实 AC**，而 AC 只能由
     * `defender` 定位到状态板上的那个令牌才取得到（`armorClassOf`）。**没有它就只能回落
     * 到 KP 给的 `dc`** —— 那就是「让 LLM 决定打不打得中」，是核心原则的口子 ✗。
     */
    defender: AnyTargetSchema.optional(),
    /** 展示用标签（DiceMsg 卡片标题，如「翻查书桌」） */
    label: z.string().trim().min(1).optional(),
  })
  .superRefine((v, ctx) => {
    // 攻击必须给 defender（否则拿不到目标 AC ⇒ 只能回落 dc ⇒ 开口子）
    if (v.kind === 'attack' && v.defender === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['defender'],
        message:
          '攻击检定必须给 `defender`（挨打者的令牌 id，如 `pc:m1` / `mon:<id>`）。`target` 是出手者，不是挨打者。',
      });
    }
    // 非攻击检定不该带 defender（语义就是「攻击的挨打者」，带了说明写错了）
    if (v.kind !== 'attack' && v.defender !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['defender'],
        message: '`defender` 只用于攻击检定（kind:"attack"）；非攻击检定请删掉它。',
      });
    }
  });

export type CheckDirective = z.infer<typeof CheckDirectiveSchema>;

// ---- 数值效果指令（T-M8-03/04，FR-25/27，设计 §5.4）----

/** 伤害/治疗/损失表达式：AI 只给随机结构，面值由服务端 CSPRNG 掷出（数值不入指令） */
const ExprSchema = z.string().trim().min(1).max(64);

export const DamageDirectiveSchema = z.strictObject({
  op: z.literal('damage'),
  /** 受伤方：pc:<id> 或 mon:<id> */
  target: AnyTargetSchema,
  /** 伤害表达式，如 1d8+2（服务端掷骰；不带判定后缀） */
  expr: ExprSchema,
  label: z.string().trim().min(1).optional(),
});

export const HealDirectiveSchema = z.strictObject({
  op: z.literal('heal'),
  target: PcTargetSchema,
  /** 治疗表达式，如 2d4+2（服务端掷骰） */
  expr: ExprSchema,
  label: z.string().trim().min(1).optional(),
});

export const SanityDirectiveSchema = z.strictObject({
  op: z.literal('sanity'),
  target: PcTargetSchema,
  /**
   * 损失表达式（KP 覆盖用）：缺省查规则书 sanityRule 房规损失表（按 SAN 检定结果定档）。
   * 显式给表达式时仍由服务端掷骰——KP 定规则、引擎出面值，数值不出自 AI。
   */
  loss: ExprSchema.optional(),
  label: z.string().trim().min(1).optional(),
});

export type DamageDirective = z.infer<typeof DamageDirectiveSchema>;
export type HealDirective = z.infer<typeof HealDirectiveSchema>;
export type SanityDirective = z.infer<typeof SanityDirectiveSchema>;

/**
 * 资源计数器变动（T-M12-02，FR-38）：如「消耗一环法术位」= delta -1。
 *
 * 与 damage/heal 的差别是本指令**不掷骰**——法术位/箭矢的消耗天然是确定的「几个」，
 * 没有随机结构可言。防篡改线的位置因此挪到别处：
 * - 只收**相对变动量** delta，不收 current/value/amount 等绝对数值字段（strictObject 拒）；
 * - 落板前一律 clamp(current+delta, 0, max)，AI 既不能把它顶穿上限也不能压成负数。
 * 换言之 AI 能表达「消耗一个」，但无法指定「现在剩几个」——服务端权威不变。
 */
export const ResourceDirectiveSchema = z.strictObject({
  op: z.literal('resource'),
  target: PcTargetSchema,
  /** 资源名，与状态板 PC 层 resources[].name 精确匹配 */
  name: z.string().trim().min(1),
  /** 变动量（正=恢复，负=消耗） */
  delta: z.number().int(),
  label: z.string().trim().min(1).optional(),
});

export type ResourceDirective = z.infer<typeof ResourceDirectiveSchema>;

// ---- 叙事状态指令（M14 / T-M14-05，FR-44 / ADR-4-05）----

/**
 * KP 声明式推进（决议 1：KP 声明 + Host 可覆盖/回滚）。
 *
 * **红线（决议 2 写死）**：本 op 只承载**叙事性事实**——地点、时间、公开描述、已知线索。
 * 不得承载任何数值、概率或判定结论；hp/san/资源/先攻一律走各自的 op 由服务端掷。
 *
 * 防篡改靠 strictObject：AI 夹带 `hp`/`dc`/`value` 等未知字段会被直接拒（E-AI-01），
 * 与 check 的 white-list 同思路。`scene` 内层同样 strict，防 `scene.hp` 这类绕道。
 */
const ScenePatchSchema = z.strictObject({
  /** 场景名（如「鸦爪巢穴·洞口」） */
  name: z.string().trim().min(1).max(80).optional(),
  /** 时间描述（如「深夜」「第三天清晨」）——纯文本，不是游戏时钟 */
  time: z.string().trim().min(1).max(60).optional(),
  /** 给玩家看的公开描述（一到两句） */
  publicDesc: z.string().trim().min(1).max(400).optional(),
});

/** 单条事实上限（决议 2：单条 ≤120 字；本 op 单次最多追加 6 条，防一轮刷屏） */
const FACT_MAX_CHARS = 120;
const FACTS_PER_DIRECTIVE = 6;

export const NarrativeDirectiveSchema = z.strictObject({
  op: z.literal('narrative'),
  /** 场景更新（省略则不动当前场景） */
  scene: ScenePatchSchema.optional(),
  /** 追加的已确立事实（去重与总量上限由写路径执行） */
  facts: z.array(z.string().trim().min(1).max(FACT_MAX_CHARS)).max(FACTS_PER_DIRECTIVE).optional(),
  /** 推进到的幕（可选；仅提供 beatId 时由其 actId 推导） */
  actId: z.string().trim().min(1).max(64).optional(),
  /** 推进到的节点（可选；本 op 同时承担「标记当前节点」职责） */
  beatId: z.string().trim().min(1).max(64).optional(),
  label: z.string().trim().min(1).max(80).optional(),
});

export type NarrativeDirective = z.infer<typeof NarrativeDirectiveSchema>;

/** AI 指令联合（op 白名单：check / damage / heal / sanity / resource / narrative） */
export type AiDirective =
  | CheckDirective
  | DamageDirective
  | HealDirective
  | SanityDirective
  | ResourceDirective
  | NarrativeDirective;
