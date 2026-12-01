<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { readAdminToken } from '../admin-token';
import { useSessionStore } from '../stores/session';
import {
  attackCandidates,
  attackRejectMessage,
  castCandidates,
  castCounts,
  cellFromPoint,
  cellStyle,
  COVER_OPTIONS,
  distanceList,
  formatAttackResult,
  gridBackground,
  mapImageUrl,
  mapVisibleToPlayer,
  movePreview,
  toggleDifficultCell,
  tokenViews,
  visibleHazardCells,
  withTokenCover,
} from '../battlemap';
import { canDragToken, dragCellAt, dragGhostStyle, exceededDragThreshold } from '../battlemap-drag';
import { gameMapAssetsOf, parseManifest } from '../module-gallery';
import {
  castAllowsDowned,
  castNeedsTokenTarget,
  castTargetSideOf,
  type ActionKind,
  type CastTargetSide,
  type Cell,
  type CombatSurpriseSide,
  type CoverKind,
  type Spell,
} from '@behindveil/shared';
import {
  actionButtons,
  deathSaveSummary,
  formatCombatEnd,
  formatInitiativeEntries,
  INCAPACITATED_HINT,
  isIncapacitated,
  SURPRISE_OPTIONS,
  turnStatusRows,
} from '../combat-tools';
import {
  availableSlotLevels,
  buildCastRequest,
  castTargetHintOf,
  fetchSpellLibrary,
  formatCastResult,
  spellOptionsFor,
} from '../spell-tools';
import {
  buildAddMonstersPayload,
  clampMonsterCount,
  clearMonsters,
  fetchMonsterCards,
  filterMonsterCards,
  formatSpawnResult,
  hpLabel,
  monsterCardRows,
  monsterRosterRows,
  placeMonsters,
  type MonsterCardRow,
} from '../monster-tools';
import { opportunityPreviewEntries, opportunityPreviewText } from '../opportunity-preview';

/**
 * 战术地图面板（M17）。
 *
 * 交互只有三种，刻意保持朴素：
 * 1. 点自己的棋子选中它（显示到其它人的距离）；
 * 2. 点空格移动（服务端校验出界/占位/移动预算）；
 * 3. Host 额外能建图、揭示/隐藏陷阱。
 *
 * 不做：拖拽动画、寻路高亮、视线遮挡。地图是**静态底图 + 方格 + 棋子**，
 * 位置与距离的最终裁决在服务端（见 ADR-2026-10-28）。
 */

const store = useSessionStore();

const selected = ref<string | null>(null);
const error = ref('');
const creating = ref(false);
const assetOptions = ref<Array<{ label: string; path: string }>>([]);
const chosenAsset = ref('');
/** 模组自带地图预设（有的话优先用，省得手录格数） */
const presets = ref<Array<{ id: string; name: string; cols: number; rows: number; hint?: string }>>(
  [],
);
const chosenPreset = ref('');
/** 标记模式：none=正常操作；hazard/poi=点格子录入 */
const markMode = ref<'none' | 'hazard' | 'poi'>('none');
/** 困难地形编辑模式（Host）：开启后点格子切换该格是否为困难地形 */
const terrainMode = ref(false);
const markName = ref('');
const markDc = ref(13);
/** 撤离：本次移动不触发借机攻击 */
const disengage = ref(false);
/**
 * 借机攻击预告（E6）：玩家鼠标停在某个格子上时，告诉他「这一步会被谁咬」。
 *
 * ⚠️ **只是预告，不阻止移动** —— 服务端 `handleMapMove` 照常结算借机攻击。
 * 在这里拦会改变规则语义（5e 里借机攻击由攻击者与规则决定，不是界面否决权）。
 *
 * 空串 = 这一步不触发借机攻击 ⇒ 界面不显示任何东西（别用「无」占位）。
 */
const opportunityHint = ref('');
/** 拖拽状态：按下→移动→抬起 */
const drag = ref<{
  tokenId: string;
  start: { x: number; y: number };
  current: { x: number; y: number };
  active: boolean;
} | null>(null);
const stageRef = ref<HTMLElement | null>(null);
/** 切图目标：'preset:<id>' 或 'library:<id>' */
const switchTarget = ref('');
/** KP 战斗回合：选中的怪物与最近一次决策结果 */
const combatActor = ref('');
const combatPlan = ref<{
  actorTokenId: string;
  option: { id: string; label: string; rationale: string; score: number; risk?: string };
  options: Array<{ id: string; label: string; rationale: string; score: number; risk?: string }>;
} | null>(null);
const cols = ref(12);
const rows = ref(8);
const mapName = ref('遭遇战');

// `canHost` 而不是 `role === 'host'`：副 Host 服务端本就放行（放怪/清场/休息/KP 回合…），
// 前端只认 role 会让副 KP「服务端能做、界面什么都看不到」（M25 / P2-3）
const isHost = computed(() => store.canHost);
const map = computed(() => store.stateBoard?.map);
const visible = computed(() => mapVisibleToPlayer(map.value ?? undefined, isHost.value));
const imgUrl = computed(() => (map.value ? mapImageUrl(map.value) : null));
const grid = computed(() => map.value?.grid ?? { cols: 12, rows: 8, ftPerCell: 5 });

const tokens = computed(() =>
  map.value ? tokenViews(map.value, store.stateBoard as never, store.memberId ?? '') : [],
);
const hazards = computed(() => (map.value ? visibleHazardCells(map.value, isHost.value) : []));
const pois = computed(() => map.value?.pois ?? []);

/** 选中棋子（默认选自己的） */
watch(
  tokens,
  (list) => {
    if (selected.value !== null) return;
    const mine = list.find((t) => t.mine);
    if (mine) selected.value = mine.id;
  },
  { immediate: true },
);

const distances = computed(() => {
  if (!map.value || selected.value === null) return [];
  const names: Record<string, string> = {};
  for (const t of tokens.value) names[t.id] = t.label;
  return distanceList(map.value, selected.value, names);
});

/**
 * 算「这一步会触发谁的借机攻击」（E6）。
 *
 * 判定与服务端 `opportunityAttackers` **同口径**（`opportunity-preview.ts` 的模块注释
 * 逐条列了对应关系；跨包一致性由 `00.development/m25/probe-opportunity-parity.mjs` 实测核对）。
 *
 * ⚠️ **PC 作为攻击者时前端不编数值**（服务端那套武器口径在 server 包内，shared 引不到）——
 * 宁可不显示数值，也不要显示和服务端不一样的数值。
 */
function opportunityHintFor(
  from: { col: number; row: number },
  to: { col: number; row: number },
): string {
  const current = map.value;
  const moverId = selected.value;
  if (current === undefined || moverId === null) return '';
  const board = store.stateBoard;
  const monsters = board?.monsters as
    | Record<
        string,
        { name?: string; attackBonus?: number; damageExpr?: string; hp?: { current: number } }
      >
    | undefined;
  const pcs = board?.pcs as Record<string, { hp?: { current: number } }> | undefined;
  const entries = opportunityPreviewEntries({
    map: current,
    ...(monsters !== undefined ? { monsters } : {}),
    ...(pcs !== undefined ? { pcs } : {}),
    moverId,
    from,
    to,
    ...disengageExempt(moverId),
    // 失能者用不了反应 ⇒ 借机攻击轮不到它出手（服务端 `spendTokenReaction` 拒绝失能者）
    ...(moverIncapacitated(moverId) ? { moverIncapacitated: true } : {}),
  });
  return opportunityPreviewText(entries, isDisengageExempt(moverId));
}

/**
 * 移动者是否**失能**（麻痹/震慑/石化/昏迷）。
 *
 * 与服务端 `spendTokenReaction` 的失能判定同一口径（`effects.incapacitated`）：
 * 失能者**用不了反应** ⇒ 借机攻击轮不到它出手，服务端在结算时会跳过。
 * ⇒ 前端不再预告（预告一件不会发生的事比不预告更糟）。
 *
 * 状态来源与服务端口径一致（`condition-source.ts` 的 `conditionsOf`）：
 * PC 的状态在状态板 `board.pcs[key].conditions`，怪物的状态在地图令牌 `token.conditions`。
 */
function moverIncapacitated(moverId: string): boolean {
  if (moverId === selected.value) return selectedIncapacitated.value;
  const raw = map.value?.tokens.find((t) => t.id === moverId);
  if (raw === undefined) return false;
  if (raw.id.startsWith('pc:')) {
    return isIncapacitated(store.stateBoard?.pcs?.[raw.id.slice('pc:'.length)]?.conditions ?? []);
  }
  return isIncapacitated(raw.conditions ?? []);
}

/**
 * 这次移动**是不是真的免借机**（与服务端 `handleMapMove` 同一口径）。
 *
 * 服务端的豁免条件是 `slotDisengage || (isHost && data.disengage === true)`：
 * - **花过撤离动作**（令牌 `slots.disengaged`）⇒ 免借机，**谁移动都免**；
 * - 客户端勾的「撤离」复选框 ⇒ **只有 Host 临场豁免时**才认（普通玩家勾了也不免）。
 *
 * ⚠️ **不能只看那个复选框**：普通玩家勾了它，服务端照常结算借机攻击，
 * 而界面若说「不会触发」就是**假承诺** ⇒ 界面必须按同一口径算。
 */
function isDisengageExempt(moverId: string): boolean {
  const slots = map.value?.tokens.find((t) => t.id === moverId)?.slots;
  if (slots?.disengaged === true) return true;
  // 复选框的声明只有 Host 说了才算（服务端 `declaredDisengage` 那一支）
  return isHost.value && disengage.value;
}

/** 免借机时把豁免标志传进预览模块（与服务端 `opportunityAttackers` 同一入口） */
function disengageExempt(moverId: string): { disengage?: true } {
  return isDisengageExempt(moverId) ? { disengage: true } : {};
}

/**
 * 鼠标在地图上移动（E6）：实时算「这一步会触发谁的借机攻击」。
 *
 * 与 `onCellClick` 用**同一套换算**（`cellFromPoint`）——两处各写一遍坐标换算，
 * 正是本仓注释里点名的「最容易出错又最难肉眼发现」的地方（点一下差一格）。
 */
function onStageMouseMove(ev: MouseEvent): void {
  const el = ev.currentTarget as HTMLElement | null;
  if (el === null || map.value === undefined) return;
  const rect = el.getBoundingClientRect();
  const cell = cellFromPoint(
    { x: ev.clientX - rect.left, y: ev.clientY - rect.top },
    { width: rect.width, height: rect.height },
    map.value.grid,
  );
  if (cell === null) {
    opportunityHint.value = '';
    return;
  }
  const moverId = selected.value;
  if (moverId === null) {
    opportunityHint.value = '';
    return;
  }
  const me = tokens.value.find((t) => t.id === moverId);
  if (me === undefined) {
    opportunityHint.value = '';
    return;
  }
  opportunityHint.value = opportunityHintFor(me.cell, cell);
}

