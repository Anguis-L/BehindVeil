<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useSessionStore } from '../stores/session';
import { conditionText } from '@behindveil/shared';
import type {
  Coc7Sheet,
  ConditionId,
  Dnd5eAbility,
  Initiative,
  PCSheet,
  Resource,
  ResourceResetOn,
  StateBoardPc,
  StatePatch,
} from '@behindveil/shared';
import {
  CONDITION_OPTIONS,
  conditionsToSubmit,
  labelAfterIdChange,
  toConditionRow,
  type ConditionRow,
} from '../stateboard-edit';
import {
  buildFallPayload,
  clampFallFeet,
  fallAvailability,
  fallFailureText,
  fetchFall,
  fetchRecoverStable,
  formatFallResult,
  formatStableRecoveryResult,
  stableRecoveryAvailability,
  stableRecoveryFailureText,
  type FallTarget,
} from '../combat-recovery-tools';
import { readAdminToken } from '../admin-token';
import PcSheetPanel from './PcSheetPanel.vue';

/**
 * 状态板面板（T-M5-10 / T-M8-07，FR-09/24）：全房可见的场景/事实/PC 状态展示；
 * Host 可编辑（scene/facts/PC 数值与状态，走 state:update 乐观锁）并生成快照。
 * 冲突（E-ST-01）时服务端会广播最新版，本地自动对齐——错误横幅提示重试即可。
 * PC 数值渲染与编辑按 sheet.rulebook 分流：COC 是 SAN/HP/MP，5e 是 HP 条 + AC + 六维。
 */

const store = useSessionStore();

// 可编辑 = Host **或副 Host**（服务端的 `isHost` 口径同此；M25 / P2-3）
const editable = computed(() => store.canHost && store.stateBoard !== null);

/** Host 编辑草稿按规则书分型：两套卡的数值面不同，保存时各自并回 sheet */
type PcDraft =
  | {
      rulebook: 'coc7';
      san: number;
      hp: number;
      mp: number;
      conditions: ConditionRow[];
      resources: Resource[];
    }
  | {
      rulebook: 'dnd5e';
      hpCurrent: number;
      hpMax: number;
      conditions: ConditionRow[];
      resources: Resource[];
    };

/** 本地编辑草稿：进入编辑时深拷贝当前板，保存时整体作为 patch 提交 */
const draft = reactive<{
  active: boolean;
  scene: { name: string; time: string; publicDesc: string; initiative: Initiative | null };
  facts: string[];
  newFact: string;
  pcs: Record<string, PcDraft>;
}>({
  active: false,
  scene: { name: '', time: '', publicDesc: '', initiative: null },
  facts: [],
  newFact: '',
  pcs: {},
});

/**
 * 当前展开详情的 PC 键（同时只展开一个：多开会把面板撑得没法读）。
 * 只读视图，与 `draft`（Host 编辑态）互不相干——看卡不该进编辑态。
 */
const openSheet = ref<string | null>(null);

function toggleSheet(id: string): void {
  openSheet.value = openSheet.value === id ? null : id;
}

/**
 * **名册按需补加载**（P2-26）：`store.roster` 此前只在 `SetupPanel` 挂载时加载
 * （`loadSetupData`），而**状态板可以在没打开过开局准备的情况下直接打开** ⇒
 * 那时 `store.roster` 是空的 ⇒ `PcSheetPanel` 拿不到服务端算好的 `derived`（被动察觉）。
 *
 * 这里只**补缺**：名册已加载就不重复请求（避免每次切标签都打一次管理面）。
 */
if (store.roomId && store.roster.length === 0) {
  void store.loadSetupData();
}

watch(
  () => store.stateBoard,
  (board) => {
    if (!board || !draft.active) return;
    // 广播到达（自己保存成功 / 他人冲突对齐）时刷新草稿底稿，但保留未保存的输入
    draft.scene = { ...board.scene, initiative: cloneInitiative(board.scene.initiative) };
    draft.facts = [...board.facts];
    for (const [id, pc] of Object.entries(board.pcs)) {
      if (draft.pcs[id]) continue; // 编辑中不覆盖已展开的行
      draft.pcs[id] = pickEditable(pc);
    }
  },
);

function pickEditable(pc: StateBoardPc): PcDraft {
  // 状态条目是对象（v3 FR-39）：逐条转编辑草稿（undefined→空串，输入框好绑定）
  const conditions = pc.conditions.map((c) => toConditionRow(c));
  if (pc.sheet.rulebook === 'dnd5e') {
    return {
      rulebook: 'dnd5e',
      hpCurrent: pc.sheet.hp.current,
      hpMax: pc.sheet.hp.max,
      conditions,
      resources: pc.resources.map((r) => ({ ...r })),
    };
  }
  return {
    rulebook: 'coc7',
    san: pc.sheet.san,
    hp: pc.sheet.hp,
    mp: pc.sheet.mp,
    conditions,
    resources: pc.resources.map((r) => ({ ...r })),
  };
}

function beginEdit(): void {
  const board = store.stateBoard;
  if (!board) return;
  draft.active = true;
  draft.scene = { ...board.scene, initiative: cloneInitiative(board.scene.initiative) };
  draft.facts = [...board.facts];
  draft.pcs = Object.fromEntries(
    Object.entries(board.pcs).map(([id, pc]) => [id, pickEditable(pc)]),
  );
}

function cancelEdit(): void {
  draft.active = false;
}

