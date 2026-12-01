<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { readAdminToken } from '../admin-token.js';
import { adminRequestOrThrow } from '../http.js';
import { useSessionStore } from '../stores/session';
import {
  buildSearchQuery,
  candidateHintOf,
  candidateMembers,
  formatCostCny,
  formatHitKeywords,
  formatIsoShort,
  formatLatency,
  formatPercent,
  formatSearchContent,
  formatSearchHit,
  formatTokenCount,
  parseSettingsDraft,
  sessionStateLabel,
  summarizeTrace,
  type SettingsDraft,
} from '../kp-console.js';
import type { GlobalIndexEntry } from '@behindveil/shared';
import LlmSettingsPanel from './LlmSettingsPanel.vue';

/**
 * KP 控制台（T-M6-04/05，FR-13 / R-02）：房间页右栏的第三个标签，不是独立页面——
 * KP 不离开消息流就能核对 prompt 组装、调参数、管会话、看开销。
 *
 * 分工：房内数据一律走 Socket（前端不带 X-Admin-Token），只有管理性质的
 * 会话管理 / 参数设置走 REST，令牌由 KP 自己填一次（见 admin-token.ts）。
 */

const store = useSessionStore();

const moduleId = ref('');
/** 输入框草稿：**不回填已存的令牌**（那是秘密，不该出现在明文输入框里） */
const tokenDraft = ref('');

// ---- 剧本选择（2026-10-08 可用性改造）----
// 原来是让 KP 手填「模组 ID」——没人知道 ID 从哪来。现在列已装载的剧本供选，
// 一台新机器连剧本都没有时给「一键装载示例」，先跑起来再说。
const RULEBOOK_LABEL: Record<string, string> = {
  coc7: '克苏鲁 7 版',
  dnd5e: '龙与地下城 5e',
  generic: '通用规则',
};

const modulesReady = ref(false);
const moduleNotice = ref('');

function rulebookLabel(id: string): string {
  return RULEBOOK_LABEL[id] ?? id;
}

async function refreshModules(force = false): Promise<void> {
  if (modulesReady.value && !force) return;
  await store.loadModules();
  modulesReady.value = true;
  // 空手进来的人不该面对一个空下拉：有剧本就默认选中第一个
  if (!moduleId.value && store.modules.length > 0) moduleId.value = store.modules[0]!.id;
}

async function installSamples(): Promise<void> {
  moduleNotice.value = '正在装载示例剧本…';
  const message = await store.installSampleModules();
  await refreshModules(true);
  moduleNotice.value = message === '' ? store.error || '装载失败' : message;
}

// 令牌换了要重拉（管理面 401 时列表是空的），挂载时先拉一次
onMounted(() => void refreshModules());

// ---- 角色认领现状（只读概览；真正的认领动作在「角色卡」标签）----
/** 成员已认领的角色名；未认领返回 undefined（时间线里 KP 也就没法点名） */
function pcNameOf(memberId: string): string | undefined {
  const pc = store.stateBoard?.pcs?.[memberId];
  if (!pc) return undefined;
  const name = (pc.sheet as { name?: unknown }).name;
  return typeof name === 'string' && name !== '' ? name : undefined;
}

const showLlm = ref(false);
watch(
  () => store.hasAdminToken,
  () => {
    modulesReady.value = false;
    void refreshModules();
  },
);

// ---- Host 转让 / 副 Host（T-M8-06，FR-26）----
const hostTokenDraft = ref('');
const transferTarget = ref('');
const coHostTarget = ref('');
const hostNotice = ref('');
const hostError = ref('');

/**
 * 可接任/可授副 Host 的候选（玩家、非本人、**在线**）。
 * ⚠️ **在线过滤（M25 / P2-20 修的层次混用）**：此前直接拿**持久化名册**当「在线」列出来，
 * 离线成员也出现在标着「（在线）」的下拉里、点了被服务端 400「该成员当前不在线」。
 * 逻辑抽在 `kp-console.ts`（可单测）：候选 = 名册 ∩ 服务端下发的在线集合；
 * 未知（旧服务端）时不过滤，但**措辞同步退回不带「（在线）」**（见 `candidateHintOf`）。
 */
