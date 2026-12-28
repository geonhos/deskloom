import type { KeyboardEvent, Ref } from "react";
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
  /** How many events and how many open todos a day has. */
  countOn: (day: string) => { events: number; todos: number };
  chosenRef: Ref<HTMLButtonElement>;
  /** With whether it was chosen with the keyboard, which then goes to it. */
  onChoose: (day: string, isKey: boolean) => void;
};

/** One tab stop. The arrow keys, Home and End, and Page Up and Page Down choose another day. */
export function MonthGrid(props: MonthGridProps) {
  const { labelledBy, weeks, day, today, countOn, chosenRef, onChoose } = props;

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
              const { events, todos } = countOn(other);
              const counts = [events > 0 && `일정 ${events}개`, todos > 0 && `할 일 ${todos}개`];
              const isChosen = other === day;
              return (
                <td key={other} role="gridcell" aria-selected={isChosen}>
                  <button
                    ref={isChosen ? chosenRef : undefined}
                    type="button"
                    className={isSameMonth(other, day) ? undefined : "outside"}
                    tabIndex={isChosen ? 0 : -1}
                    aria-current={other === today ? "date" : undefined}
                    aria-label={[formatDay(parseDay(other)), ...counts].filter(Boolean).join(", ")}
                    onClick={() => onChoose(other, false)}
                  >
                    {Number(other.slice(8))}
                    <span className="dots" aria-hidden="true">
                      {Array.from({ length: Math.min(events + todos, MAX_DOTS) }, (_, index) => (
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
