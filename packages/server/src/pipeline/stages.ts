import { conditionText, type Message, type WorldBookPosition } from '@behindveil/shared';
import { scanWorldBook, type ScanHit } from '../domain/worldbook/scan.js';
import { genericQuickRef } from '../domain/rulebook/generic.js';
import type { LlmMessage } from '../domain/llm.js';
import type { Tokenizer } from './tokenizer.js';
import type { JsonValue, PipelineInput, StageName, StageTrace } from './types.js';

/**
 * S1–S7 阶段实现（T-M2-04 全量落地，TDD §5.1 阶段顺序）。
 *
 * 每阶段是独立纯函数、顺序执行并记录 trace；S7 硬顶回退通过重入 S5/S6 核心实现
 * （trace 每阶段一槽，S5/S6 记录首轮产物，回退过程见 S7.detail）。
 * 管线行为变更必须显式更新黄金用例（tests/golden/，TDD §5.1）。
 */

/**
 * S1 元指令（TDD §5.1：「数值以状态板为准」；检定协议声明对应 §5.4）。
 *
 * 2026-10-27（magpie 接入实测）三处缺失，都是「模型自由发挥 → 协议失效」：
 * 1. 原文案只说「输出 aidle 指令块」没给围栏语法，模型写成普通 ``` 代码块，
 *    扫描器只认 ```aidle 开栅栏（scan.ts OPEN_FENCE_RE），指令被当叙述吞掉。
 * 2. 只说「格式」不说**何时该检定**：7 轮实跑只有 1 轮触发检定——玩家声明
 *    「追进林子检查陷阱」「观察守卫」时 KP 直接代判成功，省掉了掷骰。
 * 3. 不说攻击怎么写：模型误用 {"op":"attack"}（attack 是 check 的 kind，不是 op），
 *    撞白名单 → 降级链耗尽 → 整轮停用协议。
 *
 * 措辞刻意压缩：实测元指令愈明确，模型推理 token 反而越少
 * （A/B：无元指令 14.2s/144 tok，本版 5.1s/44 tok），但也不能无限长——
 * 小上下文窗口（contextWindowTokens 600）下 S7 硬顶会把历史裁光。
 * 因此只保留「语法 + 攻击写法 + 何时检定 + 别跳冲突」四件事，删去修饰语。
 */
export const META_INSTRUCTION =
  '数值与状态以状态板为准，不得自行判定成败或编造数值。\n' +
  '需要判定时输出指令块：独占一行写 ```aidle，下一行写 JSON，再独占一行写 ```（语言标记必须是 aidle）。\n' +
  '技能检定 {"op":"check","target":"pc:<标识>","skill":"察觉","dc":12}；豁免加 "kind":"save"；' +
  '攻击也是 check 加 "kind":"attack"，并写 "defender"（**挨打者**的令牌 id）；' +
  '**target 是出手者、不是挨打者**；攻击**不要给 dc**——目标值由服务端取目标 AC。' +
  '伤害 {"op":"damage","target":"pc:<标识>","expr":"1d8+3"}。\n' +
  '**攻击命中后必须紧跟一条 damage 结算伤害**（同一轮内，最多 6 条指令）；' +
  '敌人打中玩家时同样用 damage 指向该 PC——不要让命中只停在叙述上。\n' +
  '【怪物】场上怪物在状态板里带 id（mon:xxx）。玩家攻击怪物：check 的 target 用该 PC、' +
  'defender 写该怪物的 mon:<id>；命中后用 damage 且 target 写 mon:<id> 扣怪物血。' +
  '怪物攻击玩家：check 的 target 写 mon:<id>（由它掷攻击）、defender 写该 PC 的 pc:<标识>，' +
  '命中后 damage 的 target 写该 PC。\n' +
  '没有 mon: 目标的敌人（凭空出现的杂兵）用叙事交代死伤，不要记到 PC 身上。\n' +
  '每轮叙述控制在 250–400 字：只推进一小段，把选择权留给玩家，' +
  '不要把整场戏一次讲完（实测过长时玩家读不完就跳过，节奏也散了）。' +
  '潜行、搜索、攀爬、说服、辨别线索、攻击、避陷阱等有失败风险的动作都要请求检定，别代玩家决定成败；' +
  '明显能做到或做不到的直接给结果。\n' +
  '玩家想跳过尚未解决的战斗、对话或线索时不要顺着叙述过去，先指出阻碍并要求检定。\n' +
  '场景真正变化时（换地点、时间推进、局面已改写）主动更新状态板：' +
  '{"op":"narrative","scene":{"name":"新地点"},"facts":["刚发生的关键事实"],"beatId":"节点 id"}——' +
  '推进到系统提示里的某个节点时带上它的 beatId（没有推进就不带）；' +
  '只能写地点/时间/公开描述/事实，**不得写任何数值或判定结论**。';

