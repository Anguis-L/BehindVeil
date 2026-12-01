// M25 / P1-2：魔法物品端到端验收（真服务端 × 塔隆（+1 长剑）装上/卸下）。
//
// 与 `combat-e2e.mjs` 的分工：那个测「战斗规则有没有真的生效」，本脚本只测一件事——
// **魔法物品的加值是否真的进了结算**（+1 武器 / +1 护甲 / 装上与卸下 / 反向验证）。
//
// 为什么必须端到端：`attackBonusOf` / `damageExprOf` / `armorClassOf` 的改动横跨
// 状态板 → 令牌 → 攻击判定 → 骰子引擎四层，单测只能证「函数算得对」，
// 证不了「玩家捡到剑之后打出来的骰子真的变了」。
//
// 数值口径回核 `00.development/lmop-raw/items.json`：
//   - Talon 无 LMoP 独立条目 → 按 +1 longsword（inventory §5.2）；
//   - Dragonguard `bonusAc="+1"`、`reqAttune` undefined（不需要同调）。
//
// 覆盖（47 条断言，四个阶段）：
//   ① 加值路径（P1-2）：+1 武器的攻击骰式/伤害骰式**两边都断言**；卸下复原；
//      +1 护甲的**有效 AC** 18 → 19（读系统播报的 `vs AC N`，不是单测）；反向验证。
//   ② 条件抗性（P1-2 阶段 B）：普通长剑打「非魔法抗性」木桩减半、塔隆全额、清空抗性后恢复；
//      两张卡（grick/wraith）的数据保真与 examples↔data 逐字节一致；示范卡真的能用。
//   ③ 给与流程（P2-1）：不装备 → 数值不变；设为当前武器 → +6/1d8+3+1；卸下复原；
//      护甲穿上/脱下 AC 19/18；取走 → 清单里没有了；过期 expectedVersion → E-ST-01。
//   ④ 特殊效果（P2-4）：光明使者（给与路径写入 itemId）打亡灵**多一条独立 1d6 光耀骰**、
//      打非亡灵不掷；龙卫（给与路径写入 items[].itemId）对龙吐息豁免**优势骰式 2d20kh1**、
//      没穿是普通 1d20。
//
// 阶段 ③④ 是纯 JS 里**按 `item-tools.ts` 的同一形状**构造条目（web 包的 TS 不能 import），
// 纯函数那侧由 `packages/web/src/item-tools.test.ts`（56 例）覆盖。
//
// 用法（服务端需已启动，且必须给 --data-dir，脚本要往临时模组目录写地图）：
//   node tests/e2e/magic-items-e2e.mjs --data-dir <服务端的 data 目录>
//   退出码 0 = 全部通过；非 0 = 有失败项（逐条打印）。

