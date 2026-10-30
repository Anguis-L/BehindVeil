// M23 / T-M23-07：战斗系统端到端验收脚本（真服务端 × 完整一场遭遇）。
//
// 与 `tests/narrative/run.mjs` 的分工：
//   - narrative 那个测的是「KP 带得够不够好」，需要真实 LLM、要花钱、结论要人来打分；
//   - 本脚本测的是「战斗规则有没有真的生效」——**全部是服务端的确定性行为**，
//     不需要 LLM，因此可以反复跑、结论可以机器判定。
//
// 它按桌面跑团的真实顺序走一遍：
//   建房 → 声明 PC → 开团 → 建图 → 放怪 → 开始遭遇 → 掷先攻 → 施加状态
//   → PC 攻击 → 怪群结算建议 → 掩体 → 困难地形 → 坠落 → 稳定恢复 → 结束遭遇（XP）
// 每一步都断言「服务端给出了预期结果」，最后打印通过/失败清单。
//
// 用法（服务端需已启动）：
//   node tests/e2e/combat-e2e.mjs --data-dir <服务端的 data 目录>
//   node tests/e2e/combat-e2e.mjs --base http://127.0.0.1:8899 --data-dir /tmp/bv-e2e/data
//
// **必须给 --data-dir**：脚本要往服务端的模组目录写一个临时模组（含一张地图预设）。
// 不给就拒绝运行——免得误把临时模组写进仓库的真实 `data/`。

import { writeFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { io } from 'socket.io-client';

const BASE = process.env.COMBAT_E2E_BASE ?? arg('base', 'http://127.0.0.1:8787');
const DATA_DIR = arg('data-dir', '');
const PROTOCOL = '0.0.0';
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const log = (...a) => console.warn(...a);

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  log(`  ${ok ? '✓' : '✗'} ${name}${detail === '' ? '' : ` — ${detail}`}`);
}