/**
 * 服务端写完板后，**把本地草稿的数值同步成最新的**（P1-9）。
 *
 * 为什么必须做：`save()` 用的是 `draft.pcs[id]` 里的 HP（见 `mergeEditable`），
 * 而草稿是**进编辑那一刻**的快照。若 Host 在编辑态里点了「稳定恢复」或
 * 「结算坠落」，服务端已经把 HP 改掉了（恢复 ⇒ 1；坠落 ⇒ 掉血），
 * 但草稿里的 HP 还是旧的 ⇒ Host 随后点「保存」会把**服务端刚算出的结果覆盖掉**
 * （例如把恢复后的 1 点血又写回 0）。**这是本仓反复在杀的「静默成功/静默丢失」。**
 *
 * 只同步**数值面**（HP），不动 Host 正在编辑的其它字段（状态、资源、场景…）——
 * 那些是 Host 自己的输入，不该被服务端广播冲掉。
 */
function syncDraftHpFromBoard(): void {
  const board = store.stateBoard;
  if (board === null || !draft.active) return;
  for (const [id, pc] of Object.entries(board.pcs)) {
    const edited = draft.pcs[id];
    if (edited === undefined) continue;
    // `sheet.hp` 是判别联合（5e 是 `{max,current}`、COC 是数字）⇒ 必须按规则书分流
    if (pc.sheet.rulebook === 'dnd5e' && edited.rulebook === 'dnd5e') {
      edited.hpCurrent = pc.sheet.hp.current;
    } else if (pc.sheet.rulebook === 'coc7' && edited.rulebook === 'coc7') {
      edited.hp = pc.sheet.hp;
    }
  }
}

/** 先攻看板（T-M12-03，FR-37）：全部操作都是 Host 手动点，无任何自动推进 */
function cloneInitiative(source: Initiative | null | undefined): Initiative | null {
  return source ? { ...source, order: source.order.map((e) => ({ ...e })) } : null;
}

function initiativeDraft(): Initiative | null {
  return draft.scene.initiative;
}

function ensureInitiative(): Initiative {
  if (!draft.scene.initiative) {
    draft.scene.initiative = { order: [], currentIdx: 0, round: 1 };
  }
  return draft.scene.initiative;
}

function addInitiativeEntry(): void {
  ensureInitiative().order.push({ ref: `npc:${Date.now()}`, label: '', roll: 0 });
}

function removeInitiativeEntry(index: number): void {
  const init = initiativeDraft();
  if (!init) return;
  init.order.splice(index, 1);
  if (init.currentIdx >= init.order.length) init.currentIdx = 0;
}

/** 按先攻值降序重排（录入顺序不必有序，排序是展示口径） */
function sortInitiative(): void {
  const init = initiativeDraft();
  if (!init) return;
  init.order.sort((a, b) => b.roll - a.roll);
  init.currentIdx = 0;
}

function stepInitiative(delta: number): void {
  const init = initiativeDraft();
  if (!init || init.order.length === 0) return;
  const next = init.currentIdx + delta;
  if (next >= init.order.length) {
    init.currentIdx = 0;
    init.round += 1;
  } else if (next < 0) {
    init.currentIdx = init.order.length - 1;
    if (init.round > 1) init.round -= 1;
  } else {
    init.currentIdx = next;
  }
}

function setInitiativeField<K extends 'label' | 'roll'>(
  index: number,
  field: K,
  value: string,
): void {
  const entry = initiativeDraft()?.order[index];
  if (!entry) return;
  if (field === 'label') entry.label = value;
  else {
    const parsed = Number(value);
    entry.roll = Number.isFinite(parsed) ? parsed : 0;
  }
}

function addFact(): void {
  const fact = draft.newFact.trim();
  if (!fact) return;
  draft.facts.push(fact);
  draft.newFact = '';
}

function removeFact(index: number): void {
  draft.facts.splice(index, 1);
}

/**
 * 状态条目编辑（FR-39 / T-M21-09）：先选结构化 id（或不选 = 自由文本），
 * 标签必填；说明、到期提示、来源、持续回合、力竭等级按需填。
 * 到期只是给人看的提示，不做自动解除（红线：看板不替人做裁决）。
 */
function addCondition(memberId: string): void {
  draft.pcs[memberId]?.conditions.push({ label: '', id: '' });
}

function removeCondition(memberId: string, index: number): void {
  draft.pcs[memberId]?.conditions.splice(index, 1);
}

function addResource(memberId: string): void {
  draft.pcs[memberId]?.resources.push({ name: '', current: 0, max: 0, resetOn: 'none' });
}

function removeResource(memberId: string, index: number): void {
  draft.pcs[memberId]?.resources.splice(index, 1);
}

function setResourceNumber(
  memberId: string,
  index: number,
  field: 'current' | 'max',
  value: string,
): void {
  const res = draft.pcs[memberId]?.resources[index];
  if (!res) return;
  const parsed = Number(value);
  res[field] = Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0;
}

function setResourceMeta(
  memberId: string,
  index: number,
  field: 'name' | 'resetOn',
  value: string,
): void {
  const res = draft.pcs[memberId]?.resources[index];
  if (!res) return;
  if (field === 'name') res.name = value;
  else res.resetOn = value as ResourceResetOn;
}

/**
 * 改一行状态草稿的某个字段（T-M21-09）。
 *
 * - `id`：来自下拉；选空串 = 自由文本。选中结构化状态时若标签还空着，自动填中文名
 *   （否则空 label 行会在保存时被过滤，等于白选）。
 * - `rounds` / `level`：数字输入，空串删键（不自动到期 / 不填等级）。
 * - 文本字段：空串删键，避免把空串写进落库对象。
 */
