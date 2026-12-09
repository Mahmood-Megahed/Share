import type { TransferExecution } from './transfer-timing.js';
import type { TaskbarProgress } from './taskbar-progress.js';
import type { SelfCheckInput } from './self-check.js';
export type ReceiveOrganization = 'off' | 'sender' | 'type';
export interface DesktopPeer { deviceId: string; name: string; }
export interface DesktopClipboardPayload { text?: string; png?: string; targetPeerId?: string; }
export interface DesktopSettings { receiveOrganization?: ReceiveOrganization; downloadsFolder: string; duplicatePolicy?: 'auto-rename' | 'skip-identical'; groupLooseFiles?: boolean; transferSpeedLimit?: number; hotkeyEnabled: boolean; hotkeyRegistered: boolean; sendToAvailable?: boolean; sendToEnabled?: boolean; }
export interface DesktopLaunchFile { id: string; name: string; size: string; mime: string; }
export interface DesktopSourceMetadata { sessionId: string; peerId: string; receiverId: string; fileIndex: number; path: string; size: string; }
export interface DesktopDiagnostics {
  version: string;
  port: number;
  remoteReachability: 'not-tested';
  addresses: Array<{ address: string; url: string; reachable: boolean }>;
}
export interface DesktopBridge {
  setLanguage?(language: 'en' | 'ar'): Promise<void>;
  runQuickSelfCheck(): Promise<SelfCheckInput>;
  setTaskbarProgress(progress: TaskbarProgress): Promise<void>;
  getDiagnostics(): Promise<DesktopDiagnostics>;
  copyFirewallFixCommand(): Promise<void>;
  cleanTempFiles(): Promise<{ reclaimedBytes: number; removedFiles: number; failedFiles: number }>;
  getSettings(): Promise<DesktopSettings>;
  pickDownloadsFolder(): Promise<DesktopSettings>;
  setHotkeyEnabled(enabled: boolean): Promise<DesktopSettings>;
  setSendToEnabled(enabled: boolean): Promise<DesktopSettings>;
  setReceiveOrganization?(mode: ReceiveOrganization): Promise<DesktopSettings>;
  reportOnlinePeers?(peers: DesktopPeer[]): Promise<void>;
  setTransferSpeedLimit?(bytesPerSecond: number): Promise<DesktopSettings>;
  setGroupLooseFiles?(enabled: boolean): Promise<DesktopSettings>;
  readClipboard?(): Promise<{ text?: string; png?: string } | undefined>;
  openFolder?(path: string): Promise<void>;
  setDuplicatePolicy(policy: 'auto-rename' | 'skip-identical'): Promise<DesktopSettings>;
  openSavedFile(path: string): Promise<void>;
  onNetworkRefresh(callback: () => void): () => void;
  onClipboard(callback: (value: DesktopClipboardPayload) => void): () => void;
  openLink(url: string): Promise<void>;
  copyText(text: string): Promise<void>;
  getFreeSpaceBytes(): Promise<{ bytes: string }>;
  hasDiskPath(file: File): boolean;
  onLaunchFiles(callback: (files: DesktopLaunchFile[]) => void): () => void;
  readSource(id: string, offset: string, length: number): Promise<{ data: string }>;
  releaseSource(id: string): Promise<void>;
  registerDiskSource(id: string, metadata: DesktopSourceMetadata): Promise<{ sha256: string; sourceUrl: string }>;
  showInFolder(path: string): Promise<void>;
  setTransferActive(active: boolean): Promise<void>;
  notifyIncoming(body: string): Promise<void>;
  registerSource(file: File, metadata: DesktopSourceMetadata): Promise<{ sha256: string; sourceUrl: string }>;
  uploadSource?(source: string | File, input: { operationId: string; url: string; sessionId: string; peerId: string; fileIndex: number; size: string }): Promise<{ size: string; sha256: string }>;
  download(input: { operationId: string; url: string; path: string; size: string; sha256: string; batchPaths?: string[]; senderName?: string }): Promise<{ savedPath: string; skipped?: boolean; folderPath?: string; execution?: TransferExecution }>;
  setHttpPaused(operationId: string, paused: boolean): Promise<void>;
  setTransferPaused(paused: boolean): Promise<void>;
  cancel(operationId: string): Promise<void>;
  onProgress(callback: (progress: { operationId: string; bytes: number; reconnecting?: boolean }) => void): () => void;
}
declare global { interface Window { lanternDesktop?: DesktopBridge; } }
export function desktopBridge(): DesktopBridge | undefined { return typeof window === 'undefined' ? undefined : window.lanternDesktop; }
