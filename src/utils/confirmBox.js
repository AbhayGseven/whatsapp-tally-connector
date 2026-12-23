// Yes / No asked inside the app window. Electron's own confirm box (window.confirm) can leave the
// window unable to type or click on Windows afterwards, so the pages use this instead:
//   if (!(await confirmBox('Remove …?'))) return;
// The box itself is <ConfirmBox /> in App.vue (one for the whole app).
import { ref } from 'vue';

export const confirmState = ref(null); // { text, resolve }

export function confirmBox(text) {
  confirmState.value?.resolve(false); // a box still open counts as Cancel
  return new Promise((resolve) => {
    confirmState.value = { text: String(text ?? ''), resolve };
  });
}

export function answerConfirm(yes) {
  const open = confirmState.value;
  confirmState.value = null;
  open?.resolve(Boolean(yes));
}