/** 点击地图格子：移动选中的己方棋子，或选中点到的棋子 */
function onCellClick(ev: MouseEvent): void {
  const el = ev.currentTarget as HTMLElement | null;
  if (el === null || map.value === undefined) return;
  const rect = el.getBoundingClientRect();
  const cell = cellFromPoint(
    { x: ev.clientX - rect.left, y: ev.clientY - rect.top },
    { width: rect.width, height: rect.height },
    map.value.grid,
  );
  if (cell === null) return;
  // 困难地形模式（Host）：点哪里就切换那一格，不移动也不选棋子
  if (terrainMode.value && isHost.value) {
    toggleTerrainAt(cell);
    return;
  }
  // 标记模式：Host 点哪里就在哪里加陷阱/地点
  if (markMode.value !== 'none' && isHost.value) {
    addMarkAt(cell);
    return;
  }
  const occupant = tokens.value.find(
    (t) =>
      cell.col >= t.cell.col &&
      cell.col < t.cell.col + t.size &&
      cell.row >= t.cell.row &&
      cell.row < t.cell.row + t.size,
  );
  if (occupant !== undefined) {
    selected.value = occupant.id;
    return;
  }
  const target = selected.value;
  if (target === null) return;
  const me = tokens.value.find((t) => t.id === target);
  if (me === undefined) return;
  if (!me.mine && !isHost.value) {
    error.value = '只能移动自己的棋子';
    return;
  }
  const preview = movePreview(me.cell, cell, map.value.grid, 30);
  if (!preview.ok && !isHost.value) {
    error.value = `${preview.ft} 尺超出本回合剩余移动，换个近一点的格子`;
    return;
  }
  // 借机攻击预告（E6）：移动**之前**告诉玩家这一步会触发谁。
  // ⚠️ 只是预告，不阻止移动（服务端照常结算）。
  opportunityHint.value = opportunityHintFor(me.cell, cell);
  error.value = '';
  store.moveToken(
    {
      tokenId: target,
      to: cell,
      ...(isHost.value ? { force: true } : {}),
      ...(disengage.value ? { disengage: true } : {}),
    },
    (resp) => {
      if (resp?.ok === false) error.value = resp.message ?? '移动被拒绝';
    },
  );
}

/** 载入当前模组的地图素材（Host 建图时选底图） */
async function loadAssets(): Promise<void> {
  // 预设在建图前就要拿到，所以模组 id 走 public 接口（地图还不存在时也有）
  let moduleId = map.value?.moduleId;
  if (moduleId === undefined) {
    // roomId 尚空时不能拼 URL：刷新瞬间 `restoreSeat()` 还没跑完，`onMounted`
    // 已经先执行了 → 会打出 `GET /rooms/undefined` 的 404（实测刷新一次刷 5 条
    // console 报错，且让真正的「房间不存在」难以分辨）。2026-10-31 试跑发现。
    if (store.roomId === '') return;
    try {
      const res = await fetch('/rooms/' + encodeURIComponent(store.roomId) + '/public');
      if (res.ok) {
        const data = (await res.json()) as { moduleRef?: string | null };
        moduleId = data.moduleRef ?? undefined;
      }
    } catch {
      return;
    }
  }
  if (moduleId === undefined) return;
  try {
    const res = await fetch('/modules/' + encodeURIComponent(moduleId) + '/battlemaps');
    if (res.ok) {
      const data = (await res.json()) as {
        maps?: Array<{ id: string; name: string; cols: number; rows: number; hint?: string }>;
      };
      presets.value = data.maps ?? [];
      if (presets.value.length > 0 && chosenPreset.value === '') {
        chosenPreset.value = presets.value[0]!.id;
      }
    }
  } catch {
    // 没预置不影响手动建图
  }
  try {
    // M25 修复：`GET /modules/:id/assets` 返回的是 `{ groups }`，不是 `{ assets }`。
    // 此前这里读 `data.assets`，永远是 undefined → 底图选项一直为空，
    // 「选一张底图建图」这条路其实从来没通过。改用与图册同一套解析（parseManifest）。
    const res = await fetch(`/modules/${encodeURIComponent(moduleId)}/assets`);
    if (!res.ok) return;
    const raw: unknown = await res.json().catch(() => null);
    const manifest = parseManifest(raw);
    const maps = gameMapAssetsOf(moduleId, manifest);
    // 默认给玩家版（无剧透）；Host 想看 DM 版可在下拉里切
    const opts: Array<{ label: string; path: string }> = [];
    for (const item of maps) {
      const path = item.playerUrl ?? item.dmUrl;
      if (path === null) continue;
      opts.push({ label: item.title, path });
    }
    assetOptions.value = opts;
    if (chosenAsset.value === '' && opts[0] !== undefined) chosenAsset.value = opts[0].path;
  } catch {
    // 素材清单取不到就不提供建图表单（不阻塞地图查看）
  }
}

onMounted(() => {
  void loadAssets();
});

function createMap(): void {
  creating.value = true;
  error.value = '';
  const done = (resp: { ok?: boolean; message?: string } | undefined): void => {
    creating.value = false;
    if (resp?.ok === false) error.value = resp.message ?? '建图失败';
  };
  if (chosenPreset.value !== '') {
    // 预设建图：格数与底图都来自模组，Host 不用手录
    store.createMap({ presetId: chosenPreset.value }, done);
    return;
  }
  if (chosenAsset.value === '') {
    creating.value = false;
    error.value = '先选一张底图或一个预设';
    return;
  }
  store.createMap(
    {
      name: mapName.value,
      asset: chosenAsset.value,
      cols: cols.value,
      rows: rows.value,
    },
    done,
  );
}

/** 点格子加标记（陷阱/地点） */
function addMarkAt(cell: { col: number; row: number }): void {
  const name = markName.value.trim();
  if (name === '') {
    error.value = '先填标记名称';
    return;
  }
  error.value = '';
  store.addMapMark(
    {
      kind: markMode.value === 'hazard' ? 'hazard' : 'poi',
      name,
      cell,
      ...(markMode.value === 'hazard'
        ? { dc: markDc.value, saveAbility: 'dex' as const, damageExpr: '1d6' }
        : {}),
    },
    (resp) => {
      if (resp?.ok === false) {
        error.value = resp.message ?? '添加失败';
        return;
      }
      markName.value = '';
    },
  );
}

function toggleReveal(id: string, revealed: boolean): void {
  store.revealHazard(id, !revealed);
}

// ---- 掩体与困难地形（T-M23-06b）----
// 两个字段服务端真的在读（planAttack 吃 cover、moveToken 按进入困难地形格计费），
// 界面此前无法设置，实战里永远是 undefined。这里只构造 patch.map，
// 变换本身在 battlemap.ts 的纯函数里（返回新 map，不改本地缓存）。

/** 困难地形格列表（老存档没有该字段时为空数组，界面不渲染标记） */
const difficultCells = computed(() => map.value?.difficultCells ?? []);

/** 选中令牌的掩体档位（缺省 = 无掩体） */
const selectedCover = computed<CoverKind>(() => selectedRaw.value?.cover ?? 'none');

/** 改选中令牌的掩体：整表替换语义，走既有乐观锁 state:update */
function setSelectedCover(value: string): void {
  const current = map.value;
  const raw = selectedRaw.value;
  if (current === undefined || raw === null) return;
  const next = withTokenCover(current, raw.id, value as CoverKind);
  if (next === current) return; // 没变化就不发（令牌找不到）
  error.value = '';
  store.updateState({ map: next });
}

/** 切换某格是否为困难地形（Host）：同样整表替换 */
function toggleTerrainAt(cell: Cell): void {
  const current = map.value;
  if (current === undefined) return;
  error.value = '';
  store.updateState({ map: toggleDifficultCell(current, cell) });
}

// ---- 遭遇开始/结束与掷先攻（M23，含突袭标记 T-M23-02）----
// 全部 Host 动作；开始/结束/掷骰都由服务端裁决，这里只发意图、把回包排版。

/** 突袭档位（同时喂给 combat:start 与 combat:roll-initiative，口径不分叉） */
const combatSurprise = ref<CombatSurpriseSide>('none');
const combatBusy = ref(false);
/** 开始遭遇的结果行 */
const startLine = ref('');
/** 结束遭遇的结果行（含失败原因，如还有活怪） */
const endLine = ref('');
/** 先攻名单多行文本（服务端已降序，原样展示供 Host 抄进看板） */
const initiativeText = ref('');
const initiativeCopied = ref(false);

function doStartCombat(): void {
  combatBusy.value = true;
  startLine.value = '';
  store.startCombat(combatSurprise.value, (resp) => {
    combatBusy.value = false;
    if (resp?.ok === false) {
      error.value = resp.message ?? '开始遭遇失败';
      return;
    }
    error.value = '';
    startLine.value = '遭遇已开始（移动账已重置）。';
  });
}

function doRollInitiative(): void {
  combatBusy.value = true;
  initiativeText.value = '';
  initiativeCopied.value = false;
  store.rollInitiative(combatSurprise.value, (resp) => {
    combatBusy.value = false;
    initiativeText.value =
      resp?.ok === false
        ? (resp.message ?? '掷先攻失败')
        : formatInitiativeEntries(resp?.entries ?? []);
  });
}

function doEndCombat(): void {
  combatBusy.value = true;
  endLine.value = '';
  store.endCombat(true, (resp) => {
    combatBusy.value = false;
    endLine.value = formatCombatEnd(resp);
    if (resp?.ok === false) error.value = resp.message ?? '结束遭遇失败';
  });
}

/**
 * 复制先攻名单（Host 拿去粘贴进看板；看板写入只有 Host 能做）。
 *
 * 「已复制」不做定时回退：看板红线禁止白名单文件里出现定时器
 * （`tests/architecture/initiative-redline.test.ts` 的单一异步向量禁令），
 * 而一个只为改文案的 1.6 秒定时器无法与该红线区分开，不值得为它开例外。
 * 状态在下一次掷骰时随 `initiativeText` 一起重置。
 */
async function copyInitiative(): Promise<void> {
  if (initiativeText.value === '') return;
  try {
    await navigator.clipboard.writeText(initiativeText.value);
    initiativeCopied.value = true;
  } catch {
    initiativeCopied.value = false;
  }
}

/** 舞台矩形（换算像素用） */
function stageRect(): { width: number; height: number } {
  const el = stageRef.value;
  if (el === null) return { width: 0, height: 0 };
  const r = el.getBoundingClientRect();
  return { width: r.width, height: r.height };
}

