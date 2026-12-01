import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { APP_NAME, PROTOCOL_VERSION } from '@behindveil/shared';
import { recover } from './adapters/storage/recovery.js';
import { createDataLayout } from './adapters/storage/layout.js';
import { assertArchivesUpToDate } from './adapters/storage/version-gate.js';
import { createEmbedAdapter } from './adapters/llm/index.js';
import { LlmRuntime } from './adapters/llm/runtime.js';
import type { RecallContext } from './observability/preview.js';
import type { LlmAdapter } from './domain/llm.js';
import { loadConfig } from './config.js';
import { registerCardRoutes } from './gateway/http/cards.js';
import { registerExportRoutes } from './gateway/http/export.js';
import { registerHostRoutes } from './gateway/http/host.js';
import { registerLlmConfigRoutes } from './gateway/http/llm-config.js';
import { registerMetricsRoutes } from './gateway/http/metrics.js';
import { registerModuleRoutes } from './gateway/http/modules.js';
import { registerModuleAssetRoutes } from './gateway/http/module-assets.js';
import { registerNarrativeRoutes } from './gateway/http/narrative.js';
import { registerPcRoutes } from './gateway/http/pcs.js';
import { registerMonsterRoutes } from './gateway/http/monsters.js';
import { registerPcCardRoutes } from './gateway/http/pc-cards.js';
import { registerDnd2024Routes } from './gateway/http/dnd2024.js';
import { registerLevelUpRoutes } from './gateway/http/level-up.js';
import { registerCombatToolsRoutes } from './gateway/http/combat-tools.js';
import { registerCombatRecoveryRoutes } from './gateway/http/combat-recovery.js';
import { registerCombatFallRoutes } from './gateway/http/combat-fall.js';
import { registerRoomRoutes } from './gateway/http/rooms.js';
import { registerSearchRoutes } from './gateway/http/search.js';
import { registerWorldBookRoutes } from './gateway/http/worldbook.js';
import { attachGateway } from './gateway/socket.js';
import { BackupSyncer } from './adapters/backup/syncer.js';
import { MetricsCollector } from './observability/metrics.js';
import { redact } from './observability/redact.js';

/**
 * 采样温度兜底值（config 未暴露该字段；TDD §7 ChatRequest 必填）。
 * 会话设置带 temperature（SessionSettings 必填），实际取值以会话设置为准——
 * 会话读不到时才回退到这里（T-M6-04：控制台改会话设置即时生效）。
 */
const DEFAULT_AI_TEMPERATURE = 0.7;

/**
 * 服务端组装根（T-M0-11）。
 *
 * 结构见 TDD §1.2：gateway/（M1）· domain/ · pipeline/ · adapters/ · observability/。
 * 唯一不变式：叙事交给 LLM，规则交给代码——任何掷骰都在此进程内用 CSPRNG 完成。
 */
export const serverInfo = {
  name: `${APP_NAME}-server`,
  protocol: PROTOCOL_VERSION,
} as const;

export interface CreateServerOptions {
  /** data/ 目录（默认 <cwd>/data） */
  dataDir?: string;
  /** 覆盖 config.yaml 的监听地址 / 端口 */
  host?: string;
  port?: number;
  /** Fastify logger 选项（默认开启） */
  logger?: boolean;
  /** web SPA 产物目录；不存在则跳过静态托管 */
  webDistDir?: string;
  /**
   * 测试装配口（T-M5-11 E2E）：注入剧本化 Mock 等适配器，覆盖 config 装配；
   * 生产部署不传，行为与既有口径完全一致（config.yaml provider 驱动）。
   */
  llm?: LlmAdapter;
}

