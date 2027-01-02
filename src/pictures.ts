import { invoke } from "@tauri-apps/api/core";
import { errorCode } from "./errors.ts";

// These mirror src-tauri/src/picture_commands.rs and crates/deskloom-core/src/picture.rs.

const NAME = /^\d{8}-[0-9a-f]{8}\.(jpg|png|gif|webp)$/;

/** Whether the app gives a picture such a name. */
export const isPictureName = (name: string) => NAME.test(name);

/** How a memo shows a picture, as in Obsidian. */
export const pictureLink = (name: string) => `![[${name}]]`;

const ONLY_PICTURES = /^\s*(?:!\[\[\d{8}-[0-9a-f]{8}\.(?:jpg|png|gif|webp)(?:\|[^[\]\n]*)?\]\]\s*)+$/;

/** Whether the line has pictures in it and nothing else. */
export const isOnlyPictures = (line: string) => ONLY_PICTURES.test(line);

const TYPES: Record<string, string> = { jpg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };

/** The picture, or nothing if it is not on this device yet. */
export async function readPicture(name: string): Promise<Blob | undefined> {
  const data = await invoke<ArrayBuffer>("read_picture", { name });
  const type = TYPES[name.slice(name.lastIndexOf(".") + 1)];
  return data.byteLength > 0 ? new Blob([data], { type }) : undefined;
}

/** The longest side that is kept. Enough for a whole screen. */
const MAX_SIDE = 2048;
/** A smaller file stays as it is, with the sharp text of a screenshot. */
const SMALL_BYTES = 1_000_000;
const MAX_BYTES = 10 * 1024 * 1024;
const KEPT = ["image/jpeg", "image/png", "image/webp"];

const badPicture = () => ({ code: "badPicture", message: "" });

/** Makes a large picture smaller, and one of another kind a JPEG that every device shows. */
async function shrink(file: Blob): Promise<Blob> {
  // A GIF can move, which a drawing of it does not.
  if (file.type === "image/gif" && file.size <= MAX_BYTES) return file;
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => Promise.reject(badPicture()));
    const { naturalWidth: width, naturalHeight: height } = image;
    const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
    if (!width || !height) throw badPicture();
    // Drawn all the same if it is a photo, because the drawing leaves out where it was taken.
    if (scale === 1 && file.size <= SMALL_BYTES && KEPT.includes(file.type) && file.type !== "image/jpeg") return file;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw badPicture();
    // A JPEG has black where a picture is clear.
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const small = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    if (!small) throw badPicture();
    return small;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Saves a picture, and resolves to its name. */
export async function addPicture(file: Blob): Promise<string> {
  const small = await shrink(file);
  return invoke<string>("add_picture", new Uint8Array(await small.arrayBuffer()));
}

export const pictureMessage = (error: unknown) =>
  errorCode(error) === "badPicture"
    ? "그림으로 읽을 수 없거나 너무 큰 파일이라 넣지 않았습니다."
    : "그림을 저장하지 못했습니다. 저장 공간을 확인한 뒤 다시 시도하십시오.";