/** 按下棋子：记下起点，准备拖拽 */
function onTokenPointerDown(ev: PointerEvent, tokenId: string, mine: boolean): void {
  if (markMode.value !== 'none' || terrainMode.value) return; // 编辑模式下点格子改地图，不拖棋子
  if (!canDragToken({ mine }, isHost.value)) return;
  const target = ev.currentTarget as HTMLElement | null;
  target?.setPointerCapture?.(ev.pointerId);
  drag.value = {
    tokenId,
    start: { x: ev.clientX, y: ev.clientY },
    current: { x: ev.clientX, y: ev.clientY },
    active: false,
  };
}

/** 拖动中：更新位置；超过阈值才算真拖拽 */
function onTokenPointerMove(ev: PointerEvent): void {
  const d = drag.value;
  if (d === null) return;
  const current = { x: ev.clientX, y: ev.clientY };
  drag.value = {
    ...d,
    current,
    active: d.active || exceededDragThreshold(d.start, current),
  };
}

/** 抬起：真拖拽则移动棋子，否则当作点击选中 */
function onTokenPointerUp(ev: PointerEvent): void {
  const d = drag.value;
  drag.value = null;
  if (d === null) return;
  if (!d.active) {
    selected.value = d.tokenId;
    return;
  }
  const el = stageRef.value;
  if (el === null || map.value === undefined) return;
  const r = el.getBoundingClientRect();
  const token = tokens.value.find((t) => t.id === d.tokenId);
  if (token === undefined) return;
  const cell = dragCellAt(
    { x: ev.clientX - r.left, y: ev.clientY - r.top },
    stageRect(),
    map.value.grid,
    token.size,
  );
  if (cell === null) return;
  if (cell.col === token.cell.col && cell.row === token.cell.row) return;
  selected.value = d.tokenId;
  error.value = '';
  store.moveToken(
    {
      tokenId: d.tokenId,
      to: cell,
      ...(isHost.value ? { force: true } : {}),
      ...(disengage.value ? { disengage: true } : {}),
    },
    (resp) => {
      if (resp?.ok === false) error.value = resp.message ?? '移动被拒绝';
    },
  );
}

/** 拖影样式（拖动中跟随指针，坐标相对舞台） */
const ghost = computed(() => {
  const d = drag.value;
  if (d === null || !d.active) return null;
  const el = stageRef.value;
  if (el === null) return null;
  const box = el.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;
  return dragGhostStyle(
    { x: d.current.x - box.left, y: d.current.y - box.top },
    { width: box.width, height: box.height },
  );
});

/** 会话地图库（切图时归档的历史地图，带标记） */
const mapLibrary = computed(() => store.stateBoard?.mapLibrary ?? []);

/** 场上活着的怪物（KP 回合的可选行动者） */
const aliveMonsters = computed(() => tokens.value.filter((t) => !t.isPc && !t.down));

/** 当前 KP 回合的行动者（未选则取第一只活怪）——与 `runCombatTurn` 的取用口径一致 */
const combatActorId = computed(() =>
  combatActor.value !== '' ? combatActor.value : (aliveMonsters.value[0]?.id ?? ''),
);

/**
 * 该行动者「正在充能」的特殊动作（M25 / P1-1）。
 *
 * 为什么界面必须显示：充能中的动作**不会**出现在候选列表里（服务端不生成用不了的招），
 * 不显示的话 Host 只会觉得「毒息怎么没了」。这里把规则也写出来——掷 d6、达到门槛才恢复。
 */
const rechargingActions = computed<string[]>(() => {
  const id = combatActorId.value;
  if (!id.startsWith('mon:')) return [];
  const monster = store.stateBoard?.monsters?.[id.slice('mon:'.length)];
  if (monster === undefined) return [];
  const spent = monster.rechargeSpent ?? [];
  const rows: string[] = [];
  for (const action of monster.actions ?? []) {
    if (action.recharge === undefined || !spent.includes(action.id)) continue;
    rows.push(`${action.name}（回合开始掷 d6，≥${action.recharge.min} 恢复）`);
  }
  return rows;
});

// ---- 战斗操作（M19 续作）：动作槽 / 死亡豁免 / 协助急救 ----
// 面板只发意图与渲染读数，能不能做、扣哪个槽、掷什么骰全由服务端裁决。

/** 选中令牌的渲染视图与原始状态（视图给标签与血量，原始给资源槽与状态） */
const selectedView = computed(() => tokens.value.find((t) => t.id === selected.value) ?? null);
const selectedRaw = computed(() => map.value?.tokens.find((t) => t.id === selected.value) ?? null);

/** 选中令牌的回合资源槽（地图 v3 起才带；旧图缺省 = 未追踪） */
const selectedSlots = computed(() => selectedRaw.value?.slots);

/** 选中令牌的状态：PC 取状态板 conditions，怪物取令牌自带 conditions */
const selectedConditions = computed(() => {
  const raw = selectedRaw.value;
  if (raw === null) return [];
  if (raw.id.startsWith('pc:')) {
    return store.stateBoard?.pcs?.[raw.id.slice('pc:'.length)]?.conditions ?? [];
  }
  return raw.conditions ?? [];
});

const selectedIncapacitated = computed(() => isIncapacitated(selectedConditions.value));
const selectedIsMine = computed(() => selectedView.value?.mine === true);
const selectedIsDownPc = computed(
  () => selectedView.value?.isPc === true && selectedView.value?.down === true,
);

/** 本回合动作按钮与资源读数（失能时全部灰掉，统一由 combat-tools 给原因） */
const selectedActionButtons = computed(() =>
  actionButtons(selectedSlots.value, { incapacitated: selectedIncapacitated.value }),
);
const selectedTurnRows = computed(() => turnStatusRows(selectedSlots.value));
const selectedActionHint = computed(() => (selectedIncapacitated.value ? INCAPACITATED_HINT : ''));

/** 选中 PC 的死亡豁免读数（非 5e 卡或还没有记录时为 null，界面不显示该段） */
const selectedDeathSaves = computed(() => {
  const raw = selectedRaw.value;
  if (raw === null || !raw.id.startsWith('pc:')) return null;
  return deathSaveSummary(store.stateBoard?.pcs?.[raw.id.slice('pc:'.length)]?.sheet);
});

/** 我自己的 PC：即使没选中它，也能直接掷自己的死亡豁免 */
const myPc = computed(() => tokens.value.find((t) => t.mine && t.isPc) ?? null);
const myPcDown = computed(() => myPc.value?.down === true);

// ---- 攻击（T-M23-06a）：选目标 → combat:attack ----
// 客户端**只声明打谁**：攻击加值、目标 AC、掩体、状态、距离与伤害全由服务端算，
// 掷骰与落血也在服务端。面板这边只做「谁可选」与「结果怎么读」。

/** 选中的自己棋子可攻击的目标（敌对 + 未倒下，按距离升序） */
const attackTargets = computed(() => {
  if (!selectedIsMine.value || selected.value === null) return [];
  const ftPerCell = grid.value.ftPerCell;
  return attackCandidates(tokens.value, selected.value, ftPerCell);
});

/** 目标下拉的选中项；默认取最近的一个敌方 */
const attackTarget = ref('');
watch(
  attackTargets,
  (list) => {
    if (list.length === 0) {
      attackTarget.value = '';
      return;
    }
    if (list.some((c) => c.id === attackTarget.value)) return;
    attackTarget.value = list[0]?.id ?? '';
  },
  { immediate: true },
);

/** 攻击进行中（防连点；服务端串行，但界面别一次发两次） */
const attacking = ref(false);
/** 最近一次攻击结果的一行中文（来自 formatAttackResult，不做任何规则计算） */
const attackLine = ref('');

function doAttack(): void {
  const target = attackTarget.value;
  if (target === '') return;
  error.value = '';
  attackLine.value = '';
  attacking.value = true;
  store.attack(target, undefined, (resp) => {
    attacking.value = false;
    if (resp?.ok === false) {
      // 动作已用这类拒绝，要把「该改什么」说清楚（指向右侧攻击面板 + 说明是标准动作）
      const readable = attackRejectMessage(resp.message ?? '攻击失败', {
        hasAttackTargets: attackTargets.value.length > 0,
      });
      error.value = readable;
      // 同时显示在攻击按钮下面：玩家此刻的注意力在这里，别只让他在面板顶部找原因
      attackLine.value = readable;
      return;
    }
    attackLine.value = formatAttackResult(resp);
  });
}

/** 选中角色是否可以掷死亡豁免：0 血、未稳定未死亡，且是自己或 Host */
const canRollSelectedDeathSave = computed(
  () =>
    selectedIsDownPc.value &&
    selectedDeathSaves.value !== null &&
    !selectedDeathSaves.value.dead &&
    !selectedDeathSaves.value.stable &&
    (selectedIsMine.value || isHost.value),
);

/** 选中角色是否可以协助急救：0 血且未死亡 */
const canStabilizeSelected = computed(
  () => selectedIsDownPc.value && selectedDeathSaves.value?.dead !== true,
);

function runAction(kind: ActionKind): void {
  const raw = selectedRaw.value;
  if (raw === null) return;
  error.value = '';
  store.useAction(raw.id, kind, (resp) => {
    if (resp?.ok === false) error.value = resp.message ?? '动作执行失败';
  });
}

function rollDeathSaveFor(tokenId: string): void {
  error.value = '';
  store.rollDeathSave(tokenId, (resp) => {
    if (resp?.ok === false) error.value = resp.message ?? '死亡豁免失败';
  });
}

function stabilizeToken(tokenId: string): void {
  error.value = '';
  store.stabilize(tokenId, (resp) => {
    if (resp?.ok === false) error.value = resp.message ?? '协助急救失败';
  });
}

function rollSelectedDeathSave(): void {
  const raw = selectedRaw.value;
  if (raw !== null) rollDeathSaveFor(raw.id);
}

function stabilizeSelectedToken(): void {
  const raw = selectedRaw.value;
  if (raw !== null) stabilizeToken(raw.id);
}

function rollMyDeathSave(): void {
  const pc = myPc.value;
  if (pc !== null) rollDeathSaveFor(pc.id);
}

// ---- 休息（M25 / P0-1）：短休 / 长休，Host 专用 ----
// 客户端**只说「花几颗生命骰」**：骰面（按职业数据定）、CON 调整值、每颗回血量、
// 资源重置、力竭降级、24 小时闸门全在服务端算；面板不做任何规则计算，只排版回包。

/** 短休要花的生命骰颗数（0 = 只刷新短休资源，不花骰） */
const restDice = ref(0);
/** 最近一次休息的结算行（服务端回的可读摘要，如「花费 2 颗生命骰…」） */
const restLine = ref('');
/** 休息结算中（防连点） */
const resting = ref(false);

/**
 * 选中角色的休息读数：只对「5e 角色卡」的令牌显示这一块。
 * 生命骰余量 = 已落板口径（旧存档没落板时按等级推）——前端只做减法，不猜骰面。
 */
