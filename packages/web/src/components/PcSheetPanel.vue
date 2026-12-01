<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { DAMAGE_TYPES, type Dnd5eSheet, type Resource, type Spell } from '@behindveil/shared';
import { readAdminToken } from '../admin-token';
import { fetchSpellLibrary, type SpellLibraryResponse } from '../spell-tools';
import {
  DAMAGE_TYPE_LABELS,
  classSkillProficiencyRows,
  fetchClassProficiencyText,
  mayCastSpells,
  pcSheetView,
  type SheetRow,
} from '../pc-sheet';
import {
  CONSUMABLE_COUNT_MAX,
  ITEM_BONUS_MAX,
  consumableRowsOf,
  effectOf,
  effectsFor,
  giveArmor,
  giveConsumable,
  giveWeapon,
  itemRowsOf,
  mayUseConsumable,
  removeItem,
  removeWeapon,
  selfUseBlockedReason,
  setActiveWeapon,
  stateUpdateErrorText,
  toggleItem,
  unequipWeapon,
  weaponFieldDefaults,
  weaponRowsOf,
  type ItemDraft,
  type ItemEffectId,
  type SheetOpResult,
} from '../item-tools';
import { useSessionStore } from '../stores/session';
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
 *
 * M25 / P2-1 加了一块**例外**：底部的「物品（Host）」——战利品给与/换手/取走。
 * 为什么破例放这里：LMoP 的塔隆在鸦爪巢穴的宝箱里、龙卫在潮音洞穴、光明使者在
 * 鸦爪堡，每一幕的奖励都靠「捡到」这个动作，而此前 Host 只能手改整张角色卡的 JSON。
 * 它**只在 Host/副 Host 可见**（玩家不能给自己发装备），且只走既有 `state:update`
 * 乐观锁通道（不新增协议事件）。纯计算在 `item-tools.ts`，这里只管接线与文案。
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
  /**
   * ⚠️ 这里**原本有个 `adminToken?: string` prop**（由状态板把 `store.adminToken` 传下来）。
   * M25 / P2-18 删掉了：那是**令牌的第二份来源**（缓存副本），与 sessionStorage 可能不一致。
   * 现在本组件自己 `readAdminToken()`（唯一读取口）——**别再把它做成 prop**。
   */
  /** 注入 fetch（测试用） */
  fetchImpl?: typeof fetch;
  /**
   * **服务端算好的派生只读值**（P2-26）：目前只有被动察觉。
   * ⚠️ **前端不重算**（唯一实现在服务端 `passivePerceptionOf`）；没有就不显示。
   */
  derived?: { passivePerception?: number } | undefined;
}>();

const emit = defineEmits<{ close: [] }>();

const spells = ref<Spell[]>([]);
/** 法术库是否已加载完成（区分「没加载」与「加载了但为空」） */
const spellsLoaded = ref<boolean | null>(null);
const spellError = ref<string | null>(null);

