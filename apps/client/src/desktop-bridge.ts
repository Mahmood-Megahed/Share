export interface DesktopBridge {
  getSettings(): Promise<{ downloadsFolder: string }>;
  pickDownloadsFolder(): Promise<{ downloadsFolder: string }>;
  showInFolder(path: string): Promise<void>;
  setTransferActive(active: boolean): Promise<void>;
  notifyIncoming(body: string): Promise<void>;
  registerSource(file: File, metadata: { sessionId: string; peerId: string; receiverId: string; fileIndex: number; path: string; size: string }): Promise<{ sha256: string; sourceUrl: string }>;
  download(input: { operationId: string; url: string; path: string; size: string; sha256: string }): Promise<{ savedPath: string }>;
  cancel(operationId: string): Promise<void>;
  onProgress(callback: (progress: { operationId: string; bytes: number }) => void): () => void;
}
declare global { interface Window { lanternDesktop?: DesktopBridge; } }
export function desktopBridge(): DesktopBridge | undefined { return typeof window === 'undefined' ? undefined : window.lanternDesktop; }
