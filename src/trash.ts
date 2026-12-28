import { invoke } from "@tauri-apps/api/core";

// These types mirror `list_trash` in src-tauri/src/commands.rs.

export type Trashed = {
  /** Opaque. Not the revision the item had before it was deleted. */
  revision: string;
  /** Null for a file that something else put into the trash. */
  deletedAt: string | null;
} & (
  | { kind: "memo"; title: string | null; body: string }
  | {
      kind: "todo";
      title: string;
      /** `YYYY-MM-DD` */
      due: string | null;
      done: boolean;
    }
  | {
      kind: "goal";
      title: string;
      /** `YYYY-MM-DD` */
      end: string;
      /** How many of the tasks are done. */
      done: number;
      total: number;
    }
);

export type TrashList = {
  items: Trashed[];
  unreadable: number;
  /** An iPhone and an iPad have no system trash, so discarding an item deletes it. */
  discardIsFinal: boolean;
};

export const listTrash = () => invoke<TrashList>("list_trash");
