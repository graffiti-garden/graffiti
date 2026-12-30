<script setup lang="ts">
import type { GraffitiSession } from "@graffiti-garden/api";
import { fileSchema, fileBlobUrl } from "@graffiti-garden/helper-files";
import { useGraffitiGet } from "@graffiti-garden/wrapper-vue";
import { computed } from "vue";
import type { MessageAttachment } from "../model.js";

const props = defineProps<{
  attachment: MessageAttachment;
  session?: GraffitiSession;
}>();
const { object } = useGraffitiGet(
  () => props.attachment.url,
  () => fileSchema([props.attachment.mediaType]),
  { session: () => props.session },
);
const kind = computed(() => object.value?.value.type.toLowerCase().split("/")[0]);
</script>

<template>
  <section class="attachment" aria-label="Attachment">
    <p v-if="object === undefined" aria-busy="true">Loading attachment…</p>
    <p v-else-if="object === null">Attachment unavailable.</p>
    <template v-else>
      <img
        v-if="kind === 'image'"
        :src="fileBlobUrl(object)"
        :alt="attachment.name"
      />
      <audio v-else-if="kind === 'audio'" :src="fileBlobUrl(object)" controls />
      <video v-else-if="kind === 'video'" :src="fileBlobUrl(object)" controls />
      <a :href="fileBlobUrl(object)" :download="attachment.name">
        {{ attachment.name }}
      </a>
      <small>{{ Math.ceil(attachment.size / 1024) }} KB</small>
    </template>
  </section>
</template>
