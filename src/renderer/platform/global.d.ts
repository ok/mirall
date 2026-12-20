import type { RendererConfig, RendererConfigPatch } from './config-client.js'
import type { ApplyErrorReport, DiagnosticLogEntry } from '../types/types.js'
import type { UpdateMode, UpdateStatus } from '../../shared/contract/update-status.js'

export interface PkgInfo {
  name: string
  productName: string
  version: string
  upgrade?: string
}

export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

// Content-plane transfer caps in KB/s; 0 = unlimited.
export interface BandwidthLimits {
  downloadKBps: number
  uploadKBps: number
}

export type NotificationUrgency = 'normal' | 'critical' | 'low'

export interface TransferClickPayload {
  kind: 'transfer-complete' | 'transfer-error' | 'transfer-paused'
  spaceId: string
  localPath?: string
  path?: string
  // Whose disk localPath is on. Absent means a notification raised by an older renderer that
  // is still on screen across an OTA swap; the click treats that as the daemon's, because the
  // safe default is not to touch this machine's shell.
  host?: PathHost
}

export type NotificationClickPayload =
  | { kind: 'presence' | 'membership-denied' }
  | { kind: 'join-request' | 'membership-granted' | 'membership-removed' | 'role-changed' | 'new-shares' | 'file-received' | 'mirror-synced', spaceId: string }
  | TransferClickPayload

import type { PathHost } from '../../shared/contract/paths.js'

export interface NotificationSpec {
  id?: string
  title: string
  body: string
  icon?: string
  silent?: boolean
  urgency?: NotificationUrgency
  groupId?: string
  payload?: NotificationClickPayload
}

export interface NotificationShowResult {
  shown: boolean
  id: string | null
}

export interface NotificationClickEvent {
  id: string | null
  payload: NotificationClickPayload | null
}

export interface AppPrefs {
  minimizeToTray: boolean
  openAtLogin: boolean
  firstHideNoticeShown: boolean
  appMenuAutoHide: boolean
  showTips: boolean
}

export interface TrayLabels {
  show: string
  settings: string
  stopSharingQuit: string
  quit: string
  tooltip: string
}

export interface MenuContext {
  inSpace: boolean
  spaces: Array<{ id: string; name: string }>
  /** The managing organization, for the menu's Organization item; null on an unmanaged install. */
  organization: { name: string; hasConsole: boolean } | null
}

export interface FirstHideNoticePayload {
  platform: NodeJS.Platform
}

export interface DeepLinkJoin {
  kind: 'join'
  code: string
  name?: string
}

export interface DeepLinkLicense {
  kind: 'license'
  code: string
}

export type DeepLinkPayload = DeepLinkJoin | DeepLinkLicense

export type IdentityProtection = 'protected' | 'weak' | 'disabled'
export interface ServiceStatus { available: boolean, on: boolean }
// The `mirall` command on this computer's PATH. `state`: `on` is this install's; `broken` is this
// install's and out of order (a link to an app that is gone, a copy of an older version); `other`
// is another Mirall install's; `foreign` is a `mirall` that is no Mirall command and is never
// touched. `kind` is how this system installs it: a link, a copy, or Windows' own alias.
export interface CommandLineStatus {
  available: boolean
  kind: 'link' | 'copy' | 'alias'
  state: 'off' | 'on' | 'broken' | 'other' | 'foreign'
  path: string | null
  onPath: boolean
}
// The app-update store in the data folder: its size on disk, the part that is a copy of the running
// version, and about how much a prune would free.
export interface UpdateCacheInfo {
  bytes: number
  installedBytes: number
  reclaimableBytes: number
}

export interface MirallBridge {
  pkg(): PkgInfo
  isDev(): boolean
  getLocale(): string
  getPlatform(): NodeJS.Platform
  getPathForFile(file: File): string

  checkForUpdate(): Promise<{ triggered: boolean; reason?: string }>
  installUpdate(): Promise<{ triggered: boolean; reason?: string }>
  setUpdateMode(mode: UpdateMode): Promise<UpdateStatus>
  getUpdateStatus(): Promise<UpdateStatus>
  onUpdateStatus(listener: (status: UpdateStatus) => void): () => void
  relaunch(): Promise<boolean>
  quitToUpdate(): Promise<boolean>
  getUpdateCacheInfo(): Promise<UpdateCacheInfo>
  pruneUpdateCache(): Promise<{ clearedBlocks: number }>
  appVersion(): Promise<{ length: number; fork: number; semver: string | null }>
  getChangelog(): Promise<string>
  getIdentityProtection(): Promise<IdentityProtection>
  retryIdentityUnlock(): Promise<boolean>
  setVerbose(on?: boolean): Promise<boolean>
  getDiagnosticLogs(opts?: { redact?: boolean }): Promise<DiagnosticLogEntry[]>
  getLastApplyError(opts?: { redact?: boolean }): Promise<ApplyErrorReport | null>
  getNetOnline(): Promise<boolean>
  onNetOnlineChange(listener: (online: boolean) => void): () => void
  onMainLog(listener: (entry: { level: 'log' | 'warn' | 'error'; text: string }) => void): () => void