/** 规则书速查（S1，随 KP 卡的 rulebook 扩展选择；coc7/5e 为固定文案，generic 按配置生成） */
const RULEBOOK_QUICK_REFS: Record<'coc7' | 'dnd5e', string> = {
  coc7: '检定速查（COC7）：技能/属性检定掷 1d100，结果≤技能值为成功，≤1/2 为困难成功，≤1/5 为极难成功；≤1/5 技能值为大成功，≥96 或大于技能值为大失败。理智检定同法对照当前 SAN。',
  dnd5e: '检定速查（D&D 5e）：d20+调整值与 DC 比较；天然 20 为大成功，天然 1 为大失败。',
};

/** 阶段间传递的中间产物 */
export interface PipelineBundle {
  /** S1：system 骨架（KP 人格 + 规则速查 + 元指令） */
  skeleton: string;
  /** S2：状态板注入块 */
  stateBlock: string;
  /**
   * S1.5：叙事引导块（M14）。空串 = 未启用（S6 不拼这一块，行为 = v3.0）。
   * 放在 system 骨架之后、状态板之前——先讲「故事走到哪」，再讲「现在什么状况」。
   */
  narrativeBlock: string;
  /** S3：扫描命中集（S4 消费） */
  scanHits: ScanHit[];
  /** S4：预算内条目（S6 按 position 插入） */
  worldbookBlocks: Array<{
    uid: number;
    position: WorldBookPosition;
    depth: number | null;
    order: number;
    content: string;
  }>;
  /** S5：裁剪后历史 */
  history: Message[];
  /** S5：被裁历史的梗概（决议 D-01：v1 由 Host 手编 session.synopsis） */
  synopsis: string;
  /** S6：最终 LLM 消息 */
  messages: LlmMessage[];
}

export interface StageContext {
  input: PipelineInput;
  bundle: PipelineBundle;
  tokenizer: Tokenizer;
}

export type Stage = (ctx: StageContext) => StageTrace;

function trace(name: StageName, tokenCount: number, detail: JsonValue): StageTrace {
  return { name, tokenCount, detail };
}

/** S1 组装骨架：system = KP 人格 + 规则书速查 + 元指令（TDD §5.1） */
export const s1Skeleton: Stage = (ctx) => {
  const sections: string[] = [];
  const persona = ctx.input.kpCard.data.description;
  if (persona.trim().length > 0) sections.push(persona);
  const aidle = ctx.input.kpCard.data.extensions.aidle;
  const rulebook = aidle?.rulebook;
  // 速查分流：coc7/5e 是固定文案；generic 的判定语义来自配置，速查随之生成（v3 FR-40）
  const quickRef =
    rulebook === 'generic' && aidle?.genericRule
      ? genericQuickRef(aidle.genericRule)
      : rulebook === 'coc7' || rulebook === 'dnd5e'
        ? RULEBOOK_QUICK_REFS[rulebook]
        : undefined;
  if (quickRef) sections.push(quickRef);
  sections.push(META_INSTRUCTION);
  ctx.bundle.skeleton = sections.join('\n\n');
  return trace('S1-skeleton', ctx.tokenizer.count(ctx.bundle.skeleton), {
    sections: [
      ...(persona.trim().length > 0 ? ['kp-persona'] : []),
      ...(quickRef ? [`rulebook-quickref:${rulebook}`] : []),
      'meta-instruction',
    ],
  });
};