const transferableMembers = computed(() =>
  candidateMembers(store.members, store.memberId, store.onlineMemberIds),
);

/** 占位/空态文案：都知道就写「在线」，不知道就不写（同一个函数保证两处一致） */
const transferHint = computed(() =>
  candidateHintOf(store.onlineMemberIds, 'transfer', transferableMembers.value.length === 0),
);
/** 下拉下面那行提示用**完整句**（下拉里只放短句，避免被截断成「…可」） */
const transferNote = computed(() =>
  candidateHintOf(store.onlineMemberIds, 'transfer', transferableMembers.value.length === 0, true),
);
const coHostHint = computed(() =>
  candidateHintOf(store.onlineMemberIds, 'cohost', transferableMembers.value.length === 0),
);
const coHostNote = computed(() =>
  candidateHintOf(store.onlineMemberIds, 'cohost', transferableMembers.value.length === 0, true),
);

async function hostApi(path: string, method: 'POST' | 'PUT', body: unknown): Promise<void> {
  const res = await fetch(`/rooms/${store.roomId}/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const message =
      typeof payload === 'object' &&
      payload !== null &&
      typeof (payload as { message?: unknown }).message === 'string'
        ? (payload as { message: string }).message
        : `请求失败（${res.status}）`;
    throw new Error(message);
  }
}

async function doTransfer(): Promise<void> {
  if (!transferTarget.value || !hostTokenDraft.value) return;
  hostError.value = '';
  try {
    await hostApi('host-transfer', 'POST', {
      hostToken: hostTokenDraft.value,
      toMemberId: transferTarget.value,
    });
    const name =
      store.members.find((m) => m.id === transferTarget.value)?.name ?? transferTarget.value;
    hostNotice.value = `已转让给 ${name}——你的 hostToken 已失效，本页现为玩家身份。`;
    hostTokenDraft.value = '';
    transferTarget.value = '';
    store.role = 'player'; // 服务端已降级本连接 presence，前端同步
  } catch (error) {
    hostError.value = error instanceof Error ? error.message : '转让失败';
  }
}

async function doSetCoHost(memberId: string | null): Promise<void> {
  hostError.value = '';
  try {
    await hostApi('co-host', 'PUT', { hostToken: hostTokenDraft.value, memberId });
    hostNotice.value = memberId === null ? '副 Host 已撤销' : '副 Host 已设置';
  } catch (error) {
    hostError.value = error instanceof Error ? error.message : '操作失败';
  }
}

const activeSession = computed(
  () => store.sessions.find((session) => session.id === store.activeSessionId) ?? null,
);
const currentSettings = computed(() => activeSession.value?.settings ?? null);

const draft = ref<SettingsDraft>({
  temperature: '',
  maxHistoryMessages: '',
  worldBookBudgetTokens: '',
  nat20Rule: 'attack_only',
});
// 读到会话设置即回填表单；KP 手改后只有与当前值不同的字段会进 patch
watch(
  currentSettings,
  (settings) => {
    if (!settings) return;
    draft.value = {
      temperature: String(settings.temperature),
      maxHistoryMessages: String(settings.maxHistoryMessages),
      worldBookBudgetTokens: String(settings.worldBookBudgetTokens),
      nat20Rule: settings.nat20Rule ?? 'attack_only',
    };
  },
  { immediate: true },
);

const parsed = computed(() => parseSettingsDraft(draft.value, currentSettings.value));
const canSaveSettings = computed(
  () => parsed.value.ok && Object.keys(parsed.value.patch).length > 0 && !!store.activeSessionId,
);

const summary = computed(() => (store.preview ? summarizeTrace(store.preview) : null));
const tokenTotal = computed(() => {
  const metrics = store.metrics;
  return metrics === null ? null : metrics.llm.tokensIn + metrics.llm.tokensOut;
});

function saveToken(): void {
  store.setAdminToken(tokenDraft.value);
}

function startSession(): void {
  const id = moduleId.value.trim();
  if (!id) return;
  store.startSession(id);
  moduleId.value = '';
}

async function saveSettings(): Promise<void> {
  if (!store.activeSessionId) return;
  await store.saveSessionSettings(store.activeSessionId, parsed.value.patch);
}

/** 刷新列表后表单会跟着回填，省掉「保存后还要手动刷」的一步 */
async function refreshSessions(): Promise<void> {
  await store.loadSessions();
}

// ---- 跨房间检索（v3 T-M11-05，FR-34）----
/** 默认只在本房搜；勾上「全部房间」才跨团（索引是 Host 视角完整版，含暗骰行） */
const searchQuery = ref('');
const searchAllRooms = ref(false);
const searchHits = ref<GlobalIndexEntry[]>([]);
const searchNotice = ref('');
const searchError = ref('');
const searchLoading = ref(false);

async function doSearch(): Promise<void> {
  const qs = buildSearchQuery(
    searchQuery.value,
    searchAllRooms.value ? undefined : store.roomId,
    50,
  );
  if (qs === null) {
    searchError.value = '请输入关键词';
    return;
  }
  searchError.value = '';
  searchNotice.value = '';
  searchLoading.value = true;
  try {
    const payload = await adminRequestOrThrow<{ hits?: unknown }>(
      `/search${qs}`,
      {},
      { adminToken: readAdminToken() },
    );
    const hits = payload.hits;
    searchHits.value = Array.isArray(hits) ? (hits as GlobalIndexEntry[]) : [];
    searchNotice.value =
      searchHits.value.length === 0 ? '没有命中——索引只含本服务落盘的消息。' : '';
  } catch (error) {
    searchHits.value = [];
    searchError.value = error instanceof Error ? error.message : '检索失败';
  } finally {
    searchLoading.value = false;
  }
}
</script>

<template>
  <div class="bv-kp">
    <p v-if="!store.canHost" class="bv-kp__hint">KP 控制台仅 Host / 副 Host 可见。</p>

    <template v-else>
      <!-- 管理令牌：REST 侧会话管理的入口 -->
      <section class="bv-kp__block">
        <h3 class="bv-kp__title">管理令牌</h3>
        <p class="bv-kp__hint">
          会话列表 / 结束 / 切换 / 参数保存走管理面 REST，需要
          X-Admin-Token。令牌只存会话级存储，关标签页即失效。
        </p>
        <div class="bv-kp__row">
          <input
            v-model="tokenDraft"
            class="bv-kp__input"
            type="password"
            placeholder="X-Admin-Token"
            autocomplete="off"
            @keydown.enter="saveToken"
          />
          <button class="bv-kp__btn" type="button" @click="saveToken">
            {{ store.hasAdminToken ? '更新' : '填入' }}
          </button>
        </div>
        <p class="bv-kp__hint">
          {{
            store.hasAdminToken
              ? '令牌已填入，会话管理可用'
              : '这台服务器多半没设管理令牌（不用填，功能直接可用）；若点下面的按钮提示「需要管理令牌」，再回来填'
          }}
        </p>
        <div class="bv-kp__row">
          <button class="bv-kp__btn bv-kp__btn--ghost" type="button" @click="showLlm = true">
            ⚙ AI 模型设置（换模型 / 换密钥）
          </button>
        </div>
      </section>

      <!-- Host 转让 / 副 Host（T-M8-06，FR-26）：hostToken 授权的一次性管理操作 -->
      <section class="bv-kp__block">
        <h3 class="bv-kp__title">Host 转让 / 副 Host</h3>
        <label class="bv-kp__field">
          <span>hostToken（建房时下发，授权用）</span>
          <input
            v-model="hostTokenDraft"
            class="bv-kp__input bv-kp__mono"
            type="password"
            autocomplete="off"
          />
        </label>
        <div class="bv-kp__row">
          <select v-model="transferTarget" class="bv-kp__input">
            <!--
              「（在线）」只在**真的知道**在线态时写（`candidateHintOf` 判 `onlineMemberIds !== null`）：旧服务端不带该字段时
              退回中性措辞「选择接任成员」——**不确定就不许写「在线」**（M25 / P2-20）。
            -->
            <option value="" disabled>
              {{ transferHint }}
            </option>
            <option v-for="m in transferableMembers" :key="m.id" :value="m.id">{{ m.name }}</option>
          </select>
          <button
            class="bv-kp__btn"
            type="button"
            :disabled="!transferTarget || !hostTokenDraft"
            @click="doTransfer"
          >
            转让 Host
          </button>
        </div>
        <p class="bv-kp__hint">
          转让后你的 hostToken 立即轮换失效；对方凭成员身份重连即恢复 Host（本页同步变回玩家）。
        </p>
        <!-- 空态：一个可接任的人都没有时**当场说清**，而不是让 KP 点了才被服务端拒（M25 / P2-20） -->
        <p v-if="transferableMembers.length === 0" class="bv-kp__hint">
          {{ transferNote }}
        </p>
        <div class="bv-kp__row">
          <select v-model="coHostTarget" class="bv-kp__input">
            <option value="" disabled>
              {{ coHostHint }}
            </option>
            <option v-for="m in transferableMembers" :key="m.id" :value="m.id">{{ m.name }}</option>
          </select>
          <button
            class="bv-kp__btn bv-kp__btn--ghost"
            type="button"
            :disabled="!coHostTarget || !hostTokenDraft"
            @click="doSetCoHost(coHostTarget)"
          >
            设为副 Host
          </button>
          <button
            class="bv-kp__btn bv-kp__btn--ghost"
            type="button"
            :disabled="!hostTokenDraft"
            @click="doSetCoHost(null)"
          >
            撤销副 Host
          </button>
        </div>
        <p class="bv-kp__hint">
          副 Host 与 Host 同享快照与状态编辑权限（掉线代行），不发新 token。
        </p>
        <p v-if="transferableMembers.length === 0" class="bv-kp__hint">
          {{ coHostNote }}
        </p>
        <p v-if="hostNotice" class="bv-kp__hint">{{ hostNotice }}</p>
        <p v-if="hostError" class="bv-kp__err">{{ hostError }}</p>
      </section>

      <!-- 会话管理：开团 / 结束 / 切换活跃（连载复播） -->
      <section class="bv-kp__block">
        <h3 class="bv-kp__title">开团 / 会话管理</h3>

        <label class="bv-kp__field">
          <span>剧本（这一场跑什么）</span>
          <select v-model="moduleId" class="bv-kp__input">
            <option v-if="store.modules.length === 0" value="">（还没有剧本）</option>
            <option v-for="mod in store.modules" :key="mod.id" :value="mod.id">
              {{ mod.name }} · {{ rulebookLabel(mod.rulebook) }}
            </option>
          </select>
        </label>

        <div v-if="store.modules.length === 0" class="bv-kp__empty">
          <p class="bv-kp__hint">
            还没有剧本。剧本 = 这一场的设定、KP 人设与开局状态，开团必须选一个。
          </p>
          <button
            v-if="store.samplesAvailable"
            class="bv-kp__btn"
            type="button"
            :disabled="store.modulesLoading"
            @click="installSamples"
          >
            {{ store.modulesLoading ? '读取中…' : '装载内置示例剧本' }}
          </button>
          <p v-else class="bv-kp__hint">
            这台机器没带内置示例。把模组文件夹放到服务端 <code>data/modules/</code> 下即可。
          </p>
        </div>

        <p v-if="moduleNotice" class="bv-kp__hint">{{ moduleNotice }}</p>

        <div class="bv-kp__row">
          <button
            class="bv-kp__btn"
            type="button"
            :disabled="!moduleId.trim()"
            @click="startSession"
          >
            {{ store.activeSessionId ? '开新场次' : '用这个剧本开团' }}
          </button>
        </div>
        <div class="bv-kp__row">
          <button
            class="bv-kp__btn bv-kp__btn--ghost"
            type="button"
            :disabled="store.sessionsLoading"
            @click="refreshSessions"
          >
            {{ store.sessionsLoading ? '读取中…' : '刷新会话列表' }}
          </button>
        </div>
        <p v-if="store.sessions.length === 0" class="bv-kp__hint">
          还没有会话数据（先填令牌再刷新）。
        </p>
        <ul v-else class="bv-kp__list">
          <li v-for="session in store.sessions" :key="session.id" class="bv-kp__session">
            <div class="bv-kp__row">
              <code class="bv-kp__mono">{{ session.id }}</code>
              <span
                class="bv-kp__badge"
                :class="{ 'bv-kp__badge--live': session.endedAt === null }"
              >
                {{ sessionStateLabel(session) }}
              </span>
            </div>
            <p class="bv-kp__hint">
              {{ session.moduleRef }} · 开团 {{ formatIsoShort(session.startedAt) }}
            </p>
            <div class="bv-kp__row">
              <button
                class="bv-kp__btn bv-kp__btn--ghost"
                type="button"
                :disabled="session.id === store.activeSessionId"
                @click="store.activateSession(session.id)"
              >
                {{ session.id === store.activeSessionId ? '当前活跃' : '切换为活跃' }}
              </button>
              <button
                class="bv-kp__btn bv-kp__btn--ghost"
                type="button"
                :disabled="session.endedAt !== null"
                @click="store.endSession(session.id)"
              >
                结束
              </button>
            </div>
          </li>
        </ul>

        <!-- 角色认领现状（2026-10-08 可用性改造）：只读概览，认领动作在「角色卡」标签 -->
        <h4 class="bv-kp__sub">角色认领</h4>
        <ul class="bv-kp__list">
          <li v-for="member in store.members" :key="member.id" class="bv-kp__row">
            <span class="bv-kp__hint">{{ member.name }}</span>
            <span
              class="bv-kp__badge"
              :class="{ 'bv-kp__badge--live': pcNameOf(member.id) !== undefined }"
            >
              {{ pcNameOf(member.id) ?? '未认领' }}
            </span>
          </li>
        </ul>
        <p class="bv-kp__hint">
          认领与改数值在右边的「角色卡」标签：导入角色卡 PNG，或填速建表，再绑到成员。
        </p>
      </section>

      <!-- 跨房间检索（FR-34）：事后找「那句话发生在哪个团」，走管理面只读索引 -->
      <section class="bv-kp__block">
        <h3 class="bv-kp__title">跨房间检索</h3>
        <p class="bv-kp__hint">
          搜全部已落盘消息（含本房以外的团）。需要管理令牌；结果是 Host 视角完整版，含暗骰行。
        </p>
        <div class="bv-kp__row">
          <input
            v-model="searchQuery"
            class="bv-kp__input"
            placeholder="关键词"
            @keydown.enter="doSearch"
          />
          <button
            class="bv-kp__btn"
            type="button"
            :disabled="searchLoading || !searchQuery.trim()"
            @click="doSearch"
          >
            {{ searchLoading ? '检索中…' : '检索' }}
          </button>
        </div>
        <label class="bv-kp__check">
          <input v-model="searchAllRooms" type="checkbox" />
          <span>搜索全部房间（不勾则只看本房）</span>
        </label>
        <p v-if="searchError" class="bv-kp__err">{{ searchError }}</p>
        <p v-else-if="searchNotice" class="bv-kp__hint">{{ searchNotice }}</p>
        <ul v-if="searchHits.length > 0" class="bv-kp__list">
          <li v-for="hit in searchHits" :key="`${hit.roomId}:${hit.sessionId}:${hit.seq}`">
            <div class="bv-kp__kv">
              <span>{{ formatSearchHit(hit) }}</span>
              <span class="bv-kp__mono">{{ formatIsoShort(hit.ts) }}</span>
            </div>
            <p class="bv-kp__hit">
              <span v-if="hit.hidden" class="bv-kp__badge">暗骰</span>
              <span class="bv-kp__keys">{{ formatSearchContent(hit) }}</span>
            </p>
          </li>
        </ul>
      </section>

      <!-- prompt 预览全量：各阶段用量 / 世界书命中 / 裁剪 / 硬顶 / messages 全文 -->
      <section class="bv-kp__block">
        <h3 class="bv-kp__title">Prompt 预览</h3>
        <button
          class="bv-kp__btn"
          type="button"
          :disabled="!store.activeSessionId || store.previewLoading"
          @click="store.requestPreview()"
        >
          {{ store.previewLoading ? '生成中…' : '生成预览' }}
        </button>

        <template v-if="summary">
          <h4 class="bv-kp__sub">各阶段 token</h4>
          <ul class="bv-kp__list">
            <li v-for="stage in summary.stages" :key="stage.name" class="bv-kp__kv">
              <span>{{ stage.label }}</span>
              <span class="bv-kp__mono">{{ formatTokenCount(stage.tokenCount) }}</span>
            </li>
          </ul>

          <h4 class="bv-kp__sub">世界书命中（{{ summary.hits.length }}）</h4>
          <p v-if="summary.hits.length === 0" class="bv-kp__hint">无命中条目</p>
          <ul v-else class="bv-kp__list">
            <li v-for="hit in summary.hits" :key="hit.uid" class="bv-kp__hit">
              <span class="bv-kp__mono">#{{ hit.uid }}</span>
              <span v-if="hit.kpOnly" class="bv-kp__badge">KP</span>
              <span v-if="!hit.included" class="bv-kp__badge bv-kp__badge--dropped">被裁</span>
              <span class="bv-kp__keys">{{ formatHitKeywords(hit) }}</span>
            </li>
          </ul>

          <h4 class="bv-kp__sub">预算裁剪</h4>
          <p class="bv-kp__hint">
            预算
            <span class="bv-kp__mono">{{ formatTokenCount(summary.budget.budgetTokens) }}</span> ·
            已用
            <span class="bv-kp__mono">{{ formatTokenCount(summary.budget.usedTokens) }}</span> ·
            装入 {{ summary.budget.includedUids.length }} 条 · 被裁
            {{ summary.budget.droppedUids.length }} 条<template
              v-if="summary.budget.droppedUids.length > 0"
            >
              （<span class="bv-kp__mono">{{
                summary.budget.droppedUids.map((uid) => `#${uid}`).join('、')
              }}</span
              >）</template
            >
          </p>

          <h4 class="bv-kp__sub">历史裁剪</h4>
          <p class="bv-kp__hint">
            共 {{ summary.history.total }} 条 · 保留
            <span class="bv-kp__mono">{{ summary.history.kept }}</span> · 裁掉
            {{ summary.history.trimmed
            }}<template v-if="summary.history.synopsisInjected"> · 已注入梗概</template>
          </p>

          <h4 class="bv-kp__sub">硬顶校验</h4>
          <p class="bv-kp__hint">
            总 <span class="bv-kp__mono">{{ formatTokenCount(summary.validate.totalTokens) }}</span>
            <template v-if="summary.validate.hardCap !== null">
              / 硬顶
              <span class="bv-kp__mono">{{ formatTokenCount(summary.validate.hardCap) }}</span>
            </template>
            <span v-if="summary.validate.overBudget" class="bv-kp__over"> · 超限</span>
            <template v-if="summary.validate.fallbackRounds > 0">
              · 回退 {{ summary.validate.fallbackRounds }} 轮
            </template>
          </p>

          <h4 class="bv-kp__sub">最终 messages（{{ summary.messages.length }}）</h4>
          <details v-for="(message, index) in summary.messages" :key="index" class="bv-kp__msg">
            <summary>{{ message.role }} · {{ formatTokenCount(message.charCount) }} 字</summary>
            <pre>{{ message.content }}</pre>
          </details>
        </template>
        <p v-else class="bv-kp__hint">
          开团后可预览每次 AI 请求的 prompt 组装（各阶段 token、世界书命中、最终 messages）。
        </p>
      </section>

      <!-- LLM 参数：temperature / 裁剪窗 / 世界书预算 -->
      <section class="bv-kp__block">
        <h3 class="bv-kp__title">LLM 参数</h3>
        <p v-if="!currentSettings" class="bv-kp__hint">
          读取当前设置需要先填入管理令牌并刷新会话列表；拿不到当前值时填写即照发。
        </p>

        <label class="bv-kp__field">
          <span>temperature（0–2）</span>
          <input
            v-model="draft.temperature"
            class="bv-kp__input bv-kp__mono"
            type="number"
            step="0.1"
            min="0"
            max="2"
          />
        </label>
        <p v-if="parsed.errors.temperature" class="bv-kp__err">{{ parsed.errors.temperature }}</p>

        <label class="bv-kp__field">
          <span>裁剪窗 maxHistoryMessages（正整数）</span>
          <input
            v-model="draft.maxHistoryMessages"
            class="bv-kp__input bv-kp__mono"
            type="number"
            step="1"
            min="1"
          />
        </label>
        <p v-if="parsed.errors.maxHistoryMessages" class="bv-kp__err">
          {{ parsed.errors.maxHistoryMessages }}
        </p>

        <label class="bv-kp__field">
          <span>世界书预算 worldBookBudgetTokens（非负整数）</span>
          <input
            v-model="draft.worldBookBudgetTokens"
            class="bv-kp__input bv-kp__mono"
            type="number"
            step="100"
            min="0"
          />
        </label>
        <p v-if="parsed.errors.worldBookBudgetTokens" class="bv-kp__err">
          {{ parsed.errors.worldBookBudgetTokens }}
        </p>

        <label class="bv-kp__field">
          <span>nat20 / nat1 适用面（5e）</span>
          <select v-model="draft.nat20Rule" class="bv-kp__input">
            <option value="attack_only">仅攻击骰（官方口径）</option>
            <option value="all_d20">所有 d20 检定（桌面房规）</option>
          </select>
        </label>
        <p class="bv-kp__hint">
          COC 房改这项不影响判定；5e 房里它决定 nat20 必中 / nat1 必失是否覆盖属性检定与豁免。
        </p>

        <button class="bv-kp__btn" type="button" :disabled="!canSaveSettings" @click="saveSettings">
          保存并生效
        </button>
        <p class="bv-kp__hint">保存后写回 session.json，下一次 AI 调用即生效。</p>
      </section>

      <!-- token 累计与成本（R-02 防控） -->
      <section class="bv-kp__block">
        <h3 class="bv-kp__title">Token 与成本（本会话）</h3>
        <button
          class="bv-kp__btn"
          type="button"
          :disabled="!store.activeSessionId || store.metricsLoading"
          @click="store.requestMetrics()"
        >
          {{ store.metricsLoading ? '读取中…' : '刷新指标' }}
        </button>

        <template v-if="store.metrics">
          <ul class="bv-kp__list">
            <li class="bv-kp__kv">
              <span>输入 tokens</span>
              <span class="bv-kp__mono">{{ formatTokenCount(store.metrics.llm.tokensIn) }}</span>
            </li>
            <li class="bv-kp__kv">
              <span>输出 tokens</span>
              <span class="bv-kp__mono">{{ formatTokenCount(store.metrics.llm.tokensOut) }}</span>
            </li>
            <li class="bv-kp__kv">
              <span>合计</span>
              <span class="bv-kp__mono">{{ formatTokenCount(tokenTotal ?? 0) }}</span>
            </li>
            <li class="bv-kp__kv">
              <span>估算费用</span>
              <span class="bv-kp__mono">{{ formatCostCny(store.metrics.cost.estimatedCny) }}</span>
            </li>
            <li class="bv-kp__kv">
              <span>LLM 调用 / 失败</span>
              <span class="bv-kp__mono">
                {{ store.metrics.llm.calls }} / {{ store.metrics.llm.failures }}
              </span>
            </li>
            <li class="bv-kp__kv">
              <span>延迟 p50 / p95</span>
              <span class="bv-kp__mono">
                {{ formatLatency(store.metrics.llm.latencyMs.p50) }} /
                {{ formatLatency(store.metrics.llm.latencyMs.p95) }}
              </span>
            </li>
            <li class="bv-kp__kv">
              <span>延迟 max / avg</span>
              <span class="bv-kp__mono">
                {{ formatLatency(store.metrics.llm.latencyMs.max) }} /
                {{ formatLatency(store.metrics.llm.latencyMs.avg) }}
              </span>
            </li>
            <li class="bv-kp__kv">
              <span>指令成功率</span>
              <span class="bv-kp__mono">
                {{ formatPercent(store.metrics.directives.rate) }}（{{
                  store.metrics.directives.successes
                }}/{{ store.metrics.directives.attempts }}）
              </span>
            </li>
            <li class="bv-kp__kv">
              <span>掷骰 / 暗骰</span>
              <span class="bv-kp__mono">
                {{ store.metrics.dice.total }} / {{ store.metrics.dice.hidden }}
              </span>
            </li>
          </ul>
          <p class="bv-kp__hint">
            会话 <span class="bv-kp__mono">{{ store.metrics.sessionId }}</span>
          </p>
        </template>
        <p v-else class="bv-kp__hint">尚未读取指标。</p>
      </section>
    </template>
  </div>

  <LlmSettingsPanel v-if="showLlm" @close="showLlm = false" />
