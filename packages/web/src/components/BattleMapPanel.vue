<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useSessionStore } from '../stores/session';
import {
  cellFromPoint,
  cellStyle,
  distanceList,
  gridBackground,
  mapImageUrl,
  mapVisibleToPlayer,
  movePreview,
  tokenViews,
  visibleHazardCells,
} from '../battlemap';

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
const markName = ref('');
const markDc = ref(13);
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
    { tokenId: target, to: cell, ...(isHost.value ? { force: true } : {}) },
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
    const res = await fetch(`/modules/${encodeURIComponent(moduleId)}/assets`);
    if (!res.ok) return;
    const data = (await res.json()) as {
      assets?: Array<{ key?: string; dm?: string; player?: string; label?: string }>;
    };
    const opts: Array<{ label: string; path: string }> = [];
    for (const item of data.assets ?? []) {
      const path = item.player ?? item.dm;
      if (path === undefined) continue;
      opts.push({ label: item.label ?? item.key ?? path, path });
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
      <div class="bv-map__stage-wrap">
        <div
          class="bv-map__stage"
          :style="{ aspectRatio: `${grid.cols} / ${grid.rows}` }"
          @click="onCellClick"
        >
          <img v-if="imgUrl" class="bv-map__art" :src="imgUrl" alt="地图底图" />
          <div class="bv-map__grid" :style="gridBackground(grid)"></div>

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
            }"
            :style="cellStyle(t.cell, grid, t.size)"
            :title="t.label"
            @click.stop="selected = t.id"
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
</style>
