<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useSessionStore, rosterEditBlockReason, rosterEditInfoText } from '../stores/session';
import { readAdminToken } from '../admin-token';
import { adminRequestOrThrow } from '../http';
import { precheckSheet } from '../item-tools';
import { sortPcCardsByStartingNumber } from '../pc-cards';
import PcCardLibraryPanel from './PcCardLibraryPanel.vue';
import type { CardEntry, PCSheet } from '@behindveil/shared';

/**
 * 卡库与 PC 声明面板（T-M5-10，FR-08）：导入社区卡（PNG/JSON 原样上传）、
 * 管理卡库，Host 把玩家卡声明到成员（cardId 路径）或速建表（粘贴 PCSheet JSON）。
 * 卡库与声明均走管理面 REST（X-Admin-Token，决议 ②）。
 *
 * ## 这里有**两本卡库**，界面上必须分开
 *
 * - `data/cards/`（`GET /cards`）——**社区卡库**（本组件管的这本）：上传 PNG/JSON、
 *   声明给成员。`CardEntry` **自带** `kind` 字段（玩家卡 / KP 卡）。
 * - `data/pc-cards/`（`GET /pc-cards`）——**人物卡库**（`PcCardLibraryPanel` 管的那本）：
 *   玩家**自己存的角色**，`save-to-card` / `load-from-card` 只认它。
 *
 * 两本**不合并**：合并就会出现「选得出来、载不进去」的按钮（把社区卡的 id 喂给
 * `load-from-card` → 404「人物卡不存在」）。所以下面给社区列表加了标题，
 * 让两本在界面上也分得清。
 */

const store = useSessionStore();

const cards = ref<CardEntry[]>([]);
const declared = ref<Array<{ memberId: string; source: string; cardId?: string; sheet: PCSheet }>>(
  [],
);
const busy = ref(false);
const notice = ref('');
/** 成功提示（与 notice 分开：notice 是红底错误样式，成功不该长得像报错） */
const okNotice = ref('');

// 声明表单
const declareMemberId = ref('');
const declareCardId = ref('');
const manualSheetJson = ref('');

/**
 * 是否已开团。
 *
 * 为什么界面必须知道这件事：声明写的是**名册**（`roster.json`），状态板只在开团
 * 那一刻从名册装配一次。开团后再声明，名册变了、**当前会话里却始终没有这个人**
 * ——升级、施法、休息全报「找不到角色/没有法术位」，而界面刚才还显示「成功」。
 * 那是静默无效，所以开团后这里只留下真正有效的动作：「同步进当前会话」。
 */
const sessionActive = computed(() => store.activeSessionId !== null);

/** 这个成员在当前会话的状态板里是否已经有角色（有 → 同步会被服务端拒绝，按钮也说明白） */
function alreadyOnBoard(memberId: string): boolean {
  return store.stateBoard?.pcs?.[memberId] !== undefined;
}

/**
 * 开团后这次**声明**能不能走（P1-8）：判据只有一处（`rosterEditBlockReason`），界面不自己编。
 *
 * 粒度是**成员**而不是整场会话——这一条正是那处死循环的解药：
 * 原来开团后把声明一律禁用，而它推荐的「同步进当前会话」只渲染在「已声明 PC」的**行**里，
 * **没声明就没有行、没有行就没有那个按钮** ⇒ 中途加入者永远拿不到角色。
 * 放行的条件就是「这个成员**还没进当前会话**」✓，已在会话里的成员仍然禁用（避免名册/会话脱节）。
 */
const declareBlockReason = computed(() =>
  rosterEditBlockReason({
    sessionActive: sessionActive.value,
    alreadyOnBoard: alreadyOnBoard(declareMemberId.value),
  }),
);

/** 同一判据用在「撤销」上：开团后只对**还没进会话**的成员开放（声明错了想重来用得上） */
function undeclareBlockReason(memberId: string): string | null {
  return rosterEditBlockReason({
    sessionActive: sessionActive.value,
    alreadyOnBoard: alreadyOnBoard(memberId),
  });
}

const pcCards = computed(() =>
  sortPcCardsByStartingNumber(cards.value.filter((c) => c.kind === 'pc')),
);
/**
 * 卡库列表的显示顺序（P3-③ ⑤.2）：「起始角色 ①…⑤」的编号在**卡名数据**里，
 * 而服务端按文件名首字母返回（②④③⑤①）。同一个顺序缺陷在「开局准备」和这里各出现一次，
 * 只修一个就是「修一半」——两个入口都用同一套排序。
 */
