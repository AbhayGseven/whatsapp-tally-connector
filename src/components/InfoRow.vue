<script setup>
defineProps({
  label: { type: String, required: true },
  mono: { type: Boolean, default: false },
});
</script>

<template>
  <div class="row">
    <dt>{{ label }}</dt>
    <dd :class="{ mono }"><slot /></dd>
  </div>
</template>

<style scoped>
.row {
  display: grid;
  grid-template-columns: 200px 1fr;
  gap: 16px;
  align-items: center;
  padding: 11px 0;
  border-bottom: 1px solid var(--line);
}
.row:last-child {
  border-bottom: none;
}
dt {
  color: var(--muted);
  font-size: 13px;
}
dd {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}
.mono {
  font-family: var(--font-mono);
  font-size: 13px;
}
</style>
