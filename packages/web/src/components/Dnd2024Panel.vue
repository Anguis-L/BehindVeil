<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { readAdminToken } from '../admin-token';
import { useSessionStore } from '../stores/session';
import {
  adviseSubjectsOf,
  abilitiesOf,
  combatRows,
  fetchCombatAdvice,
  fetchLevelUpAdvice,
  levelUpPc,
  levelUpRows,
  type AdviceRow,
  type LevelUpApplied,
} from '../dnd2024';

/**
 * 规则辅助面板（M16 前端）。
 *
 * 把 5e 2024 的四件事搬到界面上：
 * 1. 这个角色升到下一级会拿到什么（确定值）；
 * 2. 该往哪加点 / 拿什么专长 / 选什么子职（带理由的推荐）；
 * 3. 当前这场仗该怎么打（局面评估 + 动作建议）；
 * 4. **真的把等级加上去**（M25 / P0-2，仅 Host）。
 *
 * 前三条是「建议」，第四条是「写卡」——升级按钮只出现在 Host 侧，且确认框里显示的是
 * 服务端算出来的数值（`derived`），前端不做任何规则计算。所有数字都来自服务端的规则接口，
 * 面板只负责展示，避免「界面算一套、服务端算一套」的两份真相。
 */

const store = useSessionStore();

/** 升级是 Host 的管理动作；副 Host 服务端同权 → 用 `canHost`（M25 / P2-3） */
const isHost = computed(() => store.canHost);

const board = ref<Awaited<ReturnType<typeof loadBoard>>>(null);
const selected = ref<string>('');
const levelUp = ref<ReturnType<typeof levelUpRows> | null>(null);
const combat = ref<ReturnType<typeof combatRows> | null>(null);
const busy = ref<'level' | 'combat' | 'apply' | null>(null);
const error = ref('');
/** 升级确认是否展开（内联确认，不用弹窗——本仓惯例：确认不给二次弹窗） */
const confirming = ref(false);
/** 刚完成的升级结果（服务端摘要） */
const applied = ref<LevelUpApplied | null>(null);

async function loadBoard(): Promise<{ pcs?: Record<string, unknown> } | null> {
  if (store.roomId === '') return null;
  try {
    const res = await fetch(`/rooms/${store.roomId}/state`);
    if (!res.ok) return null;
    const data = (await res.json()) as { stateBoard?: { pcs?: Record<string, unknown> } };
    return data.stateBoard ?? null;
  } catch {
    return null;
  }
}

const subjects = computed(() => adviseSubjectsOf(board.value as never));
const current = computed(() => subjects.value.find((s) => s.key === selected.value) ?? null);

async function refresh(): Promise<void> {
  board.value = await loadBoard();
  if (selected.value === '' && subjects.value.length > 0) {
    selected.value = subjects.value[0]!.key;
  }
}

watch(
  () => store.activeSessionId,
  () => {
    void refresh();
  },
  { immediate: true },
);

watch(selected, () => {
  levelUp.value = null;
  combat.value = null;
  error.value = '';
  confirming.value = false;
  applied.value = null;
});

/** 当前角色的职业/等级（用于预览） */
const preview = computed(() => current.value);

/** 升级按钮文案；等级只在服务端权威数据里（这里只加一，用于显示目标等级） */
const levelUpLabel = computed(() =>
  current.value === null ? '' : `升级到 ${current.value.level + 1} 级`,
);

async function askLevelUp(): Promise<void> {
  const subj = current.value;
  if (!subj) return;
  busy.value = 'level';
  error.value = '';
  try {
    const res = await fetchLevelUpAdvice(
      {
        classId: subj.classId,
        level: subj.level,
        abilities: abilitiesOf(board.value as never, subj.key),
      },
      { adminToken: readAdminToken() },
    );
    if (!res.ok || res.data === undefined) {
      error.value = res.message ?? '升级建议获取失败';
      levelUp.value = null;
      return;
    }
    levelUp.value = levelUpRows(res.data);
  } finally {
    busy.value = null;
  }
}

/**
 * 展开升级确认（第一步，不改任何东西）。
 *
 * 确认框里若已拉过升级建议，就顺带展示服务端的确定值（HP 上限/熟练加值/新特性）——
 * 那些数字来自 `/dnd2024/level-up/advice`，前端一个都不算。
 */
function startLevelUp(): void {
  confirming.value = true;
  applied.value = null;
  error.value = '';
}

/** 真的升级（第二步）：服务端算数值并写卡，成功后把状态板拉回来 */
async function confirmLevelUp(): Promise<void> {
  const subj = current.value;
  if (!subj || store.roomId === '') return;
  busy.value = 'apply';
  error.value = '';
  try {
    const res = await levelUpPc(store.roomId, subj.key, { adminToken: readAdminToken() });
    confirming.value = false;
    if (!res.ok || res.data === undefined) {
      error.value = res.message ?? '升级失败';
      return;
    }
    applied.value = res.data;
    // 建议是「升级前」的快照：等级已经变了，旧建议留着只会误导
    levelUp.value = null;
    // 写卡走的是 REST（不广播），本地把状态板拉回来，免得界面还停在旧等级
    await store.fetchState();
    await refresh();
  } finally {
    busy.value = null;
  }
}