/** S2 状态注入：stateBoard → 结构化文本块（TDD §5.1：PC 名册+HP/SAN/关键状态+scene+facts） */
export const s2State: Stage = (ctx) => {
  const { stateBoard } = ctx.input;
  const lines: string[] = [`【状态板 v${stateBoard.version}】`];

  const { scene } = stateBoard;
  if (scene.name || scene.time || scene.publicDesc) {
    lines.push(`场景：${scene.name}${scene.time ? `｜${scene.time}` : ''}`);
    if (scene.publicDesc) lines.push(scene.publicDesc);
  }
  // 先攻（T-M12-03，FR-37）：紧凑单行，当前行动者用 ▸ 标记——预算账户要求 ≤15% 增量
  const initiative = scene.initiative;
  if (initiative && initiative.order.length > 0) {
    const seq = initiative.order
      .map((entry, i) => `${i === initiative.currentIdx ? '▸' : ''}${entry.label}(${entry.roll})`)
      .join(' → ');
    lines.push(`【先攻 R${initiative.round}】${seq}`);
  }

  const pcEntries = Object.entries(stateBoard.pcs);
  if (pcEntries.length > 0) {
    lines.push('【PC 状态】');
    for (const [memberId, pc] of pcEntries) {
      const { sheet } = pc;
      // 状态注入按规则书分流（T-M8-00 消费清单 #3）：5e 无 MP/SAN/DB，给 AC + HP current/max
      // 资源计数器（T-M12-02，FR-38）：「名 当前/上限」紧凑并列，无资源时不占 token
      const resources =
        pc.resources.length > 0
          ? `｜资源：${pc.resources.map((r) => `${r.name} ${r.current}/${r.max}`).join('、')}`
          : '';
      const stateLine = `状态：${pc.conditions.map(conditionText).join('、') || '无'}`;
      if (sheet.rulebook === 'dnd5e') {
        lines.push(
          `- [${memberId}] ${sheet.playerName}（${sheet.occupation}）` +
            `HP ${sheet.hp.current}/${sheet.hp.max}｜AC ${sheet.ac}｜` +
            `${stateLine}${resources}`,
        );
      } else {
        lines.push(
          `- [${memberId}] ${sheet.playerName}（${sheet.occupation}）HP ${sheet.hp}｜MP ${sheet.mp}｜` +
            `SAN ${sheet.san}｜DB ${sheet.db}｜体格 ${sheet.build}｜${stateLine}${resources}`,
        );
      }
    }
  }

  // 战术地图（M17）：位置 / 剩余移动 / 关键距离 / 陷阱 / 地点。
  // KP 没有这些就无法回答「我离它多远、冲过去会不会吃借机」。
  const map = stateBoard.map;
  if (map !== undefined) {
    const ft = map.grid.ftPerCell;
    lines.push(`【战术地图】${map.name}｜${map.grid.cols}×${map.grid.rows} 格（每格 ${ft} 尺）`);
    const nameOf = (id: string): string => {
      if (id.startsWith('pc:')) {
        const key = id.slice('pc:'.length);
        const sheet = stateBoard.pcs[key]?.sheet;
        return sheet === undefined ? key : (sheet.playerName ?? key);
      }
      const monId = id.slice('mon:'.length);
      return stateBoard.monsters?.[monId]?.name ?? monId;
    };
    for (const token of map.tokens) {
      const remain = Math.max(0, token.speedFt - token.movedFt);
      lines.push(
        `- [${token.id}] ${nameOf(token.id)} 位于 (${token.cell.col},${token.cell.row})｜本回合可再移动 ${remain} 尺`,
      );
    }
    // 关键距离：取最近的一对（PC→怪物），避免把 N×M 条全铺进 prompt
    const pcs = map.tokens.filter((tk) => tk.id.startsWith('pc:'));
    const mons = map.tokens.filter((tk) => tk.id.startsWith('mon:'));
    let closest: { from: string; to: string; ft: number } | null = null;
    for (const a of pcs) {
      for (const b of mons) {
        const dx = Math.abs(a.cell.col - b.cell.col);
        const dy = Math.abs(a.cell.row - b.cell.row);
        const d = Math.max(dx, dy) * ft;
        if (closest === null || d < closest.ft) {
          closest = { from: nameOf(a.id), to: nameOf(b.id), ft: d };
        }
      }
    }
    if (closest !== null) {
      const band = closest.ft <= 5 ? '近身' : closest.ft <= 30 ? '中距' : '远距离';
      lines.push(`最近的一对：${closest.from} → ${closest.to} ${closest.ft} 尺（${band}）`);
    }
    const activeHazards = map.hazards.filter((h) => !h.spent);
    if (activeHazards.length > 0) {
      // KP 看得到全部（含未揭示的）：它要据此暗示危险存在，但不能直接说破
      const names = activeHazards
        .map((h) => `${h.name}(${h.cell.col},${h.cell.row})${h.revealed ? '' : '未揭示'}`)
        .join('、');
      lines.push(`【地图危险】${names}——未揭示的只可暗示，不要直接点名`);
    }
    if (map.pois.length > 0) {
      lines.push(
        `【可前往地点】${map.pois.map((poi) => `${poi.name}(${poi.cell.col},${poi.cell.row})`).join('、')}`,
      );
    }
  }

  if (stateBoard.facts.length > 0) {
    lines.push('【已确立事实】');
    for (const fact of stateBoard.facts) lines.push(`- ${fact}`);
  }

  // 怪物（M15 战斗闭环）：把桌上活着的怪物连 id 一起给出——
  // KP 需要 id 才能写 target: "mon:<id>"，否则只能叙述，伤害无处落地。
  const monsters = Object.values(stateBoard.monsters ?? {});
  if (monsters.length > 0) {
    lines.push('【场上怪物】');
    for (const m of monsters) {
      const state = m.hp.current <= 0 ? '｜已倒下' : '';
      const dmg = m.damageExpr ? `｜伤害 ${m.damageExpr}` : '';
      const notes = m.notes ? `｜${m.notes}` : '';
      lines.push(
        `- [mon:${m.id}] ${m.name}｜AC ${m.ac}｜HP ${m.hp.current}/${m.hp.max}｜攻击 +${m.attackBonus}${dmg}${notes}${state}`,
      );
    }
  }

  // 全空状态板不注入（刚开团/无状态可言）
  ctx.bundle.stateBlock = lines.length > 1 ? lines.join('\n') : '';
  return trace('S2-state', ctx.tokenizer.count(ctx.bundle.stateBlock), {
    stateBoardVersion: stateBoard.version,
    pcCount: pcEntries.length,
    factCount: stateBoard.facts.length,
    injected: ctx.bundle.stateBlock.length > 0,
  });
};

