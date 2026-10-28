<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useSessionStore } from '../stores/session';
import {
  adviseSubjectsOf,
  abilitiesOf,
  combatRows,
  fetchCombatAdvice,
  fetchLevelUpAdvice,
  levelUpRows,
  type AdviceRow,
} from '../dnd2024';

/**
 * 规则辅助面板（M16 前端）。
 *
 * 把 5e 2024 的三件事搬到界面上：
 * 1. 这个角色升到下一级会拿到什么（确定值）；
 * 2. 该往哪加点 / 拿什么专长 / 选什么子职（带理由的推荐）；
 * 3. 当前这场仗该怎么打（局面评估 + 动作建议）。
 *
 * 所有数字都来自服务端的规则接口，面板只负责展示——它不做任何规则计算，
 * 避免「界面算一套、服务端算一套」的两份真相。
 */

const store = useSessionStore();

const board = ref<Awaited<ReturnType<typeof loadBoard>>>(null);
const selected = ref<string>('');
const levelUp = ref<ReturnType<typeof levelUpRows> | null>(null);
const combat = ref<ReturnType<typeof combatRows> | null>(null);
const busy = ref<'level' | 'combat' | null>(null);
const error = ref('');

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
});

/** 当前角色的职业/等级（用于预览） */
const preview = computed(() => current.value);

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
      { adminToken: store.adminToken },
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

async function askCombat(): Promise<void> {
  const subj = current.value;
  if (!subj || store.roomId === '') return;
  busy.value = 'combat';
  error.value = '';
  try {
    const res = await fetchCombatAdvice(store.roomId, subj.key, { adminToken: store.adminToken });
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
      </div>

      <p v-if="error !== ''" class="bv-rules__error">{{ error }}</p>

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