const deps = computed<FetchDeps>(() => ({
  adminToken: readAdminToken(),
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

/**
 * 职业技能熟练（可选清单，M25 / P2-13）。
 *
 * 数据在**职业定义**里（`GET /dnd2024/classes/:classId` 的 `skillProficiencies`），
 * 卡上只有玩家**已经选中的**那几项（`proficientSkills`）——所以「能选哪些」必须现拉。
 * 拉不到或解析不出 → **warn 行**（不是空白）：诗人的旧数据就是一句「任选3项（见第一章）」，
 * 界面当时静默显示成「没有可选技能」。
 */
const classSkillRows = ref<SheetRow[]>([]);

async function loadClassSkills(): Promise<void> {
  const classId = classIdOf();
  if (classId === undefined) {
    classSkillRows.value = [];
    return;
  }
  const res = await fetchClassProficiencyText({
    classId,
    adminToken: readAdminToken(),
    ...(props.fetchImpl !== undefined ? { fetchImpl: props.fetchImpl } : {}),
  });
  classSkillRows.value = res.ok
    ? classSkillProficiencyRows(res.text ?? '')
    : [
        {
          label: '技能熟练',
          value: `⚠️ ${res.message ?? '职业数据拉取失败'}`,
          tone: 'warn' as const,
        },
      ];
}

const view = computed(() =>
  pcSheetView({
    sheet: props.sheet,
    resources: props.resources,
    spells: spells.value,
    ...(spellsLoaded.value !== null ? { spellsLoaded: spellsLoaded.value } : {}),
    ...(props.conditions !== undefined ? { conditions: props.conditions } : {}),
    ...(classSkillRows.value.length > 0 ? { classSkills: classSkillRows.value } : {}),
    // P2-26：被动察觉等派生值**由服务端算好传下来**（前端不重算）
    ...(props.derived !== undefined ? { derived: props.derived } : {}),
  }),
);

/** 折叠状态：默认全展开，点标题收起 */
const collapsed = ref<Record<string, boolean>>({});
function toggle(id: string): void {
  collapsed.value = { ...collapsed.value, [id]: !collapsed.value[id] };
}

onMounted(() => {
  void loadSpells();
  void loadClassSkills();
});
watch(
  () => props.pcKey,
  () => {
    spellsLoaded.value = null;
    void loadSpells();
    void loadClassSkills();
  },
);
watch(
  () => props.sheet,
  () => {
    void loadSpells();
    void loadClassSkills();
  },
);

/* ------------------------------------------------------------------ *
 * 物品（Host）：战利品给与 / 换手 / 取走（M25 / P2-1）
 *
 * 权限：只画给 Host（副 Host 由服务端门禁放行，本轮 UI 只认 host——玩家不能
 * 给自己发装备，那等于自选奖励）。
 * 数据：以 **store 的状态板为准**（`props.sheet` 只用于展示）——`state:update`
 * 的 `patch.pcs[键]` 是**整条 PC 覆盖**语义，必须拿最新那一条去改。
 * ------------------------------------------------------------------ */

const store = useSessionStore();
// 副 Host 也能发物品（服务端本就允许他写状态板）——用 canHost 而不是 role（M25 / P2-3）
const isHost = computed(() => store.canHost);

const sheetNow = computed<Dnd5eSheet | null>(() => {
  const pc = store.stateBoard?.pcs[props.pcKey];
  if (pc === undefined || pc.sheet.rulebook !== 'dnd5e') return null;
  return pc.sheet;
});

const weaponsView = computed(() =>
  sheetNow.value === null ? { rows: [], activeName: undefined } : weaponRowsOf(sheetNow.value),
);
const itemsView = computed(() => (sheetNow.value === null ? [] : itemRowsOf(sheetNow.value)));
/** 清单里的消耗品（治疗药水这类）：界面「使用」按钮靠下标发 `item:use` */
const consumableView = computed(() =>
  sheetNow.value === null ? [] : consumableRowsOf(sheetNow.value),
);
/** 消耗品的 `items[]` 下标（装备那一栏要把它们摘出去：药水没有「穿上」） */
const consumableIndexes = computed(() => new Set(consumableView.value.map((row) => row.index)));
/** 护甲 / 饰品行（不含消耗品，否则会多出没意义的「穿上/脱下」） */
const equipmentView = computed(() =>
  itemsView.value.filter((row) => !consumableIndexes.value.has(row.index)),
);
/** 这张卡是不是**查看者自己的**（玩家自助用物品的判据） */
const isOwnCard = computed(() => store.memberId !== '' && props.pcKey === store.memberId);
/** 本人现在能不能自己喝（0 血昏迷的**普通玩家** → 只能让 Host/副 Host 灌药） */
const selfBlocked = computed(() =>
  selfUseBlockedReason({
    isSelf: isOwnCard.value,
    canHost: isHost.value,
    hpCurrent: sheetNow.value?.hp.current ?? 1,
  }),
);

const itemForm = reactive<ItemDraft>({
  name: '',
  kind: 'weapon',
  bonus: 1,
  equip: false,
  damageExpr: '1d8',
  damageType: 'slashing',
  effectId: '',
  count: 1,
});
const opError = ref<string | null>(null);
const opNotice = ref<string | null>(null);
/** 用户是否动过武器的伤害字段（动过就不再被预填覆盖） */
const formTouched = ref(false);

/**
 * 特殊效果下拉的选项：**按当前类型过滤**（标签是效果描述，id 放 value）。
 *
 * 过滤而不是「全列 + 提交时拦」：把「治疗药水」列在武器类型下，Host 会先选中、
 * 再被拒——那是把可预见的错误留给用户去撞。
 */
const effects = computed(() => effectsFor(itemForm.kind));

/**
 * 选了特殊效果 → **自动把「类型」切到它该挂的清单**。
 *
 * 这是任务的核心防线：光明使者是武器、龙卫是护甲、治疗药水是消耗品；Host 手滑
 * 选错类型时，效果会**静默不生效**。自动切换之外，`item-tools.ts` 的构造函数
 * 还会**再拦一次**（双向防守：可能被绕过，比如先选效果、再手切回错误类型提交）。
 */
function onEffectChange(): void {
  const effect = effectOf(itemForm.effectId);
  if (effect === undefined) return;
  itemForm.kind = effect.kind;
}

function prefillWeaponFields(): void {
  const sheet = sheetNow.value;
  if (sheet === null || formTouched.value) return;
  const defaults = weaponFieldDefaults(sheet);
  itemForm.damageExpr = defaults.damageExpr;
  itemForm.damageType = defaults.damageType;
}

watch(
  () => props.pcKey,
  () => {
    formTouched.value = false;
    opError.value = null;
    opNotice.value = null;
    prefillWeaponFields();
  },
  { immediate: true },
);
watch(sheetNow, (sheet, before) => {
  // 只在「第一次拿到这张卡」时预填，避免广播到达时把正在输入的内容顶掉
  if (sheet !== null && before == null) prefillWeaponFields();
});
watch(
  () => weaponsView.value.activeName,
  () => {
    // 换手之后伤害字段还停在上一件武器上，是「默认值骗人」的坑：
    // 用户没动过这些字段时跟着当前武器刷新（动过就尊重用户输入）。
    prefillWeaponFields();
  },
);

/**
 * `state:update` **没有 ack**：服务端冲突时只 `emitError`（`[E-ST-01] ...`）并广播最新版。
 * 所以失败只能从 `store.error` 的新变化里认出来——认出来才提示，认不出不吞。
 */
const lastSeenStoreError = ref<string | undefined>(store.error);
watch(
  () => store.error,
  (err) => {
    if (err === undefined || err === lastSeenStoreError.value) return;
    lastSeenStoreError.value = err;
    const text = stateUpdateErrorText(err);
    if (text !== undefined) opError.value = text;
  },
);

/** 5e 卡在场才谈得上写物品；不是 5e 卡给可读原因（不静默） */
function requireSheet(): Dnd5eSheet | null {
  const sheet = sheetNow.value;
  if (sheet === null) {
    opError.value = '这张卡不是 5e 角色卡（或状态板还没加载），物品加值没有地方可写';
    return null;
  }
  return sheet;
}

/** 提交一次改动：失败显示原因，成功走既有乐观锁通道并把提示留在面板里 */
function run(result: SheetOpResult, onOk?: () => void): void {
  if (!result.ok) {
    opError.value = result.reason;
    opNotice.value = null;
    return;
  }
  const pc = store.stateBoard?.pcs[props.pcKey];
  if (pc === undefined) {
    opError.value = '状态板上找不到这个角色（可能刚被他人更新），请重开详情再试';
    return;
  }
  store.updateState({ pcs: { [props.pcKey]: { ...pc, sheet: result.sheet } } });
  opError.value = null;
  opNotice.value = result.notice ?? '已提交（等状态板广播回来即生效）';
  onOk?.();
}

function submitGive(): void {
  const sheet = requireSheet();
  if (sheet === null) return;
  const draft = { ...itemForm };
  /**
   * 提交成功后清掉名称**并把「立刻装备」复位为不勾**。
   *
   * 不复位会踩到一个真陷阱（2026-10-31 真实 UI 试跑发现）：勾过一次之后，
   * 下一件物品会在 Host 没再看这个框的情况下**默默被装备**——正好与
   * 「捡到 ≠ 戴上」的默认口径相反。每次给与都该是一次新的、显式的决定。
   */
  const afterGiveSuccess = (): void => {
    itemForm.name = '';
    itemForm.equip = false;
    // 特殊效果同「立刻装备」一个道理：每次给与都是一次新的显式决定，
    // 不复位的话下一件普通物品会带着上一件的 itemId 静默生效（P2-4）。
    itemForm.effectId = '';
    // 数量同理：不复位会「我给的是 1 瓶，结果又给了 3 瓶」（P2-6）
    itemForm.count = 1;
  };
  run(
    draft.kind === 'weapon'
      ? giveWeapon(sheet, draft)
      : draft.kind === 'consumable'
        ? giveConsumable(sheet, draft)
        : giveArmor(sheet, draft),
    afterGiveSuccess,
  );
}

/**
 * 使用一件消耗品（M25 / P2-6）。
 *
 * **不许客户端算治疗量**：这里只把「谁的第几件」发给服务端，`2d4+2` 由服务端
 * `rollDice` + CSPRNG 掷、`recordDice` 落审计，回包给一句可读播报。
 */
function useConsumable(index: number): void {
  if (!mayUseConsumable({ isSelf: isOwnCard.value, canHost: isHost.value })) {
    opError.value = '只能给自己的角色用物品；给他人用药请让 Host / 副 Host 操作';
    return;
  }
  store.useItem(`pc:${props.pcKey}`, index, (resp) => {
    if (resp?.ok === false) {
      opError.value = resp.message ?? '使用失败';
      opNotice.value = null;
      return;
    }
    opError.value = null;
    opNotice.value = resp?.message ?? '已使用（等状态板广播回来即生效）';
  });
}
function equipWeapon(name: string): void {
  const sheet = requireSheet();
  if (sheet !== null) run(setActiveWeapon(sheet, name));
}
function stashWeapon(name: string): void {
  const sheet = requireSheet();
  if (sheet !== null) run(unequipWeapon(sheet, name));
}
function takeWeapon(name: string): void {
  const sheet = requireSheet();
  if (sheet !== null) run(removeWeapon(sheet, name));
}
function flipItem(index: number): void {
  const sheet = requireSheet();
  if (sheet !== null) run(toggleItem(sheet, index));
}
function takeItem(index: number): void {
  const sheet = requireSheet();
  if (sheet !== null) run(removeItem(sheet, index));
}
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

      <!-- 物品（Host）：把战利品交给这个角色（M25 / P2-1） -->
      <div v-if="isHost && sheetNow !== null" class="bv-sheet__section">
        <button class="bv-sheet__section-head" type="button" @click="toggle('items')">
          <span class="bv-sheet__section-title">物品（Host）</span>
          <span class="bv-sheet__section-count">
            {{ weaponsView.rows.length + itemsView.length }}
          </span>
          <span class="bv-sheet__chev">{{ collapsed['items'] ? '▸' : '▾' }}</span>
        </button>

        <div v-if="!collapsed['items']" class="bv-items">
          <p class="bv-sheet__hint">
            把战利品交给 {{ view.name }}。「捡到 ≠ 戴上」——<strong>默认不装备</strong>，
            给了之后在这里换手。
          </p>

          <div class="bv-items__form">
            <label class="bv-items__field"
              >名称
              <input
                v-model="itemForm.name"
                class="bv-items__input"
                placeholder="塔隆"
                maxlength="60"
              />
            </label>
            <label class="bv-items__field"
              >类型
              <select v-model="itemForm.kind" class="bv-items__select">
                <option value="weapon">武器</option>
                <option value="armor">护甲饰品</option>
                <option value="consumable">消耗品（药水等）</option>
              </select>
            </label>
            <label class="bv-items__field"
              >加值
              <input
                v-model="itemForm.bonus"
                class="bv-items__num"
                type="number"
                min="0"
                :max="ITEM_BONUS_MAX"
              />
            </label>
            <!-- 消耗品没有加值概念：给几个才是关键（LMoP 一处就能捡到 2–3 瓶） -->
            <label v-if="itemForm.kind === 'consumable'" class="bv-items__field"
              >数量
              <input
                v-model="itemForm.count"
                class="bv-items__num"
                type="number"
                min="1"
                :max="CONSUMABLE_COUNT_MAX"
              />
            </label>
            <template v-if="itemForm.kind === 'weapon'">
              <label class="bv-items__field"
                >伤害骰式
                <input
                  v-model="itemForm.damageExpr"
                  class="bv-items__input"
                  placeholder="1d8+3"
                  maxlength="40"
                  @input="formTouched = true"
                />
              </label>
              <label class="bv-items__field"
                >伤害类型
                <select
                  v-model="itemForm.damageType"
                  class="bv-items__select"
                  @change="formTouched = true"
                >
                  <option v-for="t in DAMAGE_TYPES" :key="t" :value="t">
                    {{ DAMAGE_TYPE_LABELS[t] ?? t }}
                  </option>
                </select>
              </label>
            </template>
            <label class="bv-items__field"
              >特殊效果
              <!-- 标签是效果描述、id 放 value；选中即自动把「类型」切到它该挂的清单。
                   构造层还有第二道防线：类型与效果不匹配时提交会被拦下。 -->
              <select v-model="itemForm.effectId" class="bv-items__select" @change="onEffectChange">
                <option v-for="e in effects" :key="e.id" :value="e.id">{{ e.label }}</option>
              </select>
            </label>
            <!-- 消耗品不是「穿戴」的东西：勾「立刻装备」没有意义，所以这一栏对消耗品不显示 -->
            <label v-if="itemForm.kind !== 'consumable'" class="bv-items__check">
              <input v-model="itemForm.equip" type="checkbox" />
              立刻装备（默认不勾：捡到 ≠ 戴上）
            </label>
            <button class="bv-items__submit" type="button" @click="submitGive()">
              交给 {{ view.name }}
            </button>
          </div>

          <p v-if="opNotice" class="bv-items__ok">{{ opNotice }}</p>
          <p v-if="opError" class="bv-sheet__err">{{ opError }}</p>

          <p v-if="weaponsView.rows.length > 0" class="bv-items__label">
            武器（当前武器：{{ weaponsView.activeName ?? '—' }}）
          </p>
          <ul v-if="weaponsView.rows.length > 0" class="bv-items__list">
            <li v-for="row in weaponsView.rows" :key="`w${row.index}`" class="bv-items__row">
              <span class="bv-items__name">{{ row.name }}</span>
              <span v-if="row.bonusText" class="bv-items__tag"
                >{{ row.bonusText }}（魔法武器）</span
              >
              <span v-if="row.effectText" class="bv-items__tag bv-items__tag--effect">{{
                row.effectText
              }}</span>
              <span class="bv-items__state">{{
                row.active ? '当前武器' : `未持有（当前持有「${weaponsView.activeName ?? '—'}」）`
              }}</span>
              <button
                v-if="row.active"
                class="bv-items__btn"
                type="button"
                @click="stashWeapon(row.name)"
              >
                卸下
              </button>
              <button v-else class="bv-items__btn" type="button" @click="equipWeapon(row.name)">
                设为当前武器
              </button>
              <button
                class="bv-items__btn bv-items__btn--ghost"
                type="button"
                @click="takeWeapon(row.name)"
              >
                取走
              </button>
            </li>
          </ul>
          <p v-else class="bv-sheet__hint">这个角色还没有登记武器。</p>

          <p v-if="equipmentView.length > 0" class="bv-items__label">护甲 / 饰品</p>
          <ul v-if="equipmentView.length > 0" class="bv-items__list">
            <li v-for="row in equipmentView" :key="`i${row.index}`" class="bv-items__row">
              <span class="bv-items__name">{{ row.name }}</span>
              <span v-if="row.bonusText" class="bv-items__tag">{{ row.bonusText }}</span>
              <span v-if="row.effectText" class="bv-items__tag bv-items__tag--effect">{{
                row.effectText
              }}</span>
              <span class="bv-items__state">{{
                row.equipped ? '已装备' : '未装备（不生效）'
              }}</span>
              <button class="bv-items__btn" type="button" @click="flipItem(row.index)">
                {{ row.equipped ? '脱下' : '穿上' }}
              </button>
              <button
                class="bv-items__btn bv-items__btn--ghost"
                type="button"
                @click="takeItem(row.index)"
              >
                取走
              </button>
            </li>
          </ul>
          <p v-else class="bv-sheet__hint">这个角色还没有护甲/饰品。</p>

          <!-- 消耗品（M25 / P2-6）：Host 可以对任何角色按「使用」（含给昏迷队友灌药） -->
          <template v-if="consumableView.length > 0">
            <p class="bv-items__label">消耗品（按「使用」即喝下）</p>
            <ul class="bv-items__list">
              <li v-for="row in consumableView" :key="`c${row.index}`" class="bv-items__row">
                <span class="bv-items__name">{{ row.name }}</span>
                <span class="bv-items__tag bv-items__tag--count">×{{ row.count }}</span>
                <span class="bv-items__tag bv-items__tag--effect">{{ row.effectText }}</span>
                <span v-if="!row.usable" class="bv-items__state">已用完</span>
                <button
                  class="bv-items__btn bv-items__btn--use"
                  type="button"
                  :disabled="!row.usable"
                  :title="row.usable ? '给这个角色用一瓶（治疗量由服务端掷）' : '已经用完了'"
                  @click="useConsumable(row.index)"
                >
                  使用
                </button>
                <button
                  class="bv-items__btn bv-items__btn--ghost"
                  type="button"
                  @click="takeItem(row.index)"
                >
                  取走
                </button>
              </li>
            </ul>
          </template>
        </div>
      </div>

      <!--
        我的消耗品（M25 / P2-6）：**玩家自助**的入口。
        为什么单开一块：「物品（Host）」是 Host-only（玩家不能给自己发装备），
        但「喝自己包里的药水」是角色自己的动作，不该每次都要 Host 代按。
        只显示**查看者自己的卡**（`isOwnCard`）——看别人的卡不会有这个按钮，
        与 `mayUseConsumable` / 服务端权限同一口径。
      -->
      <div
        v-if="!isHost && isOwnCard && sheetNow !== null && consumableView.length > 0"
        class="bv-sheet__section"
      >
        <button class="bv-sheet__section-head" type="button" @click="toggle('items')">
          <span class="bv-sheet__section-title">我的消耗品</span>
          <span class="bv-sheet__section-count">{{ consumableView.length }}</span>
          <span class="bv-sheet__chev">{{ collapsed['items'] ? '▸' : '▾' }}</span>
        </button>
        <div v-if="!collapsed['items']" class="bv-items">
          <p class="bv-sheet__hint">
            你自己包里的东西，自己就能用（治疗量由服务端掷骰，界面不参与计算）。
          </p>
          <p v-if="selfBlocked" class="bv-sheet__err">{{ selfBlocked }}</p>
          <p v-if="opNotice" class="bv-items__ok">{{ opNotice }}</p>
          <p v-if="opError" class="bv-sheet__err">{{ opError }}</p>
          <ul class="bv-items__list">
            <li v-for="row in consumableView" :key="`my${row.index}`" class="bv-items__row">
              <span class="bv-items__name">{{ row.name }}</span>
              <span class="bv-items__tag bv-items__tag--count">×{{ row.count }}</span>
              <span class="bv-items__tag bv-items__tag--effect">{{ row.effectText }}</span>
              <span v-if="!row.usable" class="bv-items__state">已用完</span>
              <button
                class="bv-items__btn bv-items__btn--use"
                type="button"
                :disabled="!row.usable || selfBlocked !== null"
                :title="selfBlocked ?? (row.usable ? '喝下这一瓶' : '已经用完了')"
                @click="useConsumable(row.index)"
              >
                使用
              </button>
            </li>
          </ul>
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

/* 物品（Host）块：给与表单 + 武器/物品清单（M25 / P2-1） */
.bv-items {
  margin-top: 6px;
}
.bv-items__form {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 6px 9px;
  margin-top: 8px;
  padding: 9px;
  border: 1px solid rgba(255, 255, 255, 0.09);
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.02);
}
.bv-items__field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 10.5px;
  opacity: 0.85;
}
.bv-items__input,
.bv-items__num,
.bv-items__select {
  width: 100%;
  box-sizing: border-box;
  padding: 4px 6px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 5px;
  background: rgba(0, 0, 0, 0.25);
  color: inherit;
  font-size: 12px;
}
.bv-items__check {
  display: flex;
  align-items: center;
  gap: 6px;
  grid-column: 1 / -1;
  font-size: 11px;
  opacity: 0.85;
}
.bv-items__submit {
  grid-column: 1 / -1;
  padding: 6px 10px;
  border: 1px solid rgba(200, 164, 90, 0.5);
  border-radius: 6px;
  background: rgba(200, 164, 90, 0.16);
  color: #e2c07a;
  font-size: 12px;
  cursor: pointer;
}
.bv-items__submit:hover {
  background: rgba(200, 164, 90, 0.26);
}
.bv-items__ok {
  margin: 7px 0 0;
  padding: 6px 9px;
  border-radius: 5px;
  background: rgba(90, 160, 100, 0.16);
  color: #9fd6a6;
  font-size: 11.5px;
  line-height: 1.55;
}
.bv-items__label {
  margin: 10px 0 0;
  font-size: 11.5px;
  font-weight: 600;
  opacity: 0.85;
}
.bv-items__list {
  margin: 5px 0 0;
  padding: 0;
  list-style: none;
}
.bv-items__row {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  padding: 4px 0;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  font-size: 12px;
}
.bv-items__name {
  font-weight: 500;
}
.bv-items__tag {
  padding: 1px 5px;
  border-radius: 3px;
  background: rgba(200, 164, 90, 0.16);
  color: #c8a45a;
  font-size: 10px;
}
/* 特殊效果标签与加值标签同族不同色：加值是数字，效果是行为，扫一眼要能分开 */
.bv-items__tag--effect {
  background: rgba(120, 170, 220, 0.16);
  color: #8fb8dd;
}
/* 数量标签（消耗品 ×N）：颜色与「已用完」的灰形成对比，剩下的瓶数要一眼看见 */
.bv-items__tag--count {
  background: rgba(110, 190, 140, 0.16);
  color: #7fce9c;
}
/* 使用按钮：与「取走/穿上」的次级样式区分开——它是这一块的主操作 */
.bv-items__btn--use {
  background: rgba(200, 164, 90, 0.18);
  color: #e2c178;
  border-color: rgba(200, 164, 90, 0.35);
}
.bv-items__btn--use:disabled {
  opacity: 0.45;
}
.bv-items__state {
  font-size: 10.5px;
  opacity: 0.62;
}
.bv-items__btn {
  margin-left: auto;
  padding: 2px 8px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.06);
  color: inherit;
  font-size: 11px;
  cursor: pointer;
}
.bv-items__btn + .bv-items__btn {
  margin-left: 0;
}
.bv-items__btn:hover {
  background: rgba(255, 255, 255, 0.13);
}
.bv-items__btn--ghost {
  opacity: 0.75;
}
</style>