/** S3 世界书扫描：最近 scanDepth 条消息 → 命中条目集（TDD §5.2） */
export const s3WorldbookScan: Stage = (ctx) => {
  const scanned = ctx.input.messages.slice(-ctx.input.session.scanDepth);
  // M14 / T-M14-06：把当前幕与节点也作为召回轴，与关键词取并集。
  // 未启用叙事引导时 actIds 为空 → 行为与 v3.0 一致（可关断红线）。
  const progress = ctx.input.narrative?.progress;
  const actIds = [progress?.actId, progress?.beatId].filter(
    (id): id is string => typeof id === 'string' && id !== '',
  );
  const hits = scanWorldBook(
    scanned.map(scanTextOf),
    ctx.input.worldBook,
    actIds.length > 0 ? { actIds } : {},
  ).map((hit) => ({
    ...hit,
    // 召回来源标注（v3 FR-33 / ADR-3-03；M14 增加 act=按幕主动召回）
    source: (hit.entry.constant || hit.entry.extensions?.kpOnly === true
      ? 'constant'
      : hit.source === 'act'
        ? 'act'
        : 'keyword') as ScanHit['source'],
  }));
  ctx.bundle.scanHits = hits;
  const scannedMessageCount = scanned.length;
  return trace('S3-worldbook-scan', 0, {
    scannedMessageCount,
    entryCount: ctx.input.worldBook.entries.length,
    hitUids: hits.map((h) => h.entry.uid),
    hits: hits.map((h) => ({
      uid: h.entry.uid,
      matchedKeys: h.matchedKeys,
      matchedSecondary: h.matchedSecondary,
      constant: h.entry.constant,
      kpOnly: h.entry.extensions?.kpOnly === true,
    })),
  });
};

/**
 * S1.5 叙事引导注入（M14 / T-M14-03，FR-42 / ADR-4-03）。
 *
 * 解决的问题：v3.0 的 KP 只知道「最近几条消息 + 冻结的开场场景」，不知道自己站在
 * 哪一幕、这一幕要达成什么、下一跳是什么。实测（2026-10-27，LMoP 7 轮）状态板
 * version 全程 0，KP 靠临时编事件推进节奏。
 *
 * 可关断红线（G-M14）：`input.narrative` 缺省时**整段跳过**，不产出任何文本，
 * 最终 messages 与 v3.0 逐字节一致。装配侧负责「开关关着 / 卡里没 narrative」
 * 时不传这个字段。
 *
 * token 口径：本块目标 ≤200 token/轮（G-M14 单块基线）。只注入**当前**幕与节点，
 * 不铺全量 acts/beats——那是模组作者的资料，KP 只需要知道「此刻在哪、下一步去哪」。
 */