const selectedPcRest = computed(() => {
  const raw = selectedRaw.value;
  if (raw === null || !raw.id.startsWith('pc:')) return null;
  const pc = store.stateBoard?.pcs?.[raw.id.slice('pc:'.length)];
  if (pc?.sheet.rulebook !== 'dnd5e') return null;
  const total = Math.max(1, pc.hitDice?.total ?? pc.sheet.level ?? 1);
  const used = Math.min(Math.max(pc.hitDice?.used ?? 0, 0), total);
  const remaining = total - used;
  return {
    /** 可选颗数 0..剩余 */
    spendable: Array.from({ length: remaining + 1 }, (_, i) => i),
    hint: `生命骰剩余 ${remaining} 颗（共 ${total} 颗）；长休 24 小时内只能受益一次`,
  };
});

/** 选中目标变了（或余量被花掉）时，把下拉的颗数收进合法范围 */
watch(selectedPcRest, (info) => {
  const max = info === null ? 0 : info.spendable.length - 1;
  if (restDice.value > max) restDice.value = max;
});

/** 短休：把「花几颗」发出去，回包摘要直接显示（失败也显示原因） */
function doShortRest(): void {
  const raw = selectedRaw.value;
  if (raw === null || selectedPcRest.value === null) return;
  error.value = '';
  restLine.value = '';
  resting.value = true;
  store.shortRest(raw.id, restDice.value, (resp) => {
    resting.value = false;
    restLine.value = resp?.message ?? '';
    if (resp?.ok === false) error.value = resp.message ?? '短休失败';
  });
}

/** 长休：不需要任何参数，24 小时闸门与全部结算都在服务端 */
function doLongRest(): void {
  const raw = selectedRaw.value;
  if (raw === null || selectedPcRest.value === null) return;
  error.value = '';
  restLine.value = '';
  resting.value = true;
  store.longRest(raw.id, (resp) => {
    resting.value = false;
    restLine.value = resp?.message ?? '';
    if (resp?.ok === false) error.value = resp.message ?? '长休失败';
  });
}

// ---- 施法（M24）：选法术 → 选环阶 → 选目标 → combat:cast ----
// 客户端**只声明意图**：施法属性、豁免 DC、伤害骰、范围覆盖了谁、法术位够不够
// 全部由服务端现算。面板这边只做「列出哪些法术」「灰显为什么不可施」「拼请求」。

/** 法术机制库（首次展开施法面板时按需拉取，失败不影响其它功能） */
const spellLibrary = ref<Spell[]>([]);
const spellLibraryError = ref('');
const spellLibraryLoading = ref(false);

/** 施法面板是否展开 */
const castOpen = ref(false);
/** 选中的法术 id */
const castSpellId = ref('');
/** 选中的环阶（升环用；0 表示戏法） */
const castSlotLevel = ref(0);
/** 选中的目标令牌 */
const castTarget = ref('');
/** 施法进行中（防连点） */
const casting = ref(false);
/** 最近一次施法结果 */
const castLine = ref('');

/** 选中棋子的角色卡（施法者本人的法术位与职业都从这里读） */
const casterPc = computed(() => {
  const raw = selectedRaw.value;
  if (raw === null || !raw.id.startsWith('pc:')) return null;
  const key = raw.id.slice('pc:'.length);
  return store.stateBoard?.pcs[key] ?? null;
});

/** 施法者的职业（六职业 id；缺省 undefined = 不是施法者） */
const casterClassId = computed(() => {
  const sheet = casterPc.value?.sheet;
  if (sheet === null || sheet === undefined || sheet.rulebook !== 'dnd5e') return undefined;
  return sheet.classId;
});

/** 这个角色现在能施的法术列表（含置灰原因） */
const castOptions = computed(() => {
  if (casterPc.value === null) return [];
  const sheet = casterPc.value.sheet;
  if (sheet.rulebook !== 'dnd5e') return [];
  const resources = casterPc.value.resources ?? [];
  const slots = selectedRaw.value?.slots;
  return spellOptionsFor({
    spells: spellLibrary.value,
    classId: sheet.classId,
    level: sheet.level ?? 1,
    resources,
    ...(slots !== undefined && slots.spellSlotUsed > 0
      ? { slotUsedThisTurn: slots.spellSlotUsed }
      : {}),
  });
});

/** 只有「可施」的才进下拉——但灰显的仍列出，供玩家看到为什么 */
const castSelectable = computed(() => castOptions.value.filter((o) => o.enabled));

/** 当前选中的法术条目 */
const castSelected = computed(
  () => castOptions.value.find((o) => o.spell.id === castSpellId.value) ?? null,
);

/** 当前法术可选的升环环阶 */
const castLevels = computed(() => {
  const option = castSelected.value;
  if (option === null || casterPc.value === null) return [];
  return availableSlotLevels(option.spell, casterPc.value.resources ?? []);
});

/**
 * 当前法术的**目标侧**（M25 / P1-6）。
 *
 * 判据只有一处：shared 的 `castTargetSideOf`（从 `targeting`/`resolution`/`healing`
 * 推导 + 6 条抽取噪声的显式覆盖）。**web 不另写一套判定**——这是「同一规则两处真源」
 * 的高发区，我们已经在 `itemId` 枚举与守卫切片法上各栽过一次。
 */
const castSide = computed<CastTargetSide>(() => {
  const option = castSelected.value;
  if (option === null) return 'self';
  return castTargetSideOf(option.spell);
});

/** 当前法术是否需要从棋子列表里挑目标（与旧的 `targeting !== 'self'` 同义，收在一处） */
const castNeedsTarget = computed(() => {
  const option = castSelected.value;
  if (option === null) return false;
  return castNeedsTokenTarget(option.spell);
});

/** 这一类目标允不允许选倒下的棋子（治疗/增益要能救人；`animate-dead` 要尸体） */
const castAllowDowned = computed(() => {
  const option = castSelected.value;
  if (option === null) return false;
  return castAllowsDowned(option.spell);
});

/**
 * 可选的施法目标。
 *
 * **不再复用「攻击候选」**（那条只列敌对且未倒下）：增益/治疗法术要列盟友与自己
 * （且要能列倒下的队友），伤害法术仍然只列敌人、不列尸体。
 */
const castTargets = computed(() => {
  if (!castNeedsTarget.value || selected.value === null || castSelected.value === null) return [];
  const side = castSide.value;
  if (side !== 'ally' && side !== 'enemy') return []; // self / object：没有可挑的棋子
  return castCandidates(tokens.value, selected.value, {
    side,
    allowDowned: castAllowDowned.value,
    ftPerCell: grid.value.ftPerCell,
  });
});

/** 施法侧的棋子数量（给「没有可选目标」那句提示用） */
const castSideCounts = computed(() =>
  selected.value === null
    ? { allyTotal: 0, enemyTotal: 0, enemyAlive: 0 }
    : castCounts(tokens.value, selected.value),
);

/**
 * 「一个可用目标都没有」时施法块自己那句解释——**必须有字**。
 *
 * 旧行为：下拉不渲染 + 按钮禁用 + 页面上没有任何说明（旁边那句「附近没有…」
 * 是攻击块的），玩家只能对着灰按钮猜。
 */
const castTargetHint = computed<string | null>(() => {
  const option = castSelected.value;
  if (option === null) return null;
  return castTargetHintOf({
    spellName: option.spell.name,
    side: castSide.value,
    candidateCount: castTargets.value.length,
    ...castSideCounts.value,
  });
});

watch(castOptions, (list) => {
  const usable = list.filter((o) => o.enabled);
  if (usable.length === 0) {
    castSpellId.value = '';
    return;
  }
  if (usable.some((o) => o.spell.id === castSpellId.value)) return;
  castSpellId.value = usable[0]!.spell.id;
});

watch(castSelected, () => {
  const option = castSelected.value;
  if (option === null) {
    castSlotLevel.value = 0;
    return;
  }
  castSlotLevel.value = option.spell.level === 0 ? 0 : option.spell.level;
});

watch(castTargets, (list) => {
  if (list.length === 0) {
    castTarget.value = '';
    return;
  }
  if (list.some((c) => c.id === castTarget.value)) return;
  castTarget.value = list[0]?.id ?? '';
});

/** 展开施法面板时按需拉法术库（只拉一次；失败给出可读原因） */
async function toggleCastPanel(): Promise<void> {
  castOpen.value = !castOpen.value;
  if (!castOpen.value || spellLibrary.value.length > 0 || spellLibraryLoading.value) return;
  spellLibraryLoading.value = true;
  spellLibraryError.value = '';
  const res = await fetchSpellLibrary({ adminToken: readAdminToken() });
  spellLibraryLoading.value = false;
  if (!res.ok || res.data === undefined) {
    spellLibraryError.value = res.message ?? '法术库拉取失败';
    return;
  }
  spellLibrary.value = res.data.spells;
}

/** 选中的目标格（范围法术的源点用它） */
function selectedTargetCell(): { col: number; row: number } | undefined {
  const id = castTarget.value;
  if (id === '') return undefined;
  const token = tokens.value.find((t) => t.id === id);
  return token === undefined ? undefined : { col: token.cell.col, row: token.cell.row };
}

function doCast(): void {
  const option = castSelected.value;
  if (option === null) return;
  if (castNeedsTarget.value && castTarget.value === '') return;
  error.value = '';
  castLine.value = '';
  casting.value = true;
  const request = buildCastRequest({
    spell: option.spell,
    casterTokenId: selectedRaw.value?.id,
    slotLevel: castSlotLevel.value,
    ...(castTarget.value !== '' ? { targetTokenId: castTarget.value } : {}),
    ...(option.spell.area !== undefined && selectedTargetCell() !== undefined
      ? { originCell: selectedTargetCell() }
      : {}),
  });
  store.cast(request, (resp) => {
    casting.value = false;
    castLine.value = formatCastResult(resp);
    if (resp?.ok === false) error.value = resp.message ?? '施法失败';
  });
}

/** 让 KP 为选中的怪物做一次决策并执行；optionId 用于 Host 改选 */
function runCombatTurn(optionId?: string): void {
  if (!isHost.value) return;
  const tokenId = combatActor.value !== '' ? combatActor.value : aliveMonsters.value[0]?.id;
  if (tokenId === undefined) {
    error.value = '场上没有可行动的怪物';
    return;
  }
  error.value = '';
  store.kpCombatTurn({ tokenId, ...(optionId !== undefined ? { optionId } : {}) }, (resp) => {
    if (resp?.ok === false) {
      error.value = resp.message ?? 'KP 决策失败';
      return;
    }
    if (resp?.plan !== undefined) {
      combatPlan.value = resp.plan;
      combatActor.value = resp.plan.actorTokenId;
    }
  });
}

