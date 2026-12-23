<script setup>
// The app's Yes / No box (see utils/confirmBox.js). Esc or a click outside = Cancel.
import { nextTick, ref, watch } from 'vue';
import { answerConfirm, confirmState } from '../utils/confirmBox.js';

const yesButton = ref(null);
watch(confirmState, async (open) => {
  if (!open) return;
  await nextTick();
  yesButton.value?.focus();
});
</script>

<template>
  <div
    v-if="confirmState"
    class="confirm-overlay"
    role="dialog"
    aria-modal="true"
    @click.self="answerConfirm(false)"
    @keydown.esc="answerConfirm(false)"
  >
    <div class="confirm-overlay__box">
      <p class="confirm-overlay__text">{{ confirmState.text }}</p>
      <div class="confirm-overlay__buttons">
        <button type="button" class="btn btn--sm" @click="answerConfirm(false)">Cancel</button>
        <button ref="yesButton" type="button" class="btn btn--primary btn--sm" @click="answerConfirm(true)">Yes</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.confirm-overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(15, 23, 42, 0.35);
}
.confirm-overlay__box {
  width: min(440px, calc(100vw - 40px));
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 18px 20px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.18);
}
.confirm-overlay__text {
  margin: 0 0 16px;
  font-size: 14px;
  line-height: 1.5;
  white-space: pre-line; /* "\n\n" in a question starts a new paragraph */
}
.confirm-overlay__buttons {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
