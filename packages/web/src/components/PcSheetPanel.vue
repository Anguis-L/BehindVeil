<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import type { Resource, Spell } from '@behindveil/shared';
import { fetchSpellLibrary, type SpellLibraryResponse } from '../spell-tools';
import { mayCastSpells, pcSheetView } from '../pc-sheet';
import type { ApiResult, FetchDeps } from '../dnd2024';

/**
 * 人物卡详情（M25）。
 *
 * 解决的问题：状态板上一个人物只露「名字 + HP + AC + 六维 + 法术位余额」，
 * **法师的法术列表根本看不到**——玩家只能去战斗地图的施法面板里翻下拉，
 * 而那里只列「现在能施的」，看不成「我会什么」。
 *
 * 三条约定：
 * 1. **只读**：这是「看卡」，改卡走状态板的编辑态（两处职责不混）。
 * 2. **法术库懒加载**：只有施法职业才去拉 `GET /dnd2024/spells`（391 条、250KB），
 *    战系角色不该为此多一次请求。
 * 3. **拿不到就如实说**：法术库没加载完、角色没填职业，都给出可读原因，
 *    而不是渲染一个空列表让人以为「他不会法术」。
 */

const props = defineProps<{
  /** 状态板里的 PC 键（memberId） */
  pcKey: string;
  /** 角色卡（`StateBoardPc.sheet`，未校验的原始对象） */
  sheet: unknown;
  /** 资源（法术位等） */
  resources: readonly Resource[];
  /** 状态列表（与状态板同一渲染口径） */
  conditions?: readonly { label: string; note?: string }[];
  /** 管理令牌（拉法术库要带） */
  adminToken?: string;
  /** 注入 fetch（测试用） */
  fetchImpl?: typeof fetch;
}>();

const emit = defineEmits<{ close: [] }>();

const spells = ref<Spell[]>([]);
/** 法术库是否已加载完成（区分「没加载」与「加载了但为空」） */
const spellsLoaded = ref<boolean | null>(null);
const spellError = ref<string | null>(null);

const deps = computed<FetchDeps>(() => ({
  adminToken: props.adminToken ?? '',
  ...(props.fetchImpl !== undefined ? { fetchImpl: props.fetchImpl } : {}),
}));

const classIdOf = (): string | undefined => {
  if (typeof props.sheet !== 'object' || props.sheet === null) return undefined;
  const v = (props.sheet as Record<string, unknown>)['classId'];
  return typeof v === 'string' ? v : undefined;
};

async function loadSpells(): Promise<void> {
  // 战系 / 无职业信息：不必拉库
  if (!mayCastSpells(classIdOf())) {
    spells.value = [];
    spellsLoaded.value = true;
    return;
  }
  spellError.value = null;
  const res: ApiResult<SpellLibraryResponse> = await fetchSpellLibrary(deps.value);
  if (!res.ok || res.data === undefined) {
    spellsLoaded.value = false;
    spellError.value = res.message ?? '法术库加载失败';
    return;
  }
  spells.value = res.data.spells ?? [];
  spellsLoaded.value = true;
}

const view = computed(() =>
  pcSheetView({
    sheet: props.sheet,
    resources: props.resources,
    spells: spells.value,
    ...(spellsLoaded.value !== null ? { spellsLoaded: spellsLoaded.value } : {}),
    ...(props.conditions !== undefined ? { conditions: props.conditions } : {}),
  }),
);

/** 折叠状态：默认全展开，点标题收起 */
const collapsed = ref<Record<string, boolean>>({});
function toggle(id: string): void {
  collapsed.value = { ...collapsed.value, [id]: !collapsed.value[id] };
}

onMounted(() => {
  void loadSpells();
});
watch(
  () => props.pcKey,
  () => {
    spellsLoaded.value = null;
    void loadSpells();
  },
);
watch(
  () => props.sheet,
  () => {
    void loadSpells();
  },
);
</script>

