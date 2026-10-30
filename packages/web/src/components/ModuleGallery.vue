<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { assetUrl, coverImageOf, parseManifest, type ModuleAssetManifest } from '../module-gallery';

/**
 * 剧本简介图（M25）。
 *
 * 用户反馈：选剧本界面把 7 张地图（DM/玩家两版）+ 5 张角色卡全铺出来，
 * 一屏全是缩略图，反而看不清「这个剧本讲什么」。
 *
 * 现在的职责只有一件：给这个剧本一张印象图 + 一句话。
 * **其余地图与角色卡不在这一步展示**——它们应当在游戏内按时机出现
 * （KP 演到鸦爪巢穴时，Host 才在建图面板里选那张底图）。
 * 提前全铺出来既是噪音，也是剧透：DM 版标注了玩家尚未发现的地点。
 *
 * 拿不到素材索引（老模组没有 assets）就整块隐藏——素材是增强，不是前置。
 */

const props = defineProps<{ moduleId: string }>();

const manifest = ref<ModuleAssetManifest | null>(null);
const error = ref<string | null>(null);
const loading = ref(false);

const cover = computed(() => coverImageOf(props.moduleId, manifest.value));

async function load(): Promise<void> {
  if (props.moduleId === '') {
    manifest.value = null;
    return;
  }
  loading.value = true;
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
  } finally {
    loading.value = false;
  }
}

onMounted(load);
watch(() => props.moduleId, load);
</script>

<template>
  <div v-if="cover !== null || error !== null" class="bv-cover">
    <div v-if="error" class="bv-cover__err">{{ error }}</div>

    <figure v-else-if="cover" class="bv-cover__fig">
      <img :src="cover.src" :alt="cover.title" loading="lazy" class="bv-cover__img" />
      <figcaption class="bv-cover__cap">
        <span class="bv-cover__title">{{ cover.title }}</span>
        <span v-if="cover.desc" class="bv-cover__desc">{{ cover.desc }}</span>
      </figcaption>
    </figure>

    <p class="bv-cover__note">
      其他地图与角色卡不在这里铺开——KP 演到相应地点时，在「战斗地图」里按需选底图。
    </p>
  </div>
</template>

<style scoped>
.bv-cover {
  margin-top: 10px;
}
.bv-cover__fig {
  margin: 0;
  border: 1px solid var(--bv-line, #2c2a26);
  border-radius: 8px;
  overflow: hidden;
  background: #0f0e11;
}
.bv-cover__img {
  display: block;
  width: 100%;
  max-height: 240px;
  object-fit: cover;
  object-position: center;
}
.bv-cover__cap {
  padding: 8px 11px 9px;
  background: rgba(255, 255, 255, 0.03);
}
.bv-cover__title {
  font-size: 12.5px;
  font-weight: 600;
}
.bv-cover__desc {
  display: block;
  margin-top: 2px;
  font-size: 11.5px;
  opacity: 0.66;
  line-height: 1.55;
}
.bv-cover__note {
  margin: 7px 0 0;
  font-size: 11px;
  opacity: 0.55;
  line-height: 1.55;
}
.bv-cover__err {
  padding: 8px 10px;
  border-radius: 6px;
  background: rgba(180, 60, 60, 0.16);
  color: #e89090;
  font-size: 12px;
}
</style>
