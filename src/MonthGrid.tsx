import type { KeyboardEvent, Ref } from "react";
import type { CalendarEvent } from "./calendar.ts";
import { formatDay, parseDay } from "./dates.ts";
import { isSameMonth, stepMonth } from "./month.ts";
import { addDays } from "./wallClock.ts";

const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

/** More of them tell nothing more. */
const MAX_DOTS = 3;

type MonthGridProps = {
  /** The id of the name of the month. */
  labelledBy: string;
  weeks: string[][];
  /** The chosen day. */
  day: string;
  today: string;
  eventsOn: (day: string) => CalendarEvent[] | undefined;
  chosenRef: Ref<HTMLButtonElement>;
  /** With whether it was chosen with the keyboard, which then goes to it. */
  onChoose: (day: string, isKey: boolean) => void;
};

/** One tab stop. The arrow keys, Home and End, and Page Up and Page Down choose another day. */
export function MonthGrid(props: MonthGridProps) {
  const { labelledBy, weeks, day, today, eventsOn, chosenRef, onChoose } = props;

  function onKeyDown(event: KeyboardEvent) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const week = weeks.find((week) => week.includes(day))!;
    const next = {
      ArrowLeft: () => addDays(day, -1),
      ArrowRight: () => addDays(day, 1),
      ArrowUp: () => addDays(day, -7),
      ArrowDown: () => addDays(day, 7),
      Home: () => week[0],
      End: () => week[6],
      PageUp: () => stepMonth(day, -1),
      PageDown: () => stepMonth(day, 1),
    }[event.key];
    if (!next) return;
    event.preventDefault();
    onChoose(next(), true);
  }

  return (
    <table className="month" role="grid" aria-labelledby={labelledBy} onKeyDown={onKeyDown}>
      <thead>
        <tr>
          {weeks[0].map((day) => {
            const name = WEEKDAYS[parseDay(day).getDay()];
            return (
              <th key={day} scope="col" abbr={`${name}요일`}>
                {name}
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {weeks.map((week) => (
          <tr key={week[0]}>
            {week.map((other) => {
              const count = eventsOn(other)?.length ?? 0;
              const isChosen = other === day;
              return (
                <td key={other} role="gridcell" aria-selected={isChosen}>
                  <button
                    ref={isChosen ? chosenRef : undefined}
                    type="button"
                    className={isSameMonth(other, day) ? undefined : "outside"}
                    tabIndex={isChosen ? 0 : -1}
                    aria-current={other === today ? "date" : undefined}
                    aria-label={`${formatDay(parseDay(other))}${count > 0 ? `, 일정 ${count}개` : ""}`}
                    onClick={() => onChoose(other, false)}
                  >
                    {Number(other.slice(8))}
                    <span className="dots" aria-hidden="true">
                      {Array.from({ length: Math.min(count, MAX_DOTS) }, (_, index) => (
                        <i key={index} />
                      ))}
                    </span>
                  </button>
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