/** 切换地图（Host）：预设或地图库里的旧图 */
function doSwitchMap(): void {
  if (!isHost.value || switchTarget.value === '') return;
  const [kind, id] = switchTarget.value.split(':');
  if (id === undefined || id === '') return;
  error.value = '';
  store.switchMap(kind === 'preset' ? { presetId: id } : { libraryId: id }, (resp) => {
    if (resp?.ok === false) {
      error.value = resp.message ?? '切换失败';
      return;
    }
    switchTarget.value = '';
  });
}

/** 前往地点（Host）：服务端切场景并记一条事实 */
function travel(poiId: string): void {
  if (!isHost.value) return;
  error.value = '';
  store.travelTo(poiId, (resp) => {
    if (resp?.ok === false) error.value = resp.message ?? '前往失败';
  });
}

// ---- 怪物上桌（Host，P0-3）----
//
// 病史（这块界面为什么存在）：后端三条路由早就齐全——`GET /monster-cards` 列卡、
// `POST /rooms/:roomId/monsters` 放桌、`DELETE` 清场，放桌时 HP 由服务端按卡上的
// `hpExpr` 用 CSPRNG **现掷**；但 `packages/web` 里**零调用**。KP 在界面上没有任何
// 入口，只能绕过界面直接打 HTTP——在真实使用里等于「功能不存在」。
//
// 这里只做三件事：列卡库、发「放哪张卡、放几只」的意图、把回包与错误排版成人话。
// **不做任何规则计算**：血量不由前端产生（请求体里根本没有血量字段），
// 与 `battlemap.ts` 同一口径——界面只声明意图，裁决在服务端。

const monsterCards = ref<MonsterCardRow[]>([]);
/** 卡库是否已拉过：区分「正在拉」与「卡库真的是空的」（后者要给可读提示） */
const monsterCardsLoaded = ref(false);
/** 卡库搜索词（名称 / id / CR 都参与匹配） */
const monsterQuery = ref('');
const monsterCardId = ref('');
const monsterCount = ref(1);
const monsterBusy = ref(false);
/** 放桌结果行（含服务端为每只掷出的 HP） */
const monsterLine = ref('');
const monsterError = ref('');
/** 清场二次确认：第一次点只进入待确认态，第二次才真删（清场不可撤销） */
const monsterClearArmed = ref(false);

const filteredMonsterCards = computed(() =>
  filterMonsterCards(monsterCards.value, monsterQuery.value),
);
const chosenMonsterCard = computed(
  () => monsterCards.value.find((c) => c.id === monsterCardId.value) ?? null,
);
/** 场上怪物清单（带 HP 读数；服务端状态板是唯一数据源） */
const monsterRoster = computed(() =>
  monsterRosterRows(store.stateBoard?.monsters).map((row) => ({ ...row, hpText: hpLabel(row) })),
);

/** 拉卡库（面板挂载时调；401 会翻成「需要管理令牌…」而不是裸状态码） */
async function loadMonsterCards(): Promise<void> {
  monsterError.value = '';
  try {
    const res = await fetchMonsterCards({ adminToken: readAdminToken() });
    if (!res.ok || res.data === undefined) {
      monsterCards.value = [];
      monsterError.value = res.message ?? '怪物卡库拉取失败';
      return;
    }
    monsterCards.value = monsterCardRows(res.data);
    // 选中的卡被筛掉/卡库变了时，回落到第一张，避免下拉/按钮指向不存在的卡
    if (!monsterCards.value.some((c) => c.id === monsterCardId.value)) {
      monsterCardId.value = monsterCards.value[0]?.id ?? '';
    }
  } finally {
    monsterCardsLoaded.value = true;
  }
}

/** 数量输入框失焦时夹回 1–12（服务端 schema 仍会再校验一次） */
function clampCount(): void {
  monsterCount.value = clampMonsterCount(monsterCount.value);
}

/** 放桌：只声明「哪张卡、几只」 */
async function placeSelectedMonsters(): Promise<void> {
  if (monsterBusy.value) return;
  const built = buildAddMonstersPayload(monsterCardId.value, monsterCount.value);
  if (!built.ok) {
    monsterError.value = built.message;
    return;
  }
  monsterBusy.value = true;
  monsterError.value = '';
  monsterLine.value = '';
  const cardName = chosenMonsterCard.value?.name;
  try {
    const res = await placeMonsters(store.roomId, built.payload, { adminToken: readAdminToken() });
    if (!res.ok || res.data === undefined) {
      monsterError.value = res.message ?? '放桌失败';
      return;
    }
    monsterLine.value = formatSpawnResult(res.data.added, cardName);
    // 棋子是服务端顺手摆进地图并写盘的，本地要重新拉一次状态板才看得见
    await store.fetchState();
  } finally {
    monsterBusy.value = false;
  }
}

/** 清场第一步：进入待确认（不直接删） */
function armMonsterClear(): void {
  monsterClearArmed.value = true;
}

/** 清场第二步：真删（移除桌上全部怪物，不可撤销） */
async function confirmMonsterClear(): Promise<void> {
  if (monsterBusy.value) return;
  monsterBusy.value = true;
  monsterError.value = '';
  monsterLine.value = '';
  try {
    const res = await clearMonsters(store.roomId, { adminToken: readAdminToken() });
    if (!res.ok) {
      monsterError.value = res.message ?? '清场失败';
      return;
    }
    monsterLine.value = '已清场：桌上的怪物都移除了。';
    await store.fetchState();
  } finally {
    monsterBusy.value = false;
    monsterClearArmed.value = false;
  }
}

// 单独注册一个 hook（与文件开头的 loadAssets 那个互不干扰），
// 这样本块可以整体追加而不去改既有函数。
onMounted(() => {
  if (isHost.value) void loadMonsterCards();
});
/**
 * 副 Host 的权限**可能晚于挂载**才到（join ack / `room:sync` 授予或撤销，M25 / P2-3）。
 * 只在 `onMounted` 读一次 `isHost` 会留下一个「面板出来了、卡库却是空的」半成品状态
 * ——2026-10-31 真实 UI 试跑实测：阿汀被设为副 Host 后「怪物（Host）」块可见但 0 张卡。
 */
watch(isHost, (now) => {
  if (now) void loadMonsterCards();
});
</script>

