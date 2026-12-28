import { useEffect, useRef, useState, type RefObject } from "react";
import {
  cancelVoice,
  END_MESSAGES,
  hasWords,
  KEPT_MESSAGE,
  NOTHING_HEARD,
  REMOVED,
  startVoice,
  stopVoice,
  voiceSupported,
  withSpeech,
  type EndReason,
  type VoiceEvent,
} from "./voice.ts";

type Session = {
  id: string;
  /** What was in the box when the recording began. Until then the user can go on typing. */
  before?: string;
  spoken: string;
  phase: "starting" | "downloading" | "recording" | "stopping";
  /** From 0 to 1. */
  progress?: number;
  startedAt?: number;
  /** Who ended it here. Only the user's own end saves. */
  endedBy?: "user" | "left" | "hidden";
};

export type VoiceNote = {
  text: string;
  isProblem: boolean;
  /** What the box held before the user took the speech out. */
  removed?: string;
};

type VoiceOptions = {
  text: string;
  /** The text is being saved, and must not change. */
  isBusy?: boolean;
  box: RefObject<HTMLTextAreaElement | null>;
  /** The box with its buttons. */
  part: RefObject<HTMLElement | null>;
  /** The box must show this text now. */
  onText: (text: string) => void;
  /** The user ended the recording, and this is the whole text. */
  onSave: (text: string) => void;
};

/**
 * Writes what the user says into the box. Every end but the user's own keeps the text and does not
 * save it. The microphone is never on while the box is out of sight.
 */
export function useVoice({ text, isBusy, box, part, onText, onSave }: VoiceOptions) {
  const [isSupported, setIsSupported] = useState(false);
  const [session, renderSession] = useState<Session>();
  /** What `session` is after the events so far. Several can come between two renders. */
  const current = useRef<Session>(undefined);
  const [note, setNote] = useState<VoiceNote>();
  /** The calls so far. Each waits for the one before, so that no stop overtakes its start. */
  const calls = useRef<Promise<unknown>>(Promise.resolve());

  function set(next: Session | undefined) {
    current.current = next;
    renderSession(next);
  }

  function send(id: string, call: () => Promise<unknown>) {
    calls.current = calls.current.then(call).catch(() => {
      if (current.current?.id !== id) return;
      // The microphone can be on all the same.
      send(id, () => cancelVoice(id));
      finish("failed");
    });
  }

  function start() {
    if (current.current || isBusy) return;
    const id = crypto.randomUUID();
    setNote(undefined);
    set({ id, spoken: "", phase: "starting" });
    send(id, () => startVoice(id, (event) => latest.current.receive(id, event)));
  }

  function end(endedBy: Session["endedBy"]) {
    const now = current.current;
    if (now?.phase !== "recording") return;
    set({ ...now, phase: "stopping", endedBy });
    send(now.id, () => stopVoice(now.id));
  }

  /** Takes out what was spoken, but it can come back. */
  function cancel() {
    const now = current.current;
    if (!now) return;
    set(undefined);
    send(now.id, () => cancelVoice(now.id));
    const { before, spoken } = now;
    if (before === undefined) return;
    onText(before);
    if (hasWords(spoken)) {
      setNote({ text: REMOVED, isProblem: false, removed: withSpeech(before, spoken) });
    }
  }

  function undoCancel() {
    if (note?.removed === undefined) return;
    onText(note.removed);
    setNote(undefined);
  }

  /**
   * Ends a composition of the Korean input method, which would write its syllable again if the text
   * changed under it. Returns the text with that syllable.
   */
  function settleBox() {
    const node = box.current;
    if (node && document.activeElement === node) {
      node.blur();
      node.focus({ preventScroll: true });
    }
    return node?.value ?? text;
  }

  /** The answer to a save empties the box, so a recording must not begin meanwhile. */
  function callOffStart() {
    if (current.current?.phase === "starting") cancel();
  }

  /** The button and the keys do the same, so that a second press ends what the first one began. */
  function press() {
    const phase = current.current?.phase;
    if (!phase) start();
    else if (phase === "recording") end("user");
    else if (phase !== "stopping") cancel();
  }

  /** The box went out of sight. A download can go on, because no recording follows it. */
  function leave(endedBy: "left" | "hidden") {
    if (current.current?.phase === "starting") {
      cancel();
      setNote({ text: END_MESSAGES[endedBy], isProblem: true });
    } else end(endedBy);
  }

  function receive(id: string, event: VoiceEvent) {
    const now = current.current;
    if (now?.id !== id) return;
    switch (event.kind) {
      case "downloading":
        return set({ ...now, phase: "downloading", progress: event.progress });
      case "recording":
        return set({ ...now, before: settleBox(), phase: "recording", startedAt: Date.now() });
      case "text":
        set({ ...now, spoken: event.text });
        return onText(withSpeech(now.before!, event.text));
      case "ended":
        return finish(event.reason);
    }
  }

  function finish(reason: EndReason) {
    const { before, spoken, endedBy } = current.current!;
    set(undefined);
    const isHeard = hasWords(spoken);
    if (!isHeard && before !== undefined) onText(before);
    if (reason === "finished" && endedBy === "user") {
      if (isHeard) onSave(withSpeech(before!, spoken));
      else setNote({ text: NOTHING_HEARD, isProblem: false });
      return;
    }
    const why = reason !== "finished" ? reason : endedBy === "hidden" ? endedBy : "left";
    const message = END_MESSAGES[why];
    setNote({
      text: isHeard ? `${message} ${KEPT_MESSAGE}` : message,
      isProblem: reason !== "modelReady",
    });
  }

  const latest = useRef({ receive, press, cancel, leave });
  useEffect(() => {
    latest.current = { receive, press, cancel, leave };
  });

  useEffect(() => {
    voiceSupported().then(
      (supported) => setIsSupported(supported === true),
      // Without the button the app is what it was.
      () => setIsSupported(false),
    );
    return () => latest.current.cancel();
  }, []);

  const isOn = session !== undefined;
  useEffect(() => {
    if (!isSupported) return;
    const isHidden = () => Boolean(box.current?.closest("[hidden]"));
    function onKeyDown(event: KeyboardEvent) {
      if (isHidden()) return;
      // "ㅡ" is on the M key of the Korean keyboard.
      const isM = event.key.toLowerCase() === "m" || event.key === "ㅡ";
      if (isM && event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        if (!event.repeat) latest.current.press();
        return;
      }
      if (event.key !== "Escape" || !current.current) return;
      // It ends the composition, or belongs to another field.
      if (event.isComposing || event.keyCode === 229) return;
      const focus = document.activeElement;
      if (focus !== document.body && !part.current?.contains(focus)) return;
      event.preventDefault();
      latest.current.cancel();
    }
    window.addEventListener("keydown", onKeyDown);
    if (!isOn) return () => window.removeEventListener("keydown", onKeyDown);

    // The tabs, the search and an open goal all hide the box this way.
    const observer = new MutationObserver(() => {
      if (isHidden()) latest.current.leave("left");
    });
    observer.observe(document.body, { subtree: true, attributeFilter: ["hidden"] });
    const onVisibility = () => {
      if (document.visibilityState === "hidden") latest.current.leave("hidden");
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [isSupported, isOn, box, part]);

  return {
    isSupported,
    session,
    note,
    press,
    cancel,
    undoCancel,
    callOffStart,
    clearNote: () => setNote(undefined),
  };
}
