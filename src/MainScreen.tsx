import type { RefObject } from "react";
import { formatDay } from "./dates.ts";
import { Summary, type SummaryProps } from "./Summary.tsx";

type MainScreenProps = {
  /** Where the memo box stands. */
  boxSlot: RefObject<HTMLDivElement | null>;
  summary: SummaryProps;
};

export function MainScreen({ boxSlot, summary }: MainScreenProps) {
  return (
    <div className="screen">
      <h1>{formatDay(new Date())}</h1>
      <div className="quick-slot" ref={boxSlot} />
      <Summary {...summary} />
    </div>
  );
}
