<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import {
  assetUrl,
  groupsOfKind,
  hasBothVariants,
  mapPathFor,
  parseManifest,
  resolveMapVariant,
  type MapVariant,
  type ModuleAssetItem,
  type ModuleAssetManifest,
} from '../module-gallery';

/**
 * 模组图册（美术素材）。
 *
 * 素材随模组包分发：`data/modules/<id>/assets/assets.json` 有索引时，
 * 服务端 `GET /modules/:id/assets` 返回清单，本组件渲染地图与角色卡。
 *
 * 三条约定：
 * 1. **素材是增强，不是前置**：拿不到索引（老模组没有 assets）就整块隐藏。
 * 2. **地图分 DM / 玩家两版**：默认 DM 版，标签一眼能切，图下常驻剧透提醒。
 * 3. **点图放大**：大图走灯箱，别把正文版面撑破。
 */

const props = defineProps<{ moduleId: string }>();

const manifest = ref<ModuleAssetManifest | null>(null);
const error = ref<string | null>(null);
/** 每张地图当前选中的版本：key = item.id */
const chosen = ref<Record<string, MapVariant>>({});
/** 灯箱当前图片 URL */
const lightbox = ref<string | null>(null);

const mapGroups = computed(() => groupsOfKind(manifest.value, 'map'));
const charGroups = computed(() => groupsOfKind(manifest.value, 'character'));

function url(relPath: string): string {
  return assetUrl(props.moduleId, relPath);
}

/** 当前生效的版本（请求的版本没有图时退化到另一版） */
function activeVariant(item: ModuleAssetItem): MapVariant | null {
  return resolveMapVariant(item, chosen.value[item.id] ?? 'dm');
}

function currentSrc(item: ModuleAssetItem): string | null {
  const variant = activeVariant(item);
  if (variant === null) return null;
  const rel = mapPathFor(item, variant);
  return rel === null ? null : url(rel);
}

function switchTo(itemId: string, variant: MapVariant): void {
  chosen.value = { ...chosen.value, [itemId]: variant };
}

function openLightbox(src: string): void {
  lightbox.value = src;
}

function closeLightbox(): void {
  lightbox.value = null;
}

async function load(): Promise<void> {
  if (props.moduleId === '') {
    manifest.value = null;
    return;
  }
  error.value = null;
  try {
    const res = await fetch(`/modules/${encodeURIComponent(props.moduleId)}/assets`);
    if (res.status === 404) {
      // 该模组没有素材索引：静默隐藏，属正常状态而非错误
      manifest.value = null;
      return;
    }
    const payload: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const message = (payload as { message?: unknown } | null)?.message;
      throw new Error(typeof message === 'string' ? message : `素材加载失败（${res.status}）`);
    }
    manifest.value = parseManifest(payload);
  } catch (e) {
    error.value = e instanceof Error ? e.message : '素材加载失败';
    manifest.value = null;
  }
}

function onLightboxKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') closeLightbox();
}

onMounted(load);
watch(() => props.moduleId, load);
</script>

