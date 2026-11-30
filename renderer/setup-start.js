'use strict';
/* global refreshCloudInfo, showWizard */
(async () => {
  document.body.classList.add(`platform-${window.spark.platform}`);
  const info = await refreshCloudInfo();
  if (info && info.settings.theme === 'light') document.body.classList.add('theme-light');
  showWizard();
})();
