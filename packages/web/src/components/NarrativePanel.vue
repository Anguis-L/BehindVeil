<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { readAdminToken } from '../admin-token';
import { useSessionStore } from '../stores/session';
import {
  currentBeatLabel,
  currentBeatMissing,
  narrativeViewFor,
  progressSummary,
  type NarrativeActInput,
  type NarrativeBeatInput,
  type NarrativeBeatView,
} from '../narrative-view';
import {
  revertConfirmLines,
  revertFailureHint,
  revertFailureText,
  revertTargetOf,
} from '../narrative-revert';
import {
  fetchModuleNarrative,
  fetchRoomNarrative,
  type ModuleNarrative,
  type RoomNarrative,
} from '../narrative-tools';

/**
 * 叙事进度面板（J6 / task-58）——「手记」标签的内容。
 *
 * 之前这个标签挂着「（建设中）」，而引擎一直在写 `session.narrativeProgress`、
 * 模组里也有 4 幕 25 节点 ⇒ **全桌看不到进度**。现在：
 *
 * - **进度与标题**来自 `GET /rooms/:roomId/narrative`（公开接口，玩家也能看）；
 * - **KP 细节**（目标/触发提示/检定提示/进入与收束提示）来自
 *   `GET /modules/:moduleId/narrative`（管理面，缺令牌时降级：只显示标题，不挡整块）。
 *
 * 两条硬约束：
 * 1. **前端不另存进度**：`room` 每次都是服务端刚返回的快照，不落 storage、不做本地推进；
 * 2. **剧透由服务端裁**：玩家侧拿到的树里本来就没有 goal/hints（不是这里隐藏的）。
 */

const store = useSessionStore();

const room = ref<RoomNarrative | null>(null);
const detail = ref<ModuleNarrative | null>(null);
const loading = ref(false);
const error = ref('');
/** KP 细节拉取失败的原因（多半是没填管理令牌）：只提示，不挡标题与进度 */
const detailHint = ref('');

// ---- 回滚一步（J6 / task-61）----
// 放在本面板而不是 KP 控制台：KP 是在**看到「节点不对」的那一刻**想回滚的，
// 按钮必须和节点树在同一屏；KP 控制台看不到节点树，在那里回滚等于盲操作。
/** 内联确认（本仓惯例：确认不给二次弹窗，照 level-up 先例就地展开） */
const askingRevert = ref(false);
const reverting = ref(false);
/** 回滚失败的可读原因 + 补充说明（服务端无 ack，只能从 error:app 里提） */
const revertError = ref('');
const revertHint = ref('');

const audience = computed(() => (store.canHost ? 'kp' : 'player'));

const acts = computed<readonly NarrativeActInput[]>(
  () => detail.value?.acts ?? room.value?.acts ?? [],
);
const beats = computed<readonly NarrativeBeatInput[]>(
  () => detail.value?.beats ?? room.value?.beats ?? [],
);

const view = computed(() =>
  narrativeViewFor({
    acts: acts.value,
    beats: beats.value,
    ...(room.value?.progress ? { progress: room.value.progress } : {}),
    audience: audience.value,
  }),
);

const headline = computed(() => currentBeatLabel(view.value));
const summary = computed(() => progressSummary(view.value));
/** 进度里的 beatId 在节点表里找不到（AI 写错 id 时会这样）：必须明说 */
const beatMissing = computed(() => currentBeatMissing(view.value));
const started = computed(() => room.value !== null && room.value.sessionId !== null);

interface ActBlock {
  id: string;
  title: string;
  current: boolean;
  goal?: string;
  exitCriteria?: string;
  /** 当前节点 + 尚未访问的节点（往前走的路径） */
  ahead: NarrativeBeatView[];
  /** 已访问（折叠起来，别把当前进度淹掉） */
  visited: NarrativeBeatView[];
  /** 本幕已访问节点数 / 总数 */
  visitedCount: number;
  total: number;
}

const blocks = computed<ActBlock[]>(() =>
  view.value.acts.map((act) => ({
    id: act.id,
    title: act.title,
    current: act.current,
    ...(act.goal !== undefined ? { goal: act.goal } : {}),
    ...(act.exitCriteria !== undefined ? { exitCriteria: act.exitCriteria } : {}),
    ahead: act.beats.filter((beat) => beat.current || !beat.visited),
    visited: act.beats.filter((beat) => beat.visited && !beat.current),
    visitedCount: act.visitedCount,
    total: act.beats.length,
  })),
);

const deps = () => ({ adminToken: readAdminToken() });

