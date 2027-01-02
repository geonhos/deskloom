import { useEffect, useState } from "react";
import { readPicture } from "./pictures.ts";
import { onFilesChange } from "./syncStatus.ts";

type Shown = { url?: string; isMissing?: boolean; isBroken?: boolean };

/** A picture of a memo. The memo can come from another device before it. */
export function Picture({ name }: { name: string }) {
  const [{ url, isMissing, isBroken }, setShown] = useState<Shown>({});

  useEffect(() => {
    let isGone = false;
    let made: string | undefined;
    async function load() {
      if (made) return;
      try {
        const picture = await readPicture(name);
        if (isGone || made) return;
        if (picture) made = URL.createObjectURL(picture);
        setShown({ url: made, isMissing: !made });
      } catch {
        if (!isGone) setShown({ isBroken: true });
      }
    }
    setShown({});
    void load();
    const unlisten = onFilesChange(() => void load());
    return () => {
      isGone = true;
      if (made) URL.revokeObjectURL(made);
      void unlisten.then((stop) => stop());
    };
  }, [name]);

  if (isBroken) return <span className="detail">[그림을 읽지 못했습니다.]</span>;
  if (isMissing) return <span className="detail">[그림이 아직 이 기기에 없습니다. 연동이 켜져 있으면 받은 뒤에 보입니다.]</span>;
  if (!url) return <span className="picture" aria-hidden="true" />;
  return <img className="picture" src={url} alt="메모에 넣은 그림" onError={() => setShown({ isBroken: true })} />;
}