<template>
  <section v-if="manifest !== null || error !== null" class="bv-gallery">
    <header class="bv-gallery__head">
      <h3 class="bv-gallery__title">模组图册</h3>
      <p class="bv-gallery__lead">这个剧本自带的地图与角色卡。素材随剧本一起分发，离线也能看。</p>
    </header>

    <div v-if="error" class="bv-gallery__err">{{ error }}</div>

    <div v-for="group in mapGroups" :key="group.id" class="bv-gallery__group">
      <h4 class="bv-gallery__group-title">{{ group.title }}</h4>
      <p v-if="group.desc" class="bv-gallery__group-desc">{{ group.desc }}</p>
      <p v-if="group.warn" class="bv-gallery__warn">⚠ {{ group.warn }}</p>

      <div class="bv-gallery__maps">
        <figure v-for="item in group.items" :key="item.id" class="bv-map">
          <figcaption class="bv-map__cap">
            <span class="bv-map__name">{{ item.title }}</span>
            <span v-if="item.en" class="bv-map__en">{{ item.en }}</span>
            <span v-if="item.desc" class="bv-map__desc">{{ item.desc }}</span>
          </figcaption>

          <div v-if="hasBothVariants(item)" class="bv-map__tabs" role="tablist">
            <button
              class="bv-map__tab"
              :class="{ 'is-on': activeVariant(item) === 'dm' }"
              type="button"
              role="tab"
              :aria-selected="activeVariant(item) === 'dm'"
              @click="switchTo(item.id, 'dm')"
            >
              DM 版
            </button>
            <button
              class="bv-map__tab"
              :class="{ 'is-on': activeVariant(item) === 'player' }"
              type="button"
              role="tab"
              :aria-selected="activeVariant(item) === 'player'"
              @click="switchTo(item.id, 'player')"
            >
              玩家版
            </button>
          </div>

          <button
            v-if="currentSrc(item)"
            class="bv-map__view"
            type="button"
            :title="`放大查看：${item.title}`"
            @click="openLightbox(currentSrc(item) as string)"
          >
            <img :src="currentSrc(item) as string" :alt="item.title" loading="lazy" />
          </button>
          <p v-else class="bv-map__missing">（这一版没有提供）</p>
        </figure>
      </div>
    </div>

    <div v-for="group in charGroups" :key="group.id" class="bv-gallery__group">
      <h4 class="bv-gallery__group-title">{{ group.title }}</h4>
      <p v-if="group.desc" class="bv-gallery__group-desc">{{ group.desc }}</p>
      <p v-if="group.warn" class="bv-gallery__note">{{ group.warn }}</p>

      <div class="bv-gallery__chars">
        <figure v-for="item in group.items" :key="item.id" class="bv-char">
          <figcaption class="bv-char__cap">
            <span class="bv-char__name">{{ item.title }}</span>
            <span v-if="item.desc" class="bv-char__desc">{{ item.desc }}</span>
          </figcaption>
          <div class="bv-char__pages">
            <button
              v-for="(page, idx) in item.pages ?? []"
              :key="page"
              class="bv-char__page"
              type="button"
              :title="`放大查看第 ${idx + 1} 页`"
              @click="openLightbox(url(page))"
            >
              <img :src="url(page)" :alt="`${item.title} 第 ${idx + 1} 页`" loading="lazy" />
              <span class="bv-char__pnum">第 {{ idx + 1 }} 页</span>
            </button>
          </div>
        </figure>
      </div>
    </div>

    <div
      v-if="lightbox !== null"
      class="bv-lightbox"
      role="dialog"
      aria-modal="true"
      tabindex="0"
      @click="closeLightbox"
      @keydown="onLightboxKeydown"
    >
      <img :src="lightbox" alt="放大的素材图" />
      <span class="bv-lightbox__hint">点击任意处或按 Esc 关闭</span>
    </div>
  </section>
</template>

