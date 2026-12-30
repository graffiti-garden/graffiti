<script setup lang="ts">
import type {
  GraffitiObject,
  GraffitiSession,
} from "@graffiti-garden/api";
import {
  GraffitiActorToHandle,
  useGraffiti,
} from "@graffiti-garden/wrapper-vue";
import { computed, ref, watch } from "vue";
import ObjectValue from "../prompts/ObjectValue.vue";
import { fileFromValue, fileLabels } from "../files.js";
import ValueBubble from "./ValueBubble.vue";

const props = withDefaults(
  defineProps<{
    url: string;
    lazy?: boolean;
    session?: GraffitiSession | null;
  }>(),
  { lazy: false, session: null },
);
const graffiti = useGraffiti();
const schema = {} as const;
const object = ref<GraffitiObject<{}>>();
const resolved = ref(false);
const active = ref(!props.lazy);

const file = computed(() => object.value && fileFromValue(object.value.value));
const label = computed(() => {
  if (!file.value) return "Data";
  const { item } = fileLabels(file.value.type);
  return item[0].toUpperCase() + item.slice(1);
});

watch(
  [() => props.url, active, () => props.session],
  async ([url, shouldLoad], _, cleanup) => {
    let current = true;
    cleanup(() => (current = false));
    object.value = undefined;
    resolved.value = false;
    if (!shouldLoad) return;

    try {
      const value = await graffiti.get(url, schema, { session: props.session });
      if (current) object.value = value;
    } catch {
      // Show the same unavailable state for missing and inaccessible objects.
    } finally {
      if (current) resolved.value = true;
    }
  },
  { immediate: true },
);
</script>

<template>
  <ValueBubble
    :emoji="file ? '📎' : object ? '🎨' : '🔗'"
    centered
    :flush="Boolean(object)"
    @update:pinned="active = active || $event"
  >
    <GraffitiActorToHandle v-if="object" v-slot="{ handle }" :actor="object.actor">
      <span class="label">{{ label }} by {{ handle ?? "Identity" }}</span>
    </GraffitiActorToHandle>
    <span v-else class="label">
      {{ !active ? "View item" : resolved ? "Data unavailable" : "Loading…" }}
    </span>
    <template #details="{ pinned }">
      <div v-if="pinned && object" class="graffiti-data">
        <ObjectValue :value="object.value" />
      </div>
      <span v-else-if="!active">Click to load this item</span>
      <span v-else-if="!resolved">Loading preview…</span>
      <span v-else-if="!object">This item is unavailable</span>
      <span v-else>Click to view</span>
    </template>
  </ValueBubble>
</template>

<style scoped>
.graffiti-data { width: 100%; min-width: 0; box-sizing: border-box; }
</style>