function setConditionField(
  memberId: string,
  index: number,
  field: 'label' | 'id' | 'note' | 'expiresHint' | 'sourceTokenId' | 'rounds' | 'level',
  value: string,
): void {
  const cond = draft.pcs[memberId]?.conditions[index];
  if (!cond) return;
  if (field === 'label') {
    cond.label = value;
    return;
  }
  if (field === 'id') {
    const id = value as ConditionId | '';
    cond.id = id;
    /**
     * P2-24：**改 id 必须让标签跟上**（覆盖手改），判据只有一处
     * （`labelAfterIdChange`，规则表写在它注释里）。
     *
     * 原来这里写的是「只在标签为空时填」✗ ⇒ 把 id 从 `paralyzed` 改成 `blinded` 之后，
     * 那一行**标签仍写「麻痹」**：全桌看到的名字与引擎实际生效的状态不是同一个 ✗。
     * **这是有意的覆盖，不是 bug —— 别再改回「只在空时填」。**
     */
    cond.label = labelAfterIdChange(id, cond.label);
    return;
  }
  if (field === 'rounds' || field === 'level') {
    if (value === '') {
      delete cond[field];
      return;
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      delete cond[field];
      return;
    }
    cond[field] = Math.trunc(parsed);
    return;
  }
  // note / expiresHint / sourceTokenId：空串删键，有值去首尾空白后写入
  const trimmed = value.trim();
  if (trimmed === '') delete cond[field];
  else cond[field] = trimmed;
}

function save(): void {
  const board = store.stateBoard;
  if (!board) return;
  const patch: StatePatch = {
    scene: { ...draft.scene },
    facts: draft.facts.map((f) => f.trim()).filter((f) => f !== ''),
    pcs: Object.fromEntries(
      Object.entries(board.pcs).map(([id, pc]) => {
        const edited = draft.pcs[id];
        const sheet: PCSheet = edited ? mergeEditable(pc.sheet, edited) : pc.sheet;
        return [
          id,
          {
            sheet,
            conditions: edited ? conditionsToSubmit(edited.conditions) : pc.conditions,
            resources: edited ? edited.resources.filter((r) => r.name.trim() !== '') : pc.resources,
          },
        ];
      }),
    ),
  };
  store.updateState(patch);
  draft.active = false;
}

/** 编辑值并回 sheet：只覆盖该规则书自己的数值面（草稿与卡同型，分支保证不串） */
function mergeEditable(sheet: PCSheet, edited: PcDraft): PCSheet {
  if (sheet.rulebook === 'dnd5e' && edited.rulebook === 'dnd5e') {
    return {
      ...sheet,
      hp: { max: num(edited.hpMax), current: num(edited.hpCurrent) },
    };
  }
  if (sheet.rulebook === 'coc7' && edited.rulebook === 'coc7') {
    const coc: Coc7Sheet = {
      ...sheet,
      san: num(edited.san),
      hp: num(edited.hp),
      mp: num(edited.mp),
    };
    return coc;
  }
  return sheet; // 广播把卡换成了另一套规则书且本行还在编辑——放弃本行数值编辑
}

