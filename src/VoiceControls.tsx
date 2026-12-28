import { useEffect, useState } from "react";
import type { useVoice } from "./useVoice.ts";

type VoiceControlsProps = {
  voice: ReturnType<typeof useVoice>;
  /** Nothing can start now. */
  isDisabled?: boolean;
  /** Takes out what was spoken. */
  onCancel: () => void;
};

const STATES = {
  starting: "마이크를 준비하는 중",
  downloading: "한국어 음성 인식 모델을 받는 중",
  recording: "녹음 중",
  stopping: "마지막 말을 옮기는 중",
};

/** Starts and ends a recording, and tells how it goes. The first button stays where it is. */
export function VoiceControls({ voice, isDisabled, onCancel }: VoiceControlsProps) {
  const { session, press } = voice;
  const phase = session?.phase;
  const isWaiting = phase === "starting" || phase === "downloading";
  return (
    <>
      <button
        type="button"
        className={phase === "recording" ? "voice primary" : "voice"}
        title="⌘⇧M"
        disabled={isDisabled && !phase}
        aria-disabled={phase === "stopping"}
        // So that the text box keeps the focus.
        onMouseDown={(event) => event.preventDefault()}
        onClick={press}
      >
        {!phase && <MicrophoneIcon />}
        {isWaiting ? "취소" : phase ? "끝내고 저장" : "말하기"}
      </button>
      {session && (
        <div className="voice-state">
          <span role="status">{STATES[session.phase]}</span>
          {session.phase === "downloading" && (
            <>
              <progress aria-label="받은 양" value={session.progress} />
              <span aria-hidden="true">{Math.floor((session.progress ?? 0) * 100)}%</span>
            </>
          )}
          {session.phase === "recording" && <Elapsed since={session.startedAt!} />}
        </div>
      )}
      {session && !isWaiting && (
        <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={onCancel}>
          취소
        </button>
      )}
    </>
  );
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(since);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.round((now - since) / 1000));
  return (
    <span role="timer">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}

function MicrophoneIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
      <rect x="5.5" y="1.5" width="5" height="8" rx="2.5" />
      <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" />
    </svg>
  );
}
