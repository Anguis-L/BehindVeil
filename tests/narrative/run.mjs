// M14 叙事质量回归（T-M14-09 / FR-48）：真实 provider × 固定脚本 × N 次采样。
//
// 不进 `pnpm verify`：它要真实网关、要花钱、结果有随机性，适合人工发起。
//
// 用法（服务端需已启动，且 data/config.yaml 指向真实 provider）：
//   node tests/narrative/run.mjs --script lmop-trail --samples 1
//   node tests/narrative/run.mjs --script phandalin-town --samples 2 --out report.md
//
// 产出：
//   1. `tests/narrative/reports/<script>-<时间戳>.md` —— 采样参数 + 半自动指标 + 待人工打分的表
//   2. 控制台摘要
//
// 半自动指标（机器算）：检定触发数、指令错误数、收尾逐字重复次数、疑问式收尾占比、
// 状态板推进量（version / facts）、叙事进度（幕/节点）、平均每轮耗时与字数。
// 必须人工判断的：引导质量、检定合理性、叙事漂移（1–5 分，表留在报告里待填）。

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { io } from 'socket.io-client';

const BASE = process.env.NARRATIVE_BASE ?? 'http://127.0.0.1:8787';
const PROTOCOL = '0.0.0';
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const log = (...a) => console.warn(...a);

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