async function askCombat(): Promise<void> {
  const subj = current.value;
  if (!subj || store.roomId === '') return;
  busy.value = 'combat';
  error.value = '';
  try {
    const res = await fetchCombatAdvice(store.roomId, subj.key, { adminToken: readAdminToken() });
    if (!res.ok || res.data === undefined) {
      error.value = res.message ?? '战斗建议获取失败';
      combat.value = null;
      return;
    }
    combat.value = combatRows(res.data);
  } finally {
    busy.value = null;
  }
}

function toneClass(tone: AdviceRow['tone'] | 'good' | 'warn' | 'bad'): string {
  return `bv-rules__tone bv-rules__tone--${tone}`;
}
</script>

<template>
  <section class="bv-rules">
    <header class="bv-rules__head">
      <h2 class="bv-rules__title">规则辅助（5e 2024）</h2>
      <button class="bv-rules__refresh" type="button" @click="refresh">刷新</button>
    </header>

    <p v-if="subjects.length === 0" class="bv-rules__empty">
      还没有带职业信息的角色。先在「角色卡」里载入一张带职业的角色卡（或载入预设卡），这里就会出现升级与战斗建议。
    </p>

    <template v-else>
      <label class="bv-rules__pick">
        <span>角色</span>
        <select v-model="selected">
          <option v-for="s in subjects" :key="s.key" :value="s.key">{{ s.label }}</option>
        </select>
      </label>

      <div class="bv-rules__actions">
        <button type="button" :disabled="busy !== null" @click="askLevelUp">
          {{ busy === 'level' ? '计算中…' : '看升级建议' }}
        </button>
        <button type="button" :disabled="busy !== null" @click="askCombat">
          {{ busy === 'combat' ? '分析中…' : '看战斗建议' }}
        </button>
        <!-- 升级写卡：仅 Host（升级是管理动作，玩家只能看建议） -->
        <button
          v-if="isHost && current"
          type="button"
          :disabled="busy !== null"
          title="把等级真的加上去（服务端重算熟练/生命值/法术位）"
          @click="startLevelUp"
        >
          {{ levelUpLabel }}
        </button>
      </div>

      <!-- 升级确认：内联展开（本仓惯例：确认不做二次弹窗），列出服务端将改什么 -->
      <div v-if="confirming && current" class="bv-rules__confirm">
        <p class="bv-rules__confirm-text">
          将把「{{ current.name }}」从 {{ current.level }} 级升到 {{ current.level + 1 }} 级： 等级
          +1、熟练加值与生命值上限按职业与体质重算、法术位按新等级重建（余额回满）。
          服务端结算，客户端不传数值。
        </p>
        <dl v-if="levelUp" class="bv-rules__derived">
          <div v-for="d in levelUp.derived" :key="d.label">
            <dt>{{ d.label }}</dt>
            <dd>{{ d.value }}</dd>
          </div>
        </dl>
        <div class="bv-rules__actions">
          <button type="button" :disabled="busy !== null" @click="confirmLevelUp">
            {{ busy === 'apply' ? '升级中…' : '确认升级' }}
          </button>
          <button
            type="button"
            class="bv-rules__cancel"
            :disabled="busy !== null"
            @click="confirming = false"
          >
            取消
          </button>
        </div>
      </div>

      <p v-if="error !== ''" class="bv-rules__error">{{ error }}</p>

      <!-- 升级已生效：显示服务端摘要（含 HP 变化、熟练加值、新法术位） -->
      <p v-if="applied" class="bv-rules__applied">{{ applied.summary }}</p>

      <!-- 升级建议 -->
      <article v-if="levelUp" class="bv-rules__card">
        <h3 class="bv-rules__headline">{{ levelUp.headline }}</h3>
        <dl class="bv-rules__derived">
          <div v-for="d in levelUp.derived" :key="d.label">
            <dt>{{ d.label }}</dt>
            <dd>{{ d.value }}</dd>
          </div>
        </dl>

        <template v-if="levelUp.abilityRows.length > 0">
          <h4 class="bv-rules__sub">属性点建议</h4>
          <ul class="bv-rules__list">
            <li v-for="row in levelUp.abilityRows" :key="row.title">
              <span :class="toneClass(row.tone)">{{ row.badge }}</span>
              <strong>{{ row.title }}</strong>
              <p>{{ row.reason }}</p>
            </li>
          </ul>
        </template>

        <template v-if="levelUp.otherRows.length > 0">
          <h4 class="bv-rules__sub">其它建议</h4>
          <ul class="bv-rules__list">
            <li v-for="row in levelUp.otherRows" :key="row.title + row.badge">
              <span :class="toneClass(row.tone)">{{ row.badge }}</span>
              <strong>{{ row.title }}</strong>
              <p>{{ row.reason }}</p>
            </li>
          </ul>
        </template>

        <p v-if="levelUp.empty" class="bv-rules__empty">这一级没有需要选择的项目。</p>
      </article>

      <!-- 战斗建议 -->
      <article v-if="combat" class="bv-rules__card">
        <h3 class="bv-rules__headline">
          {{ combat.headline }}
          <span :class="toneClass(combat.danger.tone)">{{ combat.danger.text }}</span>
        </h3>
        <dl class="bv-rules__derived">
          <div v-for="s in combat.stats" :key="s.label">
            <dt>{{ s.label }}</dt>
            <dd>{{ s.value }}</dd>
          </div>
          <div v-if="combat.focusName">
            <dt>优先目标</dt>
            <dd>{{ combat.focusName }}</dd>
          </div>
        </dl>
        <ul class="bv-rules__list">
          <li v-for="row in combat.rows" :key="row.title + row.badge">
            <span :class="toneClass(row.tone)">{{ row.badge }}</span>
            <strong>{{ row.title }}</strong>
            <p>{{ row.reason }}</p>
          </li>
        </ul>
      </article>

      <p
        v-if="preview && levelUp === null && combat === null && error === ''"
        class="bv-rules__empty"
      >
        选中角色后可分别查看「升级该拿什么」与「这仗该怎么打」。
      </p>
    </template>
  </section>
