<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useSessionStore } from '../stores/session';
import { readAdminToken } from '../admin-token';
import {
  LOAD_FROM_CARD_EFFECT_NOTE,
  SAVE_TO_CARD_EFFECT_NOTE,
  deletePcLibraryCard,
  fetchPcLibrary,
  loadCardToMember,
  loadFromCardBlockReason,
  mayDeletePcCard,
  mayUseMemberCard,
  saveMemberToCard,
  saveToCardBody,
  type PcLibraryCard,
} from '../pc-card-library';

/**
 * 人物卡库面板（K4）。
 *
 * ## 它管的是**另一本卡库**
 *
 * 服务端有两本卡库：
 * - `data/cards/`（`GET /cards`）——**社区卡库**；「角色卡」页签里既有的上传/声明走它。
 * - `data/pc-cards/`（`GET /pc-cards`）——**人物卡库**；**玩家自己存的角色**在这里，
 *   `save-to-card` / `load-from-card` 也只认它。
 *
 * 所以这个面板**不合并**两本库的列表：合并就会出现「选得出来、载不进去」的按钮
 * （把社区卡的 id 喂给 `load-from-card` → 404「人物卡不存在」）。
 *
 * ## 为什么是**按需拉取**而不是挂在 store 里
 *
 * 这些都是**管理面**接口（要部署令牌）。挂在应用启动路径上 = 每个进房的人都先吃一次 401，
 * 而他们可能根本不会打开这个面板。⇒ 打开面板时拉一次。
 *
 * ## 三个动作的语义（文案里都写死了，别让界面「看起来成功」）
 *
 * - **存入卡库**：拿该成员**名册里的角色声明**存成一张卡（不是状态板上的当前状态）。
 * - **读取卡库**：把卡写进该成员的**房间级声明**——开团前载入 → 开团时生效；
 *   已开团 → 只在下次装配时生效，**本场已上板的角色不会变**。
 * - **删除**：改的是**卡库**（部署级资产）⇒ 只给 Host。
 */

const store = useSessionStore();

/** 卡库列表（已过滤玩家卡 + 已排序） */
const cards = ref<PcLibraryCard[]>([]);
const loaded = ref(false);
const busy = ref(false);
/** 错误提示（红底） */
const notice = ref('');
/** 成功提示（绿底）：成功不该长得像报错 */
const okNotice = ref('');

/** 选中要操作的成员（存卡/读卡都针对成员） */
const memberId = ref('');
/** 选中的卡（读卡用） */
const cardId = ref('');
/** 存卡时的卡名（留空 = 用角色名） */
const cardName = ref('');

/** 可操作的成员：Host 能替所有人操作；玩家只对自己 */
const memberOptions = computed(() =>
  store.members
    .filter((m) => m.role !== 'observer')
    .filter((m) => mayUseMemberCard({ isSelf: m.id === store.memberId, canHost: store.canHost }))
    .map((m) => ({ id: m.id, name: m.name })),
);

/** 能否删卡（改卡库 ⇒ 只有 Host） */
const canDelete = computed(() => mayDeletePcCard({ canHost: store.canHost }));

/** 选中的卡（读卡下拉用） */
const selectedCard = computed(() => cards.value.find((c) => c.id === cardId.value) ?? null);

/**
 * 「载入」按钮被禁用的原因（`null` = 可点）。
 *
 * **与服务端同一判据**（共享层的 `rosterEditBlockReason`）——
 * 已开团、且该成员**已在当前会话的状态板上** ⇒ 载入**本场不会生效**
 * （名册与状态板是两层，状态板只在开团那一刻装配一次）⇒ 服务端会 409 拒绝。
 *
 * ⇒ 界面同口径禁用 + 说清原因，**不让玩家点了吃报错**，
 * 也不让它「看起来能载入、实际不生效」（静默无效）。
 */
const loadBlockReason = computed<string | null>(() => {
  const member = memberId.value;
  if (member === '') return null;
  const board = store.stateBoard;
  return loadFromCardBlockReason({
    sessionActive: store.activeSessionId !== null,
    alreadyOnBoard: board !== null && board.pcs[member] !== undefined,
  });
});

/**
 * 管理面请求的依赖（令牌走**唯一读取口** `readAdminToken()`）。
 *
 * ⚠️ 这里**不自己拼 fetch / 不自己拼头**：全仓只有 `http.ts` 一个管理面 HTTP 实现
 * （`tests/web-http-guard.test.ts` 会红）。
 */
function deps() {
  return { adminToken: readAdminToken() };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '请求失败';
}

/**
 * 拉一次卡库列表（打开面板时拉）。
 *
 * 失败**不静默**：设了部署令牌而 KP 没填 ⇒ 401，界面上要看得见
 * （否则玩家以为「卡库里空着」，其实是自己没权限）。
 */
async function refresh(): Promise<void> {
  busy.value = true;
  notice.value = '';
  try {
    const res = await fetchPcLibrary(deps());
    if (!res.ok) {
      notice.value = res.message ?? '读不到人物卡库';
      return;
    }
    cards.value = res.data ?? [];
    loaded.value = true;
  } catch (error) {
    notice.value = messageOf(error);
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  void refresh();
});