</template>

<style scoped>
/* 配色只取 tokens.css 变量；数值一律用 --bv-font-mono（等宽，便于对齐核对） */
.bv-kp {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-4);
  font-size: 13px;
}
.bv-kp__block {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-2);
  padding-bottom: var(--bv-space-4);
  border-bottom: 1px solid var(--bv-line-subtle);
}
.bv-kp__block:last-child {
  border-bottom: none;
  padding-bottom: 0;
}
.bv-kp__title {
  margin: 0;
  font-size: 12px;
  letter-spacing: 0.1em;
  color: var(--bv-text-tertiary);
}
.bv-kp__sub {
  margin: var(--bv-space-2) 0 0;
  font-size: 12px;
  color: var(--bv-text-secondary);
}
.bv-kp__hint {
  margin: 0;
  font-size: 12px;
  color: var(--bv-text-tertiary);
}
.bv-kp__row {
  display: flex;
  align-items: center;
  gap: var(--bv-space-2);
}
.bv-kp__list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-1);
}
.bv-kp__kv {
  display: flex;
  justify-content: space-between;
  gap: var(--bv-space-2);
  font-size: 12px;
  color: var(--bv-text-secondary);
}
.bv-kp__session {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-1);
  padding: var(--bv-space-2);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  background: var(--bv-bg-elevated);
}
.bv-kp__hit {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--bv-space-1);
  font-size: 12px;
  color: var(--bv-text-secondary);
}
.bv-kp__keys {
  color: var(--bv-text-tertiary);
}
.bv-kp__input {
  flex: 1;
  min-width: 0;
  padding: var(--bv-space-2);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-control);
  background: var(--bv-bg-elevated);
  color: var(--bv-text-primary);
  font: inherit;
}
.bv-kp__field {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-1);
  font-size: 12px;
  color: var(--bv-text-secondary);
}
.bv-kp__check {
  display: flex;
  align-items: center;
  gap: var(--bv-space-2);
  font-size: 12px;
  color: var(--bv-text-secondary);
}
.bv-kp__btn {
  padding: var(--bv-space-2) var(--bv-space-3);
  border: none;
  border-radius: var(--bv-radius-control);
  background: var(--bv-accent);
  color: var(--bv-bg-canvas);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
.bv-kp__btn--ghost {
  border: 1px solid var(--bv-line-strong);
  background: transparent;
  color: var(--bv-text-secondary);
  font-weight: 400;
}
.bv-kp__btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.bv-kp__badge {
  padding: 1px var(--bv-space-2);
  border-radius: var(--bv-radius-pill);
  background: var(--bv-bg-sunken);
  color: var(--bv-text-tertiary);
  font-size: 11px;
}
.bv-kp__badge--live {
  background: var(--bv-accent);
  color: var(--bv-bg-canvas);
}
.bv-kp__badge--dropped {
  border: 1px solid var(--bv-line-strong);
}
.bv-kp__mono {
  font-family: var(--bv-font-mono);
}
.bv-kp__over,
.bv-kp__err {
  color: var(--bv-accent-lift);
}
.bv-kp__err {
  margin: 0;
  font-size: 11px;
}
.bv-kp__msg {
  font-size: 12px;
  color: var(--bv-text-secondary);
}
/* 剧本选择 / 角色概览（2026-10-08 可用性改造） */
.bv-kp__field {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-2);
  font-size: 12px;
  color: var(--bv-text-secondary);
}
.bv-kp__empty {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-2);
  padding: var(--bv-space-3);
  border: 1px dashed var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
}
.bv-kp__msg pre {
  margin: var(--bv-space-1) 0 0;
  padding: var(--bv-space-2);
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  background: var(--bv-bg-elevated);
  font-size: 11px;
}
</style>
