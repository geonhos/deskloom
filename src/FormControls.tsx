import type { ReminderList } from "./calendar.ts";

const twoDigits = (count: number, step: number) =>
  Array.from({ length: count }, (_, index) => String(index * step).padStart(2, "0"));
export const HOURS = twoDigits(24, 1);
export const MINUTES = twoDigits(12, 5);

type ListSelectProps = {
  label: string;
  /** What a chosen one that is not there any more is called. */
  gone: string;
  lists: ReminderList[] | undefined;
  value: string | undefined;
  onChange: (id: string) => void;
};

/** Chooses a reminder list or a calendar. Shows nothing when there are none. */
export function ListSelect({ label, gone, lists, value, onChange }: ListSelectProps) {
  if (!lists || lists.length === 0) return null;
  return (
    <label>
      {label}
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        {!lists.some(({ id }) => id === value) && <option value={value}>{gone}</option>}
        {lists.map(({ id, name, account }) => (
          <option key={id} value={id}>
            {lists.some((other) => other.id !== id && other.name === name) ? `${name} (${account})` : name}
          </option>
        ))}
      </select>
    </label>
  );
}
