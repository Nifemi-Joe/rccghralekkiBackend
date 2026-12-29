// src/utils/timezone.ts
// Time-zone arithmetic with Intl only (no extra dependency).

const fmtCache = new Map<string, Intl.DateTimeFormat>();
const fmt = (tz: string) => {
    let f = fmtCache.get(tz);
    if (!f) {
        f = new Intl.DateTimeFormat('en-GB', {
            timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
        });
        fmtCache.set(tz, f);
    }
    return f;
};

export const isValidTimeZone = (tz: string): boolean => {
    try {
        fmt(tz).format(new Date());
        return true;
    } catch {
        return false;
    }
};

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** The wall-clock parts of an instant in a time zone. */
export const partsIn = (d: Date, tz: string) => {
    const p: Record<string, string> = {};
    for (const part of fmt(tz).formatToParts(d)) p[part.type] = part.value;
    return {
        year: Number(p.year), month: Number(p.month), day: Number(p.day),
        hour: Number(p.hour), minute: Number(p.minute), second: Number(p.second),
        weekday: WEEKDAYS[p.weekday] ?? 0,
    };
};

/** Offset of the zone from UTC at an instant, in milliseconds. */
const offsetMs = (d: Date, tz: string): number => {
    const p = partsIn(d, tz);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return asUtc - Math.floor(d.getTime() / 1000) * 1000;
};

/** The instant at which the wall clock in `tz` shows the given date and time. */
export const zonedToUtc = (year: number, month: number, day: number, hour: number, minute: number, tz: string): Date => {
    const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
    let utc = guess - offsetMs(new Date(guess), tz);
    // Second pass corrects for a DST change between the guess and the result
    utc = guess - offsetMs(new Date(utc), tz);
    return new Date(utc);
};

export const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** Add days to a calendar date (y, m, d) without time zones getting involved. */
export const addDays = (y: number, m: number, d: number, n: number) => {
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate(), weekday: t.getUTCDay() };
};

/** Whole days between two calendar dates. */
export const dayDiff = (a: { year: number; month: number; day: number }, b: { year: number; month: number; day: number }): number =>
    Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000);

export const parseDate = (s: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s));
    if (!m) return null;
    return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
};
