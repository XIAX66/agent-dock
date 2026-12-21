export {
  AppErrorBoundary,
  ErrorBoundary,
  InlineErrorBoundary,
  LazyBoundary,
  SectionErrorBoundary,
  ERROR_BOUNDARY_PROBE_EVENT,
  type ErrorBoundaryProps
} from './ErrorBoundary';
export { ErrorFallbackView, type ErrorFallbackViewProps } from './ErrorFallbackView';
export {
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_GUARD_KEY,
  clearChunkReloadGuard,
  installChunkRecoveryListeners,
  readChunkReloadGuard,
  tryRecoverFromChunkError,
  writeChunkReloadGuard,
  type ChunkRecoveryListenerOptions,
  type ChunkRecoveryOutcome,
  type ChunkReloadGuardRecord,
  type StorageLike
} from './chunk-recovery';
export {
  markAppMounted,
  renderBootstrapFallback,
  type BootstrapFallbackOptions
} from './bootstrap-fallback';
export {
  APP_WEB_VERSION,
  buildDiagnosticReport,
  copyDiagnosticText,
  getRedactedCurrentRoute,
  isChunkLoadError,
  isLoopbackHostname,
  navigateHomeSafely,
  normalizeError,
  redactSensitiveText,
  redactUrl,
  resolveSafeLocale,
  resolveSafeTheme,
  type DiagnosticReportInput,
  type ErrorBoundaryVariant,
  type ErrorCategory
} from './diagnostics';