/** 推断「回滚一步」会落到哪个节点（visited 末项）；推断不出就是 null，界面不编造 */
const revertTarget = computed(() =>
  revertTargetOf({
    acts: acts.value,
    beats: beats.value,
    progress: room.value?.progress ?? null,
  }),
);
const revertLines = computed(() =>
  revertConfirmLines({ currentLabel: headline.value, target: revertTarget.value }),
);

function askRevert(): void {
  revertError.value = '';
  revertHint.value = '';
  askingRevert.value = true;
}

function cancelRevert(): void {
  askingRevert.value = false;
}

function doRevert(): void {
  revertError.value = '';
  revertHint.value = '';
  reverting.value = true;
  // 走 store 的既有 socket 封装（不自己拼通道）；服务端无 ack，结果看广播 / error:app
  store.revertNarrative();
}

/**
 * 回滚失败靠 `error:app` → `store.error` 才能知道（服务端这个事件没有 ack）。
 * 只在「刚点过回滚」的窗口里拾起它，避免把别的错误显示成回滚失败。
 */
watch(
  () => store.error,
  (message) => {
    if (!reverting.value) return;
    if (message.trim() === '') return;
    revertError.value = revertFailureText(message);
    revertHint.value = revertFailureHint(message);
    reverting.value = false;
    askingRevert.value = false;
  },
);

async function load(): Promise<void> {
  const roomId = store.roomId;
  if (roomId === null || roomId === '') {
    room.value = null;
    detail.value = null;
    return;
  }
  loading.value = true;
  error.value = '';
  detailHint.value = '';
  const res = await fetchRoomNarrative(roomId, deps());
  const snapshot = res.data ?? null;
  if (!res.ok || snapshot === null) {
    error.value = res.message ?? '读取叙事进度失败';
    loading.value = false;
    return;
  }
  room.value = snapshot;
  detail.value = null;
  if (audience.value === 'kp' && snapshot.moduleId !== null) {
    const rich = await fetchModuleNarrative(snapshot.moduleId, deps());
    if (rich.ok && rich.data !== undefined) detail.value = rich.data;
    else detailHint.value = rich.message ?? '无法读取 KP 细节（可能需要管理令牌）';
  }
  loading.value = false;
}

/**
 * 什么时候重拉（**事件驱动，不是轮询，也没有定时器**）。
 *
 * 进度只有两条写入路径（2026-11-01 核过服务端源码）：
 * 1. **KP 叙事写入**（`socket.ts` 的 applyNarrativeEffect）：发生在 AI 回合内，回合结束发
 *    `narration:done` ⇒ 这里观察 `store.streaming` 由非空变 null；若这一笔同时改了状态板，
 *    还会来 `state:broadcast`（version+1）。
 * 2. **Host 回滚**（`handleNarrativeRevert`）：必发 `state:broadcast`（version+1）+ 一条
 *    system 消息 ⇒ 版本号变化就能捕获。
 *
 * 所以只需盯住这三个既有响应式值：状态板版本、是否正在播报、活跃会话。
 * 不新增 socket 订阅（那要动 `stores/session.ts`），也不加定时器兜底。
 */
watch(
  () =>
    [
      store.stateBoard?.version ?? -1,
      store.streaming === null ? 0 : 1,
      store.activeSessionId ?? '',
    ] as const,
  () => {
    // 回滚成功（服务端必发 state:broadcast，version+1）⇒ 收起确认态，再重拉
    if (reverting.value) {
      reverting.value = false;
      askingRevert.value = false;
    }
    void load();
  },
);

onMounted(() => {
  void load();
});
</script>