export const s15Narrative: Stage = (ctx) => {
  const narrative = ctx.input.narrative;
  if (!narrative) {
    ctx.bundle.narrativeBlock = '';
    return trace('S1.5-narrative', 0, { injected: false, reason: 'disabled' });
  }

  const { guidance, progress, stalled, stallRounds } = narrative;
  const lines: string[] = [];

  // ---- 当前幕 ----
  const currentAct =
    progress?.actId != null ? guidance.acts.find((a) => a.id === progress.actId) : undefined;
  if (currentAct) {
    lines.push(`【当前幕】${currentAct.title}｜目标：${currentAct.goal}`);
    if (currentAct.exitCriteria) lines.push(`（幕结束条件：${currentAct.exitCriteria}）`);
  } else if (guidance.acts.length > 0) {
    const first = guidance.acts[0]!;
    lines.push(`【当前幕】尚未进入剧情｜即将开始：${first.title}｜目标：${first.goal}`);
  }

  // ---- 下一幕（M14 修正）：跨幕时 KP 需要知道下一幕的 id 才能声明推进 ----
  // 2026-10-28 实测：只列当前幕的节点时，玩家直接跳到下一幕的地点，
  // KP 改了 scene 但发不出 beatId/actId——因为它手里没有可用 id。
  const actIndex = currentAct ? guidance.acts.findIndex((a) => a.id === currentAct.id) : -1;
  const nextAct = actIndex >= 0 ? guidance.acts[actIndex + 1] : undefined;
  if (nextAct !== undefined) {
    lines.push(`【下一幕】${nextAct.title}（id ${nextAct.id}；${nextAct.goal}）`);
  }

  // ---- 当前节点 ----
  const currentBeat =
    progress?.beatId != null ? guidance.beats.find((b) => b.id === progress.beatId) : undefined;
  if (currentBeat) {
    lines.push(
      `【当前节点】${currentBeat.title}（id ${currentBeat.id}）｜目标：${currentBeat.goal}` +
        '——局面已经推进到别的节点时，用新的 beatId 更新（旧节点会自动记为已完成）。',
    );
    if (currentBeat.onEnterHint) lines.push(`提示：${currentBeat.onEnterHint}`);
    if (currentBeat.checkHints.length > 0) {
      lines.push(`本节点该考虑的检定：${currentBeat.checkHints.join('；')}`);
    }
  } else {
    // 幕内但未进节点（或会话尚未进幕）：把这一幕尚未完成的节点摆出来。
    // 未进幕时要退到第一幕——否则开局提示里一个 beatId 都没有，KP 只能瞎猜，
    // 实测表现就是「状态板在动但 narrativeProgress 永远是空」（2026-10-27 回归）。
    const displayAct = currentAct ?? guidance.acts[0];
    if (displayAct !== undefined) {
      const inAct = guidance.beats.filter((b) => b.actId === displayAct.id);
      const visitedSet = new Set(progress?.visited ?? []);
      const pending = inAct.filter((b) => !visitedSet.has(b.id));
      if (pending.length > 0) {
        lines.push(
          `【本幕可推进的节点】${pending
            .map((b) => `${b.title}（id ${b.id}；${b.goal}）`)
            .join(' / ')}` + '——推进到其中某个时，在本轮 narrative 指令里带上它的 beatId。',
        );
      }
    }
  }

  // ---- 已完成节点（只给标题，控制体积）----
  const visited = progress?.visited ?? [];
  if (visited.length > 0) {
    const doneTitles = visited
      .map((id) => guidance.beats.find((b) => b.id === id)?.title)
      .filter((t): t is string => t !== undefined);
    if (doneTitles.length > 0) lines.push(`【已完成】${doneTitles.join('、')}`);
  }

  // ---- 停滞强制推进（T-M14-08；决议 3：只在玩家发言后的下一轮注入）----
  if (stalled === true) {
    const n = stallRounds ?? 1;
    lines.push(
      `【推进要求】玩家已连续 ${n} 轮没有实质推进：本轮必须主动引入新变化` +
        `（NPC 行动、环境突变、时间流逝或对手逼上门），不得再原地描述或只给选项。`,
    );
  }

  // ---- 反模板化约束（T-M14-04）：仅在检测到复读时注入，附最近用过的收尾句 ----
  const repeatConstraint = narrative.repeatConstraint ?? '';
  if (repeatConstraint !== '') lines.push(repeatConstraint);

  // ---- 职责与文风护栏 ----
  if (guidance.duties.length > 0) {
    lines.push(`【职责】${guidance.duties.join('；')}`);
  }
  const guards = guidance.styleGuards;
  if (guards) {
    // 未显式给的开关按 schema 缺省（true）处理：调用方若只写了 repeatWindow，
    // 语义应是「其余护栏照默认开」，而不是「全都不加」。
    const g: string[] = [];
    if (guards.forbidOptionListEnding !== false) g.push('不要总以选项清单收尾');
    if (guards.forbidVerbatimRepeat !== false) {
      g.push(`不要与最近 ${guards.repeatWindow ?? 3} 段出现雷同句式`);
    }
    if (guards.forbidMixedLanguage !== false) g.push('正文不要中英夹杂');
    if (g.length > 0) lines.push(`【文风】${g.join('；')}`);
  }
  // 开场引导：仅在会话尚未进入任何幕时注入（避免每轮重复）
  if (guidance.opening.length > 0 && (progress?.actId ?? null) === null) {
    lines.push(`【开场引导】${guidance.opening}`);
  }

  const block = lines.length > 0 ? lines.join('\n') : '';
  ctx.bundle.narrativeBlock = block;
  return trace('S1.5-narrative', ctx.tokenizer.count(block), {
    injected: block.length > 0,
    actId: progress?.actId ?? null,
    beatId: progress?.beatId ?? null,
    visitedCount: visited.length,
    stalled: stalled === true,
    stallRounds: stallRounds ?? 0,
    hasCheckHints: currentBeat !== undefined && currentBeat.checkHints.length > 0,
  });
};