const sortedCards = computed(() => sortPcCardsByStartingNumber(cards.value));
const memberOptions = computed(() => store.members.map((m) => ({ id: m.id, name: m.name })));

/** 速建表模板（T-M8-05，FR-24）：两套规则书字段体系各一份，插入后改数值即可 */
const SHEET_TEMPLATES = {
  coc7: JSON.stringify(
    {
      rulebook: 'coc7',
      playerName: '',
      occupation: '',
      str: 50,
      con: 50,
      siz: 50,
      dex: 50,
      app: 50,
      int: 50,
      pow: 50,
      edu: 50,
      luck: 50,
      hp: 10,
      mp: 10,
      san: 50,
      db: '0',
      build: '0',
      skills: {},
    },
    null,
    2,
  ),
  dnd5e: JSON.stringify(
    {
      rulebook: 'dnd5e',
      playerName: '',
      occupation: '',
      /**
       * `classId` / `level` / `xp` 必须出现在模板里（2026-10-31 试跑发现）。
       *
       * 为什么：这三项决定了整条「规则」链路——
       * - `classId` → 生命骰面（短休花骰）、施法属性与法术列表、升级数值；
       * - `level` → 生命骰总数、法术位、熟练加值校验。
       *
       * 此前模板没有它们，玩家照模板速建出来的角色卡**永远停在「无职业」**：
       * 升级端点回 `E-RULE-01 这张角色卡没有填职业`、施法面板说「没有可用法术位」、
       * 短休花骰被拒「解析不到生命骰」。而界面上这些按钮都在，点了没反应或报错，
       * 玩家只会以为功能坏了。LMoP 官方 5 张预生成卡全部带职业，这条尤其要紧。
       *
       * 取值给具体默认值（与模板「插入后改数值即可」的既有约定一致）；
       * `classId` 必须是一个合法枚举值，写空串会被 schema 拒。
       * 可选值：fighter / bard / wizard / sorcerer / druid / paladin / cleric / rogue
       */
      classId: 'fighter',
      level: 1,
      xp: 0,
      abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
      proficiencyBonus: 2,
      ac: 10,
      hp: { max: 10, current: 10 },
      proficientSkills: [],
      proficientSaves: [],
    },
    null,
    2,
  ),
} as const;

function insertTemplate(kind: keyof typeof SHEET_TEMPLATES): void {
  manualSheetJson.value = SHEET_TEMPLATES[kind];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '请求失败';
}

/**
 * 管理面请求（薄包装）：头拼装与错误翻译只在 `http.ts` 一处
 * （M25 / P2-18 收敛；本文件原先那份 `authed` 是「同一规则的第二份拷贝」）。
 */
async function authed<T>(path: string, method: string, body?: unknown): Promise<T> {
  return adminRequestOrThrow<T>(
    path,
    {
      method: method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      ...(body === undefined ? {} : { body }),
    },
    { adminToken: readAdminToken() },
  );
}

async function refresh(): Promise<void> {
  busy.value = true;
  try {
    cards.value = await authed<CardEntry[]>('/cards', 'GET');
    if (store.roomId) {
      declared.value = await authed(`/rooms/${store.roomId}/pcs`, 'GET');
    }
    notice.value = '';
  } catch (error) {
    notice.value = messageOf(error);
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  void refresh();
});

async function upload(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = ''; // 允许重复选同一文件
  if (!file) return;
  busy.value = true;
  notice.value = '';
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    await authed('/cards', 'POST', {
      fileName: file.name,
      contentBase64: btoa(binary),
    });
    await refresh();
  } catch (error) {
    notice.value = `导入失败：${messageOf(error)}`;
  } finally {
    busy.value = false;
  }
}

async function remove(cardId: string): Promise<void> {
  busy.value = true;
  try {
    await authed(`/cards/${encodeURIComponent(cardId)}`, 'DELETE');
    await refresh();
  } catch (error) {
    notice.value = messageOf(error);
  } finally {
    busy.value = false;
  }
}

async function declareByCard(): Promise<void> {
  if (!store.roomId || !declareMemberId.value || !declareCardId.value) return;
  busy.value = true;
  notice.value = '';
  try {
    await authed(`/rooms/${store.roomId}/pcs/${declareMemberId.value}`, 'PUT', {
      cardId: declareCardId.value,
    });
    declareCardId.value = '';
    await refresh();
  } catch (error) {
    notice.value = `声明失败：${messageOf(error)}`;
  } finally {
    busy.value = false;
  }
}