export async function createServer(opts: CreateServerOptions = {}): Promise<FastifyInstance> {
  const dataDir = resolve(opts.dataDir ?? join(process.cwd(), 'data'));
  const cfg = loadConfig({ dataDir });
  const app = Fastify({ logger: opts.logger ?? true });

  // NFR-03：任何错误出口（消息/堆栈）经 redact 后再写日志，防 key 泄露
  app.setErrorHandler<FastifyError>((err, _req, reply) => {
    app.log.error({ err: redact(err, [cfg.llm.apiKey]) }, '请求处理失败');
    const status = typeof err.statusCode === 'number' ? err.statusCode : 500;
    void reply.status(status).send({
      code: 'INTERNAL',
      message: status >= 500 ? '内部错误，详情见服务端日志' : err.message,
    });
  });

  // 启动版本门禁（T-M10-01，FR-30：宁可拒绝，不静默猜）——先于恢复扫描；
  // 版本不符抛 MigrationRequiredError（明示 aidle-migrate），损坏 JSON 仍归恢复器辖区
  await assertArchivesUpToDate(dataDir);

  // 启动恢复（TDD §6 / SDD §5.3）：坏行告警不阻断启动
  const layout = createDataLayout(dataDir);
  const report = await recover(dataDir);
  const recoveredMessages = report.sessions.reduce((sum, s) => sum + s.messageCount, 0);
  app.log.info(
    { rooms: report.rooms.length, sessions: report.sessions.length, messages: recoveredMessages },
    '启动恢复完成',
  );
  for (const warning of report.warnings) app.log.warn(warning);

  // 热备（T-M10-02，FR-31）：AIDLE_BACKUP_DIR 配置即启用；同步器只读源文件，
  // 独立于房间串行队列（ADR-3-04）。未配置 = 关闭，行为与 v2.0 一致。
  if (cfg.backupDir !== undefined) {
    const syncer = new BackupSyncer({
      dataDir,
      backupDir: cfg.backupDir,
      layout,
      intervalMs: cfg.backupIntervalMs,
      onCycle: (summary) => {
        if (summary.copied > 0 || summary.appended > 0 || summary.removed > 0) {
          app.log.info({ backup: summary }, '热备同步完成');
        }
      },
    });
    syncer.start();
    app.addHook('onClose', async () => {
      await syncer.stop();
    });
    app.log.info({ backupDir: cfg.backupDir, intervalMs: cfg.backupIntervalMs }, '热备已启用');
  }

  // 恢复出的会话 lastSeq 作为网关 seq 计数起点（断电重启 seq 严格单调，NFR-06/FR-11）
  const initialSeqs = new Map<string, number>();
  for (const session of report.sessions) {
    if (session.lastSeq !== null) initialSeqs.set(session.session.id, session.lastSeq);
  }

  app.get('/healthz', async () => ({
    ok: true,
    name: serverInfo.name,
    protocol: PROTOCOL_VERSION,
  }));

  // LLM 运行时（2026-10-08 可用性改造）：配置从「启动快照」改为可热更状态——
  // 页面 PATCH /llm 后重建适配器并把新引用推进网关，下一次 AI 调用即生效（免重启）。
  // 装配优先级不变：opts.llm 注入（测试/E2E）> provider=mock > config.yaml + AIDLE_LLM_KEY。
  const runtimeSettings = {
    provider: cfg.llm.provider,
    model: cfg.llm.model,
    baseUrl: cfg.llm.baseUrl,
    timeoutMs: cfg.llm.timeoutMs,
    maxTokens: cfg.llm.maxTokens,
    apiKey: cfg.llm.apiKey,
  };
  const runtime = opts.llm
    ? new LlmRuntime(runtimeSettings, { injected: opts.llm })
    : new LlmRuntime(runtimeSettings);
  if (opts.llm) {
    app.log.info('LLM 适配器由装配参数注入（测试/E2E）');
  } else if (cfg.llm.provider === 'mock') {
    app.log.info('LLM provider=mock：AI 触发以脚本回放运行');
  } else if (!runtime.snapshot().ready) {
    app.log.warn(`LLM 适配器装配失败，AI 功能停用：${runtime.snapshot().error ?? '未知原因'}`);
  }
  const llm: LlmAdapter | undefined = runtime.current();

  // 嵌入适配器（v3 T-M11-01 / ADR-3-01，FR-33）：llm.embedding 配置段独立装配，
  // 与 chat provider 解耦。未配置或装配失败 = 向量召回关闭（行为 = v2.0，可关断红线）。
  let recall: RecallContext | undefined;
  if (opts.llm && 'embed' in opts.llm && typeof opts.llm.embed === 'function') {
    // 测试装配口注入的适配器自带 embed（MockLlm embedDim）→ 直接启用召回
    const embed = opts.llm.embed.bind(opts.llm);
    recall = { embed };
    app.log.info('向量召回启用（装配注入的 LLM 适配器具备 embed 能力）');
  } else if (cfg.llm.embedding) {
    try {
      const embedAdapter = createEmbedAdapter({
        provider: cfg.llm.embedding.provider,
        model: cfg.llm.embedding.model,
        baseUrl: cfg.llm.embedding.baseUrl,
        timeoutMs: cfg.llm.embedding.timeoutMs,
        apiKey: cfg.llm.embeddingApiKey,
      });
      recall = { embed: (texts) => embedAdapter.embed!(texts) };
      app.log.info(
        { provider: cfg.llm.embedding.provider, model: cfg.llm.embedding.model },
        '向量召回启用（llm.embedding 已配置）',
      );
    } catch (err) {
      app.log.warn(
        `嵌入适配器装配失败，向量召回关闭（纯关键词召回不受影响）：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // 2026-09-25 代码审查修复：未设 AIDLE_ADMIN_TOKEN 时管理面是全开放的，
  // 自托管用户往往不知情——启动时明确告警一行（README 同步写明）
  if (cfg.adminToken === undefined) {
    app.log.warn('未设置 AIDLE_ADMIN_TOKEN：管理面（建房/改配置/卡库等）对可达本端口的任何人开放');
  }

  registerRoomRoutes(app, { layout, adminToken: cfg.adminToken });
  registerCardRoutes(app, { layout, adminToken: cfg.adminToken });
  registerPcRoutes(app, { layout, adminToken: cfg.adminToken });
  registerMonsterRoutes(app, { layout, adminToken: cfg.adminToken });
  registerPcCardRoutes(app, { layout, adminToken: cfg.adminToken });
  registerDnd2024Routes(app, { layout, adminToken: cfg.adminToken });
  // 升级写路径（M25 / P0-2）：Host 把等级真的加上去（等级/熟练/生命值/法术位服务端算）
  registerLevelUpRoutes(app, { layout, adminToken: cfg.adminToken });
  // 战斗工具（M19 续作）：遭遇构建评估 + 怪群结算，纯计算端点
  registerCombatToolsRoutes(app, { adminToken: cfg.adminToken });
  // 稳定恢复（M21）：Host 手动触发「稳定角色 1d4 小时后 HP=1」，无定时器
  registerCombatRecoveryRoutes(app, { layout, adminToken: cfg.adminToken });
  // 坠落（M22）：Host 声明落差 → Nd6 伤害 + 倒地（地图无高度模型，落差由人裁）
  registerCombatFallRoutes(app, { layout, adminToken: cfg.adminToken });
  registerModuleRoutes(app, { layout, adminToken: cfg.adminToken });
  // 叙事进度（J6）：玩家侧只回幕/节点标题（剧透在服务端裁掉），KP 侧走管理面拿全量树
  registerNarrativeRoutes(app, { layout, adminToken: cfg.adminToken });
  // 模组美术素材（只读）：地图与角色卡随模组包分发，图册页从这里取
  registerModuleAssetRoutes(app, { layout });
  registerExportRoutes(app, { layout, adminToken: cfg.adminToken });
  // 跨房间检索（T-M11-05，FR-34）：管理面只读出口，走全局索引
  registerSearchRoutes(app, { layout, adminToken: cfg.adminToken });
  // 世界书编辑器（T-M11-06，FR-35）：房间层 RW + 模组层只读
  registerWorldBookRoutes(app, { layout, adminToken: cfg.adminToken });
  // 指标收集器（T-M6-03）：进程内单例，网关埋点与 GET /metrics 共用同一实例
  const metrics = new MetricsCollector();
  // deps 对象保持可变引用：网关闭包里是 `deps.llm` 实时取值（不解构成局部变量），
  // 因此运行时换模型只需改这个对象的字段，无需重挂网关。
  const gatewayDeps = {
    layout,
    initialSeqs,
    llm,
    chat: {
      model: cfg.llm.model,
      temperature: DEFAULT_AI_TEMPERATURE,
      maxTokens: cfg.llm.maxTokens,
    },
    metrics,
    ...(recall ? { recall } : {}),
  };
  const gateway = attachGateway(app, gatewayDeps);
  // 指令成功率取网关累计口径（R-01 唯一统计源），此处只做出口
  registerMetricsRoutes(app, {
    adminToken: cfg.adminToken,
    metrics,
    directives: () => gateway.directiveStats(),
  });
  // Host 转让/副 Host（T-M8-06）：REST 面经惰性句柄进网关（在线状态/presence 在网关内存态）
  registerHostRoutes(app, { gateway: () => gateway });
  // LLM 运行时配置（页面换模型）：热更后把新适配器/参数推进已在运行的网关
  registerLlmConfigRoutes(app, {
    runtime,
    adminToken: cfg.adminToken,
    onChange: () => {
      gatewayDeps.llm = runtime.current();
      gatewayDeps.chat = {
        model: runtime.model(),
        temperature: DEFAULT_AI_TEMPERATURE,
        maxTokens: runtime.maxTokens(),
      };
    },
  });

  const webDistDir =
    opts.webDistDir ?? resolve(fileURLToPath(new URL('../../web/dist', import.meta.url)));
  if (existsSync(webDistDir)) {
    await app.register(fastifyStatic, { root: webDistDir });
  } else {
    app.log.warn(`未找到 web 前端产物（${webDistDir}），跳过静态托管`);
  }

  return app;
}

/** CLI 启动入口：装载配置 → 建服 → 监听 → 优雅退出 */
export async function start(opts: CreateServerOptions = {}): Promise<void> {
  const dataDir = resolve(opts.dataDir ?? join(process.cwd(), 'data'));
  const cfg = loadConfig({ dataDir });
  const app = await createServer(opts);
  await app.listen({ host: opts.host ?? cfg.host, port: opts.port ?? cfg.port });

  const shutdown = (signal: string): void => {
    app.log.info({ signal }, '收到退出信号，关闭服务');
    void app.close();
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

// 直接 `node dist/index.js` 运行时启动；被测试/其他模块 import 时不自动拉起
const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  start().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
