import type {
  CharacterCardV3,
  Message,
  NarrativeGuidance,
  NarrativeProgress,
  SessionSettings,
  StateBoard,
  WorldBook,
} from '@behindveil/shared';
import type { LlmMessage } from '../domain/llm.js';
import type { Tokenizer } from './tokenizer.js';

/**
 * Prompt 管线类型（T-M0-07，TDD §5.1）。
 * PipelineTrace 全量可 JSON 序列化：KP 预览（FR-13）与黄金用例快照（tests/golden/）
 * 共用同一形状；管线行为变更必须显式更新黄金用例。
 */

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface PipelineInput {
  session: SessionSettings;
  kpCard: CharacterCardV3;
  /** 全量消息，未裁剪 */
  messages: Message[];
  stateBoard: StateBoard;
  worldBook: WorldBook;
  /** PC 名册文本（M3 前为手编/内存桩，T-M5-04 起由状态板名册生成） */
  pcRoster: string;
  /**
   * 剧情梗概（决议 D-01）：历史被裁部分以梗概块替代，v1 由 Host 手编 session.json
   * 的 synopsis 字段维护（载入时过 Schema 校验）；AI 生成留二期。
   */
  synopsis: string;
  /**
   * 向量召回结果（v3 FR-33 / ADR-3-03，可选）：S3 关键词扫描后的 topK 并集输入，
   * 由召回服务在管线外异步准备（查询嵌入是网络调用，管线保持同步纯函数）。
   * 缺省 = 未配置嵌入/本轮降级 → S3.5 整段跳过，行为与 v2.0 逐字节一致（可关断红线）。
   */
  vectorRecall?: {
    hits: Array<{ uid: number; score: number }>;
    meta: VectorRecallMeta;
    /** true = 已配置嵌入但本轮嵌入失败：S3.5 trace 告警，零并集 = 纯关键词 */
    degraded?: boolean;
    degradedReason?: string;
  };
  /**
   * 叙事引导输入（M14 / T-M14-03，FR-42，可选）。
   *
   * 缺省 = 不注入 → 行为与 v3.0 **逐字节一致**（G-M14 可关断红线）。
   * 由装配侧在下列任一条件满足时整体省略：
   * - `settings.narrativeGuidance` 未开 / 为 false；
   * - KP 卡没有 `extensions.aidle.narrative`。
   * 两者都成立才注入，避免「开了开关但卡里没内容」产生空块。
   */
  narrative?: NarrativeInput;
}

/** 叙事引导的装配输入（均已由服务端从卡与 session 取出，管线只做拼装） */
export interface NarrativeInput {
  /** KP 卡上的幕/节点/职责/护栏/开场 */
  guidance: NarrativeGuidance;
  /**
   * 当前进度（决议 1：KP 声明推进，服务端记账，Host 可覆盖）。
   * undefined = 尚未开始（注入「尚未进入任何幕」）。
   */
  progress?: NarrativeProgress;
  /**
   * 停滞检测结果（T-M14-08）：true = 玩家已连续 N 轮停滞，本轮必须主动推进。
   * 缺省 false（无停滞证据不注入约束）。
   */
  stalled?: boolean;
  /** 停滞轮数（进 trace 与提示文案；stalled=true 时才有意义） */
  stallRounds?: number;
  /**
   * 反模板化约束（T-M14-04）：命中文风护栏时由 domain/narrative/repetition 生成，
   * 空串/缺省 = 本轮无复读证据，不注入（避免每轮都念一遍「别复读」）。
   */
  repeatConstraint?: string;
}

/** S3.5 召回过程元数据（进 trace，可观测红线） */
export interface VectorRecallMeta {
  /** 本轮实际调用嵌入的条目数（内容变更/首次） */
  embeddedEntries: number;
  /** 缓存命中（hash 相等跳过嵌入）的条目数 */
  reusedEntries: number;
  /** 索引内存占用估算（字节） */
  memoryBytes: number;
  /** 超 64MB 硬顶后按 weight 截断过 */
  truncatedForMemory: boolean;
}

export const PIPELINE_STAGES = [
  'S1-skeleton',
  'S2-state',
  'S3-worldbook-scan',
  'S3.5-vector-recall',
  'S4-budget-cut',
  'S5-history-trim',
  'S6-assemble',
  'S7-validate',
  // M14 / T-M14-03：叙事引导注入。位置在 S1 之后（骨架已就绪、需并入 system 前段），
  // 缺省不执行（input.narrative 未给时整段跳过，行为 = v3.0）。
  'S1.5-narrative',
] as const;
export type StageName = (typeof PIPELINE_STAGES)[number];

export interface StageTrace {
  name: StageName;
  /** 该阶段主要产物的 token 估算（经注入的 Tokenizer） */
  tokenCount: number;
  detail: JsonValue;
}

export interface PipelineTrace {
  stages: StageTrace[];
  /** 最终产物（S6 输出）；总 token 数见 S7 detail */
  messages: LlmMessage[];
}

export interface PipelineDeps {
  tokenizer: Tokenizer;
}
