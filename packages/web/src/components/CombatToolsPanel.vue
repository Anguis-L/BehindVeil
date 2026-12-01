<script setup lang="ts">
import { computed, ref } from 'vue';
import { ENCOUNTER_DIFFICULTY_LABELS } from '@behindveil/shared';
import type { EncounterDifficulty, MobMode } from '@behindveil/shared';
import { readAdminToken } from '../admin-token';
import { useSessionStore } from '../stores/session';
import {
  assessEncounterRequest,
  fetchEncounterAssessment,
  fetchMobResolve,
  formatEncounterAssessment,
  formatMobResult,
  mobResolveRequest,
  parseMonsterDrafts,
  parsePartyLevels,
  type MonsterDraft,
} from '../combat-tools';

/**
 * 战斗工具面板（M19 续作前端）。
 *
 * 两个 KP 备场时最常用的小工具：
 * 1. 遭遇构建器：输入小队等级/难度/怪物 CR → 服务端算预算与实际难度；
 * 2. 怪群结算器：输入 AC/加值/数量/优劣势/伤害式 → 服务端算命中数与预计伤害。
 *
 * **面板不做任何规则计算**：预算、命中数、预计伤害全部来自服务端接口，
 * 这里只负责收集输入、转发请求、把回包排成人话（见 combat-tools.ts）。
 */

const store = useSessionStore();

const difficultyOptions = computed(() =>
  (Object.keys(ENCOUNTER_DIFFICULTY_LABELS) as EncounterDifficulty[]).map((key) => ({
    key,
    label: ENCOUNTER_DIFFICULTY_LABELS[key],
  })),
);

const modeOptions: Array<{ key: MobMode; label: string }> = [
  { key: 'normal', label: '通常' },
  { key: 'advantage', label: '优势' },
  { key: 'disadvantage', label: '劣势' },
];

// ---- 遭遇构建器 ----
const levelsText = ref('3, 3, 3, 3');
const difficulty = ref<EncounterDifficulty>('moderate');
const monsterDrafts = ref<MonsterDraft[]>([{ cr: '1', count: '2', name: '' }]);
const encounterBusy = ref(false);
const encounterError = ref('');
const encounterLines = ref<string[] | null>(null);
const encounterOverBudget = ref(false);

function addMonster(): void {
  monsterDrafts.value.push({ cr: '', count: '1', name: '' });
}

function removeMonster(index: number): void {
  monsterDrafts.value.splice(index, 1);
}

async function assess(): Promise<void> {
  encounterError.value = '';
  const levels = parsePartyLevels(levelsText.value);
  if (levels.length === 0) {
    encounterError.value = '先填至少一个角色等级（例如 3, 3, 3, 3）';
    return;
  }
  encounterBusy.value = true;
  try {
    const res = await fetchEncounterAssessment(
      assessEncounterRequest(levels, difficulty.value, parseMonsterDrafts(monsterDrafts.value)),
      { adminToken: readAdminToken() },
    );
    if (!res.ok || res.data === undefined) {
      encounterError.value = res.message ?? '遭遇评估失败';
      encounterLines.value = null;
      encounterOverBudget.value = false;
      return;
    }
    encounterLines.value = formatEncounterAssessment(res.data);
    encounterOverBudget.value = res.data.overBudget;
  } finally {
    encounterBusy.value = false;
  }
}

// ---- 怪群结算器 ----
const target = ref(18);
const bonus = ref(4);
const mobCount = ref(8);
const mobMode = ref<MobMode>('normal');
const damageExpr = ref('1d6+2');
const mobBusy = ref(false);
const mobError = ref('');
const mobLines = ref<string[] | null>(null);

async function resolveMob(): Promise<void> {
  mobError.value = '';
  mobBusy.value = true;
  try {
    const res = await fetchMobResolve(
      mobResolveRequest({
        target: target.value,
        bonus: bonus.value,
        count: mobCount.value,
        mode: mobMode.value,
        damageExpr: damageExpr.value,
      }),
      { adminToken: readAdminToken() },
    );
    if (!res.ok || res.data === undefined) {
      mobError.value = res.message ?? '怪群结算失败';
      mobLines.value = null;
      return;
    }
    mobLines.value = formatMobResult(res.data);
  } finally {
    mobBusy.value = false;
  }
}
</script>