async function api(pathname, method = 'GET', body) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status}: ${text.slice(0, 200)}`);
  return text === '' ? null : JSON.parse(text);
}

function connect() {
  return new Promise((resolve, reject) => {
    const s = io(BASE, { auth: { protocol: PROTOCOL }, transports: ['websocket'] });
    const t = setTimeout(() => reject(new Error('socket 连接超时')), 10000);
    s.on('connect', () => {
      clearTimeout(t);
      resolve(s);
    });
    s.on('connect_error', (e) => {
      clearTimeout(t);
      reject(new Error(e.message));
    });
  });
}

const SETTINGS = {
  provider: 'openai-compat',
  model: '',
  temperature: 0.7,
  maxHistoryMessages: 40,
  worldBookBudgetTokens: 2000,
  scanDepth: 4,
  contextWindowTokens: 32768,
  outputReserveTokens: 2048,
};

/** 收尾句（与 server 的 repetition.ts 同口径的简化版，仅用于统计展示） */
function endingOf(text) {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const last = lines[lines.length - 1] ?? '';
  const parts = last
    .split(/(?<=[。！？!?…])/)
    .map((s) => s.trim())
    .filter(Boolean);
  return (parts.pop() ?? last).replace(/[。\s]+$/u, '');
}

function isPromptEnding(e) {
  return /(你(想|要|打算|准备|会)(怎么|如何|做)|接下来(怎么|你)|怎么办)/u.test(e);
}

async function runOnce(script, sampleIdx) {
  const room = await api('/rooms', 'POST', {
    name: `M14回归-${script.name}-${sampleIdx}`,
    memberLimit: 4,
  });
  const sock = await connect();
  const msgs = [];
  const errs = [];
  sock.on('msg:broadcast', (p) => msgs.push(p?.msg ?? p));
  sock.on('error:app', (e) => errs.push(e));

  const syncP = new Promise((r) => sock.once('room:sync', r));
  sock.emit('room:join', { inviteCode: room.inviteCode, name: 'KP', hostToken: room.hostToken });
  const sync = await syncP;
  const meId = sync?.members?.[0]?.id;

  await api(`/rooms/${room.id}/pcs/${meId}`, 'PUT', {
    sheet: {
      rulebook: 'dnd5e',
      playerName: '测试角色',
      occupation: '人类战士',
      abilities: { str: 16, dex: 13, con: 14, int: 12, wis: 13, cha: 8 },
      proficiencyBonus: 2,
      ac: 16,
      hp: { max: 12, current: 12 },
      proficientSkills: ['调查', '运动', '察觉'],
      proficientSaves: ['str', 'con'],
    },
  });

  sock.emit('session:start', { moduleId: script.module, settings: SETTINGS });
  await new Promise((r) => setTimeout(r, 3000));

  const before = (await api(`/rooms/${room.id}/state`))?.stateBoard;
  const turns = [];

  for (const step of script.steps) {
    const t0 = Date.now();
    const mark = msgs.length;
    sock.emit('msg:send', { type: 'ic', content: step.text });
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 120000);
      sock.once('narration:done', () => {
        clearTimeout(t);
        resolve();
      });
    });
    const elapsed = Date.now() - t0;
    const added = msgs.slice(mark);
    const narr = added
      .filter((m) => m.type === 'narration')
      .map((m) => m.content)
      .join('\n');
    const checks = added.filter((m) => m.subtype === 'ai_directive_result');
    turns.push({
      id: step.id,
      input: step.text,
      narration: narr,
      narrationChars: narr.length,
      checks: checks.map((m) => String(m.content)),
      ms: elapsed,
      dice: added.filter((m) => m.type === 'dice').length,
    });
    log(
      `  [${step.id}] ${(elapsed / 1000).toFixed(1)}s · ${narr.length}字 · 检定${checks.length} · 骰${added.filter((m) => m.type === 'dice').length}`,
    );
  }

  const after = (await api(`/rooms/${room.id}/state`))?.stateBoard;
  const pub = await api(`/rooms/${room.id}/public`);
  let progress = null;
  try {
    const raw = await readFile(
      path.join(
        ROOT,
        'data',
        'rooms',
        room.id,
        'sessions',
        pub?.activeSessionId ?? '',
        'session.json',
      ),
      'utf8',
    );
    progress = JSON.parse(raw).narrativeProgress ?? null;
  } catch {
    progress = null;
  }

  sock.close();
  await fetch(`${BASE}/rooms/${room.id}`, { method: 'DELETE' }).catch(() => null);

  // 半自动指标
  const narrations = turns.map((t) => t.narration).filter((n) => n !== '');
  const endings = narrations.map(endingOf);
  let endingRepeats = 0;
  for (let i = 1; i < endings.length; i += 1) {
    if (endings[i] === endings[i - 1] && endings[i].length >= 6) endingRepeats += 1;
  }
  const promptEndings = endings.filter(isPromptEnding).length;
  const totalChecks = turns.reduce((n, t) => n + t.checks.length, 0);
  const turnsWithCheck = turns.filter((t) => t.checks.length > 0).length;

  return {
    roomId: room.id,
    turns,
    metrics: {
      turnCount: turns.length,
      avgMs: Math.round(turns.reduce((n, t) => n + t.ms, 0) / Math.max(turns.length, 1)),
      avgNarrationChars: Math.round(
        turns.reduce((n, t) => n + t.narrationChars, 0) / Math.max(turns.length, 1),
      ),
      totalChecks,
      turnsWithCheck,
      checkRate: `${turnsWithCheck}/${turns.length}`,
      endingRepeats,
      promptEndingRatio:
        narrations.length === 0 ? 0 : Math.round((promptEndings / narrations.length) * 100) / 100,
      errors: errs.length,
      errorSamples: errs.slice(0, 5).map((e) => JSON.stringify(e).slice(0, 120)),
      boardVersionBefore: before?.version ?? 0,
      boardVersionAfter: after?.version ?? 0,
      factsBefore: before?.facts?.length ?? 0,
      factsAfter: after?.facts?.length ?? 0,
      sceneBefore: before?.scene?.name ?? '',
      sceneAfter: after?.scene?.name ?? '',
      progress,
    },
  };
}

function renderReport({ scriptName, model, samples, results, generatedAt }) {
  const lines = [];
  lines.push(`# 叙事质量回归报告：${scriptName}`);
  lines.push('');
  lines.push(
    '> 由 `tests/narrative/run.mjs` 生成。**半自动指标已算好，1–5 分的人工评分需要人来填**——',
  );
  lines.push('> G-M14 明确「用户主观复评」是必要验收项，不可由 AI 自评替代。');
  lines.push('');
  lines.push('## 采样参数（可复现）');
  lines.push('');
  lines.push('| 项 | 值 |');
  lines.push('|---|---|');
  lines.push(`| 生成时间 | ${generatedAt} |`);
  lines.push(`| provider / model | openai-compat / ${model || '（未读到）'} |`);
  lines.push(`| temperature | ${SETTINGS.temperature} |`);
  lines.push(`| maxHistoryMessages | ${SETTINGS.maxHistoryMessages} |`);
  lines.push(`| scanDepth | ${SETTINGS.scanDepth} |`);
  lines.push(`| 样本数 | ${samples} |`);
  lines.push(`| 脚本 | \`tests/narrative/scripts/${scriptName}.jsonl\` |`);
  lines.push('');
  lines.push('## 半自动指标');
  lines.push('');
  lines.push('| 指标 | ' + results.map((_, i) => `样本 ${i + 1}`).join(' | ') + ' |');
  lines.push('|---|' + results.map(() => '---').join('|') + '|');
  const keys = [
    ['检定触发轮次', 'checkRate'],
    ['检定总数', 'totalChecks'],
    ['指令错误数', 'errors'],
    ['收尾逐字重复', 'endingRepeats'],
    ['疑问式收尾占比', 'promptEndingRatio'],
    ['平均耗时 (ms)', 'avgMs'],
    ['平均叙述字数', 'avgNarrationChars'],
    ['状态板 version 前→后', null],
    ['facts 数 前→后', null],
  ];
  for (const [label, key] of keys) {
    const cells = results.map((r) =>
      key === null
        ? label.includes('version')
          ? `${r.metrics.boardVersionBefore} → ${r.metrics.boardVersionAfter}`
          : `${r.metrics.factsBefore} → ${r.metrics.factsAfter}`
        : String(r.metrics[key]),
    );
    lines.push(`| ${label} | ${cells.join(' | ')} |`);
  }
  lines.push('');
  lines.push('## 叙事进度（KP 声明的幕/节点）');
  lines.push('');
  for (const [i, r] of results.entries()) {
    lines.push(
      `- 样本 ${i + 1}: ${r.metrics.progress ? JSON.stringify(r.metrics.progress) : '（未写入——本轮没有 narrative 指令）'}`,
    );
  }
  lines.push('');
  lines.push('## 人工评分（请填 1–5，5 最好）');
  lines.push('');
  lines.push('| 评分项 | ' + results.map((_, i) => `样本 ${i + 1}`).join(' | ') + ' |');
  lines.push('|---|' + results.map(() => '---').join('|') + '|');
  for (const item of [
    '引导质量（是否知道该往哪走）',
    '检定合理性（该检定时有检）',
    '重复度（越低分越高）',
    '叙事漂移（是否跑题）',
  ]) {
    lines.push(`| ${item} | ${results.map(() => ' ').join(' | ')} |`);
  }
  lines.push('');
  lines.push('## 逐轮记录');
  lines.push('');
  for (const [si, r] of results.entries()) {
    lines.push(`### 样本 ${si + 1}`);
    lines.push('');
    for (const t of r.turns) {
      lines.push(`**${t.id}** 玩家：${t.input}`);
      lines.push('');
      lines.push(`> ${t.narration.replace(/\n+/g, '\n> ').slice(0, 600)}`);
      lines.push('');
      if (t.checks.length > 0) lines.push(`检定：${t.checks.join(' / ')}`);
      lines.push('');
    }
  }
  return lines.join('\n');
}

