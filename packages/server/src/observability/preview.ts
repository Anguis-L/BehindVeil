import type { CharacterCardV3 } from '@behindveil/shared';
import type { DataLayout } from '../adapters/storage/layout.js';
import { readEffectiveWorldBook } from '../domain/worldbook/store.js';
import {
  DEFAULT_VECTOR_RECALL_K,
  DEFAULT_VECTOR_RECALL_THRESHOLD,
  prepareVectorRecall,
  type EmbedFn,
} from '../domain/worldbook/recall.js';
import { scanTextOf } from '../pipeline/stages.js';
import { readStateBoard } from '../domain/stateboard/board.js';
import { pcRosterText } from '../domain/stateboard/roster.js';
import { readMessagesUpTo } from '../domain/session/messages.js';
import { readSession } from '../domain/session/sessions.js';
import { loadModule } from '../domain/module/library.js';
import { buildNarrativeInput } from '../domain/narrative/input.js';
import { detectStall } from '../domain/narrative/stall.js';
import { detectRepetition } from '../domain/narrative/repetition.js';
import { buildPrompt } from '../pipeline/index.js';
import { createHeuristicTokenizer } from '../pipeline/tokenizer.js';
import type { PipelineInput, PipelineTrace } from '../pipeline/types.js';

/**
 * KP prompt 预览（T-M2-05，FR-13 / TDD §9）：以当前落盘状态组装 PipelineInput 并跑
 * 完整管线，返回全阶段 trace（kp:promptPreview 事件承载，host only）。
 *
 * 输入源：session/messages 取自仓库；世界书取「房间层 ∪ 模组层」合并视图
 * （`readEffectiveWorldBook`，模组层只读——2026-10-31 修复：此前只读房间层，
 * 模组自带世界书一条也进不了 prompt）；状态板经状态板仓库读取（T-M5-06 board.ts，
 * 缺失/损坏空板兜底）；KP 卡取会话所装模组的 KP 卡（S1 人格与规则书速查的真实来源；
 * 模组装载失败才回退内置默认卡）；pcRoster 由状态板现生成（`pcRosterText`，
 * 给 KP 两种可填的 target 标识：memberId 与 playerName）。
 */

/** M2 内置默认 KP 卡：卡库/模组系统（M5）落地前的人格兜底，规则书默认 COC7 */
export const DEFAULT_KP_CARD: CharacterCardV3 = {
  spec: 'chara_card_v3',
  data: {
    name: '守秘人',
    description: '你是本团守秘人（KP）：负责叙事推进与扮演 NPC，引导玩家调查与决策。',
    scenario: '',
    first_mes: '',
    mes_example: '',
    extensions: { aidle: { rulebook: 'coc7' } },
  },
};

export interface PreviewOptions {
  /** 指定历史 seq 的预览（TC-FR-13-002）：仅取 seq ≤ 该值的消息；缺省取全量 */
  seq?: number;
}

/**
 * 向量召回上下文（v3 FR-33）：嵌入函数由装配根注入（llm.embedding 已配置才有）。
 * 缺省 = 向量召回关闭，PipelineInput 无 vectorRecall → S3.5 跳过（行为 = v2.0）。
 */
export interface RecallContext {
  embed: EmbedFn;
}

export async function buildPreviewTrace(
  layout: DataLayout,
  roomId: string,
  sessionId: string,
  opts: PreviewOptions = {},
  recall?: RecallContext,
): Promise<PipelineTrace> {
  const session = await readSession(layout, roomId, sessionId);
  if (!session) throw new Error(`会话不存在：${sessionId}`);

  // KP 卡 = 会话所装模组的 KP 卡（S1 人格 + 规则书速查的真实来源）。
  // D-09 保证活跃会话引用的模组不被卸载，装载失败属异常态，回退默认卡不让预览整体不可用。
  const loaded = await loadModule(layout, session.moduleRef).catch(() => null);
  const kpCard = loaded?.ok ? loaded.module.kpCard : DEFAULT_KP_CARD;

  const messages = await readMessagesUpTo(layout, roomId, sessionId, opts.seq);
  const stateBoard = await readStateBoard(layout, roomId, sessionId);
  // 世界书 = 房间层 ∪ 模组层（2026-10-31 修复）：此前只读房间级文件，模组自带世界书
  // 从不进 prompt（LMoP 33 条实测 S3 `entryCount: 0`）。合并口径见 store.ts。
  const { book } = await readEffectiveWorldBook(layout, roomId, session.moduleRef);

  // M14 叙事引导（T-M14-03）：开关与卡内容双条件，返回 undefined 即不注入（S1.5 整段跳过）。
  // 停滞检测（T-M14-08）只看玩家最近几条 IC 发言；判定停滞时 S1.5 注入「本轮必须主动推进」
  // 的约束（决议 3：不加定时器，只在玩家发言后的下一轮生效）。
  const stall = detectStall(messages);
  // 反模板化（T-M14-04）：确定性检测，命中则把「最近用过的收尾句式」摆给模型避让。
  // 未命中不注入（每轮都念一遍「别复读」只会稀释指令）。
  const repetition = detectRepetition(messages);
  const narrative = buildNarrativeInput(session, kpCard, {
    ...(stall.stalled ? { stalled: true, stallRounds: stall.rounds } : {}),
    ...(repetition.repeat ? { repeatConstraint: repetition.constraint } : {}),
  });

  // S3.5 向量召回（T-M11-03）：查询语料与关键词扫描同源（最近 scanDepth 条叙述文本）
  let vectorRecall: PipelineInput['vectorRecall'];
  if (recall?.embed) {
    const outcome = await prepareVectorRecall({
      layout,
      roomId,
      book,
      queryTexts: messages.slice(-session.settings.scanDepth).map(scanTextOf),
      k: session.settings.vectorRecallK ?? DEFAULT_VECTOR_RECALL_K,
      threshold: session.settings.vectorRecallThreshold ?? DEFAULT_VECTOR_RECALL_THRESHOLD,
      embed: recall.embed,
    });
    if (outcome) {
      vectorRecall = {
        hits: outcome.hits,
        meta: outcome.meta,
        ...(outcome.degraded ? { degraded: true, degradedReason: outcome.degradedReason } : {}),
      };
    }
  }

  return buildPrompt(
    {
      session: session.settings,
      kpCard,
      messages,
      stateBoard,
      worldBook: book,
      // PC 名册（2026-10-31 修复）：此前硬编码空串，KP 不知道 `pc:<标识>` 该填什么，
      // 实测开团后用玩家昵称当 target → 全部 E-AI-01 打回。名册给出 memberId 与
      // playerName 两种可填标识，见 roster.ts 的 pcRosterText。
      pcRoster: pcRosterText(stateBoard),
      synopsis: session.synopsis,
      ...(vectorRecall ? { vectorRecall } : {}),
      // M14 叙事引导（T-M14-03）：开关关 / 卡无 narrative 时为 undefined → S1.5 整段跳过，
      // 最终 messages 与 v3.0 逐字节一致（G-M14 可关断红线）。
      ...(narrative ? { narrative } : {}),
    },
    createHeuristicTokenizer(),
  );
}