/** 存卡：把该成员名册里的角色存进人物卡库 */
async function saveToLibrary(): Promise<void> {
  if (!store.roomId || !memberId.value) return;
  busy.value = true;
  notice.value = '';
  okNotice.value = '';
  try {
    const res = await saveMemberToCard(
      store.roomId,
      memberId.value,
      saveToCardBody({ name: cardName.value }),
      deps(),
    );
    if (!res.ok) {
      notice.value = res.message ?? '存卡失败';
      return;
    }
    okNotice.value = '已存入人物卡库——它现在是这张卡的样子（角色模板，当前 HP 按满值算）。';
    cardName.value = '';
    await refresh();
  } catch (error) {
    notice.value = `存卡失败：${messageOf(error)}`;
  } finally {
    busy.value = false;
  }
}

/** 读卡：把卡载入该成员的房间级声明（生效时机见文案） */
async function loadFromLibrary(): Promise<void> {
  if (!store.roomId || !memberId.value || !cardId.value) return;
  busy.value = true;
  notice.value = '';
  okNotice.value = '';
  try {
    const res = await loadCardToMember(store.roomId, memberId.value, cardId.value, deps());
    if (!res.ok) {
      notice.value = res.message ?? '载入失败';
      return;
    }
    okNotice.value = `已把「${selectedCard.value?.name ?? cardId.value}」写入该成员的角色声明。`;
  } catch (error) {
    notice.value = `载入失败：${messageOf(error)}`;
  } finally {
    busy.value = false;
  }
}