<template>
  <section class="bv-nar">
    <header class="bv-nar__head">
      <h3 class="bv-nar__title">叙事进度</h3>
      <span class="bv-nar__badge">{{ audience === 'kp' ? 'KP 视角' : '玩家视角' }}</span>
      <!-- 回滚是 Host 动作（与「开始遭遇」同口径）：玩家侧不显示 -->
      <button
        v-if="audience === 'kp' && started"
        class="bv-nar__revert"
        type="button"
        :disabled="reverting"
        @click="askRevert"
      >
        {{ reverting ? '回滚中…' : '回滚一步' }}
      </button>
      <button class="bv-nar__refresh" type="button" :disabled="loading" @click="load">
        {{ loading ? '读取中…' : '刷新' }}
      </button>
    </header>

    <p v-if="error !== ''" class="bv-nar__error">{{ error }}</p>
    <p v-else-if="!started" class="bv-nar__hint">尚未开团：开团后这里会显示叙事进度。</p>
    <template v-else>
      <p class="bv-nar__now">{{ headline }}</p>
      <p class="bv-nar__summary">
        {{ summary }}
        <span v-if="view.updatedBy === 'host'" class="bv-nar__by">· Host 手动纠正</span>
      </p>

      <!-- 内联确认（不给二次弹窗）：写明会改什么——节点退回 + 状态板也退一次 -->
      <div v-if="askingRevert" class="bv-nar__confirm" role="group" aria-label="回滚确认">
        <p
          v-for="(line, index) in revertLines"
          :key="index"
          class="bv-nar__confirm-line"
          :class="{ 'bv-nar__confirm-line--lead': index === 0 }"
        >
          {{ line }}
        </p>
        <div class="bv-nar__confirm-actions">
          <button type="button" class="bv-nar__danger" :disabled="reverting" @click="doRevert">
            {{ reverting ? '回滚中…' : '确定回滚' }}
          </button>
          <button type="button" class="bv-nar__ghost" :disabled="reverting" @click="cancelRevert">
            取消
          </button>
        </div>
      </div>

      <p v-if="revertError !== ''" class="bv-nar__error">
        {{ revertError }}
        <span v-if="revertHint !== ''" class="bv-nar__hint">{{ revertHint }}</span>
      </p>
      <p v-if="detailHint !== ''" class="bv-nar__hint">
        {{ detailHint }}（当前只显示幕与节点标题）
      </p>
      <p v-if="beatMissing" class="bv-nar__hint">
        进度指向的节点不在模组节点表里（<code>{{ view.currentBeatId }}</code
        >）—— 多半是 AI 推进时写错了 id；点上方「回滚一步」可退回上一次推进之前。
      </p>
      <p v-if="view.beatCount === 0" class="bv-nar__hint">
        当前模组没有叙事节点（kp-card 未写 extensions.aidle.narrative）。
      </p>

      <ol v-else class="bv-nar__acts">
        <li
          v-for="block in blocks"
          :key="block.id"
          class="bv-nar__act"
          :class="{ 'bv-nar__act--current': block.current }"
        >
          <h4 class="bv-nar__act-title">
            {{ block.title }}
            <span class="bv-nar__act-count">{{ block.visitedCount }}/{{ block.total }}</span>
          </h4>
          <p v-if="block.goal !== undefined" class="bv-nar__goal">目标：{{ block.goal }}</p>
          <p v-if="block.exitCriteria !== undefined" class="bv-nar__exit">
            退出条件：{{ block.exitCriteria }}
          </p>

          <ul class="bv-nar__beats">
            <li
              v-for="beat in block.ahead"
              :key="beat.id"
              class="bv-nar__beat"
              :class="{ 'bv-nar__beat--current': beat.current }"
            >
              <span class="bv-nar__mark">{{ beat.current ? '▶' : '·' }}</span>
              <div class="bv-nar__beat-body">
                <span class="bv-nar__beat-title">{{ beat.title }}</span>
                <template v-if="audience === 'kp'">
                  <p v-if="beat.goal !== undefined" class="bv-nar__beat-line">
                    目标：{{ beat.goal }}
                  </p>
                  <p v-if="(beat.triggerHints?.length ?? 0) > 0" class="bv-nar__beat-line">
                    触发：{{ beat.triggerHints?.join('、') }}
                  </p>
                  <p v-if="(beat.checkHints?.length ?? 0) > 0" class="bv-nar__beat-line">
                    检定：{{ beat.checkHints?.join('、') }}
                  </p>
                  <p v-if="beat.onEnterHint !== undefined" class="bv-nar__beat-line">
                    进入：{{ beat.onEnterHint }}
                  </p>
                  <p v-if="beat.onResolveHint !== undefined" class="bv-nar__beat-line">
                    收束：{{ beat.onResolveHint }}
                  </p>
                </template>
              </div>
            </li>
          </ul>

          <details v-if="block.visited.length > 0" class="bv-nar__visited">
            <summary>已访问 {{ block.visited.length }} 个节点</summary>
            <ul class="bv-nar__beats">
              <li
                v-for="beat in block.visited"
                :key="beat.id"
                class="bv-nar__beat bv-nar__beat--done"
              >
                <span class="bv-nar__mark">✓</span>
                <span class="bv-nar__beat-title">{{ beat.title }}</span>
              </li>
            </ul>
          </details>
        </li>
      </ol>
    </template>
  </section>
</template>

<style scoped>
.bv-nar {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-2);
  min-width: 0;
  padding: var(--bv-space-3);
}

.bv-nar__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--bv-space-2);
  min-width: 0;
}

.bv-nar__title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--bv-text-primary);
}