<template>
  <section class="bv-map">
    <header class="bv-map__head">
      <h2 class="bv-map__title">战术地图</h2>
      <span v-if="map" class="bv-map__meta">
        {{ map.name }} · {{ grid.cols }}×{{ grid.rows }} 格 · 每格 {{ grid.ftPerCell }} 尺
      </span>
    </header>

    <p v-if="!map" class="bv-map__hint">
      {{
        isHost
          ? '还没有地图。选一张底图与格数即可开始（棋子会自动摆好：PC 在左、怪物在右）。'
          : 'KP 还没有设置地图。战斗时会显示在这里。'
      }}
    </p>

    <!-- Host 建图 -->
    <form v-if="!map && isHost" class="bv-map__form" @submit.prevent="createMap">
      <label v-if="presets.length > 0">
        <span>模组地图</span>
        <select v-model="chosenPreset">
          <option value="">（手动指定底图）</option>
          <option v-for="p in presets" :key="p.id" :value="p.id">
            {{ p.name }} · {{ p.cols }}×{{ p.rows }}
          </option>
        </select>
      </label>
      <label v-if="chosenPreset === ''">
        <span>底图</span>
        <select v-model="chosenAsset">
          <option v-if="assetOptions.length === 0" value="">（当前模组没有可选素材）</option>
          <option v-for="opt in assetOptions" :key="opt.path" :value="opt.path">
            {{ opt.label }}
          </option>
        </select>
      </label>
      <label v-if="chosenPreset === ''"
        ><span>名称</span><input v-model="mapName" type="text"
      /></label>
      <label v-if="chosenPreset === ''">
        <span>列</span><input v-model.number="cols" type="number" min="4" max="80" />
      </label>
      <label v-if="chosenPreset === ''">
        <span>行</span><input v-model.number="rows" type="number" min="4" max="60" />
      </label>
      <button type="submit" :disabled="creating">{{ creating ? '建图中…' : '开始地图' }}</button>
    </form>
    <p v-if="!map && isHost && chosenPreset !== ''" class="bv-map__hint">
      {{ presets.find((p) => p.id === chosenPreset)?.hint ?? '' }}
    </p>

    <p v-if="error !== ''" class="bv-map__error">{{ error }}</p>

    <template v-if="map && visible">
      <!--
        撤离声明（**只给 Host**，2026-11-05）。

        ⚠️ **服务端只认两种免借机**（`handleMapMove`）：
        ① 令牌上**真的花过撤离动作**（走右侧「本回合动作」里的「撤离」按钮，服务端置
           `slots.disengaged`）；② **Host** 在移动时声明 `disengage`（临场豁免）。

        **普通玩家勾这个框，服务端不认** ⇒ 以前给所有人显示，等于给玩家一个**死控件**
        （勾了没任何作用，还可能误以为免借机）。现在**只对 Host 渲染**：
        普通玩家要免借机，就走已经存在的「撤离」动作按钮（那条路服务端认）。
      -->
      <label v-if="isHost" class="bv-map__disengage">
        <input v-model="disengage" type="checkbox" />
        <span>撤离（本次移动不触发借机攻击）</span>
      </label>

      <!-- 借机攻击预告（E6）：只在**真会触发**时出现；空串不渲染（别用「无」占位） -->
      <p v-if="opportunityHint !== ''" class="bv-map__opportunity">{{ opportunityHint }}</p>

      <div class="bv-map__stage-wrap">
        <div
          ref="stageRef"
          class="bv-map__stage"
          :style="{ aspectRatio: `${grid.cols} / ${grid.rows}` }"
          @click="onCellClick"
          @mousemove="onStageMouseMove"
          @mouseleave="opportunityHint = ''"
        >
          <img v-if="imgUrl" class="bv-map__art" :src="imgUrl" alt="地图底图" />
          <div class="bv-map__grid" :style="gridBackground(grid)"></div>

          <!-- 困难地形格（T-M23-06b）：移动进入该格按 2 倍计费，服务端读这个字段 -->
          <div
            v-for="(c, di) in difficultCells"
            :key="'diff-' + di + '-' + c.col + '-' + c.row"
            class="bv-map__difficult"
            :style="cellStyle(c, grid)"
            title="困难地形：进入该格移动消耗 2 倍"
          ></div>

          <!-- 危险格 -->
          <div
            v-for="h in hazards"
            :key="h.id"
            class="bv-map__hazard"
            :class="{ 'bv-map__hazard--spent': h.spent }"
            :style="cellStyle(h.cell, grid)"
            :title="h.name"
          >
            <span>{{ h.spent ? '✕' : '!' }}</span>
          </div>

          <!-- 拖影：拖动中跟随指针，落到哪一格由服务端裁决 -->
          <div
            v-if="ghost"
            class="bv-map__ghost"
            :style="{ left: ghost.left, top: ghost.top }"
          ></div>

          <!-- 地点：Host 点击即「前往」（切场景 + 记事实） -->
          <button
            v-for="poi in pois"
            :key="poi.id"
            type="button"
            class="bv-map__poi"
            :style="cellStyle(poi.cell, grid)"
            :title="poi.hint === undefined ? poi.name : poi.name + '：' + poi.hint"
            :disabled="!isHost"
            @click.stop="travel(poi.id)"
          >
            <span>{{ poi.name }}</span>
          </button>

          <!-- 棋子 -->
          <button
            v-for="t in tokens"
            :key="t.id"
            type="button"
            class="bv-map__token"
            :class="{
              'bv-map__token--pc': t.isPc,
              'bv-map__token--mon': !t.isPc,
              'bv-map__token--selected': selected === t.id,
              'bv-map__token--down': t.down,
              'bv-map__token--draggable': canDragToken(t, isHost),
            }"
            :style="cellStyle(t.cell, grid, t.size)"
            :title="canDragToken(t, isHost) ? t.label + '（可拖动）' : t.label"
            @pointerdown.stop="onTokenPointerDown($event, t.id, t.mine)"
            @pointermove.stop="onTokenPointerMove"
            @pointerup.stop="onTokenPointerUp"
            @click.stop
          >
            <span class="bv-map__token-label">{{ t.label.slice(0, 2) }}</span>
            <span
              v-if="t.hpRatio !== null"
              class="bv-map__hp"
              :style="{ width: `${Math.max(0, t.hpRatio) * 100}%` }"
            ></span>
          </button>
        </div>
      </div>

      <div class="bv-map__side">
        <h3 class="bv-map__sub">距离（自选中棋子）</h3>
        <ul class="bv-map__distances">
          <li v-for="d in distances" :key="d.id">
            <span class="bv-map__dist-ft">{{ d.ft }} 尺</span>
            {{ d.label }} · {{ d.band }}
          </li>
        </ul>
        <p v-if="distances.length === 0" class="bv-map__hint">先点一个棋子。</p>

        <!-- 战斗操作（M19 续作）：选中自己的棋子 → 本回合动作 -->
        <template v-if="selectedView">
          <template v-if="selectedIsMine">
            <h3 class="bv-map__sub">本回合动作 · {{ selectedView.label }}</h3>
            <ul v-if="selectedTurnRows.length > 0" class="bv-map__turns">
              <li v-for="row in selectedTurnRows" :key="row.label">
                <span>{{ row.label }}</span>
                <span :class="row.tone === 'used' ? 'bv-map__turn--used' : 'bv-map__turn--ok'">
                  {{ row.value }}
                </span>
              </li>
            </ul>
            <div class="bv-map__actions">
              <button
                v-for="b in selectedActionButtons"
                :key="b.kind"
                type="button"
                :disabled="!b.enabled"
                :title="b.enabled ? b.effect : b.hint"
                @click="runAction(b.kind)"
              >
                {{ b.label }}
              </button>
            </div>
            <p v-if="selectedActionHint !== ''" class="bv-map__hint">{{ selectedActionHint }}</p>

            <!-- 攻击（T-M23-06a）：只声明打谁，命中/伤害/AC 全由服务端算 -->
            <template v-if="attackTargets.length > 0">
              <h3 class="bv-map__sub">攻击 · {{ selectedView.label }}</h3>
              <div class="bv-map__mark">
                <select v-model="attackTarget" title="攻击目标（按距离由近到远）">
                  <option v-for="c in attackTargets" :key="'atk-' + c.id" :value="c.id">
                    {{ c.label }}（{{ c.ft }} 尺 · {{ c.band }}）
                  </option>
                </select>
                <button
                  type="button"
                  :disabled="attacking || attackTarget === ''"
                  @click="doAttack"
                >
                  {{ attacking ? '结算中…' : '攻击' }}
                </button>
              </div>
              <p v-if="attackLine !== ''" class="bv-map__attack-line">{{ attackLine }}</p>
            </template>
            <p v-else class="bv-map__hint">附近没有可攻击的敌对目标。</p>

            <!-- 施法（M24）：只声明施哪道法术、用几环位、打谁；DC/伤害/范围全由服务端算 -->
            <template v-if="casterPc !== null">
              <h3 class="bv-map__sub">
                施法 · {{ selectedView.label }}
                <button type="button" class="bv-map__inline" @click="toggleCastPanel">
                  {{ castOpen ? '收起' : '展开' }}
                </button>
              </h3>
              <template v-if="castOpen">
                <p v-if="spellLibraryLoading" class="bv-map__hint">法术库加载中…</p>
                <p v-else-if="spellLibraryError !== ''" class="bv-map__hint">
                  {{ spellLibraryError }}
                </p>
                <p v-else-if="castSelectable.length === 0" class="bv-map__hint">
                  这个角色现在没有可施的法术（检查职业、等级与法术位余额）。
                </p>
                <template v-else>
                  <div class="bv-map__mark">
                    <select v-model="castSpellId" title="要施的法术（按环阶升序）">
                      <option
                        v-for="o in castSelectable"
                        :key="'sp-' + o.spell.id"
                        :value="o.spell.id"
                      >
                        {{ o.label }}
                      </option>
                    </select>
                    <select
                      v-if="castLevels.length > 1"
                      v-model.number="castSlotLevel"
                      title="用几环法术位施展（升环会增强效果）"
                    >
                      <option v-for="lv in castLevels" :key="'lv-' + lv.level" :value="lv.level">
                        {{ lv.label }}
                      </option>
                    </select>
                    <!--
                      目标下拉**在无目标时也渲染**（P1-6）：旧代码用
                      `castTargets.length > 0` 把它整个藏起来，于是「需要目标但一个都
                      没有」表现为「按钮灰着 + 一个字都没有」。空列表时给一个占位项，
                      真正的解释在同一行的下面那句 `castTargetHint`。
                    -->
                    <select
                      v-if="castNeedsTarget"
                      v-model="castTarget"
                      title="施法目标（按距离由近到远）"
                    >
                      <option v-if="castTargets.length === 0" value="" disabled>
                        （没有可选目标）
                      </option>
                      <option v-for="c in castTargets" :key="'ct-' + c.id" :value="c.id">
                        {{ c.label }}（{{ c.ft }} 尺）
                      </option>
                    </select>
                    <button
                      type="button"
                      :disabled="casting || (castNeedsTarget && castTarget === '')"
                      :title="castTargetHint ?? ''"
                      @click="doCast"
                    >
                      {{ casting ? '结算中…' : '施法' }}
                    </button>
                  </div>
                  <!-- 没有可选目标时，施法块**自己**说清为什么（不是让玩家对着灰按钮猜） -->
                  <p v-if="castTargetHint !== null" class="bv-map__hint bv-map__hint--warn">
                    {{ castTargetHint }}
                  </p>
                  <p v-if="castSelected?.spell.duration.concentration" class="bv-map__hint">
                    需要专注：开新的专注会打断你原本维持的那一个。
                  </p>
                  <p v-if="castSelected?.spell.area" class="bv-map__hint">
                    范围法术：服务端按效应区域自动算出被波及的目标，你只需选源点目标。
                  </p>
                  <p v-if="castLine !== ''" class="bv-map__attack-line">{{ castLine }}</p>
                </template>
              </template>
            </template>
          </template>

          <!-- 死亡豁免 / 协助急救（0 血角色） -->
          <template v-if="selectedDeathSaves">
            <h3 class="bv-map__sub">死亡豁免 · {{ selectedView.label }}</h3>
            <p class="bv-map__hint">
              成功
              <span class="bv-map__pips">
                <i
                  v-for="(on, i) in selectedDeathSaves.successPips"
                  :key="'s' + i"
                  :class="{ 'bv-map__pip--on': on }"
                ></i>
              </span>
              失败
              <span class="bv-map__pips">
                <i
                  v-for="(on, i) in selectedDeathSaves.failurePips"
                  :key="'f' + i"
                  :class="{ 'bv-map__pip--on': on }"
                ></i>
              </span>
              · {{ selectedDeathSaves.status }}
            </p>
            <div v-if="canRollSelectedDeathSave || canStabilizeSelected" class="bv-map__actions">
              <button v-if="canRollSelectedDeathSave" type="button" @click="rollSelectedDeathSave">
                掷死亡豁免
              </button>
              <button v-if="canStabilizeSelected" type="button" @click="stabilizeSelectedToken">
                协助急救
              </button>
            </div>
          </template>

          <!-- 休息（M25 / P0-1，Host/副 Host）：只对选中的 5e 角色卡显示 -->
          <template v-if="isHost && selectedPcRest">
            <h3 class="bv-map__sub">休息（Host）· {{ selectedView.label }}</h3>
            <div class="bv-map__actions">
              <select v-model.number="restDice" title="本次短休花几颗生命骰（0 = 不花骰只刷资源）">
                <option v-for="n in selectedPcRest.spendable" :key="'hd-' + n" :value="n">
                  花 {{ n }} 颗生命骰
                </option>
              </select>
              <button type="button" :disabled="resting" @click="doShortRest">
                {{ resting ? '结算中…' : '短休' }}
              </button>
              <button type="button" :disabled="resting" @click="doLongRest">长休</button>
            </div>
            <p class="bv-map__hint">{{ selectedPcRest.hint }}</p>
            <p v-if="restLine !== ''" class="bv-map__attack-line">{{ restLine }}</p>
          </template>
        </template>

        <!-- 自己的角色倒下时，不必先选中它也能掷死亡豁免 -->
        <template v-if="myPcDown && myPc">
          <h3 class="bv-map__sub">我的状态</h3>
          <div class="bv-map__actions">
            <button type="button" @click="rollMyDeathSave">掷死亡豁免</button>
          </div>
        </template>

        <template v-if="isHost">
          <h3 class="bv-map__sub">遭遇（Host）</h3>
          <div class="bv-map__mark">
            <select v-model="combatSurprise" title="哪一方被突袭（决定掷先攻时的优劣势）">
              <option v-for="o in SURPRISE_OPTIONS" :key="'sur-' + o.side" :value="o.side">
                {{ o.label }}
              </option>
            </select>
            <button type="button" :disabled="combatBusy" @click="doStartCombat">开始遭遇</button>
            <button type="button" :disabled="combatBusy" @click="doEndCombat">结束遭遇</button>
          </div>
          <div class="bv-map__mark">
            <button type="button" :disabled="combatBusy" @click="doRollInitiative">掷先攻</button>
            <button v-if="initiativeText !== ''" type="button" @click="copyInitiative">
              {{ initiativeCopied ? '已复制' : '复制名单' }}
            </button>
          </div>
          <p v-if="startLine !== ''" class="bv-map__hint">{{ startLine }}</p>
          <p v-if="endLine !== ''" class="bv-map__hint">{{ endLine }}</p>
          <pre v-if="initiativeText !== ''" class="bv-map__initiative">{{ initiativeText }}</pre>
          <p
            v-if="initiativeText === '' && startLine === '' && endLine === ''"
            class="bv-map__hint"
          >
            开始遭遇会重置移动账并记一条事实；掷先攻只掷骰，先攻表要你自己录入（服务端不写看板）。
          </p>
        </template>

        <template v-if="isHost">
          <h3 class="bv-map__sub">KP 战斗回合（Host）</h3>
          <div class="bv-map__mark">
            <select v-model="combatActor">
              <option v-if="aliveMonsters.length === 0" value="">（场上没有活着的怪物）</option>
              <option v-for="m in aliveMonsters" :key="'actor-' + m.id" :value="m.id">
                {{ m.label }}
              </option>
            </select>
            <button type="button" :disabled="aliveMonsters.length === 0" @click="runCombatTurn()">
              让 KP 行动
            </button>
          </div>
          <!-- 充能中的特殊动作不会进候选（服务端不生成用不了的招），所以在这里说明原因 -->
          <p v-if="rechargingActions.length > 0" class="bv-map__hint">
            充能中：{{ rechargingActions.join('、') }}
          </p>
          <template v-if="combatPlan">
            <p class="bv-map__plan-head">
              决策：{{ combatPlan.option.label }}
              <span class="bv-map__plan-score">{{ combatPlan.option.score }} 分</span>
            </p>
            <p class="bv-map__hint">{{ combatPlan.option.rationale }}</p>
            <p v-if="combatPlan.option.risk" class="bv-map__hint">⚠ {{ combatPlan.option.risk }}</p>
            <ul class="bv-map__plans">
              <li v-for="o in combatPlan.options" :key="'plan-' + o.id">
                <span class="bv-map__plan-label">{{ o.label }}</span>
                <span class="bv-map__plan-score">{{ o.score }}</span>
                <button
                  type="button"
                  :disabled="o.id === combatPlan.option.id"
                  @click="runCombatTurn(o.id)"
                >
                  改选
                </button>
              </li>
            </ul>
          </template>
        </template>

        <template v-if="isHost">
          <h3 class="bv-map__sub">切换地图（Host）</h3>
          <div class="bv-map__mark">
            <select v-model="switchTarget">
              <option value="">选择目标地图…</option>
              <optgroup v-if="presets.length > 0" label="模组预设">
                <option v-for="p in presets" :key="'preset-' + p.id" :value="'preset:' + p.id">
                  {{ p.name }}（{{ p.cols }}×{{ p.rows }}）
                </option>
              </optgroup>
              <optgroup v-if="mapLibrary.length > 0" label="本次会话用过的地图">
                <option
                  v-for="m in mapLibrary"
                  :key="'library-' + (m.id ?? m.name)"
                  :value="'library:' + (m.id ?? m.name)"
                >
                  {{ m.name }}{{ m.id === map.id ? '（当前）' : '' }}
                </option>
              </optgroup>
            </select>
            <button type="button" :disabled="switchTarget === ''" @click="doSwitchMap">切换</button>
          </div>
          <p class="bv-map__hint">
            切换时会把当前图（含陷阱/地点标记）存进地图库；切回时标记还在，棋子重新摆位。
          </p>
        </template>

        <!-- 掩体（Host，T-M23-06b）：planAttack 直接读该令牌的 cover -->
        <template v-if="isHost && selectedView">
          <h3 class="bv-map__sub">掩体 · {{ selectedView.label }}</h3>
          <div class="bv-map__mark">
            <select
              :value="selectedCover"
              title="掩体档位（半掩体 +2 AC、四分之三 +5 AC、全掩体不可被直接瞄准）"
              @change="setSelectedCover(($event.target as HTMLSelectElement).value)"
            >
              <option v-for="o in COVER_OPTIONS" :key="'cover-' + o.kind" :value="o.kind">
                {{ o.label }}
              </option>
            </select>
          </div>
          <p class="bv-map__hint">
            改完立即生效：服务端下一次攻击/豁免就会按这个档位算。选「无掩体」即清除。
          </p>
        </template>

        <template v-if="isHost">
          <h3 class="bv-map__sub">添加标记（Host，点地图落点）</h3>
          <div class="bv-map__mark">
            <select v-model="markMode">
              <option value="none">关闭</option>
              <option value="hazard">陷阱</option>
              <option value="poi">地点</option>
            </select>
            <input v-model="markName" type="text" placeholder="名称" />
            <input
              v-if="markMode === 'hazard'"
              v-model.number="markDc"
              type="number"
              min="1"
              max="30"
              title="豁免 DC"
            />
          </div>
          <p v-if="markMode !== 'none'" class="bv-map__hint">
            点地图上的格子即可添加；添加后自动关闭不关闭由你决定。
          </p>
        </template>

        <!-- 困难地形编辑（Host，T-M23-06b）：开启后点格子增删 -->
        <template v-if="isHost">
          <h3 class="bv-map__sub">困难地形（Host）</h3>
          <label class="bv-map__disengage">
            <input v-model="terrainMode" type="checkbox" />
            <span>点格子切换困难地形（已标 {{ difficultCells.length }} 格）</span>
          </label>
          <p v-if="terrainMode" class="bv-map__hint">
            点地图上的格子增删标记；移动进入困难地形格按 2 倍尺数计费。
          </p>
        </template>

        <template v-if="isHost && hazards.length > 0">
          <h3 class="bv-map__sub">陷阱（Host）</h3>
          <ul class="bv-map__hazards">
            <li v-for="h in hazards" :key="h.id">
              <button type="button" @click="toggleReveal(h.id, h.revealed)">
                {{ h.revealed ? '隐藏' : '揭示' }}
              </button>
              {{ h.name }}{{ h.spent ? '（已触发）' : '' }}
            </li>
          </ul>
        </template>
      </div>
    </template>

    <p v-else-if="map && !visible" class="bv-map__hint">KP 暂时关闭了地图。</p>

    <!--
      怪物上桌（Host，P0-3）。刻意放在「地图可见」那个 template **外面**：
      卡库浏览与放桌不依赖地图——没建图时怪物照样进状态板（下面清单能看到 HP），
      棋子则要等地图形建好才由服务端摆上去。放在里面会让没建图的 KP 连卡库都看不到。
    -->
    <template v-if="isHost">
      <h3 class="bv-map__sub">怪物（Host）</h3>

      <div class="bv-map__mark">
        <input
          v-model="monsterQuery"
          type="text"
          class="bv-map__search"
          placeholder="搜索怪物（名称 / CR / id）"
        />
        <button type="button" :disabled="monsterBusy" @click="loadMonsterCards">刷新卡库</button>
      </div>

      <p v-if="monsterError !== ''" class="bv-map__error">{{ monsterError }}</p>
      <p v-if="!monsterCardsLoaded" class="bv-map__hint">正在拉怪物卡库…</p>
      <!-- 拉失败时只说失败原因（上面那条红字），**不要**再说「卡库还没有怪物卡」——
           那句话在 401 / 网络错误时会误导 KP 去翻 data/monster-cards/ 目录 -->
      <p v-else-if="monsterCards.length === 0 && monsterError === ''" class="bv-map__hint">
        卡库还没有怪物卡。把怪物卡 JSON 放进服务端 data/monster-cards/ 后点「刷新卡库」。
      </p>
      <p v-else-if="filteredMonsterCards.length === 0 && monsterError === ''" class="bv-map__hint">
        没有匹配「{{ monsterQuery }}」的怪物卡。
      </p>

      <ul v-else-if="monsterError === ''" class="bv-map__plans bv-map__monster-cards">
        <li v-for="c in filteredMonsterCards" :key="'mcard-' + c.id">
          <button
            type="button"
            class="bv-map__monster-card"
            :class="{ 'is-picked': c.id === monsterCardId }"
            :title="c.id === monsterCardId ? '已选中' : '点一下选中这张卡'"
            @click="monsterCardId = c.id"
          >
            <span class="bv-map__monster-name">{{ c.name }}</span>
            <span class="bv-map__monster-meta bv-map__monster-rest"
              >CR {{ c.cr === '' ? '未标' : c.cr }} · AC {{ c.ac }} · HP {{ c.hpExpr }} · 攻击
              {{ c.attackLabel }} · 伤害 {{ c.damageExpr === '' ? '—' : c.damageExpr
              }}<span v-if="c.multiattack" class="bv-map__monster-tag"
                >· 多重攻击 ×{{ c.attacksPerTurn }}</span
              ></span
            >
          </button>
        </li>
      </ul>

      <div v-if="monsterCards.length > 0" class="bv-map__mark">
        <span class="bv-map__hint">已选：{{ chosenMonsterCard?.name ?? '（无）' }}</span>
        <input
          v-model.number="monsterCount"
          type="number"
          min="1"
          max="12"
          aria-label="放几只（1–12）"
          title="放几只（1–12）"
          @blur="clampCount"
        />
        <button
          type="button"
          :disabled="monsterBusy || monsterCardId === ''"
          @click="placeSelectedMonsters"
        >
          {{ monsterBusy ? '处理中…' : '放上桌' }}
        </button>
      </div>
      <p v-if="map === undefined" class="bv-map__hint">
        还没有地图：怪物会进状态板（下方清单可见 HP），棋子要等你建图或切图后才摆上去。
      </p>
      <p v-if="monsterLine !== ''" class="bv-map__line">{{ monsterLine }}</p>

      <h4 class="bv-map__sub">场上怪物（{{ monsterRoster.length }}）</h4>
      <p v-if="monsterRoster.length === 0" class="bv-map__hint">桌上还没有怪物。</p>
      <ul v-else class="bv-map__hazards">
        <li v-for="m in monsterRoster" :key="'mrow-' + m.id">
          <span class="bv-map__roster-name">{{ m.name }}</span>
          <span class="bv-map__roster-hp" :class="{ 'is-hurt': m.hurt }">HP {{ m.hpText }}</span>
          <span class="bv-map__roster-meta">AC {{ m.ac }}</span>
          <span class="bv-map__roster-status" :class="{ 'is-hurt': m.hurt }">{{ m.status }}</span>
        </li>
      </ul>

      <div class="bv-map__mark">
        <template v-if="!monsterClearArmed">
          <button
            type="button"
            :disabled="monsterBusy || monsterRoster.length === 0"
            @click="armMonsterClear"
          >
            清场…
          </button>
          <span class="bv-map__hint">移除桌上的全部怪物，不可撤销</span>
        </template>
        <template v-else>
          <span class="bv-map__danger">确定清掉这 {{ monsterRoster.length }} 只怪物？</span>
          <button type="button" :disabled="monsterBusy" @click="confirmMonsterClear">
            {{ monsterBusy ? '清场中…' : '确认清场' }}
          </button>
          <button type="button" :disabled="monsterBusy" @click="monsterClearArmed = false">
            取消
          </button>
        </template>
      </div>
    </template>
  </section>
