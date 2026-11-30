'use strict';
/* global refreshCloudInfo, showWizard */
(async () => {
  document.body.classList.add(`platform-${window.spark.platform}`);
  const info = await refreshCloudInfo();
  if (info && info.settings.theme === 'light') document.body.classList.add('theme-light');
  // The installer normally fetches the AI agents. If any are missing, finish that first.
  let missing = [];
  try { missing = await window.spark.agentsMissing(); } catch { /* carry on with setup */ }
  showWizard(missing.length ? 'finishing' : 'check');
})();