/** 删卡（只有 Host）：删的是**卡库**，不可恢复 */
async function remove(card: PcLibraryCard): Promise<void> {
  if (!canDelete.value) return;
  busy.value = true;
  notice.value = '';
  okNotice.value = '';
  try {
    const res = await deletePcLibraryCard(card.id, deps());
    if (!res.ok) {
      notice.value = res.message ?? '删除失败';
      return;
    }
    okNotice.value = `已删除「${card.name}」。`;
    if (cardId.value === card.id) cardId.value = '';
    await refresh();
  } catch (error) {
    notice.value = `删除失败：${messageOf(error)}`;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="bv-lib">
    <header class="bv-lib__head">
      <h3 class="bv-lib__title">人物卡库</h3>
      <button class="bv-lib__btn bv-lib__btn--ghost" :disabled="busy" @click="refresh">刷新</button>
    </header>

    <!--
      这块面板管的是**另一本卡库**：`/pc-cards`（玩家自己存的角色），
      与上面那个「上传社区卡 / 用卡声明」的列表（`/cards`）**不是同一本**。
      混起来会出现「选得出来、载不进去」的按钮，所以这里单列并说清楚。
    -->
    <p class="bv-lib__hint">
      这里是<strong>你存过的角色</strong>：把桌上的角色存进来，下次换房间直接读回去，不用重抄六维。
      （上面那个列表是<strong>社区卡库</strong>，两本不是同一本。）
    </p>

    <p v-if="okNotice" class="bv-lib__ok">{{ okNotice }}</p>
    <p v-if="notice" class="bv-lib__err">{{ notice }}</p>

    <!--
      ① 「对谁」——**存卡与读卡都是针对某个成员**的动作，所以成员只选一次，
      两个动作共用（两个下拉各选一次会让玩家怀疑「这两个是同一个人吗」）。
    -->
    <div class="bv-lib__block">
      <div class="bv-lib__block-head">
        <span class="bv-lib__label">对谁操作</span>
      </div>
      <div class="bv-lib__row">
        <select v-model="memberId" class="bv-lib__select">
          <option value="" disabled>选择成员</option>
          <option v-for="m in memberOptions" :key="m.id" :value="m.id">{{ m.name }}</option>
        </select>
      </div>
      <p v-if="memberOptions.length === 0" class="bv-lib__hint">
        没有可操作的成员——玩家只能对自己的角色操作，房主可以替所有人操作。
      </p>
    </div>

    <!-- ② 存入卡库 -->
    <div class="bv-lib__block">
      <div class="bv-lib__block-head">
        <span class="bv-lib__label">存入卡库</span>
      </div>
      <div class="bv-lib__row">
        <input
          v-model="cardName"
          class="bv-lib__input"
          placeholder="卡名（留空 = 用角色名）"
          autocomplete="off"
        />
        <button
          class="bv-lib__btn"
          :disabled="busy || !memberId"
          title="把该成员名册里的角色存成一张卡"
          @click="saveToLibrary"
        >
          存为卡
        </button>
      </div>
      <p class="bv-lib__hint">{{ SAVE_TO_CARD_EFFECT_NOTE }}</p>
    </div>

    <!-- ③ 读取卡库 -->
    <div class="bv-lib__block">
      <div class="bv-lib__block-head">
        <span class="bv-lib__label">读取卡库</span>
      </div>
      <div class="bv-lib__row">
        <select v-model="cardId" class="bv-lib__select">
          <option value="" disabled>选择人物卡</option>
          <option v-for="c in cards" :key="c.id" :value="c.id">{{ c.name }}</option>
        </select>
        <button
          class="bv-lib__btn"
          :disabled="busy || !memberId || !cardId || loadBlockReason !== null"
          :title="loadBlockReason ?? '把这张卡写进该成员的角色声明'"
          @click="loadFromLibrary"
        >
          载入
        </button>
      </div>
      <!--
        载入被拒时**自己说清为什么**（与服务端同一句）。
        ⚠️ 服务端 `load-from-card` 现在对「已开团 + 该成员已在当前会话板上」回 409
        ——因为那种载入**本场不会生效**（名册与状态板是两层，状态板只在开团那一刻装配一次）。
        ⇒ 界面同口径禁用，而不是让玩家点了吃一个报错。
      -->
      <p v-if="loadBlockReason !== null" class="bv-lib__hint bv-lib__hint--warn">
        {{ loadBlockReason }}
      </p>
      <p v-else class="bv-lib__hint">{{ LOAD_FROM_CARD_EFFECT_NOTE }}</p>
    </div>

    <!-- ④ 卡库列表（只显示玩家卡；删除只给 Host） -->
    <div class="bv-lib__block">
      <div class="bv-lib__block-head">
        <span class="bv-lib__label">卡库里的角色</span>
        <span class="bv-lib__count">（{{ cards.length }}）</span>
      </div>
      <ul class="bv-lib__list">
        <li v-for="card in cards" :key="card.id" class="bv-lib__item">
          <span class="bv-lib__item-name">{{ card.name }}</span>
          <span class="bv-lib__item-meta">{{ card.rulebook ?? '规则书未标注' }}</span>
          <button
            class="bv-lib__btn bv-lib__btn--ghost"
            :disabled="busy || !canDelete"
            :title="canDelete ? '从人物卡库删掉这张卡（不可恢复）' : '只有 Host 能删卡库里的卡'"
            @click="remove(card)"
          >
            删除
          </button>
        </li>
      </ul>
      <p v-if="loaded && cards.length === 0" class="bv-lib__hint">
        人物卡库还是空的——先用上面的「存为卡」把角色存进来。
      </p>
      <p v-else-if="!loaded && !busy" class="bv-lib__hint">正在读人物卡库…</p>
    </div>
  </section>
</template>

<style scoped>
.bv-lib {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-3);
  padding: var(--bv-space-3);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  background: var(--bv-bg-surface);
  font-size: 13px;
}
.bv-lib__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--bv-space-2);
}
.bv-lib__title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
.bv-lib__block {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-2);
}
.bv-lib__block-head {
  display: flex;
  align-items: baseline;
  gap: var(--bv-space-1);
}
.bv-lib__label {
  font-size: 12px;
  letter-spacing: 0.08em;
  color: var(--bv-text-secondary);
}
.bv-lib__count {
  font-size: 11px;
  color: var(--bv-text-tertiary);
}
.bv-lib__row {
  display: flex;
  gap: var(--bv-space-2);
}
.bv-lib__select,
.bv-lib__input {
  flex: 1;
  min-width: 0;
  padding: var(--bv-space-1) var(--bv-space-2);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  background: var(--bv-bg-elevated);
  color: var(--bv-text-primary);
  font: inherit;
  font-size: 12px;
}
.bv-lib__btn {
  flex: 0 0 auto;
  padding: var(--bv-space-1) var(--bv-space-3);
  border: none;
  border-radius: var(--bv-radius-card);
  background: var(--bv-accent);
  color: var(--bv-bg-canvas);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.bv-lib__btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.bv-lib__btn--ghost {
  background: transparent;
  border: 1px solid var(--bv-line-subtle);
  color: var(--bv-text-secondary);
}
.bv-lib__list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-1);
}
.bv-lib__item {
  display: flex;
  align-items: center;
  gap: var(--bv-space-2);
  padding: var(--bv-space-1) var(--bv-space-2);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  background: var(--bv-bg-elevated);
}
.bv-lib__item-name {
  font-weight: 600;
}
.bv-lib__item-meta {
  flex: 1;
  color: var(--bv-text-tertiary);
  font-size: 11px;
}
.bv-lib__hint {
  margin: 0;
  color: var(--bv-text-tertiary);
  font-size: 12px;
  line-height: 1.6;
}
/*
 * 「载入被拒」的说明：它出现时按钮**正灰着**，玩家正需要一个说得通的理由 ⇒
 * 用比普通 hint 更醒目的颜色（与 `bv-map__hint--warn` 同一口径）。
 */
.bv-lib__hint--warn {
  color: var(--bv-warn, #b8860b);
}
.bv-lib__err {
  margin: 0;
  padding: var(--bv-space-2);
  border: 1px solid var(--bv-judge-fail);
  border-radius: var(--bv-radius-card);
  color: var(--bv-judge-fail);
  font-size: 12px;
}
.bv-lib__ok {
  margin: 0;
  padding: var(--bv-space-2);
  border: 1px solid var(--bv-judge-pass, #1b6b3a);
  border-radius: var(--bv-radius-card);
  color: var(--bv-judge-pass, #1b6b3a);
  font-size: 12px;
}
</style>