async function api(pathname, method = 'GET', body) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: { 'Content-Type': 'application/json', ...(ADMIN ? { 'X-Admin-Token': ADMIN } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status}: ${text.slice(0, 300)}`);
  return text === '' ? null : JSON.parse(text);
}
const ADMIN = process.env.AIDLE_ADMIN_TOKEN ?? '';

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

function ackOf(sock, event, payload) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ ok: false, message: 'ack 超时' }), 15000);
    sock.emit(event, payload, (resp) => {
      clearTimeout(t);
      resolve(resp ?? {});
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function main() {
  if (DATA_DIR === '') {
    throw new Error(
      '必须给 --data-dir <服务端的 data 目录>（脚本要写临时模组，避免污染仓库 data/）',
    );
  }
  log(`战斗端到端验收 @ ${BASE}`);
  log(`（临时模组写入：${DATA_DIR}/modules）`);
  const room = await api('/rooms', 'POST', { name: '战斗E2E', memberLimit: 4 });
  const sock = await connect();
  let moduleDirForCleanup = '';
  const dice = [];
  sock.on('msg:broadcast', (p) => {
    const m = p?.msg ?? p;
    if (m?.type === 'dice' && m.roll) dice.push(m.roll);
  });

  try {
    const syncP = new Promise((r) => sock.once('room:sync', r));
    sock.emit('room:join', {
      inviteCode: room.inviteCode,
      name: 'Host',
      hostToken: room.hostToken,
    });
    const sync = await syncP;
    const meId = sync?.members?.[0]?.id;
    check('建房并入房', Boolean(meId), `memberId=${meId}`);

    // 声明 PC（低 AC 便于稳定命中）
    await api(`/rooms/${room.id}/pcs/${meId}`, 'PUT', {
      sheet: {
        rulebook: 'dnd5e',
        playerName: '阿尔德里克',
        occupation: '战士',
        abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
        proficiencyBonus: 2,
        ac: 8,
        hp: { max: 40, current: 40 },
        proficientSkills: [],
        proficientSaves: [],
        classId: 'fighter',
        level: 3,
      },
    });

    // 建一个 1 张地图的临时模组（写在服务端的 data 目录里，跑完删除）
    const moduleId = `combat-e2e-${Date.now().toString(36)}`;
    const moduleDir = path.join(DATA_DIR, 'modules', moduleId);
    moduleDirForCleanup = moduleDir;
    await mkdir(moduleDir, { recursive: true });
    // manifest 契约：id 必须等于目录名；entry 三件套齐全（见 shared/module.ts）
    await writeFile(
      path.join(moduleDir, 'manifest.json'),
      JSON.stringify({
        id: moduleId,
        name: '战斗E2E模组',
        version: '1.0.0',
        rulebook: 'dnd5e',
        apiVersion: '1',
        entry: {
          kpCard: 'kp-card.json',
          worldBook: 'worldbook.json',
          initState: 'init-state.json',
        },
      }),
    );
    await writeFile(
      path.join(moduleDir, 'kp-card.json'),
      JSON.stringify({
        spec: 'chara_card_v3',
        data: {
          name: '守秘人',
          description: '只叙述，不宣告判定。',
          scenario: '练武场试招',
          first_mes: '',
          mes_example: '',
          extensions: { aidle: { rulebook: 'dnd5e' } },
        },
      }),
    );
    await writeFile(path.join(moduleDir, 'worldbook.json'), JSON.stringify({ entries: [] }));
    await writeFile(
      path.join(moduleDir, 'battlemaps.json'),
      JSON.stringify({
        version: 1,
        maps: [
          { id: 'yard', name: '练武场', asset: 'maps/yard.webp', cols: 20, rows: 12, ftPerCell: 5 },
        ],
      }),
    );
    await writeFile(
      path.join(moduleDir, 'init-state.json'),
      JSON.stringify({
        scene: { name: '练武场', time: '正午', publicDesc: '' },
        facts: [],
        opening: '',
      }),
    );

    const startAck = await ackOf(sock, 'session:start', { moduleId, settings: SETTINGS });
    check('开团成功', startAck.ok === true, JSON.stringify(startAck).slice(0, 160));
    await sleep(800);
    const mapRes = await ackOf(sock, 'map:create', { presetId: 'yard' });
    check('开团并建图', mapRes.ok !== false, JSON.stringify(mapRes).slice(0, 120));
    await sleep(400);

    // 建怪卡并放桌（cr 1/4 → 50 XP）
    const card = await api('/monster-cards', 'POST', {
      name: '地精',
      cr: '1/4',
      ac: 15,
      hpExpr: '7',
      attackBonus: 4,
      damageExpr: '1d6+2',
      damageType: 'slashing',
    });
    await api(`/rooms/${room.id}/monsters`, 'POST', { cardId: card.id, count: 1 });
    await sleep(600);

    let st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const pcToken = st.map.tokens.find((t) => t.id === `pc:${meId}`);
    const monToken = st.map.tokens.find((t) => t.id.startsWith('mon:'));
    check('PC 与怪物都有棋子', Boolean(pcToken && monToken));

    // 怪物挪到 PC 身边
    await ackOf(sock, 'map:move', {
      tokenId: monToken.id,
      to: { col: pcToken.cell.col + 1, row: pcToken.cell.row },
      force: true,
    });
    await sleep(400);

    // ---- 1. 开始遭遇（清空回合槽）----
    await ackOf(sock, 'combat:action', { action: 'dash' });
    await sleep(300);
    const started = await ackOf(sock, 'combat:start', { surprise: 'none' });
    await sleep(400);
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const pcAfterStart = st.map.tokens.find((t) => t.id === `pc:${meId}`);
    check(
      'combat:start 清空回合槽',
      started.ok === true && pcAfterStart?.slots?.actionUsed === false,
      `actionUsed=${pcAfterStart?.slots?.actionUsed} dashBonusFt=${pcAfterStart?.slots?.dashBonusFt}`,
    );
    check(
      'combat:start 写入事实',
      (st.facts ?? []).some((f) => f.includes('遭遇开始')),
      (st.facts ?? []).join(' / ').slice(0, 80),
    );

    // ---- 2. 掷先攻（服务端掷，不写看板）----
    const init = await ackOf(sock, 'combat:roll-initiative', { surprise: 'none' });
    check(
      '服务端掷先攻并返回降序名单',
      init.ok === true &&
        Array.isArray(init.entries) &&
        init.entries.length >= 2 &&
        init.entries[0].roll >= init.entries[1].roll,
      JSON.stringify(init.entries ?? []).slice(0, 140),
    );
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    check(
      '掷先攻不写看板（红线）',
      st.scene?.initiative === undefined,
      String(st.scene?.initiative),
    );

    // ---- 3. 施加结构化状态（倒地）----
    const cond = await ackOf(sock, 'combat:condition', {
      op: 'apply',
      tokenId: monToken.id,
      condition: { id: 'prone', label: '倒地' },
    });
    await sleep(400);
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const monNow = st.map.tokens.find((t) => t.id === monToken.id);
    check(
      'combat:condition 落令牌',
      cond.ok === true && (monNow?.conditions ?? []).some((c) => c.id === 'prone'),
      JSON.stringify(monNow?.conditions ?? []).slice(0, 100),
    );

    // ---- 4. PC 攻击（走引擎：倒地目标 5 尺内应带优势）----
    const attack = await ackOf(sock, 'combat:attack', { targetTokenId: monToken.id });
    await sleep(600);
    const advRoll = dice.find((d) => /^2d20/.test(d.expr) && d.expr.includes('kh1'));
    check(
      'PC 攻击走引擎且倒地目标带优势',
      attack.ok === true && Boolean(advRoll),
      `result=${JSON.stringify(attack.result ?? {}).slice(0, 120)}`,
    );
    check(
      '攻击消耗了动作槽',
      (await api(`/rooms/${room.id}/state`)).stateBoard.map.tokens.find(
        (t) => t.id === `pc:${meId}`,
      )?.slots?.actionUsed === true,
    );

    // ---- 5. 掩体（半掩体 → 有效 AC +2）----
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    sock.emit('state:update', {
      patch: {
        map: {
          ...st.map,
          tokens: st.map.tokens.map((t) => (t.id === monToken.id ? { ...t, cover: 'half' } : t)),
        },
      },
      expectedVersion: st.version,
    });
    await sleep(500);
    // 重置回合槽以便再攻击一次：用 combat:start（它就是「新遭遇 → 清空全部槽」）
    const restart = await ackOf(sock, 'combat:start', { surprise: 'none' });
    check('combat:start 可重复用于重置回合', restart.ok === true);
    await sleep(400);
    const attack2 = await ackOf(sock, 'combat:attack', { targetTokenId: monToken.id });
    check(
      '半掩体抬高有效 AC 到 17',
      attack2.ok === true && attack2.result?.effectiveAc === 17,
      `ok=${attack2.ok} effectiveAc=${attack2.result?.effectiveAc} msg=${String(attack2.message ?? '')}`,
    );

    // ---- 6.5 施法（M24）：整条法术链路在真实服务端上跑通 ----
    // 先把 PC 改成法师（有法术位与职业，才谈得上施法），并给足三环法术位。
    // 法术位挂在状态板 PC 层的 resources 上（约定名「三环法术位」）。
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    sock.emit('state:update', {
      patch: {
        pcs: {
          [meId]: {
            sheet: {
              ...st.pcs[meId].sheet,
              classId: 'wizard',
              level: 5,
              occupation: '法师',
              abilities: { str: 10, dex: 12, con: 12, int: 16, wis: 13, cha: 8 },
            },
            conditions: st.pcs[meId].conditions,
            resources: [
              { name: '一环法术位', current: 4, max: 4, resetOn: 'long_rest' },
              { name: '二环法术位', current: 3, max: 3, resetOn: 'long_rest' },
              { name: '三环法术位', current: 2, max: 2, resetOn: 'long_rest' },
            ],
          },
        },
      },
      expectedVersion: st.version,
    });
    await sleep(500);
    // 重置回合槽（新遭遇）——施法要消耗动作，上一段攻击已经用掉了
    await ackOf(sock, 'combat:start', { surprise: 'none' });
    await sleep(400);

    const cast = await ackOf(sock, 'combat:cast', {
      spell: 'fireball',
      slotLevel: 3,
      targetTokenIds: [monToken.id],
    });
    await sleep(700);
    check(
      '法术施放走引擎（火球术，三环位）',
      cast.ok === true && cast.result?.spell === '火球术' && cast.result?.slotLevelUsed === 3,
      `result=${JSON.stringify(cast.result ?? {}).slice(0, 160)}`,
    );
    check(
      '法术掷出了豁免骰（火球术是敏捷豁免，DC = 8 + 智力调整值 + 熟练）',
      // 该 PC 智力 16（+3）、5 级（熟练 +3）→ DC = 8+3+3 = 14。
      // 不断言具体 DC 数字（那会把「PC 数值改动」变成测试失败），只断言「确实掷了带 DC 的 d20」。
      dice.some((d) => /^1d20/.test(d.expr) && d.expr.includes('>=')),
      `dice=${dice
        .map((d) => d.expr)
        .join(' | ')
        .slice(0, 160)}`,
    );

    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const pcAfterCast = st.pcs[meId];
    check(
      '法术位真的扣了（三环 2→1）',
      (pcAfterCast.resources ?? []).find((r) => r.name === '三环法术位')?.current === 1,
      JSON.stringify(pcAfterCast.resources ?? []),
    );
    check(
      '施法消耗了动作槽',
      st.map.tokens.find((t) => t.id === `pc:${meId}`)?.slots?.actionUsed === true,
    );
    check(
      '本回合已消耗的法术位环阶被记下（每回合至多一个）',
      st.map.tokens.find((t) => t.id === `pc:${meId}`)?.slots?.spellSlotUsed === 3,
      `spellSlotUsed=${st.map.tokens.find((t) => t.id === `pc:${meId}`)?.slots?.spellSlotUsed}`,
    );

    // 同一回合再施一次耗位法术 → 必须被拒（规则书原文硬限速）
    const castAgain = await ackOf(sock, 'combat:cast', {
      spell: 'fireball',
      slotLevel: 3,
      targetTokenIds: [monToken.id],
    });
    check(
      '同回合第二次耗位施法被拒（每回合至多一个法术位）',
      castAgain.ok === false && String(castAgain.message ?? '').includes('每回合至多'),
      `ok=${castAgain.ok} msg=${String(castAgain.message ?? '')}`,
    );

    // 用低环位施高环法术 → 必须被拒
    // 用低环位施高环法术 → 必须被拒。
    // 注意：必须**先重置回合槽**，否则会先撞上「每回合一个法术位」那条校验，
    // 测到的就不是环阶校验了（第一次写这条断言时就踩过这个坑）。
    await ackOf(sock, 'combat:start', { surprise: 'none' });
    await sleep(400);
    const lowSlot = await ackOf(sock, 'combat:cast', {
      spell: 'fireball',
      slotLevel: 1,
      targetTokenIds: [monToken.id],
    });
    check(
      '低环位施高环法术被拒（环阶校验，不是法术位限速）',
      lowSlot.ok === false && String(lowSlot.message ?? '').includes('三环法术'),
      `ok=${lowSlot.ok} msg=${String(lowSlot.message ?? '')}`,
    );

    // ---- 6. 困难地形（接口存在且不 reject）----
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const diffCell = { col: 1, row: 1 };
    sock.emit('state:update', {
      patch: { map: { ...st.map, difficultCells: [diffCell] } },
      expectedVersion: st.version,
    });
    await sleep(500);
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    check(
      '困难地形格可落板',
      Array.isArray(st.map.difficultCells) && st.map.difficultCells.length === 1,
      JSON.stringify(st.map.difficultCells ?? []),
    );

    // ---- 7. 坠落（Host 声明落差）----
    const fall = await api(`/rooms/${room.id}/combat/fall`, 'POST', {
      tokenId: `pc:${meId}`,
      feet: 20,
    });
    check(
      '坠落 20 尺 → 2d6 且倒地',
      fall?.ok === true && fall.expr === '2d6' && fall.prone === true,
      JSON.stringify(fall).slice(0, 120),
    );
    const fall2 = await api(`/rooms/${room.id}/combat/fall`, 'POST', {
      tokenId: `pc:${meId}`,
      feet: 5,
    });
    check(
      '坠落不足 10 尺不受伤也不倒地',
      fall2?.ok === true && fall2.expr === null && fall2.prone === false,
      JSON.stringify(fall2).slice(0, 120),
    );

    // ---- 8. 怪群提示（≥8 只**存活**同卡）----
    // 先看还有几只活着——前面 PC 那一击可能已经打死了一只，补足到 8 只存活，
    // 否则「≥8 才提示」这条断言的**前提**就不成立（脚本自己要先满足前提）。
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const aliveBefore = Object.values(st.monsters).filter((m) => m.hp.current > 0).length;
    const need = Math.max(0, 8 - aliveBefore);
    if (need > 0) {
      await api(`/rooms/${room.id}/monsters`, 'POST', { cardId: card.id, count: need });
      await sleep(800);
    }
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const alive = Object.values(st.monsters).filter((m) => m.hp.current > 0).length;
    check('场上存活同卡怪物补足到 8 只', alive >= 8, `alive=${alive}（补了 ${need} 只）`);

    const kp = await ackOf(sock, 'combat:kp-turn', {});
    const notes = kp.plan?.notes ?? [];
    check(
      'KP 回合给出难度建议',
      notes.some((n) => String(n).includes('难度')),
      JSON.stringify(notes).slice(0, 160),
    );
    check(
      'KP 回合在 ≥8 只同卡时给出怪群结算建议',
      notes.some((n) => String(n).includes('怪群') || String(n).includes('结算')),
      JSON.stringify(notes).slice(0, 220),
    );

    // ---- 9. 结束遭遇（还有活怪应被拒）----
    const endFail = await ackOf(sock, 'combat:end', { awardXp: true });
    check(
      '还有活怪时拒绝结束',
      endFail.ok === false && String(endFail.message ?? '').length > 0,
      String(endFail.message ?? '').slice(0, 80),
    );

    // 全灭后结束并结算 XP
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    // **基线取「本场全部怪物数」，不是「当前存活数」**：
    // PC 前面那一击可能已经打死了一只（1d8+3 对 7 HP 有两种结果），
    // 而被提前打死的那只当然也算这场遭遇的战果。取存活数会让脚本时好时坏——
    // 这正是第一次运行 23/23、第二次 21/23 的原因（450 = 9×50，不是 8×50）。
    const encounterMonsters = Object.keys(st.monsters).length;
    const dead = Object.fromEntries(
      Object.entries(st.monsters).map(([k, m]) => [k, { ...m, hp: { ...m.hp, current: 0 } }]),
    );
    sock.emit('state:update', { patch: { monsters: dead }, expectedVersion: st.version });
    await sleep(600);
    const endOk = await ackOf(sock, 'combat:end', { awardXp: true });
    check(
      `全灭后结束并结算 XP（${encounterMonsters} 只 × 50 = ${encounterMonsters * 50}）`,
      endOk.ok === true &&
        endOk.totalXp === encounterMonsters * 50 &&
        endOk.perPc === encounterMonsters * 50,
      JSON.stringify(endOk).slice(0, 160),
    );
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const xp = st.pcs[meId]?.sheet?.xp;
    check('XP 落到角色卡', xp === encounterMonsters * 50, `xp=${xp}`);

    // ---- 10. 骰子审计（每次伤害都有流水）----
    check('本场产生了掷骰流水', dice.length >= 2, `dice=${dice.length}`);
  } finally {
    sock.close();
    await fetch(`${BASE}/rooms/${room.id}`, { method: 'DELETE' }).catch(() => null);
    // 临时模组也用完即删（它只为本脚本存在）
    await rm(moduleDirForCleanup, { recursive: true, force: true }).catch(() => null);
  }

  const failed = checks.filter((c) => !c.ok);
  log('');
  log(`=== 结果：通过 ${checks.length - failed.length}/${checks.length} ===`);
  for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);

  const outArg = arg('out', '');
  if (outArg !== '') {
    const at = new Date().toISOString();
    const md = [
      `# 战斗端到端验收报告`,
      '',
      `> 由 \`tests/e2e/combat-e2e.mjs\` 生成于 ${at}。`,
      '> 全部断言都是**服务端确定性行为**（不需要 LLM）；主观的「打起来好不好玩」不在此表。',
      '',
      `| 项 | 值 |`,
      `|---|---|`,
      `| 服务端 | ${BASE} |`,
      `| 通过 | ${checks.length - failed.length}/${checks.length} |`,
      '',
      '| 断言 | 结果 | 证据 |',
      '|---|---|---|',
      ...checks.map(
        (c) => `| ${c.name} | ${c.ok ? '通过' : '**失败**'} | ${c.detail.replace(/\|/g, '/')} |`,
      ),
      '',
    ].join('\n');
    const outPath = path.resolve(ROOT, outArg);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, md, 'utf8');
    log(`报告：${path.relative(ROOT, outPath)}`);
  }

  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((e) => {
  log('FAIL', e.message);
  process.exit(1);
});
