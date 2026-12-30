// RSCALE rules against a plain scan. The scan walks every day (or every elapsed step of a sub-daily
// rule), reads its fields in the RSCALE calendar, and keeps it when each rule part does. It shares only
// Temporal with the engine. SKIP moves dates, so it is left to the corpus in rfc7529_rscale_corpus.test.ts.
import {PolyfillTemporal as Temporal, Temporal as AmbientTemporal} from '../src/temporal-impl';
import {RRuleTemporal} from '../src';

type Rng = () => number;
type Parts = Record<string, string>;

const calendars: Record<string, string> = {
  ISLAMIC: 'islamic-umalqura',
  'ISLAMIC-CIVIL': 'islamic-civil',
  'ISLAMIC-TBLA': 'islamic-tbla',
  COPTIC: 'coptic',
  HEBREW: 'hebrew',
  CHINESE: 'chinese',
  INDIAN: 'indian',
};
const weekdays = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

function mulberry32(seed: number): Rng {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const int = (rng: Rng, low: number, high: number) => low + Math.floor(rng() * (high - low + 1));
const pick = <T>(rng: Rng, values: T[]): T => values[int(rng, 0, values.length - 1)]!;
const some = (rng: Rng, most: number, value: () => string | number) =>
  [...new Set(Array.from({length: int(rng, 1, most)}, value))].join(',');
const signed = (rng: Rng, high: number) => int(rng, 1, high) * (rng() < 0.3 ? -1 : 1);
const text = (parts: Parts) =>
  Object.entries(parts)
    .map(([key, value]) => `${key}=${value}`)
    .join(';');
const numbers = (parts: Parts, key: string) => parts[key]?.split(',').map(Number);
const counts = (list: number[] | undefined, position: number, length: number) =>
  !list || list.some((n) => (n > 0 ? n === position : length + n + 1 === position));

function monthMatches(parts: Parts, date: Temporal.PlainDate): boolean {
  return (
    !parts.BYMONTH ||
    parts.BYMONTH.split(',').some((m) => `M${m.padStart(m.endsWith('L') ? 3 : 2, '0')}` === date.monthCode)
  );
}

function weekMatches(parts: Parts, date: Temporal.PlainDate): boolean {
  const weekNumbers = numbers(parts, 'BYWEEKNO');
  if (!weekNumbers) return true;
  const wkst = weekdays.indexOf(parts.WKST ?? 'MO') + 1;
  const weekStart = (d: Temporal.PlainDate) => d.subtract({days: (d.dayOfWeek - wkst + 7) % 7});
  const year = weekStart(date).add({days: 3}).year;
  const firstWeek = (y: number) =>
    weekStart(Temporal.PlainDate.from({calendar: date.calendarId, year: y, month: 1, day: 4}));
  const week = firstWeek(year).until(weekStart(date)).days / 7 + 1;
  return counts(weekNumbers, week, firstWeek(year).until(firstWeek(year + 1)).days / 7);
}

function weekdayMatches(parts: Parts, date: Temporal.PlainDate, within: 'week' | 'month' | 'year'): boolean {
  if (!parts.BYDAY) return true;
  return parts.BYDAY.split(',').some((token) => {
    if (weekdays.indexOf(token.slice(-2)) + 1 !== date.dayOfWeek) return false;
    const ordinal = Number(token.slice(0, -2));
    if (!ordinal || within === 'week') return true;
    const [position, length] = within === 'month' ? [date.day, date.daysInMonth] : [date.dayOfYear, date.daysInYear];
    return ordinal === (ordinal > 0 ? Math.ceil(position / 7) : -Math.ceil((length - position + 1) / 7));
  });
}

const setPositions = <T>(parts: Parts, set: T[]) =>
  set.filter((_, index) => counts(numbers(parts, 'BYSETPOS'), index + 1, set.length));

function dateFields(rng: Rng, scale: string, freq: string): Parts {
  const parts: Parts = {};
  const months = scale === 'COPTIC' ? 13 : 12;
  if (rng() < 0.45) {
    parts.BYMONTH = some(rng, 3, () =>
      scale === 'HEBREW' && rng() < 0.2 ? '5L' : scale === 'CHINESE' && rng() < 0.2 ? '4L' : int(rng, 1, months),
    );
  }
  if (rng() < 0.4 && freq !== 'WEEKLY') parts.BYMONTHDAY = some(rng, 4, () => signed(rng, 30));
  const leapMonths = scale === 'HEBREW' || scale === 'CHINESE';
  if (freq === 'YEARLY' && rng() < 0.15) parts.BYYEARDAY = some(rng, 5, () => signed(rng, leapMonths ? 385 : 366));
  if (freq === 'YEARLY' && !parts.BYYEARDAY && rng() < 0.2) {
    const weeks = [1, 2, 20, 50, 51, 52, 53, -1, -2, -51];
    if (leapMonths) weeks.push(54, 55, -54, -55);
    parts.BYWEEKNO = some(rng, 3, () => pick(rng, weeks));
  }
  if (rng() < 0.45) {
    const ordinals = (freq === 'YEARLY' || freq === 'MONTHLY') && !parts.BYWEEKNO && rng() < 0.5;
    parts.BYDAY = some(rng, 3, () => (ordinals ? pick(rng, ['1', '2', '-1', '5', '-3']) : '') + pick(rng, weekdays));
  }
  return parts;
}

function scanDates(parts: Parts, calendar: string, start: Temporal.PlainDate, end: Temporal.PlainDate) {
  const interval = Number(parts.INTERVAL ?? 1);
  const seed = start.withCalendar(calendar);
  const freq = parts.FREQ;
  const wkst = weekdays.indexOf(parts.WKST ?? 'MO') + 1;
  let day = freq === 'WEEKLY' ? seed.subtract({days: (seed.dayOfWeek - wkst + 7) % 7}) : seed;
  if (freq === 'YEARLY') day = seed.with({month: 1, day: 1});
  if (freq === 'MONTHLY') day = seed.with({day: 1});
  // The whole last period is needed for BYSETPOS, so scan past the end.
  const stop = end.add({days: freq === 'YEARLY' ? 390 : freq === 'MONTHLY' ? 31 : 7});

  const periods = new Map<number, string[]>();
  let month = -1;
  for (let index = 0; Temporal.PlainDate.compare(day, stop) <= 0; index++, day = day.add({days: 1})) {
    if (day.day === 1) month++;
    const period =
      freq === 'YEARLY'
        ? day.year - seed.year
        : freq === 'MONTHLY'
          ? month
          : freq === 'WEEKLY'
            ? Math.floor(index / 7)
            : index;
    if (period % interval !== 0) continue;
    const {BYMONTH, BYMONTHDAY, BYDAY, BYYEARDAY, BYWEEKNO} = parts;
    const inherits = !BYMONTHDAY && !BYDAY && !BYYEARDAY;
    const matches =
      monthMatches(parts, day) &&
      weekMatches(parts, day) &&
      counts(numbers(parts, 'BYYEARDAY'), day.dayOfYear, day.daysInYear) &&
      counts(numbers(parts, 'BYMONTHDAY'), day.day, day.daysInMonth) &&
      weekdayMatches(
        parts,
        day,
        freq === 'YEARLY' ? (BYMONTH ? 'month' : 'year') : freq === 'MONTHLY' ? 'month' : 'week',
      ) &&
      (!inherits ||
        freq === 'DAILY' ||
        (freq === 'WEEKLY' || BYWEEKNO
          ? day.dayOfWeek === seed.dayOfWeek
          : day.day === seed.day && (freq === 'MONTHLY' || !!BYMONTH || day.monthCode === seed.monthCode)));
    if (matches) periods.set(period, [...(periods.get(period) ?? []), day.withCalendar('iso8601').toString()]);
  }
  return [...periods.values()]
    .flatMap((dates) => setPositions(parts, dates))
    .filter((date) => date >= start.toString() && date <= end.toString());
}

/** Every step of INTERVAL units in exact time, one at a time. */
function scanTimes(parts: Parts, calendar: string, start: Temporal.ZonedDateTime, end: Temporal.ZonedDateTime) {
  const unit = {HOURLY: 'hours', MINUTELY: 'minutes', SECONDLY: 'seconds'}[parts.FREQ!]!;
  const interval = Number(parts.INTERVAL ?? 1);
  const has = (key: string, value: number) => !parts[key] || numbers(parts, key)!.includes(value);
  const out: string[] = [];
  for (let k = 0; ; k++) {
    const period = start
      .toInstant()
      .add({[unit]: k * interval})
      .toZonedDateTimeISO(start.timeZoneId);
    if (Temporal.ZonedDateTime.compare(period, end.add({hours: 1})) > 0) break;
    // The Gregorian engine visits a repeated hour once when every hour is a period.
    if (unit === 'hours' && interval === 1 && k > 0 && period.subtract({hours: 1}).hour === period.hour) continue;
    const date = period.toPlainDate().withCalendar(calendar);
    if (
      !monthMatches(parts, date) ||
      !weekMatches(parts, date) ||
      !counts(numbers(parts, 'BYYEARDAY'), date.dayOfYear, date.daysInYear) ||
      !counts(numbers(parts, 'BYMONTHDAY'), date.day, date.daysInMonth) ||
      !weekdayMatches(parts, date, 'week') ||
      !has('BYHOUR', period.hour) ||
      (unit !== 'hours' && !has('BYMINUTE', period.minute)) ||
      (unit === 'seconds' && !has('BYSECOND', period.second))
    ) {
      continue;
    }
    const minutes = (unit === 'hours' && numbers(parts, 'BYMINUTE')) || [period.minute];
    const seconds = (unit !== 'seconds' && numbers(parts, 'BYSECOND')) || [period.second];
    const set = [...minutes]
      .sort((a, b) => a - b)
      .flatMap((minute) => [...seconds].sort((a, b) => a - b).map((second) => ({minute, second})))
      .map((time) => ({time, date: period.with(time)}))
      // A time that a DST gap skips does not exist (RFC 5545 section 3.3.10).
      .filter(({time, date}) => date.minute === time.minute && date.second === time.second)
      .map(({date}) => date);
    out.push(
      ...setPositions(parts, set)
        .filter((t) => Temporal.ZonedDateTime.compare(t, start) >= 0 && Temporal.ZonedDateTime.compare(t, end) <= 0)
        .map((t) => t.toString()),
    );
  }
  return out;
}

const dtstart = (start: Temporal.ZonedDateTime) =>
  `DTSTART;TZID=${start.timeZoneId}:${start.toPlainDateTime().toString({smallestUnit: 'second'}).replace(/[-:]/g, '')}`;

/** all(), next() and previous() must agree with the dates that between() found. */
function expectQueriesAgree(
  rruleString: string,
  dates: Temporal.ZonedDateTime[],
  start: Temporal.ZonedDateTime,
  end: Temporal.ZonedDateTime,
) {
  const expected = dates.map(String);
  const rule = new RRuleTemporal({rruleString});
  const at = (date: {toString(): string} | null) => date?.toString() ?? null;
  const all: string[] = [];
  const endNs = end.epochNanoseconds;
  if (expected.length) {
    rule.all((date) => {
      if (date.epochNanoseconds > endNs) return false;
      all.push(date.toString());
      return all.length < expected.length;
    });
    expect(all).toEqual(expected);
    expect(at(rule.next(start, true))).toBe(expected[0]);
  }
  expect(at(rule.previous(end, true))).toBe(expected[expected.length - 1] ?? null);
  for (const index of [Math.floor(expected.length / 2), expected.length - 1]) {
    if (index < 1) continue;
    const from = dates[index - 1]!;
    const to = dates[index]!;
    expect(at(rule.next(from))).toBe(expected[index]);
    expect(at(rule.previous(to))).toBe(expected[index - 1]);
    expect(rule.between(from, to, true).map(String)).toEqual(expected.slice(index - 1, index + 1));
  }
}

describe('RSCALE rules match a plain scan of the calendar', () => {
  const cases = Number(process.env.RSCALE_FUZZ_CASES ?? 25);

  test.each(Object.keys(calendars))('%s: YEARLY, MONTHLY, WEEKLY and DAILY', (scale) => {
    const rng = mulberry32(7529 + scale.length * 31 + scale.charCodeAt(0));
    for (let n = 0; n < cases; n++) {
      const freq = pick(rng, ['YEARLY', 'YEARLY', 'MONTHLY', 'WEEKLY', 'DAILY']);
      const parts: Parts = {RSCALE: scale, FREQ: freq};
      if (rng() < 0.5) parts.INTERVAL = String(int(rng, 2, 4));
      if (rng() < 0.3) parts.WKST = pick(rng, weekdays);
      Object.assign(parts, dateFields(rng, scale, freq));
      if (Object.keys(parts).some((key) => key.startsWith('BY')) && rng() < 0.25) {
        parts.BYSETPOS = some(rng, 2, () => pick(rng, [1, 2, -1, -2]));
      }
      const start = Temporal.PlainDate.from('1990-01-01').add({days: int(rng, 0, 20_000)});
      const end = start.add({years: {YEARLY: 9, MONTHLY: 4, WEEKLY: 2, DAILY: 2}[freq]!});
      const [from, to] = [start, end].map((d) =>
        AmbientTemporal.PlainDateTime.from(`${d}T09:00`).toZonedDateTime('Africa/Cairo'),
      );
      const expected = scanDates(parts, calendars[scale]!, start, end);
      const rruleString = `${dtstart(from!)}\nRRULE:${text(parts)}`;
      const got = new RRuleTemporal({rruleString}).between(from!, to!, true);
      expect(
        got.map((d) => d.toPlainDate().toString()),
        rruleString,
      ).toEqual(expected);
      expectQueriesAgree(rruleString, got, from!, to!);
    }
  });

  test.each(Object.keys(calendars))('%s: HOURLY, MINUTELY and SECONDLY, across DST changes', (scale) => {
    const rng = mulberry32(5545 + scale.length * 31 + scale.charCodeAt(0));
    const transitions = {
      'America/New_York': ['2025-03-08', '2025-11-01'],
      'Africa/Cairo': ['2025-04-24', '2025-10-30'],
      'Australia/Lord_Howe': ['2025-04-05', '2025-10-04'],
      UTC: ['2025-02-27'],
    };
    for (let n = 0; n < cases; n++) {
      const freq = pick(rng, ['HOURLY', 'MINUTELY', 'SECONDLY']);
      const zone = pick(rng, Object.keys(transitions)) as keyof typeof transitions;
      const start = Temporal.PlainDate.from(pick(rng, transitions[zone])).toZonedDateTime({
        timeZone: zone,
        plainTime: {hour: int(rng, 0, 23), minute: int(rng, 0, 59), second: pick(rng, [0, 0, 17])},
      });
      const parts: Parts = {RSCALE: scale, FREQ: freq};
      const steps = {HOURLY: [1, 1, 2, 5, 7, 25], MINUTELY: [7, 15, 45, 90], SECONDLY: [97, 600, 1801]}[freq]!;
      parts.INTERVAL = String(pick(rng, steps));
      const date = start.toPlainDate().withCalendar(calendars[scale]!);
      const near = () => date.add({days: int(rng, 0, 3)});
      const month = (code: string) => String(Number.parseInt(code.slice(1), 10)) + (code.endsWith('L') ? 'L' : '');
      if (rng() < 0.4) parts.BYMONTH = month(near().monthCode);
      if (rng() < 0.4) parts.BYMONTHDAY = some(rng, 3, () => near().day);
      else if (rng() < 0.3) parts.BYYEARDAY = some(rng, 3, () => near().dayOfYear);
      if (rng() < 0.3) parts.BYDAY = some(rng, 5, () => pick(rng, weekdays));
      if (rng() < 0.3) parts.BYHOUR = some(rng, 6, () => int(rng, 0, 23));
      if (rng() < 0.4) parts.BYMINUTE = some(rng, 5, () => int(rng, 0, 59));
      if (rng() < 0.3) parts.BYSECOND = some(rng, 3, () => int(rng, 0, 59));
      if (rng() < 0.3 && Object.keys(parts).length > 3) parts.BYSETPOS = some(rng, 2, () => pick(rng, [1, 2, -1]));
      const end = start.add({days: 4});
      const rruleString = `${dtstart(start)}\nRRULE:${text(parts)}`;
      const got = new RRuleTemporal({rruleString}).between(start, end, true);
      expect(got.map(String), rruleString).toEqual(scanTimes(parts, calendars[scale]!, start, end));
      expectQueriesAgree(rruleString, got, start, end);
    }
  });
});
