import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

/**
 * 配置装载（T-M0-05，TDD §6/§7、NFR-03）。
 *
 * 铁律：config.yaml（data/config.yaml）只放非敏感项；LLM key 只从环境变量
 * AIDLE_LLM_KEY 读取。配置文件中出现密钥类字段（apiKey/token/secret/…）直接
 * 拒绝装载——key 永不落盘。装载为同步操作（启动路径一次性调用）。
 */

/**
 * 与 NFR-03 语义一致的敏感字段模式（大小写不敏感，深扫全部层级）。
 *
 * ⚠️ `token` 必须**整词**匹配、不能当子串（2026-11-02 实测踩到）：
 * 旧写法 `/token/i` 会把自身配置项 **`maxTokens`** 判成敏感字段 ⇒
 * 用户在 config.yaml 里写一个完全合法的 `llm.maxTokens: 4096`，服务直接**拒绝启动** ✗。
 * 这正是「校验规则自己的误伤」最坏的形态：**它拦的不是坏人，是正确配置**。
 * ⇒ 改成前后不能被字母数字粘住（`(?<![A-Za-z0-9])token(?![A-Za-z0-9])`），
 * 既仍然拦住 `token` / `access_token` / `auth-token` / `tokens`，
 * 又放过 `maxTokens` / `tokenizerModel` 这类**含 token 字样的正常配置**。
 */
const SENSITIVE_KEY_RE =
  /(api[-_]?key|apikey|(?<![A-Za-z0-9])tokens?(?![A-Za-z0-9])|secret|password|authorization)/i;

const ConfigFileSchema = z.object({
  host: z.string().default('127.0.0.1'),
  port: z.number().int().min(0).max(65535).default(8787),
  llm: z
    .object({
      /** 'openai-compat' | 'ollama'（TDD §7）；其余 provider 二期 */
      provider: z.string().default('openai-compat'),
      model: z.string().default(''),
      /** 兼容端点根；缺省时由适配器决定（ollama 有默认端点） */
      baseUrl: z.string().optional(),
      timeoutMs: z.number().int().positive().default(60_000),
      maxTokens: z.number().int().positive().default(2048),
      /**
       * 嵌入独立配置段（v3 FR-33 / ADR-3-01）：与 chat provider 解耦——
       * 部分 provider 无嵌入接口是现实。缺省整段 = 向量召回关闭（行为 = v2.0）。
       */
      embedding: z
        .object({
          provider: z.string().default('openai-compat'),
          model: z.string().min(1),
          baseUrl: z.string().optional(),
          timeoutMs: z.number().int().positive().optional(),
        })
        .optional(),
    })
    .prefault({}),
});

export interface LlmConfig {
  provider: string;
  model: string;
  baseUrl: string | undefined;
  timeoutMs: number;
  maxTokens: number;
  /** 仅来自环境变量 AIDLE_LLM_KEY；未设置时为 undefined */
  apiKey: string | undefined;
  /** 嵌入密钥：AIDLE_EMBEDDING_KEY 优先，回退 AIDLE_LLM_KEY（同一 provider 多端点常见） */
  embeddingApiKey: string | undefined;
  /** 嵌入独立配置段（v3 FR-33）；undefined = 向量召回关闭（行为 = v2.0） */
  embedding: EmbeddingConfig | undefined;
}

/** llm.embedding 配置段（ADR-3-01）：provider/model 独立于 chat */
export interface EmbeddingConfig {
  provider: string;
  model: string;
  baseUrl: string | undefined;
  timeoutMs: number | undefined;
}

export interface AppConfig {
  dataDir: string;
  host: string;
  port: number;
  llm: LlmConfig;
  /**
   * 管理面门禁（决议 ②）：设置 AIDLE_ADMIN_TOKEN 后，除 /healthz 外的管理接口
   * 必须携带 X-Admin-Token 头；未设置则不启用（零配置，依托网络边界）。
   */
  adminToken: string | undefined;
  /**
   * 热备目标目录（T-M10-02，FR-31）：仅来自环境变量 AIDLE_BACKUP_DIR（目录位置属
   * 部署环境，不放 config.yaml）；未设置 = 热备关闭（行为 = v2.0，NFR-11 包线）。
   * 必须指向 data/ 之外（指向内部会在构造时被拒绝）。
   */
  backupDir: string | undefined;
  /** 热备同步周期 ms（AIDLE_BACKUP_INTERVAL_MS，默认 60s；测试/运维可调） */
  backupIntervalMs: number;
}

export function loadConfig(opts: {
  dataDir: string;
  env?: Record<string, string | undefined>;
}): AppConfig {
  const configFile = join(opts.dataDir, 'config.yaml');
  const raw = readConfigFile(configFile);
  const parsed = ConfigFileSchema.parse(raw);
  const env = opts.env ?? process.env;
  return {
    dataDir: opts.dataDir,
    host: parsed.host,
    port: parsed.port,
    llm: {
      provider: parsed.llm.provider,
      model: parsed.llm.model,
      baseUrl: parsed.llm.baseUrl,
      timeoutMs: parsed.llm.timeoutMs,
      maxTokens: parsed.llm.maxTokens,
      apiKey: env['AIDLE_LLM_KEY'],
      embeddingApiKey: env['AIDLE_EMBEDDING_KEY'] ?? env['AIDLE_LLM_KEY'],
      embedding: parsed.llm.embedding
        ? {
            provider: parsed.llm.embedding.provider,
            model: parsed.llm.embedding.model,
            baseUrl: parsed.llm.embedding.baseUrl,
            timeoutMs: parsed.llm.embedding.timeoutMs,
          }
        : undefined,
    },
    adminToken: env['AIDLE_ADMIN_TOKEN'],
    backupDir: env['AIDLE_BACKUP_DIR'],
    backupIntervalMs: parseIntervalMs(env['AIDLE_BACKUP_INTERVAL_MS']),
  };
}

function parseIntervalMs(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 60_000;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`AIDLE_BACKUP_INTERVAL_MS 非法：${raw}（须为正整数毫秒）`);
  }
  return value;
}

function readConfigFile(configFile: string): unknown {
  let text: string | undefined;
  try {
    text = readFileSync(configFile, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}; // 尚无配置文件 → 全默认
    throw new Error(`config.yaml 读取失败：${err instanceof Error ? err.message : String(err)}`);
  }

  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(text);
  } catch (err) {
    throw new Error(`config.yaml 解析失败：${err instanceof Error ? err.message : String(err)}`);
  }
  assertNoSensitiveFields(parsedYaml, configFile);
  return parsedYaml;
}

function assertNoSensitiveFields(value: unknown, source: string): void {
  if (Array.isArray(value)) {
    for (const item of value) assertNoSensitiveFields(item, source);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      throw new Error(
        `${source} 含敏感字段 "${key}"：密钥只能来自环境变量 AIDLE_LLM_KEY（NFR-03，key 永不落盘）`,
      );
    }
    assertNoSensitiveFields(child, source);
  }
}
