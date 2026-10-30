import { z } from 'zod';

/**
 * 行动经济契约（M19 续作）。
 *
 * 依据 5e 2024「战斗流程」与「动作」：
 * - 一个回合里可以移动（至多等于速度）并执行**一个动作**
 * - 部分能力给**附赠动作**；**反应**在别人的回合里用，用过后直到你下个回合开始都不能再用
 * - 移动可以拆分在动作前后
 * - 失能（含麻痹/震慑/石化/昏迷派生）不能执行任何动作、附赠动作与反应
 *
 * 这一层放在 shared 而不是服务端域层：前端要渲染「这个回合还能做什么」，
 * 两份动作表必然漂移（例如界面说能疾走、服务端说动作已用完）。
 */

export const ACTION_KINDS = [
  'attack',
  'dash',
  'disengage',
  'dodge',
  'help',
  'hide',
  'influence',
  'magic',
  /**
   * 施法时间为**附赠动作**的法术（M24）。
   *
   * 为什么要单独一项：规则书里「施展法术」分动作与附赠动作两种施法时间，
   * 而附赠动作每回合只有一个。把它归进 `magic`（cost='action'）会让
   * 35 条附赠动作法术全部消耗**错误的槽**——既浪费了动作，又永远用不掉附赠动作。
   */
  'cast-bonus',
  'ready',
  'search',
  'study',
  'utilize',
  'grapple',
  'shove',
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export interface ActionSpec {
  kind: ActionKind;
  label: string;
  /** 规则书里的效果要点（进 prompt / 界面提示） */
  effect: string;
  /** 消耗：动作还是附赠动作 */
  cost: 'action' | 'bonus';
}

/**
 * 2024 规则书的标准动作清单（「动作」一节 12 项 + 擒抱/推撞作为攻击的一部分）。
 * 效果文本是**口径摘要**，不是规则书原文搬运。
 */
export const ACTION_SPECS: Record<ActionKind, ActionSpec> = {
  attack: { kind: 'attack', label: '攻击', effect: '发动一次攻击', cost: 'action' },
  dash: {
    kind: 'dash',
    label: '疾走',
    effect: '本回合额外获得等于速度的移动力',
    cost: 'action',
  },
  disengage: {
    kind: 'disengage',
    label: '撤离',
    effect: '本回合剩余时间内，你的移动不会引发借机攻击',
    cost: 'action',
  },
  dodge: {
    kind: 'dodge',
    label: '回避',
    effect: '直到下回合开始，对你攻击有劣势、你的敏捷豁免有优势（失能或速度 0 时失去）',
    cost: 'action',
  },
  help: {
    kind: 'help',
    label: '协助',
    effect: '让盟友的下一次检定有优势，或进行急救',
    cost: 'action',
  },
  hide: { kind: 'hide', label: '躲藏', effect: '进行一次 DC15 敏捷（隐匿）检定', cost: 'action' },
  influence: {
    kind: 'influence',
    label: '影响',
    effect: '通过魅力或感知检定改变一个生物的态度',
    cost: 'action',
  },
  magic: {
    kind: 'magic',
    label: '魔法',
    effect: '施展一道施法时间为动作的法术，或使用魔法物品',
    cost: 'action',
  },
  'cast-bonus': {
    kind: 'cast-bonus',
    label: '附赠施法',
    effect: '施展一道施法时间为附赠动作的法术（每回合只有一个附赠动作）',
    cost: 'bonus',
  },
  ready: {
    kind: 'ready',
    label: '预备',
    effect: '设定一个可感知的触发条件，届时用反应执行动作或移动',
    cost: 'action',
  },
  search: {
    kind: 'search',
    label: '搜索',
    effect: '进行一次感知（洞悉/医药/察觉/求生）检定',
    cost: 'action',
  },
  study: {
    kind: 'study',
    label: '研究',
    effect: '进行一次智力（奥秘/历史/调查/自然/宗教）检定',
    cost: 'action',
  },
  utilize: {
    kind: 'utilize',
    label: '操作',
    effect: '使用一个非魔法物件',
    cost: 'action',
  },
  grapple: {
    kind: 'grapple',
    label: '擒抱',
    effect: '以攻击的一部分尝试使目标受擒（目标力量/敏捷豁免对抗）',
    cost: 'action',
  },
  shove: {
    kind: 'shove',
    label: '推撞',
    effect: '以攻击的一部分使目标倒地或推开 5 尺',
    cost: 'action',
  },
};

/**
 * 回合内的资源占用（挂在令牌上，随状态板落盘）。
 *
 * 刻意把「已用」记成布尔而不是剩余计数：一回合只有一个动作，剩余计数没有意义。
 */
export const TurnSlotsSchema = z.object({
  /** 本回合已用动作 */
  actionUsed: z.boolean().default(false),
  /** 本回合已用附赠动作 */
  bonusUsed: z.boolean().default(false),
  /** 反应已用（按「轮」恢复：用过之后到你下个回合开始都不能再用） */
  reactionUsed: z.boolean().default(false),
  /** 疾走带来的额外移动力（尺） */
  dashBonusFt: z.number().int().min(0).max(200).default(0),
  /** 本回合已撤离：剩余移动不引发借机攻击 */
  disengaged: z.boolean().default(false),
  /** 本回合已回避：直到下回合开始，针对它的攻击有劣势 */
  dodging: z.boolean().default(false),
  /**
   * 本回合已消耗的法术位环阶（M24，0/缺省 = 没耗过）。
   *
   * 规则书原文硬限速：「每个回合中，你通过施展法术的方式**至多只能消耗一个法术位**……
   * 你不能在使用魔法动作消耗法术位施展一个法术后，再在同一回合内用附赠动作消耗法术位
   * 施展另一道法术。」戏法与仪式不耗位，因此不写这个槽。
   *
   * 记环阶而不是布尔：界面要显示「本回合已用三环位」，且升环规则需要知道用了哪一环。
   */
  spellSlotUsed: z.number().int().min(0).max(9).default(0),
});
export type TurnSlots = z.infer<typeof TurnSlotsSchema>;

export const emptyTurnSlots = (): TurnSlots => ({
  actionUsed: false,
  bonusUsed: false,
  reactionUsed: false,
  dashBonusFt: 0,
  disengaged: false,
  dodging: false,
  spellSlotUsed: 0,
});

/** 本回合还剩哪些动作可用（界面用） */
export function availableActionKinds(slots: TurnSlots): ActionKind[] {
  return ACTION_KINDS.filter((k) =>
    ACTION_SPECS[k].cost === 'action' ? !slots.actionUsed : !slots.bonusUsed,
  );
}

/** 动作标签（界面与提示统一取这里，避免两处各写一套中文） */
export function actionLabel(kind: ActionKind): string {
  return ACTION_SPECS[kind].label;
}
