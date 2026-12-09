import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { NativeFileTiming } from './transfer-timing';

export interface NativeSourceEntry {
  kind: 'file' | 'directory';
  path: string;
  handle?: string;
  size?: string;
  mime?: string;
}

export interface AndroidStoragePlugin {
  testLanSpeed?(options: { url: string; credential: string; streamCount: 6; durationMs?: number }): Promise<{ bytes: number | string; elapsedMs: number; rttMs: number; streamCount?: number }>;
  addListener?(eventName: 'httpProgress', listener: (event: { operationId: string; bytes: string; reconnecting?: boolean; timing?: NativeFileTiming }) => void): Promise<PluginListenerHandle>;
  reserveReceiveFolder?(options: { name: string }): Promise<{ folder: string }>;
  uploadHttp(options: { bytesPerSecond?: number; operationId: string; handle: string; url: string; peerId: string; sessionId: string; fileIndex: number }): Promise<{ size: string; sha256: string; timing?: NativeFileTiming }>;
  downloadHttp(options: { bytesPerSecond?: number; batchId?: string; batchTotalBytes?: string; batchFiles?: number; operationId: string; url: string; path: string; size: string; mime: string; sha256: string }): Promise<{ uri: string; path: string; size: string; sha256: string; timing?: NativeFileTiming }>;
  setHttpPaused(options: { operationId: string; paused: boolean }): Promise<void>;
  cancelHttp(options: { operationId: string }): Promise<void>;
  getBatteryOptimizationStatus(): Promise<{ ignoring: boolean }>;
  requestBatteryOptimizationExemption(): Promise<void>;
  checkDownloadsStorage(): Promise<{ downloadsWritable: boolean; freeBytes?: string }>;
  getAvailableStorageBytes(): Promise<{ bytes: string }>;
  checkpointDestination(options: { handle: string; close?: boolean }): Promise<{ offset: string }>;
  readDestination(options: { handle: string; offset: string; length: number }): Promise<{ data: string }>;
  reopenDestination(options: { handle: string; offset: string }): Promise<{ handle: string; path: string }>;
  verifyDestination(options: { handle: string; size: string; sha256: string }): Promise<{ verified: boolean }>;
  pickFiles(): Promise<{ cancelled: boolean; entries: NativeSourceEntry[] }>;
  pickFolder(): Promise<{ cancelled: boolean; entries: NativeSourceEntry[] }>;
  readChunk(options: { handle: string; offset: string; length: number }): Promise<{ data: string }>;
  releaseSource(options: { handle: string }): Promise<void>;
  registerSharedFiles(options: { uris: string[] }): Promise<{ entries: NativeSourceEntry[] }>;
  registerDirectory(options: { path: string }): Promise<void>;
  createDestination(options: { path: string; size: string; mime: string }): Promise<{ handle: string; path: string }>;
  writeChunk(options: { handle: string; offset: string; data: string }): Promise<void>;
  commitDestination(options: { handle: string; size: string; sha256: string }): Promise<{ path: string; uri?: string; size: string; sha256: string }>;
  abortDestination(options: { handle: string }): Promise<void>;
  openSavedFile?(options: { uriOrPath: string; mimeType: string }): Promise<{ opened?: boolean }>;
  openFile(options: { uri: string; mime: string }): Promise<void>;
  showInDownloads(options: { uri: string; folderPath?: string }): Promise<void>;
}

export interface AndroidTransferServicePlugin {
  requestNotificationPermission(): Promise<void>;
  start(): Promise<void>;
  progress(options: { transferred: string; total: string; speedBytesPerSec: number; name?: string }): Promise<void>;
  complete(options: { fileCount: number; name: string }): Promise<void>;
  stop(): Promise<void>;
  addListener(eventName: 'cancel', listener: () => void): Promise<PluginListenerHandle>;
}

export const LanternStorage = registerPlugin<AndroidStoragePlugin>('LanternStorage');
export const LanternTransferService = registerPlugin<AndroidTransferServicePlugin>('LanternTransferService');