/**
 * S3.5 向量召回并集（v3 FR-33 / ADR-3-03）：把查询向量 topK 中尚未命中的条目并入
 * S4 候选集，trace 标注来源（keyword/vector/constant）。仅在 input.vectorRecall 存在
 * （已配置嵌入且本轮未降级）时注册执行——缺省时整段跳过，行为与 v2.0 逐字节一致。
 */
export const s35VectorRecall: Stage = (ctx) => {
  const recall = ctx.input.vectorRecall;
  if (!recall) return trace('S3.5-vector-recall', 0, { skipped: true });

  const seen = new Set(ctx.bundle.scanHits.map((h) => h.entry.uid));
  const byUid = new Map(ctx.input.worldBook.entries.map((e) => [e.uid, e]));
  const addedUids: number[] = [];
  let skippedUnknown = 0;
  let skippedDisabled = 0;
  let skippedAlreadyHit = 0;

  for (const hit of [...recall.hits].sort((a, b) => b.score - a.score)) {
    const entry = byUid.get(hit.uid);
    if (!entry) {
      skippedUnknown += 1;
      continue;
    }
    if (entry.disabled) {
      skippedDisabled += 1;
      continue;
    }
    if (seen.has(hit.uid)) {
      skippedAlreadyHit += 1;
      continue;
    }
    seen.add(hit.uid);
    ctx.bundle.scanHits.push({
      entry,
      matchedKeys: [],
      matchedSecondary: [],
      source: 'vector',
    });
    addedUids.push(hit.uid);
  }

  return trace('S3.5-vector-recall', 0, {
    vectorHitCount: recall.hits.length,
    addedUids,
    skippedAlreadyHit,
    skippedDisabled,
    skippedUnknown,
    embeddedEntries: recall.meta.embeddedEntries,
    reusedEntries: recall.meta.reusedEntries,
    memoryBytes: recall.meta.memoryBytes,
    truncatedForMemory: recall.meta.truncatedForMemory,
    degraded: recall.degraded === true,
    degradedReason: recall.degradedReason ?? null,
  });
};

