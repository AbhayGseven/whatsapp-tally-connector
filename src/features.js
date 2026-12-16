// Features that are built but switched off for now. Turn one on here AND in
// electron/services/features.js (the main process refuses it while it is off).
export const FEATURES = Object.freeze({
  email: false, // Email page (sender account); sending by e-mail is not used yet
});
