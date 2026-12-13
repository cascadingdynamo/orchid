import { instant, parseDaySet, wall } from "../schedule/when.js";

/**
 * Working hours (#415): the periods the owner lets Orchid develop on its own. Outside them Orchid
 * sits in its ordinary Idle, entered by the schedule (src/actors/idle.ts `workingHours`). This file
 * only reads the config and does the time arithmetic; it changes nothing.
 *
 * Each window is a day set and a start-end time in `timeZone`, read with the words scheduled jobs
 * use (src/schedule/when.ts). An end at or before its start runs overnight into the next day, and
 * the day names the day the window starts. Overlapping or touching windows merge. Window edges go
 * through when.ts's `instant`, so daylight-saving gaps and repeats behave as scheduled jobs do.
 */

export interface HoursWindow {
  /** The entry as written, for errors and docs. */
  text: string;
  /** 0 (Sunday) to 6. */
  days: number[];
  /** Minutes after midnight. */
  start: number;
  end: number;
}

export interface WorkingHours {
  windows: HoursWindow[];
  /** idle.hours.landing: in a working-hours Idle, the existing auto-land pass still runs (default off). */
  landing: boolean;
}

const EXAMPLE = `such as "weekdays 09:00-18:00", "sat 10:00-13:00" or "fri 22:00-02:00"`;
const DAY_MS = 86_400_000;

function minutesOf(text: string): number | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!m) return undefined;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return h <= 23 && mi <= 59 ? h * 60 + mi : undefined;
}

function parseWindow(entry: unknown, file: string): HoursWindow {
  if (typeof entry !== "string") throw new Error(`${file}: idle.hours entry ${JSON.stringify(entry)} is not text. Write each window as text, ${EXAMPLE}.`);
  const bad = (why: string) => new Error(`${file}: idle.hours entry "${entry}" ${why}. Write days and a start-end time, ${EXAMPLE}.`);
  const m = /^(.+?)\s+(\S+?)\s*-\s*(\S+)$/.exec(entry.trim());
  if (!m) throw bad("has no start-end time");
  const days = parseDaySet(m[1]!);
  if (!days) throw bad(`has "${m[1]}", which is not a set of days`);
  const start = minutesOf(m[2]!);
  if (start === undefined) throw bad(`has "${m[2]}", which is not a time from 00:00 to 23:59`);
  const end = minutesOf(m[3]!);
  if (end === undefined) throw bad(`has "${m[3]}", which is not a time from 00:00 to 23:59`);
  return { text: entry.trim(), days, start, end };
}

/** Read `idle.hours`: a list of windows, or {"windows": [...], "landing": true}. Throws naming the bad entry. */
export function hoursConfig(raw: unknown, file: string): WorkingHours | undefined {
  if (raw === undefined) return undefined;
  let list: unknown = raw;
  let landing: unknown = false;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const k of Object.keys(raw)) if (k !== "windows" && k !== "landing") throw new Error(`${file}: idle.hours.${k} is not a setting. idle.hours takes "windows" and "landing".`);
    list = (raw as { windows?: unknown }).windows;
    landing = (raw as { landing?: unknown }).landing ?? false;
  }
  if (!Array.isArray(list)) throw new Error(`${file}: idle.hours must be a list of windows, such as ["weekdays 09:00-18:00"], or {"windows": [...], "landing": true}.`);
  if (!list.length) throw new Error(`${file}: idle.hours has no windows, so Orchid would never work. Add a window, ${EXAMPLE}, or leave idle.hours out to work all day.`);
  if (typeof landing !== "boolean") throw new Error(`${file}: idle.hours.landing must be true or false.`);
  return { windows: list.map((e) => parseWindow(e, file)), landing };
}

/** `timeZone` from the config, checked: undefined (the machine's) or a zone this Node knows. */
export function checkTimeZone(zone: unknown, file: string): string | undefined {
  if (zone === undefined) return undefined;
  const fail = () => new Error(`${file}: timeZone ${JSON.stringify(zone)} is not a time zone. Use a zone name, such as "Europe/Berlin" or "America/New_York", or leave it out to use the machine's.`);
  if (typeof zone !== "string" || !zone.trim()) throw fail();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    throw fail();
  }
  return zone;
}

/** The working periods around `now` as instants, merged where they overlap or touch. */
function periods(hours: WorkingHours, now: number, timeZone?: string): [number, number][] {
  const base = wall(new Date(now), timeZone);
  const out: [number, number][] = [];
  const at = (date: Date, minutes: number) => instant(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), Math.floor(minutes / 60), minutes % 60, timeZone);
  for (let i = -9; i <= 9; i++) {
    const date = new Date(Date.UTC(base.y, base.mo - 1, base.d + i));
    for (const w of hours.windows) {
      if (!w.days.includes(date.getUTCDay())) continue;
      const start = at(date, w.start);
      const end = at(w.end > w.start ? date : new Date(Date.UTC(base.y, base.mo - 1, base.d + i + 1)), w.end);
      if (end > start) out.push([start, end]);
    }
  }
  out.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const p of out) {
    const last = merged.at(-1);
    if (last && p[0] <= last[1]) last[1] = Math.max(last[1], p[1]);
    else merged.push([p[0], p[1]]);
  }
  return merged;
}

export interface HoursNow {
  inside: boolean;
  /** The next edge: the end of the working period, or the start of the next one. Undefined when work never stops. */
  next?: number;
}

/** Whether `now` is inside working hours, and when that next changes. */
export function hoursAt(hours: WorkingHours, now: number, timeZone?: string): HoursNow {
  const merged = periods(hours, now, timeZone);
  const within = merged.find(([s, e]) => s <= now && now < e);
  // A period reaching a week past now is every hour of every day.
  if (within) return { inside: true, next: within[1] >= now + 7 * DAY_MS ? undefined : within[1] };
  return { inside: false, next: merged.find(([s]) => s > now)?.[0] };
}

/** A time as the owner reads it, in `timeZone`: "18:00" later today, "Mon 09:00" on another day. */
export function whenText(ms: number, now: number, timeZone?: string): string {
  const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone, ...o });
  const time = fmt({ hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).format(ms);
  const day = (t: number) => fmt({ year: "numeric", month: "numeric", day: "numeric" }).format(t);
  if (day(ms) === day(now)) return time;
  // A weekday alone is ambiguous a week or more away, so name the date there.
  if (Math.abs(ms - now) >= 6 * DAY_MS) return `${fmt({ month: "short", day: "numeric" }).format(ms)} ${time}`;
  return `${fmt({ weekday: "short" }).format(ms)} ${time}`;
}