/** S4 预算裁剪：命中条目按 weight 降序装入（同 weight 按 order 升序），超预算截断并记录 */
export const s4BudgetCut: Stage = (ctx) => {
  const { bundle, tokenizer } = ctx;
  const budget = ctx.input.session.worldBookBudgetTokens;
  const sorted = [...bundle.scanHits].sort(
    (a, b) => b.entry.weight - a.entry.weight || a.entry.order - b.entry.order,
  );

  const included: ScanHit[] = [];
  const dropped: ScanHit[] = [];
  let used = 0;
  for (const hit of sorted) {
    const cost = tokenizer.count(hit.entry.content);
    if (used + cost <= budget) {
      included.push(hit);
      used += cost;
    } else {
      dropped.push(hit);
    }
  }

  bundle.worldbookBlocks = included.map((hit) => ({
    uid: hit.entry.uid,
    position: hit.entry.position,
    depth: hit.entry.depth ?? null,
    order: hit.entry.order,
    content: hit.entry.content,
  }));
  return trace('S4-budget-cut', used, {
    budgetTokens: budget,
    includedUids: included.map((h) => h.entry.uid),
    droppedUids: dropped.map((h) => h.entry.uid),
    usedTokens: used,
    // 召回来源标注（v3 FR-33 可观测红线）：vector = 仅靠向量召回进入的条目
    includedSources: included.map((h) => ({ uid: h.entry.uid, source: h.source ?? 'keyword' })),
  });
};

/** S5 历史裁剪核心：从全量消息取最近 keepCount 条（S7 回退重入） */
function runHistoryTrim(ctx: StageContext, keepCount: number): { trimmed: number } {
  const all = ctx.input.messages;
  ctx.bundle.history = keepCount >= all.length ? [...all] : all.slice(all.length - keepCount);
  return { trimmed: all.length - ctx.bundle.history.length };
}

/** S5 历史裁剪：取最近 maxHistoryMessages 条，被裁部分以梗概块替代（TDD §5.1 / 决议 D-01） */
export const s5HistoryTrim: Stage = (ctx) => {
  const { trimmed } = runHistoryTrim(ctx, ctx.input.session.maxHistoryMessages);
  // D-01：仅当确有历史被裁时才注入梗概（无裁剪时梗概无对应物）
  ctx.bundle.synopsis = trimmed > 0 ? ctx.input.synopsis : '';
  const historyText = ctx.bundle.history.map(formatMessageLine).join('\n');
  return trace('S5-history-trim', ctx.tokenizer.count(historyText), {
    total: ctx.input.messages.length,
    kept: ctx.bundle.history.length,
    trimmed,
    synopsisInjected: ctx.bundle.synopsis.length > 0,
  });
};

/** S6 组装核心（S7 回退重入）：条目按 position 插入 + 名册/梗概/历史（TDD §5.1） */
function runAssemble(ctx: StageContext): void {
  const { bundle, input } = ctx;
  const byOrder = (a: { order: number }, b: { order: number }): number => a.order - b.order;
  const beforeChar = bundle.worldbookBlocks
    .filter((b) => b.position === 'before_char')
    .sort(byOrder);
  const afterChar = bundle.worldbookBlocks.filter((b) => b.position === 'after_char').sort(byOrder);
  const atDepth = bundle.worldbookBlocks.filter((b) => b.position === 'at_depth').sort(byOrder);

  const systemParts: string[] = [];
  appendBlocks(systemParts, beforeChar);
  if (bundle.skeleton.length > 0) systemParts.push(bundle.skeleton);
  // S1.5 叙事引导（M14）：紧跟骨架——先讲「故事走到哪」，再讲世界书与状态。
  // 空串 = 未启用，不 push（缺省时 system 与 v3.0 逐字节一致）。
  if (bundle.narrativeBlock.length > 0) systemParts.push(bundle.narrativeBlock);
  appendBlocks(systemParts, afterChar);
  if (bundle.stateBlock.length > 0) systemParts.push(bundle.stateBlock);

  // at_depth：depth = 距对话底部的消息条数（0 = 最末）；同深多条按 order 升序
  const historyLines = bundle.history.map(formatMessageLine);
  const inserts = new Map<number, string[]>();
  for (const block of atDepth) {
    const pos = Math.max(0, historyLines.length - (block.depth ?? 0));
    const texts = inserts.get(pos) ?? [];
    texts.push(block.content);
    inserts.set(pos, texts);
  }
  const merged: string[] = [];
  historyLines.forEach((line, i) => {
    merged.push(...(inserts.get(i) ?? []));
    merged.push(line);
  });
  // 最末插入点（depth=0）：pos === historyLines.length
  merged.push(...(inserts.get(historyLines.length) ?? []));

  const userParts: string[] = [];
  if (input.pcRoster.length > 0) userParts.push(`【PC 名册】\n${input.pcRoster}`);
  if (bundle.synopsis.length > 0) userParts.push(`【剧情梗概】\n${bundle.synopsis}`);
  if (merged.length > 0) userParts.push(`【对话历史】\n${merged.join('\n')}`);

  bundle.messages = [
    { role: 'system', content: systemParts.join('\n\n') },
    { role: 'user', content: userParts.join('\n\n') },
  ];
}