<template>
  <section class="bv-sheet" role="dialog" aria-label="人物卡详情">
    <header class="bv-sheet__head">
      <div class="bv-sheet__title-wrap">
        <h3 class="bv-sheet__title">{{ view.name }}</h3>
        <p class="bv-sheet__subtitle">{{ view.subtitle }}</p>
      </div>
      <button class="bv-sheet__close" type="button" title="关闭详情" @click="emit('close')">
        ×
      </button>
    </header>

    <div class="bv-sheet__body">
      <!-- 普通分组：基本信息 / 状态值 / 属性 / 技能 / 武器 … -->
      <div v-for="section in view.sections" :key="section.id" class="bv-sheet__section">
        <button class="bv-sheet__section-head" type="button" @click="toggle(section.id)">
          <span class="bv-sheet__section-title">{{ section.title }}</span>
          <span class="bv-sheet__section-count">{{ section.rows.length }}</span>
          <span class="bv-sheet__chev">{{ collapsed[section.id] ? '▸' : '▾' }}</span>
        </button>
        <dl v-if="!collapsed[section.id]" class="bv-sheet__rows">
          <template v-if="section.rows.length > 0">
            <div v-for="row in section.rows" :key="row.label" class="bv-sheet__row">
              <dt class="bv-sheet__label">{{ row.label }}</dt>
              <dd class="bv-sheet__value" :class="{ 'bv-sheet__value--warn': row.tone === 'warn' }">
                {{ row.value }}
                <span v-if="row.note" class="bv-sheet__note">{{ row.note }}</span>
              </dd>
            </div>
          </template>
          <p v-else class="bv-sheet__hint">{{ section.emptyHint ?? '（无）' }}</p>
        </dl>
      </div>

      <!-- 法术书：按环阶分组，单独渲染（每环带剩余法术位） -->
      <div class="bv-sheet__section">
        <button class="bv-sheet__section-head" type="button" @click="toggle('spells')">
          <span class="bv-sheet__section-title">法术</span>
          <span class="bv-sheet__section-count">
            {{ view.spellGroups.reduce((n, g) => n + g.spells.length, 0) }}
          </span>
          <span class="bv-sheet__chev">{{ collapsed['spells'] ? '▸' : '▾' }}</span>
        </button>

        <div v-if="!collapsed['spells']" class="bv-sheet__spells">
          <p v-if="spellError" class="bv-sheet__err">{{ spellError }}</p>
          <p v-else-if="view.spellGroups.length === 0" class="bv-sheet__hint">
            {{ view.spellEmptyHint ?? '这个角色没有可列出的法术。' }}
          </p>

          <div v-for="group in view.spellGroups" :key="group.level" class="bv-sheet__spell-group">
            <div class="bv-sheet__spell-group-head">
              <span class="bv-sheet__spell-level">{{ group.label }}</span>
              <span v-if="group.slots !== null" class="bv-sheet__spell-slots">
                法术位 {{ group.slots.current }}/{{ group.slots.max }}
              </span>
              <span v-else class="bv-sheet__spell-slots">不耗位</span>
            </div>
            <ul class="bv-sheet__spell-list">
              <li
                v-for="spell in group.spells"
                :key="spell.id"
                class="bv-sheet__spell"
                :class="{ 'bv-sheet__spell--noslot': !spell.hasSlot }"
                :title="
                  !spell.hasSlot ? '这个环阶没有可用法术位（仍可查看，施放会被服务端拒绝）' : ''
                "
              >
                <span class="bv-sheet__spell-name">{{ spell.name }}</span>
                <span class="bv-sheet__spell-meta">{{ spell.meta }}</span>
                <span v-if="spell.concentration" class="bv-sheet__tag">专注</span>
                <span v-if="spell.ritual" class="bv-sheet__tag">仪式</span>
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.bv-sheet {
  border: 1px solid var(--bv-line, #2c2a26);
  border-radius: 10px;
  background: var(--bv-panel, #17161a);
  margin-top: 8px;
  overflow: hidden;
}
.bv-sheet__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 11px 13px;
  background: rgba(255, 255, 255, 0.04);
  border-bottom: 1px solid var(--bv-line, #2c2a26);
}
.bv-sheet__title-wrap {
  min-width: 0;
}
.bv-sheet__title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}
.bv-sheet__subtitle {
  margin: 3px 0 0;
  font-size: 11.5px;
  opacity: 0.68;
}
.bv-sheet__close {
  flex: none;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  opacity: 0.7;
}
.bv-sheet__close:hover {
  opacity: 1;
  background: rgba(255, 255, 255, 0.08);
}
.bv-sheet__body {
  padding: 4px 13px 13px;
  max-height: 62vh;
  overflow-y: auto;
}
.bv-sheet__section {
  margin-top: 10px;
}
.bv-sheet__section-head {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 6px 0;
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: left;
  border-bottom: 1px solid rgba(255, 255, 255, 0.07);
}
.bv-sheet__section-title {
  font-size: 12.5px;
  font-weight: 600;
}
.bv-sheet__section-count {
  padding: 1px 6px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.08);
  font-size: 10.5px;
  opacity: 0.8;
}
.bv-sheet__chev {
  margin-left: auto;
  font-size: 11px;
  opacity: 0.6;
}
.bv-sheet__rows {
  margin: 6px 0 0;
}
.bv-sheet__row {
  display: flex;
  gap: 10px;
  padding: 3px 0;
  font-size: 12px;
  line-height: 1.55;
}
.bv-sheet__label {
  flex: 0 0 92px;
  margin: 0;
  opacity: 0.66;
}
.bv-sheet__value {
  flex: 1;
  margin: 0;
  min-width: 0;
  word-break: break-word;
}
.bv-sheet__value--warn {
  color: #e0a05a;
}
.bv-sheet__note {
  margin-left: 6px;
  font-size: 10.5px;
  opacity: 0.62;
}
.bv-sheet__hint {
  margin: 6px 0 0;
  font-size: 11.5px;
  opacity: 0.6;
  line-height: 1.6;
}
.bv-sheet__err {
  margin: 6px 0 0;
  padding: 6px 9px;
  border-radius: 5px;
  background: rgba(180, 60, 60, 0.16);
  color: #e89090;
  font-size: 11.5px;
}
.bv-sheet__spells {
  margin-top: 6px;
}
.bv-sheet__spell-group {
  margin-top: 9px;
}
.bv-sheet__spell-group-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}
.bv-sheet__spell-level {
  font-size: 12px;
  font-weight: 600;
  color: #c8a45a;
}
.bv-sheet__spell-slots {
  font-size: 10.5px;
  opacity: 0.65;
}
.bv-sheet__spell-list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.bv-sheet__spell {
  display: flex;
  align-items: baseline;
  gap: 7px;
  flex-wrap: wrap;
  padding: 3px 0 3px 10px;
  border-left: 2px solid rgba(255, 255, 255, 0.1);
  font-size: 12px;
  line-height: 1.5;
}
.bv-sheet__spell--noslot {
  opacity: 0.45;
}
.bv-sheet__spell-name {
  font-weight: 500;
}
.bv-sheet__spell-meta {
  font-size: 10.5px;
  opacity: 0.6;
}
.bv-sheet__tag {
  padding: 1px 5px;
  border-radius: 3px;
  background: rgba(200, 164, 90, 0.16);
  color: #c8a45a;
  font-size: 10px;
}
</style>
