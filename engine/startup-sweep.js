/** Delayed cleanup of active preview caches and old faststart copies only. */
export function createStartupSweepKit({ log, pruneVideoPreviewCache, pruneImagePreviewCache, sweepLegacyFaststartVariants }) {
  const timer = setTimeout(() => {
    try { pruneVideoPreviewCache(); } catch { /* cache optimization */ }
    try { pruneImagePreviewCache?.(); } catch { /* cache optimization */ }
    try {
      const swept = sweepLegacyFaststartVariants();
      if (swept.files) log.info('已回收旧版 faststart 副本：' + swept.files + ' 个');
    } catch { /* cleanup is optional */ }
  }, 3000);
  return { dispose: () => clearTimeout(timer) };
}
