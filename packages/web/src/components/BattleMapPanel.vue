<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useSessionStore } from '../stores/session';
import {
  attackCandidates,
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
import type { ActionKind, Cell, CombatSurpriseSide, CoverKind, Spell } from '@behindveil/shared';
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
  fetchSpellLibrary,
  formatCastResult,
  spellOptionsFor,
} from '../spell-tools';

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

const isHost = computed(() => store.role === 'host');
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
    attackLine.value = formatAttackResult(resp);
    if (resp?.ok === false) error.value = resp.message ?? '攻击失败';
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

/** 当前法术是否需要目标（自身法术不需要） */
const castNeedsTarget = computed(() => {
  const option = castSelected.value;
  if (option === null) return false;
  return option.spell.targeting !== 'self';
});

/** 可选的施法目标（复用攻击候选：敌对且未倒下，按距离升序） */
const castTargets = computed(() => {
  if (!castNeedsTarget.value || selected.value === null) return [];
  return attackCandidates(tokens.value, selected.value, grid.value.ftPerCell);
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
  const res = await fetchSpellLibrary({ adminToken: store.adminToken });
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
      <label class="bv-map__disengage">
        <input v-model="disengage" type="checkbox" />
        <span>撤离（本次移动不触发借机攻击）</span>
      </label>

      <div class="bv-map__stage-wrap">
        <div
          ref="stageRef"
          class="bv-map__stage"
          :style="{ aspectRatio: `${grid.cols} / ${grid.rows}` }"
          @click="onCellClick"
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
                    <select
                      v-if="castNeedsTarget && castTargets.length > 0"
                      v-model="castTarget"
                      title="施法目标（按距离由近到远）"
                    >
                      <option v-for="c in castTargets" :key="'ct-' + c.id" :value="c.id">
                        {{ c.label }}（{{ c.ft }} 尺）
                      </option>
                    </select>
                    <button
                      type="button"
                      :disabled="casting || (castNeedsTarget && castTarget === '')"
                      @click="doCast"
                    >
                      {{ casting ? '结算中…' : '施法' }}
                    </button>
                  </div>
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
</style>