async function declareBySheet(): Promise<void> {
  if (!store.roomId || !declareMemberId.value) return;
  let sheet: unknown;
  try {
    sheet = JSON.parse(manualSheetJson.value);
  } catch {
    notice.value = '速建表不是合法 JSON';
    return;
  }
  /**
   * 提交前用**真实 schema** 预检（M25 / P2-3 债 2）。
   *
   * 为什么非拦不可：Zod 的 object 默认 **strip 未知键且不报错**——Host 写了
   * `weapons:[{…, attackBonus:5, equipped:true}]`，服务端存下来只剩三个合法字段，
   * 界面却显示「成功」。那是**静默成功**，与「开团后改卡静默无效」同一类病。
   * 这里把被剥掉的字段名字列出来，并逐条给**替代写法**（不能只说「不支持」）。
   */
  const precheck = precheckSheet(sheet);
  if (!precheck.ok) {
    notice.value = precheck.message;
    return;
  }
  busy.value = true;
  notice.value = '';
  try {
    await authed(`/rooms/${store.roomId}/pcs/${declareMemberId.value}`, 'PUT', {
      sheet: precheck.data,
    });
    manualSheetJson.value = '';
    await refresh();
  } catch (error) {
    notice.value = `声明失败：${messageOf(error)}`;
  } finally {
    busy.value = false;
  }
}

async function undeclare(memberId: string): Promise<void> {
  if (!store.roomId) return;
  busy.value = true;
  try {
    await authed(`/rooms/${store.roomId}/pcs/${memberId}`, 'DELETE');
    await refresh();
  } catch (error) {
    notice.value = messageOf(error);
  } finally {
    busy.value = false;
  }
}

/**
 * 把名册里已声明的角色送进**当前会话**（M25 逃生门 C）。
 *
 * 中途加入的玩家：开团在先、绑卡在后，状态板里本来没有这个人。这个动作让服务端
 * 按开团口径装配并落板（含法术位铺底），成功后把状态板拉回本地——Host 立刻能看到
 * 这个人出现在看板与升级/施法面板里。
 */