  // The login service as the system has it. `available` is false in a build with no installed back
  // end for a service to run.
  getServiceStatus(): Promise<ServiceStatus>
  // Moves the profile to the service's back end or back to this app's own; the answer carries the
  // state after the call, and a code when it did not happen.
  setService(on: boolean): Promise<ServiceStatus & { ok: boolean, code?: string }>
  getCommandLineStatus(): Promise<CommandLineStatus>
  // `takeOver` replaces another Mirall install's command; `prompt` is what the system shows when it
  // asks for administrator rights. The answer carries the state after the call.
  setCommandLine(on: boolean, opts?: { takeOver?: boolean, prompt?: string }): Promise<CommandLineStatus & { ok: boolean, code?: 'foreign' | 'other' | 'failed' }>
  startWorker(specifier: string): Promise<boolean>
  // False when this window's back end was not started by this app, so a restart would be refused.
  workerRestartable(): Promise<boolean>
  // false while the app quits; a refusal when the back end was not started by this app.
  restartWorker(specifier: string): Promise<boolean | { ok: false, code: string }>
  onWorkerIPC(specifier: string, listener: (data: Uint8Array) => void): () => void
  onWorkerStdout(specifier: string, listener: (data: Uint8Array) => void): () => void
  onWorkerStderr(specifier: string, listener: (data: Uint8Array) => void): () => void
  onWorkerExit(specifier: string, listener: (code: number) => void): () => void
  writeWorkerIPC(specifier: string, data: Uint8Array | string): Promise<boolean>

  getWindowBounds(): Promise<WindowBounds | null>
  setWindowBounds(bounds: WindowBounds): Promise<void>

  getZoom(): Promise<number>
  setZoom(factor: number): Promise<number>
  onZoomChanged(listener: (factor: number) => void): () => void

  setTheme(mode: 'light' | 'dark' | 'system', family: string): Promise<boolean>

  browseDownloadFolder(defaultPath?: string): Promise<string | null>
  browseShareFolder(): Promise<string | null>
  browseShareFile(): Promise<string | null>
  browseBackupFolder(defaultPath?: string): Promise<string | null>
  applyRestoredSettings(json: string): Promise<RendererConfig>

  notify(spec: NotificationSpec): Promise<NotificationShowResult>
  isWindowFocused(): Promise<boolean>
  focusWindow(): Promise<void>
  closeNotification(id: string): Promise<void>
  showInFolder(target: { path: string; exists?: boolean; host: PathHost }): Promise<{ ok: boolean; code?: string }>
  onNotificationClick(listener: (event: NotificationClickEvent) => void): () => void

  getPrefs(): Promise<AppPrefs>
  setPrefs(partial: Partial<AppPrefs>): Promise<AppPrefs>
  getConfig(): RendererConfig
  setConfig(patch: RendererConfigPatch): Promise<RendererConfig>
  setTrayLabels(labels: TrayLabels): Promise<void>
  menuContextChanged(ctx: MenuContext): Promise<void>
  onFirstHideNotice(listener: (payload: FirstHideNoticePayload) => void): () => void
  onHiddenToTray(listener: () => void): () => void
  onKeyboardCommand(listener: (id: string) => void): () => void

  deepLink: {
    subscribe(listener: (link: DeepLinkPayload) => void): () => void
  }
}

// Debugging surface exposed on window.mirall (see src/renderer/dev-console.ts).
// Read-only diagnostics resolve to whatever the underlying worker handler
// returns; verbose() toggles live logging across the worker and main.
export interface MirallDevConsole {
  help(): Record<string, string>
  verbose(on?: boolean): Promise<boolean>
  status(): Promise<unknown>
  spaces(): Promise<unknown>
  members(spaceId: string): Promise<unknown>
  storage(): Promise<unknown>
  audit(opts?: Record<string, unknown>): Promise<unknown>
  profile(): Promise<unknown>
  mounts(): Promise<unknown>
  metrics(): Promise<unknown>
  version(): Promise<unknown>
  update(): Promise<unknown>
  identity(): Promise<unknown>
}

declare global {
  // Compile-time flag injected by esbuild (--define:__DEV__). In production
  // builds it is the literal `false`, so the dev-only axe-core bootstrap in
  // main.tsx is dead-code-eliminated and never pulled into the bundle.
  const __DEV__: boolean

  interface Window {
    bridge: MirallBridge
    mirall: MirallDevConsole
  }

  namespace React {
    interface CSSProperties {
      WebkitAppRegion?: string
    }
  }
}
