import {
  s1Skeleton,
  s2State,
  s15Narrative,
  s35VectorRecall,
  s3WorldbookScan,
  s4BudgetCut,
  s5HistoryTrim,
  s6Assemble,
  s7Validate,
  type PipelineBundle,
  type Stage,
} from './stages.js';
import type { Tokenizer } from './tokenizer.js';
import type { PipelineInput, PipelineTrace, StageTrace } from './types.js';

/**
 * Prompt 管线（T-M0-07，TDD §5.1）：S1–S7 纯函数链，每阶段记录 trace。
 * 依赖注入：tokenizer 由调用方传入，本模块不 import adapters（TDD §1.2）。
 * v3 起支持 S3.5（向量召回并集）：仅当 input.vectorRecall 存在（已配置嵌入且
 * 本轮未降级）时插入执行——缺省阶段序列与 v2.0 逐字节一致（可关断红线）。
 * M14 起支持 S1.5（叙事引导）：仅当 input.narrative 存在时插入执行，
 * 同理缺省跳过以保证「关掉后与 v3.0 逐字节一致」。
 */

/** v2.0 基础阶段顺序（TDD §5.1） */
export const STAGE_ORDER: readonly Stage[] = [
  s1Skeleton,
  s2State,
  s3WorldbookScan,
  s4BudgetCut,
  s5HistoryTrim,
  s6Assemble,
  s7Validate,
];

/** 组装 prompt（TDD §5.1 buildPrompt）：相同输入产出相同 trace（纯函数，黄金用例前提） */
export function buildPrompt(input: PipelineInput, tokenizer: Tokenizer): PipelineTrace {
  const bundle: PipelineBundle = {
    skeleton: '',
    stateBlock: '',
    narrativeBlock: '',
    scanHits: [],
    worldbookBlocks: [],
    history: [],
    synopsis: '',
    messages: [],
  };
  const ctx = { input, bundle, tokenizer };
  const stages: Stage[] = [...STAGE_ORDER];
  if (input.narrative !== undefined) {
    stages.splice(1, 0, s15Narrative); // S1 之后、S2 之前（先讲走到哪，再讲现在什么状况）
  }
  if (input.vectorRecall !== undefined) {
    // 注意：S1.5 可能已插入，S3 的位置随之右移一位
    const s3Index = stages.indexOf(s3WorldbookScan);
    stages.splice(s3Index + 1, 0, s35VectorRecall); // S3 之后、S4 之前（设计 §5.3「S3.5」）
  }
  const traces: StageTrace[] = stages.map((stage) => stage(ctx));
  return { stages: traces, messages: bundle.messages };
}
