import { invoke } from "@tauri-apps/api/core";

/** A page that a search of Claude returned. Its text comes from the web, so show it only as plain text. */
export type WebSource = {
  /** `http` or `https`. */
  url: string;
  title: string;
  /** Only what Claude takes it for. */
  isOfficial: boolean;
};

/** In the default browser. Refuses what is not `http` or `https`. */
export const openWebPage = (url: string) => invoke<null>("open_web_page", { url });
