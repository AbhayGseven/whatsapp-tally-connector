<script setup>
import { computed } from 'vue';
import { describeStatus } from '../utils/format.js';

const props = defineProps({
  status: { type: String, default: null },
});

const info = computed(() => describeStatus(props.status));
</script>

<template>
  <span class="badge" :class="`badge--${info.tone}`">
    <span class="badge__dot" aria-hidden="true"></span>
    {{ info.label }}
  </span>
</template>

<style scoped>
.badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
  background: var(--tone-bg);
  color: var(--tone-fg);
}
.badge__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}
.badge--ok { --tone-bg: var(--ok-bg); --tone-fg: var(--ok); }
.badge--info { --tone-bg: var(--info-bg); --tone-fg: var(--info); }
.badge--warn { --tone-bg: var(--warn-bg); --tone-fg: var(--warn); }
.badge--bad { --tone-bg: var(--bad-bg); --tone-fg: var(--bad); }
.badge--idle { --tone-bg: var(--idle-bg); --tone-fg: var(--muted); }
</style>