function num(value: number | string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

const pcEntries = computed(() => Object.entries(store.stateBoard?.pcs ?? {}));

// ---- 稳定恢复 / 坠落伤害（P1-9）----
//
// 两个机制服务端早就绪了，但前端零入口 ⇒ 玩家与 Host 只能手打 HTTP。
// 这里补上界面入口，**判定与排版都在 `combat-recovery-tools.ts`**（可测），
// 本组件只负责收集输入、转发请求、把结果摆出来。
//
// 权限：这两个是 **Host 专用**的操作（服务端走管理面令牌）⇒ 界面只对 Host 显示。
// 用 `store.canHost` 而不是 `role === 'host'`——副 Host 服务端本就放行（M25 / P2-3）。

/** Host 专用区块的可见性（与本文件既有的 `editable` 同一口径） */
const hostToolsVisible = computed(() => store.canHost && store.stateBoard !== null);

// ---- 稳定恢复 ----

/** 稳定恢复的结果行（成功/失败都放这儿，面板只念一句） */
const recoveryLine = ref('');
const recoveryBusy = ref(false);

/** 每个 PC 的「能不能稳定恢复」判定（灰态原因逐条给，不让人猜） */
const recoveryViews = computed(() => {
  const board = store.stateBoard;
  if (board === null) return {} as Record<string, { enabled: boolean; reason: string }>;
  const out: Record<string, { enabled: boolean; reason: string }> = {};
  for (const [id, pc] of Object.entries(board.pcs)) {
    out[id] = stableRecoveryAvailability(pc.sheet);
  }
  return out;
});

/**
 * 触发稳定恢复。
 *
 * 只送 `pc:<memberId>`——**小时数由服务端掷 1d4**（客户端传不得，服务端也会拒）。
 */
async function recoverStable(id: string): Promise<void> {
  const board = store.stateBoard;
  if (board === null || recoveryBusy.value) return;
  const pc = board.pcs[id];
  if (pc === undefined) return;
  recoveryBusy.value = true;
  recoveryLine.value = '';
  try {
    const res = await fetchRecoverStable(store.roomId, `pc:${id}`, {
      adminToken: readAdminToken(),
    });
    if (!res.ok || res.data === undefined) {
      recoveryLine.value = stableRecoveryFailureText(res.message);
      return;
    }
    recoveryLine.value = formatStableRecoveryResult(res.data, pc.sheet.playerName);
    // 服务端已落板 ⇒ 重新拉一次，本地 HP/死亡豁免才对得上
    await store.fetchState();
    syncDraftHpFromBoard();
  } finally {
    recoveryBusy.value = false;
  }
}

// ---- 坠落伤害 ----

/** 可作为坠落目标的令牌（PC + 桌上的怪物） */
const fallTargets = computed<FallTarget[]>(() => {
  const board = store.stateBoard;
  if (board === null) return [];
  const out: FallTarget[] = [];
  for (const [id, pc] of Object.entries(board.pcs)) {
    out.push({
      tokenId: `pc:${id}`,
      rulebook: pc.sheet.rulebook,
      label: `${pc.sheet.playerName}（角色）`,
    });
  }
  for (const monster of Object.values(board.monsters ?? {})) {
    out.push({ tokenId: `mon:${monster.id}`, label: `${monster.name}（怪物）` });
  }
  return out;
});

/** 选中的坠落目标（默认第一个 PC） */
const fallTargetId = ref('');
/** 落差输入（尺） */
const fallFeet = ref<number | string>(10);
const fallLine = ref('');
const fallBusy = ref(false);

const fallTarget = computed<FallTarget | null>(
  () => fallTargets.value.find((t) => t.tokenId === fallTargetId.value) ?? null,
);
/** 坠落按钮的可用性与原因（规则口径全在 `combat-recovery-tools.ts`） */
const fallView = computed(() => fallAvailability(fallTarget.value));

/** 目标列表变化时保持选中项有效（别让下拉指向一个已不存在的令牌） */
watch(
  fallTargets,
  (targets) => {
    if (targets.some((t) => t.tokenId === fallTargetId.value)) return;
    fallTargetId.value = targets[0]?.tokenId ?? '';
  },
  { immediate: true },
);

/** 输入框失焦时把落差夹回 0–500 的整数（手感；提交前还会再严格校验一次） */
function clampFallInput(): void {
  fallFeet.value = clampFallFeet(fallFeet.value);
}

/**
 * 触发坠落结算。
 *
 * 前端**不预判**「这次会不会受伤/倒地」——那是服务端的职责（每 10 尺 1d6、
 * 上限 20d6、不足 10 尺无伤害也不倒地）。这里只把落差送上去、把回包念出来。
 */
async function resolveFall(): Promise<void> {
  if (fallBusy.value) return;
  const built = buildFallPayload(fallTarget.value?.tokenId ?? '', fallFeet.value);
  if (!built.ok) {
    fallLine.value = built.message;
    return;
  }
  fallBusy.value = true;
  fallLine.value = '';
  try {
    const res = await fetchFall(store.roomId, built.payload, { adminToken: readAdminToken() });
    if (!res.ok || res.data === undefined) {
      fallLine.value = fallFailureText(res.message);
      return;
    }
    fallLine.value = formatFallResult(res.data, built.payload.feet);
    // 服务端已落板（伤害 + 倒地状态）⇒ 重新拉一次
    await store.fetchState();
    syncDraftHpFromBoard();
  } finally {
    fallBusy.value = false;
  }
}

// ---- 5e 渲染（T-M8-07）----

const ABILITY_ZH: Record<Dnd5eAbility, string> = {
  str: '力量',
  dex: '敏捷',
  con: '体质',
  int: '智力',
  wis: '感知',
  cha: '魅力',
};

function abilityEntries(sheet: Extract<PCSheet, { rulebook: 'dnd5e' }>): {
  key: Dnd5eAbility;
  label: string;
  score: number;
  proficient: boolean;
}[] {
  return (Object.keys(sheet.abilities) as Dnd5eAbility[]).map((key) => ({
    key,
    label: ABILITY_ZH[key],
    score: sheet.abilities[key],
    proficient: sheet.proficientSaves.includes(key),
  }));
}

function hpPercent(current: number, max: number): number {
  if (max <= 0) return 0;
  return Math.min(100, Math.max(0, (current / max) * 100));
}
</script>

<template>
  <section class="bv-board">
    <header class="bv-board__head">
      <h2 class="bv-board__title">状态板</h2>
      <span v-if="store.stateBoard" class="bv-board__version">v{{ store.stateBoard.version }}</span>
      <button
        v-if="editable"
        class="bv-board__btn bv-board__btn--ghost"
        :disabled="!store.activeSessionId"
        @click="store.requestSnapshot()"
      >
        生成快照
      </button>
    </header>

    <p v-if="!store.activeSessionId" class="bv-board__hint">尚未开团——开团后状态板生效。</p>

    <template v-else-if="store.stateBoard">
      <h3 class="bv-board__section">场景</h3>
      <p v-if="!draft.active" class="bv-board__scene">
        <strong>{{ store.stateBoard.scene.name || '（未命名）' }}</strong>
        <span v-if="store.stateBoard.scene.time"> · {{ store.stateBoard.scene.time }}</span>
      </p>
      <p v-if="!draft.active && store.stateBoard.scene.publicDesc" class="bv-board__desc">
        {{ store.stateBoard.scene.publicDesc }}
      </p>
      <div v-if="draft.active" class="bv-board__edit-row">
        <input v-model="draft.scene.name" class="bv-board__input" placeholder="场景名" />
        <input v-model="draft.scene.time" class="bv-board__input" placeholder="时间" />
      </div>
      <textarea
        v-if="draft.active"
        v-model="draft.scene.publicDesc"
        class="bv-board__textarea"
        rows="2"
        placeholder="场景描述"
      ></textarea>

      <!-- 先攻看板（T-M12-03，FR-37）：只读展示 + Host 手动维护 -->
      <template v-if="store.stateBoard.scene.initiative">
        <h3 class="bv-board__section">
          先攻
          <span class="bv-board__round">R{{ store.stateBoard.scene.initiative.round }}</span>
        </h3>
        <ol class="bv-board__initiative">
          <li
            v-for="(entry, i) in store.stateBoard.scene.initiative.order"
            :key="entry.ref"
            class="bv-board__init-entry"
            :class="{
              'bv-board__init-entry--current': i === store.stateBoard.scene.initiative.currentIdx,
            }"
          >
            <span class="bv-board__init-roll">{{ entry.roll }}</span>
            <span class="bv-board__init-label">{{ entry.label }}</span>
          </li>
        </ol>
      </template>
      <template v-if="draft.active">
        <div class="bv-board__cond-edit">
          <div class="bv-board__init-actions">
            <button class="bv-board__btn bv-board__btn--ghost" @click="ensureInitiative">
              {{ draft.scene.initiative ? '编辑先攻' : '新建先攻' }}
            </button>
            <template v-if="draft.scene.initiative">
              <button class="bv-board__btn bv-board__btn--ghost" @click="addInitiativeEntry">
                + 条目
              </button>
              <button class="bv-board__btn bv-board__btn--ghost" @click="sortInitiative">
                按值排序
              </button>
              <button class="bv-board__btn bv-board__btn--ghost" @click="stepInitiative(-1)">
                ← 上一个
              </button>
              <button class="bv-board__btn bv-board__btn--ghost" @click="stepInitiative(1)">
                下一个 →
              </button>
              <button
                class="bv-board__btn bv-board__btn--ghost"
                @click="draft.scene.initiative = null"
              >
                清除
              </button>
            </template>
          </div>
          <div
            v-for="(entry, i) in draft.scene.initiative?.order ?? []"
            :key="i"
            class="bv-board__cond-row"
          >
            <span class="bv-board__init-idx">{{
              i === draft.scene.initiative?.currentIdx ? '▸' : ''
            }}</span>
            <input
              :value="entry.label"
              class="bv-board__input bv-board__input--cond"
              placeholder="名字（如 哥布林）"
              @input="setInitiativeField(i, 'label', ($event.target as HTMLInputElement).value)"
            />
            <input
              :value="String(entry.roll)"
              class="bv-board__input bv-board__num"
              title="先攻值"
              @input="setInitiativeField(i, 'roll', ($event.target as HTMLInputElement).value)"
            />
            <button
              class="bv-board__btn bv-board__btn--ghost"
              title="移除"
              @click="removeInitiativeEntry(i)"
            >
              ×
            </button>
          </div>
        </div>
      </template>

      <h3 class="bv-board__section">已确立事实</h3>
      <ul v-if="store.stateBoard.facts.length > 0 || draft.active" class="bv-board__facts">
        <template v-if="draft.active">
          <li v-for="(fact, i) in draft.facts" :key="`d${i}`" class="bv-board__fact">
            <span>{{ fact }}</span>
            <button class="bv-board__btn bv-board__btn--ghost" type="button" @click="removeFact(i)">
              移除
            </button>
          </li>
          <li class="bv-board__fact bv-board__fact--new">
            <input
              v-model="draft.newFact"
              class="bv-board__input"
              placeholder="补充事实…"
              @keydown.enter.prevent="addFact"
            />
            <button class="bv-board__btn" type="button" @click="addFact">添加</button>
          </li>
        </template>
        <template v-else>
          <li v-for="fact in store.stateBoard.facts" :key="fact" class="bv-board__fact">
            {{ fact }}
          </li>
        </template>
      </ul>
      <p v-else class="bv-board__hint">暂无事实。</p>

      <h3 class="bv-board__section">PC（{{ pcEntries.length }}）</h3>
      <p v-if="pcEntries.length === 0" class="bv-board__hint">还没有 PC——在「卡库」标签声明。</p>
      <div v-for="[id, pc] in pcEntries" :key="id" class="bv-board__pc">
        <div class="bv-board__pc-head">
          <span class="bv-board__pc-name">{{ pc.sheet.playerName }}</span>
          <span class="bv-board__pc-job">{{ pc.sheet.occupation }}</span>
          <span class="bv-board__pc-system">{{
            pc.sheet.rulebook === 'dnd5e' ? 'D&D 5e' : 'COC7'
          }}</span>
          <!-- 详情：默认收起，点开看整张卡（含法师的法术书） -->
          <button
            class="bv-board__btn bv-board__btn--ghost bv-board__btn--detail"
            type="button"
            :title="openSheet === id ? '收起人物卡详情' : '查看人物卡详情（含法术书）'"
            @click="toggleSheet(id)"
          >
            {{ openSheet === id ? '收起详情' : '详情' }}
          </button>
        </div>

        <PcSheetPanel
          v-if="openSheet === id"
          :pc-key="id"
          :sheet="pc.sheet"
          :resources="pc.resources"
          :conditions="pc.conditions"
          :derived="store.roster.find((r) => r.memberId === id)?.derived"
          @close="openSheet = null"
        />

        <!-- COC7：数值面与 v1 一致（渲染不回归） -->
        <div v-if="pc.sheet.rulebook === 'coc7'" class="bv-board__pc-stats">
          <template v-if="draft.active && draft.pcs[id]?.rulebook === 'coc7'">
            <label class="bv-board__stat"
              >SAN <input v-model="draft.pcs[id]!.san" class="bv-board__num" type="number"
            /></label>
            <label class="bv-board__stat"
              >HP <input v-model="draft.pcs[id]!.hp" class="bv-board__num" type="number"
            /></label>
            <label class="bv-board__stat"
              >MP <input v-model="draft.pcs[id]!.mp" class="bv-board__num" type="number"
            /></label>
          </template>
          <template v-else>
            <span class="bv-board__stat">SAN {{ pc.sheet.san }}</span>
            <span class="bv-board__stat">HP {{ pc.sheet.hp }}</span>
            <span class="bv-board__stat">MP {{ pc.sheet.mp }}</span>
            <span class="bv-board__stat">幸运 {{ pc.sheet.luck }}</span>
          </template>
        </div>

        <!-- 5e：HP 条（current/max）+ AC + 六维（豁免熟练标记） -->
        <div v-else class="bv-board__pc-stats">
          <template v-if="draft.active && draft.pcs[id]?.rulebook === 'dnd5e'">
            <label class="bv-board__stat"
              >HP
              <input v-model="draft.pcs[id]!.hpCurrent" class="bv-board__num" type="number" />
              /
              <input v-model="draft.pcs[id]!.hpMax" class="bv-board__num" type="number"
            /></label>
          </template>
          <template v-else>
            <span class="bv-board__hp">
              <span class="bv-board__hp-bar">
                <span
                  class="bv-board__hp-fill"
                  :style="{ width: hpPercent(pc.sheet.hp.current, pc.sheet.hp.max) + '%' }"
                ></span>
              </span>
              <span class="bv-board__stat">HP {{ pc.sheet.hp.current }}/{{ pc.sheet.hp.max }}</span>
            </span>
            <span class="bv-board__stat">AC {{ pc.sheet.ac }}</span>
          </template>
          <span class="bv-board__abilities">
            <span
              v-for="ab in abilityEntries(pc.sheet)"
              :key="ab.key"
              class="bv-board__ability"
              :class="{ 'bv-board__ability--prof': ab.proficient }"
              :title="ab.proficient ? '豁免熟练' : ''"
            >
              {{ ab.label }} {{ ab.score }}
            </span>
          </span>
        </div>

        <div class="bv-board__pc-stats">
          <span
            v-for="(cond, ci) in pc.conditions"
            :key="ci"
            class="bv-board__condition"
            :class="{
              'bv-board__condition--bad':
                cond.label.includes('重伤') || cond.label.includes('疯狂'),
            }"
            :title="
              cond.expiresHint
                ? `${conditionText(cond)}｜到期：${cond.expiresHint}`
                : conditionText(cond)
            "
          >
            {{ conditionText(cond) }}
          </span>
        </div>
        <div v-if="draft.active && draft.pcs[id]" class="bv-board__cond-edit">
          <div v-for="(cond, ci) in draft.pcs[id]!.conditions" :key="ci" class="bv-board__cond-row">
            <select
              :value="cond.id ?? ''"
              class="bv-board__input bv-board__input--cond"
              title="结构化状态（选「自由文本」则只记名字、不参与规则计算）"
              @change="setConditionField(id, ci, 'id', ($event.target as HTMLSelectElement).value)"
            >
              <option value="">自由文本（无 id）</option>
              <option v-for="opt in CONDITION_OPTIONS" :key="opt.id" :value="opt.id">
                {{ opt.label }}
              </option>
            </select>
            <input
              :value="cond.label"
              class="bv-board__input bv-board__input--cond"
              placeholder="状态名（如 重伤）"
              @input="setConditionField(id, ci, 'label', ($event.target as HTMLInputElement).value)"
            />
            <input
              :value="cond.note ?? ''"
              class="bv-board__input bv-board__input--cond"
              placeholder="说明（选填）"
              @input="setConditionField(id, ci, 'note', ($event.target as HTMLInputElement).value)"
            />
            <input
              :value="cond.expiresHint ?? ''"
              class="bv-board__input bv-board__input--cond"
              placeholder="到期（选填）"
              @input="
                setConditionField(id, ci, 'expiresHint', ($event.target as HTMLInputElement).value)
              "
            />
            <template v-if="cond.id">
              <input
                :value="cond.rounds ?? ''"
                class="bv-board__input bv-board__num"
                type="number"
                min="0"
                max="99"
                placeholder="回合"
                title="剩余回合（0–99，留空 = 不自动到期）"
                @input="
                  setConditionField(id, ci, 'rounds', ($event.target as HTMLInputElement).value)
                "
              />
              <input
                v-if="cond.id === 'exhaustion'"
                :value="cond.level ?? ''"
                class="bv-board__input bv-board__num"
                type="number"
                min="1"
                max="6"
                placeholder="级"
                title="力竭等级 1–6"
                @input="
                  setConditionField(id, ci, 'level', ($event.target as HTMLInputElement).value)
                "
              />
              <input
                :value="cond.sourceTokenId ?? ''"
                class="bv-board__input bv-board__input--cond"
                placeholder="来源令牌（选填）"
                @input="
                  setConditionField(
                    id,
                    ci,
                    'sourceTokenId',
                    ($event.target as HTMLInputElement).value,
                  )
                "
              />
            </template>
            <button
              class="bv-board__btn bv-board__btn--ghost"
              title="移除该状态"
              @click="removeCondition(id, ci)"
            >
              ×
            </button>
          </div>
          <button class="bv-board__btn bv-board__btn--ghost" @click="addCondition(id)">
            + 状态
          </button>
        </div>

        <div v-if="pc.resources.length > 0" class="bv-board__pc-resources">
          <span v-for="res in pc.resources" :key="res.name" class="bv-board__resource">
            {{ res.name }} {{ res.current }}/{{ res.max }}
          </span>
        </div>
        <div v-if="draft.active && draft.pcs[id]" class="bv-board__cond-edit">
          <div v-for="(res, ri) in draft.pcs[id]!.resources" :key="ri" class="bv-board__cond-row">
            <input
              :value="res.name"
              class="bv-board__input bv-board__input--cond"
              placeholder="资源名（如 一环法术位）"
              @input="setResourceMeta(id, ri, 'name', ($event.target as HTMLInputElement).value)"
            />
            <input
              :value="String(res.current)"
              class="bv-board__input bv-board__num"
              title="当前值"
              @input="
                setResourceNumber(id, ri, 'current', ($event.target as HTMLInputElement).value)
              "
            />
            <input
              :value="String(res.max)"
              class="bv-board__input bv-board__num"
              title="上限"
              @input="setResourceNumber(id, ri, 'max', ($event.target as HTMLInputElement).value)"
            />
            <select
              :value="res.resetOn"
              class="bv-board__input"
              title="重置时机（仅标签，服务端不自动重置）"
              @change="
                setResourceMeta(id, ri, 'resetOn', ($event.target as HTMLSelectElement).value)
              "
            >
              <option value="none">不重置</option>
              <option value="short_rest">短休</option>
              <option value="long_rest">长休</option>
            </select>
            <button
              class="bv-board__btn bv-board__btn--ghost"
              title="移除该资源"
              @click="removeResource(id, ri)"
            >
              ×
            </button>
          </div>
          <button class="bv-board__btn bv-board__btn--ghost" @click="addResource(id)">
            + 资源
          </button>
        </div>

        <!--
          稳定恢复（P1-9，Host 专用）：服务端掷 1d4 小时，恢复 1 点生命值。
          灰态**写清为什么**（本仓规矩：不许让人对着灰按钮猜）——判定在
          `combat-recovery-tools.ts`，与服务端 400 分支逐条对齐。
        -->
        <div v-if="hostToolsVisible" class="bv-board__pc-tools">
          <button
            class="bv-board__btn bv-board__btn--ghost"
            type="button"
            :disabled="!recoveryViews[id]?.enabled || recoveryBusy"
            :title="
              recoveryViews[id]?.enabled
                ? '掷 1d4 小时，恢复 1 点生命值'
                : recoveryViews[id]?.reason
            "
            @click="recoverStable(id)"
          >
            稳定恢复
          </button>
          <span v-if="!recoveryViews[id]?.enabled" class="bv-board__tool-hint">
            {{ recoveryViews[id]?.reason }}
          </span>
        </div>
      </div>

      <!--
        坠落伤害（P1-9，Host 专用）：Host 声明落差，服务端掷骰、落伤、判倒地。
        前端**不预判**会不会受伤/倒地——那是服务端的职责（每 10 尺 1d6、
        上限 20d6、不足 10 尺无伤害也不倒地）。这里只送尺数、念回包。
      -->
      <template v-if="hostToolsVisible">
        <h3 class="bv-board__section">坠落伤害（Host）</h3>
        <div class="bv-board__fall">
          <select v-model="fallTargetId" class="bv-board__input bv-board__fall-target">
            <option v-for="t in fallTargets" :key="t.tokenId" :value="t.tokenId">
              {{ t.label }}
            </option>
          </select>
          <label class="bv-board__stat">
            落差
            <input
              v-model="fallFeet"
              class="bv-board__num"
              type="number"
              min="0"
              max="500"
              title="落差（尺）：服务端按每 10 尺 1d6 掷骰"
              @blur="clampFallInput"
            />
            尺
          </label>
          <button
            class="bv-board__btn"
            type="button"
            :disabled="!fallView.enabled || fallBusy"
            :title="fallView.enabled ? '按这个落差结算坠落伤害' : fallView.reason"
            @click="resolveFall"
          >
            {{ fallBusy ? '结算中…' : '结算坠落' }}
          </button>
        </div>
        <p v-if="!fallView.enabled" class="bv-board__tool-hint">{{ fallView.reason }}</p>
        <p v-if="fallLine !== ''" class="bv-board__tool-line">{{ fallLine }}</p>
        <p v-if="recoveryLine !== ''" class="bv-board__tool-line">{{ recoveryLine }}</p>
      </template>

      <div v-if="editable" class="bv-board__actions">
        <template v-if="!draft.active">
          <button class="bv-board__btn" @click="beginEdit">编辑状态板</button>
        </template>
        <template v-else>
          <button class="bv-board__btn" @click="save">
            保存（v{{ store.stateBoard.version }}）
          </button>
          <button class="bv-board__btn bv-board__btn--ghost" @click="cancelEdit">取消</button>
        </template>
      </div>
    </template>
  </section>