</template>

<style scoped>
.bv-map {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.bv-map__head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
}
.bv-map__title {
  font-size: 15px;
  font-weight: 600;
  margin: 0;
}
.bv-map__meta {
  font-size: 12px;
  color: var(--bv-text-secondary, #666);
}
.bv-map__hint,
.bv-map__error {
  font-size: 13px;
  line-height: 1.6;
  color: var(--bv-text-secondary, #666);
  margin: 0;
}
.bv-map__error {
  color: var(--bv-danger, #b3261e);
}
/*
 * 借机攻击预告（E6）：用**警告色**而不是普通 hint——
 * 它的出现场合是「你这一走会被咬」，玩家正需要一个够醒目的提示；
 * 但它**不是错误**（移动本身是合法的），所以不用 danger 色。
 */
.bv-map__opportunity {
  font-size: 13px;
  line-height: 1.6;
  margin: 0;
  color: var(--bv-warn, #b8860b);
}
/*
 * 「没有可选目标」那句解释（M25 / P1-6）：用比普通 hint 更醒目的颜色——
 * 它出现的场合是「按钮灰着」，玩家正需要一个说得通的理由。
 */
.bv-map__hint--warn {
  color: var(--bv-warn, #b8860b);
}
.bv-map__form {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 8px;
  align-items: end;
}
.bv-map__form label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}
.bv-map__form input,
.bv-map__form select,
.bv-map__form button {
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--bv-border-subtle, #d0d0d0);
  background: var(--bv-bg-raised, #fff);
  color: inherit;
  font-size: 13px;
}
.bv-map__form button {
  cursor: pointer;
}
.bv-map__stage-wrap {
  width: 100%;
}
.bv-map__stage {
  position: relative;
  width: 100%;
  border: 1px solid var(--bv-border-subtle, #d0d0d0);
  border-radius: 8px;
  overflow: hidden;
  background: #222;
  cursor: crosshair;
}
.bv-map__art {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  opacity: 0.92;
}
.bv-map__grid {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.bv-map__token {
  position: absolute;
  border: 2px solid #fff;
  border-radius: 50%;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  overflow: hidden;
  font-size: 10px;
  line-height: 1;
  color: #fff;
}
.bv-map__token--pc {
  background: rgba(30, 110, 210, 0.85);
}
.bv-map__token--mon {
  background: rgba(180, 40, 40, 0.85);
}
.bv-map__token--selected {
  outline: 2px solid #ffd166;
  outline-offset: 1px;
}
.bv-map__token--draggable {
  cursor: grab;
  touch-action: none;
}
.bv-map__token--draggable:active {
  cursor: grabbing;
}
.bv-map__ghost {
  position: absolute;
  width: 8px;
  height: 8px;
  margin: -4px 0 0 -4px;
  border-radius: 50%;
  border: 2px solid #ffd166;
  background: rgba(255, 209, 102, 0.35);
  pointer-events: none;
  z-index: 5;
}
.bv-map__disengage {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--bv-text-secondary, #666);
}
.bv-map__token--down {
  opacity: 0.4;
  filter: grayscale(1);
}
.bv-map__token-label {
  position: relative;
  z-index: 1;
  pointer-events: none;
}
.bv-map__hp {
  position: absolute;
  left: 0;
  bottom: 0;
  height: 3px;
  background: #4caf50;
  pointer-events: none;
}
.bv-map__hazard {
  position: absolute;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #ffb703;
  font-weight: 700;
  pointer-events: none;
}
.bv-map__hazard--spent {
  color: #888;
}
.bv-map__difficult {
  position: absolute;
  pointer-events: none;
  background: repeating-linear-gradient(
    45deg,
    rgba(120, 90, 40, 0.35),
    rgba(120, 90, 40, 0.35) 4px,
    rgba(120, 90, 40, 0.12) 4px,
    rgba(120, 90, 40, 0.12) 8px
  );
  border: 1px dashed rgba(255, 209, 102, 0.8);
  box-sizing: border-box;
}
.bv-map__poi {
  position: absolute;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 9px;
  color: #fff;
  background: rgba(20, 60, 40, 0.8);
  border: 1px solid rgba(255, 255, 255, 0.5);
  border-radius: 4px;
  overflow: hidden;
  cursor: pointer;
  padding: 0;
}
.bv-map__poi:disabled {
  cursor: default;
  opacity: 0.75;
}
.bv-map__side {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.bv-map__sub {
  font-size: 12px;
  color: var(--bv-text-secondary, #666);
  margin: 4px 0 0;
}
.bv-map__mark {
  display: flex;
  gap: 6px;
  align-items: center;
}
.bv-map__mark select,
.bv-map__mark input {
  padding: 4px 6px;
  border-radius: 6px;
  border: 1px solid var(--bv-border-subtle, #d0d0d0);
  background: var(--bv-bg-raised, #fff);
  color: inherit;
  font-size: 12px;
}
.bv-map__mark input {
  width: 80px;
}
.bv-map__mark select {
  flex: 1;
}
.bv-map__mark button {
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid var(--bv-border-subtle, #d0d0d0);
  background: var(--bv-bg-raised, #fff);
  color: inherit;
  cursor: pointer;
  font-size: 12px;
}
.bv-map__mark button:disabled {
  cursor: default;
  opacity: 0.5;
}
.bv-map__plan-head {
  font-size: 13px;
  font-weight: 600;
  margin: 4px 0 0;
}
.bv-map__plan-score {
  font-size: 11px;
  font-weight: 400;
  color: var(--bv-text-secondary, #666);
  margin-left: 6px;
}
.bv-map__plans {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}
.bv-map__plans li {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.bv-map__plan-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bv-map__plans button {
  padding: 2px 8px;
  border-radius: 4px;
  border: 1px solid var(--bv-border-subtle, #d0d0d0);
  background: var(--bv-bg-raised, #fff);
  color: inherit;
  cursor: pointer;
  font-size: 11px;
}
.bv-map__plans button:disabled {
  cursor: default;
  opacity: 0.4;
}
.bv-map__distances,
.bv-map__hazards {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 13px;
}
.bv-map__dist-ft {
  display: inline-block;
  min-width: 52px;
  font-weight: 600;
}
.bv-map__hazards li {
  display: flex;
  align-items: center;
  gap: 8px;
}
.bv-map__hazards button {
  padding: 2px 8px;
  border-radius: 4px;
  border: 1px solid var(--bv-border-subtle, #d0d0d0);
  background: var(--bv-bg-raised, #fff);
  color: inherit;
  cursor: pointer;
  font-size: 12px;
}
.bv-map__turns {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 12px;
}
.bv-map__turns li {
  display: flex;
  gap: 4px;
  align-items: baseline;
}
.bv-map__turn--ok {
  color: var(--bv-judge-success, #1b6b3a);
  font-weight: 600;
}
.bv-map__turn--used {
  color: var(--bv-text-tertiary, #999);
}
.bv-map__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.bv-map__actions button {
  padding: 3px 9px;
  border-radius: 6px;
  border: 1px solid var(--bv-border-subtle, #d0d0d0);
  background: var(--bv-bg-raised, #fff);
  color: inherit;
  cursor: pointer;
  font-size: 12px;
}
.bv-map__actions button:disabled {
  cursor: default;
  opacity: 0.45;
}
.bv-map__pips {
  display: inline-flex;
  gap: 2px;
  vertical-align: middle;
  margin: 0 4px;
}
.bv-map__pips i {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  border: 1px solid var(--bv-border-subtle, #bbb);
  display: inline-block;
}
.bv-map__pip--on {
  background: var(--bv-judge-fail, #b3261e);
  border-color: var(--bv-judge-fail, #b3261e);
}
.bv-map__attack-line {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.6;
}
.bv-map__initiative {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--bv-bg-elevated, #f6f6f6);
  font-size: 12px;
  line-height: 1.7;
  white-space: pre-wrap;
  user-select: text;
}
/* ---- 怪物上桌（Host，P0-3）---- */
.bv-map__mark input.bv-map__search {
  flex: 1;
  width: auto;
}
/* 卡库可能几十张，给个上限免得把面板撑爆 */
.bv-map__monster-cards {
  max-height: 220px;
  overflow-y: auto;
  /* 只允许纵向滚动：否则行内容一超宽，容器就成了横向滚动区，
     能被 scrollIntoView 之类推到左边，导致**名字开头被裁**（2026-11-01 实测） */
  overflow-x: hidden;
}
.bv-map__monster-card {
  flex: 1;
  /* min-width:0 是这条修复的关键：flex 子项默认 min-width:auto，
     不肯缩到内容宽度以下，整行就会横向溢出 */
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 8px;
  text-align: left;
  overflow: hidden;
}
/* 选中态：描边 + 加粗，不靠颜色单独传意 */
.bv-map__monster-card.is-picked {
  border-color: var(--bv-accent, #c79640);
  color: var(--bv-accent, #c79640);
  font-weight: 600;
}
.bv-map__monster-name {
  /* 名字（识别怪物的关键）永远在**最前**且不收缩，最多在尾部省略 */
  flex: 0 0 auto;
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bv-map__monster-rest {
  /* 余下的属性并入一格：宽度不够时只在**尾部**省略，绝不裁掉开头 */
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bv-map__monster-meta {
  color: var(--bv-text-secondary, #666);
  font-size: 11px;
  white-space: nowrap;
}
.bv-map__monster-tag {
  color: var(--bv-accent, #c79640);
  font-size: 11px;
  white-space: nowrap;
}
.bv-map__line {
  margin: 0;
  font-size: 12px;
  line-height: 1.7;
  color: var(--bv-judge-extreme, #4a7c59);
}
.bv-map__roster-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bv-map__roster-hp {
  min-width: 72px;
  font-variant-numeric: tabular-nums;
}
.bv-map__roster-meta {
  color: var(--bv-text-secondary, #666);
  font-size: 12px;
}
.bv-map__roster-status {
  min-width: 48px;
  text-align: right;
  font-size: 12px;
  color: var(--bv-text-secondary, #666);
}
/* 掉过血（含倒下）统一标红，一眼看出谁挨了打 */
.bv-map__roster-hp.is-hurt,
.bv-map__roster-status.is-hurt {
  color: var(--bv-judge-fail, #c26640);
  font-weight: 600;
}
.bv-map__danger {
  font-weight: 600;
  color: var(--bv-judge-fail, #c26640);
}
</style>
