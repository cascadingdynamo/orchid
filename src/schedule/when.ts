/**
 * Plain-English schedules, read in code so the same words always mean the same times:
 * "every night", "every friday at 5pm", "weekdays at 9:30", "every 6 hours". Times are wall-clock
 * times in one time zone (the machine's unless `timeZone` names one).
 */

export type When =
  | { kind: "interval"; minutes: number }
  | { kind: "at"; days: number[]; hour: number; minute: number };

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const ALL = [0, 1, 2, 3, 4, 5, 6];
const WEEKDAYS = [1, 2, 3, 4, 5];

export const WHEN_EXAMPLES = ["every night", "every friday at 5pm", "weekdays at 9:30", "every monday and thursday at 8am", "every 6 hours", "hourly", "daily at noon"];

function dayIndex(word: string): number | undefined {
  const w = word.replace(/s$/, "");
  const i = DAYS.findIndex((d) => d === w || d.slice(0, 3) === w || (w.length >= 3 && d.startsWith(w)));
  return i >= 0 ? i : undefined;
}

function parseTime(text: string): { hour: number; minute: number } | undefined {
  if (/\bnoon\b|\bmidday\b/.test(text)) return { hour: 12, minute: 0 };
  if (/\bmidnight\b/.test(text)) return { hour: 0, minute: 0 };
  const m = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?=\s|$|,)/.exec(text.replace(/^.*?\bat\b/, ""));
  if (!m) return undefined;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const ampm = m[3]?.replace(/\./g, "");
  if (ampm === "pm" && hour < 12) hour += 12;
  if (ampm === "am" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return undefined;
  return { hour, minute };
}

/**
 * A set of days in the words schedules use: "daily", "weekdays", "weekends", a day name ("mon",
 * "friday"), or a list ("mon,wed", "sat sun"). Days are 0 (Sunday) to 6. Undefined when any word is
 * not a day, so a typo is refused rather than read as fewer days.
 */
export function parseDaySet(input: string): number[] | undefined {
  const text = input.toLowerCase().trim();
  if (/^(daily|every day|each day)$/.test(text)) return ALL;
  if (/^(weekdays?|every weekday)$/.test(text)) return WEEKDAYS;
  if (/^weekends?$/.test(text)) return [0, 6];
  const words = text.split(/[\s,]+/).filter(Boolean);
  if (!words.length) return undefined;
  const days = words.map(dayIndex);
  if (days.some((d) => d === undefined)) return undefined;
  return [...new Set(days as number[])].sort();
}

/** Read a plain-English schedule. Throws with examples when the words are not understood. */
export function parseWhen(input: string): When {
  const text = input.toLowerCase().replace(/[,.;]+(?=\s|$)/g, " ").replace(/\s+/g, " ").trim();
  const fail = () => new Error(`Orchid could not read "${input}" as a schedule. Try: ${WHEN_EXAMPLES.map((e) => `"${e}"`).join(", ")}.`);
  if (/^(hourly|every hour)$/.test(text)) return { kind: "interval", minutes: 60 };
  const every = /^every (\d+) ?(m|min|mins|minutes?|h|hrs?|hours?|d|days?)$/.exec(text);
  if (every) {
    const n = Number(every[1]);
    const unit = every[2]!.startsWith("m") ? 1 : every[2]!.startsWith("h") ? 60 : 1440;
    if (n <= 0 || n * unit < 5) throw new Error(`"${input}" is too often: the shortest schedule is every 5 minutes.`);
    return { kind: "interval", minutes: n * unit };
  }

  let days: number[] | undefined;
  let defaultTime = { hour: 9, minute: 0 };
  if (/\b(nightly|every night|each night|at night|overnight)\b/.test(text)) {
    days = ALL;
    defaultTime = { hour: 2, minute: 0 };
  } else if (/\b(every morning|each morning|mornings)\b/.test(text)) {
    days = ALL;
    defaultTime = { hour: 8, minute: 0 };
  } else if (/\b(every evening|each evening|evenings)\b/.test(text)) {
    days = ALL;
    defaultTime = { hour: 18, minute: 0 };
  } else if (/\b(daily|every day|each day)\b/.test(text)) days = ALL;
  else if (/\bweekdays?\b|\bevery weekday\b/.test(text)) days = WEEKDAYS;
  else if (/\bweekends?\b/.test(text)) days = [0, 6];
  else if (/^weekly\b|\bevery week\b/.test(text)) days = [1];
  if (/\bweekdays?\b/.test(text) && /\b(night|nights|nightly)\b/.test(text)) days = WEEKDAYS;
  if (!days) {
    const found = text
      .replace(/\bat\b.*$/, "")
      .split(/[\s,]+/)
      .map(dayIndex)
      .filter((d): d is number => d !== undefined);
    if (found.length) days = [...new Set(found)].sort();
  }
  if (!days) throw fail();
  const time = /\bat\b|\bnoon\b|\bmidnight\b/.test(text) ? parseTime(text) : defaultTime;
  if (!time) throw fail();
  return { kind: "at", days, ...time };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The schedule in words, as Orchid will run it: "Fridays at 17:00". */
export function describeWhen(w: When): string {
  if (w.kind === "interval") return w.minutes % 60 === 0 ? (w.minutes === 60 ? "every hour" : `every ${w.minutes / 60} hours`) : `every ${w.minutes} minutes`;
  const at = `at ${pad(w.hour)}:${pad(w.minute)}`;
  const days = w.days.join(",");
  if (days === ALL.join(",")) return `every day ${at}`;
  if (days === WEEKDAYS.join(",")) return `weekdays ${at}`;
  if (days === "0,6") return `weekends ${at}`;
  const names = w.days.map((d) => DAYS[d]![0]!.toUpperCase() + DAYS[d]!.slice(1) + "s");
  return `${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]} ${at}`;
}

/** Wall-clock parts of `date` in `timeZone` (the machine's when undefined). */
export function wall(date: Date, timeZone?: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return { y: Number(parts.year), mo: Number(parts.month), d: Number(parts.day), h: Number(parts.hour), mi: Number(parts.minute), wd: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday!) };
}

/** The instant a wall-clock time in `timeZone` falls on. */
export function instant(y: number, mo: number, d: number, h: number, mi: number, timeZone?: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const w = wall(new Date(guess), timeZone);
  const offset = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) - guess;
  const first = guess - offset;
  // Across a DST change the offset at the answer can differ from the guess's: correct once.
  const w2 = wall(new Date(first), timeZone);
  const offset2 = Date.UTC(w2.y, w2.mo - 1, w2.d, w2.h, w2.mi) - first;
  return guess - offset2;
}

/** The first time after `after` (ms) the schedule fires. `last` anchors an interval. */
export function nextRun(w: When, after: number, options: { last?: number; timeZone?: string } = {}): number {
  if (w.kind === "interval") {
    const step = w.minutes * 60_000;
    return options.last !== undefined ? Math.max(options.last + step, after) : after + step;
  }
  for (let i = 0; i <= 8; i++) {
    const day = wall(new Date(after + i * 86_400_000), options.timeZone);
    if (!w.days.includes(day.wd)) continue;
    const t = instant(day.y, day.mo, day.d, w.hour, w.minute, options.timeZone);
    if (t > after) return t;
  }
  throw new Error("no next run within 8 days");
}