async function syncToBoard(memberId: string): Promise<void> {
  if (!store.roomId || !sessionActive.value) return;
  busy.value = true;
  notice.value = '';
  okNotice.value = '';
  try {
    const res = await authed<{ notice: string }>(
      `/rooms/${store.roomId}/pcs/${memberId}/sync-to-board`,
      'POST',
    );
    okNotice.value = res.notice;
    // 写板走 REST（不广播），本地把状态板拉回来，免得界面还显示「这个人不在会话里」
    await store.fetchState();
  } catch (error) {
    notice.value = `同步失败：${messageOf(error)}`;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="bv-cards">
    <header class="bv-cards__head">
      <h2 class="bv-cards__title">角色卡</h2>
      <label class="bv-cards__upload">
        <input type="file" accept=".png,.json" :disabled="busy" @change="upload" />
      </label>
    </header>

    <!-- 2026-10-08 可用性改造：这一步在干什么、谁能操作、没卡怎么办，写在最上面 -->
    <p class="bv-cards__notice">
      这里是「谁演哪个角色」：① 上传玩家的角色卡（PNG/JSON）② 在下面把它绑到对应成员。
      只有建房者能做（需要管理令牌）；玩家自己想改数值，找建房者在这儿改。
      手上没有现成角色卡？用最下面的「速建表」直接填数值就行。
    </p>

    <!--
      开团后：名册改动不进当前会话（状态板只在开团时装配一次）。把话说清楚，别让「成功」骗人。
      但**不能因此把声明一律禁用**（P1-8）：那会让中途加入者连行都建不出来，
      而「同步进当前会话」只渲染在行里 —— 于是它推荐的路径被它自己关掉。
      所以下面按**成员**分两种说法，两种情况都给出**唯一一条能走的路**。
    -->
    <p v-if="sessionActive" class="bv-cards__hint bv-cards__hint--warn">
      已开团：名册改动<strong>不会自动进当前会话</strong>。
      <strong>还没进本场的成员</strong>可以在下面「声明 PC /
      撤销」，声明后点该行的「同步进当前会话」把他装进来；
      <strong>已在会话里的成员</strong
      >名册操作不会影响本场角色——换卡请重开团，改数值请用「状态板」。
    </p>

    <p v-if="okNotice" class="bv-cards__ok">{{ okNotice }}</p>
    <p v-if="notice" class="bv-cards__notice">{{ notice }}</p>

    <!--
      下面这块是**社区卡库**（`/cards`，上传 PNG/JSON 的那些）；
      页面末尾的「人物卡库」是**另一本**（`/pc-cards`，玩家自己存的角色）。
      给这块加个标题是为了让两本在界面上分得清——否则玩家会把社区卡的 id
      当成能「载入」的卡（服务端会回 404「人物卡不存在」）。
    -->
    <h3 class="bv-cards__section">社区卡库（{{ sortedCards.length }}）</h3>
    <ul class="bv-cards__list">
      <li v-for="card in sortedCards" :key="card.id" class="bv-cards__card">
        <span class="bv-cards__card-name">{{ card.name }}</span>
        <span class="bv-cards__card-meta">
          {{ card.kind === 'pc' ? '玩家卡' : 'KP 卡' }} · {{ card.rulebook ?? '规则书未标注' }}
        </span>
        <button
          class="bv-cards__btn bv-cards__btn--ghost"
          :disabled="busy"
          @click="remove(card.id)"
        >
          删除
        </button>
      </li>
    </ul>
    <p v-if="cards.length === 0 && !busy" class="bv-cards__hint">
      还没有卡——上传社区 PNG/JSON 角色卡（原样保存）。
    </p>

    <h3 class="bv-cards__section">已声明 PC（{{ declared.length }}）</h3>
    <ul class="bv-cards__list">
      <li v-for="d in declared" :key="d.memberId" class="bv-cards__card">
        <span class="bv-cards__card-name">{{ d.sheet.playerName }}</span>
        <span class="bv-cards__card-meta">
          {{ d.source === 'card' ? `来自卡 ${d.cardId}` : '速建表' }} ·
          {{ d.sheet.rulebook === 'dnd5e' ? 'D&D 5e' : 'COC7' }}
        </span>
        <!--
          逃生门 C：开团后才绑的卡，靠这一下真的进当前会话（这句话从一开始就是对的）。
          它曾经**不可达**：声明在开团后被一律禁用，而本按钮只渲染在「已声明 PC」的行里
          ⇒ 开团后进房的玩家没有行、也就没有这个按钮（P1-8）。现在声明按**成员**粒度放行，
          这条路才真的走得通。
        -->
        <button
          v-if="sessionActive"
          class="bv-cards__btn"
          :disabled="busy || alreadyOnBoard(d.memberId)"
          :title="
            alreadyOnBoard(d.memberId)
              ? '已在当前会话中：同步会覆盖 HP/法术位/状态等会话态数据，服务端会拒绝'
              : '把这名角色按开团口径装进当前会话（含法术位铺底）'
          "
          @click="syncToBoard(d.memberId)"
        >
          {{ alreadyOnBoard(d.memberId) ? '已在会话中' : '同步进当前会话' }}
        </button>
        <button
          class="bv-cards__btn bv-cards__btn--ghost"
          :disabled="busy || undeclareBlockReason(d.memberId) !== null"
          :title="undeclareBlockReason(d.memberId) ?? rosterEditInfoText(sessionActive)"
          @click="undeclare(d.memberId)"
        >
          撤销
        </button>
      </li>
    </ul>
    <p v-if="declared.length === 0" class="bv-cards__hint">
      {{
        sessionActive
          ? '还没有人声明——已开团也能声明：选成员 + 选卡 →「用卡声明」→ 再点该行的「同步进当前会话」把他装进本场。'
          : '尚未声明——开团前把玩家卡绑到成员，随开团进状态板。'
      }}
    </p>

    <h3 class="bv-cards__section">声明 PC</h3>
    <div class="bv-cards__row">
      <select v-model="declareMemberId" class="bv-cards__select">
        <option value="" disabled>选择成员</option>
        <option v-for="m in memberOptions" :key="m.id" :value="m.id">{{ m.name }}</option>
      </select>
      <select v-model="declareCardId" class="bv-cards__select">
        <option value="" disabled>选择玩家卡</option>
        <option v-for="c in pcCards" :key="c.id" :value="c.id">{{ c.name }}</option>
      </select>
      <button
        class="bv-cards__btn"
        :disabled="busy || declareBlockReason !== null || !declareMemberId || !declareCardId"
        :title="declareBlockReason ?? rosterEditInfoText(sessionActive)"
        @click="declareByCard"
      >
        用卡声明
      </button>
    </div>
    <div class="bv-cards__row bv-cards__templates">
      <span class="bv-cards__hint">速建表模板：</span>
      <button
        class="bv-cards__btn bv-cards__btn--ghost"
        type="button"
        @click="insertTemplate('coc7')"
      >
        COC7
      </button>
      <button
        class="bv-cards__btn bv-cards__btn--ghost"
        type="button"
        @click="insertTemplate('dnd5e')"
      >
        D&amp;D 5e
      </button>
    </div>
    <textarea
      v-model="manualSheetJson"
      class="bv-cards__json"
      rows="6"
      placeholder="无卡速建表：粘贴 PCSheet JSON，或从上方模板插入后修改（COC7 / D&D 5e 两套字段体系）"
    ></textarea>
    <button
      class="bv-cards__btn"
      :disabled="
        busy || declareBlockReason !== null || !declareMemberId || manualSheetJson.trim() === ''
      "
      :title="declareBlockReason ?? rosterEditInfoText(sessionActive)"
      @click="declareBySheet"
    >
      用速建表声明
    </button>

    <!--
      人物卡库（K4）：**第二本卡库**——玩家自己存的角色。
      放在这个页签里而不是新开一个标签：本仓的标签已经够多了（8 个），
      「角色卡」本来就是「谁演哪个角色 + 角色从哪来」这件事的地方，
      两本卡库是同一件事的两面。
    -->
    <PcCardLibraryPanel />
  </section>
</template>

<style scoped>
.bv-cards {
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-2);
  font-size: 13px;
}
.bv-cards__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--bv-space-2);
}
.bv-cards__title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}
.bv-cards__upload input {
  max-width: 200px;
  font-size: 11px;
  color: var(--bv-text-secondary);
}
.bv-cards__notice {
  margin: 0;
  padding: var(--bv-space-2);
  border: 1px solid var(--bv-judge-fail);
  border-radius: var(--bv-radius-card);
  color: var(--bv-judge-fail);
  font-size: 12px;
  /* 预检告警是「字段名 + 逐条替代写法」的多行文本，保留换行才读得清 */
  white-space: pre-line;
}
/* 成功提示：与红底错误分开，避免「同步成功」看起来像报错 */
.bv-cards__ok {
  margin: 0;
  padding: var(--bv-space-2);
  border: 1px solid var(--bv-judge-pass, #1b6b3a);
  border-radius: var(--bv-radius-card);
  color: var(--bv-judge-pass, #1b6b3a);
  font-size: 12px;
}
/* 开团提醒：不是错误，但必须比普通灰色提示更显眼（安静失败的代价是玩家以为功能坏了） */
.bv-cards__hint--warn {
  border-left: 3px solid var(--bv-status-exhausted, #c8a45a);
  padding-left: var(--bv-space-2);
  color: var(--bv-text-primary);
}
.bv-cards__list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: var(--bv-space-1);
}
.bv-cards__card {
  display: flex;
  align-items: center;
  gap: var(--bv-space-2);
  padding: var(--bv-space-1) var(--bv-space-2);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  background: var(--bv-bg-elevated);
}
.bv-cards__card-name {
  font-weight: 600;
}
.bv-cards__card-meta {
  flex: 1;
  color: var(--bv-text-tertiary);
  font-size: 11px;
}
.bv-cards__section {
  margin: var(--bv-space-2) 0 0;
  font-size: 12px;
  color: var(--bv-text-tertiary);
  letter-spacing: 0.1em;
}
.bv-cards__row {
  display: flex;
  gap: var(--bv-space-2);
}
.bv-cards__templates {
  align-items: center;
}
.bv-cards__select {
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
.bv-cards__json {
  width: 100%;
  box-sizing: border-box;
  padding: var(--bv-space-2);
  border: 1px solid var(--bv-line-subtle);
  border-radius: var(--bv-radius-card);
  background: var(--bv-bg-elevated);
  color: var(--bv-text-primary);
  font: ui-monospace, monospace;
  font-size: 11px;
  resize: vertical;
}
.bv-cards__btn {
  padding: var(--bv-space-1) var(--bv-space-3);
  border: none;
  border-radius: var(--bv-radius-card);
  background: var(--bv-accent);
  color: var(--bv-bg-canvas);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.bv-cards__btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.bv-cards__btn--ghost {
  background: transparent;
  border: 1px solid var(--bv-line-subtle);
  color: var(--bv-text-secondary);
}
.bv-cards__hint {
  margin: 0;
  color: var(--bv-text-tertiary);
  font-size: 12px;
}
</style>