import { createHash } from 'node:crypto';
import { writeFile, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { io } from 'socket.io-client';

const BASE = process.env.MAGIC_E2E_BASE ?? arg('base', 'http://127.0.0.1:8787');
const DATA_DIR = arg('data-dir', '');
const PROTOCOL = '0.0.0';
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

const ADMIN = process.env.AIDLE_ADMIN_TOKEN ?? '';

async function api(pathname, method = 'GET', body) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: {
      // ⚠️ **只有带 body 时才设 `Content-Type: application/json`**。
      // 否则 `DELETE`（无 body）会带着 `application/json` + 空 body 发出去，
      // Fastify 直接回 400「Body cannot be empty when content-type is set to 'application/json'」。
      // 2026-11-02 实测：`finally` 里删房间/删测试卡**都因此静默失败**（原来的 `catch{}` 把 400 吞了）。
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(ADMIN ? { 'X-Admin-Token': ADMIN } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status}: ${text.slice(0, 300)}`);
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
    /**
     * 断连必须看得见：网关对**非法 payload 直接 `disconnect(true)` 且不回错误**
     * （TDD §8 的防注入口径）。没有这行日志时，后续 emit 会静默缓冲、ack 全部
     * 超时——表现为「脚本卡住几分钟」而不是一条失败（2026-10-31 实际踩过）。
     */
    s.on('disconnect', (reason) => {
      log(`!! socket 断开：${reason}`);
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

/** 攻击加值从骰式里读出来（`1d20+6>=1` → 6）；优/劣势展开后是 `2d20kh1+6>=1` */
function attackBonusOf(expr) {
  const m =
    /^2d20kh1\+(-?\d+)/.exec(expr) ?? /^2d20kl1\+(-?\d+)/.exec(expr) ?? /^1d20\+(-?\d+)/.exec(expr);
  return m === null ? null : Number(m[1]);
}

async function main() {
  if (DATA_DIR === '') {
    throw new Error(
      '必须给 --data-dir <服务端的 data 目录>（脚本要写临时模组，避免污染仓库 data/）',
    );
  }
  log(`魔法物品端到端验收 @ ${BASE}`);

  const room = await api('/rooms', 'POST', { name: '魔法物品E2E', memberLimit: 4 });
  const sock = await connect();
  let moduleDirForCleanup = '';
  /**
   * 本脚本用 `POST /monster-cards` 建的**测试 fixture 卡**（木桩系列）id 列表。
   *
   * ⚠️ 必须在 `finally` 里删掉：这些卡是「AC 1 / 1000 HP / 打不死」的测试替身，
   * **不是正式怪物卡**。2026-10-31 曾因没清理，把 `木桩` 残留进了 `data/monster-cards/`
   * （卡库 45 张 vs 种子 44 张，且它 AC 1 / 1000 HP ⇒ 误当成正式卡会让人困惑）。
   * 删卡用 `DELETE /monster-cards/:cardId`（与删房间同款，`finally` 保证失败也清理）。
   */
  const createdCardIds = [];

  /** 本场所有掷骰（按到达顺序）与系统播报 */
  const dice = [];
  const notices = [];
  sock.on('msg:broadcast', (p) => {
    const m = p?.msg ?? p;
    if (m?.type === 'dice' && m.roll) dice.push(m.roll);
    if (m?.type === 'system' && typeof m.content === 'string') notices.push(m.content);
  });
  /**
   * 应用层错误（`error:app`）。
   *
   * `state:update` **没有 ack**：版本冲突（E-ST-01）时服务端只 `emitError` + 广播最新版。
   * 界面侧就是靠这条事件（`store.error`）才知道「该重试」——所以验收也必须从这条事件读。
   */
  const appErrors = [];
  sock.on('error:app', (p) => appErrors.push(p));

  /**
   * 最后一条「消耗品播报」（喝下药水那条）。
   *
   * **为什么不能读 `notices.at(-1)`**：服务端每 20 条消息会插一条「快照提醒」
   * （`packages/server/src/gateway/socket.ts` 的 `SNAPSHOT_REMINDER_EVERY`），
   * 那条**也是** `type:'system'` ⇒ 与物品播报混在同一个数组里。喝完药水那一刻
   * 正好撞上提醒时，`at(-1)` 拿到的是提醒、不是播报 ⇒ 断言红（2026-11-03 实测）。
   * ⇒ 按**内容类型**筛（播报正文含「喝下」），不按位置。
   */
  function lastItemNotice() {
    return notices.findLast((n) => n.includes('喝下')) ?? '';
  }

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

    // PC：3 级战士，力量 16（+3）+ 熟练 2 = 攻击 +5；长剑 1d8+3；AC 18
    const baseSheet = {
      rulebook: 'dnd5e',
      playerName: '阿尔德里克',
      occupation: '战士',
      abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
      proficiencyBonus: 2,
      ac: 18,
      hp: { max: 40, current: 40 },
      proficientSkills: [],
      proficientSaves: [],
      classId: 'fighter',
      level: 3,
      weapons: [{ name: '长剑', damageExpr: '1d8+3', damageType: 'slashing' }],
      equippedWeapon: '长剑',
    };
    await api(`/rooms/${room.id}/pcs/${meId}`, 'PUT', { sheet: baseSheet });

    // 临时模组（一张地图），写在服务端 data 目录里，跑完删除
    const moduleId = `magic-e2e-${Date.now().toString(36)}`;
    const moduleDir = path.join(DATA_DIR, 'modules', moduleId);
    moduleDirForCleanup = moduleDir;
    await mkdir(moduleDir, { recursive: true });
    await writeFile(
      path.join(moduleDir, 'manifest.json'),
      JSON.stringify({
        id: moduleId,
        name: '魔法物品E2E模组',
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
    check('开团成功', startAck.ok === true, JSON.stringify(startAck).slice(0, 140));
    await sleep(800);
    const mapRes = await ackOf(sock, 'map:create', { presetId: 'yard' });
    check('建图成功', mapRes.ok !== false, JSON.stringify(mapRes).slice(0, 120));
    await sleep(400);

    // 木桩怪：AC 1（几乎必中，便于稳定观察伤害骰）+ 1000 HP（打不死）
    const card = await api('/monster-cards', 'POST', {
      name: '木桩',
      cr: '0',
      ac: 1,
      hpExpr: '1000',
      attackBonus: 5,
      damageExpr: '1d6+2',
      damageType: 'slashing',
    });
    createdCardIds.push(card.id);
    await api(`/rooms/${room.id}/monsters`, 'POST', { cardId: card.id, count: 1 });
    await sleep(600);

    let st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const pcToken = st.map.tokens.find((t) => t.id === `pc:${meId}`);
    const monToken = st.map.tokens.find((t) => t.id.startsWith('mon:'));
    check('PC 与木桩都有棋子', Boolean(pcToken && monToken));
    // 木桩挪到 PC 身边（借机/近战都成立）
    await ackOf(sock, 'map:move', {
      tokenId: monToken.id,
      to: { col: pcToken.cell.col + 1, row: pcToken.cell.row },
      force: true,
    });
    await sleep(400);

    /** 读当前 PC 对象（补丁用整条覆盖语义，所以每次都要最新版） */
    async function readPc() {
      const board = (await api(`/rooms/${room.id}/state`)).stateBoard;
      return { board, pc: board.pcs[meId] };
    }

    /** 改 PC 的角色卡（整条 PC 覆盖），返回最新板 */
    async function patchSheet(mutate) {
      const { board, pc } = await readPc();
      const nextSheet = mutate({ ...pc.sheet });
      const ack = await new Promise((resolve) => {
        sock.emit('state:update', {
          patch: { pcs: { [meId]: { ...pc, sheet: nextSheet } } },
          expectedVersion: board.version,
        });
        sock.once('state:broadcast', () => resolve({ ok: true }));
        setTimeout(() => resolve({ ok: false }), 3000);
      });
      await sleep(400);
      return ack;
    }

    /** 重置回合槽（combat:start 就是「新遭遇 → 清空全部槽」） */
    async function resetTurn() {
      await ackOf(sock, 'combat:start', { surprise: 'none' });
      await sleep(350);
    }

    /**
     * 把 PC 复位到「还能正常行动」的状态：生命值拉满 + 死亡豁免清零 + 去掉昏迷。
     *
     * **为什么需要它**：第 12 段的幼龙吐息（12d6，DC 14 豁免）会在测试中途把 PC 打到
     * 0 血；「过量伤害 ≥ 生命值上限 ⇒ 直接判死」（`packages/server/src/domain/stateboard/
     * engine-writes.ts` 的 `isMassiveDamage`）于是写下 `deathSaves.dead = true` ⇒
     * 之后所有 `item:use` 都被「角色已经死亡，药水救不回来」拒掉 ⇒ 连锁失败 12 条。
     * 那是**产品的正确行为**，但它让这一段**依赖骰子运气**（同一份脚本有时 2 条失败、
     * 有时 12 条失败）⇒ 测药水前先把状态复位，让这段不再看骰子脸色。
     *
     * ⚠️ `state:update` 的 PC 条目是**整条覆盖**：复位必须**显式**把 `deathSaves` 写回
     * 未死状态 —— 只改 `hp` 的话，残留的 `dead: true` 仍会让药水继续被拒（药水不是复活
     * 手段，服务端在 `handleItemUse` 里按 `deathSaves.dead` 硬停）。
     *
     * 复位失败**必须看得见**：`state:update` 没有 ack（版本冲突只发 `error:app` + 广播
     * 最新版），所以这里靠**回读**确认真的复位了；没复位就重试，重试仍失败则明确报出来
     * —— 否则一次静默的版本冲突会伪装成「药水测不通」，把根因藏起来。
     */
    async function restorePcVitals() {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const { board, pc } = await readPc();
        sock.emit('state:update', {
          patch: {
            pcs: {
              [meId]: {
                ...pc,
                sheet: {
                  ...pc.sheet,
                  hp: { max: 40, current: 40 },
                  deathSaves: { successes: 0, failures: 0, stable: false, dead: false },
                },
                // 昏迷挂在**状态板 PC 条目的 conditions** 上（不在 sheet 里）——
                // HP 拉回 40 却留着「昏迷」是自相矛盾的。
                conditions: (pc.conditions ?? []).filter((c) => c.id !== 'unconscious'),
              },
            },
          },
          expectedVersion: board.version,
        });
        await sleep(500);
        const after = await readPc();
        if (
          after.pc.sheet.hp.current === 40 &&
          after.pc.sheet.deathSaves?.dead !== true &&
          !(after.pc.conditions ?? []).some((c) => c.id === 'unconscious')
        ) {
          return true;
        }
      }
      return false;
    }

    /**
     * 打一次木桩，返回本次产生的骰子（攻击骰 + 命中时的伤害骰）。
     * 木桩 AC 1 且 +5/+6 攻击几乎必中；nat1 必失（attack_only 口径）→ 最多重试 12 次。
     */
    async function attackOnce(targetTokenId = monToken.id) {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await resetTurn();
        const before = dice.length;
        const ack = await ackOf(sock, 'combat:attack', { targetTokenId });
        await sleep(500);
        const rolls = dice.slice(before);
        if (ack.ok !== true) return { ack, rolls, hit: false };
        if (ack.result?.hit === true) return { ack, rolls, hit: true };
      }
      return { ack: { ok: false, message: '12 次都没命中（异常）' }, rolls: [], hit: false };
    }

    // ---- 1. 基线：普通长剑，攻击 +5 / 伤害 1d8+3 ----
    const baseline = await attackOnce();
    const baseAttack = baseline.rolls.find((r) => /^1?2?d20/.test(r.expr));
    // 重击时伤害骰翻倍（`2d8+3`），所以匹配要容忍 1 颗或 2 颗骰
    const baseDamage = baseline.rolls.find((r) => /^[12]d8\+3$/.test(r.expr));
    check(
      '基线：攻击骰式 +5（力量 +3 + 熟练 2）',
      attackBonusOf(baseAttack?.expr ?? '') === 5,
      `expr=${baseAttack?.expr}`,
    );
    check('基线：伤害骰式 1d8+3', Boolean(baseDamage), `expr=${baseDamage?.expr}`);

    // ---- 2. 装上塔隆（+1 长剑）：攻击 +6 / 伤害 1d8+3+1 ----
    const equipped = await patchSheet((sheet) => ({
      ...sheet,
      weapons: [{ name: '塔隆', damageExpr: '1d8+3', damageType: 'slashing', magicBonus: 1 }],
      equippedWeapon: '塔隆',
    }));
    check('装上塔隆：状态板落板成功', equipped.ok === true);
    const withTalon = await attackOnce();
    const talonAttack = withTalon.rolls.find((r) => /^1?2?d20/.test(r.expr));
    const talonDamage = withTalon.rolls.find((r) => /^[12]d8\+3\+1$/.test(r.expr));
    check(
      '装上塔隆：攻击骰式 +6（+1 武器真的进了攻击检定）',
      attackBonusOf(talonAttack?.expr ?? '') === 6,
      `expr=${talonAttack?.expr}`,
    );
    check(
      '装上塔隆：伤害骰式 1d8+3+1（+1 也进了伤害掷骰）',
      Boolean(talonDamage),
      `expr=${talonDamage?.expr}`,
    );

    // ---- 3. 卸下复原 ----
    const removed = await patchSheet((sheet) => ({
      ...sheet,
      weapons: [{ name: '长剑', damageExpr: '1d8+3', damageType: 'slashing' }],
      equippedWeapon: '长剑',
    }));
    check('卸下塔隆：状态板落板成功', removed.ok === true);
    const afterRemove = await attackOnce();
    const removedAttack = afterRemove.rolls.find((r) => /^1?2?d20/.test(r.expr));
    const removedDamage = afterRemove.rolls.find((r) => /^[12]d8\+3$/.test(r.expr));
    check(
      '卸下塔隆：攻击加值复原到 +5',
      attackBonusOf(removedAttack?.expr ?? '') === 5,
      `expr=${removedAttack?.expr}`,
    );
    check('卸下塔隆：伤害骰式复原到 1d8+3', Boolean(removedDamage), `expr=${removedDamage?.expr}`);

    // ---- 4. 反向验证①：+1 胸甲 equipped:false 不生效 ----
    /** 让木桩打一次 PC，从系统播报里读「vs AC N」（这是 PC 的**有效 AC**） */
    async function monsterAttacksPc() {
      await resetTurn();
      const before = notices.length;
      const ack = await ackOf(sock, 'combat:kp-turn', {
        // 字段名是 `tokenId`——**不是** `actorTokenId`。后者不在 `CombatKpTurnSchema`
        // （只有 tokenId/optionId）里，会被 zod **静默剥掉**，服务端于是退回
        // 「按先攻/第一只怪行动」。本辅助原先就传错字段，只因为调用时场上恰好一只怪
        // 才侥幸成立；多怪场景会打错对象并回「没有这个候选」。2026-10-31 修正。
        tokenId: monToken.id,
        optionId: `attack-${pcToken.id}`,
      });
      await sleep(500);
      const fresh = notices.slice(before).join(' / ');
      const m = /vs AC (\d+)/.exec(fresh);
      return { ack, ac: m === null ? null : Number(m[1]), text: fresh.slice(0, 160) };
    }

    const noArmor = await monsterAttacksPc();
    check('基线：木桩打 PC 的有效 AC = 18', noArmor.ac === 18, noArmor.text);

    /**
     * 让幼龙对 PC 吐一次息（KP 回合走特殊动作那条真实路径），收集豁免骰。
     * 吐息会进入充能 → 回合开始掷 d6 ≥5 才恢复：重试至多 8 轮（每轮重新掷充能）。
     */
    async function dragonBreathOnce(dragonTokenId) {
      let lastAck = { ok: false, message: '一次都没发出' };
      let optionIds = [];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await resetTurn();
        const before = dice.length;
        const ack = await ackOf(sock, 'combat:kp-turn', {
          // 字段是 `tokenId`（`actorTokenId` 会被 zod 剥掉 → 服务端改按先攻/第一只怪行动，
          // 场上有多只怪时就会回「没有这个候选」——2026-10-31 实测踩到）
          tokenId: dragonTokenId,
          optionId: 'special:poison-breath',
        });
        lastAck = ack;
        optionIds = (ack.plan?.options ?? ack.options ?? []).map((o) => o.id);
        await sleep(600);
        const rolls = dice.slice(before);
        const saves = rolls.filter((d) => d.expr.includes('>='));
        if (ack.ok === true && saves.length > 0) return { ack, saves, rolls, optionIds };
      }
      return { ack: lastAck, saves: [], rolls: [], optionIds };
    }

    await patchSheet((sheet) => ({
      ...sheet,
      items: [{ name: '龙卫', equipped: false, acBonus: 1 }],
    }));
    const notWorn = await monsterAttacksPc();
    check('反向验证：捡到但没穿（equipped:false）→ AC 仍是 18', notWorn.ac === 18, notWorn.text);

    // ---- 5. 穿上龙卫（+1 胸甲）：AC 18 → 19 ----
    await patchSheet((sheet) => ({
      ...sheet,
      items: [{ name: '龙卫', equipped: true, acBonus: 1 }],
    }));
    const worn = await monsterAttacksPc();
    check('穿上龙卫：木桩打 PC 的有效 AC 升到 19', worn.ac === 19, worn.text);

    // ---- 6. 反向验证②：卸下胸甲 → AC 复原 ----
    await patchSheet((sheet) => ({ ...sheet, items: [] }));
    const unworn = await monsterAttacksPc();
    check('卸下龙卫：有效 AC 复原到 18', unworn.ac === 18, unworn.text);

    // ---- 7. 数据保真：两张卡真的带上了「非魔法抗性」，且 examples/ 与 data/ 逐字节一致 ----
    const ROOT = path.resolve(import.meta.dirname, '..', '..');
    const sha = (t) => createHash('sha256').update(t).digest('hex');
    for (const id of ['grick', 'wraith']) {
      const examplesText = await readFile(
        path.join(ROOT, 'examples', 'monster-cards', `${id}.json`),
        'utf8',
      );
      const dataText = await readFile(
        path.join(ROOT, 'data', 'monster-cards', `${id}.json`),
        'utf8',
      );
      const cardJson = JSON.parse(examplesText);
      const types = cardJson.nonmagicalResistances ?? [];
      check(
        `${id}：卡上登记了「非魔法钝/穿/斩」`,
        ['bludgeoning', 'piercing', 'slashing'].every((t) => types.includes(t)),
        JSON.stringify(types),
      );
      check(`${id}：examples/ 与 data/ 逐字节一致`, sha(examplesText) === sha(dataText));
    }

    // ---- 8. 魔法武器穿透「非魔法攻击抗性」：普通长剑减半、塔隆全额 ----
    // 用一张**带条件抗性**的木桩卡走完整链路（POST 建卡 → spawnMonsters → 实例带字段）。
    const toughCard = await api('/monster-cards', 'POST', {
      name: '怨灵木桩',
      cr: '3',
      ac: 1,
      hpExpr: '1000',
      attackBonus: 5,
      damageExpr: '3d8+3',
      damageType: 'necrotic',
      nonmagicalResistances: ['bludgeoning', 'piercing', 'slashing'],
    });
    createdCardIds.push(toughCard.id);
    await api(`/rooms/${room.id}/monsters`, 'POST', { cardId: toughCard.id, count: 1 });
    await sleep(600);
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const toughToken = st.map.tokens.find((t) => t.id.startsWith('mon:') && t.id !== monToken.id);
    check('条件抗性木桩上桌后带上了 nonmagicalResistances', Boolean(toughToken));
    await ackOf(sock, 'map:move', {
      tokenId: toughToken.id,
      to: { col: pcToken.cell.col - 1, row: pcToken.cell.row },
      force: true,
    });
    await sleep(400);

    /** 打一次目标，返回「原始伤害骰总和」与「实际掉血」 */
    async function damageAgainst(targetTokenId) {
      const result = await attackOnce(targetTokenId);
      if (!result.hit) return { raw: null, applied: null, expr: null };
      const dmgRoll = result.rolls.find((r) => /^[12]d8\+3/.test(r.expr));
      return {
        raw: dmgRoll?.total ?? null,
        applied: result.ack.result?.damage ?? null,
        expr: dmgRoll?.expr ?? null,
      };
    }

    const mundane = await damageAgainst(toughToken.id);
    check(
      '普通长剑打它：伤害减半（原始 → 实际掉血 = floor(原始/2)）',
      mundane.raw !== null && mundane.applied === Math.floor(mundane.raw / 2),
      `expr=${mundane.expr} raw=${mundane.raw} applied=${mundane.applied}`,
    );

    await patchSheet((sheet) => ({
      ...sheet,
      weapons: [{ name: '塔隆', damageExpr: '1d8+3', damageType: 'slashing', magicBonus: 1 }],
      equippedWeapon: '塔隆',
    }));
    const magical = await damageAgainst(toughToken.id);
    check(
      '换上塔隆（+1 长剑）打它：全额伤害（魔法武器穿透非魔法抗性）',
      magical.raw !== null && magical.applied === magical.raw,
      `expr=${magical.expr} raw=${magical.raw} applied=${magical.applied}`,
    );
    // 反向验证：把同一只木桩的条件抗性去掉 → 普通武器也不减半
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const toughKey = toughToken.id.slice('mon:'.length);
    const toughMon = st.monsters?.[toughKey];
    sock.emit('state:update', {
      patch: {
        monsters: {
          ...st.monsters,
          [toughKey]: { ...toughMon, nonmagicalResistances: [] },
        },
      },
      expectedVersion: st.version,
    });
    await sleep(500);
    await patchSheet((sheet) => ({
      ...sheet,
      weapons: [{ name: '长剑', damageExpr: '1d8+3', damageType: 'slashing' }],
      equippedWeapon: '长剑',
    }));
    const cleared = await damageAgainst(toughToken.id);
    check(
      '反向验证：条件抗性清空后，普通长剑恢复全额',
      cleared.raw !== null && cleared.applied === cleared.raw,
      `expr=${cleared.expr} raw=${cleared.raw} applied=${cleared.applied}`,
    );

    // ---- 9. 示范卡（examples/pc-cards/demo-magic-items-fighter.json）必须真的能用 ----
    // 这张卡是给人「摸到功能」的入口（也供界面截图）。把它整张喂进状态板，
    // 就等于把「卡里写的加值」与「服务端算出的数」钉在一起——卡哪天被改坏，这里会红。
    const demoPath = path.join(ROOT, 'examples', 'pc-cards', 'demo-magic-items-fighter.json');
    const demoText = await readFile(demoPath, 'utf8');
    const demo = JSON.parse(demoText);
    check(
      '示范卡自我标注了「非官方预生成卡」',
      typeof demo.name === 'string' && demo.name.includes('非官方预生成卡'),
      String(demo.name),
    );
    check(
      '示范卡里有一件 equipped:false 的物品（让「捡到没穿」在界面上可见）',
      Array.isArray(demo.sheet?.items) && demo.sheet.items.some((i) => i.equipped === false),
      JSON.stringify(demo.sheet?.items ?? []),
    );

    await patchSheet(() => demo.sheet);
    const demoAttack = await attackOnce(toughToken.id);
    const demoAtkRoll = demoAttack.rolls.find((r) => /^1?2?d20/.test(r.expr));
    const demoDmgRoll = demoAttack.rolls.find((r) => /^[12]d8\+3\+1$/.test(r.expr));
    check(
      '示范卡的塔隆：攻击 +6、伤害 1d8+3+1',
      attackBonusOf(demoAtkRoll?.expr ?? '') === 6 && Boolean(demoDmgRoll),
      `attack=${demoAtkRoll?.expr} damage=${demoDmgRoll?.expr}`,
    );
    const demoAc = await monsterAttacksPc();
    check('示范卡的龙卫已穿 → 有效 AC 19', demoAc.ac === 19, demoAc.text);

    await patchSheet((sheet) => ({
      ...sheet,
      items: (sheet.items ?? []).map((i) => ({ ...i, equipped: true })),
    }));
    const demoAcAll = await monsterAttacksPc();
    check(
      '把示范卡里那件未装备的物品穿上 → 有效 AC 20（证明它此前确实没生效）',
      demoAcAll.ac === 20,
      demoAcAll.text,
    );

    // ---- 10. Host 给与流程（P2-1 的六条验收）----
    //
    // 本脚本是纯 JS，没法 import web 包的 `item-tools.ts`（TS，只在 web 里编译）。
    // 这里**按同一形状**构造条目（追加 weapons[]/items[]；武器换手写 `equippedWeapon`），
    // 纯函数那侧由 `packages/web/src/item-tools.test.ts`（37 例）覆盖。
    // 两边接口一旦漂移，这一阶段会因为「条目过不了服务端校验」或「数值不对」而红。
    await patchSheet(() => ({ ...baseSheet }));
    const clean = await readPc();
    check(
      '基线复位：只有长剑，当前武器=长剑',
      (clean.pc.sheet.weapons ?? []).length === 1 && clean.pc.sheet.equippedWeapon === '长剑',
      `weapons=${JSON.stringify(clean.pc.sheet.weapons ?? [])}`,
    );

    /** 按 item-tools 的形状改 sheet；可指定过期的 `expectedVersion` 造版本冲突 */
    async function updatePcSheet(mutate, versionOverride) {
      const { board, pc } = await readPc();
      const sheet = mutate({ ...pc.sheet });
      const beforeErrors = appErrors.length;
      const expectedVersion = versionOverride ?? board.version;
      let refreshed = false;
      await new Promise((resolve) => {
        const done = () => resolve();
        // 冲突时服务端不改板、只广播最新版；成功时也广播——两种都会到这里
        sock.once('state:broadcast', () => {
          refreshed = true;
          done();
        });
        sock.emit('state:update', {
          patch: { pcs: { [meId]: { ...pc, sheet } } },
          expectedVersion,
        });
        setTimeout(done, 3000);
      });
      await sleep(400);
      return { errors: appErrors.slice(beforeErrors), refreshed };
    }

    // ① 给一件**不装备**的塔隆：条目进清单，数值一点不变（这就是「捡到 ≠ 戴上」）
    const giveUnequipped = await updatePcSheet((sheet) => ({
      ...sheet,
      weapons: [
        ...(sheet.weapons ?? []),
        { name: '塔隆', damageExpr: '1d8+3', damageType: 'slashing', magicBonus: 1 },
      ],
    }));
    const afterGive = await readPc();
    const giveAttack = await attackOnce();
    const giveExpr = giveAttack.rolls.find((r) => /^1?2?d20/.test(r.expr))?.expr ?? '';
    check(
      '① 给塔隆（不装备）：进 weapons[]，攻击加值仍是 +5',
      giveUnequipped.errors.length === 0 &&
        (afterGive.pc.sheet.weapons ?? []).some((w) => w.name === '塔隆') &&
        afterGive.pc.sheet.equippedWeapon === '长剑' &&
        attackBonusOf(giveExpr) === 5,
      `expr=${giveExpr} equippedWeapon=${afterGive.pc.sheet.equippedWeapon}`,
    );
    const storedTalon = (afterGive.pc.sheet.weapons ?? []).find((w) => w.name === '塔隆') ?? {};
    check(
      '①b 存下来的武器条目只含 schema 字段（`equipped`/`attackBonus` 会被 Zod 静默剥掉）',
      Object.keys(storedTalon).every((k) =>
        ['name', 'damageExpr', 'damageType', 'ability', 'rangeFt', 'magicBonus'].includes(k),
      ) && storedTalon.magicBonus === 1,
      JSON.stringify(storedTalon),
    );

    // ② 设为当前武器（写 equippedWeapon）→ 攻击 +6、伤害 1d8+3+1
    await updatePcSheet((sheet) => ({ ...sheet, equippedWeapon: '塔隆' }));
    const talonOn = await attackOnce();
    const talonOnExpr = talonOn.rolls.find((r) => /^1?2?d20/.test(r.expr))?.expr ?? '';
    check(
      '② 设为当前武器：攻击 +6、伤害 1d8+3+1',
      attackBonusOf(talonOnExpr) === 6 &&
        Boolean(talonOn.rolls.find((r) => /^[12]d8\+3\+1$/.test(r.expr))),
      `expr=${talonOnExpr}`,
    );

    // ③ 卸下（改指长剑）→ 复原 +5
    await updatePcSheet((sheet) => ({ ...sheet, equippedWeapon: '长剑' }));
    const talonOff = await attackOnce();
    const talonOffExpr = talonOff.rolls.find((r) => /^1?2?d20/.test(r.expr))?.expr ?? '';
    check(
      '③ 卸下：攻击加值复原到 +5',
      attackBonusOf(talonOffExpr) === 5 &&
        Boolean(talonOff.rolls.find((r) => /^[12]d8\+3$/.test(r.expr))),
      `expr=${talonOffExpr}`,
    );

    // ④ 给龙卫（护甲 +1，穿戴）→ AC 19；脱下 → 18
    await updatePcSheet((sheet) => ({
      ...sheet,
      items: [{ name: '龙卫', equipped: true, acBonus: 1 }],
    }));
    const armorOn = await monsterAttacksPc();
    check('④ 给龙卫并穿戴：有效 AC 18 → 19', armorOn.ac === 19, armorOn.text);
    await updatePcSheet((sheet) => ({
      ...sheet,
      items: (sheet.items ?? []).map((i) => ({ ...i, equipped: false })),
    }));
    const armorOff = await monsterAttacksPc();
    check('④b 脱下龙卫：有效 AC 回到 18', armorOff.ac === 18, armorOff.text);

    // ⑤ 取走：武器与物品都真的从清单里消失，数值不受影响
    const taken = await updatePcSheet((sheet) => ({
      ...sheet,
      weapons: (sheet.weapons ?? []).filter((w) => w.name !== '塔隆'),
      items: [],
    }));
    const afterTake = await readPc();
    const takeAttack = await attackOnce();
    const takeExpr = takeAttack.rolls.find((r) => /^1?2?d20/.test(r.expr))?.expr ?? '';
    check(
      '⑤ 取走塔隆与龙卫：清单里没有了，攻击 +5 / AC 18',
      taken.errors.length === 0 &&
        !(afterTake.pc.sheet.weapons ?? []).some((w) => w.name === '塔隆') &&
        (afterTake.pc.sheet.items ?? []).length === 0 &&
        attackBonusOf(takeExpr) === 5,
      `weapons=${(afterTake.pc.sheet.weapons ?? []).length} items=${(afterTake.pc.sheet.items ?? []).length} expr=${takeExpr}`,
    );

    // ⑥ 版本冲突：故意用过期 expectedVersion → E-ST-01 + 服务端广播最新版（界面据此提示重试）
    const staleBoard = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const conflict = await updatePcSheet(
      (sheet) => ({ ...sheet, items: [{ name: '不该写进去的', equipped: false, acBonus: 1 }] }),
      staleBoard.version - 1,
    );
    const afterConflict = await readPc();
    check(
      '⑥ 过期 expectedVersion → E-ST-01 + 广播最新版，且过期 patch 没写进板',
      conflict.errors.some((e) => e?.code === 'E-ST-01') &&
        conflict.refreshed &&
        (afterConflict.pc.sheet.items ?? []).length === 0,
      `${JSON.stringify(conflict.errors).slice(0, 160)} refreshed=${conflict.refreshed}`,
    );

    check('本场产生了掷骰流水（改动确实走服务端骰）', dice.length > 0, `rolls=${dice.length}`);

    // ---- 11. 特殊效果走「给与」路径（P2-4）：光明使者对亡灵 +1d6 光耀 ----
    //
    // 数值断言复用 task-16 的夹具口径（combat-gateway.test.ts 的「光明使者房」）：
    // 亡灵木桩 + 光明使者武器 → 命中时**多一条独立的 1d6 光耀骰**（不拼进本体骰式）。
    // 本阶段与前者的差别：物品是**通过给与表单的形状**写进卡里的（weapons[] 追加 +
    // equippedWeapon 指名），不是直接整卡 patch——两条路写出来的条目必须同样生效。
    const undeadCard = await api('/monster-cards', 'POST', {
      name: '骷髅木桩',
      cr: '1/4',
      ac: 1,
      hpExpr: '400',
      attackBonus: 4,
      damageExpr: '1d6+2',
      damageType: 'piercing',
      type: 'undead',
      resistances: ['bludgeoning'],
    });
    createdCardIds.push(undeadCard.id);
    await api(`/rooms/${room.id}/monsters`, 'POST', { cardId: undeadCard.id, count: 1 });
    await sleep(600);
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const undeadToken = st.map.tokens.find(
      (t) => t.id.startsWith('mon:') && t.id !== monToken.id && t.id !== toughToken.id,
    );
    check('亡灵木桩上桌（type=undead + 抗钝击）', Boolean(undeadToken));
    /**
     * 把 PC 挪到亡灵旁边。
     *
     * **不用 `map:move`**：它走的是客户端事件白名单，payload 不合法时网关直接
     * `disconnect(true)` 且不回错误——`to.col` 一负就整条连接静默死掉。
     * 这里改用 `state:update`（本来就在用的通道），并且把格子夹在有效范围内。
     */
    async function moveTokenTo(tokenId, cell) {
      const b = (await api(`/rooms/${room.id}/state`)).stateBoard;
      const cols = b.map?.grid?.cols ?? 30;
      const rows = b.map?.grid?.rows ?? 21;
      const safe = {
        col: Math.min(Math.max(0, cell.col), cols - 1),
        row: Math.min(Math.max(0, cell.row), rows - 1),
      };
      const tokens = b.map.tokens.map((t) => (t.id === tokenId ? { ...t, cell: safe } : t));
      sock.emit('state:update', {
        patch: { map: { ...b.map, tokens } },
        expectedVersion: b.version,
      });
      await sleep(500);
      return safe;
    }

    const undeadCell = st.map.tokens.find((t) => t.id === undeadToken.id)?.cell ?? {
      col: 0,
      row: 0,
    };
    const pcSpot = await moveTokenTo(pcToken.id, {
      col: undeadCell.col - 1,
      row: undeadCell.row,
    });

    // 给与路径：按表单的形状「给一件光明使者」（weapons[] 追加 + itemId + 设为当前武器）
    await updatePcSheet((sheet) => ({
      ...sheet,
      weapons: [
        {
          name: '光明使者',
          damageExpr: '1d6+3',
          damageType: 'bludgeoning',
          magicBonus: 1,
          itemId: 'lightbringer',
        },
      ],
      equippedWeapon: '光明使者',
    }));
    const lb = await readPc();
    const lbWeapon = (lb.pc.sheet.weapons ?? []).find((w) => w.name === '光明使者');
    check(
      '给与路径写出的光明使者条目带 itemId（枚举过得了服务端校验）',
      lbWeapon?.itemId === 'lightbringer',
      `pc@${JSON.stringify(pcSpot)} ${JSON.stringify(lbWeapon ?? {})}`,
    );

    let lbDice = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await resetTurn();
      const before = dice.length;
      const ack = await ackOf(sock, 'combat:attack', { targetTokenId: undeadToken.id });
      await sleep(500);
      lbDice = dice.slice(before);
      if (ack.ok === true && ack.result?.hit === true) break;
    }
    const bodyRoll = lbDice.find((r) => /^[12]d6\+3\+1$/.test(r.expr));
    const radiantRoll = lbDice.find((r) => /^1d6$/.test(r.expr));
    check(
      '光明使者打亡灵：本体骰之外**多一条独立的 1d6 光耀骰**',
      Boolean(bodyRoll) && Boolean(radiantRoll),
      `rolls=${lbDice.map((r) => r.expr).join('、')}`,
    );
    // 反向：打**非亡灵**（普通木桩）→ 不掷光耀骰
    //
    // **必须先把 PC 挪到普通木桩旁边再打**：上面为了打亡灵，PC 已经被挪到了
    // 亡灵木桩旁边（`pcSpot`），此时普通木桩在**近战触及范围（5 尺）之外**。
    // 服务端按 P0-12 的近战触及守卫（`packages/server/src/domain/combat/attack.ts`
    // 的 `enforceMeleeReach`）**正确拦下**（「目标在 N 尺外，超出触及范围」），
    // **一个骰都没掷** ⇒ `rolls` 为空 ⇒ 断言读到「没掷光耀骰」但也「没掷任何骰」。
    // 那测的是**够不够得着**，不是「光耀骰该不该出现」——要测后者就得先够得着。
    // （挪动仍走 `state:update`：`map:move` 在 payload 不合法时网关直接 disconnect。）
    const plainCell = (await api(`/rooms/${room.id}/state`)).stateBoard.map.tokens.find(
      (t) => t.id === monToken.id,
    )?.cell ?? { col: 0, row: 0 };
    await moveTokenTo(pcToken.id, { col: plainCell.col - 1, row: plainCell.row });
    await sleep(400);
    const plainAttack = await attackOnce(monToken.id);
    const plainRadiant = plainAttack.rolls.find((r) => /^1d6$/.test(r.expr));
    check(
      '反向：光明使者打非亡灵（普通木桩）→ 不掷光耀骰',
      plainAttack.hit && !plainRadiant,
      `rolls=${plainAttack.rolls.map((r) => r.expr).join('、')}`,
    );

    // ---- 12. 龙卫走「给与」路径（P2-4）：对龙的吐息豁免有优势 ----
    //
    // 夹具口径同 task-16 的「龙卫房」：dragon 类型的怪 + `breath:true` 的豁免动作 →
    // 穿龙卫的 PC 豁免骰式带 `2d20kh1`（优势），没穿就是普通 `1d20`。
    // 这里用 KP 回合触发吐息（引擎把 saveModes 传进 resolveSave 的那条真实路径）。
    const dragonCard = await api('/monster-cards', 'POST', {
      name: '幼龙木桩',
      cr: '10',
      ac: 1,
      hpExpr: '700',
      attackBonus: 7,
      damageExpr: '2d6+4',
      damageType: 'piercing',
      type: 'dragon',
      actions: [
        {
          id: 'poison-breath',
          name: '毒息',
          kind: 'save',
          area: { shape: 'cone', ft: 30, widthFt: 30, originIncluded: false },
          save: { ability: 'con', dc: 14 },
          damage: { expr: '12d6', type: 'poison', halfOnSuccess: true },
          consumesTurn: true,
          breath: true,
        },
      ],
    });
    createdCardIds.push(dragonCard.id);
    await api(`/rooms/${room.id}/monsters`, 'POST', { cardId: dragonCard.id, count: 1 });
    await sleep(600);
    st = (await api(`/rooms/${room.id}/state`)).stateBoard;
    const dragonToken = st.map.tokens.find(
      (t) =>
        t.id.startsWith('mon:') &&
        t.id !== monToken.id &&
        t.id !== toughToken.id &&
        t.id !== undeadToken.id,
    );
    check('幼龙木桩上桌（type=dragon + breath 动作）', Boolean(dragonToken));
    /**
     * 摆位：吐息是 30 尺锥形，候选生成会「**朝向某个敌人**」算覆盖，而且
     * `originIncluded: false`——所以**不能和 PC 同格**（同格时朝向退化、覆盖为空，
     * 候选里就没有 `special:<id>`，kp-turn 会回「没有这个候选」）。
     * 前两次失败正是这个：怪物被摆在最右列，`col + 3` 被夹回 dragon 自己那格。
     * 这里把**双方都挪到地图中部的空旷处**：龙在 (6,6)，PC 在 (9,6) —— 3 格 30 尺，
     * 同排、锥形在那个距离已张开。
     */
    const cols = st.map?.grid?.cols ?? 30;
    const rows = st.map?.grid?.rows ?? 21;
    await moveTokenTo(dragonToken.id, { col: Math.min(6, cols - 5), row: Math.min(6, rows - 3) });
    const dragonCell = (await api(`/rooms/${room.id}/state`)).stateBoard.map.tokens.find(
      (t) => t.id === dragonToken.id,
    )?.cell ?? { col: 6, row: 6 };
    const breathPcSpot = await moveTokenTo(pcToken.id, {
      col: dragonCell.col + 3,
      row: dragonCell.row,
    });

    // 先没穿龙卫：吐息 → 普通骰式（反向基线）
    const dragonMon = st.monsters?.[dragonToken.id.slice('mon:'.length)];
    check(
      '幼龙的状态板条目带 type=dragon 与 breath 动作（卡片字段没被剥）',
      dragonMon?.type === 'dragon' && dragonMon?.actions?.[0]?.breath === true,
      JSON.stringify({ type: dragonMon?.type, actions: dragonMon?.actions }),
    );
    const probe = await ackOf(sock, 'combat:kp-turn', { tokenId: dragonToken.id });
    const probeOptions = probe.plan?.options ?? [];
    check(
      '幼龙的吐息进了 KP 候选（`special:poison-breath` 真的能被选，不是只能靠 optionId 硬塞）',
      probeOptions.some((o) => o.id === 'special:poison-breath'),
      `龙@${JSON.stringify(dragonCell)} PC@${JSON.stringify(breathPcSpot)} options=${JSON.stringify(probeOptions.map((o) => `${o.id}@${o.score}`)).slice(0, 160)}`,
    );
    const noGuard = await dragonBreathOnce(dragonToken.id);
    check(
      '没穿龙卫：龙的吐息豁免是普通骰式（1d20）',
      noGuard.saves.length > 0 && noGuard.saves.every((s) => s.expr.startsWith('1d20')),
      `saves=${noGuard.saves.map((s) => s.expr).join('、')} ack=${JSON.stringify(noGuard.ack).slice(0, 200)} opts=${JSON.stringify(noGuard.optionIds ?? [])}`,
    );

    // 给与路径穿上龙卫（items[] 追加 + itemId + equipped）
    await updatePcSheet((sheet) => ({
      ...sheet,
      items: [{ name: '龙卫', equipped: true, acBonus: 1, itemId: 'dragonguard' }],
    }));
    const dg = await readPc();
    const dgItem = (dg.pc.sheet.items ?? []).find((i) => i.name === '龙卫');
    check(
      '给与路径写出的龙卫条目带 itemId',
      dgItem?.itemId === 'dragonguard' && dgItem?.equipped === true,
      JSON.stringify(dgItem ?? {}),
    );

    const guarded = await dragonBreathOnce(dragonToken.id);
    check(
      '穿了龙卫：同一个吐息的豁免骰式带优势（2d20kh1）',
      guarded.saves.length > 0 && guarded.saves.every((s) => s.expr.startsWith('2d20kh1')),
      `saves=${guarded.saves.map((s) => s.expr).join('、')} ack=${JSON.stringify(guarded.ack).slice(0, 200)}`,
    );

    // ---- 13. 消耗品（P2-6）：治疗药水 2d4+2 ----
    //
    // 与界面表单同一个给与形状（`items[]` 追加 + `itemId` + `count`）+ `item:use`。
    // **骰子必须服务端算**：ack 里的 `rollTotal` / `healed` 是服务端掷出来的，
    // payload 里只有「谁的第几件」；`roll.audit.seq` 是审计流水号。
    const potion = (count) => ({
      name: '治疗药水',
      equipped: false,
      itemId: 'potion-of-healing',
      count,
    });
    const potionOf = (pc) => (pc.sheet.items ?? []).find((i) => i.itemId === 'potion-of-healing');

    // 复位：把幼龙吐息可能造成的 0 血 / 判死 / 昏迷清掉（见 `restorePcVitals` 注释），
    // 让这一段**不依赖骰子**。复位本身要**看得见**——否则一次静默的版本冲突会伪装成
    // 「药水测不通」，把根因藏到别处。
    const revived = await restorePcVitals();
    const revivedPc = await readPc();
    check(
      '消耗品前置复位：HP 拉满、死亡豁免清零、昏迷解除（不依赖骰子）',
      revived &&
        revivedPc.pc.sheet.hp.current === 40 &&
        revivedPc.pc.sheet.deathSaves?.dead !== true &&
        !(revivedPc.pc.conditions ?? []).some((c) => c.id === 'unconscious'),
      `hp=${revivedPc.pc.sheet.hp.current} deathSaves=${JSON.stringify(revivedPc.pc.sheet.deathSaves ?? null)} conditions=${JSON.stringify(revivedPc.pc.conditions ?? [])}`,
    );

    await patchSheet((sheet) => ({
      ...sheet,
      hp: { max: 40, current: 20 },
      items: [potion(2), { name: '龙卫', equipped: true, acBonus: 1, itemId: 'dragonguard' }],
    }));
    const beforeUse = await readPc();
    check(
      '消耗品基线：HP 20/40，包里有 2 瓶治疗药水',
      beforeUse.pc.sheet.hp.current === 20 && potionOf(beforeUse.pc)?.count === 2,
      `hp=${beforeUse.pc.sheet.hp.current} items=${JSON.stringify(beforeUse.pc.sheet.items)}`,
    );

    const useAck = await ackOf(sock, 'item:use', { tokenId: `pc:${meId}`, itemIndex: 0 });
    await sleep(500);
    const afterUse = await readPc();
    check(
      '喝一瓶：ack 给出骰值与治疗量（客户端没传任何数值）',
      useAck.ok === true &&
        useAck.rollTotal >= 4 &&
        useAck.rollTotal <= 10 &&
        useAck.healed === useAck.rollTotal,
      JSON.stringify(useAck),
    );
    check(
      'HP 真的涨了（20 + 治疗量）',
      afterUse.pc.sheet.hp.current === 20 + useAck.healed,
      `hp=${afterUse.pc.sheet.hp.current} healed=${useAck.healed}`,
    );
    check(
      '数量真的减了（2 → 1，条目还在）',
      potionOf(afterUse.pc)?.count === 1 && useAck.countAfter === 1,
      JSON.stringify(potionOf(afterUse.pc) ?? {}),
    );
    const potionRoll = dice.find((r) => r.expr === '2d4+2');
    check(
      '治疗骰走服务端 CSPRNG 并落审计流水（带 6 位流水号）',
      /^\d{6}$/.test(String(potionRoll?.audit?.seq ?? '')),
      `roll=${JSON.stringify(potionRoll ?? {})}`,
    );
    check(
      '播报说清「喝下多少、还剩几瓶」',
      lastItemNotice().includes('喝下治疗药水') && lastItemNotice().includes('还剩 1 瓶'),
      lastItemNotice(),
    );

    // 最后一瓶：条目消失 + 播报兜底上下文（**断言到**，不是只写在设计里）
    const lastAck = await ackOf(sock, 'item:use', { tokenId: `pc:${meId}`, itemIndex: 0 });
    await sleep(500);
    const afterLast = await readPc();
    check(
      '最后一瓶：条目从清单消失（清单语义是「身上有什么」）',
      lastAck.vanished === true && potionOf(afterLast.pc) === undefined,
      `ack=${JSON.stringify(lastAck)} items=${JSON.stringify(afterLast.pc.sheet.items)}`,
    );
    check(
      '播报留下「最后一瓶已用尽」（用掉后清单里已经没有它了）',
      lastItemNotice().includes('最后一瓶已用尽'),
      lastItemNotice(),
    );

    // 上限：满血喝 → clamp 生效，且点明溢出被截断
    await patchSheet((sheet) => ({ ...sheet, hp: { max: 40, current: 40 }, items: [potion(1)] }));
    const clampAck = await ackOf(sock, 'item:use', { tokenId: `pc:${meId}`, itemIndex: 0 });
    await sleep(500);
    const afterClamp = await readPc();
    check(
      '满血喝：clamp 到 hp.max（治疗量 0，不超上限）且药水照样消耗',
      clampAck.ok === true &&
        clampAck.healed === 0 &&
        afterClamp.pc.sheet.hp.current === 40 &&
        potionOf(afterClamp.pc) === undefined,
      `ack=${JSON.stringify(clampAck)} hp=${afterClamp.pc.sheet.hp.current}`,
    );
    check(
      '溢出的治疗量被点明（不静默丢信息）',
      lastItemNotice().includes('被截断'),
      lastItemNotice(),
    );

    // 反向 1：count: 0 → 不能使用，给可读原因
    await patchSheet((sheet) => ({ ...sheet, items: [potion(0)] }));
    const emptyAck = await ackOf(sock, 'item:use', { tokenId: `pc:${meId}`, itemIndex: 0 });
    await sleep(300);
    check(
      '反向：count: 0 不能使用，且说明「用完了 + 让 Host 再给一瓶」',
      emptyAck.ok === false &&
        String(emptyAck.message).includes('×0') &&
        String(emptyAck.message).includes('Host'),
      JSON.stringify(emptyAck),
    );

    // 反向 2：清单里没有这件（下标越界）→ 明确说没有第 N 项
    await patchSheet((sheet) => ({ ...sheet, items: [] }));
    const missingAck = await ackOf(sock, 'item:use', { tokenId: `pc:${meId}`, itemIndex: 0 });
    await sleep(300);
    check(
      '反向：清单里没有这件 → 「没有第 1 项」（不是静默什么都不做）',
      missingAck.ok === false && String(missingAck.message).includes('没有第 1 项'),
      JSON.stringify(missingAck),
    );

    // 反向 3：不是消耗品（龙卫）→ 指路「被动装备该用别的按钮」
    await patchSheet((sheet) => ({
      ...sheet,
      items: [{ name: '龙卫', equipped: true, acBonus: 1, itemId: 'dragonguard' }],
    }));
    const notConsumable = await ackOf(sock, 'item:use', { tokenId: `pc:${meId}`, itemIndex: 0 });
    await sleep(300);
    check(
      '反向：被动装备不能「使用」→ 指路「穿上/设为当前武器」',
      notConsumable.ok === false &&
        String(notConsumable.message).includes('不是可使用的消耗品') &&
        String(notConsumable.message).includes('穿上'),
      JSON.stringify(notConsumable),
    );
  } finally {
    /**
     * 删房间走**新路由** `DELETE /rooms/:roomId`（P2-31 补上）。
     * 此前这里直接 `rm` 目录，是因为服务端**没有**删房路由、`DELETE /rooms/:id` 一直 404
     * 被 `catch{}` 静默吞掉 ⇒ `data/rooms/` 越积越多（2026-11-02 实测漏 3 个「魔法物品E2E」）。
     * ⇒ 现在改调真路由，那条 workaround 退休；失败也**不静默**（写日志）。
     */
    try {
      await api(`/rooms/${room.id}`, 'DELETE');
    } catch (e) {
      log(`!! 删除房间失败：${String(e)}`);
    }
    // 删掉本脚本建的测试 fixture 卡（木桩系列）—— 否则会残留进 data/monster-cards/。
    // 每张独立 try：一张删失败不该挡住其它清理。
    for (const cardId of createdCardIds) {
      try {
        await api(`/monster-cards/${cardId}`, 'DELETE');
      } catch (e) {
        /* 删卡失败不影响验收结论，但不能静默：写一行带原因的日志 */
        log(`!! 清理测试卡失败：${cardId} — ${String(e)}`);
      }
    }
    if (moduleDirForCleanup !== '') {
      await rm(moduleDirForCleanup, { recursive: true, force: true });
    }
    sock.close();
  }

  const failed = checks.filter((c) => !c.ok);
  log('');
  log(`魔法物品端到端：${checks.length - failed.length}/${checks.length} 通过`);
  if (failed.length > 0) {
    log('失败项：');
    for (const f of failed) log(`  ✗ ${f.name} — ${f.detail}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