</template>

<style scoped>
.bv-rules {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.bv-rules__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.bv-rules__title {
  font-size: 15px;
  font-weight: 600;
  margin: 0;
}
.bv-rules__refresh,
.bv-rules__actions button {
  border: 1px solid var(--bv-border-subtle, #d0d0d0);
  background: var(--bv-bg-raised, #fff);
  color: inherit;
  border-radius: 6px;
  padding: 6px 12px;
  cursor: pointer;
  font-size: 13px;
}
.bv-rules__actions button:disabled,
.bv-rules__refresh:disabled {
  opacity: 0.6;
  cursor: default;
}
.bv-rules__pick {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}
.bv-rules__pick select {
  flex: 1;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--bv-border-subtle, #d0d0d0);
  background: var(--bv-bg-raised, #fff);
  color: inherit;
}
.bv-rules__actions {
  display: flex;
  gap: 8px;
}
/* 取消按钮退到次要视觉：确认与取消不该长得一样 */
.bv-rules__actions .bv-rules__cancel {
  color: var(--bv-text-secondary, #666);
}
/* 升级确认块（内联，非弹窗）：与建议卡片同款边框，视觉上是同一列里的下一块 */
.bv-rules__confirm {
  border: 1px solid var(--bv-border-subtle, #e2e2e2);
  border-radius: 8px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.bv-rules__confirm-text {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
}
/* 升级已生效的摘要行（服务端给的原文，前端不拼数字） */
.bv-rules__applied {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--bv-good, #1b6b3a);
}
.bv-rules__empty,
.bv-rules__error {
  font-size: 13px;
  line-height: 1.6;
  color: var(--bv-text-secondary, #666);
  margin: 0;
}
.bv-rules__error {
  color: var(--bv-danger, #b3261e);
}
.bv-rules__card {
  border: 1px solid var(--bv-border-subtle, #e2e2e2);
  border-radius: 8px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.bv-rules__headline {
  font-size: 14px;
  margin: 0;
  display: flex;
  gap: 8px;
  align-items: center;
  line-height: 1.4;
}
.bv-rules__derived {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin: 0;
  font-size: 13px;
}
.bv-rules__derived div {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.bv-rules__derived dt {
  color: var(--bv-text-secondary, #666);
  font-size: 12px;
}
.bv-rules__derived dd {
  margin: 0;
  font-weight: 600;
}
.bv-rules__sub {
  font-size: 13px;
  margin: 4px 0 0;
  color: var(--bv-text-secondary, #666);
}
.bv-rules__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.bv-rules__list li {
  font-size: 13px;
  line-height: 1.55;
}
.bv-rules__list strong {
  margin-left: 6px;
  font-weight: 600;
}
.bv-rules__list p {
  margin: 2px 0 0;
  color: var(--bv-text-secondary, #666);
}
.bv-rules__tone {
  display: inline-block;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid currentColor;
  vertical-align: middle;
}
.bv-rules__tone--strong {
  color: #8a4b00;
}
.bv-rules__tone--normal {
  color: #1a4f8a;
}
.bv-rules__tone--muted {
  color: #777;
}
.bv-rules__tone--good {
  color: #1b6b3a;
}
.bv-rules__tone--warn {
  color: #8a4b00;
}
.bv-rules__tone--bad {
  color: #b3261e;
}
</style>