async function main() {
  const scriptName = arg('script', 'lmop-trail');
  const samples = Number(arg('samples', '1'));
  const outArg = arg('out', '');

  const raw = await readFile(
    path.join(ROOT, 'tests', 'narrative', 'scripts', `${scriptName}.jsonl`),
    'utf8',
  );
  const steps = raw
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l));
  const moduleId = arg('module', 'lost-mine-of-phandelver-5e');
  const script = { name: scriptName, module: moduleId, steps };

  let model = '';
  try {
    model = (await api('/llm'))?.model ?? '';
  } catch {
    /* 读不到就留空 */
  }

  log(`脚本 ${scriptName}（${steps.length} 轮）× ${samples} 次采样，model=${model}`);
  const results = [];
  for (let i = 1; i <= samples; i += 1) {
    log(`\n样本 ${i}/${samples}`);
    results.push(await runOnce(script, i));
  }

  const generatedAt = new Date().toISOString();
  const md = renderReport({ scriptName, model, samples, results, generatedAt });
  const dir = path.join(ROOT, 'tests', 'narrative', 'reports');
  await mkdir(dir, { recursive: true });
  const outPath =
    outArg !== ''
      ? path.resolve(ROOT, outArg)
      : path.join(dir, `${scriptName}-${generatedAt.replace(/[:.]/g, '-')}.md`);
  await writeFile(outPath, md, 'utf8');

  log(`\n=== 汇总（${scriptName}）===`);
  for (const [i, r] of results.entries()) {
    const m = r.metrics;
    log(
      `样本${i + 1}: 检定 ${m.checkRate} · 错误 ${m.errors} · 收尾重复 ${m.endingRepeats} · ` +
        `疑问收尾占比 ${m.promptEndingRatio} · 平均 ${m.avgMs}ms/${m.avgNarrationChars}字 · ` +
        `板 v${m.boardVersionBefore}→v${m.boardVersionAfter} facts ${m.factsBefore}→${m.factsAfter}`,
    );
  }
  log(`\n报告：${path.relative(ROOT, outPath)}`);
}

main().catch((e) => {
  log('FAIL', e.message);
  process.exit(1);
});