<template>
  <section class="bv-ct">
    <!-- ① 遭遇构建器 -->
    <article class="bv-ct__card">
      <h2 class="bv-ct__title">遭遇构建器</h2>
      <p class="bv-ct__hint">填小队等级与怪物挑战等级，服务端按城主指南算出 XP 预算与实际难度。</p>

      <label class="bv-ct__field">
        <span>小队等级（每人一条，逗号分隔）</span>
        <input v-model="levelsText" type="text" placeholder="3, 3, 3, 3" />
      </label>

      <label class="bv-ct__field">
        <span>目标难度</span>
        <select v-model="difficulty">
          <option v-for="o in difficultyOptions" :key="o.key" :value="o.key">{{ o.label }}</option>
        </select>
      </label>

      <div class="bv-ct__monsters">
        <div class="bv-ct__monsters-head">
          <span>怪物（挑战等级 / 数量 / 名称可选）</span>
          <button type="button" class="bv-ct__link" @click="addMonster">+ 加一行</button>
        </div>
        <div v-for="(m, i) in monsterDrafts" :key="i" class="bv-ct__monster-row">
          <input v-model="m.cr" type="text" placeholder="CR 如 1/4" class="bv-ct__cr" />
          <input v-model="m.count" type="number" min="1" max="50" class="bv-ct__count" />
          <input v-model="m.name" type="text" placeholder="名称" />
          <button type="button" class="bv-ct__link" @click="removeMonster(i)">删除</button>
        </div>
      </div>

      <button type="button" class="bv-ct__run" :disabled="encounterBusy" @click="assess">
        {{ encounterBusy ? '评估中…' : '评估遭遇' }}
      </button>
      <p v-if="encounterError !== ''" class="bv-ct__error">{{ encounterError }}</p>

      <ul
        v-if="encounterLines"
        class="bv-ct__lines"
        :class="{ 'bv-ct__lines--over': encounterOverBudget }"
      >
        <li v-for="(line, i) in encounterLines" :key="i">{{ line }}</li>
      </ul>
    </article>

    <!-- ② 怪群结算器 -->
    <article class="bv-ct__card">
      <h2 class="bv-ct__title">怪群结算器</h2>
      <p class="bv-ct__hint">
        大量相同怪物一起攻击/豁免时，用结算表代替逐个掷骰（服务端给出命中数）。
      </p>

      <div class="bv-ct__grid">
        <label class="bv-ct__field">
          <span>目标值（AC / DC）</span>
          <input v-model.number="target" type="number" min="1" max="40" />
        </label>
        <label class="bv-ct__field">
          <span>怪物加值</span>
          <input v-model.number="bonus" type="number" min="-10" max="30" />
        </label>
        <label class="bv-ct__field">
          <span>数量</span>
          <input v-model.number="mobCount" type="number" min="1" max="200" />
        </label>
        <label class="bv-ct__field">
          <span>优劣势</span>
          <select v-model="mobMode">
            <option v-for="o in modeOptions" :key="o.key" :value="o.key">{{ o.label }}</option>
          </select>
        </label>
      </div>

      <label class="bv-ct__field">
        <span>命中后伤害骰式（可选，只做均值估算，不掷骰）</span>
        <input v-model="damageExpr" type="text" placeholder="1d6+2" />
      </label>

      <button type="button" class="bv-ct__run" :disabled="mobBusy" @click="resolveMob">
        {{ mobBusy ? '结算中…' : '结算怪群' }}
      </button>
      <p v-if="mobError !== ''" class="bv-ct__error">{{ mobError }}</p>

      <ul v-if="mobLines" class="bv-ct__lines">
        <li v-for="(line, i) in mobLines" :key="i">{{ line }}</li>
      </ul>
    </article>
  </section>
</template>

<style scoped>
.bv-ct {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.bv-ct__card {
  border: 1px solid var(--bv-border-subtle, #e2e2e2);
  border-radius: 8px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.bv-ct__title {
  font-size: 14px;
  font-weight: 600;
  margin: 0;
}
.bv-ct__hint {
  font-size: 12px;
  line-height: 1.6;
  color: var(--bv-text-secondary, #666);
  margin: 0;
}
.bv-ct__field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}
.bv-ct__field input,
.bv-ct__field select,
.bv-ct__monster-row input {
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--bv-border-subtle, #d0d0d0);
  background: var(--bv-bg-raised, #fff);
  color: inherit;
  font-size: 13px;
  min-width: 0;
}
.bv-ct__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
  gap: 8px;
}
.bv-ct__monsters {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.bv-ct__monsters-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--bv-text-secondary, #666);
}
.bv-ct__monster-row {
  display: grid;
  grid-template-columns: 90px 70px 1fr auto;
  gap: 6px;
  align-items: center;
}
.bv-ct__link {
  border: none;
  background: transparent;
  color: var(--bv-accent, #1a4f8a);
  font-size: 12px;
  cursor: pointer;
  padding: 2px 4px;
}
.bv-ct__run {
  align-self: flex-start;
  border: 1px solid var(--bv-border-subtle, #d0d0d0);
  background: var(--bv-bg-raised, #fff);
  color: inherit;
  border-radius: 6px;
  padding: 6px 14px;
  cursor: pointer;
  font-size: 13px;
}
.bv-ct__run:disabled {
  opacity: 0.6;
  cursor: default;
}
.bv-ct__error {
  font-size: 12px;
  color: var(--bv-danger, #b3261e);
  margin: 0;
}
.bv-ct__lines {
  list-style: none;
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--bv-bg-elevated, #f6f6f6);
  font-size: 13px;
  line-height: 1.7;
}
.bv-ct__lines--over {
  color: var(--bv-danger, #b3261e);
}
</style>
