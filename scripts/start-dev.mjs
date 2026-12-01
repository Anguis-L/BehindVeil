#!/usr/bin/env node
/**
 * 本地开发启动器：**配一次，以后不用再手输 key**。
 *
 * 为什么需要它：本项目把「非敏感项」放 `data/config.yaml`、密钥**只从环境变量**
 * `AIDLE_LLM_KEY` 读（config.ts 的 NFR-03 铁律：key 永不落盘）。所以每次起服务
 * 都得先 export 一遍 key —— 这个脚本替你做那一步：从仓库根的 `.env`（已 gitignore）
 * 读进 `process.env`，再起服务。**密钥仍然不进 data/，只是不再靠人记。**
 *
 * 用法：
 *   node scripts/start-dev.mjs                       # 用 <repo>/data，端口取 config.yaml
 *   node scripts/start-dev.mjs --port 8790           # 覆盖端口
 *   node scripts/start-dev.mjs --data-dir .sandbox   # 换数据目录（沙箱/试跑）
 *
 * 说明：不引入 dotenv 依赖 —— 自己解析（Node 的 --env-file 只在进程启动时生效，
 * 而这个脚本要在同一进程内先准备好 env 再 import 服务端入口）。
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? dflt : process.argv[i + 1];
}

/** 极简 .env 解析：KEY=VALUE、# 注释、可选引号；已存在的环境变量优先（便于临时覆盖） */
function loadDotEnv(file) {
  if (!existsSync(file)) return { loaded: 0, missing: true };
  let loaded = 0;
  for (const rawLine of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
      loaded += 1;
    }
  }
  return { loaded, missing: false };
}

const envFile = resolve(REPO, '.env');
const envState = loadDotEnv(envFile);
console.log(
  envState.missing
    ? `[start-dev] 没找到 ${envFile}（可新建一份，写 AIDLE_LLM_KEY=…）`
    : `[start-dev] .env 已载入 ${envState.loaded} 项（已存在的环境变量优先）`,
);

// 只报「有没有」，绝不打印值（NFR-03 同口径）
const hasKey = (process.env['AIDLE_LLM_KEY'] ?? '') !== '';
console.log(
  `[start-dev] AIDLE_LLM_KEY: ${hasKey ? '已设置 ✓' : '❌ 未设置 —— AI 开团后第一次对话会被拒'}`,
);

const dataDir = resolve(REPO, arg('data-dir', 'data'));
const portRaw = arg('port');
const port = portRaw === undefined ? undefined : Number(portRaw);
if (port !== undefined && (!Number.isInteger(port) || port <= 0 || port > 65535)) {
  console.error(`[start-dev] --port 非法：${portRaw}`);
  process.exit(1);
}
console.log(`[start-dev] dataDir=${dataDir}${port === undefined ? '' : ` port=${port}`}`);

const entry = resolve(REPO, 'packages/server/dist/index.js');
if (!existsSync(entry)) {
  console.error('[start-dev] 找不到 packages/server/dist/index.js —— 先跑 `pnpm build`。');
  process.exit(1);
}

// 直接调 createServer 的编程入口（start() 会自己读 config.yaml 的 host/port）
const { start } = await import(new URL(`file://${entry.replace(/\\/g, '/')}`).href);
await start({ dataDir, ...(port === undefined ? {} : { port }) });