function appendBlocks(parts: string[], blocks: Array<{ content: string }>): void {
  if (blocks.length === 0) return;
  parts.push(blocks.map((b) => b.content).join('\n\n'));
}

/** S6 组装：system 骨架 + 状态块 + 世界书条目 + 名册/梗概/历史（TDD §5.1） */
export const s6Assemble: Stage = (ctx) => {
  runAssemble(ctx);
  const { bundle } = ctx;
  const tokenCount = bundle.messages.reduce((sum, m) => sum + ctx.tokenizer.count(m.content), 0);
  const blocks = bundle.worldbookBlocks;
  return trace('S6-assemble', tokenCount, {
    messageCount: bundle.messages.length,
    beforeCharUids: blocks.filter((b) => b.position === 'before_char').map((b) => b.uid),
    afterCharUids: blocks.filter((b) => b.position === 'after_char').map((b) => b.uid),
    atDepthEntries: blocks
      .filter((b) => b.position === 'at_depth')
      .map((b) => ({ uid: b.uid, depth: b.depth })),
  });
};

/** S7 校验：总 token ≤ 硬顶（上下文窗口 - 输出预留），超限回退 S5 再裁（TDD §5.1） */
export const s7Validate: Stage = (ctx) => {
  const { bundle, input, tokenizer } = ctx;
  const hardCap = input.session.contextWindowTokens - input.session.outputReserveTokens;
  const totalOf = (): number =>
    bundle.messages.reduce((sum, m) => sum + tokenizer.count(m.content), 0);

  let total = totalOf();
  let rounds = 0;
  let finalHistoryLength = bundle.history.length;
  let overBudget = false;

  // 回退：历史窗逐轮减半重裁（重入 S5/S6 核心），历史裁空仍超则标记超限照发
  while (total > hardCap && bundle.history.length > 0) {
    rounds += 1;
    const nextKeep = Math.floor(bundle.history.length / 2);
    const { trimmed } = runHistoryTrim(ctx, nextKeep);
    bundle.synopsis = trimmed > 0 ? input.synopsis : '';
    runAssemble(ctx);
    total = totalOf();
    finalHistoryLength = bundle.history.length;
    if (bundle.history.length === 0) break;
  }
  overBudget = total > hardCap;

  return trace('S7-validate', total, {
    totalTokens: total,
    hardCap,
    overBudget,
    fallbackRounds: rounds,
    finalHistoryLength,
  });
};

/** 消息 → 历史转写行的确定性格式（黄金用例快照依赖此形状） */
export function formatMessageLine(msg: Message): string {
  switch (msg.type) {
    case 'ic':
      return `[${msg.seq}][IC] ${msg.senderId}: ${msg.content}`;
    case 'ooc':
      return `[${msg.seq}][OOC/${msg.visibility}] ${msg.senderId}: ${msg.content}`;
    case 'system':
      return `[${msg.seq}][系统/${msg.subtype}] ${msg.content}`;
    case 'dice':
      return `[${msg.seq}][骰] ${msg.roll.expr} = ${msg.roll.total}${msg.hidden ? '（暗骰）' : ''}`;
    case 'narration':
      return `[${msg.seq}][KP] ${msg.content}`;
    case 'state_snapshot':
      return `[${msg.seq}][快照] 状态板版本 ${msg.stateBoard.version}`;
  }
}

/** 扫描文本提取：叙述类取 content；骰式与结构化状态不参与关键词匹配（数值噪声）。
 * 导出供向量召回服务复用（查询文本与关键词扫描语料同源，T-M11-03）。 */
export function scanTextOf(msg: Message): string {
  switch (msg.type) {
    case 'ic':
    case 'ooc':
    case 'system':
    case 'narration':
      return msg.content;
    default:
      return '';
  }
}
