import { Channel, invoke } from "@tauri-apps/api/core";

// These types mirror the voice commands in src-tauri/src/voice_commands.rs.

export type EndReason =
  | "finished"
  | "modelReady"
  | "downloadFailed"
  | "denied"
  | "noMicrophone"
  | "interrupted"
  | "background"
  | "asleep"
  | "failed";

export type VoiceEvent =
  /** From 0 to 1. */
  | { kind: "downloading"; progress: number }
  | { kind: "recording" }
  /** All that was said so far. */
  | { kind: "text"; text: string }
  /** The last one. */
  | { kind: "ended"; reason: EndReason };

/** Whether the device can write down Korean speech by itself. Ends a recording of an earlier page. */
export const voiceSupported = () => invoke<boolean>("voice_supported");

/** `id` is new for each recording. */
export function startVoice(id: string, onEvent: (event: VoiceEvent) => void) {
  return invoke<null>("start_voice", { id, onEvent: new Channel<VoiceEvent>(onEvent) });
}

/** The final text still comes, and then the end. */
export const stopVoice = (id: string) => invoke<null>("stop_voice", { id });

/** Nothing comes after it. */
export const cancelVoice = (id: string) => invoke<null>("cancel_voice", { id });

/** Speech goes after what is in the box already. */
export function withSpeech(before: string, spoken: string) {
  const words = spoken.trim();
  return !before || !words || /\s$/.test(before) ? before + words : `${before} ${words}`;
}

/** The recogniser can answer a noise with a full stop. */
export const hasWords = (spoken: string) => /[\p{L}\p{N}]/u.test(spoken);

/** Why a recording ended although the user did not end it. The app itself adds the first two. */
export const END_MESSAGES: Record<"left" | "hidden" | Exclude<EndReason, "finished">, string> = {
  left: "다른 화면으로 이동해 녹음을 멈췄습니다.",
  hidden: "앱이 화면에 보이지 않아 녹음을 멈췄습니다.",
  background: "앱이 화면에 보이지 않아 녹음을 멈췄습니다.",
  asleep: "화면이 꺼지거나 기기가 잠들어 녹음을 멈췄습니다.",
  interrupted: "통화나 다른 앱이 마이크를 사용해 녹음을 멈췄습니다.",
  noMicrophone: "마이크를 찾지 못했거나 마이크가 바뀌어 녹음을 멈췄습니다.",
  failed: "음성을 글로 옮기는 중에 문제가 생겨 녹음을 멈췄습니다.",
  // The path has the same names on a Mac, an iPhone and an iPad.
  denied: "마이크를 사용할 수 없습니다. 설정의 ‘개인정보 보호 및 보안 > 마이크’에서 deskloom을 켜십시오.",
  downloadFailed: "한국어 음성 인식 모델을 받지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도하십시오.",
  modelReady: "한국어 음성 인식 모델을 받았습니다. ‘말하기’를 다시 누르십시오.",
};

export const KEPT_MESSAGE = "들은 말은 위에 남겼으며, 아직 저장하지 않았습니다.";
export const REMOVED = "말한 내용을 지웠습니다.";
export const NOTHING_HEARD = "들은 말이 없어 저장하지 않았습니다.";
