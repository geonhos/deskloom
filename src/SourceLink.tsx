import { ignoreHeldKey } from "./keys.ts";
import type { WebSource } from "./web.ts";

/** The site of a source, which opens in the browser, and whether it seems to be official. */
export function SourceLink({ source, onOpen }: { source: WebSource; onOpen: () => void }) {
  return (
    <>
      {/* Without an address in it, so that the window of the app can never go there. */}
      <button type="button" role="link" className="link" onKeyDown={ignoreHeldKey} onClick={onOpen}>
        {new URL(source.url).hostname}
      </button>
      {" · "}
      {source.isOfficial ? "공식 페이지로 보임" : "공식 페이지가 아닐 수 있음"}
    </>
  );
}