</template>

<style scoped>
.bv-board {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-2);
  font-size: 13px;
}
.bv-board__head {
  display: flex;
  align-items: center;
  gap: var(--bv-space-2);
}
.bv-board__title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}
.bv-board__version {
  color: var(--bv-text-tertiary);
  font-size: 11px;
}
.bv-board__head .bv-board__btn {
  margin-left: auto;
}
.bv-board__section {
  margin: var(--bv-space-2) 0 0;
  font-size: 12px;
  color: var(--bv-text-tertiary);
  letter-spacing: 0.1em;
}
.bv-board__scene {
  margin: 0;
}
.bv-board__desc {
  margin: 0;
  color: var(--bv-text-secondary);
}
.bv-board__facts {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-1);
}
.bv-board__fact {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--bv-space-2);
  color: var(--bv-text-secondary);
}
.bv-board__pc {
  padding: var(--bv-space-2);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  background: var(--bv-bg-elevated);
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-1);
  /* 右栏只有 320px（含 padding），卡片必须能在其中收缩，不能按内容撑开 */
  min-width: 0;
}
/*
 * 摘要条：**第一行** 名字 + 系统徽标 + 详情按钮，**第二行** 职业（单行、尾部省略）。
 *
 * 病史（2026-11-01 Lead 试跑 r24-05-started.png）：此前名字与「职业」（预生成卡里是一整段
 * 几百字的说明）同处一行且 `justify-content: space-between`，长文本抢走全部宽度，
 * 名字被压成 min-content → **每行一个字**（「矮 人 牧 师」竖排）。
 * 摘要就该是摘要：长描述归「详情」（点开是完整可读卡）。这里给名字 0 收缩下限、
 * 职业单独占一行并在**尾部**省略，绝不把开头裁掉、也绝不靠缩字号硬塞。
 */