<style scoped>
.bv-gallery {
  margin-top: 20px;
  padding: 18px;
  border: 1px solid var(--bv-line, #2c2a26);
  border-radius: 10px;
  background: var(--bv-panel, #17161a);
}
.bv-gallery__head {
  margin-bottom: 14px;
}
.bv-gallery__title {
  margin: 0 0 6px;
  font-size: 15px;
  font-weight: 600;
}
.bv-gallery__lead {
  margin: 0;
  font-size: 12px;
  opacity: 0.7;
  line-height: 1.6;
}
.bv-gallery__err {
  padding: 8px 10px;
  border-radius: 6px;
  background: rgba(180, 60, 60, 0.16);
  color: #e89090;
  font-size: 12px;
}
.bv-gallery__group {
  margin-top: 18px;
}
.bv-gallery__group-title {
  margin: 0 0 4px;
  font-size: 13px;
  font-weight: 600;
}
.bv-gallery__group-desc {
  margin: 0 0 6px;
  font-size: 12px;
  opacity: 0.68;
  line-height: 1.6;
}
.bv-gallery__warn {
  margin: 0 0 10px;
  padding: 6px 10px;
  border-radius: 6px;
  background: rgba(200, 150, 40, 0.14);
  color: #d8b465;
  font-size: 12px;
}
.bv-gallery__note {
  margin: 0 0 10px;
  font-size: 12px;
  opacity: 0.62;
}

.bv-gallery__maps {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 14px;
}
.bv-map {
  margin: 0;
  border: 1px solid var(--bv-line, #2c2a26);
  border-radius: 8px;
  overflow: hidden;
  background: #0f0e11;
}
.bv-map__cap {
  padding: 9px 11px 8px;
  background: rgba(255, 255, 255, 0.03);
}
.bv-map__name {
  font-size: 13px;
  font-weight: 600;
}
.bv-map__en {
  margin-left: 6px;
  font-size: 11px;
  opacity: 0.5;
}
.bv-map__desc {
  display: block;
  margin-top: 3px;
  font-size: 11.5px;
  opacity: 0.62;
  line-height: 1.5;
}
.bv-map__tabs {
  display: flex;
  border-top: 1px solid var(--bv-line, #2c2a26);
  border-bottom: 1px solid var(--bv-line, #2c2a26);
}
.bv-map__tab {
  flex: 1;
  padding: 6px 0;
  border: none;
  background: transparent;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
  opacity: 0.6;
  border-bottom: 2px solid transparent;
}
.bv-map__tab.is-on {
  opacity: 1;
  font-weight: 600;
  border-bottom-color: #c8a45a;
  background: rgba(255, 255, 255, 0.04);
}
.bv-map__view {
  display: block;
  width: 100%;
  padding: 0;
  border: none;
  background: transparent;
  cursor: zoom-in;
  line-height: 0;
}
.bv-map__view img {
  width: 100%;
  height: auto;
  display: block;
}
.bv-map__missing {
  margin: 0;
  padding: 16px;
  font-size: 12px;
  opacity: 0.5;
  text-align: center;
}

.bv-gallery__chars {
  display: grid;
  gap: 14px;
}
.bv-char {
  margin: 0;
  border: 1px solid var(--bv-line, #2c2a26);
  border-radius: 8px;
  overflow: hidden;
  background: #0f0e11;
}
.bv-char__cap {
  padding: 9px 11px 8px;
  background: rgba(255, 255, 255, 0.03);
}
.bv-char__name {
  font-size: 13px;
  font-weight: 600;
}
.bv-char__desc {
  display: block;
  margin-top: 3px;
  font-size: 11.5px;
  opacity: 0.62;
}
.bv-char__pages {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  padding: 9px;
}
.bv-char__page {
  position: relative;
  padding: 0;
  border: none;
  background: #fff;
  border-radius: 4px;
  overflow: hidden;
  cursor: zoom-in;
  line-height: 0;
}
.bv-char__page img {
  width: 100%;
  height: auto;
  display: block;
}
.bv-char__pnum {
  position: absolute;
  left: 6px;
  bottom: 6px;
  padding: 2px 7px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.72);
  color: #f0e6d4;
  font-size: 10.5px;
  line-height: 1.4;
}
@media (max-width: 640px) {
  .bv-char__pages {
    grid-template-columns: 1fr;
  }
}

.bv-lightbox {
  position: fixed;
  inset: 0;
  z-index: 999;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  background: rgba(8, 8, 10, 0.94);
  cursor: zoom-out;
}
.bv-lightbox img {
  max-width: 100%;
  max-height: calc(100% - 28px);
  object-fit: contain;
  border-radius: 4px;
}
.bv-lightbox__hint {
  position: absolute;
  bottom: 10px;
  left: 50%;
  transform: translateX(-50%);
  font-size: 11.5px;
  color: #cfc6b4;
  opacity: 0.75;
}
</style>
