import { useEffect } from "react";
import { onSyncChange } from "./syncStatus.ts";
import { aiState } from "./tidy.ts";
import { setTidiesOnSave, useTidiesOnSave } from "./tidyOnSave.ts";
import { useLoad } from "./useLoad.ts";
import "./sync.css";

/** The switch for the tidy that starts when a new memo is saved. */
export function AutoTidy() {
  const isOn = useTidiesOnSave();
  const { data: ai, reload } = useLoad(aiState, 0);
  useEffect(() => {
    const unlisten = onSyncChange(() => void reload());
    return () => void unlisten.then((stop) => stop());
  }, [reload]);
  if (!ai?.available) return null;
  return (
    <section className="auto-tidy" aria-label="자동 정리">
      <label>
        <input type="checkbox" checked={isOn} onChange={(event) => setTidiesOnSave(event.target.checked)} />
        새 메모를 저장하면 AI가 자동으로 정리
      </label>
    </section>
  );
}