.bv-board__pc-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 2px var(--bv-space-2);
  min-width: 0;
}
.bv-board__pc-name {
  flex: 1 1 auto;
  min-width: 0;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bv-board__pc-job {
  /* 第二行整行（flex-basis 100% 强制换行），单行、尾部省略 */
  order: 3;
  flex: 1 1 100%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--bv-text-tertiary);
}
.bv-board__pc-system {
  order: 2;
  flex: 0 0 auto;
  padding: 0 var(--bv-space-1);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  font-size: 10px;
  color: var(--bv-text-tertiary);
}
/* 「详情 / 收起详情」按钮不许被挤成竖排 */
.bv-board__btn--detail {
  order: 2;
  flex: 0 0 auto;
  white-space: nowrap;
}
.bv-board__pc-stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--bv-space-2);
  color: var(--bv-text-secondary);
  font-size: 12px;
}
.bv-board__hp {
  display: flex;
  align-items: center;
  gap: var(--bv-space-1);
}
.bv-board__hp-bar {
  width: 72px;
  height: 6px;
  border: 1px solid var(--bv-line-subtle);
  border-radius: 3px;
  overflow: hidden;
  background: var(--bv-bg-canvas);
}
.bv-board__hp-fill {
  display: block;
  height: 100%;
  background: var(--bv-accent);
}
.bv-board__abilities {
  display: flex;
  flex-wrap: wrap;
  gap: var(--bv-space-1);
}
.bv-board__ability {
  padding: 0 var(--bv-space-1);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  font-size: 11px;
}
.bv-board__ability--prof {
  border-color: var(--bv-accent);
  color: var(--bv-accent);
}
.bv-board__condition {
  padding: 0 var(--bv-space-2);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  font-size: 11px;
}
.bv-board__condition--bad {
  border-color: var(--bv-judge-fail);
  color: var(--bv-judge-fail);
}
.bv-board__actions {
  display: flex;
  gap: var(--bv-space-2);
  margin-top: var(--bv-space-2);
}
.bv-board__btn {
  padding: var(--bv-space-1) var(--bv-space-3);
  border: none;
  border-radius: var(--bv-radius-card);
  background: var(--bv-accent);
  color: var(--bv-bg-canvas);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.bv-board__btn--ghost {
  background: transparent;
  border: 1px solid var(--bv-line-subtle);
  color: var(--bv-text-secondary);
}
.bv-board__input,
.bv-board__textarea {
  padding: var(--bv-space-1) var(--bv-space-2);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  background: var(--bv-bg-elevated);
  color: var(--bv-text-primary);
  font: inherit;
  font-size: 12px;
  min-width: 0;
}
.bv-board__edit-row {
  display: flex;
  gap: var(--bv-space-2);
}
/* 状态条目编辑区（FR-39）：每条目一行三字段，独占竖排 */
.bv-board__cond-edit {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-1);
}
.bv-board__cond-row {
  display: flex;
  align-items: center;
  gap: var(--bv-space-1);
}
.bv-board__initiative {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.bv-board__init-entry {
  display: flex;
  align-items: baseline;
  gap: var(--bv-space-2);
  padding: 1px var(--bv-space-1);
  border-radius: var(--bv-radius-card);
  font-size: 12px;
  color: var(--bv-text-secondary);
}
.bv-board__init-entry--current {
  background: var(--bv-bg-elevated);
  color: var(--bv-text-primary);
}
.bv-board__init-roll {
  min-width: 24px;
  text-align: right;
  font-family: var(--bv-font-mono, monospace);
}
.bv-board__init-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--bv-space-1);
}
.bv-board__init-idx {
  min-width: 12px;
  color: var(--bv-accent, #c79640);
}
.bv-board__round {
  color: var(--bv-text-tertiary);
  font-size: 12px;
}
.bv-board__pc-resources {
  display: flex;
  flex-wrap: wrap;
  gap: var(--bv-space-1);
  margin-top: var(--bv-space-1);
}
.bv-board__resource {
  padding: 0 var(--bv-space-1);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  background: var(--bv-bg-elevated);
  color: var(--bv-text-secondary);
  font-size: 12px;
}
.bv-board__input--cond:first-child {
  flex: 1 1 auto;
}
.bv-board__input--cond {
  flex: 1 1 0;
  min-width: 64px;
}
.bv-board__num {
  width: 64px;
  padding: 0 var(--bv-space-1);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  background: var(--bv-bg-canvas);
  color: var(--bv-text-primary);
  font: inherit;
  font-size: 12px;
}
.bv-board__hint {
  margin: 0;
  color: var(--bv-text-tertiary);
  font-size: 12px;
}
/* 稳定恢复 / 坠落伤害（P1-9）：Host 专用的小控件 */
.bv-board__pc-tools {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--bv-space-1);
}
.bv-board__tool-hint {
  margin: 0;
  color: var(--bv-text-tertiary);
  font-size: 11px;
}
.bv-board__tool-line {
  margin: 0;
  color: var(--bv-text-secondary);
  font-size: 12px;
}
.bv-board__fall {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--bv-space-2);
}
.bv-board__fall-target {
  flex: 1 1 120px;
}
</style>