.bv-nar__badge {
  padding: 0 6px;
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-pill);
  font-size: 11px;
  color: var(--bv-text-tertiary);
  white-space: nowrap;
}

.bv-nar__revert {
  margin-left: auto;
  padding: 2px 8px;
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-control);
  background: transparent;
  color: var(--bv-judge-fail);
  font-size: 12px;
  cursor: pointer;
}

.bv-nar__revert:disabled {
  opacity: 0.6;
  cursor: default;
}

.bv-nar__refresh {
  padding: 2px 8px;
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-control);
  background: transparent;
  color: var(--bv-text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.bv-nar__refresh:disabled {
  opacity: 0.6;
  cursor: default;
}

.bv-nar__error {
  margin: 0;
  color: var(--bv-judge-fail);
  font-size: 12px;
}

/* 内联回滚确认（不是弹窗） */
.bv-nar__confirm {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-1);
  min-width: 0;
  padding: var(--bv-space-2);
  border: 1px solid var(--bv-judge-fail);
  border-radius: var(--bv-radius-card);
  background: var(--bv-bg-inset);
}

.bv-nar__confirm-line {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--bv-text-secondary);
}

.bv-nar__confirm-line--lead {
  font-weight: 600;
  color: var(--bv-text-primary);
}

.bv-nar__confirm-actions {
  display: flex;
  gap: var(--bv-space-2);
  margin-top: var(--bv-space-1);
}

.bv-nar__danger,
.bv-nar__ghost {
  padding: 2px 10px;
  border-radius: var(--bv-radius-control);
  font-size: 12px;
  cursor: pointer;
}

.bv-nar__danger {
  border: 1px solid var(--bv-judge-fail);
  background: var(--bv-judge-fail);
  color: var(--bv-bg-canvas);
}

.bv-nar__danger:disabled,
.bv-nar__ghost:disabled {
  opacity: 0.6;
  cursor: default;
}

.bv-nar__ghost {
  border: 1px solid var(--bv-line-subtle);
  background: transparent;
  color: var(--bv-text-secondary);
}

.bv-nar__hint {
  margin: 0;
  color: var(--bv-text-tertiary);
  font-size: 12px;
  line-height: 1.5;
}

.bv-nar__now {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--bv-accent-lift);
  overflow: hidden;
  text-overflow: ellipsis;
}

.bv-nar__summary {
  margin: 0;
  font-size: 12px;
  color: var(--bv-text-secondary);
}

.bv-nar__by {
  color: var(--bv-text-tertiary);
}

.bv-nar__acts {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-2);
  margin: 0;
  padding: 0;
  list-style: none;
  min-width: 0;
}

.bv-nar__act {
  min-width: 0;
  padding: var(--bv-space-2);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  background: var(--bv-bg-inset);
}

.bv-nar__act--current {
  border-color: var(--bv-accent-press);
  background: var(--bv-bg-elevated);
}

.bv-nar__act-title {
  display: flex;
  align-items: baseline;
  gap: var(--bv-space-2);
  margin: 0 0 var(--bv-space-1);
  font-size: 13px;
  font-weight: 600;
  color: var(--bv-text-primary);
}

.bv-nar__act-count {
  margin-left: auto;
  font-size: 11px;
  font-weight: 400;
  color: var(--bv-text-tertiary);
}

.bv-nar__goal,
.bv-nar__exit {
  margin: 0 0 var(--bv-space-1);
  font-size: 12px;
  line-height: 1.5;
  color: var(--bv-text-secondary);
}

.bv-nar__exit {
  color: var(--bv-text-tertiary);
}

.bv-nar__beats {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
  min-width: 0;
}

.bv-nar__beat {
  display: flex;
  gap: 6px;
  min-width: 0;
  padding: 2px 4px;
  border-radius: var(--bv-radius-control);
}

.bv-nar__beat--current {
  background: rgba(199, 150, 64, 0.14);
}

.bv-nar__beat--done .bv-nar__beat-title {
  color: var(--bv-text-tertiary);
}

.bv-nar__mark {
  flex: 0 0 auto;
  width: 12px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--bv-accent);
}

.bv-nar__beat-body {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.bv-nar__beat-title {
  font-size: 12px;
  line-height: 1.6;
  color: var(--bv-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bv-nar__beat-line {
  margin: 0;
  font-size: 11px;
  line-height: 1.55;
  color: var(--bv-text-secondary);
}

.bv-nar__visited {
  margin-top: var(--bv-space-1);
  font-size: 12px;
  color: var(--bv-text-tertiary);
}

.bv-nar__visited summary {
  cursor: pointer;
}
</style>
