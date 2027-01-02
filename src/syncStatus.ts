import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

// These types mirror the commands in src-tauri/src/sync_commands.rs.

export type SyncStatus = {
  isOn: boolean;
  problem: string | null;
  /** Files that are not on this device yet. */
  waiting: number;
  /** Files that cannot be exchanged. */
  failed: number;
  /** The end of the last exchange that worked. */
  syncedAt: string | null;
  /** The name of the folder in iCloud Drive. */
  folder: string;
  /** The user has to choose the folder by hand. */
  asksForFolder: boolean;
};

export const syncStatus = () => invoke<SyncStatus>("sync_status");

/** Resolves when the user has chosen the folder, or cancelled. */
export const turnOnSync = () => invoke<SyncStatus>("turn_on_sync");

/** Every device keeps its files. */
export const turnOffSync = () => invoke<SyncStatus>("turn_off_sync");

/** Files changed because another device had changed them. */
export const onFilesChange = (handler: () => void) => listen("files-changed", handler);

export const onSyncChange = (handler: () => void) => listen("sync-changed", handler);
