import {Temporal, isNativeTemporal, PolyfillTemporal} from './temporal-impl';
import type {Temporal as TemporalSpec} from 'temporal-spec';
import {getZoneOffsetResolver, type ZoneOffsetResolver} from './tz-offset';

export const allowedFreq = ['YEARLY', 'MONTHLY', 'WEEKLY', 'DAILY', 'HOURLY', 'MINUTELY', 'SECONDLY'] as const;
export type Freq = (typeof allowedFreq)[number];

export const allowedWeekdays = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;
export type Weekday = (typeof allowedWeekdays)[number];

export const weekdayToIsoDay: Record<Weekday, number> = {
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
  SU: 7,
};

interface RscaleCalendar {
  /** The Temporal calendar */
  readonly id: string;
  /** The highest regular month number */
  readonly months: number;
  /** The days of the longest month */
  readonly monthDays: number;
  /** The mean days of a year */
  readonly meanYear: number;
  /** The mean number of months in a year */
  readonly meanMonths: number;
  /** Whether SKIP moves a BYYEARDAY that the year does not have */
  readonly skipYearDay?: boolean;
}

const hijri = {months: 12, monthDays: 30, meanYear: 354 + 11 / 30, meanMonths: 12, skipYearDay: true};

/** RSCALE values (CLDR calendar names) that the non-Gregorian engine generates. */
const rscaleCalendars: ReadonlyMap<string, RscaleCalendar> = new Map<string, RscaleCalendar>([
  // The calendar library gives one month of the Chinese year 4743 60 days.
  ['CHINESE', {id: 'chinese', months: 12, monthDays: 60, meanYear: 365.2422, meanMonths: 235 / 19}],
  ['HEBREW', {id: 'hebrew', months: 12, monthDays: 30, meanYear: 365.24682, meanMonths: 235 / 19}],
  ['INDIAN', {id: 'indian', months: 12, monthDays: 31, meanYear: 365.2425, meanMonths: 12}],
  // Temporal has no calendar for CLDR's unqualified "islamic", which leaves the variant open.
  // Umm al-Qura is the one java.time resolves the same name to.
  ['ISLAMIC', {id: 'islamic-umalqura', ...hijri}],
  ['ISLAMIC-UMALQURA', {id: 'islamic-umalqura', ...hijri}],
  ['ISLAMIC-CIVIL', {id: 'islamic-civil', ...hijri}],
  // The deprecated CLDR name of islamic-civil (RFC 7529 section 5).
  ['ISLAMICC', {id: 'islamic-civil', ...hijri}],
  ['ISLAMIC-TBLA', {id: 'islamic-tbla', ...hijri}],
  ['COPTIC', {id: 'coptic', months: 13, monthDays: 30, meanYear: 365.25, meanMonths: 13, skipYearDay: true}],
]);
/** The most days a year has in any of these calendars: a Hebrew or Chinese year with a leap month. */
const RSCALE_MAX_YEAR_DAYS = 385;
/** Holds the years of a search that runs into the default maxIterations, so that repeating it is cheap. */
const RSCALE_YEAR_CACHE_SIZE = 10_100;
/** More days than a year has, and than the start of a year can differ from its estimate. */
const RSCALE_ESTIMATE_MARGIN = 400;

/** A month or year of an RSCALE calendar, by its first epoch day. */
interface RscaleSpan {
  readonly start: number;
  readonly days: number;
}
interface RscaleMonth extends RscaleSpan {
  readonly code: string;
}
interface RscaleYear extends RscaleSpan {
  readonly year: number;
  /** The codes and lengths of its months. Years share the codes, because a search can load 10,000 years. */
  monthCodes?: readonly string[];
  monthDays?: readonly number[];
  /** Set when the calendar library fails to calculate its length: `days` covers only the months it can calculate. */
  readonly partial?: boolean;
}

/**
 * The calendar library can fail for some years inside the range of Temporal, because the Intl data of the
 * runtime does. A rule leaves out the dates that need such a year and goes on with the others.
 */
function calculatedOr<T, U>(calculate: () => T, otherwise: U): T | U {
  try {
    return calculate();
  } catch {
    return otherwise;
  }
}

const allowedFreqSet = new Set<string>(allowedFreq);
const allowedWeekdaysSet = new Set<string>(allowedWeekdays);
const byDayTokenRegex = new RegExp(`^([+-]?\\d{1,2})?(${allowedWeekdays.join('|')})$`);
const byDayWeekdaySuffixRegex = new RegExp(`(${allowedWeekdays.join('|')})$`);
const MS_PER_SECOND = 1_000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const MS_PER_WEEK = 7 * MS_PER_DAY;
const GREGORIAN_MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const GREGORIAN_CUMULATIVE_DAYS_COMMON = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365] as const;
const GREGORIAN_CUMULATIVE_DAYS_LEAP = [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335, 366] as const;
const GREGORIAN_WEEKDAY_OFFSETS = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4] as const;
const NS_PER_MILLISECOND = BigInt(1_000_000);
const NS_PER_SECOND = BigInt(1_000_000_000);
const NS_PER_MINUTE = BigInt(60) * NS_PER_SECOND;
const NS_PER_HOUR = BigInt(60) * NS_PER_MINUTE;
const NS_PER_DAY = BigInt(24) * NS_PER_HOUR;
const NS_PER_WEEK = BigInt(7) * NS_PER_DAY;
const TEMPORAL_MAX_EPOCH_MILLISECONDS = 8_640_000_000_000_000;
const MAX_EPOCH_DAY = 100_000_000;

// Bounded cache of exact-time Temporal.Duration instances keyed by millisecond delta.
// Passing a pre-constructed Temporal.Duration to ZonedDateTime.prototype.add()
// skips duration-object parsing and time-zone ID re-parsing in temporal-polyfill.
const STEP_DURATION_CACHE_LIMIT = 256;
const MAX_CACHED_STEP_MS = 366 * MS_PER_DAY;
const stepDurationCache = new Map<number, Temporal.Duration>();
let lastStepDeltaMs = Number.NaN;
let lastStepDuration: Temporal.Duration | undefined;

function getCachedStepDuration(deltaMs: number): Temporal.Duration {
  if (deltaMs === lastStepDeltaMs && lastStepDuration !== undefined) {
    return lastStepDuration;
  }
  let duration = stepDurationCache.get(deltaMs);
  if (duration === undefined) {
    duration = new Temporal.Duration(0, 0, 0, 0, 0, 0, 0, deltaMs);
    if (stepDurationCache.size >= STEP_DURATION_CACHE_LIMIT) {
      const oldest = stepDurationCache.keys().next().value;
      if (oldest !== undefined) stepDurationCache.delete(oldest);
    }
    stepDurationCache.set(deltaMs, duration);
  }
  lastStepDeltaMs = deltaMs;
  lastStepDuration = duration;
  return duration;
}

/** Cached Gregorian day-offset pattern for a MONTHLY or YEARLY period. */
interface GregorianPeriodPattern {
  /** Ascending, distinct day offsets relative to period start (day 1 -> 0). */
  readonly dayOffsets: readonly number[];
  /** Total candidates before BYSETPOS, including any unselected middle days omitted from storage. */
  readonly candidates: number;
  /** Candidate count after BYSETPOS. */
  readonly count: number;
  /** Ascending, distinct candidate indices BYSETPOS keeps; absent without BYSETPOS. */
  readonly selected?: readonly number[];
}

const EMPTY_PERIOD_PATTERN: GregorianPeriodPattern = {
  dayOffsets: [],
  candidates: 0,
  count: 0,
};

let midnightPlainTimeCache: Temporal.PlainTime | undefined;
function getMidnightPlainTime(): Temporal.PlainTime {
  return (midnightPlainTimeCache ??= new Temporal.PlainTime(0, 0, 0));
}

type NumericQueryResult<T> = {handled: true; value: T} | {handled: false};

interface NumericCandidate {
  epochMilliseconds: number;
  periodIndex: number;
  occurrenceIndex: number;
}

interface NumericQueryPlan {
  readonly kind: 'fixed-step' | 'daily' | 'weekly' | 'monthly' | 'yearly';
  /** Number of RRULE occurrences after applying COUNT and inclusive UNTIL. */
  readonly count: number;
  /** Original COUNT before an optional UNTIL shortens the sequence. */
  readonly maximumCount: number;
  /** Select from the COUNT-bounded sequence, including the first item past UNTIL. */
  select(index: number): NumericCandidate | null;
  /** Zero-allocation epochMilliseconds lookup for index, or NaN if invalid. */
  epochAt?(index: number): number;
  /** First occurrence index whose instant is >= target, or > target when strict. */
  lowerBound(targetEpochNanoseconds: bigint, strict: boolean): number;
}

/**
 * Occurrences of a rule without COUNT, grouped by recurrence period. Without
 * COUNT an occurrence's rank from DTSTART is irrelevant, so a query can start
 * at the period around its target instead of enumerating from DTSTART.
 * Periods cover contiguous, increasing wall-clock spans.
 */
interface PeriodQueryPlan {
  /** Fixed-step rules advance in exact time: occurrence k is DTSTART + k * step. */
  readonly stepMilliseconds?: number;
  /** Upper bound on the candidates the general engine evaluates per period. */
  readonly candidatesPerPeriod: number;
  /** Recurrence period whose span contains a wall-clock (as-if-UTC) time. */
  periodOfWall(wallMilliseconds: number): number;
  /** Zero-allocation cached pattern for the period, or null if out of safe range. */
  patternForPeriod?(period: number): GregorianPeriodPattern | null;
  /** Proleptic Gregorian epoch day corresponding to dayOffset=0 for the period. */
  baseDayForPeriod?(period: number): number;
  /**
   * With BYSETPOS, the wall-clock span of a period's candidates. A skipped
   * wall time is omitted before ranking, so a gap anywhere in it can change
   * the selection.
   */
  rankedPeriodWallSpan?(period: number): [number, number] | null;
}

/** Most periods a next()/previous() plan scans before deferring to the general engine. */
const PERIOD_SCAN_LIMIT = 1_000;
/**
 * The general engine's aligned query clones can start a few periods before the
 * target (e.g. to find a DTSTART-like anchor on the 31st or February 29).
 * Plans answer only when that engine could not reach maxIterations.
 */
const PERIOD_ITERATION_SLACK = 16;

interface CandidateWorkBudget {
  evaluated: number;
  seenOccurrences: Set<bigint>;
}

/** Sorted hour, minute and second lists define an ordered product of at most 86,400 slots. */
class TimeSlots {
  readonly length: number;
  private readonly first: number;
  private readonly smallOffsets?: number[];
  private readonly denseOffsetAt?: (index: number) => number;

  constructor(hours: readonly number[], minutes: readonly number[], seconds: readonly number[], millisecond: number) {
    const slotsPerHour = minutes.length * seconds.length;
    this.length = hours.length * slotsPerHour;
    this.first = hours[0]! * MS_PER_HOUR + minutes[0]! * MS_PER_MINUTE + seconds[0]! * MS_PER_SECOND + millisecond;
    if (this.length === 1) return;

    const offsetAt = (index: number): number => {
      const hour = hours[Math.floor(index / slotsPerHour)]!;
      const minute = minutes[Math.floor((index % slotsPerHour) / seconds.length)]!;
      const second = seconds[index % seconds.length]!;
      return hour * MS_PER_HOUR + minute * MS_PER_MINUTE + second * MS_PER_SECOND + millisecond;
    };
    // Small schedules are repeatedly indexed by COUNT queries. Keep just the
    // offsets for those, and just the three source lists for dense schedules.
    if (this.length <= 32) this.smallOffsets = Array.from({length: this.length}, (_, i) => offsetAt(i));
    else this.denseOffsetAt = offsetAt;
  }

  at(index: number): number {
    if (this.smallOffsets) return this.smallOffsets[index]!;
    return this.denseOffsetAt ? this.denseOffsetAt(index) : this.first;
  }

  lowerBound(offset: number): number {
    if (offset <= this.first) return 0;
    if (offset >= MS_PER_DAY) return this.length;
    let low = 1;
    let high = this.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (this.at(middle) < offset) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  /** The first slot falling in or after a gap, wrapping to tomorrow if necessary. */
  firstAtOrAfter(offset: number): number {
    const index = this.lowerBound(offset);
    return index === this.length ? MS_PER_DAY + this.first : this.at(index);
  }

  /** Expand ascending days, indexing the product directly when BYSETPOS selects only a subset. */
  wallsForDays(baseEpochDay: number, days: readonly number[], positions?: readonly number[]): number[] {
    if (positions) {
      const selected = selectedPeriodIndices(days.length * this.length, positions);
      return selected.map(
        (i) => (baseEpochDay + days[Math.floor(i / this.length)]!) * MS_PER_DAY + this.at(i % this.length),
      );
    }
    const walls: number[] = [];
    for (const day of days) {
      const midnight = (baseEpochDay + day) * MS_PER_DAY;
      for (let slot = 0; slot < this.length; slot++) walls.push(midnight + this.at(slot));
    }
    return walls;
  }
}

/** Valid BYSETPOS ranks in occurrence order. Positive and negative positions can name the same rank. */
function selectedPeriodIndices(count: number, positions: readonly number[]): readonly number[] {
  if (positions.length === 1) {
    const position = positions[0]!;
    const index = position > 0 ? position - 1 : count + position;
    return index >= 0 && index < count ? [index] : [];
  }
  const indices: number[] = [];
  for (const position of positions) {
    const index = position > 0 ? position - 1 : count + position;
    if (index >= 0 && index < count) indices.push(index);
  }
  if (indices.length > 1) {
    indices.sort((left, right) => left - right);
    let distinct = 1;
    for (let at = 1; at < indices.length; at++) {
      if (indices[at] !== indices[distinct - 1]) indices[distinct++] = indices[at]!;
    }
    indices.length = distinct;
  }
  return indices;
}

function gcd(left: number, right: number): number {
  let a = Math.abs(left);
  let b = Math.abs(right);
  while (b !== 0) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a;
}

function isStrictlyAscending(values: readonly number[]): boolean {
  for (let index = 1; index < values.length; index++) {
    if (!(values[index]! > values[index - 1]!)) return false;
  }
  return true;
}

function weekdayMask(days: readonly number[] | undefined): number {
  let mask = 0;
  for (const day of days ?? []) {
    mask |= 1 << (day - 1);
  }
  return mask;
}

function includesIsoWeekday(mask: number, day: number): boolean {
  return mask === 0 || (mask & (1 << (day - 1))) !== 0;
}

function monthMask(months: readonly number[] | undefined): number {
  let mask = 0;
  for (const month of months ?? []) {
    mask |= 1 << month;
  }
  return mask;
}

function matchesNumericList(value: number, constraints: readonly number[], maxPositiveValue: number): boolean {
  for (let i = 0; i < constraints.length; i++) {
    const c = constraints[i]!;
    const target = c > 0 ? c : maxPositiveValue + c + 1;
    if (value === target) return true;
  }
  return false;
}

function gregorianMonthDayOfYearDay(
  isLeap: boolean,
  dayOfYear: number,
): {month: number; day: number; daysInMonth: number} {
  const cum = isLeap ? GREGORIAN_CUMULATIVE_DAYS_LEAP : GREGORIAN_CUMULATIVE_DAYS_COMMON;
  let month = Math.min(12, Math.floor((dayOfYear - 1) / 30) + 1);
  while (month < 12 && dayOfYear > cum[month]!) month++;
  while (month > 1 && dayOfYear <= cum[month - 1]!) month--;
  return {
    month,
    day: dayOfYear - cum[month - 1]!,
    daysInMonth: cum[month]! - cum[month - 1]!,
  };
}

/** Proleptic Gregorian civil date fields of an epoch day (inverse of gregorianEpochDay). */
function gregorianCivilOfEpochDay(epochDay: number): {
  year: number;
  month: number;
  day: number;
  dayOfYear: number;
  daysInMonth: number;
  daysInYear: number;
} {
  const shifted = epochDay + 719_468;
  const era = Math.floor(shifted / 146_097);
  const dayOfEra = shifted - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra - Math.floor(dayOfEra / 1_460) + Math.floor(dayOfEra / 36_524) - Math.floor(dayOfEra / 146_096)) / 365,
  );
  const marchDayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shiftedMonth = Math.floor((5 * marchDayOfYear + 2) / 153);
  const day = marchDayOfYear - Math.floor((153 * shiftedMonth + 2) / 5) + 1;
  const month = shiftedMonth + (shiftedMonth < 10 ? 3 : -9);
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const cum = isLeap ? GREGORIAN_CUMULATIVE_DAYS_LEAP : GREGORIAN_CUMULATIVE_DAYS_COMMON;
  const dayOfYear = cum[month - 1]! + day;
  const daysInMonth = month === 2 && isLeap ? 29 : GREGORIAN_MONTH_LENGTHS[month - 1]!;
  return {year, month, day, dayOfYear, daysInMonth, daysInYear: isLeap ? 366 : 365};
}

/** Week one contains day four. Its start may precede the beginning of the calendar year. */
function firstWeekOffset(firstDow: number, wkst: number): number {
  return 3 - ((firstDow + 3 - wkst + 7) % 7);
}

function isoWeekInfoOfEpochDay(epochDay: number): {week: number; lastWeek: number} {
  const dow = isoDayOfWeekOfEpochDay(epochDay);
  const thursdayDay = epochDay + (4 - dow);
  const {year} = gregorianYearMonthOfEpochDay(thursdayDay);
  const jan1Day = gregorianEpochDay(year, 1, 1);
  const jan1Dow = isoDayOfWeekOfEpochDay(jan1Day);
  const firstThursdayDay = jan1Day + ((4 - jan1Dow + 7) % 7);
  const week = Math.floor((thursdayDay - firstThursdayDay) / 7) + 1;
  const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lastWeek = jan1Dow === 4 || (isLeap && jan1Dow === 3) ? 53 : 52;
  return {week, lastWeek};
}

function floorDivBigInt(dividend: bigint, divisor: bigint): bigint {
  const quotient = dividend / divisor;
  const remainder = dividend % divisor;
  return remainder < 0n ? quotient - 1n : quotient;
}

function ceilDivBigInt(dividend: bigint, divisor: bigint): bigint {
  return -floorDivBigInt(-dividend, divisor);
}

/** First whole millisecond at (or, when strict, after) an instant. */
function firstMillisecondFrom(epochNanoseconds: bigint, strict: boolean): number {
  return Number(
    strict
      ? floorDivBigInt(epochNanoseconds, NS_PER_MILLISECOND) + 1n
      : ceilDivBigInt(epochNanoseconds, NS_PER_MILLISECOND),
  );
}

/** Last whole millisecond at (or, when strict, before) an instant. */
function lastMillisecondThrough(epochNanoseconds: bigint, strict: boolean): number {
  return Number(
    strict
      ? ceilDivBigInt(epochNanoseconds, NS_PER_MILLISECOND) - 1n
      : floorDivBigInt(epochNanoseconds, NS_PER_MILLISECOND),
  );
}

function isSafeTemporalEpochMilliseconds(value: number): boolean {
  return (
    Number.isSafeInteger(value) && value >= -TEMPORAL_MAX_EPOCH_MILLISECONDS && value <= TEMPORAL_MAX_EPOCH_MILLISECONDS
  );
}

/** Proleptic Gregorian day number where 1970-01-01 is zero. */
function gregorianEpochDay(year: number, month: number, day: number): number {
  const adjustedYear = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(adjustedYear / 400);
  const yearOfEra = adjustedYear - era * 400;
  const adjustedMonth = month + (month > 2 ? -3 : 9);
  const dayOfYear = Math.floor((153 * adjustedMonth + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

/** Proleptic Gregorian year and month of an epoch day (inverse of gregorianEpochDay). */
function gregorianYearMonthOfEpochDay(epochDay: number): {year: number; month: number} {
  const shifted = epochDay + 719_468;
  const era = Math.floor(shifted / 146_097);
  const dayOfEra = shifted - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra - Math.floor(dayOfEra / 1_460) + Math.floor(dayOfEra / 36_524) - Math.floor(dayOfEra / 146_096)) / 365,
  );
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shiftedMonth = Math.floor((5 * dayOfYear + 2) / 153);
  const month = shiftedMonth + (shiftedMonth < 10 ? 3 : -9);
  return {year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month};
}

function isoDayOfWeekOfEpochDay(epochDay: number): number {
  // 1970-01-01 was a Thursday (ISO day 4).
  return ((((epochDay + 3) % 7) + 7) % 7) + 1;
}

function addIsoDays(dayOfWeek: number, deltaDays: number): number {
  return ((dayOfWeek - 1 + (deltaDays % 7) + 7) % 7) + 1;
}

function extractWeekdayToken(token: string): Weekday | null {
  const m = token.toUpperCase().match(byDayWeekdaySuffixRegex);
  const weekday = m?.[1];
  if (!weekday || !allowedWeekdaysSet.has(weekday)) return null;
  return weekday as Weekday;
}

function parseByDayToken(token: string): {ord: number; weekday: Weekday} | null {
  const m = token.toUpperCase().match(byDayTokenRegex);
  if (!m) return null;
  const ord = m[1] ? parseInt(m[1], 10) : 0;
  const weekday = m[2];
  if (!weekday || !allowedWeekdaysSet.has(weekday)) return null;
  return {ord, weekday: weekday as Weekday};
}

/**
 * Shared options for all rule constructors.
 */
interface BaseOpts<TOutput extends TemporalZonedDateTimeInput = TemporalZonedDateTime> {
  /** Temporal implementation used to construct public occurrence values. */
  temporal?: TemporalImplementation<TOutput>;
  /** Time zone identifier as defined in RFC&nbsp;5545 §3.2.19. */
  tzid?: string;
  /** Safety cap for advancing outer recurrence periods. */
  maxIterations?: number;
  /** Safety cap for candidate datetimes evaluated inside recurrence periods. */
  maxCandidateEvaluations?: number;
  /** Include DTSTART as an occurrence even if it does not match the rule pattern. */
  includeDtstart?: boolean;
  /** Enforce RFC 5545 constraints strictly (defaults to false). */
  strict?: boolean;
  /** RSCALE per RFC 7529: calendar system for recurrence generation (e.g., GREGORIAN). */
  rscale?: string;
  /** SKIP behavior per RFC 7529: OMIT (default), BACKWARD, FORWARD (requires RSCALE). */
  skip?: 'OMIT' | 'BACKWARD' | 'FORWARD';
  /** Memoize the full occurrence list computed by all() (defaults to true). */
  cache?: boolean;
  /**
   * The rule has DATE values, as an all-day event does: toString() writes DTSTART, RDATE and
   * EXDATE with VALUE=DATE and UNTIL as a date. Set for a rule read from a DTSTART with
   * VALUE=DATE, and returned by options(). It takes effect when dtstart is the start of its
   * day in the rule's time zone, and does not change which occurrences the rule has.
   */
  allDay?: boolean;
}

export type TemporalZonedDateTime = TemporalSpec.ZonedDateTime;
export type TemporalPlainDate = TemporalSpec.PlainDate;

export interface TemporalZonedDateTimeInput {
  readonly timeZoneId: string;
  toString(): string;
}

export interface TemporalPlainDateInput {
  toString(): string;
}

/**
 * The subset of a Temporal namespace needed to construct public occurrence
 * values. Supplying an implementation makes output values and their inferred
 * TypeScript types come from that implementation.
 */
export interface TemporalImplementation<TOutput extends TemporalZonedDateTimeInput = TemporalZonedDateTime> {
  readonly ZonedDateTime: {
    from(value: string): TOutput;
  };
}

type PolyfillZonedDateTime = Temporal.ZonedDateTime;
export type RRuleTemporalIterator<TOutput extends TemporalZonedDateTimeInput = TemporalZonedDateTime> = (
  date: TOutput,
  i: number,
) => boolean;
type InternalRRuleTemporalIterator = (date: PolyfillZonedDateTime, i: number) => boolean;
export type DateFilter = Date | TemporalZonedDateTimeInput;

function isTemporalZonedDateTimeInput(value: unknown): value is TemporalZonedDateTimeInput {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as {timeZoneId?: unknown}).timeZoneId === 'string' &&
    typeof (value as {toString?: unknown}).toString === 'function'
  );
}

function zonedDateTimeEpochNanoseconds(value: TemporalZonedDateTimeInput): bigint | undefined {
  const epochNanoseconds = (value as TemporalZonedDateTimeInput & {readonly epochNanoseconds?: unknown})
    .epochNanoseconds;
  return typeof epochNanoseconds === 'bigint' ? epochNanoseconds : undefined;
}

function normalizeZonedDateTime(value: TemporalZonedDateTimeInput, label: string): PolyfillZonedDateTime {
  if (!isTemporalZonedDateTimeInput(value)) {
    throw new Error(`${label} must be a ZonedDateTime`);
  }
  // Values are immutable, so the implementation's own instances (including
  // every option of a rule being cloned) need no copy.
  if (value instanceof Temporal.ZonedDateTime) return value;

  try {
    const epochNanoseconds = zonedDateTimeEpochNanoseconds(value);
    if (epochNanoseconds !== undefined) {
      const calendarId = (value as TemporalZonedDateTimeInput & {readonly calendarId?: unknown}).calendarId;
      return new Temporal.ZonedDateTime(
        epochNanoseconds,
        value.timeZoneId,
        typeof calendarId === 'string' ? calendarId : 'iso8601',
      );
    }
    return Temporal.ZonedDateTime.from(value.toString());
  } catch {
    throw new Error(`${label} must be a ZonedDateTime`);
  }
}

function dateFilterEpochNanoseconds(value: DateFilter, label: string): bigint {
  if (value instanceof Date) {
    const epochMilliseconds = value.getTime();
    if (!Number.isFinite(epochMilliseconds)) {
      // Preserve Date's established invalid-value error rather than silently
      // turning it into an arbitrary instant.
      value.toISOString();
    }
    return BigInt(epochMilliseconds) * NS_PER_MILLISECOND;
  }

  if (!isTemporalZonedDateTimeInput(value)) {
    throw new Error(`${label} must be a ZonedDateTime`);
  }
  return zonedDateTimeEpochNanoseconds(value) ?? normalizeZonedDateTime(value, label).epochNanoseconds;
}

function normalizeZonedDateTimeList(
  values: TemporalZonedDateTimeInput[] | undefined,
  label: string,
): PolyfillZonedDateTime[] | undefined {
  if (!values?.length) return undefined;
  return values.map((value) => normalizeZonedDateTime(value, label));
}

/**
 * Manual rule definition following the recurrence rule parts defined in
 * RFC 5545 §3.3.10.
 */
interface ManualOptions<TOutput extends TemporalZonedDateTimeInput = TemporalZonedDateTime> extends BaseOpts<TOutput> {
  /** FREQ: recurrence frequency */
  freq: Freq;
  /** INTERVAL between each occurrence of {@link freq} */
  interval?: number;
  /** COUNT: total number of occurrences */
  count?: number;
  /** UNTIL: last possible occurrence */
  until?: TemporalZonedDateTimeInput;
  /** BYHOUR: hours to include (0-23) */
  byHour?: number[];
  /** BYMINUTE: minutes to include (0-59) */
  byMinute?: number[];
  /** BYSECOND: seconds to include (0-59) */
  bySecond?: number[];
  /** BYDAY: list of weekdays e.g. ["MO","WE","FR"] */
  byDay?: string[];
  /** BYMONTH: months of the year (1-12). With RSCALE (RFC 7529) may contain values like "5L". */
  byMonth?: Array<number | string>;
  /** BYMONTHDAY: days of the month (1..31 or negative from end) */
  byMonthDay?: number[];
  /** BYYEARDAY: days of the year (1..366 or negative from end) */
  byYearDay?: number[];
  /** BYWEEKNO: ISO week numbers (1..53 or negative from end) */
  byWeekNo?: number[];
  /** BYSETPOS: select n-th occurrence(s) after other filters */
  bySetPos?: number[];
  /** WKST: weekday on which the week starts ("MO".."SU") */
  wkst?: string;
  /** RDATE: additional dates to include */
  rDate?: TemporalZonedDateTimeInput[];
  /** EXDATE: exception dates to exclude */
  exDate?: TemporalZonedDateTimeInput[];
  /** DTSTART: first occurrence */
  dtstart: TemporalZonedDateTimeInput;
}

interface IcsOptions<TOutput extends TemporalZonedDateTimeInput = TemporalZonedDateTime> extends BaseOpts<TOutput> {
  rruleString: string; // full "DTSTART...\nRRULE..." snippet or bare RRULE/FREQ pattern
  dtstart?: TemporalZonedDateTimeInput; // optional separate DTSTART when rruleString lacks one
  /** COUNT: total number of occurrences, used when missing from rruleString */
  count?: number;
  /** UNTIL: last possible occurrence, used when missing from rruleString */
  until?: TemporalZonedDateTimeInput;
  /** RDATE: additional dates to include */
  rDate?: TemporalZonedDateTimeInput[];
  /** EXDATE: exception dates to exclude */
  exDate?: TemporalZonedDateTimeInput[];
}

type ManualOpts = Omit<ManualOptions<TemporalZonedDateTimeInput>, 'dtstart' | 'until' | 'rDate' | 'exDate'> & {
  dtstart: PolyfillZonedDateTime;
  until?: PolyfillZonedDateTime;
  rDate?: PolyfillZonedDateTime[];
  exDate?: PolyfillZonedDateTime[];
};

export type RRuleOptions<TOutput extends TemporalZonedDateTimeInput = TemporalZonedDateTime> =
  | ManualOptions<TOutput>
  | IcsOptions<TOutput>;
export type RRuleResolvedOptions<TOutput extends TemporalZonedDateTimeInput = TemporalZonedDateTime> = Omit<
  ManualOptions<TOutput>,
  'dtstart' | 'until' | 'rDate' | 'exDate'
> & {
  dtstart: TOutput;
  until?: TOutput;
  rDate?: TOutput[];
  exDate?: TOutput[];
};

function isIcsOpts<TOutput extends TemporalZonedDateTimeInput>(
  opts: RRuleOptions<TOutput>,
): opts is IcsOptions<TOutput> {
  return typeof (opts as IcsOptions<TOutput>).rruleString === 'string';
}

/** Preserve the first representation of an instant, even when equal dates use different zones. */
function sortedUniqueDates(dates: Temporal.ZonedDateTime[]): Temporal.ZonedDateTime[] {
  let previous: bigint | undefined;
  let distinct: Temporal.ZonedDateTime[] | undefined;
  for (let i = 0; i < dates.length; i++) {
    const date = dates[i]!;
    const epoch = date.epochNanoseconds;
    if (previous !== undefined && epoch < previous) {
      const byEpoch = new Map<bigint, Temporal.ZonedDateTime>();
      for (const value of dates) {
        const key = value.epochNanoseconds;
        if (!byEpoch.has(key)) byEpoch.set(key, value);
      }
      return [...byEpoch.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((key) => byEpoch.get(key)!);
    }
    if (epoch === previous) distinct ??= dates.slice(0, i);
    else distinct?.push(date);
    previous = epoch;
  }
  return distinct ?? dates;
}

function mergeDateLists(
  parsedDates?: PolyfillZonedDateTime[],
  suppliedDates?: TemporalZonedDateTimeInput[],
): PolyfillZonedDateTime[] | undefined {
  const merged = [...(parsedDates ?? []), ...(normalizeZonedDateTimeList(suppliedDates, 'Manual date') ?? [])];
  return merged.length > 0 ? merged : undefined;
}

/**
 * Unfold lines according to RFC 5545 specification.
 * Lines can be folded by inserting CRLF followed by a single linear white-space character.
 * This function removes such folding by removing CRLF and the immediately following space/tab.
 */
function unfoldLine(foldedLine: string): string {
  // Remove CRLF followed by a single space or tab
  return foldedLine.replace(/\r?\n[ \t]/g, '');
}

/**
 * Parse a single ICS date-time string into a Temporal.ZonedDateTime
 */
function parseIcsDateTime(dateStr: string, tzid: string, valueType?: string): Temporal.ZonedDateTime {
  const isDate = valueType === 'DATE' || !dateStr.includes('T');
  const isoDate = `${dateStr.slice(0, 4)}-${dateStr.slice(4, 6)}-${dateStr.slice(6, 8)}`;

  if (isDate) {
    return Temporal.PlainDate.from(isoDate).toZonedDateTime({timeZone: tzid});
  }

  if (dateStr.endsWith('Z')) {
    const iso = `${isoDate}T${dateStr.slice(9, 15)}Z`;
    return Temporal.Instant.from(iso).toZonedDateTimeISO(tzid || 'UTC');
  } else {
    const iso = `${isoDate}T${dateStr.slice(9)}`;
    return Temporal.PlainDateTime.from(iso).toZonedDateTime(tzid);
  }
}

/**
 * Parse date values from EXDATE or RDATE lines, and note the instants of those written as
 * date-times in `dateTimes`.
 */
function parseDateLines(lines: string[], linePrefix: 'EXDATE' | 'RDATE', defaultTzid: string, dateTimes: Set<bigint>) {
  const dates: Temporal.ZonedDateTime[] = [];

  for (const line of lines) {
    const parsed = parseIcsDatePropertyLine(line, linePrefix);
    if (!parsed) continue;

    const timezone = parsed.tzid || defaultTzid;
    for (const dateValue of parsed.value.split(',')) {
      const date = parseIcsDateTime(dateValue, timezone, parsed.valueType);
      // The same test parseIcsDateTime() reads a DATE by
      if (parsed.valueType !== 'DATE' && dateValue.includes('T')) dateTimes.add(date.epochNanoseconds);
      dates.push(date);
    }
  }
  return dates;
}

function parseIcsDatePropertyLine(
  line: string,
  propertyName: 'DTSTART' | 'EXDATE' | 'RDATE',
): {valueType?: string; tzid?: string; value: string} | null {
  const colonIndex = line.indexOf(':');
  if (colonIndex === -1) return null;

  const head = line.slice(0, colonIndex);
  const value = line.slice(colonIndex + 1);
  const [name, ...params] = head.split(';');
  if (name?.toUpperCase() !== propertyName) return null;

  let valueType: string | undefined;
  let tzid: string | undefined;
  for (const param of params) {
    const equalsIndex = param.indexOf('=');
    if (equalsIndex === -1) continue;

    const paramName = param.slice(0, equalsIndex).toUpperCase();
    const rawValue = param.slice(equalsIndex + 1);
    const paramValue = rawValue.startsWith('"') && rawValue.endsWith('"') ? rawValue.slice(1, -1) : rawValue;
    if (paramName === 'VALUE') {
      valueType = paramValue.toUpperCase();
    } else if (paramName === 'TZID') {
      tzid = paramValue;
    }
  }

  return {valueType, tzid, value};
}

function parseIntegerToken(token: string, label: string, strict: boolean): number {
  const trimmed = token.trim();
  if (strict && !/^[+-]?\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${label} value: ${token}`);
  }
  return parseInt(trimmed, 10);
}

function parseNumberArray(val: string, sort = false, strict = false, label = 'number'): number[] {
  const arr = val.split(',').map((n) => parseIntegerToken(n, label, strict));
  if (sort) {
    return arr.sort((a, b) => a - b);
  }
  return arr;
}

/**
 * Parse BYMONTH values, supporting RFC 7529 leap-month tokens with an "L" suffix (e.g., "5L").
 * Returns a heterogeneous array keeping those tokens and month codes (e.g., "M05").
 */
function parseByMonthArray(val: string, strict = false): Array<number | string> {
  return val.split(',').map((tok) => {
    const t = tok.trim();
    if (/^\d+L$/i.test(t)) return t.toUpperCase();
    const n = parseIntegerToken(t, 'BYMONTH', strict);
    return /^M\d{2}L?$/i.test(t) ? t : n;
  });
}

/**
 * Parse either a full ICS snippet or an RRULE line into ManualOpts, and say
 * whether its DTSTART is a DATE value, which makes the rule an all-day one,
 * and which RDATE and EXDATE values were written as date-times.
 *
 * @param input - String containing a `DTSTART` line followed by `RRULE` and
 *   optional `EXDATE`/`RDATE` lines. Can also be just an `RRULE:` line or
 *   recurrence pattern without DTSTART (dtstart must be provided separately).
 * @param targetTimezone - Optional IANA time zone identifier used when the
 *   `DTSTART` line omits `TZID`. Floating times are interpreted in this zone
 *   and the resulting `tzid` field in the returned options will be set to this
 *   value. If `DTSTART` already specifies a `TZID` this parameter is ignored.
 * @param dtstart - Optional DTSTART to use when input doesn't contain one.
 *
 * Examples:
 * ```ts
 * parseRRuleString(
 *   `DTSTART:20240101T090000\nRRULE:FREQ=DAILY`,
 *   'America/New_York'
 * );
 * // => opts.tzid === 'America/New_York'
 *
 * parseRRuleString(
 *   `DTSTART;TZID=Europe/Paris:20240101T090000\nRRULE:FREQ=DAILY`
 * );
 * // => opts.tzid === 'Europe/Paris' (targetTimezone ignored)
 *
 * parseRRuleString(
 *   `FREQ=DAILY;COUNT=5`,
 *   'UTC',
 *   Temporal.ZonedDateTime.from('2025-01-01T09:00:00[UTC]')
 * );
 * // => opts.dtstart from parameter
 * ```
 */
function parseRRuleString(
  input: string,
  targetTimezone?: string,
  dtstart?: TemporalZonedDateTimeInput,
  strict = false,
): {opts: ManualOpts; dtstartIsDate: boolean; dateTimes: Set<bigint>} {
  // Unfold the input according to RFC 5545 specification
  const unfoldedInput = unfoldLine(input).trim();

  let parsedDtstart: Temporal.ZonedDateTime | undefined;
  let tzid: string | undefined = targetTimezone;
  let dtstartValueType: 'DATE' | 'DATE-TIME' = 'DATE-TIME';
  let dtstartHasTzid = false;
  let dtstartIsUtc = false;
  let rruleLine: string;
  let exDate: Temporal.ZonedDateTime[] = [];
  let rDate: Temporal.ZonedDateTime[] = [];
  const dateTimes = new Set<bigint>();

  if (/^DTSTART/im.test(unfoldedInput)) {
    // ICS snippet: split DTSTART, RRULE, EXDATE, and RDATE
    const lines = unfoldedInput.split(/\s+/);
    const dtLine = lines.find((line) => line.match(/^DTSTART/i))!;
    const rrLine = lines.find((line) => line.match(/^RRULE:/i));
    const exLines = lines.filter((line) => line.match(/^EXDATE/i));
    const rLines = lines.filter((line) => line.match(/^RDATE/i));

    const parsedDtLine = parseIcsDatePropertyLine(dtLine, 'DTSTART');
    if (!parsedDtLine) throw new Error('Invalid DTSTART in ICS snippet');

    const {valueType, tzid: dtTzid, value: dtValue} = parsedDtLine;
    const normalizedValueType = (valueType || (dtValue?.includes('T') ? 'DATE-TIME' : 'DATE')).toUpperCase();
    dtstartValueType = normalizedValueType === 'DATE' ? 'DATE' : 'DATE-TIME';
    dtstartHasTzid = Boolean(dtTzid);
    dtstartIsUtc = Boolean(dtValue?.endsWith('Z'));
    const effectiveTzid = dtTzid ?? targetTimezone ?? tzid ?? 'UTC';
    parsedDtstart = parseIcsDateTime(dtValue, effectiveTzid, dtstartValueType);
    tzid = dtTzid ?? parsedDtstart.timeZoneId ?? targetTimezone ?? tzid ?? 'UTC';

    rruleLine = rrLine!;

    exDate = parseDateLines(exLines, 'EXDATE', tzid ?? 'UTC', dateTimes);
    rDate = parseDateLines(rLines, 'RDATE', tzid ?? 'UTC', dateTimes);
  } else {
    // Just RRULE or FREQ pattern - use provided dtstart
    parsedDtstart = dtstart ? normalizeZonedDateTime(dtstart, 'dtstart') : undefined;
    rruleLine = unfoldedInput;
    if (parsedDtstart) {
      tzid = parsedDtstart.timeZoneId;
      dtstartValueType = 'DATE-TIME';
      dtstartHasTzid = true;
      dtstartIsUtc = parsedDtstart.timeZoneId === 'UTC';
    }
  }

  // Parse RRULE
  const parts = rruleLine ? rruleLine.replace(/^RRULE:/i, '').split(';') : [];
  const opts = {
    dtstart: parsedDtstart,
    tzid,
    exDate: exDate.length > 0 ? exDate : undefined,
    rDate: rDate.length > 0 ? rDate : undefined,
  } as ManualOpts;
  let pendingSkip: ('OMIT' | 'BACKWARD' | 'FORWARD') | undefined;
  for (const part of parts) {
    const [key, val] = part.split('=');
    if (!key) continue;
    switch (key.toUpperCase()) {
      case 'RSCALE':
        if (val) {
          opts.rscale = val.toUpperCase();
          if (pendingSkip && !opts.skip) {
            opts.skip = pendingSkip;
            pendingSkip = undefined;
          }
        }
        break;
      case 'SKIP': {
        const v = (val || '').toUpperCase();
        if (!['OMIT', 'BACKWARD', 'FORWARD'].includes(v)) {
          throw new Error(`Invalid SKIP value: ${val}`);
        }
        if (opts.rscale) {
          opts.skip = v as 'OMIT' | 'BACKWARD' | 'FORWARD';
        } else {
          pendingSkip = v as 'OMIT' | 'BACKWARD' | 'FORWARD';
        }
        break;
      }
      case 'FREQ':
        opts.freq = val!.toUpperCase() as Freq;
        break;
      case 'INTERVAL':
        opts.interval = parseIntegerToken(val!, 'INTERVAL', strict);
        break;
      case 'COUNT':
        // toString() used to write an unbounded `count: Infinity` as COUNT=Infinity,
        // so a stored rule keeps reading it as no COUNT outside strict mode.
        if (!strict && /^\+?infinity$/i.test(val!.trim())) break;
        opts.count = parseIntegerToken(val!, 'COUNT', strict);
        break;
      case 'UNTIL': {
        const untilHasTime = val!.includes('T');
        if (dtstartValueType === 'DATE') {
          if (untilHasTime) {
            throw new Error('UNTIL rule part MUST have the same value type as DTSTART');
          }
          opts.until = parseIcsDateTime(val!, tzid || 'UTC', 'DATE');
          break;
        }

        if (!untilHasTime) {
          if (strict) {
            throw new Error('UNTIL rule part MUST have the same value type as DTSTART');
          }

          // Compatibility fallback: some producers emit DATE UNTIL with DATE-TIME DTSTART.
          // Treat this as an inclusive end-of-day bound in DTSTART's zone.
          const localEndOfDay = parseIcsDateTime(val!, tzid || 'UTC', 'DATE').with({
            hour: 23,
            minute: 59,
            second: 59,
            millisecond: 0,
            microsecond: 0,
            nanosecond: 0,
          });
          const requiresUtc = dtstartHasTzid || dtstartIsUtc;
          opts.until = requiresUtc ? localEndOfDay.withTimeZone('UTC') : localEndOfDay;
          break;
        }

        const requiresUtc = dtstartHasTzid || dtstartIsUtc;
        if (requiresUtc && !val!.endsWith('Z')) {
          throw new Error('UNTIL rule part MUST always be specified as a date with UTC time');
        }
        opts.until = parseIcsDateTime(val!, tzid || 'UTC', 'DATE-TIME');
        break;
      }
      case 'BYHOUR':
        opts.byHour = parseNumberArray(val!, true, strict, 'BYHOUR');
        break;
      case 'BYMINUTE':
        opts.byMinute = parseNumberArray(val!, true, strict, 'BYMINUTE');
        break;
      case 'BYSECOND':
        opts.bySecond = parseNumberArray(val!, true, strict, 'BYSECOND');
        break;
      case 'BYDAY':
        opts.byDay = val!.split(',').map((token) => token.toUpperCase()); // e.g. ["MO","2FR","-1SU"]
        break;
      case 'BYMONTH':
        opts.byMonth = parseByMonthArray(val!, strict);
        break;
      case 'BYMONTHDAY':
        opts.byMonthDay = parseNumberArray(val!, false, strict, 'BYMONTHDAY');
        break;
      case 'BYYEARDAY':
        opts.byYearDay = parseNumberArray(val!, false, strict, 'BYYEARDAY');
        break;
      case 'BYWEEKNO':
        opts.byWeekNo = parseNumberArray(val!, false, strict, 'BYWEEKNO');
        break;
      case 'BYSETPOS':
        opts.bySetPos = parseNumberArray(val!, false, strict, 'BYSETPOS');
        break;
      case 'WKST':
        opts.wkst = val?.toUpperCase();
        break;
    }
  }

  if (pendingSkip && !opts.rscale) {
    throw new Error('SKIP MUST NOT be present unless RSCALE is present');
  }
  if (pendingSkip && opts.rscale && !opts.skip) {
    opts.skip = pendingSkip;
  }

  return {opts, dtstartIsDate: dtstartValueType === 'DATE', dateTimes};
}

export class RRuleTemporal<TOutput extends TemporalZonedDateTimeInput = TemporalZonedDateTime> {
  private readonly tzid: string;
  private readonly originalDtstart: Temporal.ZonedDateTime;
  /** An omitted calendar selects ISO in the Temporal.ZonedDateTime constructor. */
  private readonly epochCalendarId?: string;
  /**
   * The instants of RDATE and EXDATE values that an all-day rule read as date-times. toString()
   * keeps them so, also when they are the start of a day.
   */
  private readDateTimes?: Set<bigint>;
  private originalPlainDtstart?: Temporal.PlainDateTime;
  private readonly opts: ManualOpts;
  private readonly outputTemporal?: TemporalImplementation<TOutput>;
  private readonly maxIterations: number;
  private readonly maxCandidateEvaluations: number;
  private readonly includeDtstart: boolean;
  private readonly parsedByDayTokens?: Array<{ord: number; weekday: Weekday; isoDay: number}>;
  private readonly simpleByDayIsoDays?: number[];
  private readonly allByDayIsoDays?: number[];
  private readonly simpleByDayMask: number;
  private readonly allByDayMask: number;
  private readonly hasOrdinalByDay: boolean;
  private readonly canUseEpochMillisecondsPrecisionFlag: boolean;
  private timeSlotsCache?: TimeSlots;
  private gregorianMonthDayPatterns?: number[][];
  private gregorianPeriodPatterns?: Array<GregorianPeriodPattern | undefined>;
  private readonly numericByMonths?: number[];
  private readonly numericByMonthMask: number;
  private exDateEpochNs?: Set<bigint>;
  private sortedRDatesCache?: Temporal.ZonedDateTime[];
  private allResultCache?: Temporal.ZonedDateTime[];
  private publicAllResultCache?: TOutput[];
  private outputConstructorFastPathAvailable?: boolean;
  private zoneResolver?: ZoneOffsetResolver;
  private emitAnchorZdt?: Temporal.ZonedDateTime;
  private emitAnchorEpochMs?: number;
  private originalDtstartEpochMsCache?: number;
  private numericQueryPlanCache: NumericQueryPlan | null | undefined;
  private periodQueryPlanCache: PeriodQueryPlan | null | undefined;
  private dtstartIsOccurrenceCache?: boolean;
  private yearlyDaysNeverMatchCache?: boolean;
  private static readonly rscaleCalendarSupport: Record<string, boolean> = {};
  private static readonly rscaleYearCache = new Map<string, RscaleYear>();
  private static readonly rscaleMonthCodes = new Map<string, readonly string[]>();

  /**
   * Normalize a ZonedDateTime to the polyfill implementation.
   * This prevents type mismatches when mixing native and polyfill Temporal objects.
   */
  private static normalizeToPolyfill(zdt: TemporalZonedDateTimeInput): Temporal.ZonedDateTime {
    return normalizeZonedDateTime(zdt, 'Date');
  }

  private toPublicDate(date: PolyfillZonedDateTime | null): TOutput | null {
    if (!date) return null;

    const outputConstructor = this.outputTemporal?.ZonedDateTime;
    if (!outputConstructor || (outputConstructor as unknown) === Temporal.ZonedDateTime) {
      return date as unknown as TOutput;
    }

    return this.constructPublicDate(date.epochNanoseconds, date.timeZoneId, date.calendarId, date);
  }

  private constructPublicDate(
    epochNanoseconds: bigint,
    timeZone: string,
    calendar: string,
    date?: PolyfillZonedDateTime,
  ): TOutput {
    const outputConstructor = this.outputTemporal!.ZonedDateTime;
    if (this.outputConstructorFastPathAvailable !== false) {
      try {
        const Constructable = outputConstructor as unknown as new (
          epochNanoseconds: bigint,
          timeZone: string,
          calendar: string,
        ) => TOutput;
        const value = new Constructable(epochNanoseconds, timeZone, calendar);
        this.outputConstructorFastPathAvailable = true;
        return value;
      } catch {
        // Only from(string) is required. A constructor can reject an individual value.
        this.outputConstructorFastPathAvailable = false;
      }
    }
    return outputConstructor.from(
      (date ?? new Temporal.ZonedDateTime(epochNanoseconds, timeZone, calendar)).toString(),
    );
  }

  private toPublicDates(dates: PolyfillZonedDateTime[]): TOutput[] {
    const outputConstructor = this.outputTemporal?.ZonedDateTime;
    if (!outputConstructor || (outputConstructor as unknown) === Temporal.ZonedDateTime) {
      return dates as unknown as TOutput[];
    }
    return dates.map((date) => this.toPublicDate(date)!);
  }

  constructor(params: RRuleOptions<TOutput>) {
    this.outputTemporal = params.temporal;
    let manual: ManualOpts;
    if (isIcsOpts(params)) {
      // Allow dtstart to be passed separately when rruleString doesn't contain DTSTART
      const {
        opts: parsed,
        dtstartIsDate,
        dateTimes,
      } = parseRRuleString(params.rruleString, params.tzid, params.dtstart, params.strict ?? false);
      if (dtstartIsDate && dateTimes.size > 0) this.readDateTimes = dateTimes;
      // A DTSTART with a DATE value makes an all-day rule, unless the caller says otherwise
      const allDay = params.allDay ?? (dtstartIsDate ? true : undefined);

      // If no dtstart was found in the string or provided as parameter, throw error
      if (!parsed.dtstart) {
        throw new Error('dtstart is required - provide it either in rruleString or as a separate parameter');
      }

      const dtstart = RRuleTemporal.normalizeToPolyfill(parsed.dtstart);
      this.tzid = parsed.tzid ?? params.tzid ?? 'UTC';
      this.originalDtstart = dtstart;
      // Important: do NOT carry `rruleString` into internal opts. If present,
      // `between()` spreads opts and constructs a new RRuleTemporal; leaking
      // `rruleString` would trigger the ICS parsing branch again and override
      // the temporary dtstart/until alignment, leading to excessive iteration.
      manual = {
        ...parsed,
        dtstart,
        rDate: mergeDateLists(parsed.rDate, params.rDate),
        exDate: mergeDateLists(parsed.exDate, params.exDate),
        // Allow explicit COUNT/UNTIL overrides when omitted from the RRULE string
        count: params.count ?? parsed.count,
        until: params.until ? RRuleTemporal.normalizeToPolyfill(params.until) : parsed.until,
        strict: params.strict,
        maxIterations: params.maxIterations,
        maxCandidateEvaluations: params.maxCandidateEvaluations,
        includeDtstart: params.includeDtstart,
        cache: params.cache,
        temporal: params.temporal,
        tzid: this.tzid,
        ...(allDay === undefined ? {} : {allDay}),
      } as ManualOpts;
    } else {
      const dtstart = normalizeZonedDateTime(params.dtstart, 'Manual dtstart');
      manual = {
        ...params,
        dtstart,
        until: params.until ? normalizeZonedDateTime(params.until, 'Manual until') : undefined,
        rDate: normalizeZonedDateTimeList(params.rDate, 'Manual rDate'),
        exDate: normalizeZonedDateTimeList(params.exDate, 'Manual exDate'),
      };
      manual.tzid = manual.tzid || dtstart.timeZoneId;
      this.tzid = manual.tzid;
      this.originalDtstart = dtstart;
    }
    const calendarId = this.originalDtstart.calendarId;
    this.epochCalendarId = calendarId === 'iso8601' ? undefined : calendarId;
    if (!manual.freq) throw new Error('RRULE must include FREQ');
    manual.interval = manual.interval ?? 1;
    // Negated to also reject NaN, as `NaN <= 0` is false
    if (!(manual.interval > 0)) {
      throw new Error('Cannot create RRule: interval must be greater than 0');
    }
    // A fractional or infinite interval passes the check above and then fails in date arithmetic
    if (!Number.isInteger(Number(manual.interval))) {
      throw new Error('Cannot create RRule: interval must be an integer');
    }
    // A null count means no COUNT, as a null interval means the default
    if ((manual.count as number | null | undefined) === null) manual.count = undefined;
    // Coerced to also reject a string like 'abc', which Number.isNaN() alone lets through
    if (manual.count !== undefined && Number.isNaN(Number(manual.count))) {
      throw new Error('Cannot create RRule: count must be a number');
    }
    this.opts = this.sanitizeOpts(manual);
    this.maxIterations = manual.maxIterations ?? 10000;
    this.maxCandidateEvaluations = manual.maxCandidateEvaluations ?? 1_000_000;
    if (!Number.isSafeInteger(this.maxCandidateEvaluations) || this.maxCandidateEvaluations <= 0) {
      throw new Error('maxCandidateEvaluations must be a positive safe integer');
    }
    this.includeDtstart = manual.includeDtstart ?? false; // Default to RFC 5545 compliant behavior
    if (this.opts.byDay?.length) {
      this.parsedByDayTokens = this.buildParsedByDayTokens(this.opts.byDay);
      this.simpleByDayIsoDays = this.buildByDayIsoDays(this.parsedByDayTokens, false);
      this.allByDayIsoDays = this.buildByDayIsoDays(this.parsedByDayTokens, true);
      this.simpleByDayMask = weekdayMask(this.simpleByDayIsoDays);
      this.allByDayMask = weekdayMask(this.allByDayIsoDays);
      this.hasOrdinalByDay = this.parsedByDayTokens?.some((token) => token.ord !== 0) ?? false;
    } else {
      this.simpleByDayMask = 0;
      this.allByDayMask = 0;
      this.hasOrdinalByDay = false;
    }
    this.canUseEpochMillisecondsPrecisionFlag =
      this.originalDtstart.microsecond === 0 &&
      this.originalDtstart.nanosecond === 0 &&
      (!this.opts.until || (this.opts.until.microsecond === 0 && this.opts.until.nanosecond === 0));
    if (this.opts.byMonth?.length) {
      this.numericByMonths = this.opts.byMonth.filter((value): value is number => typeof value === 'number');
      this.numericByMonthMask = monthMask(this.numericByMonths);
    } else {
      this.numericByMonthMask = 0;
    }
  }

  private buildParsedByDayTokens(byDay?: string[]) {
    if (!byDay?.length) return undefined;

    const tokens = byDay
      .map((tok) => {
        const parsed = parseByDayToken(tok);
        if (!parsed) return null;
        return {
          ord: parsed.ord,
          weekday: parsed.weekday,
          isoDay: weekdayToIsoDay[parsed.weekday],
        };
      })
      .filter((token): token is {ord: number; weekday: Weekday; isoDay: number} => token !== null);

    return tokens.length > 0 ? tokens : undefined;
  }

  private buildByDayIsoDays(
    tokens: Array<{ord: number; weekday: Weekday; isoDay: number}> | undefined,
    includeOrdinals: boolean,
  ) {
    if (!tokens?.length) return undefined;

    const isoDays = tokens.filter((token) => includeOrdinals || token.ord === 0).map((token) => token.isoDay);

    if (!isoDays.length) return undefined;

    return [...new Set(isoDays)].sort((a, b) => a - b);
  }

  private sanitizeNumericArray(
    arr: number[] | undefined,
    min: number,
    max: number,
    allowZero = false,
    sort = false,
  ): number[] | undefined {
    if (!arr) return undefined;
    const sanitized: number[] = [];
    const seen = new Set<number>();
    for (const value of arr) {
      if (Number.isInteger(value) && value >= min && value <= max && (allowZero || value !== 0) && !seen.has(value)) {
        seen.add(value);
        sanitized.push(value);
      }
    }
    if (sanitized.length === 0) return undefined;
    return sort ? sanitized.sort((a, b) => a - b) : sanitized;
  }

  private sanitizeByDay(byDay?: string[]) {
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const day of byDay ?? []) {
      if (!day || typeof day !== 'string') continue;
      const token = day.toUpperCase();
      const parsed = parseByDayToken(token);
      if (!parsed) {
        throw new Error(`Invalid BYDAY value: ${day}`);
      }
      if (parsed.ord === 0 && /^[+-]?\d/.test(token)) {
        throw new Error(`Invalid BYDAY value: ${day}`);
      }
      if (!seen.has(token)) {
        seen.add(token);
        normalized.push(token);
      }
    }
    return normalized.length > 0 ? normalized : undefined;
  }

  private enforceStrictRfc(opts: ManualOpts) {
    if (!opts.strict) return;

    const freq = opts.freq;
    if (opts.count !== undefined && opts.until !== undefined) {
      throw new Error('COUNT and UNTIL MUST NOT occur in the same recurrence rule');
    }
    if (opts.byWeekNo && freq !== 'YEARLY') {
      throw new Error('BYWEEKNO MUST NOT be used unless FREQ=YEARLY');
    }
    if (opts.byYearDay && ['DAILY', 'WEEKLY', 'MONTHLY'].includes(freq)) {
      throw new Error('BYYEARDAY MUST NOT be used when FREQ is DAILY, WEEKLY, or MONTHLY');
    }
    if (opts.byMonthDay && freq === 'WEEKLY') {
      throw new Error('BYMONTHDAY MUST NOT be used when FREQ is WEEKLY');
    }

    const hasNumericByDay = (opts.byDay ?? []).some((day) => /^[+-]?\d/.test(day));
    if (hasNumericByDay && !['MONTHLY', 'YEARLY'].includes(freq)) {
      throw new Error('BYDAY with numeric value MUST NOT be used unless FREQ is MONTHLY or YEARLY');
    }
    if (hasNumericByDay && freq === 'YEARLY' && opts.byWeekNo) {
      throw new Error('BYDAY with numeric value MUST NOT be used with FREQ=YEARLY when BYWEEKNO is present');
    }

    const hasOtherBy = Boolean(
      opts.byDay ||
      opts.byMonth ||
      opts.byMonthDay ||
      opts.byYearDay ||
      opts.byWeekNo ||
      opts.byHour ||
      opts.byMinute ||
      opts.bySecond,
    );
    if (opts.bySetPos && !hasOtherBy) {
      throw new Error('BYSETPOS MUST be used with another BYxxx rule part');
    }
  }

  private sanitizeOpts(opts: ManualOpts): ManualOpts {
    if (!allowedFreqSet.has(opts.freq)) {
      throw new Error(`Invalid FREQ value: ${opts.freq}`);
    }
    opts.rscale = opts.rscale?.toUpperCase();
    opts.byDay = this.sanitizeByDay(opts.byDay);
    if (opts.wkst) {
      const wkst = opts.wkst.toUpperCase();
      if (!allowedWeekdaysSet.has(wkst)) {
        throw new Error(`Invalid WKST value: ${opts.wkst}`);
      }
      opts.wkst = wkst;
    }
    // BYMONTH can include strings (e.g., "5L") under RFC 7529; keep tokens as-is.
    if (opts.byMonth) {
      // Split into numeric and string tokens; a numeric month must be one of the RSCALE calendar's (Coptic has 13)
      const numeric = opts.byMonth.filter((v): v is number => typeof v === 'number');
      const stringy = opts.byMonth
        .filter((v): v is string => typeof v === 'string')
        .map((value) => value.toUpperCase());
      const lastMonth = (opts.rscale && rscaleCalendars.get(opts.rscale)?.months) || 12;
      const sanitizedNum = this.sanitizeNumericArray(numeric, 1, lastMonth, false, false) ?? [];
      const merged = [...new Set<number | string>([...sanitizedNum, ...stringy])];
      opts.byMonth = merged.length > 0 ? merged : undefined;
    }
    // Default SKIP per RFC 7529 only when RSCALE present
    if (opts.rscale && !opts.skip) {
      opts.skip = 'OMIT';
    }
    opts.byMonthDay = this.sanitizeNumericArray(opts.byMonthDay, -31, 31, false, false);
    opts.byYearDay = this.sanitizeNumericArray(opts.byYearDay, -366, 366, false, false);
    opts.byWeekNo = this.sanitizeNumericArray(opts.byWeekNo, -53, 53, false, false);
    opts.byHour = this.sanitizeNumericArray(opts.byHour, 0, 23, true, true);
    opts.byMinute = this.sanitizeNumericArray(opts.byMinute, 0, 59, true, true);
    opts.bySecond = this.sanitizeNumericArray(opts.bySecond, 0, 59, true, true);
    if (opts.bySetPos) {
      if (opts.bySetPos.some((p) => p === 0)) {
        throw new Error('bySetPos may not contain 0');
      }
      opts.bySetPos = this.sanitizeNumericArray(opts.bySetPos, -Infinity, Infinity, false, false);
    }
    this.enforceStrictRfc(opts);
    return opts;
  }

  private rawAdvance(zdt: Temporal.ZonedDateTime): Temporal.ZonedDateTime {
    const {freq, interval} = this.opts;
    switch (freq) {
      case 'DAILY':
        return zdt.add({days: interval});
      case 'WEEKLY':
        return zdt.add({weeks: interval});
      case 'MONTHLY':
        return zdt.add({months: interval});
      case 'YEARLY':
        return zdt.add({years: interval});
      case 'HOURLY': {
        const originalHour = zdt.hour;
        let next = zdt.add({hours: interval});
        // Handle DST fallback case: if the hour didn't advance as expected,
        // add the interval again to skip over the repeated hour
        if (next.hour === originalHour && interval === 1) {
          next = next.add({hours: interval});
        }
        return next;
      }
      case 'MINUTELY':
        return zdt.add({minutes: interval});
      case 'SECONDLY':
        return zdt.add({seconds: interval});
      default:
        throw new Error(`Unsupported FREQ: ${freq}`);
    }
  }

  /**  Expand one base ZonedDateTime into all BYHOUR × BYMINUTE × BYSECOND
   *  combinations, keeping chronological order. If the options are not
   *  present the original date is returned unchanged.
   */
  private expandByTime(base: Temporal.ZonedDateTime): Temporal.ZonedDateTime[] {
    if (!this.opts.byHour && !this.opts.byMinute && !this.opts.bySecond) {
      return [base];
    }

    const hours = this.opts.byHour ?? [base.hour];
    const minutes = this.opts.byMinute ?? [base.minute];
    const seconds = this.opts.bySecond ?? [base.second];

    if (hours.length === 1 && minutes.length === 1 && seconds.length === 1) {
      const hour = hours[0]!;
      const minute = minutes[0]!;
      const second = seconds[0]!;
      if (hour === base.hour && minute === base.minute && second === base.second) {
        return [base];
      }
      const candidate = this.resolveGeneratedTime(base.toPlainDateTime().with({hour, minute, second}));
      return candidate ? [candidate] : [];
    }

    const out: Temporal.ZonedDateTime[] = [];
    for (const h of hours) {
      for (const m of minutes) {
        for (const s of seconds) {
          const candidate = this.resolveGeneratedTime(base.toPlainDateTime().with({hour: h, minute: m, second: s}));
          if (candidate) out.push(candidate);
        }
      }
    }
    return out.sort((a, b) => Temporal.ZonedDateTime.compare(a, b));
  }

  private localDateKey(date: Temporal.PlainDate): string {
    return `${date.calendarId}:${date.year}:${date.month}:${date.day}`;
  }

  private sortedUniqueDateCandidates(candidates: Temporal.PlainDate[]): Temporal.PlainDate[] {
    const byLocalDate = new Map<string, Temporal.PlainDate>();
    for (const candidate of candidates) {
      const key = this.localDateKey(candidate);
      if (!byLocalDate.has(key)) byLocalDate.set(key, candidate);
    }
    return [...byLocalDate.values()].sort((a, b) => Temporal.PlainDate.compare(a, b));
  }

  /** Resolve generated wall time only after date expansion. RFC 5545 omits
   * nonexistent local times; compatible disambiguation is still used for
   * explicit DTSTART/RDATE inputs and the first occurrence of a repeated time.
   */
  private resolveGeneratedTime(local: Temporal.PlainDateTime): Temporal.ZonedDateTime | null {
    const start = this.originalDtstart;
    const original = (this.originalPlainDtstart ??= start.toPlainDateTime());
    if (start.timeZoneId === this.generationTimeZone && local.equals(original)) return start;
    // Derive from the existing zoned value so the polyfill can reuse its zone
    // state. Ignore its old offset: generated folds select the earlier instant.
    let anchor = start.timeZoneId === this.generationTimeZone ? start : start.withTimeZone(this.generationTimeZone);
    if (anchor.calendarId !== local.calendarId) anchor = anchor.withCalendar(local.calendarId);
    const candidate = anchor.with(
      {
        year: local.year,
        month: local.month,
        day: local.day,
        hour: local.hour,
        minute: local.minute,
        second: local.second,
        millisecond: local.millisecond,
        microsecond: local.microsecond,
        nanosecond: local.nanosecond,
      },
      {offset: 'ignore', overflow: 'reject'},
    );
    return candidate.toPlainDateTime().equals(local) ? candidate : null;
  }

  private get generationTimeZone(): string {
    return this.getRscaleCalendarId() ? this.tzid : this.originalDtstart.timeZoneId;
  }

  private timeOfDayNanoseconds(date: Temporal.ZonedDateTime): number {
    return (
      ((date.hour * 60 * 60 + date.minute * 60 + date.second) * 1_000 + date.millisecond) * 1_000_000 +
      date.microsecond * 1_000 +
      date.nanosecond
    );
  }

  private timeSlotNanoseconds(base: Temporal.ZonedDateTime, hour: number, minute: number, second: number): number {
    return (
      ((hour * 60 * 60 + minute * 60 + second) * 1_000 + base.millisecond) * 1_000_000 +
      base.microsecond * 1_000 +
      base.nanosecond
    );
  }

  /**
   * On transition dates an explicit DTSTART may refer to the later fold while
   * other generated slots select the earlier fold. Resolve and sort at most
   * one day of slots so iteration and BYSETPOS follow actual instant order.
   */
  private needsSortedTimeFallback(base: Temporal.ZonedDateTime): boolean {
    try {
      const startOfDay = base.startOfDay();
      const nextStartOfDay = startOfDay.add({days: 1}).startOfDay();
      return nextStartOfDay.epochNanoseconds - startOfDay.epochNanoseconds !== BigInt(86_400_000_000_000);
    } catch {
      return true;
    }
  }

  private createCandidateWorkBudget(): CandidateWorkBudget {
    return {evaluated: 0, seenOccurrences: new Set<bigint>()};
  }

  private recordCandidateEvaluation(work: CandidateWorkBudget, count = 1): void {
    work.evaluated += count;
    this.assertCandidateBudget(work.evaluated);
  }

  /**
   * Charge a fast path's dates to the budget, as the general engine charges
   * each candidate. A DTSTART that includeDtstart added is not a candidate.
   */
  private assertFastPathBudget(dates: Temporal.ZonedDateTime[]): void {
    this.assertCandidateBudget(dates[0] === this.originalDtstart ? dates.length - 1 : dates.length);
  }

  private assertCandidateBudget(evaluated: number): void {
    if (evaluated > this.maxCandidateEvaluations) {
      throw new Error(`Maximum candidate evaluations (${this.maxCandidateEvaluations}) exceeded in all()`);
    }
  }

  /**
   * Visit BYHOUR x BYMINUTE x BYSECOND without allocating the Cartesian
   * product. Returning false from `visit` terminates the innermost traversal
   * immediately. The optional bounds are only supplied for the same local
   * calendar date by `visitDateTimeCandidates`.
   */
  private visitTimeSlots(
    base: Temporal.PlainDate,
    direction: 1 | -1,
    visit: (candidate: Temporal.ZonedDateTime) => boolean,
    notBefore?: Temporal.ZonedDateTime,
    notAfter?: Temporal.ZonedDateTime,
    work: CandidateWorkBudget = this.createCandidateWorkBudget(),
  ): boolean {
    const hours = this.opts.byHour ?? [this.originalDtstart.hour];
    const minutes = this.opts.byMinute ?? [this.originalDtstart.minute];
    const seconds = this.opts.bySecond ?? [this.originalDtstart.second];
    const nominal = base.toPlainDateTime(this.originalDtstart.toPlainTime());
    const atTime = (hour: number, minute: number, second: number) =>
      this.resolveGeneratedTime(nominal.with({hour, minute, second}));

    if (hours.length === 1 && minutes.length === 1 && seconds.length === 1) {
      // One slot cannot reorder within a transition day. Compare its actual
      // instant to the bounds (including an explicit later-fold DTSTART).
      this.recordCandidateEvaluation(work);
      const candidate = atTime(hours[0]!, minutes[0]!, seconds[0]!);
      if (
        !candidate ||
        (notBefore && Temporal.ZonedDateTime.compare(candidate, notBefore) < 0) ||
        (notAfter && Temporal.ZonedDateTime.compare(candidate, notAfter) > 0)
      )
        return true;
      return visit(candidate);
    }

    if (this.needsSortedTimeFallback(nominal.toZonedDateTime(this.generationTimeZone))) {
      const candidates: Temporal.ZonedDateTime[] = [];
      for (const hour of hours) {
        for (const minute of minutes) {
          for (const second of seconds) {
            this.recordCandidateEvaluation(work);
            const candidate = atTime(hour, minute, second);
            if (!candidate) continue;
            if (notBefore && Temporal.ZonedDateTime.compare(candidate, notBefore) < 0) continue;
            if (notAfter && Temporal.ZonedDateTime.compare(candidate, notAfter) > 0) continue;
            candidates.push(candidate);
          }
        }
      }
      candidates.sort((a, b) => Temporal.ZonedDateTime.compare(a, b));

      let previousEpoch: bigint | undefined;
      const start = direction === 1 ? 0 : candidates.length - 1;
      const end = direction === 1 ? candidates.length : -1;
      for (let index = start; index !== end; index += direction) {
        const candidate = candidates[index]!;
        if (candidate.epochNanoseconds === previousEpoch) continue;
        previousEpoch = candidate.epochNanoseconds;
        if (!visit(candidate)) return false;
      }
      return true;
    }

    const lowerTime = notBefore ? this.timeOfDayNanoseconds(notBefore) : undefined;
    const upperTime = notAfter ? this.timeOfDayNanoseconds(notAfter) : undefined;
    const hourStart = direction === 1 ? 0 : hours.length - 1;
    const hourEnd = direction === 1 ? hours.length : -1;
    for (let hourIndex = hourStart; hourIndex !== hourEnd; hourIndex += direction) {
      const hour = hours[hourIndex]!;
      const minuteStart = direction === 1 ? 0 : minutes.length - 1;
      const minuteEnd = direction === 1 ? minutes.length : -1;
      for (let minuteIndex = minuteStart; minuteIndex !== minuteEnd; minuteIndex += direction) {
        const minute = minutes[minuteIndex]!;
        const secondStart = direction === 1 ? 0 : seconds.length - 1;
        const secondEnd = direction === 1 ? seconds.length : -1;
        for (let secondIndex = secondStart; secondIndex !== secondEnd; secondIndex += direction) {
          const second = seconds[secondIndex]!;
          const slotTime = this.timeSlotNanoseconds(this.originalDtstart, hour, minute, second);
          if (lowerTime !== undefined && slotTime < lowerTime) continue;
          if (upperTime !== undefined && slotTime > upperTime) continue;

          this.recordCandidateEvaluation(work);
          const candidate = atTime(hour, minute, second);
          if (!candidate) continue;
          if (!visit(candidate)) return false;
        }
      }
    }
    return true;
  }

  private visitDateTimeCandidates(
    dateCandidates: Temporal.PlainDate[],
    direction: 1 | -1,
    visit: (candidate: Temporal.ZonedDateTime) => boolean,
    notBefore?: Temporal.ZonedDateTime,
    notAfter?: Temporal.ZonedDateTime,
    work: CandidateWorkBudget = this.createCandidateWorkBudget(),
  ): boolean {
    const dates = this.sortedUniqueDateCandidates(dateCandidates);
    if (!dates.length) return true;
    // Bounds must use the candidate's local clock, even when an explicit
    // TZID differs from the zone carried by a manual DTSTART.
    const sample = dates[0]!;
    const localNotBefore = notBefore?.withTimeZone(this.generationTimeZone).withCalendar(sample.calendarId);
    const localNotAfter = notAfter?.withTimeZone(this.generationTimeZone).withCalendar(sample.calendarId);
    const notBeforeDate = localNotBefore?.toPlainDate();
    const notAfterDate = localNotAfter?.toPlainDate();
    const start = direction === 1 ? 0 : dates.length - 1;
    const end = direction === 1 ? dates.length : -1;
    let previousEpoch: bigint | undefined;

    for (let index = start; index !== end; index += direction) {
      const date = dates[index]!;
      const plainDate = date;
      if (notBeforeDate && Temporal.PlainDate.compare(plainDate, notBeforeDate) < 0) continue;
      if (notAfterDate && Temporal.PlainDate.compare(plainDate, notAfterDate) > 0) continue;

      const sameAsLowerDate = notBeforeDate && Temporal.PlainDate.compare(plainDate, notBeforeDate) === 0;
      const sameAsUpperDate = notAfterDate && Temporal.PlainDate.compare(plainDate, notAfterDate) === 0;
      const completed = this.visitTimeSlots(
        date,
        direction,
        (candidate) => {
          if (candidate.epochNanoseconds === previousEpoch) return true;
          previousEpoch = candidate.epochNanoseconds;
          return visit(candidate);
        },
        sameAsLowerDate ? localNotBefore : undefined,
        sameAsUpperDate ? localNotAfter : undefined,
        work,
      );
      if (!completed) return false;
    }
    return true;
  }

  /** Apply BYSETPOS with bounded forward/reverse passes over one period. */
  private visitPeriodCandidates(
    dateCandidates: Temporal.PlainDate[],
    visit: (candidate: Temporal.ZonedDateTime) => boolean,
    notBefore?: Temporal.ZonedDateTime,
    notAfter?: Temporal.ZonedDateTime,
    work: CandidateWorkBudget = this.createCandidateWorkBudget(),
  ): boolean {
    const positions = this.opts.bySetPos;
    if (!positions?.length) {
      return this.visitDateTimeCandidates(dateCandidates, 1, visit, notBefore, notAfter, work);
    }

    const positive = new Set(positions.filter((position) => position > 0));
    const negative = new Set(positions.filter((position) => position < 0).map((position) => -position));
    const selected = new Map<bigint, Temporal.ZonedDateTime>();

    if (positive.size > 0) {
      let lastPositive = 0;
      for (const position of positive) lastPositive = Math.max(lastPositive, position);
      let rank = 0;
      this.visitDateTimeCandidates(
        dateCandidates,
        1,
        (candidate) => {
          rank += 1;
          if (positive.has(rank)) selected.set(candidate.epochNanoseconds, candidate);
          return rank < lastPositive;
        },
        undefined,
        undefined,
        work,
      );
    }

    if (negative.size > 0) {
      let lastNegative = 0;
      for (const position of negative) lastNegative = Math.max(lastNegative, position);
      let rank = 0;
      this.visitDateTimeCandidates(
        dateCandidates,
        -1,
        (candidate) => {
          rank += 1;
          if (negative.has(rank)) selected.set(candidate.epochNanoseconds, candidate);
          return rank < lastNegative;
        },
        undefined,
        undefined,
        work,
      );
    }

    const sorted = [...selected.values()].sort((a, b) => Temporal.ZonedDateTime.compare(a, b));
    for (const candidate of sorted) {
      // Query/DTSTART/UNTIL bounds are intentionally applied after positional
      // ranking. BYSETPOS is defined over the complete candidate set for the
      // recurrence period, not the subset inside a caller's query window.
      if (notBefore && Temporal.ZonedDateTime.compare(candidate, notBefore) < 0) continue;
      if (notAfter && Temporal.ZonedDateTime.compare(candidate, notAfter) > 0) continue;
      if (!visit(candidate)) return false;
    }
    return true;
  }

  /**
   * In UTC, calendar days and sorted time slots form an ordered Cartesian
   * product. Select positions and clip query bounds on integers, constructing
   * Temporal values only for the candidates the visitor actually consumes.
   * Keep the general visitor's work accounting, including both BYSETPOS passes.
   */
  private visitUtcPeriodCandidates(
    sample: Temporal.PlainDate,
    visit: (candidate: Temporal.ZonedDateTime) => boolean,
    notBefore: Temporal.ZonedDateTime | undefined,
    notAfter: Temporal.ZonedDateTime | undefined,
    work: CandidateWorkBudget,
  ): boolean | null {
    const slots = this.timeSlots;
    if (
      this.tzid !== 'UTC' ||
      this.originalDtstart.timeZoneId !== 'UTC' ||
      !['iso8601', 'gregory'].includes(sample.calendarId) ||
      this.opts.rscale !== undefined ||
      this.opts.byYearDay ||
      this.opts.byWeekNo ||
      this.opts.byMonth?.some((month) => typeof month !== 'number') ||
      !slots?.length ||
      !Number.isSafeInteger(this.opts.interval) ||
      sample.year <= -271_821 ||
      sample.year >= 275_760
    ) {
      return null;
    }
    // Reuse only the date-expanded Gregorian shapes shared with the numeric
    // query planner. Other frequencies and ordinal intersections stay general.
    if (!(this.opts.byDay || this.opts.byMonthDay)) return null;
    let days: number[];
    if (this.opts.freq === 'MONTHLY') {
      const monthStart = gregorianEpochDay(sample.year, sample.month, 1);
      days = this.generateMonthlyOccurrenceDaysUtc(sample.year, sample.month).map((day) => monthStart + day - 1);
    } else if (this.opts.freq === 'YEARLY') {
      if (
        this.hasOrdinalByDay &&
        !this.numericByMonths?.length &&
        (this.opts.byMonthDay || this.parsedByDayTokens?.some((token) => token.ord === 0 || Math.abs(token.ord) > 52))
      ) {
        return null;
      }
      days = this.generateYearlyOccurrenceDaysUtc(sample.year);
    } else {
      return null;
    }

    const size = days.length * slots.length;
    const select = (index: number): number =>
      days[Math.floor(index / slots.length)]! * MS_PER_DAY + slots.at(index % slots.length);
    const lowerBound = (target: number): number => {
      let low = 0;
      let high = size;
      while (low < high) {
        const middle = low + Math.floor((high - low) / 2);
        if (select(middle) < target) low = middle + 1;
        else high = middle;
      }
      return low;
    };
    const first = notBefore ? lowerBound(Number(ceilDivBigInt(notBefore.epochNanoseconds, NS_PER_MILLISECOND))) : 0;
    const end = notAfter ? lowerBound(Number(floorDivBigInt(notAfter.epochNanoseconds, NS_PER_MILLISECOND)) + 1) : size;
    const emit = (index: number): boolean =>
      visit(new Temporal.ZonedDateTime(BigInt(select(index)) * NS_PER_MILLISECOND, 'UTC', sample.calendarId));

    const positions = this.opts.bySetPos;
    if (positions?.length) {
      let positiveLimit = 0;
      let negativeLimit = 0;
      const selected = new Set<number>();
      for (const position of positions) {
        if (position > 0) positiveLimit = Math.max(positiveLimit, position);
        else negativeLimit = Math.max(negativeLimit, -position);
        const index = position > 0 ? position - 1 : size + position;
        if (index >= 0 && index < size) selected.add(index);
      }
      this.recordCandidateEvaluation(work, Math.min(size, positiveLimit) + Math.min(size, negativeLimit));
      for (const index of [...selected].sort((left, right) => left - right)) {
        if (index >= first && index < end && !emit(index)) return false;
      }
    } else {
      for (let index = first; index < end; index++) {
        this.recordCandidateEvaluation(work);
        if (!emit(index)) return false;
      }
    }
    return true;
  }

  private nextCandidateSameDate(zdt: Temporal.ZonedDateTime): Temporal.ZonedDateTime {
    const {freq, interval = 1, byHour, byMinute, bySecond} = this.opts;

    // An overridden hour may have resolved through a gap. Move to the next
    // allowed hour before applying smaller parts; reapplying the missing hour
    // after a minute/second rollover can otherwise move the cursor backward.
    if (byHour?.length && !byHour.includes(zdt.hour)) {
      const nextHour = byHour.find((hour) => hour > zdt.hour);
      const date = nextHour === undefined ? zdt.add({days: 1}) : zdt;
      return date.with({
        hour: nextHour ?? byHour[0],
        minute: byMinute?.[0] ?? (freq === 'HOURLY' ? this.originalDtstart.minute : 0),
        second: bySecond?.[0] ?? (freq === 'SECONDLY' ? 0 : this.originalDtstart.second),
      });
    }

    // Special case: HOURLY frequency with a single BYHOUR token would
    // otherwise keep returning the same time (e.g. always 12:00).  When
    // BYDAY filters are also present this results in an infinite loop.
    if (freq === 'HOURLY' && byHour && byHour.length === 1) {
      return this.applyTimeOverride(zdt.add({days: interval}));
    }

    // MINUTELY frequency with a single BYMINUTE value would also repeat
    // the same time. Move forward a full hour before reapplying overrides.
    if (freq === 'MINUTELY' && byMinute && byMinute.length === 1) {
      const next = zdt.add({hours: interval});
      if (byHour?.length && !byHour.includes(next.hour)) return this.nextCandidateSameDate(next);
      return next.with({minute: byMinute[0], second: bySecond?.[0] ?? next.second});
    }

    if (bySecond && bySecond.length > 1) {
      const idx = bySecond.indexOf(zdt.second);
      if (idx !== -1 && idx < bySecond.length - 1) {
        return zdt.with({second: bySecond[idx + 1]});
      }
    }

    // MINUTELY frequency with BYHOUR constraint but no BYMINUTE - advance by interval minutes
    // and check if we're still in an allowed hour, otherwise find the next allowed hour
    if (freq === 'MINUTELY' && byHour && byHour.length > 1 && !byMinute) {
      const next = zdt.add({minutes: interval});
      if (byHour.includes(next.hour)) {
        return next.with({second: bySecond ? bySecond[0] : zdt.second});
      }
      // Find next allowed hour
      const nextHour = byHour.find((h) => h > zdt.hour) || byHour[0];
      if (nextHour && nextHour > zdt.hour) {
        return zdt.with({hour: nextHour, minute: 0, second: bySecond ? bySecond[0] : zdt.second});
      }
      // Move to next day and use first allowed hour
      return this.applyTimeOverride(zdt.add({days: 1}));
    }

    if (freq === 'SECONDLY') {
      let candidate = zdt;

      // 1. Process Seconds
      if (bySecond && bySecond.length > 0) {
        const nextSecondInList = bySecond.find((s) => s > candidate.second);
        if (nextSecondInList !== undefined) {
          return candidate.with({second: nextSecondInList});
        }
        // Seconds exhausted for current minute, reset second and advance minute
        candidate = candidate.with({second: bySecond[0]}).add({minutes: 1});
      } else {
        // No bySecond, advance by interval seconds
        candidate = candidate.add({seconds: interval});
      }

      // 2. Process Minutes (after potential second advancement/rollover)
      if (byMinute && byMinute.length > 0) {
        // Check if the new minute is valid or needs further advancement
        if (
          !byMinute.includes(candidate.minute) ||
          (candidate.minute === zdt.minute && candidate.second < zdt.second)
        ) {
          const nextMinuteInList = byMinute.find((m) => m > candidate.minute);
          if (nextMinuteInList !== undefined) {
            return candidate.with({minute: nextMinuteInList, second: bySecond ? bySecond[0] : 0});
          }
          // Minutes exhausted for current hour, reset minute and advance hour
          candidate = candidate.with({minute: byMinute[0], second: bySecond ? bySecond[0] : 0}).add({hours: 1});
        }
      }

      // 3. Process Hours (after potential minute advancement/rollover)
      if (byHour && byHour.length > 0) {
        // Check if the new hour is valid or needs further advancement
        if (!byHour.includes(candidate.hour) || (candidate.hour === zdt.hour && candidate.minute < zdt.minute)) {
          const nextHourInList = byHour.find((h) => h > candidate.hour);
          if (nextHourInList !== undefined) {
            return candidate.with({
              hour: nextHourInList,
              minute: byMinute ? byMinute[0] : 0,
              second: bySecond ? bySecond[0] : 0,
            });
          }
          // Hours exhausted for current day, reset hour and advance day
          candidate = candidate
            .with({hour: byHour[0], minute: byMinute ? byMinute[0] : 0, second: bySecond ? bySecond[0] : 0})
            .add({days: 1});
        }
      }

      // If we reached here, all time components have been processed and advanced as needed.
      return candidate;
    }

    if (byMinute && byMinute.length > 1) {
      const idx = byMinute.indexOf(zdt.minute);
      if (idx !== -1 && idx < byMinute.length - 1) {
        // next minute within the same hour
        return zdt.with({
          minute: byMinute[idx + 1],
          second: bySecond ? bySecond[0] : zdt.second,
        });
      }
      // For MINUTELY frequency, when we reach the last BYMINUTE value, advance to next valid hour
      if (freq === 'MINUTELY' && idx === byMinute.length - 1) {
        if (byHour && byHour.length > 0) {
          const currentHourIdx = byHour.indexOf(zdt.hour);
          if (currentHourIdx !== -1 && currentHourIdx < byHour.length - 1) {
            // next hour on same day
            return zdt.with({
              hour: byHour[currentHourIdx + 1],
              minute: byMinute[0],
              second: bySecond ? bySecond[0] : zdt.second,
            });
          } else {
            // last hour for today, advance day and take first hour
            return this.applyTimeOverride(zdt.add({days: 1}));
          }
        }
        // No byHour, just advance by interval
        return zdt.add({hours: interval}).with({
          minute: byMinute[0],
          second: bySecond ? bySecond[0] : zdt.second,
        });
      }
    }

    if (byHour && byHour.length > 1) {
      // A gap can resolve a requested hour to one absent from BYHOUR.
      // Continue with the next slot instead of wrapping the cursor backward.
      const nextHour = byHour.find((hour) => hour > zdt.hour);
      if (nextHour !== undefined) {
        // next hour on the same day
        return zdt.with({
          hour: nextHour,
          minute: byMinute ? byMinute[0] : zdt.minute,
          second: bySecond ? bySecond[0] : zdt.second,
        });
      }
    }

    // For HOURLY frequency with BYHOUR, after exhausting same-day hours,
    // advance to the next day and use the first BYHOUR
    if (freq === 'HOURLY' && byHour && byHour.length > 1) {
      return this.applyTimeOverride(zdt.add({days: 1}));
    }
    // we were already at the last BYHOUR/BYMINUTE/BYSECOND -> advance the date
    return this.applyTimeOverride(this.rawAdvance(zdt));
  }

  /**
   * Re-asserts the time of day an occurrence is supposed to have.
   *
   * A BYxxx part wins where one is given. Where none is, RFC 5545 3.3.10 takes the value from
   * DTSTART, so that is what gets restored here -- the same fallback the candidate generators
   * already apply (`this.opts.byHour ?? [this.originalDtstart.hour]`).
   *
   * Restoring it matters because advancing a cursor across a spring-forward gap moves the wall
   * time: 02:30 + 1 day lands on a time that does not exist and `compatible` disambiguation
   * resolves it to 03:30. Without re-asserting DTSTART's time, that shifted time is what the next
   * advance builds on, so every later occurrence in the series keeps it.
   *
   * Only fields the frequency does not own are pinned: HOURLY advances the hour, MINUTELY the
   * minute, SECONDLY the second, so those are left alone.
   */
  private applyTimeOverride(zdt: Temporal.ZonedDateTime): Temporal.ZonedDateTime {
    const {freq, byHour, byMinute, bySecond} = this.opts;
    // Only frequencies that repeat a fixed time of day take it from DTSTART. HOURLY, MINUTELY and
    // SECONDLY advance within the day, so their time fields are the iteration's own business.
    const dtstartTime = freq === 'DAILY' || freq === 'WEEKLY' || freq === 'MONTHLY' || freq === 'YEARLY';
    if (!byHour && !byMinute && !bySecond && !dtstartTime) return zdt;

    const fields: {hour?: number; minute?: number; second?: number} = {};
    if (byHour) fields.hour = byHour[0];
    else if (dtstartTime) fields.hour = this.originalDtstart.hour;

    if (byMinute) fields.minute = byMinute[0];
    else if (dtstartTime) fields.minute = this.originalDtstart.minute;

    if (bySecond) fields.second = bySecond[0];
    else if (dtstartTime) fields.second = this.originalDtstart.second;

    // Most calendar steps already carry the intended time. Avoid rebuilding
    // an identical ZonedDateTime for every occurrence on these common paths.
    if (dtstartTime && fields.hour === zdt.hour && fields.minute === zdt.minute && fields.second === zdt.second) {
      return zdt;
    }
    return zdt.with(fields);
  }

  private computeFirst(): Temporal.ZonedDateTime {
    let zdt = this.originalDtstart;

    // If BYWEEKNO is present with small frequencies, jump to the first matching week
    if (this.opts.byWeekNo?.length && ['DAILY', 'HOURLY', 'MINUTELY', 'SECONDLY'].includes(this.opts.freq)) {
      let targetWeek = this.opts.byWeekNo[0]!;
      let targetYear = zdt.year;

      // Find the first year >= dtstart.year that has the target week
      while (targetYear <= zdt.year + 10) {
        // reasonable upper bound
        const jan1 = zdt.with({year: targetYear, month: 1, day: 1});
        const dec31 = zdt.with({year: targetYear, month: 12, day: 31});

        // Check if this year has the target week
        let hasTargetWeek = false;
        if (targetWeek > 0) {
          let maxWeek = 52;
          if (jan1.dayOfWeek === 4 || dec31.dayOfWeek === 4) {
            maxWeek = 53;
          }
          hasTargetWeek = targetWeek <= maxWeek;
        } else {
          // Negative week number
          let maxWeek = 52;
          if (jan1.dayOfWeek === 4 || dec31.dayOfWeek === 4) {
            maxWeek = 53;
          }
          hasTargetWeek = -targetWeek <= maxWeek;
        }

        if (hasTargetWeek) {
          // Calculate the first day of the target week
          const firstThursday = jan1.add({days: (4 - jan1.dayOfWeek + 7) % 7});
          let weekStart: Temporal.ZonedDateTime;

          if (targetWeek > 0) {
            weekStart = firstThursday.subtract({days: 3}).add({weeks: targetWeek - 1});
          } else {
            const lastWeek = jan1.dayOfWeek === 4 || dec31.dayOfWeek === 4 ? 53 : 52;
            weekStart = firstThursday.subtract({days: 3}).add({weeks: lastWeek + targetWeek});
          }

          // If we have BYDAY, find the specific day in that week
          if (this.opts.byDay?.length) {
            const dayMap = weekdayToIsoDay;

            const targetDays = this.opts.byDay
              .map((tok) => extractWeekdayToken(tok))
              .filter((day): day is Weekday => day !== null)
              .map((day) => dayMap[day]!)
              .filter(Boolean);

            if (targetDays.length) {
              const candidates = targetDays.map((dayOfWeek) => {
                const delta = (dayOfWeek - weekStart.dayOfWeek + 7) % 7;
                return weekStart.add({days: delta});
              });

              const firstCandidate = candidates.sort((a, b) => Temporal.ZonedDateTime.compare(a, b))[0];
              if (firstCandidate && Temporal.ZonedDateTime.compare(firstCandidate, this.originalDtstart) >= 0) {
                zdt = firstCandidate;
                break;
              }
            }
          } else {
            // No BYDAY, use the start of the week
            if (Temporal.ZonedDateTime.compare(weekStart, this.originalDtstart) >= 0) {
              zdt = weekStart;
              break;
            }
          }
        }

        targetYear++;
      }
    }

    // If BYDAY is present, advance zdt to the first matching weekday ≥ DTSTART.
    // When the frequency is smaller than a week (e.g. HOURLY or SECONDLY),
    // iterating one unit at a time until the desired weekday can be extremely
    // slow.  We instead jump directly to the next matching weekday whenever all
    // BYDAY tokens are simple two-letter codes (e.g. "MO").
    if (this.opts.byDay?.length && !this.opts.byWeekNo) {
      const dayMap = weekdayToIsoDay;

      // Check if we have ordinal BYDAY tokens (e.g., "1TU", "-1TH")
      const hasOrdinalTokens = this.opts.byDay.some((tok) => /^[+-]?\d/.test(tok));

      if (hasOrdinalTokens && this.opts.byMonth && (this.opts.freq === 'MINUTELY' || this.opts.freq === 'SECONDLY')) {
        // Handle ordinal BYDAY tokens with BYMONTH for MINUTELY/SECONDLY frequency - find the first matching occurrence
        const months = this.opts.byMonth.filter((v): v is number => typeof v === 'number').sort((a, b) => a - b);
        let foundFirst = false;

        // Start from the current year and month, then check future months
        for (let year = zdt.year; year <= zdt.year + 10 && !foundFirst; year++) {
          for (const month of months) {
            // Skip past months in the current year
            if (year === zdt.year && month < zdt.month) continue;

            const monthSample = zdt.with({year, month, day: 1});
            const monthlyOccs = this.generateMonthlyOccurrences(monthSample);

            for (const occ of monthlyOccs) {
              if (Temporal.ZonedDateTime.compare(occ, zdt) >= 0) {
                if (!occ.toPlainDate().equals(zdt.toPlainDate())) {
                  zdt = this.applyTimeOverride(occ.with({hour: 0, minute: 0, second: 0}));
                } else {
                  zdt = occ;
                }
                foundFirst = true;
                break;
              }
            }
            if (foundFirst) break;
          }
        }
      } else {
        // Handle simple weekday tokens or non-BYMONTH cases
        let deltas: number[];
        const weekdayTokens = this.opts.byDay
          .map((tok) => extractWeekdayToken(tok))
          .filter((tok): tok is Weekday => tok !== null);
        if (this.opts.freq === 'DAILY' && weekdayTokens.length === this.opts.byDay.length) {
          // BYDAY filters the DTSTART/INTERVAL cadence; it must not establish a
          // new cadence at the next weekday, including on an aligned query clone.
          const firstStep = this.findFirstMatchingDailyStep(
            zdt.dayOfWeek,
            this.opts.interval!,
            weekdayTokens.map((token) => dayMap[token]!),
          );
          deltas = firstStep === null ? [] : [firstStep * this.opts.interval!];
        } else {
          deltas = weekdayTokens.map((wdTok) => (dayMap[wdTok]! - zdt.dayOfWeek + 7) % 7);
        }

        if (deltas.length) {
          zdt = zdt.add({days: Math.min(...deltas)});
        }
      }
    }

    // Apply time overrides based on frequency and BYHOUR/BYMINUTE/BYSECOND
    const {byHour, byMinute, bySecond} = this.opts;

    // For HOURLY frequency without BYHOUR, start from 00:00 only if we jumped to a different date
    if (
      this.opts.freq === 'HOURLY' &&
      !byHour &&
      Temporal.ZonedDateTime.compare(
        zdt.with({hour: 0, minute: 0, second: 0, microsecond: 0, nanosecond: 0}),
        this.originalDtstart,
      ) > 0
    ) {
      zdt = zdt.with({hour: 0, minute: 0, second: 0, microsecond: 0, nanosecond: 0});
    }

    // For MINUTELY frequency without BYMINUTE, start from 00:00 only if we jumped to a different date
    if (
      this.opts.freq === 'MINUTELY' &&
      !byMinute &&
      Temporal.ZonedDateTime.compare(
        zdt.with({hour: 0, minute: 0, second: 0, microsecond: 0, nanosecond: 0}),
        this.originalDtstart,
      ) > 0
    ) {
      zdt = zdt.with({hour: 0, minute: 0, second: 0, microsecond: 0, nanosecond: 0});
    }

    // For SECONDLY frequency with BYWEEKNO without BYSECOND, start from 00:00 only if we jumped to a different date
    if (
      this.opts.freq === 'SECONDLY' &&
      this.opts.byWeekNo?.length &&
      !bySecond &&
      Temporal.ZonedDateTime.compare(
        zdt.with({hour: 0, minute: 0, second: 0, microsecond: 0, nanosecond: 0}),
        this.originalDtstart,
      ) > 0
    ) {
      zdt = zdt.with({hour: 0, minute: 0, second: 0, microsecond: 0, nanosecond: 0});
    }

    if (byHour || byMinute || bySecond) {
      const candidates = this.expandByTime(zdt);
      for (const candidate of candidates) {
        if (Temporal.ZonedDateTime.compare(candidate, this.originalDtstart) >= 0) {
          return candidate;
        }
      }

      // No candidates found on the start date that are >= dtstart.
      // Advance to the next interval and return the first possible time.
      zdt = this.applyTimeOverride(this.rawAdvance(zdt));
    }

    return zdt;
  }

  // --- NEW: constraint checks ---
  // 2) Replace your matchesByDay with this:
  private matchesByDay(zdt: Temporal.ZonedDateTime | Temporal.PlainDate): boolean {
    const {byDay, freq} = this.opts;
    if (!byDay) return true;

    if (!this.hasOrdinalByDay) {
      return this.simpleByDayIsoDays?.includes(zdt.dayOfWeek) ?? false;
    }

    for (const token of this.parsedByDayTokens ?? []) {
      if (freq === 'DAILY' && zdt.dayOfWeek === token.isoDay) return true;

      // no ordinal -> simple weekday match
      if (token.ord === 0) {
        if (zdt.dayOfWeek === token.isoDay) return true;
        continue;
      }

      // build all days in month with this weekday
      const month = zdt.month;
      let dt = zdt.with({day: 1});
      const candidates: number[] = [];
      while (dt.month === month) {
        if (dt.dayOfWeek === token.isoDay) candidates.push(dt.day);
        dt = dt.add({days: 1});
      }

      // pick the “ord-th” entry (supports negative ord)
      const idx = token.ord > 0 ? token.ord - 1 : candidates.length + token.ord;
      if (candidates[idx] === zdt.day) return true;
    }

    return false;
  }

  private matchesByMonth(zdt: Temporal.ZonedDateTime | Temporal.PlainDate): boolean {
    const {byMonth} = this.opts;
    if (!byMonth) return true;
    // Only numeric BYMONTH values are applicable in the Gregorian engine.
    const nums = byMonth.filter((v): v is number => typeof v === 'number');
    if (nums.length === 0) return true; // nothing enforceable here
    return nums.includes(zdt.month);
  }

  private matchesNumericConstraint(value: number, constraints: number[], maxPositiveValue: number): boolean {
    return constraints.some((c) => {
      const target = c > 0 ? c : maxPositiveValue + c + 1;
      return value === target;
    });
  }

  private matchesByMonthDay(zdt: Temporal.ZonedDateTime | Temporal.PlainDate): boolean {
    const {byMonthDay} = this.opts;
    if (!byMonthDay) return true;
    const lastDay = zdt.with({day: 1}).add({months: 1}).subtract({days: 1}).day;
    return this.matchesNumericConstraint(zdt.day, byMonthDay, lastDay);
  }

  private matchesByHour(zdt: Temporal.ZonedDateTime): boolean {
    return !this.opts.byHour || this.opts.byHour.includes(zdt.hour);
  }

  private matchesByMinute(zdt: Temporal.ZonedDateTime): boolean {
    const {byMinute} = this.opts;
    if (!byMinute) return true;
    return byMinute.includes(zdt.minute);
  }

  private matchesBySecond(zdt: Temporal.ZonedDateTime): boolean {
    const {bySecond} = this.opts;
    if (!bySecond) return true;
    return bySecond.includes(zdt.second);
  }

  private matchesAll(zdt: Temporal.ZonedDateTime): boolean {
    return (
      this.matchesByMonth(zdt) &&
      this.matchesByWeekNo(zdt) &&
      this.matchesByYearDay(zdt) &&
      this.matchesByMonthDay(zdt) &&
      this.matchesByDay(zdt) &&
      this.matchesByHour(zdt) &&
      this.matchesByMinute(zdt) &&
      this.matchesBySecond(zdt)
    );
  }

  private matchesByYearDay(zdt: Temporal.ZonedDateTime | Temporal.PlainDate): boolean {
    const {byYearDay} = this.opts;
    if (!byYearDay) return true;
    const dayOfYear = zdt.dayOfYear;
    const last = this.lastByYearDay(zdt);
    return this.matchesNumericConstraint(dayOfYear, byYearDay, last);
  }

  /**
   * The day of the year that negative BYYEARDAY values count back from: the
   * end of month 12. Calendars with a 13th month end later, so code that
   * seeks year days must use this rather than daysInYear to agree with
   * matchesByYearDay.
   */
  private lastByYearDay(zdt: Temporal.ZonedDateTime | Temporal.PlainDate): number {
    return zdt.with({month: 12, day: 31}).dayOfYear;
  }

  private getIsoWeekInfo(input: Temporal.ZonedDateTime | Temporal.PlainDate): {week: number; year: number} {
    const zdt = 'toPlainDate' in input ? input.toPlainDate() : input;
    // Using ISO 8601 week date system. Week starts on Monday.
    // The week year is the year of the Thursday of that week.
    const thursday = zdt.add({days: 4 - zdt.dayOfWeek});
    const year = thursday.year;

    // The first Thursday of the ISO week year.
    const jan1 = zdt.with({year, month: 1, day: 1});
    const firstThursday = jan1.add({days: (4 - jan1.dayOfWeek + 7) % 7});

    const diffDays = thursday.since(firstThursday).days;
    const week = Math.floor(diffDays / 7) + 1;
    return {week, year};
  }

  private matchesByWeekNo(zdt: Temporal.ZonedDateTime | Temporal.PlainDate): boolean {
    const {byWeekNo} = this.opts;
    if (!byWeekNo) return true;

    const {week, year} = this.getIsoWeekInfo(zdt);

    const jan1 = zdt.with({year, month: 1, day: 1});
    const isLeapYear = jan1.inLeapYear;
    const lastWeek = jan1.dayOfWeek === 4 || (isLeapYear && jan1.dayOfWeek === 3) ? 53 : 52;

    return byWeekNo.some((wn) => {
      if (wn > 0) {
        return week === wn;
      } else {
        return week === lastWeek + wn + 1;
      }
    });
  }

  /**
   * Gregorian weekday and leap-year patterns repeat every 400 years. Checking
   * a complete cycle lets impossible BYYEARDAY + BYWEEKNO intersections stop
   * without incorrectly judging the rule from DTSTART's year alone.
   */
  private hasPossibleYearDayWeekNoCombination(): boolean {
    if (!this.opts.byYearDay || !this.opts.byWeekNo) return true;

    if (this.originalDtstart.calendarId === 'iso8601' || this.originalDtstart.calendarId === 'gregory') {
      // yearlyDaysNeverMatch already checks the selected Gregorian years using WKST.
      if (this.opts.freq === 'YEARLY') return true;
      const byYearDay = this.opts.byYearDay;
      const byWeekNo = this.opts.byWeekNo;
      for (let year = 2000; year < 2400; year++) {
        const daysInYear = this.isGregorianLeapYear(year) ? 366 : 365;
        const jan1Day = gregorianEpochDay(year, 1, 1);
        for (let i = 0; i < byYearDay.length; i++) {
          const yearDay = byYearDay[i]!;
          const resolvedDay = yearDay > 0 ? yearDay : daysInYear + yearDay + 1;
          if (resolvedDay >= 1 && resolvedDay <= daysInYear) {
            const {week, lastWeek} = isoWeekInfoOfEpochDay(jan1Day + resolvedDay - 1);
            if (matchesNumericList(week, byWeekNo, lastWeek)) {
              return true;
            }
          }
        }
      }
      return false;
    }

    if (this.opts.freq === 'YEARLY') {
      // Keep the existing search for impossible intersections in other calendars.
      // Their years need not have 52 or 53 weeks, so use the same dates as expansion.
      let first = this.originalDtstart.toPlainDate().with({month: 1, day: 1});
      for (let offset = 0; offset < 400; offset++) {
        if (this.yearlyWeekDates(first, true).some((date) => this.matchesByYearDay(date))) return true;
        first = first.add({years: 1});
      }
      return false;
    }

    let yearStart = this.originalDtstart.with({
      year: 2000,
      month: 1,
      day: 1,
      hour: 0,
      minute: 0,
      second: 0,
      millisecond: 0,
      microsecond: 0,
      nanosecond: 0,
    });
    for (let offset = 0; offset < 400; offset++) {
      const daysInYear = yearStart.daysInYear;
      for (const yearDay of this.opts.byYearDay) {
        const resolvedDay = yearDay > 0 ? yearDay : daysInYear + yearDay + 1;
        if (
          resolvedDay >= 1 &&
          resolvedDay <= daysInYear &&
          this.matchesByWeekNo(yearStart.add({days: resolvedDay - 1}))
        ) {
          return true;
        }
      }
      yearStart = yearStart.add({years: 1});
    }
    return false;
  }

  /**
   * BYDAY and BYMONTHDAY limit the days that a YEARLY rule gets from BYYEARDAY, or from an ordinal BYDAY
   * counted over the year, so they can leave no day in any year (`BYYEARDAY=1;BYMONTHDAY=2`). Gregorian
   * weekdays and leap years repeat every 400 years, so scanning 400 recurrence years decides it and the
   * search can stop instead of running into maxIterations. A DTSTART in another calendar (for example
   * `[u-ca=hebrew]`) counts its years in that calendar, whose years do not repeat that way, so the
   * shortcut is left to the Gregorian calendar.
   */
  private yearlyDaysNeverMatch(): boolean {
    const {freq, byYearDay, byWeekNo, byDay, byMonthDay, byMonth, bySetPos, interval = 1} = this.opts;
    if (freq !== 'YEARLY') return false;
    if (!['iso8601', 'gregory'].includes(this.originalDtstart.calendarId)) return false;
    if (byWeekNo) {
      // A boundary weekday can be absent from every year selected by INTERVAL,
      // or occur twice in one year and change which BYSETPOS values are possible.
      if (
        !byMonthDay &&
        !byYearDay &&
        !byMonth &&
        interval === 1 &&
        (!bySetPos || bySetPos.includes(1) || bySetPos.includes(-1))
      ) {
        return false;
      }
    } else if (!(byDay || byMonthDay) || (!byYearDay && !(this.hasOrdinalByDay && !byMonth))) {
      return false;
    }
    if (this.yearlyDaysNeverMatchCache === undefined) {
      const cyclePeriods = 400 / gcd(interval, 400);
      // BYSETPOS picks from a year's days x times, so a year holding fewer of them than the
      // position nearest to either end has no occurrence either.
      const {byHour, byMinute, bySecond} = this.opts;
      const timesPerDay = (byHour?.length || 1) * (byMinute?.length || 1) * (bySecond?.length || 1);
      const nearestPosition =
        bySetPos?.reduce((nearest, position) => Math.min(nearest, Math.abs(position)), Infinity) ?? 1;
      let never = true;
      if (
        // Integer patterns omit invalid dates and cannot rule out a match after SKIP.
        !this.monthDaysWithSkip &&
        !(byWeekNo && this.hasOrdinalByDay) &&
        !byMonth?.some((v) => typeof v !== 'number') &&
        this.timeSlots?.length
      ) {
        const startYear = this.originalDtstart.year;
        for (let k = 0; never && k < cyclePeriods; k++) {
          const year = startYear + k * interval;
          if (!Number.isSafeInteger(year) || year <= -271_821 || year >= 275_760) {
            never = false;
            break;
          }
          never = this.getGregorianYearlyPattern(year).candidates < nearestPosition;
        }
      } else {
        try {
          const firstYear = this.originalDtstart.toPlainDate().with({month: 1, day: 1});
          for (let k = 0; never && k < cyclePeriods; k++) {
            const days = this.generateYearlyDateCandidates(firstYear.add({years: k * interval})).length;
            never = days * timesPerDay < nearestPosition;
          }
        } catch {
          // A year outside the supported range: leave the decision to the search
          never = false;
        }
      }
      this.yearlyDaysNeverMatchCache = never;
    }
    return this.yearlyDaysNeverMatchCache;
  }

  options(): RRuleResolvedOptions<TOutput> {
    const {dtstart, until, rDate, exDate, temporal: _temporal, ...rest} = this.cloneOptions();
    return {
      ...rest,
      ...(this.outputTemporal ? {temporal: this.outputTemporal} : {}),
      dtstart: this.toPublicDate(dtstart)!,
      until: until ? this.toPublicDate(until)! : undefined,
      rDate: rDate ? this.toPublicDates(rDate) : undefined,
      exDate: exDate ? this.toPublicDates(exDate) : undefined,
    } as RRuleResolvedOptions<TOutput>;
  }

  private cloneOptions(): ManualOpts {
    const {
      byHour,
      byMinute,
      bySecond,
      byDay,
      byMonth,
      byMonthDay,
      byYearDay,
      byWeekNo,
      bySetPos,
      rDate,
      exDate,
      ...rest
    } = this.opts;

    return {
      ...rest,
      byHour: byHour ? [...byHour] : undefined,
      byMinute: byMinute ? [...byMinute] : undefined,
      bySecond: bySecond ? [...bySecond] : undefined,
      byDay: byDay ? [...byDay] : undefined,
      byMonth: byMonth ? [...byMonth] : undefined,
      byMonthDay: byMonthDay ? [...byMonthDay] : undefined,
      byYearDay: byYearDay ? [...byYearDay] : undefined,
      byWeekNo: byWeekNo ? [...byWeekNo] : undefined,
      bySetPos: bySetPos ? [...bySetPos] : undefined,
      rDate: rDate ? [...rDate] : undefined,
      exDate: exDate ? [...exDate] : undefined,
    } as ManualOpts;
  }

  private cloneUpdateOptions(updates: Partial<ManualOptions<TOutput>>): Partial<ManualOptions<TOutput>> {
    const cloned: Partial<ManualOptions<TOutput>> = {};
    if (Object.prototype.hasOwnProperty.call(updates, 'byHour')) {
      cloned.byHour = Array.isArray(updates.byHour) ? [...updates.byHour] : updates.byHour;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'byMinute')) {
      cloned.byMinute = Array.isArray(updates.byMinute) ? [...updates.byMinute] : updates.byMinute;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'bySecond')) {
      cloned.bySecond = Array.isArray(updates.bySecond) ? [...updates.bySecond] : updates.bySecond;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'byDay')) {
      cloned.byDay = Array.isArray(updates.byDay) ? [...updates.byDay] : updates.byDay;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'byMonth')) {
      cloned.byMonth = Array.isArray(updates.byMonth) ? [...updates.byMonth] : updates.byMonth;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'byMonthDay')) {
      cloned.byMonthDay = Array.isArray(updates.byMonthDay) ? [...updates.byMonthDay] : updates.byMonthDay;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'byYearDay')) {
      cloned.byYearDay = Array.isArray(updates.byYearDay) ? [...updates.byYearDay] : updates.byYearDay;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'byWeekNo')) {
      cloned.byWeekNo = Array.isArray(updates.byWeekNo) ? [...updates.byWeekNo] : updates.byWeekNo;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'bySetPos')) {
      cloned.bySetPos = Array.isArray(updates.bySetPos) ? [...updates.bySetPos] : updates.bySetPos;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'rDate')) {
      cloned.rDate = Array.isArray(updates.rDate) ? [...updates.rDate] : updates.rDate;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'exDate')) {
      cloned.exDate = Array.isArray(updates.exDate) ? [...updates.exDate] : updates.exDate;
    }
    return cloned;
  }

  /**
   * Create a new {@link RRuleTemporal} instance with modified options while keeping the current one unchanged.
   *
   * @example
   * ```ts
   * const updated = rule.with({byMonthDay: [3]});
   * ```
   */
  with(updates: Partial<ManualOptions<TOutput>>): RRuleTemporal<TOutput> {
    const merged = {
      ...this.cloneOptions(),
      ...updates,
      ...this.cloneUpdateOptions(updates),
      tzid: updates.tzid ?? this.opts.tzid,
      dtstart: updates.dtstart ?? this.opts.dtstart,
    } as RRuleOptions<TOutput>;

    const rule = new RRuleTemporal<TOutput>(merged);
    // A new dtstart with a time of day is no DATE, unless the update itself says the rule is all-day
    if (rule.opts.allDay && updates.dtstart && updates.allDay === undefined && !rule.hasDateValues()) {
      const {allDay: _allDay, ...withTimes} = merged as RRuleOptions<TOutput> & {allDay?: boolean};
      return new RRuleTemporal<TOutput>(withTimes as RRuleOptions<TOutput>);
    }
    rule.readDateTimes = this.readDateTimes;
    return rule;
  }

  /**
   * Whether the rule itself generates DTSTART, so includeDtstart must not add
   * it again. The BYxxx filters decide this unless BYSETPOS is present: it can
   * skip a DTSTART that every filter accepts, as a last-Friday rule skips any
   * other Friday. Then the rule, generated without includeDtstart, must start
   * at DTSTART.
   */
  private dtstartIsOccurrence(): boolean {
    if (this.dtstartIsOccurrenceCache !== undefined) return this.dtstartIsOccurrenceCache;
    // matchesAll() reads the date parts in the Gregorian calendar.
    const rscale = this.getRscaleCalendarId() !== null;
    let occurs = rscale || this.matchesAll(this.originalDtstart);
    if (occurs && (rscale || this.opts.bySetPos?.length)) {
      const rule = new RRuleTemporal<TOutput>({
        ...this.opts,
        temporal: this.outputTemporal,
        dtstart: this.originalDtstart,
        includeDtstart: false,
        rDate: undefined,
        exDate: undefined,
        ...(rscale ? {until: this.originalDtstart, count: undefined} : {}),
      } as RRuleOptions<TOutput>);
      let first: bigint | undefined;
      try {
        rule.allInternal((date) => {
          first = date.epochNanoseconds;
          return false;
        });
      } catch {
        // DTSTART would be the first occurrence found, so a rule that finds
        // none within its iteration limits does not generate it.
      }
      occurs = first === this.originalDtstart.epochNanoseconds;
    }
    this.dtstartIsOccurrenceCache = occurs;
    return occurs;
  }

  private addDtstartIfNeeded(dates: Temporal.ZonedDateTime[], iterator?: InternalRRuleTemporalIterator): boolean {
    if (this.includeDtstart && !this.dtstartIsOccurrence()) {
      // Skip if dtstart is excluded and we have an iterator
      if (iterator && this.isExcluded(this.originalDtstart)) {
        return true; // continue without adding
      }
      if (iterator && !iterator(this.originalDtstart, dates.length)) {
        return false; // stop
      }
      dates.push(this.originalDtstart);
      if (this.shouldBreakForCountLimit(dates.length)) {
        return false; // stop
      }
    }
    return true; // continue
  }

  private canUseUtcLinearFastPath(): boolean {
    // RDATE and EXDATE are applied to the COUNT-bounded result in allInternal(),
    // as for every other non-streaming generator.
    if (!this.canUseUtcCalendarFastPaths() || this.opts.rscale) {
      return false;
    }

    if (this.opts.byMonth || this.opts.byMonthDay || this.opts.byYearDay || this.opts.byWeekNo || this.opts.bySetPos) {
      return false;
    }

    switch (this.opts.freq) {
      case 'DAILY':
        return (
          !this.hasOrdinalByDay &&
          (!this.opts.byHour || this.canUseEpochMillisecondsPrecisionFlag) &&
          (!this.opts.byMinute || this.canUseEpochMillisecondsPrecisionFlag) &&
          (!this.opts.bySecond || this.canUseEpochMillisecondsPrecisionFlag)
        );
      case 'HOURLY':
      case 'MINUTELY':
      case 'SECONDLY':
        return !this.opts.byDay && !this.opts.byHour && !this.opts.byMinute && !this.opts.bySecond;
      default:
        return false;
    }
  }

  private canUseUtcWeeklyFastPath(): boolean {
    return (
      this.canUseUtcCalendarFastPaths() &&
      this.opts.freq === 'WEEKLY' &&
      !this.opts.rscale &&
      !this.opts.byMonth &&
      !this.opts.byMonthDay &&
      !this.opts.byYearDay &&
      !this.opts.byWeekNo &&
      !this.opts.bySetPos &&
      (!this.opts.byHour || this.canUseEpochMillisecondsPrecisionFlag) &&
      (!this.opts.byMinute || this.canUseEpochMillisecondsPrecisionFlag) &&
      (!this.opts.bySecond || this.canUseEpochMillisecondsPrecisionFlag) &&
      !this.hasOrdinalByDay
    );
  }

  private canUseUtcMonthlyFastPath(): boolean {
    return (
      this.canUseUtcCalendarFastPaths() &&
      this.opts.freq === 'MONTHLY' &&
      !this.opts.rscale &&
      !this.opts.byYearDay &&
      !this.opts.byWeekNo &&
      this.canUseEpochMillisecondsPrecisionFlag &&
      this.hasSingleExpandedTimeSlot() &&
      !!(this.opts.byDay || this.opts.byMonthDay)
    );
  }

  private utcZdtFromEpochNanoseconds(epochNanoseconds: bigint): Temporal.ZonedDateTime {
    return new Temporal.ZonedDateTime(epochNanoseconds, 'UTC', this.epochCalendarId);
  }

  private utcZdtFromEpochMilliseconds(epochMilliseconds: number): Temporal.ZonedDateTime {
    return this.utcZdtFromEpochNanoseconds(BigInt(epochMilliseconds) * NS_PER_MILLISECOND);
  }

  private canUseUtcCalendarFastPaths(): boolean {
    return (
      this.tzid === 'UTC' &&
      this.originalDtstart.timeZoneId === this.tzid &&
      ['iso8601', 'gregory'].includes(this.originalDtstart.calendarId)
    );
  }

  private canUseUtcEpochMillisecondsPrecision(): boolean {
    return this.canUseEpochMillisecondsPrecisionFlag;
  }

  private get timeSlots(): TimeSlots | undefined {
    if (!this.canUseEpochMillisecondsPrecisionFlag) return undefined;
    // sanitizeOpts sorts and deduplicates each field before it reaches this product.
    return (this.timeSlotsCache ??= new TimeSlots(
      this.opts.byHour ?? [this.originalDtstart.hour],
      this.opts.byMinute ?? [this.originalDtstart.minute],
      this.opts.bySecond ?? [this.originalDtstart.second],
      this.originalDtstart.millisecond,
    ));
  }

  private createNumericQueryPlan(
    kind: NumericQueryPlan['kind'],
    maximumCount: number,
    select: (index: number) => NumericCandidate | null,
    directLowerBound?: (targetEpochNanoseconds: bigint, strict: boolean) => number,
    epochAt?: (index: number) => number,
  ): NumericQueryPlan | null {
    const first = select(0);
    const last = select(maximumCount - 1);
    if (
      !first ||
      !last ||
      !isSafeTemporalEpochMilliseconds(first.epochMilliseconds) ||
      !isSafeTemporalEpochMilliseconds(last.epochMilliseconds) ||
      first.epochMilliseconds > last.epochMilliseconds
    ) {
      return null;
    }

    const findLowerBound = (targetEpochNanoseconds: bigint, strict: boolean, high: number): number => {
      if (directLowerBound) {
        return Math.max(0, Math.min(high, directLowerBound(targetEpochNanoseconds, strict)));
      }

      // Every candidate is a whole millisecond. Round the query once, including
      // negative and sub-millisecond instants, before searching the sequence.
      const targetMilliseconds = firstMillisecondFrom(targetEpochNanoseconds, strict);
      let low = 0;
      let upper = high;
      if (epochAt) {
        while (low < upper) {
          const middle = low + Math.floor((upper - low) / 2);
          const epochMilliseconds = epochAt(middle);
          if (Number.isNaN(epochMilliseconds) || epochMilliseconds >= targetMilliseconds) {
            upper = middle;
          } else {
            low = middle + 1;
          }
        }
      } else {
        while (low < upper) {
          const middle = low + Math.floor((upper - low) / 2);
          const candidate = select(middle);
          if (!candidate || candidate.epochMilliseconds >= targetMilliseconds) {
            upper = middle;
          } else {
            low = middle + 1;
          }
        }
      }
      return low;
    };

    const untilEpochNanoseconds = this.opts.until?.epochNanoseconds;
    const count =
      untilEpochNanoseconds === undefined ? maximumCount : findLowerBound(untilEpochNanoseconds, true, maximumCount);

    return {
      kind,
      count,
      maximumCount,
      select: (index) => {
        if (!Number.isSafeInteger(index) || index < 0 || index >= maximumCount) return null;
        return select(index);
      },
      epochAt: epochAt
        ? (index) => {
            if (!Number.isSafeInteger(index) || index < 0 || index >= maximumCount) return Number.NaN;
            return epochAt(index);
          }
        : undefined,
      lowerBound: (targetEpochNanoseconds, strict) => findLowerBound(targetEpochNanoseconds, strict, count),
    };
  }

  private buildFixedStepNumericQueryPlan(maximumCount: number): NumericQueryPlan | null {
    let unitMilliseconds: number;
    switch (this.opts.freq) {
      case 'HOURLY':
        unitMilliseconds = MS_PER_HOUR;
        break;
      case 'MINUTELY':
        unitMilliseconds = MS_PER_MINUTE;
        break;
      case 'SECONDLY':
        unitMilliseconds = MS_PER_SECOND;
        break;
      default:
        return null;
    }

    // rawAdvance() deliberately skips a repeated named-zone hour for this
    // one shape, so it is not an epoch arithmetic progression.
    const isNamedZone =
      !['UTC', 'Etc/UTC', 'Etc/GMT'].includes(this.tzid) && !/^[-+]\d{2}:?\d{2}(?::?\d{2})?$/.test(this.tzid);
    if (isNamedZone && this.opts.freq === 'HOURLY' && this.opts.interval === 1) {
      return null;
    }

    const startMilliseconds = this.originalDtstart.epochMilliseconds;
    const stepMilliseconds = unitMilliseconds * this.opts.interval!;
    if (!Number.isSafeInteger(stepMilliseconds) || stepMilliseconds <= 0) {
      return null;
    }

    const epochAt = (index: number): number => {
      const epochMilliseconds = startMilliseconds + index * stepMilliseconds;
      return isSafeTemporalEpochMilliseconds(epochMilliseconds) ? epochMilliseconds : Number.NaN;
    };

    const select = (index: number): NumericCandidate | null => {
      const epochMilliseconds = epochAt(index);
      if (Number.isNaN(epochMilliseconds)) return null;
      return {epochMilliseconds, periodIndex: index, occurrenceIndex: index};
    };

    const startEpochNanoseconds = BigInt(startMilliseconds) * NS_PER_MILLISECOND;
    const stepEpochNanoseconds = BigInt(stepMilliseconds) * NS_PER_MILLISECOND;
    const countAsBigInt = BigInt(maximumCount);
    const directLowerBound = (targetEpochNanoseconds: bigint, strict: boolean): number => {
      const delta = targetEpochNanoseconds - startEpochNanoseconds;
      const rawIndex = strict
        ? floorDivBigInt(delta, stepEpochNanoseconds) + 1n
        : ceilDivBigInt(delta, stepEpochNanoseconds);
      if (rawIndex <= 0n) return 0;
      if (rawIndex >= countAsBigInt) return maximumCount;
      return Number(rawIndex);
    };

    return this.createNumericQueryPlan('fixed-step', maximumCount, select, directLowerBound, epochAt);
  }

  private resolveNumericWallMilliseconds(wallMilliseconds: number): number | null {
    if (!isSafeTemporalEpochMilliseconds(wallMilliseconds)) return null;
    if (this.tzid === 'UTC') return wallMilliseconds;
    const epochMs = this.getZoneResolver().resolveWallEpochMs(wallMilliseconds);
    if (Number.isNaN(epochMs) || !isSafeTemporalEpochMilliseconds(epochMs)) return null;
    return epochMs;
  }

  private resolveNumericWallMsFast(wallMilliseconds: number, resolver: ZoneOffsetResolver | undefined): number {
    if (!isSafeTemporalEpochMilliseconds(wallMilliseconds)) return Number.NaN;
    if (!resolver) return wallMilliseconds;
    const epochMs = resolver.resolveWallEpochMs(wallMilliseconds);
    return !Number.isNaN(epochMs) && isSafeTemporalEpochMilliseconds(epochMs) ? epochMs : Number.NaN;
  }

  private numericQueryGapHazard(timeOfDayMilliseconds: number | TimeSlots, lastEpochMilliseconds: number): boolean {
    if (this.tzid === 'UTC') return false;
    const startEpochMilliseconds = this.originalDtstart.epochMilliseconds;
    const MAX_SPAN_MS = 200 * 366 * MS_PER_DAY;
    if (lastEpochMilliseconds - startEpochMilliseconds > MAX_SPAN_MS) return true;
    return this.getZoneResolver().timeOfDayMayHitGap(
      timeOfDayMilliseconds,
      startEpochMilliseconds - MS_PER_DAY,
      lastEpochMilliseconds + MS_PER_DAY,
    );
  }

  private buildDailyNumericQueryPlan(maximumCount: number): NumericQueryPlan | null {
    const interval = this.opts.interval!;
    const startEpochMilliseconds = this.originalDtstart.epochMilliseconds;
    const startWallMilliseconds = this.tzid === 'UTC' ? startEpochMilliseconds : this.wallMsOf(this.originalDtstart);
    const startEpochDay = Math.floor(startWallMilliseconds / MS_PER_DAY);
    const startDayOfWeek = isoDayOfWeekOfEpochDay(startEpochDay);
    const allowedDayMask = weekdayMask(this.simpleByDayIsoDays);
    const hasExpandedTime = Boolean(this.opts.byHour || this.opts.byMinute || this.opts.bySecond);

    if (!hasExpandedTime) {
      const timeOfDayMilliseconds = startWallMilliseconds - startEpochDay * MS_PER_DAY;
      const firstMatchingStep = this.simpleByDayIsoDays?.length
        ? this.findFirstMatchingDailyStep(startDayOfWeek, interval, this.simpleByDayIsoDays)
        : 0;
      if (firstMatchingStep === null) return null;

      const cyclePeriods = 7 / gcd(interval, 7);
      const matchingPeriodOffsets: number[] = [];
      for (let offset = 0; offset < cyclePeriods; offset++) {
        const rawPeriod = firstMatchingStep + offset;
        const dayOfWeek = addIsoDays(startDayOfWeek, rawPeriod * interval);
        if (includesIsoWeekday(allowedDayMask, dayOfWeek)) {
          matchingPeriodOffsets.push(offset);
        }
      }
      if (matchingPeriodOffsets.length === 0) return null;

      const isUtc = this.tzid === 'UTC';
      const resolver = isUtc ? undefined : this.getZoneResolver();
      const matchCount = matchingPeriodOffsets.length;
      const epochAt = isUtc
        ? (index: number): number => {
            const cycleIndex = Math.floor(index / matchCount);
            const offsetIndex = index - cycleIndex * matchCount;
            const periodIndex = cycleIndex * cyclePeriods + matchingPeriodOffsets[offsetIndex]!;
            const dayDelta = (firstMatchingStep + periodIndex) * interval;
            if (!Number.isSafeInteger(periodIndex) || !Number.isSafeInteger(dayDelta)) return Number.NaN;
            const wall = startWallMilliseconds + dayDelta * MS_PER_DAY;
            return isSafeTemporalEpochMilliseconds(wall) ? wall : Number.NaN;
          }
        : (index: number): number => {
            const cycleIndex = Math.floor(index / matchCount);
            const offsetIndex = index - cycleIndex * matchCount;
            const periodIndex = cycleIndex * cyclePeriods + matchingPeriodOffsets[offsetIndex]!;
            const dayDelta = (firstMatchingStep + periodIndex) * interval;
            if (!Number.isSafeInteger(periodIndex) || !Number.isSafeInteger(dayDelta)) return Number.NaN;
            return this.resolveNumericWallMsFast(startWallMilliseconds + dayDelta * MS_PER_DAY, resolver);
          };

      const select = (index: number): NumericCandidate | null => {
        const cycleIndex = Math.floor(index / matchCount);
        const offsetIndex = index - cycleIndex * matchCount;
        const periodIndex = cycleIndex * cyclePeriods + matchingPeriodOffsets[offsetIndex]!;
        const dayDelta = (firstMatchingStep + periodIndex) * interval;
        if (!Number.isSafeInteger(periodIndex) || !Number.isSafeInteger(dayDelta)) return null;
        const wall = startWallMilliseconds + dayDelta * MS_PER_DAY;
        const epochMilliseconds = isUtc
          ? isSafeTemporalEpochMilliseconds(wall)
            ? wall
            : Number.NaN
          : this.resolveNumericWallMsFast(wall, resolver);
        if (Number.isNaN(epochMilliseconds)) return null;
        return {epochMilliseconds, periodIndex, occurrenceIndex: index};
      };

      let directLowerBound: ((targetEpochNanoseconds: bigint, strict: boolean) => number) | undefined;
      if (isUtc) {
        const firstMs = epochAt(0);
        const lastMs = epochAt(maximumCount - 1);
        const stepMs = interval * MS_PER_DAY;
        const cycleSpanMs = cyclePeriods * stepMs;
        if (
          !Number.isNaN(firstMs) &&
          !Number.isNaN(lastMs) &&
          Number.isSafeInteger(cycleSpanMs) &&
          cycleSpanMs > 0 &&
          Number.isSafeInteger(lastMs - firstMs)
        ) {
          if (matchCount === 1 && cyclePeriods === 1) {
            directLowerBound = (targetEpochNanoseconds: bigint, strict: boolean): number => {
              const targetMs = firstMillisecondFrom(targetEpochNanoseconds, strict);
              if (targetMs <= firstMs) return 0;
              if (targetMs > lastMs) return maximumCount;
              const delta = targetMs - firstMs;
              let idx = Math.ceil(delta / stepMs);
              if (idx > 0 && (idx - 1) * stepMs >= delta) idx--;
              else if (idx * stepMs < delta) idx++;
              return idx >= maximumCount ? maximumCount : idx;
            };
          } else {
            directLowerBound = (targetEpochNanoseconds: bigint, strict: boolean): number => {
              const targetMs = firstMillisecondFrom(targetEpochNanoseconds, strict);
              if (targetMs <= firstMs) return 0;
              if (targetMs > lastMs) return maximumCount;
              const delta = targetMs - firstMs;
              let c = Math.floor(delta / cycleSpanMs);
              let rem = delta - c * cycleSpanMs;
              if (rem < 0) {
                c--;
                rem += cycleSpanMs;
              } else if (rem >= cycleSpanMs) {
                c++;
                rem -= cycleSpanMs;
              }
              for (let j = 0; j < matchCount; j++) {
                if (matchingPeriodOffsets[j]! * stepMs >= rem) {
                  const idx = c * matchCount + j;
                  return idx >= maximumCount ? maximumCount : idx;
                }
              }
              const nextIdx = (c + 1) * matchCount;
              return nextIdx >= maximumCount ? maximumCount : nextIdx;
            };
          }
        }
      }

      const plan = this.createNumericQueryPlan('daily', maximumCount, select, directLowerBound, epochAt);
      const last = plan?.select(maximumCount - 1);
      if (last && this.numericQueryGapHazard(timeOfDayMilliseconds, last.epochMilliseconds)) return null;
      return plan;
    }

    const timeSlotOffsets = this.timeSlots;
    if (!timeSlotOffsets?.length) {
      return null;
    }
    const slotCount = timeSlotOffsets.length;

    const firstStep = this.simpleByDayIsoDays?.length
      ? this.findFirstMatchingDailyStep(startDayOfWeek, interval, this.simpleByDayIsoDays)
      : 0;
    if (firstStep === null) return null;
    const firstDayOffset = firstStep * interval;
    const firstEpochDay = startEpochDay + firstDayOffset;
    const firstDayOfWeek = addIsoDays(startDayOfWeek, firstDayOffset);
    const cyclePeriods = 7 / gcd(interval, 7);

    // The first day's slots at or after DTSTART, kept as a skip offset.
    let firstSkip = slotCount;
    if (includesIsoWeekday(allowedDayMask, firstDayOfWeek)) {
      const skip = this.numericFirstPeriodSkip(slotCount, (k) => firstEpochDay * MS_PER_DAY + timeSlotOffsets.at(k));
      if (skip === null) return null;
      firstSkip = skip;
    }
    const firstCount = slotCount - firstSkip;

    // A cycle is the allowed days among the next cyclePeriods periods, each with every slot.
    const cyclePeriodOffsets: number[] = [];
    for (let periodOffset = 0; periodOffset < cyclePeriods; periodOffset++) {
      const periodIndex = 1 + periodOffset;
      const dayOfWeek = addIsoDays(firstDayOfWeek, periodIndex * interval);
      if (includesIsoWeekday(allowedDayMask, dayOfWeek)) cyclePeriodOffsets.push(periodOffset);
    }
    const cycleLength = cyclePeriodOffsets.length * slotCount;
    if (firstCount === 0 && cycleLength === 0) return null;

    const isUtc = this.tzid === 'UTC';
    const resolver = isUtc ? undefined : this.getZoneResolver();
    const epochAt = isUtc
      ? (index: number): number => {
          if (index < firstCount) {
            const wall = firstEpochDay * MS_PER_DAY + timeSlotOffsets.at(firstSkip + index);
            return isSafeTemporalEpochMilliseconds(wall) ? wall : Number.NaN;
          }
          if (cycleLength === 0) return Number.NaN;
          const remainingIndex = index - firstCount;
          const cycleIndex = Math.floor(remainingIndex / cycleLength);
          const indexWithinCycle = remainingIndex - cycleIndex * cycleLength;
          const periodOffset = cyclePeriodOffsets[Math.floor(indexWithinCycle / slotCount)]!;
          const periodIndex = 1 + cycleIndex * cyclePeriods + periodOffset;
          const dayDelta = firstDayOffset + periodIndex * interval;
          if (!Number.isSafeInteger(periodIndex) || !Number.isSafeInteger(dayDelta)) return Number.NaN;
          const wall = (startEpochDay + dayDelta) * MS_PER_DAY + timeSlotOffsets.at(indexWithinCycle % slotCount);
          return isSafeTemporalEpochMilliseconds(wall) ? wall : Number.NaN;
        }
      : (index: number): number => {
          if (index < firstCount) {
            return this.resolveNumericWallMsFast(
              firstEpochDay * MS_PER_DAY + timeSlotOffsets.at(firstSkip + index),
              resolver,
            );
          }
          if (cycleLength === 0) return Number.NaN;
          const remainingIndex = index - firstCount;
          const cycleIndex = Math.floor(remainingIndex / cycleLength);
          const indexWithinCycle = remainingIndex - cycleIndex * cycleLength;
          const periodOffset = cyclePeriodOffsets[Math.floor(indexWithinCycle / slotCount)]!;
          const periodIndex = 1 + cycleIndex * cyclePeriods + periodOffset;
          const dayDelta = firstDayOffset + periodIndex * interval;
          if (!Number.isSafeInteger(periodIndex) || !Number.isSafeInteger(dayDelta)) return Number.NaN;
          return this.resolveNumericWallMsFast(
            (startEpochDay + dayDelta) * MS_PER_DAY + timeSlotOffsets.at(indexWithinCycle % slotCount),
            resolver,
          );
        };

    const select = (index: number): NumericCandidate | null => {
      if (index < firstCount) {
        const wall = firstEpochDay * MS_PER_DAY + timeSlotOffsets.at(firstSkip + index);
        const epochMilliseconds = isUtc
          ? isSafeTemporalEpochMilliseconds(wall)
            ? wall
            : Number.NaN
          : this.resolveNumericWallMsFast(wall, resolver);
        if (Number.isNaN(epochMilliseconds)) return null;
        return {epochMilliseconds, periodIndex: 0, occurrenceIndex: index};
      }
      if (cycleLength === 0) return null;

      const remainingIndex = index - firstCount;
      const cycleIndex = Math.floor(remainingIndex / cycleLength);
      const indexWithinCycle = remainingIndex - cycleIndex * cycleLength;
      const periodOffset = cyclePeriodOffsets[Math.floor(indexWithinCycle / slotCount)]!;
      const periodIndex = 1 + cycleIndex * cyclePeriods + periodOffset;
      const dayDelta = firstDayOffset + periodIndex * interval;
      if (!Number.isSafeInteger(periodIndex) || !Number.isSafeInteger(dayDelta)) return null;
      const wallMilliseconds =
        (startEpochDay + dayDelta) * MS_PER_DAY + timeSlotOffsets.at(indexWithinCycle % slotCount);
      const epochMilliseconds = isUtc
        ? isSafeTemporalEpochMilliseconds(wallMilliseconds)
          ? wallMilliseconds
          : Number.NaN
        : this.resolveNumericWallMsFast(wallMilliseconds, resolver);
      if (Number.isNaN(epochMilliseconds)) return null;
      return {epochMilliseconds, periodIndex, occurrenceIndex: index};
    };

    let directLowerBound: ((targetEpochNanoseconds: bigint, strict: boolean) => number) | undefined;
    if (isUtc) {
      const firstMs = epochAt(0);
      const lastMs = epochAt(maximumCount - 1);
      const stepMs = interval * MS_PER_DAY;
      const cycleSpanMs = cyclePeriods * stepMs;
      const firstDayMs = firstEpochDay * MS_PER_DAY;
      const cycleBaseMs = (firstEpochDay + interval) * MS_PER_DAY;
      const lastSlotOffset = timeSlotOffsets.at(slotCount - 1);
      if (
        !Number.isNaN(firstMs) &&
        !Number.isNaN(lastMs) &&
        Number.isSafeInteger(cycleSpanMs) &&
        cycleSpanMs > 0 &&
        Number.isSafeInteger(lastMs - cycleBaseMs)
      ) {
        const cycleDayCount = cyclePeriodOffsets.length;
        directLowerBound = (targetEpochNanoseconds: bigint, strict: boolean): number => {
          const targetMs = firstMillisecondFrom(targetEpochNanoseconds, strict);
          if (targetMs <= firstMs) return 0;
          if (targetMs > lastMs) return maximumCount;
          if (firstCount > 0 && targetMs <= firstDayMs + lastSlotOffset) {
            const idx = timeSlotOffsets.lowerBound(targetMs - firstDayMs) - firstSkip;
            return idx <= 0 ? 0 : idx >= maximumCount ? maximumCount : idx;
          }
          if (cycleLength === 0) return firstCount >= maximumCount ? maximumCount : firstCount;
          if (targetMs <= cycleBaseMs) return firstCount >= maximumCount ? maximumCount : firstCount;
          const delta = targetMs - cycleBaseMs;
          let c = Math.floor(delta / cycleSpanMs);
          let rem = delta - c * cycleSpanMs;
          if (rem < 0) {
            c--;
            rem += cycleSpanMs;
          } else if (rem >= cycleSpanMs) {
            c++;
            rem -= cycleSpanMs;
          }
          for (let p = 0; p < cycleDayCount; p++) {
            const dayStartRem = cyclePeriodOffsets[p]! * stepMs;
            if (dayStartRem + lastSlotOffset >= rem) {
              const slotIdx = timeSlotOffsets.lowerBound(rem - dayStartRem);
              const idx = firstCount + c * cycleLength + p * slotCount + slotIdx;
              return idx >= maximumCount ? maximumCount : idx;
            }
          }
          const nextIdx = firstCount + (c + 1) * cycleLength;
          return nextIdx >= maximumCount ? maximumCount : nextIdx;
        };
      }
    }

    const plan = this.createNumericQueryPlan('daily', maximumCount, select, directLowerBound, epochAt);
    const last = plan?.select(maximumCount - 1);
    if (last && this.numericQueryGapHazard(timeSlotOffsets, last.epochMilliseconds)) {
      return null;
    }
    return plan;
  }

  private buildWeeklyNumericQueryPlan(maximumCount: number): NumericQueryPlan | null {
    const timeSlotOffsets = this.timeSlots;
    if (!timeSlotOffsets?.length) {
      return null;
    }
    const slotCount = timeSlotOffsets.length;

    const startEpochMilliseconds = this.originalDtstart.epochMilliseconds;
    const isUtc = this.tzid === 'UTC';
    const startWallMilliseconds = isUtc ? startEpochMilliseconds : this.wallMsOf(this.originalDtstart);
    const startEpochDay = Math.floor(startWallMilliseconds / MS_PER_DAY);
    const startDayOfWeek = isoDayOfWeekOfEpochDay(startEpochDay);
    const wkstToken = extractWeekdayToken(this.opts.wkst || 'MO') ?? 'MO';
    const wkstDay = weekdayToIsoDay[wkstToken] ?? 1;
    const targetDays = this.opts.byDay ? [...(this.allByDayIsoDays ?? [])] : [startDayOfWeek];
    const dayOffsets = targetDays.map((day) => (day - wkstDay + 7) % 7).sort((a, b) => a - b);
    if (dayOffsets.length === 0 || !isStrictlyAscending(dayOffsets)) return null;

    const weekStartOffset = (startDayOfWeek - wkstDay + 7) % 7;
    const firstWeekStartDay = startEpochDay - weekStartOffset;
    // A week's candidates are its days x slots in ascending order: candidate k
    // is day k / slotCount at slot k % slotCount.
    const dayCount = dayOffsets.length;
    const weekLength = dayCount * slotCount;
    const weekWall = (weekStartDay: number, k: number) =>
      (weekStartDay + dayOffsets[Math.floor(k / slotCount)]!) * MS_PER_DAY + timeSlotOffsets.at(k % slotCount);

    const firstSkip = this.numericFirstPeriodSkip(weekLength, (k) => weekWall(firstWeekStartDay, k));
    if (firstSkip === null) return null;
    const firstCount = weekLength - firstSkip;
    const stepDays = this.opts.interval! * 7;
    const resolver = isUtc ? undefined : this.getZoneResolver();

    const epochAt = isUtc
      ? (index: number): number => {
          if (index < firstCount) {
            const wall = weekWall(firstWeekStartDay, firstSkip + index);
            return isSafeTemporalEpochMilliseconds(wall) ? wall : Number.NaN;
          }
          const remainingIndex = index - firstCount;
          const periodIndex = 1 + Math.floor(remainingIndex / weekLength);
          const weekDelta = periodIndex * stepDays;
          if (!Number.isSafeInteger(periodIndex) || !Number.isSafeInteger(weekDelta)) return Number.NaN;
          const wall = weekWall(firstWeekStartDay + weekDelta, remainingIndex % weekLength);
          return isSafeTemporalEpochMilliseconds(wall) ? wall : Number.NaN;
        }
      : (index: number): number => {
          if (index < firstCount) {
            return this.resolveNumericWallMsFast(weekWall(firstWeekStartDay, firstSkip + index), resolver);
          }
          const remainingIndex = index - firstCount;
          const periodIndex = 1 + Math.floor(remainingIndex / weekLength);
          const weekDelta = periodIndex * stepDays;
          if (!Number.isSafeInteger(periodIndex) || !Number.isSafeInteger(weekDelta)) return Number.NaN;
          return this.resolveNumericWallMsFast(
            weekWall(firstWeekStartDay + weekDelta, remainingIndex % weekLength),
            resolver,
          );
        };

    const select = (index: number): NumericCandidate | null => {
      if (index < firstCount) {
        const wall = weekWall(firstWeekStartDay, firstSkip + index);
        const epochMilliseconds = isUtc
          ? isSafeTemporalEpochMilliseconds(wall)
            ? wall
            : Number.NaN
          : this.resolveNumericWallMsFast(wall, resolver);
        if (Number.isNaN(epochMilliseconds)) return null;
        return {epochMilliseconds, periodIndex: 0, occurrenceIndex: index};
      }
      const remainingIndex = index - firstCount;
      const periodIndex = 1 + Math.floor(remainingIndex / weekLength);
      const weekDelta = periodIndex * stepDays;
      if (!Number.isSafeInteger(periodIndex) || !Number.isSafeInteger(weekDelta)) return null;
      const wallMilliseconds = weekWall(firstWeekStartDay + weekDelta, remainingIndex % weekLength);
      const epochMilliseconds = isUtc
        ? isSafeTemporalEpochMilliseconds(wallMilliseconds)
          ? wallMilliseconds
          : Number.NaN
        : this.resolveNumericWallMsFast(wallMilliseconds, resolver);
      if (Number.isNaN(epochMilliseconds)) return null;
      return {epochMilliseconds, periodIndex, occurrenceIndex: index};
    };

    let directLowerBound: ((targetEpochNanoseconds: bigint, strict: boolean) => number) | undefined;
    if (isUtc) {
      const firstMs = epochAt(0);
      const lastMs = epochAt(maximumCount - 1);
      const weekStepMs = stepDays * MS_PER_DAY;
      const firstWeekBaseMs = firstWeekStartDay * MS_PER_DAY;
      const secondWeekBaseMs = (firstWeekStartDay + stepDays) * MS_PER_DAY;
      const lastSlotOffset = timeSlotOffsets.at(slotCount - 1);
      const firstWeekLastMs = firstWeekBaseMs + dayOffsets[dayCount - 1]! * MS_PER_DAY + lastSlotOffset;
      if (
        !Number.isNaN(firstMs) &&
        !Number.isNaN(lastMs) &&
        Number.isSafeInteger(weekStepMs) &&
        weekStepMs > 0 &&
        Number.isSafeInteger(lastMs - secondWeekBaseMs)
      ) {
        directLowerBound = (targetEpochNanoseconds: bigint, strict: boolean): number => {
          const targetMs = firstMillisecondFrom(targetEpochNanoseconds, strict);
          if (targetMs <= firstMs) return 0;
          if (targetMs > lastMs) return maximumCount;
          if (firstCount > 0 && targetMs <= firstWeekLastMs) {
            const rem = targetMs - firstWeekBaseMs;
            for (let d = 0; d < dayCount; d++) {
              const dayStartRem = dayOffsets[d]! * MS_PER_DAY;
              if (dayStartRem + lastSlotOffset >= rem) {
                const slotIdx = timeSlotOffsets.lowerBound(rem - dayStartRem);
                const k = d * slotCount + slotIdx - firstSkip;
                return k <= 0 ? 0 : k >= maximumCount ? maximumCount : k;
              }
            }
          }
          if (targetMs <= secondWeekBaseMs) return firstCount >= maximumCount ? maximumCount : firstCount;
          const delta = targetMs - secondWeekBaseMs;
          let w = Math.floor(delta / weekStepMs);
          let rem = delta - w * weekStepMs;
          if (rem < 0) {
            w--;
            rem += weekStepMs;
          } else if (rem >= weekStepMs) {
            w++;
            rem -= weekStepMs;
          }
          for (let d = 0; d < dayCount; d++) {
            const dayStartRem = dayOffsets[d]! * MS_PER_DAY;
            if (dayStartRem + lastSlotOffset >= rem) {
              const slotIdx = timeSlotOffsets.lowerBound(rem - dayStartRem);
              const idx = firstCount + w * weekLength + d * slotCount + slotIdx;
              return idx >= maximumCount ? maximumCount : idx;
            }
          }
          const nextIdx = firstCount + (w + 1) * weekLength;
          return nextIdx >= maximumCount ? maximumCount : nextIdx;
        };
      }
    }

    const plan = this.createNumericQueryPlan('weekly', maximumCount, select, directLowerBound, epochAt);
    const last = plan?.select(maximumCount - 1);
    if (last && this.numericQueryGapHazard(timeSlotOffsets, last.epochMilliseconds)) {
      return null;
    }
    return plan;
  }

  private buildMonthlyNumericQueryPlan(maximumCount: number): NumericQueryPlan | null {
    const interval = this.opts.interval!;
    const timeSlotOffsets = this.timeSlots;
    if (!timeSlotOffsets?.length) return null;
    if (this.opts.byMonth?.some((value) => typeof value !== 'number')) return null;
    if (this.opts.bySetPos && new Set(this.opts.bySetPos).size !== this.opts.bySetPos.length) return null;

    const startMonthIndex = this.originalDtstart.year * 12 + (this.originalDtstart.month - 1);
    const patternForPeriod = (periodIndex: number): GregorianPeriodPattern | null => {
      const monthDelta = periodIndex * interval;
      const monthIndex = startMonthIndex + monthDelta;
      if (!Number.isSafeInteger(monthDelta) || !Number.isSafeInteger(monthIndex)) return null;
      const year = Math.floor(monthIndex / 12);
      const month = monthIndex - year * 12 + 1;
      const pattern = this.getGregorianMonthlyPattern(year, month);
      if (pattern.count === 0) return pattern;
      if (year <= -271_820 || year >= 275_759) {
        const monthStartDay = gregorianEpochDay(year, month, 1);
        if (!isSafeTemporalEpochMilliseconds(monthStartDay * MS_PER_DAY)) return EMPTY_PERIOD_PATTERN;
      }
      return pattern;
    };
    const baseDayForPeriod = (periodIndex: number): number => {
      const monthIndex = startMonthIndex + periodIndex * interval;
      const year = Math.floor(monthIndex / 12);
      const month = monthIndex - year * 12 + 1;
      return gregorianEpochDay(year, month, 1);
    };

    // Gregorian month/weekday shapes repeat after 4,800 months. Sampling
    // recurrence periods rather than every month preserves INTERVAL phase.
    return this.buildCalendarNumericQueryPlan(
      'monthly',
      maximumCount,
      4_800 / gcd(interval, 4_800),
      patternForPeriod,
      baseDayForPeriod,
    );
  }

  /**
   * Index of the first of a first period's ascending candidates at or after
   * DTSTART, or null when one does not resolve or the kept ones are not a
   * suffix. A constant offset makes the wall and instant order identical.
   */
  private numericFirstPeriodSkip(count: number, wallAt: (occurrence: number) => number): number | null {
    const startEpochMilliseconds = this.originalDtstart.epochMilliseconds;
    if (count === 0) return 0;
    if (this.tzid === 'UTC' || count > 32) {
      const first = wallAt(0);
      const last = wallAt(count - 1);
      if (!isSafeTemporalEpochMilliseconds(first) || !isSafeTemporalEpochMilliseconds(last)) return null;

      let offset: number | undefined;
      if (this.tzid === 'UTC') {
        offset = 0;
      } else {
        const constOffset = this.getZoneResolver().wallSpanConstantOffsetMs(first, last);
        if (!Number.isNaN(constOffset)) {
          offset = constOffset;
        } else {
          // A wall time's possible instants are less than one day away. Check the
          // padded span once for dense periods. Small lists are cheaper to resolve directly.
          const from = first - MS_PER_DAY;
          const to = last + MS_PER_DAY;
          if (isSafeTemporalEpochMilliseconds(from) && isSafeTemporalEpochMilliseconds(to)) {
            const resolver = this.getZoneResolver();
            if (resolver.nextTransitionAfter(from, to) === undefined) offset = resolver.offsetMsAt(from);
          }
        }
      }
      if (offset !== undefined) {
        const startWall = startEpochMilliseconds + offset;
        let low = 0;
        let high = count;
        while (low < high) {
          const middle = low + Math.floor((high - low) / 2);
          if (wallAt(middle) >= startWall) high = middle;
          else low = middle + 1;
        }
        return low;
      }
    }

    let skip = count;
    for (let occurrence = 0; occurrence < count; occurrence++) {
      const epochMilliseconds = this.resolveNumericWallMilliseconds(wallAt(occurrence));
      if (epochMilliseconds === null) return null;
      if (epochMilliseconds >= startEpochMilliseconds) {
        if (skip === count) skip = occurrence;
      } else if (skip !== count) {
        return null;
      }
    }
    return skip;
  }

  /**
   * Rank/select over MONTHLY or YEARLY periods using the cached 28-state /
   * 14-state Gregorian patterns. Holds only per-period prefix counts over at
   * most one calendar cycle, never materializing a period's candidates.
   */
  private buildCalendarNumericQueryPlan(
    kind: 'monthly' | 'yearly',
    maximumCount: number,
    cyclePeriods: number,
    patternForPeriod: (periodIndex: number) => GregorianPeriodPattern | null,
    baseDayForPeriod: (periodIndex: number) => number,
    limitCandidateEvaluations = false,
  ): NumericQueryPlan | null {
    const timeSlotOffsets = this.timeSlots!;
    const slotCount = timeSlotOffsets.length;
    const resolver = this.tzid === 'UTC' ? undefined : this.getZoneResolver();

    const wallOf = (baseDay: number, pattern: GregorianPeriodPattern, occurrence: number): number => {
      const slotIndex = pattern.selected ? pattern.selected[occurrence]! : occurrence;
      return (
        (baseDay + pattern.dayOffsets[Math.floor(slotIndex / slotCount)]!) * MS_PER_DAY +
        timeSlotOffsets.at(slotIndex % slotCount)
      );
    };

    const first = patternForPeriod(0);
    if (!first) return null;
    // The first period alone can exceed the budget below; decide that before resolving its candidates.
    if (
      limitCandidateEvaluations &&
      this.yearlyCandidateEvaluationCount(first.candidates) > this.maxCandidateEvaluations
    ) {
      return null;
    }
    const firstBaseDay = baseDayForPeriod(0);
    const firstSkip = this.numericFirstPeriodSkip(first.count, (occurrence) => wallOf(firstBaseDay, first, occurrence));
    if (firstSkip === null) return null;
    const firstCount = first.count - firstSkip;

    const requiredCycleOccurrences = Math.max(0, maximumCount - firstCount);
    const cyclePrefixCounts = [0];
    const cyclePrefixEvaluations = [0];
    for (
      let periodOffset = 0;
      periodOffset < cyclePeriods && cyclePrefixCounts[periodOffset]! < requiredCycleOccurrences;
      periodOffset++
    ) {
      const pattern = patternForPeriod(1 + periodOffset);
      if (!pattern) return null;
      cyclePrefixCounts.push(cyclePrefixCounts[periodOffset]! + pattern.count);
      if (limitCandidateEvaluations) {
        cyclePrefixEvaluations.push(
          cyclePrefixEvaluations[periodOffset]! + this.yearlyCandidateEvaluationCount(pattern.candidates),
        );
      }
    }
    const precomputedPeriods = cyclePrefixCounts.length - 1;
    const completedCycle = precomputedPeriods === cyclePeriods;
    const occurrencesPerPrecomputedSpan = cyclePrefixCounts[precomputedPeriods]!;
    if (occurrencesPerPrecomputedSpan === 0 && firstCount < maximumCount) return null;

    if (limitCandidateEvaluations) {
      // What the general engine evaluates to reach COUNT, after BYSETPOS narrows each period.
      let candidateEvaluations = this.yearlyCandidateEvaluationCount(first.candidates);
      if (completedCycle && requiredCycleOccurrences > 0) {
        const fullCycles = Math.floor(requiredCycleOccurrences / occurrencesPerPrecomputedSpan);
        const remainder = requiredCycleOccurrences % occurrencesPerPrecomputedSpan;
        candidateEvaluations += fullCycles * cyclePrefixEvaluations[precomputedPeriods]!;
        if (remainder > 0) {
          let period = 1;
          while (cyclePrefixCounts[period]! < remainder) period += 1;
          candidateEvaluations += cyclePrefixEvaluations[period]!;
        }
      } else {
        candidateEvaluations += cyclePrefixEvaluations[precomputedPeriods]!;
      }
      if (candidateEvaluations > this.maxCandidateEvaluations) return null;
    }

    const epochAt = (index: number): number => {
      if (index < firstCount) {
        return this.resolveNumericWallMsFast(wallOf(firstBaseDay, first, firstSkip + index), resolver);
      }
      if (occurrencesPerPrecomputedSpan === 0) return Number.NaN;
      const remainingIndex = index - firstCount;
      const cycleIndex = completedCycle ? Math.floor(remainingIndex / occurrencesPerPrecomputedSpan) : 0;
      const indexWithinCycle = completedCycle
        ? remainingIndex - cycleIndex * occurrencesPerPrecomputedSpan
        : remainingIndex;
      if (indexWithinCycle >= occurrencesPerPrecomputedSpan) return Number.NaN;

      let low = 1;
      let high = precomputedPeriods;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (cyclePrefixCounts[middle]! > indexWithinCycle) high = middle;
        else low = middle + 1;
      }

      const periodOffset = low - 1;
      const periodIndex = 1 + cycleIndex * cyclePeriods + periodOffset;
      if (!Number.isSafeInteger(periodIndex)) return Number.NaN;
      const pattern = patternForPeriod(periodIndex);
      if (!pattern) return Number.NaN;
      const occurrenceWithinPeriod = indexWithinCycle - cyclePrefixCounts[periodOffset]!;
      if (occurrenceWithinPeriod >= pattern.count) return Number.NaN;
      return this.resolveNumericWallMsFast(
        wallOf(baseDayForPeriod(periodIndex), pattern, occurrenceWithinPeriod),
        resolver,
      );
    };

    const select = (index: number): NumericCandidate | null => {
      let periodIndex = 0;
      let pattern = first;
      let baseDay = firstBaseDay;
      let occurrenceWithinPeriod = firstSkip + index;
      if (index >= firstCount) {
        if (occurrencesPerPrecomputedSpan === 0) return null;

        const remainingIndex = index - firstCount;
        const cycleIndex = completedCycle ? Math.floor(remainingIndex / occurrencesPerPrecomputedSpan) : 0;
        const indexWithinCycle = completedCycle
          ? remainingIndex - cycleIndex * occurrencesPerPrecomputedSpan
          : remainingIndex;
        if (indexWithinCycle >= occurrencesPerPrecomputedSpan) return null;

        let low = 1;
        let high = precomputedPeriods;
        while (low < high) {
          const middle = (low + high) >>> 1;
          if (cyclePrefixCounts[middle]! > indexWithinCycle) high = middle;
          else low = middle + 1;
        }

        const periodOffset = low - 1;
        periodIndex = 1 + cycleIndex * cyclePeriods + periodOffset;
        if (!Number.isSafeInteger(periodIndex)) return null;
        const periodPattern = patternForPeriod(periodIndex);
        if (!periodPattern) return null;
        pattern = periodPattern;
        baseDay = baseDayForPeriod(periodIndex);
        occurrenceWithinPeriod = indexWithinCycle - cyclePrefixCounts[periodOffset]!;
        if (occurrenceWithinPeriod >= pattern.count) return null;
      }
      const epochMilliseconds = this.resolveNumericWallMsFast(
        wallOf(baseDay, pattern, occurrenceWithinPeriod),
        resolver,
      );
      if (Number.isNaN(epochMilliseconds)) return null;
      return {epochMilliseconds, periodIndex, occurrenceIndex: index};
    };

    const plan = this.createNumericQueryPlan(kind, maximumCount, select, undefined, epochAt);
    const last = plan?.select(maximumCount - 1);
    if (last && this.numericQueryGapHazard(timeSlotOffsets, last.epochMilliseconds)) {
      return null;
    }
    return plan;
  }

  /**
   * Build one Gregorian recurrence year's matching epoch days, without time
   * expansion. This deliberately covers the common YEARLY shapes
   * whose calendar membership repeats on the 400-year Gregorian cycle.
   */
  private generateYearlyOccurrenceDaysUtc(year: number): number[] {
    if (this.hasOrdinalByDay && !this.numericByMonths?.length) {
      // With no BYMONTH, RFC 5545 interprets an ordinal BYDAY against the
      // complete year rather than independently in each month.
      const daysInYear = this.isGregorianLeapYear(year) ? 366 : 365;
      const firstDayOfWeek = this.gregorianIsoDayOfWeek(year, 1, 1);
      const lastDayOfWeek = addIsoDays(firstDayOfWeek, daysInYear - 1);
      const selectedYearDays = new Set<number>();
      for (const token of this.parsedByDayTokens ?? []) {
        if (token.ord === 0) continue;
        const yearDay =
          token.ord > 0
            ? 1 + ((token.isoDay - firstDayOfWeek + 7) % 7) + 7 * (token.ord - 1)
            : daysInYear - ((lastDayOfWeek - token.isoDay + 7) % 7) + 7 * (token.ord + 1);
        if (yearDay >= 1 && yearDay <= daysInYear) selectedYearDays.add(yearDay);
      }

      const januaryFirst = gregorianEpochDay(year, 1, 1);
      return [...selectedYearDays].sort((left, right) => left - right).map((day) => januaryFirst + day - 1);
    }

    const hasDateExpansion = Boolean(this.opts.byDay || this.opts.byMonthDay);
    const months = this.numericByMonths?.length
      ? [...this.numericByMonths].sort((left, right) => left - right)
      : hasDateExpansion
        ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
        : [this.originalDtstart.month];

    const epochDays: number[] = [];
    for (const month of months) {
      const monthStart = gregorianEpochDay(year, month, 1);
      if (hasDateExpansion) {
        for (const day of this.generateMonthlyOccurrenceDaysUtc(year, month)) epochDays.push(monthStart + day - 1);
      } else {
        const day = this.originalDtstart.day;
        if (day <= this.daysInGregorianMonth(year, month)) epochDays.push(monthStart + day - 1);
      }
    }
    return epochDays;
  }

  private generateYearlyOccurrenceEpochsUtc(year: number): number[] {
    const days = this.generateYearlyOccurrenceDaysUtc(year);
    if (!days.every((day) => isSafeTemporalEpochMilliseconds(day * MS_PER_DAY))) return [];
    return this.timeSlots!.wallsForDays(0, days, this.opts.bySetPos);
  }

  private yearlyCandidateEvaluationCount(candidateCount: number): number {
    const positions = this.opts.bySetPos;
    if (!positions?.length) return candidateCount;

    let positiveLimit = 0;
    let negativeLimit = 0;
    for (const position of positions) {
      if (position > 0) positiveLimit = Math.max(positiveLimit, position);
      else negativeLimit = Math.max(negativeLimit, -position);
    }
    return Math.min(candidateCount, positiveLimit) + Math.min(candidateCount, negativeLimit);
  }

  private buildYearlyNumericQueryPlan(maximumCount: number): NumericQueryPlan | null {
    const interval = this.opts.interval!;
    const timeSlotOffsets = this.timeSlots;
    if (!timeSlotOffsets?.length) return null;
    if (this.opts.byMonth?.some((value) => typeof value !== 'number')) return null;
    if (this.opts.byYearDay || this.opts.byWeekNo) return null;

    const hasDateExpansion = Boolean(this.opts.byDay || this.opts.byMonthDay);
    const byMonthOnly = Boolean(this.opts.byMonth) && !hasDateExpansion;
    const simpleAnnual = !this.opts.byMonth && !hasDateExpansion;

    // Keep uncommon multi-slot implicit-date shapes on the general engine.
    if (simpleAnnual && timeSlotOffsets.length !== 1) return null;
    if (byMonthOnly && (timeSlotOffsets.length !== 1 || this.opts.bySetPos)) return null;
    if (
      this.hasOrdinalByDay &&
      !this.numericByMonths?.length &&
      (this.opts.byMonthDay || this.parsedByDayTokens?.some((token) => token.ord === 0))
    ) {
      return null;
    }

    const startYear = this.originalDtstart.year;
    const patternForPeriod = (periodIndex: number): GregorianPeriodPattern | null => {
      const yearDelta = periodIndex * interval;
      const year = startYear + yearDelta;
      if (!Number.isSafeInteger(yearDelta) || !Number.isSafeInteger(year)) return null;
      const nearBoundary = year <= -271_820 || year >= 275_759;
      const pattern = this.getGregorianYearlyPattern(year, nearBoundary);
      if (pattern.count === 0) return pattern;
      if (nearBoundary) {
        const jan1 = gregorianEpochDay(year, 1, 1);
        const firstDay = jan1 + pattern.dayOffsets[0]!;
        const lastDay = jan1 + pattern.dayOffsets[pattern.dayOffsets.length - 1]!;
        if (
          !isSafeTemporalEpochMilliseconds(firstDay * MS_PER_DAY) ||
          !isSafeTemporalEpochMilliseconds(lastDay * MS_PER_DAY)
        ) {
          return EMPTY_PERIOD_PATTERN;
        }
      }
      return pattern;
    };
    const baseDayForPeriod = (periodIndex: number): number =>
      gregorianEpochDay(startYear + periodIndex * interval, 1, 1);

    return this.buildCalendarNumericQueryPlan(
      'yearly',
      maximumCount,
      400 / gcd(interval, 400),
      patternForPeriod,
      baseDayForPeriod,
      hasDateExpansion,
    );
  }

  private buildNumericQueryPlan(): NumericQueryPlan | null {
    const maximumCount = this.opts.count;
    const interval = this.opts.interval;
    if (
      maximumCount === undefined ||
      !Number.isSafeInteger(maximumCount) ||
      maximumCount <= 0 ||
      !Number.isSafeInteger(interval) ||
      interval! <= 0 ||
      !Number.isSafeInteger(this.maxIterations) ||
      this.maxIterations <= 0 ||
      this.maxCandidateEvaluations !== 1_000_000 ||
      this.includeDtstart ||
      this.opts.rscale !== undefined ||
      !this.canUseEpochMillisecondsPrecisionFlag ||
      this.originalDtstart.timeZoneId !== this.tzid ||
      !['iso8601', 'gregory'].includes(this.originalDtstart.calendarId)
    ) {
      return null;
    }

    const hasCalendarFilters = Boolean(
      this.opts.byMonth || this.opts.byMonthDay || this.opts.byYearDay || this.opts.byWeekNo || this.opts.bySetPos,
    );

    switch (this.opts.freq) {
      case 'HOURLY':
      case 'MINUTELY':
      case 'SECONDLY':
        if (hasCalendarFilters || this.opts.byDay || this.opts.byHour || this.opts.byMinute || this.opts.bySecond) {
          return null;
        }
        return this.buildFixedStepNumericQueryPlan(maximumCount);
      case 'DAILY':
        if (hasCalendarFilters || this.hasOrdinalByDay) return null;
        return this.buildDailyNumericQueryPlan(maximumCount);
      case 'WEEKLY':
        if (hasCalendarFilters || this.hasOrdinalByDay) return null;
        return this.buildWeeklyNumericQueryPlan(maximumCount);
      case 'MONTHLY':
        if (this.opts.byYearDay || this.opts.byWeekNo || !(this.opts.byDay || this.opts.byMonthDay)) {
          return null;
        }
        return this.buildMonthlyNumericQueryPlan(maximumCount);
      case 'YEARLY':
        return this.buildYearlyNumericQueryPlan(maximumCount);
      default:
        return null;
    }
  }

  private getNumericQueryPlan(): NumericQueryPlan | null {
    if (this.numericQueryPlanCache !== undefined) {
      return this.numericQueryPlanCache;
    }
    try {
      this.numericQueryPlanCache = this.buildNumericQueryPlan();
      // An explicit DTSTART may name the later side of a fold; wall-clock
      // rank/select resolves ambiguities to the earlier instant.
      if (
        this.numericQueryPlanCache &&
        this.tzid !== 'UTC' &&
        this.resolveNumericWallMilliseconds(this.wallMsOf(this.originalDtstart)) !==
          this.originalDtstart.epochMilliseconds
      ) {
        this.numericQueryPlanCache = null;
      }
    } catch {
      // The optimized path is deliberately conservative. Unsupported Intl
      // ranges or numeric edge cases fall back to the existing engine.
      this.numericQueryPlanCache = null;
    }
    return this.numericQueryPlanCache;
  }

  /**
   * Build the period plan for a rule without COUNT. Eligibility mirrors the
   * COUNT plans above, and periods reuse their calendar generators.
   */
  private buildPeriodQueryPlan(): PeriodQueryPlan | null {
    const interval = this.opts.interval!;
    if (
      this.opts.count !== undefined ||
      !Number.isSafeInteger(interval) ||
      interval <= 0 ||
      !Number.isSafeInteger(this.maxIterations) ||
      this.maxIterations <= 2 * PERIOD_ITERATION_SLACK ||
      this.maxCandidateEvaluations !== 1_000_000 ||
      this.includeDtstart ||
      this.opts.rscale !== undefined ||
      !this.canUseEpochMillisecondsPrecisionFlag ||
      this.originalDtstart.timeZoneId !== this.tzid ||
      !['iso8601', 'gregory'].includes(this.originalDtstart.calendarId)
    ) {
      return null;
    }

    const {freq, byDay, byMonth, byMonthDay, byYearDay, byWeekNo, bySetPos} = this.opts;
    const hasCalendarFilters = Boolean(byMonth || byMonthDay || byYearDay || byWeekNo || bySetPos);
    const hasTimeFilters = Boolean(this.opts.byHour || this.opts.byMinute || this.opts.bySecond);
    if (freq === 'HOURLY' || freq === 'MINUTELY' || freq === 'SECONDLY') {
      if (hasCalendarFilters || byDay || hasTimeFilters) return null;
      // rawAdvance() skips a repeated named-zone hour for this one shape.
      const isNamedZone =
        !['UTC', 'Etc/UTC', 'Etc/GMT'].includes(this.tzid) && !/^[-+]\d{2}:?\d{2}(?::?\d{2})?$/.test(this.tzid);
      if (isNamedZone && freq === 'HOURLY' && interval === 1) return null;
      const unit = freq === 'HOURLY' ? MS_PER_HOUR : freq === 'MINUTELY' ? MS_PER_MINUTE : MS_PER_SECOND;
      const stepMilliseconds = unit * interval;
      if (!Number.isSafeInteger(stepMilliseconds)) return null;
      return {stepMilliseconds, candidatesPerPeriod: 1, periodOfWall: () => 0};
    }

    const startWallMilliseconds =
      this.tzid === 'UTC' ? this.originalDtstart.epochMilliseconds : this.wallMsOf(this.originalDtstart);
    const startEpochDay = Math.floor(startWallMilliseconds / MS_PER_DAY);
    const slots = this.timeSlots;

    switch (freq) {
      case 'DAILY': {
        if (byYearDay || byWeekNo || this.hasOrdinalByDay || !slots?.length) return null;
        if (byMonth?.some((value) => typeof value !== 'number')) return null;
        const allowedDays = this.simpleByDayIsoDays;
        if (
          allowedDays?.length &&
          this.findFirstMatchingDailyStep(isoDayOfWeekOfEpochDay(startEpochDay), interval, allowedDays) === null
        ) {
          return null;
        }
        const allowedDayMask = this.simpleByDayMask;
        const monthMaskVal = this.numericByMonthMask;
        const hasMonthOrMonthDay = Boolean(monthMaskVal !== 0 || byMonthDay?.length);
        const daySelected = bySetPos?.length ? selectedPeriodIndices(slots.length, bySetPos) : undefined;
        const singleDayPattern: GregorianPeriodPattern = {
          dayOffsets: [0],
          candidates: slots.length,
          count: daySelected ? daySelected.length : slots.length,
          selected: daySelected,
        };
        return {
          candidatesPerPeriod: bySetPos?.length ? 2 * slots.length : slots.length,
          periodOfWall: (wall) => Math.floor((Math.floor(wall / MS_PER_DAY) - startEpochDay) / interval),
          patternForPeriod: (period) => {
            const epochDay = startEpochDay + period * interval;
            if (!Number.isSafeInteger(epochDay)) return null;
            if (allowedDayMask !== 0 && (allowedDayMask & (1 << (isoDayOfWeekOfEpochDay(epochDay) - 1))) === 0) {
              return EMPTY_PERIOD_PATTERN;
            }
            if (hasMonthOrMonthDay) {
              const civil = gregorianCivilOfEpochDay(epochDay);
              if (monthMaskVal !== 0 && (monthMaskVal & (1 << civil.month)) === 0) return EMPTY_PERIOD_PATTERN;
              if (byMonthDay && !matchesNumericList(civil.day, byMonthDay, civil.daysInMonth)) {
                return EMPTY_PERIOD_PATTERN;
              }
            }
            return singleDayPattern;
          },
          baseDayForPeriod: (period) => startEpochDay + period * interval,
          rankedPeriodWallSpan: bySetPos?.length
            ? (period) => {
                const epochDay = startEpochDay + period * interval;
                if (!Number.isSafeInteger(epochDay)) return null;
                const startMs = epochDay * MS_PER_DAY;
                return [startMs, startMs + MS_PER_DAY];
              }
            : undefined,
        };
      }
      case 'WEEKLY': {
        if (hasCalendarFilters || this.hasOrdinalByDay || !slots?.length) return null;
        const startDayOfWeek = isoDayOfWeekOfEpochDay(startEpochDay);
        const wkstDay = weekdayToIsoDay[extractWeekdayToken(this.opts.wkst || 'MO') ?? 'MO'] ?? 1;
        const targetDays = byDay ? [...(this.allByDayIsoDays ?? [])] : [startDayOfWeek];
        const dayOffsets = targetDays.map((day) => (day - wkstDay + 7) % 7).sort((a, b) => a - b);
        if (dayOffsets.length === 0) return null;
        const firstWeekStartDay = startEpochDay - ((startDayOfWeek - wkstDay + 7) % 7);
        const periodDays = 7 * interval;
        const weeklyPattern: GregorianPeriodPattern = {
          dayOffsets,
          candidates: dayOffsets.length * slots.length,
          count: dayOffsets.length * slots.length,
        };
        return {
          candidatesPerPeriod: dayOffsets.length * slots.length,
          periodOfWall: (wall) => Math.floor((Math.floor(wall / MS_PER_DAY) - firstWeekStartDay) / periodDays),
          patternForPeriod: (period) => {
            const weekStartDay = firstWeekStartDay + period * periodDays;
            if (!Number.isSafeInteger(weekStartDay)) return null;
            return weeklyPattern;
          },
          baseDayForPeriod: (period) => firstWeekStartDay + period * periodDays,
        };
      }
      case 'MONTHLY': {
        if (byYearDay || byWeekNo || !slots?.length) return null;
        if (byMonth?.some((value) => typeof value !== 'number')) return null;
        const startMonthIndex = this.originalDtstart.year * 12 + (this.originalDtstart.month - 1);
        return {
          candidatesPerPeriod: 2 * 31 * slots.length,
          periodOfWall: (wall) => {
            const {year, month} = gregorianYearMonthOfEpochDay(Math.floor(wall / MS_PER_DAY));
            return Math.floor((year * 12 + month - 1 - startMonthIndex) / interval);
          },
          patternForPeriod: (period) => {
            const monthIndex = startMonthIndex + period * interval;
            if (!Number.isSafeInteger(monthIndex)) return null;
            const year = Math.floor(monthIndex / 12);
            const month = monthIndex - year * 12 + 1;
            if (year <= -271_820 || year >= 275_759) {
              const monthStartMs = gregorianEpochDay(year, month, 1) * MS_PER_DAY;
              if (!isSafeTemporalEpochMilliseconds(monthStartMs)) return null;
            }
            return this.getGregorianMonthlyPattern(year, month);
          },
          baseDayForPeriod: (period) => {
            const monthIndex = startMonthIndex + period * interval;
            const year = Math.floor(monthIndex / 12);
            const month = monthIndex - year * 12 + 1;
            return gregorianEpochDay(year, month, 1);
          },
          rankedPeriodWallSpan: bySetPos
            ? (period) => {
                const monthIndex = startMonthIndex + period * interval;
                if (!Number.isSafeInteger(monthIndex)) return null;
                const year = Math.floor(monthIndex / 12);
                const month = monthIndex - year * 12 + 1;
                const monthStartMs = gregorianEpochDay(year, month, 1) * MS_PER_DAY;
                if (!isSafeTemporalEpochMilliseconds(monthStartMs)) return null;
                const days = this.daysInGregorianMonth(year, month);
                return [monthStartMs, monthStartMs + days * MS_PER_DAY];
              }
            : undefined,
        };
      }
      case 'YEARLY': {
        if (byYearDay || byWeekNo || !slots?.length) return null;
        if (byMonth?.some((value) => typeof value !== 'number')) return null;
        // Keep the multi-slot implicit-date shapes the COUNT plan also leaves
        // to the general engine, and its ordinal-weekday restrictions.
        const hasDateExpansion = Boolean(byDay || byMonthDay);
        if (!hasDateExpansion && (slots.length !== 1 || (byMonth && bySetPos))) return null;
        if (
          this.hasOrdinalByDay &&
          !this.numericByMonths?.length &&
          (byMonthDay || this.parsedByDayTokens?.some((token) => token.ord === 0 || Math.abs(token.ord) > 52))
        ) {
          return null;
        }
        const startYear = this.originalDtstart.year;
        const yearOf = (period: number): number | null => {
          const year = startYear + period * interval;
          return Number.isSafeInteger(year) && year > -271_821 && year < 275_760 ? year : null;
        };
        return {
          candidatesPerPeriod: 2 * 366 * slots.length,
          periodOfWall: (wall) =>
            Math.floor((gregorianYearMonthOfEpochDay(Math.floor(wall / MS_PER_DAY)).year - startYear) / interval),
          patternForPeriod: (period) => {
            const year = yearOf(period);
            return year === null ? null : this.getGregorianYearlyPattern(year);
          },
          baseDayForPeriod: (period) => gregorianEpochDay(startYear + period * interval, 1, 1),
          rankedPeriodWallSpan: bySetPos
            ? (period) => {
                const year = yearOf(period);
                if (year === null) return null;
                return [gregorianEpochDay(year, 1, 1) * MS_PER_DAY, gregorianEpochDay(year + 1, 1, 1) * MS_PER_DAY];
              }
            : undefined,
        };
      }
    }
    return null;
  }

  private getPeriodQueryPlan(): PeriodQueryPlan | null {
    if (this.periodQueryPlanCache !== undefined) {
      return this.periodQueryPlanCache;
    }
    try {
      this.periodQueryPlanCache = this.buildPeriodQueryPlan();
      // An explicit DTSTART may name the later side of a fold; generated wall
      // times resolve ambiguities to the earlier instant.
      if (
        this.periodQueryPlanCache &&
        this.tzid !== 'UTC' &&
        this.resolveNumericWallMilliseconds(this.wallMsOf(this.originalDtstart)) !==
          this.originalDtstart.epochMilliseconds
      ) {
        this.periodQueryPlanCache = null;
      }
    } catch {
      this.periodQueryPlanCache = null;
    }
    return this.periodQueryPlanCache;
  }

  private findFirstMatchingDailyStep(startDayOfWeek: number, stepDays: number, allowedDays: number[]): number | null {
    let dayOfWeek = startDayOfWeek;
    for (let steps = 0; steps < 7; steps++) {
      if (allowedDays.includes(dayOfWeek)) {
        return steps;
      }
      dayOfWeek = addIsoDays(dayOfWeek, stepDays);
    }
    return null;
  }

  /** First instant an expanded path has to build: DTSTART, or the query's lower bound once it's later. */
  private firstExpandedEpochMs(queryLowerBound?: Temporal.ZonedDateTime): number {
    const startEpochMs = this.originalDtstart.epochMilliseconds;
    return queryLowerBound ? Math.max(startEpochMs, queryLowerBound.epochMilliseconds) : startEpochMs;
  }

  private allUtcFastPath(
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
    skipEmitBelowMs?: number,
  ): Temporal.ZonedDateTime[] | null {
    if (this.canUseUtcLinearFastPath()) {
      switch (this.opts.freq) {
        case 'DAILY':
          return this.opts.byHour || this.opts.byMinute || this.opts.bySecond
            ? this._allUtcDailyExpanded(queryLowerBound, iterator)
            : this._allUtcDailySimple(iterator);
        case 'HOURLY':
          return this._allUtcFixedStepSimple(NS_PER_HOUR * BigInt(this.opts.interval!), iterator);
        case 'MINUTELY':
          return this._allUtcFixedStepSimple(NS_PER_MINUTE * BigInt(this.opts.interval!), iterator);
        case 'SECONDLY':
          return this._allUtcFixedStepSimple(NS_PER_SECOND * BigInt(this.opts.interval!), iterator);
      }
    }

    if (this.canUseUtcMonthlyFastPath()) {
      return this._allUtcMonthlyByDayOrMonthDay(iterator, queryLowerBound);
    }

    if (this.canUseUtcWeeklyFastPath()) {
      return this.opts.byHour || this.opts.byMinute || this.opts.bySecond
        ? this._allUtcWeeklyExpanded(queryLowerBound, iterator)
        : this._allUtcWeeklySimple(iterator);
    }

    if (this.canUseUtcCalendarFastPaths() && !this.opts.rscale && this.canUseEpochMillisecondsPrecisionFlag) {
      return this._allGregorianCalendarFastPath(true, iterator, queryLowerBound, skipEmitBelowMs);
    }

    return null;
  }

  private _allUtcFixedStepSimple(
    stepNanoseconds: bigint,
    iterator?: InternalRRuleTemporalIterator,
  ): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return dates;
    }
    const maxIterations = this.maxIterations;
    const countLimit = this.opts.count;
    let iterationCount = 0;

    if (this.canUseUtcEpochMillisecondsPrecision()) {
      let currentMilliseconds = this.getOriginalDtstartEpochMs();
      const stepMilliseconds = Number(stepNanoseconds / NS_PER_MILLISECOND);
      const untilMilliseconds = this.opts.until?.epochMilliseconds;

      while (true) {
        if (++iterationCount > maxIterations) {
          throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
        }
        if (untilMilliseconds !== undefined && currentMilliseconds > untilMilliseconds) {
          break;
        }

        const zdt = this.utcZdtFromEpochMilliseconds(currentMilliseconds);
        if (iterator && !iterator(zdt, dates.length)) {
          break;
        }
        dates.push(zdt);
        if (countLimit !== undefined && dates.length >= countLimit) {
          break;
        }

        currentMilliseconds += stepMilliseconds;
      }

      return dates;
    }

    let currentNanoseconds = this.originalDtstart.epochNanoseconds;
    const untilNanoseconds = this.opts.until?.epochNanoseconds;

    while (true) {
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }
      if (untilNanoseconds !== undefined && currentNanoseconds > untilNanoseconds) {
        break;
      }

      const zdt = this.utcZdtFromEpochNanoseconds(currentNanoseconds);
      if (iterator && !iterator(zdt, dates.length)) {
        break;
      }
      dates.push(zdt);
      if (countLimit !== undefined && dates.length >= countLimit) {
        break;
      }

      currentNanoseconds += stepNanoseconds;
    }

    return dates;
  }

  private _allUtcDailySimple(iterator?: InternalRRuleTemporalIterator): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return dates;
    }

    const stepDays = this.opts.interval!;
    const allowedDays = this.simpleByDayIsoDays;
    const allowedMask = this.simpleByDayMask;
    const maxIterations = this.maxIterations;
    const countLimit = this.opts.count;
    const budgetLimit = this.maxCandidateEvaluations + (dates.length > 0 ? 1 : 0);
    let iterationCount = 0;

    if (this.canUseUtcEpochMillisecondsPrecision()) {
      const stepMilliseconds = stepDays * MS_PER_DAY;
      const untilMilliseconds = this.opts.until?.epochMilliseconds;
      let currentMilliseconds = this.getOriginalDtstartEpochMs();
      let currentDayOfWeek = this.originalDtstart.dayOfWeek;

      if (allowedDays?.length) {
        const firstMatchingStep = this.findFirstMatchingDailyStep(currentDayOfWeek, stepDays, allowedDays);
        if (firstMatchingStep === null) {
          return dates;
        }
        currentMilliseconds += firstMatchingStep * stepMilliseconds;
        currentDayOfWeek = addIsoDays(currentDayOfWeek, firstMatchingStep * stepDays);
      }

      while (true) {
        if (++iterationCount > maxIterations) {
          throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
        }
        if (untilMilliseconds !== undefined && currentMilliseconds > untilMilliseconds) {
          break;
        }

        if (allowedMask === 0 || (allowedMask & (1 << (currentDayOfWeek - 1))) !== 0) {
          if (iterator) {
            if (dates.length + 1 > budgetLimit) this.assertCandidateBudget(this.maxCandidateEvaluations + 1);
            const zdt = this.utcZdtFromEpochMilliseconds(currentMilliseconds);
            if (!iterator(zdt, dates.length)) break;
            dates.push(zdt);
          } else {
            dates.push(this.utcZdtFromEpochMilliseconds(currentMilliseconds));
            if (dates.length > budgetLimit) this.assertCandidateBudget(this.maxCandidateEvaluations + 1);
          }
          if (countLimit !== undefined && dates.length >= countLimit) {
            break;
          }
        }

        currentMilliseconds += stepMilliseconds;
        currentDayOfWeek = addIsoDays(currentDayOfWeek, stepDays);
      }

      return dates;
    }

    const stepNanoseconds = BigInt(stepDays) * NS_PER_DAY;
    const untilNanoseconds = this.opts.until?.epochNanoseconds;
    let currentNanoseconds = this.originalDtstart.epochNanoseconds;
    let currentDayOfWeek = this.originalDtstart.dayOfWeek;

    if (allowedDays?.length) {
      const firstMatchingStep = this.findFirstMatchingDailyStep(currentDayOfWeek, stepDays, allowedDays);
      if (firstMatchingStep === null) {
        return dates;
      }
      currentNanoseconds += BigInt(firstMatchingStep) * stepNanoseconds;
      currentDayOfWeek = addIsoDays(currentDayOfWeek, firstMatchingStep * stepDays);
    }

    while (true) {
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }
      if (untilNanoseconds !== undefined && currentNanoseconds > untilNanoseconds) {
        break;
      }

      if (allowedMask === 0 || (allowedMask & (1 << (currentDayOfWeek - 1))) !== 0) {
        if (iterator) {
          if (dates.length + 1 > budgetLimit) this.assertCandidateBudget(this.maxCandidateEvaluations + 1);
          const zdt = this.utcZdtFromEpochNanoseconds(currentNanoseconds);
          if (!iterator(zdt, dates.length)) break;
          dates.push(zdt);
        } else {
          dates.push(this.utcZdtFromEpochNanoseconds(currentNanoseconds));
          if (dates.length > budgetLimit) this.assertCandidateBudget(this.maxCandidateEvaluations + 1);
        }
        if (countLimit !== undefined && dates.length >= countLimit) {
          break;
        }
      }

      currentNanoseconds += stepNanoseconds;
      currentDayOfWeek = addIsoDays(currentDayOfWeek, stepDays);
    }

    return dates;
  }

  private _allUtcDailyExpanded(
    queryLowerBound?: Temporal.ZonedDateTime,
    iterator?: InternalRRuleTemporalIterator,
  ): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return dates;
    }

    const timeSlotOffsets = this.timeSlots!;
    const slotCount = timeSlotOffsets.length;
    const startMilliseconds = this.getOriginalDtstartEpochMs();
    const firstMilliseconds = this.firstExpandedEpochMs(queryLowerBound);
    const untilMilliseconds = this.opts.until?.epochMilliseconds;
    const lastEpochDay = untilMilliseconds !== undefined ? Math.floor(untilMilliseconds / MS_PER_DAY) : undefined;
    const stepDays = this.opts.interval!;
    const allowedDays = this.simpleByDayIsoDays;
    const allowedMask = this.simpleByDayMask;
    const maxIterations = this.maxIterations;
    const countLimit = this.opts.count;
    const budgetLimit = this.maxCandidateEvaluations + (dates.length > 0 ? 1 : 0);
    let epochDay = Math.floor(startMilliseconds / MS_PER_DAY);
    let dayOfWeek = this.originalDtstart.dayOfWeek;

    if (allowedDays?.length) {
      const firstMatchingStep = this.findFirstMatchingDailyStep(dayOfWeek, stepDays, allowedDays);
      if (firstMatchingStep === null) {
        return dates;
      }
      const firstMatchingDayOffset = firstMatchingStep * stepDays;
      epochDay += firstMatchingDayOffset;
      dayOfWeek = addIsoDays(dayOfWeek, firstMatchingDayOffset);
    }

    let iterationCount = 0;
    while (true) {
      if (lastEpochDay !== undefined && epochDay > lastEpochDay) {
        return dates;
      }
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }

      if (allowedMask === 0 || (allowedMask & (1 << (dayOfWeek - 1))) !== 0) {
        const dayStartMilliseconds = epochDay * MS_PER_DAY;
        const firstSlot = timeSlotOffsets.lowerBound(firstMilliseconds - dayStartMilliseconds);
        for (let slot = firstSlot; slot < slotCount; slot++) {
          const occurrenceMilliseconds = dayStartMilliseconds + timeSlotOffsets.at(slot);
          if (untilMilliseconds !== undefined && occurrenceMilliseconds > untilMilliseconds) {
            return dates;
          }
          if (iterator) {
            if (dates.length + 1 > budgetLimit) this.assertCandidateBudget(this.maxCandidateEvaluations + 1);
            const zdt = this.utcZdtFromEpochMilliseconds(occurrenceMilliseconds);
            if (!iterator(zdt, dates.length)) return dates;
            dates.push(zdt);
          } else {
            dates.push(this.utcZdtFromEpochMilliseconds(occurrenceMilliseconds));
            if (dates.length > budgetLimit) this.assertCandidateBudget(this.maxCandidateEvaluations + 1);
          }
          if (countLimit !== undefined && dates.length >= countLimit) {
            return dates;
          }
        }
      }

      epochDay += stepDays;
      dayOfWeek = addIsoDays(dayOfWeek, stepDays);
    }
  }

  private _allUtcWeeklySimple(iterator?: InternalRRuleTemporalIterator): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return dates;
    }

    const start = this.originalDtstart;
    const wkstToken = extractWeekdayToken(this.opts.wkst || 'MO') ?? 'MO';
    const wkstDay = weekdayToIsoDay[wkstToken] ?? 1;
    const targetDays = this.opts.byDay ? [...(this.allByDayIsoDays ?? [])] : [start.dayOfWeek];
    const dayOffsets = targetDays.map((day) => (day - wkstDay + 7) % 7).sort((a, b) => a - b);
    const weekStartOffset = (start.dayOfWeek - wkstDay + 7) % 7;
    const maxIterations = this.maxIterations;
    const countLimit = this.opts.count;
    const budgetLimit = this.maxCandidateEvaluations + (dates.length > 0 ? 1 : 0);
    let iterationCount = 0;

    if (this.canUseUtcEpochMillisecondsPrecision()) {
      const startMilliseconds = this.getOriginalDtstartEpochMs();
      const untilMilliseconds = this.opts.until?.epochMilliseconds;
      const weekStepMilliseconds = this.opts.interval! * MS_PER_WEEK;
      let weekStartMilliseconds = startMilliseconds - weekStartOffset * MS_PER_DAY;
      const dayCount = dayOffsets.length;

      while (true) {
        if (++iterationCount > maxIterations) {
          throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
        }
        for (let i = 0; i < dayCount; i++) {
          const occurrenceMilliseconds = weekStartMilliseconds + dayOffsets[i]! * MS_PER_DAY;

          if (occurrenceMilliseconds < startMilliseconds) {
            continue;
          }

          if (untilMilliseconds !== undefined && occurrenceMilliseconds > untilMilliseconds) {
            return dates;
          }

          if (iterator) {
            if (dates.length + 1 > budgetLimit) this.assertCandidateBudget(this.maxCandidateEvaluations + 1);
            const zdt = this.utcZdtFromEpochMilliseconds(occurrenceMilliseconds);
            if (!iterator(zdt, dates.length)) return dates;
            dates.push(zdt);
          } else {
            dates.push(this.utcZdtFromEpochMilliseconds(occurrenceMilliseconds));
            if (dates.length > budgetLimit) this.assertCandidateBudget(this.maxCandidateEvaluations + 1);
          }
          if (countLimit !== undefined && dates.length >= countLimit) {
            return dates;
          }
        }

        weekStartMilliseconds += weekStepMilliseconds;
      }
    }

    const startNanoseconds = start.epochNanoseconds;
    const untilNanoseconds = this.opts.until?.epochNanoseconds;
    const weekStepNanoseconds = BigInt(this.opts.interval!) * NS_PER_WEEK;
    let weekStartNanoseconds = startNanoseconds - BigInt(weekStartOffset) * NS_PER_DAY;

    while (true) {
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }
      for (const dayOffset of dayOffsets) {
        const occurrenceNanoseconds = weekStartNanoseconds + BigInt(dayOffset) * NS_PER_DAY;

        if (occurrenceNanoseconds < startNanoseconds) {
          continue;
        }

        if (untilNanoseconds !== undefined && occurrenceNanoseconds > untilNanoseconds) {
          return dates;
        }

        if (iterator) {
          if (dates.length + 1 > budgetLimit) this.assertCandidateBudget(this.maxCandidateEvaluations + 1);
          const zdt = this.utcZdtFromEpochNanoseconds(occurrenceNanoseconds);
          if (!iterator(zdt, dates.length)) return dates;
          dates.push(zdt);
        } else {
          dates.push(this.utcZdtFromEpochNanoseconds(occurrenceNanoseconds));
          if (dates.length > budgetLimit) this.assertCandidateBudget(this.maxCandidateEvaluations + 1);
        }
        if (countLimit !== undefined && dates.length >= countLimit) {
          return dates;
        }
      }

      weekStartNanoseconds += weekStepNanoseconds;
    }
  }

  private _allUtcWeeklyExpanded(
    queryLowerBound?: Temporal.ZonedDateTime,
    iterator?: InternalRRuleTemporalIterator,
  ): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return dates;
    }

    const start = this.originalDtstart;
    const startMilliseconds = this.getOriginalDtstartEpochMs();
    const firstMilliseconds = this.firstExpandedEpochMs(queryLowerBound);
    const startEpochDay = Math.floor(startMilliseconds / MS_PER_DAY);
    const untilMilliseconds = this.opts.until?.epochMilliseconds;
    const lastEpochDay = untilMilliseconds !== undefined ? Math.floor(untilMilliseconds / MS_PER_DAY) : undefined;
    const timeSlotOffsets = this.timeSlots!;
    const slotCount = timeSlotOffsets.length;
    const wkstToken = extractWeekdayToken(this.opts.wkst || 'MO') ?? 'MO';
    const wkstDay = weekdayToIsoDay[wkstToken] ?? 1;
    const targetDays = this.opts.byDay ? [...(this.allByDayIsoDays ?? [])] : [start.dayOfWeek];
    const dayOffsets = targetDays.map((day) => (day - wkstDay + 7) % 7).sort((a, b) => a - b);
    const dayCount = dayOffsets.length;
    const weekStartOffset = (start.dayOfWeek - wkstDay + 7) % 7;
    const stepDaysPerWeek = this.opts.interval! * 7;
    const maxIterations = this.maxIterations;
    const countLimit = this.opts.count;
    const budgetLimit = this.maxCandidateEvaluations + (dates.length > 0 ? 1 : 0);

    let weekStartDay = startEpochDay - weekStartOffset;
    let iterationCount = 0;
    while (true) {
      if (lastEpochDay !== undefined && weekStartDay > lastEpochDay) {
        return dates;
      }
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }
      for (let i = 0; i < dayCount; i++) {
        const dayStartMilliseconds = (weekStartDay + dayOffsets[i]!) * MS_PER_DAY;
        const firstSlot = timeSlotOffsets.lowerBound(firstMilliseconds - dayStartMilliseconds);
        for (let slot = firstSlot; slot < slotCount; slot++) {
          const occurrenceMilliseconds = dayStartMilliseconds + timeSlotOffsets.at(slot);
          if (untilMilliseconds !== undefined && occurrenceMilliseconds > untilMilliseconds) {
            return dates;
          }
          if (iterator) {
            if (dates.length + 1 > budgetLimit) this.assertCandidateBudget(this.maxCandidateEvaluations + 1);
            const zdt = this.utcZdtFromEpochMilliseconds(occurrenceMilliseconds);
            if (!iterator(zdt, dates.length)) return dates;
            dates.push(zdt);
          } else {
            dates.push(this.utcZdtFromEpochMilliseconds(occurrenceMilliseconds));
            if (dates.length > budgetLimit) this.assertCandidateBudget(this.maxCandidateEvaluations + 1);
          }
          if (countLimit !== undefined && dates.length >= countLimit) {
            return dates;
          }
        }
      }
      weekStartDay += stepDaysPerWeek;
    }
  }

  private hasSingleExpandedTimeSlot(): boolean {
    return (
      (this.opts.byHour?.length ?? 1) === 1 &&
      (this.opts.byMinute?.length ?? 1) === 1 &&
      (this.opts.bySecond?.length ?? 1) === 1
    );
  }

  private buildMonthlyOccurrenceOnDay(monthStart: Temporal.ZonedDateTime, day: number): Temporal.ZonedDateTime {
    const base = monthStart.day === day ? monthStart : monthStart.with({day});
    return this.applyTimeOverride(base);
  }

  private applyBySetPosToSortedList<T>(list: T[]): T[] {
    const {bySetPos} = this.opts;
    if (!bySetPos || !bySetPos.length || list.length === 0) return list;

    const out: T[] = [];
    const len = list.length;
    for (const pos of bySetPos) {
      const idx = pos > 0 ? pos - 1 : len + pos;
      if (idx >= 0 && idx < len) out.push(list[idx]!);
    }
    return out;
  }

  private isGregorianLeapYear(year: number): boolean {
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  }

  private daysInGregorianMonth(year: number, month: number): number {
    if (month === 2 && this.isGregorianLeapYear(year)) {
      return 29;
    }
    return GREGORIAN_MONTH_LENGTHS[month - 1]!;
  }

  private gregorianIsoDayOfWeek(year: number, month: number, day: number): number {
    let adjustedYear = year;
    if (month < 3) adjustedYear -= 1;
    const rawSundayZero =
      (adjustedYear +
        Math.floor(adjustedYear / 4) -
        Math.floor(adjustedYear / 100) +
        Math.floor(adjustedYear / 400) +
        GREGORIAN_WEEKDAY_OFFSETS[month - 1]! +
        day) %
      7;
    const sundayZero = (rawSundayZero + 7) % 7;
    return sundayZero === 0 ? 7 : sundayZero;
  }

  private monthIndexToYearMonth(monthIndex: number): {year: number; month: number} {
    const year = Math.floor(monthIndex / 12);
    return {
      year,
      month: monthIndex - year * 12 + 1,
    };
  }

  private getGregorianMonthlyPattern(year: number, month: number): GregorianPeriodPattern {
    if (this.numericByMonthMask !== 0 && (this.numericByMonthMask & (1 << month)) === 0) {
      return EMPTY_PERIOD_PATTERN;
    }

    const lastDay = this.daysInGregorianMonth(year, month);
    const slots = this.timeSlots!;
    if (!this.opts.byDay && !this.opts.byMonthDay) {
      const day = this.originalDtstart.day;
      if (day > lastDay) return EMPTY_PERIOD_PATTERN;
      const key = lastDay - 28;
      const patterns = (this.gregorianPeriodPatterns ??= []);
      let pattern = patterns[key];
      if (!pattern) {
        const dayOffsets = [day - 1];
        const candidates = slots.length;
        const positions = this.opts.bySetPos;
        if (positions?.length) {
          const selected = selectedPeriodIndices(candidates, positions);
          pattern = {dayOffsets, candidates, count: selected.length, selected};
        } else {
          pattern = {dayOffsets, candidates, count: candidates};
        }
        patterns[key] = pattern;
      }
      return pattern;
    }

    // Once BYMONTH admits a month, its length and starting weekday determine
    // every BYDAY/BYMONTHDAY hit. There are only 4 x 7 such Gregorian months.
    const firstDayOfWeek = this.opts.byDay ? this.gregorianIsoDayOfWeek(year, month, 1) : 1;
    const key = (lastDay - 28) * 7 + firstDayOfWeek - 1;
    const patterns = (this.gregorianPeriodPatterns ??= []);
    let pattern = patterns[key];
    if (!pattern) {
      const days = this.expandedMonthDays(lastDay, firstDayOfWeek);
      if (days.length === 0) {
        pattern = EMPTY_PERIOD_PATTERN;
      } else {
        const dayOffsets = new Array<number>(days.length);
        for (let i = 0; i < days.length; i++) dayOffsets[i] = days[i]! - 1;
        const candidates = dayOffsets.length * slots.length;
        const positions = this.opts.bySetPos;
        if (positions?.length) {
          const selected = selectedPeriodIndices(candidates, positions);
          pattern = {dayOffsets, candidates, count: selected.length, selected};
        } else {
          pattern = {dayOffsets, candidates, count: candidates};
        }
      }
      patterns[key] = pattern;
    }
    return pattern;
  }

  private matchesYearlyByDayInteger(
    dow: number,
    dayInMonth: number,
    daysInMonth: number,
    dayOfYear: number,
    daysInYear: number,
  ): boolean {
    if (!this.opts.byDay) return true;
    const tokens = this.parsedByDayTokens;
    if (!tokens?.length) return false;
    const useMonth = Boolean(this.opts.byMonth);
    const position = useMonth ? dayInMonth : dayOfYear;
    const length = useMonth ? daysInMonth : daysInYear;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (dow !== token.isoDay) continue;
      if (token.ord === 0) return true;
      const nth = token.ord > 0 ? Math.ceil(position / 7) : -Math.ceil((length - position + 1) / 7);
      if (nth === token.ord) return true;
    }
    return false;
  }

  /**
   * INTERVAL and BYSETPOS operate on calendar years. A date's week number,
   * including a negative number, belongs to the year containing the week's
   * fourth day. Only the two partial weeks can reference another week-year.
   */
  private yearlyWeekOffsets(
    firstDow: number,
    daysInYear: number,
    prevDays: number,
    nextDays: number,
    limitWeekDays: boolean,
  ): number[] {
    const weeks = this.opts.byWeekNo!;
    const wkst = weekdayToIsoDay[(this.opts.wkst || 'MO') as Weekday]!;
    const first = firstWeekOffset(firstDow, wkst);
    const nextDow = addIsoDays(firstDow, daysInYear);
    const next = daysInYear + firstWeekOffset(nextDow, wkst);
    const weekCount = (next - first) / 7;
    const weekdays = this.opts.byDay?.length
      ? (this.allByDayIsoDays ?? [])
      : limitWeekDays
        ? [1, 2, 3, 4, 5, 6, 7]
        : [this.originalDtstart.dayOfWeek];
    const deltas = weekdays.map((dow) => (dow - wkst + 7) % 7);
    const offsets: number[] = [];
    const addWeek = (start: number) => {
      for (const delta of deltas) {
        const offset = start + delta;
        if (offset >= 0 && offset < daysInYear) offsets.push(offset);
      }
    };

    if (first > 0) {
      const prev = firstWeekOffset(addIsoDays(firstDow, -prevDays), wkst) - prevDays;
      const prevWeeks = (first - prev) / 7;
      if (matchesNumericList(prevWeeks, weeks, prevWeeks)) addWeek(first - 7);
    }
    for (const week of weeks) {
      const index = week > 0 ? week - 1 : weekCount + week;
      if (index >= 0 && index < weekCount) addWeek(first + index * 7);
    }
    if (next < daysInYear) {
      const following = daysInYear + nextDays + firstWeekOffset(addIsoDays(nextDow, nextDays), wkst);
      if (matchesNumericList(1, weeks, (following - next) / 7)) addWeek(next);
    }
    return offsets;
  }

  private buildGregorianYearlyDayOffsets(year: number, isLeap: boolean, jan1Dow: number): number[] {
    const daysInYear = isLeap ? 366 : 365;
    const cum = isLeap ? GREGORIAN_CUMULATIVE_DAYS_LEAP : GREGORIAN_CUMULATIVE_DAYS_COMMON;
    const {byDay, byMonth, byMonthDay, byYearDay, byWeekNo} = this.opts;
    const monthMaskVal = this.numericByMonthMask;
    const limitYearDays = Boolean(byYearDay) && !byWeekNo;
    const limitWeekDays = Boolean(byWeekNo) && Boolean(byMonthDay || byYearDay);

    let offsets: number[] = [];

    if (byDay && !this.hasOrdinalByDay && !byMonth && !byMonthDay && !byYearDay && !byWeekNo) {
      // Weekdays repeat across month boundaries. A yearly pattern needs no month tables for this rule.
      let dow = jan1Dow;
      for (let day = 0; day < daysInYear; day++) {
        if (this.allByDayMask & (1 << (dow - 1))) offsets.push(day);
        dow = dow === 7 ? 1 : dow + 1;
      }
      return offsets;
    }

    if (this.hasOrdinalByDay && !byMonth && !byWeekNo && !limitYearDays) {
      const dec31Dow = addIsoDays(jan1Dow, daysInYear - 1);
      const tokens = this.parsedByDayTokens ?? [];
      for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]!;
        if (token.ord === 0) {
          let offset = (token.isoDay - jan1Dow + 7) % 7;
          while (offset < daysInYear) {
            offsets.push(offset);
            offset += 7;
          }
        } else {
          const offset =
            token.ord > 0
              ? ((token.isoDay - jan1Dow + 7) % 7) + 7 * (token.ord - 1)
              : daysInYear - 1 - ((dec31Dow - token.isoDay + 7) % 7) + 7 * (token.ord + 1);
          if (offset >= 0 && offset < daysInYear) offsets.push(offset);
        }
      }
      if (byMonthDay?.length) {
        let write = 0;
        for (let i = 0; i < offsets.length; i++) {
          const offset = offsets[i]!;
          const {day, daysInMonth} = gregorianMonthDayOfYearDay(isLeap, offset + 1);
          if (matchesNumericList(day, byMonthDay, daysInMonth)) offsets[write++] = offset;
        }
        offsets.length = write;
      }
    } else if (!byYearDay && !byWeekNo) {
      const hasDateExpansion = Boolean(byDay || byMonthDay);
      const months = this.numericByMonths?.length
        ? [...this.numericByMonths].sort((a, b) => a - b)
        : hasDateExpansion
          ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
          : [this.originalDtstart.month];
      for (let mIdx = 0; mIdx < months.length; mIdx++) {
        const month = months[mIdx]!;
        const monthStartOffset = cum[month - 1]!;
        const lastDay = cum[month]! - monthStartOffset;
        if (hasDateExpansion) {
          const firstDow = byDay ? addIsoDays(jan1Dow, monthStartOffset) : 1;
          const key = (lastDay - 28) * 7 + firstDow - 1;
          const monthPatterns = (this.gregorianMonthDayPatterns ??= []);
          const monthDays = (monthPatterns[key] ??= this.expandedMonthDays(lastDay, firstDow));
          for (let i = 0; i < monthDays.length; i++) {
            offsets.push(monthStartOffset + monthDays[i]! - 1);
          }
        } else {
          const day = this.originalDtstart.day;
          if (day <= lastDay) offsets.push(monthStartOffset + day - 1);
        }
      }
    }

    if (byYearDay && !limitWeekDays) {
      for (let i = 0; i < byYearDay.length; i++) {
        const d = byYearDay[i]!;
        const dayNum = d > 0 ? d : daysInYear + d + 1;
        if (dayNum <= 0 || dayNum > daysInYear) continue;
        const {month, day, daysInMonth} = gregorianMonthDayOfYearDay(isLeap, dayNum);
        if (monthMaskVal !== 0 && (monthMaskVal & (1 << month)) === 0) continue;
        if (limitYearDays) {
          if (byMonthDay && !matchesNumericList(day, byMonthDay, daysInMonth)) continue;
          const dow = addIsoDays(jan1Dow, dayNum - 1);
          if (!this.matchesYearlyByDayInteger(dow, day, daysInMonth, dayNum, daysInYear)) continue;
        }
        offsets.push(dayNum - 1);
      }
    }

    if (byWeekNo) {
      offsets = this.yearlyWeekOffsets(
        jan1Dow,
        daysInYear,
        this.isGregorianLeapYear(year - 1) ? 366 : 365,
        this.isGregorianLeapYear(year + 1) ? 366 : 365,
        limitWeekDays,
      );
      if (monthMaskVal || limitWeekDays) {
        let write = 0;
        for (const offset of offsets) {
          if (byYearDay && !matchesNumericList(offset + 1, byYearDay, daysInYear)) continue;
          if (monthMaskVal || byMonthDay) {
            const {month, day, daysInMonth} = gregorianMonthDayOfYearDay(isLeap, offset + 1);
            if (monthMaskVal && (monthMaskVal & (1 << month)) === 0) continue;
            if (byMonthDay && !matchesNumericList(day, byMonthDay, daysInMonth)) continue;
          }
          offsets[write++] = offset;
        }
        offsets.length = write;
      }
    }

    if (offsets.length > 1) {
      offsets.sort((a, b) => a - b);
      let distinct = 1;
      for (let i = 1; i < offsets.length; i++) {
        if (offsets[i] !== offsets[distinct - 1]) offsets[distinct++] = offsets[i]!;
      }
      offsets.length = distinct;
    }
    return offsets;
  }

  private getGregorianYearlyPattern(
    year: number,
    fullDays = false,
    scanPatterns?: Array<GregorianPeriodPattern | undefined>,
  ): GregorianPeriodPattern {
    const isLeap = this.isGregorianLeapYear(year);
    const jan1Dow = this.gregorianIsoDayOfWeek(year, 1, 1);
    const patterns = fullDays ? undefined : (scanPatterns ?? (this.gregorianPeriodPatterns ??= []));
    let key = (isLeap ? 7 : 0) + jan1Dow - 1;
    if (this.opts.byWeekNo && !isLeap) {
      // With Monday weeks, a Saturday Jan 1 can be in week 52 or 53, and a
      // Tuesday Jan 1 can end its year in week -52 or -53. Only those two
      // layouts need a second pattern when the neighboring year is a leap year.
      const wkst = weekdayToIsoDay[(this.opts.wkst || 'MO') as Weekday]!;
      const day = ((jan1Dow - wkst + 7) % 7) + 1;
      if (day === 6 && this.isGregorianLeapYear(year - 1)) key = 14;
      if (day === 2 && this.isGregorianLeapYear(year + 1)) key = 15;
    }
    const cached = patterns?.[key];
    if (cached) return cached;

    let days = this.buildGregorianYearlyDayOffsets(year, isLeap, jan1Dow);
    const slots = this.timeSlots!.length;
    const candidates = days.length * slots;
    const positions = this.opts.bySetPos;
    let pattern = EMPTY_PERIOD_PATTERN;
    if (candidates && positions?.length) {
      if (!fullDays) {
        // Each rank can only select from the prefix or suffix of the candidate list.
        // Keep complete days so partial-day positions still index the correct time slot.
        let first = 0;
        let last = 0;
        for (const position of positions) {
          first = Math.max(first, position);
          last = Math.max(last, -position);
        }
        const firstDays = Math.ceil(first / slots);
        const lastDays = Math.ceil(last / slots);
        if (firstDays + lastDays < days.length) {
          days = days.slice(0, firstDays).concat(days.slice(days.length - lastDays));
        }
      }
      const selected = selectedPeriodIndices(days.length * slots, positions);
      pattern = {dayOffsets: days, candidates, count: selected.length, selected};
    } else if (candidates) {
      pattern = {dayOffsets: days, candidates, count: candidates};
    }
    if (patterns) patterns[key] = pattern;
    return pattern;
  }

  private generateMonthlyOccurrenceDaysUtc(year: number, month: number): number[] {
    if (this.numericByMonthMask !== 0 && (this.numericByMonthMask & (1 << month)) === 0) {
      return [];
    }

    const lastDay = this.daysInGregorianMonth(year, month);
    if (!this.opts.byDay && !this.opts.byMonthDay) {
      const day = this.originalDtstart.day;
      return day <= lastDay ? [day] : [];
    }

    // Once BYMONTH admits a month, its length and starting weekday determine
    // every BYDAY/BYMONTHDAY hit. There are only 4 x 7 such Gregorian months.
    const firstDayOfWeek = this.opts.byDay ? this.gregorianIsoDayOfWeek(year, month, 1) : 1;
    const key = (lastDay - 28) * 7 + firstDayOfWeek - 1;
    const patterns = (this.gregorianMonthDayPatterns ??= []);
    return (patterns[key] ??= this.expandedMonthDays(lastDay, firstDayOfWeek));
  }

  private expandedMonthDays(lastDay: number, firstDayOfWeek: number): number[] {
    const byMonthDay = this.opts.byMonthDay;
    let byMonthDayHits: number[] = [];
    if (byMonthDay && byMonthDay.length > 0) {
      byMonthDayHits = byMonthDay
        .map((day) => (day > 0 ? day : lastDay + day + 1))
        .filter((day) => day >= 1 && day <= lastDay);
      byMonthDayHits = [...new Set(byMonthDayHits)].sort((a, b) => a - b);
    }

    const tokens = this.parsedByDayTokens;
    if (!tokens?.length) return byMonthDayHits;

    const lastDayOfWeek = addIsoDays(firstDayOfWeek, lastDay - 1);
    const byDayHits = new Set<number>();

    for (const {ord, isoDay} of tokens) {
      if (ord === 0) {
        let day = 1 + ((isoDay - firstDayOfWeek + 7) % 7);
        while (day <= lastDay) {
          byDayHits.add(day);
          day += 7;
        }
      } else {
        let day: number;
        if (ord > 0) {
          day = 1 + ((isoDay - firstDayOfWeek + 7) % 7) + 7 * (ord - 1);
        } else {
          const lastMatch = lastDay - ((lastDayOfWeek - isoDay + 7) % 7);
          day = lastMatch + 7 * (ord + 1);
        }

        if (day >= 1 && day <= lastDay) {
          byDayHits.add(day);
        }
      }
    }

    let finalDays = [...byDayHits].sort((a, b) => a - b);
    if (byMonthDay && byMonthDay.length > 0) {
      if (byMonthDayHits.length === 0) return [];
      const byMonthDayHitSet = new Set(byMonthDayHits);
      finalDays = finalDays.filter((day) => byMonthDayHitSet.has(day));
    }

    return finalDays;
  }

  private generateMonthlyOccurrenceEpochsUtc(year: number, month: number): number[] {
    const days = this.generateMonthlyOccurrenceDaysUtc(year, month);
    if (days.length === 0) return [];

    // Date.UTC treats years 0..99 as 1900..1999. Integer civil-date
    // conversion preserves the full proleptic Gregorian Temporal range.
    const monthStartDay = gregorianEpochDay(year, month, 1);
    if (!isSafeTemporalEpochMilliseconds(monthStartDay * MS_PER_DAY)) return [];
    return this.timeSlots!.wallsForDays(monthStartDay - 1, days, this.opts.bySetPos);
  }

  private _allUtcMonthlyByDayOrMonthDay(
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
  ): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return dates;
    }

    const startMilliseconds = this.getOriginalDtstartEpochMs();
    const lowerBoundMs = queryLowerBound
      ? Math.max(startMilliseconds, queryLowerBound.epochMilliseconds)
      : startMilliseconds;
    const untilMilliseconds = this.opts.until?.epochMilliseconds;
    const lastMonthIndex =
      untilMilliseconds !== undefined
        ? (() => {
            const {year, month} = gregorianYearMonthOfEpochDay(Math.floor(untilMilliseconds / MS_PER_DAY));
            return year * 12 + month - 1;
          })()
        : undefined;
    const slots = this.timeSlots!;
    const singleSlotOffset = slots.at(0);
    const interval = this.opts.interval!;
    const maxIterations = this.maxIterations;
    const countLimit = this.opts.count;
    const maxCandidates = this.maxCandidateEvaluations;
    const positions = this.opts.bySetPos;
    let posLimit = 0;
    let negLimit = 0;
    if (positions?.length) {
      for (let i = 0; i < positions.length; i++) {
        const p = positions[i]!;
        if (p > 0) posLimit = Math.max(posLimit, p);
        else negLimit = Math.max(negLimit, -p);
      }
    }
    let evaluated = 0;
    let iterationCount = 0;
    let monthIndex = this.originalDtstart.year * 12 + (this.originalDtstart.month - 1);

    while (true) {
      if (lastMonthIndex !== undefined && monthIndex > lastMonthIndex) return dates;
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }

      const year = Math.floor(monthIndex / 12);
      const month = monthIndex - year * 12 + 1;
      const pattern = this.getGregorianMonthlyPattern(year, month);
      if (pattern.count > 0) {
        const monthStartDay = gregorianEpochDay(year, month, 1);
        const baseWallMs = monthStartDay * MS_PER_DAY + singleSlotOffset;
        if (!isSafeTemporalEpochMilliseconds(baseWallMs)) {
          monthIndex += interval;
          continue;
        }
        const dayOffsets = pattern.dayOffsets;
        if (pattern.selected) {
          evaluated += Math.min(pattern.candidates, posLimit) + Math.min(pattern.candidates, negLimit);
          if (evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
          const selected = pattern.selected;
          for (let i = 0; i < selected.length; i++) {
            const epochMilliseconds = baseWallMs + dayOffsets[selected[i]!]! * MS_PER_DAY;
            if (epochMilliseconds < lowerBoundMs) continue;
            if (untilMilliseconds !== undefined && epochMilliseconds > untilMilliseconds) return dates;
            const zdt = this.utcZdtFromEpochMilliseconds(epochMilliseconds);
            if (iterator && !iterator(zdt, dates.length)) return dates;
            dates.push(zdt);
            if (countLimit !== undefined && dates.length >= countLimit) return dates;
          }
        } else {
          for (let i = 0; i < dayOffsets.length; i++) {
            const epochMilliseconds = baseWallMs + dayOffsets[i]! * MS_PER_DAY;
            if (epochMilliseconds < lowerBoundMs) continue;
            if (untilMilliseconds !== undefined && epochMilliseconds > untilMilliseconds) return dates;
            if (iterator) {
              if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
              const zdt = this.utcZdtFromEpochMilliseconds(epochMilliseconds);
              if (!iterator(zdt, dates.length)) return dates;
              dates.push(zdt);
            } else {
              dates.push(this.utcZdtFromEpochMilliseconds(epochMilliseconds));
              if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
            }
            if (countLimit !== undefined && dates.length >= countLimit) return dates;
          }
        }
      }

      monthIndex += interval;
    }
  }

  /**
   * Unified Gregorian integer period visitor for DAILY, WEEKLY, MONTHLY, and YEARLY.
   * Returns 1 to continue, 0 when stopped by UNTIL/COUNT/iterator, or -1 to defer
   * to the general Temporal engine (e.g. out-of-range dates or anomalous sub-day order inversion).
   */
  private visitGregorianPeriod(
    baseEpochDay: number,
    dayOffsets: readonly number[],
    selectedOverride: readonly number[] | undefined,
    slots: TimeSlots,
    isUtc: boolean,
    resolver: ZoneOffsetResolver | undefined,
    lowerBoundMs: number,
    untilMs: number | undefined,
    countLimit: number | undefined,
    maxCandidates: number,
    posLimit: number,
    negLimit: number,
    posSet: Set<number> | undefined,
    negSet: Set<number> | undefined,
    state: {evaluated: number; maximumWork: number; emitted: number; skipEmitBelowMs?: number},
    dates: Temporal.ZonedDateTime[],
    iterator: InternalRRuleTemporalIterator | undefined,
    untrimmedCandidates?: number,
  ): 1 | 0 | -1 {
    const dayCount = dayOffsets.length;
    if (dayCount === 0) return 1;
    const slotCount = slots.length;
    const size = dayCount * slotCount;
    if (!isUtc && slotCount > 1) {
      // The checked visitor resolves a whole transition day's slots before delivery,
      // once for each rank direction. Defer before its work could reach the limit.
      state.maximumWork += (untrimmedCandidates ?? size) * (posLimit && negLimit ? 2 : 1);
      if (state.maximumWork > maxCandidates) return -1;
    }
    const skipBelowMs = state.skipEmitBelowMs;

    const firstWallMs = (baseEpochDay + dayOffsets[0]!) * MS_PER_DAY + slots.at(0);
    const lastWallMs = (baseEpochDay + dayOffsets[dayCount - 1]!) * MS_PER_DAY + slots.at(slotCount - 1);
    if (!isSafeTemporalEpochMilliseconds(firstWallMs) || !isSafeTemporalEpochMilliseconds(lastWallMs)) {
      return -1;
    }

    const constOffset = isUtc ? 0 : resolver!.wallSpanConstantOffsetMs(firstWallMs, lastWallMs);
    const hasSetPos = posLimit > 0 || negLimit > 0;

    if (!hasSetPos) {
      if (!Number.isNaN(constOffset)) {
        if (lastWallMs - constOffset < lowerBoundMs) return 1;
        if (untilMs !== undefined && firstWallMs - constOffset > untilMs) return 0;

        const lowerBoundWall = lowerBoundMs + constOffset;
        let startDayIdx = 0;
        let startSlotIdx = 0;
        if (firstWallMs < lowerBoundWall) {
          const lastSlotOffset = slots.at(slotCount - 1);
          let lo = 0;
          let hi = dayCount;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if ((baseEpochDay + dayOffsets[mid]!) * MS_PER_DAY + lastSlotOffset < lowerBoundWall) lo = mid + 1;
            else hi = mid;
          }
          startDayIdx = lo;
          if (startDayIdx >= dayCount) return 1;
          startSlotIdx = slots.lowerBound(lowerBoundWall - (baseEpochDay + dayOffsets[startDayIdx]!) * MS_PER_DAY);
        }

        // Fast whole-period skip when searching for first occurrence >= skipBelowMs.
        if (
          skipBelowMs !== undefined &&
          lastWallMs - constOffset < skipBelowMs &&
          (untilMs === undefined || lastWallMs - constOffset <= untilMs)
        ) {
          const skipped = (dayCount - startDayIdx) * slotCount - startSlotIdx;
          if (countLimit !== undefined && state.emitted + skipped >= countLimit) {
            state.evaluated += countLimit - state.emitted;
            if (state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
            state.emitted = countLimit;
            return 0;
          }
          state.evaluated += skipped;
          if (state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
          state.emitted += skipped;
          return 1;
        }

        for (let d = startDayIdx; d < dayCount; d++) {
          const dayBaseMs = (baseEpochDay + dayOffsets[d]!) * MS_PER_DAY - constOffset;
          const s0 = d === startDayIdx ? startSlotIdx : 0;
          for (let s = s0; s < slotCount; s++) {
            const epochMs = dayBaseMs + slots.at(s);
            if (untilMs !== undefined && epochMs > untilMs) return 0;
            if (skipBelowMs !== undefined && epochMs < skipBelowMs) {
              if (++state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
              state.emitted++;
              if (countLimit !== undefined && state.emitted >= countLimit) return 0;
              continue;
            }
            if (iterator) {
              if (++state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
              const zdt = isUtc ? this.utcZdtFromEpochMilliseconds(epochMs) : this.zdtFromEpochMs(epochMs);
              if (!iterator(zdt, state.emitted)) return 0;
              dates.push(zdt);
              state.emitted++;
            } else {
              dates.push(isUtc ? this.utcZdtFromEpochMilliseconds(epochMs) : this.zdtFromEpochMs(epochMs));
              state.emitted++;
              if (++state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
            }
            if (countLimit !== undefined && state.emitted >= countLimit) return 0;
          }
        }
        return 1;
      }

      // Period straddles at least one DST transition.
      if (lastWallMs + 18 * MS_PER_HOUR < lowerBoundMs) return 1;
      if (untilMs !== undefined && firstWallMs - 18 * MS_PER_HOUR > untilMs) return 0;
      const firstSlotOffset = slots.at(0);
      const lastSlotOffset = slots.at(slotCount - 1);

      for (let d = 0; d < dayCount; d++) {
        const dayMidnightWall = (baseEpochDay + dayOffsets[d]!) * MS_PER_DAY;
        if (dayMidnightWall + lastSlotOffset + 18 * MS_PER_HOUR < lowerBoundMs) continue;
        if (untilMs !== undefined && dayMidnightWall + firstSlotOffset - 18 * MS_PER_HOUR > untilMs) return 0;

        const dayOffset = resolver!.wallSpanConstantOffsetMs(
          dayMidnightWall + firstSlotOffset,
          dayMidnightWall + lastSlotOffset,
        );
        if (!Number.isNaN(dayOffset)) {
          const dayBaseMs = dayMidnightWall - dayOffset;
          if (dayBaseMs + lastSlotOffset < lowerBoundMs) continue;
          const s0 = dayBaseMs + firstSlotOffset < lowerBoundMs ? slots.lowerBound(lowerBoundMs - dayBaseMs) : 0;
          for (let s = s0; s < slotCount; s++) {
            const epochMs = dayBaseMs + slots.at(s);
            if (untilMs !== undefined && epochMs > untilMs) return 0;
            if (skipBelowMs !== undefined && epochMs < skipBelowMs) {
              if (++state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
              state.emitted++;
              if (countLimit !== undefined && state.emitted >= countLimit) return 0;
              continue;
            }
            if (iterator) {
              if (++state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
              const zdt = this.zdtFromEpochMs(epochMs);
              if (!iterator(zdt, state.emitted)) return 0;
              dates.push(zdt);
              state.emitted++;
            } else {
              dates.push(this.zdtFromEpochMs(epochMs));
              state.emitted++;
              if (++state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
            }
            if (countLimit !== undefined && state.emitted >= countLimit) return 0;
          }
        } else {
          let prevEpochMs = -Infinity;
          for (let s = 0; s < slotCount; s++) {
            const wallMs = dayMidnightWall + slots.at(s);
            const epochMs = resolver!.resolveWallEpochMs(wallMs);
            if (Number.isNaN(epochMs)) {
              // Omitted DST-gap slot; charge candidate budget if within lower bound window.
              if (wallMs + 18 * MS_PER_HOUR >= lowerBoundMs) {
                if (++state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
              }
              continue;
            }
            if (epochMs < prevEpochMs) return -1;
            prevEpochMs = epochMs;
            if (epochMs < lowerBoundMs) continue;
            if (untilMs !== undefined && epochMs > untilMs) return 0;
            if (skipBelowMs !== undefined && epochMs < skipBelowMs) {
              if (++state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
              state.emitted++;
              if (countLimit !== undefined && state.emitted >= countLimit) return 0;
              continue;
            }
            if (iterator) {
              if (++state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
              const zdt = this.zdtFromEpochMs(epochMs);
              if (!iterator(zdt, state.emitted)) return 0;
              dates.push(zdt);
              state.emitted++;
            } else {
              dates.push(this.zdtFromEpochMs(epochMs));
              state.emitted++;
              if (++state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
            }
            if (countLimit !== undefined && state.emitted >= countLimit) return 0;
          }
        }
      }
      return 1;
    }

    // BYSETPOS branch: check whether any DST gap can omit a slot before ranking.
    const mayHitGap =
      !isUtc &&
      Number.isNaN(constOffset) &&
      resolver!.timeOfDayMayHitGap(slots, firstWallMs - MS_PER_DAY, lastWallMs + MS_PER_DAY);

    if (!mayHitGap) {
      state.evaluated += Math.min(size, posLimit) + Math.min(size, negLimit);
      if (state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
      const selected = selectedOverride ?? selectedPeriodIndices(size, this.opts.bySetPos!);
      for (let i = 0; i < selected.length; i++) {
        const idx = selected[i]!;
        const wallMs =
          (baseEpochDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY + slots.at(idx % slotCount);
        const epochMs = Number.isNaN(constOffset) ? resolver!.resolveWallEpochMs(wallMs) : wallMs - constOffset;
        if (Number.isNaN(epochMs)) return -1;
        if (epochMs < lowerBoundMs) continue;
        if (untilMs !== undefined && epochMs > untilMs) return 0;
        if (skipBelowMs !== undefined && epochMs < skipBelowMs) {
          state.emitted++;
          if (countLimit !== undefined && state.emitted >= countLimit) return 0;
          continue;
        }
        const zdt = isUtc ? this.utcZdtFromEpochMilliseconds(epochMs) : this.zdtFromEpochMs(epochMs);
        if (iterator && !iterator(zdt, state.emitted)) return 0;
        dates.push(zdt);
        state.emitted++;
        if (countLimit !== undefined && state.emitted >= countLimit) return 0;
      }
      return 1;
    }

    // Period with BYSETPOS that actually hits a DST gap: bounded forward/reverse
    // rank passes omitting nonexistent wall times before ranking.
    const picked: number[] = [];
    if (posLimit > 0) {
      let rank = 0;
      let prevEpochMs = -Infinity;
      for (let idx = 0; idx < size && rank < posLimit; idx++) {
        if (++state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
        const wallMs =
          (baseEpochDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY + slots.at(idx % slotCount);
        const epochMs = resolver!.resolveWallEpochMs(wallMs);
        if (Number.isNaN(epochMs)) continue;
        if (epochMs < prevEpochMs) return -1;
        prevEpochMs = epochMs;
        rank++;
        if (posSet!.has(rank)) picked.push(epochMs);
      }
    }
    if (negLimit > 0) {
      let rank = 0;
      let nextEpochMs = Infinity;
      for (let idx = size - 1; idx >= 0 && rank < negLimit; idx--) {
        if (++state.evaluated > maxCandidates) this.assertCandidateBudget(state.evaluated);
        const wallMs =
          (baseEpochDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY + slots.at(idx % slotCount);
        const epochMs = resolver!.resolveWallEpochMs(wallMs);
        if (Number.isNaN(epochMs)) continue;
        if (epochMs > nextEpochMs) return -1;
        nextEpochMs = epochMs;
        rank++;
        if (negSet!.has(rank)) picked.push(epochMs);
      }
    }
    if (picked.length > 1) {
      picked.sort((a, b) => a - b);
      let distinct = 1;
      for (let i = 1; i < picked.length; i++) {
        if (picked[i] !== picked[distinct - 1]) picked[distinct++] = picked[i]!;
      }
      picked.length = distinct;
    }
    for (let i = 0; i < picked.length; i++) {
      const epochMs = picked[i]!;
      if (epochMs < lowerBoundMs) continue;
      if (untilMs !== undefined && epochMs > untilMs) return 0;
      if (skipBelowMs !== undefined && epochMs < skipBelowMs) {
        state.emitted++;
        if (countLimit !== undefined && state.emitted >= countLimit) return 0;
        continue;
      }
      const zdt = this.zdtFromEpochMs(epochMs);
      if (iterator && !iterator(zdt, state.emitted)) return 0;
      dates.push(zdt);
      state.emitted++;
      if (countLimit !== undefined && state.emitted >= countLimit) return 0;
    }
    return 1;
  }

  private matchesDailyGregorianEpochDay(epochDay: number): boolean {
    const {byMonthDay, byYearDay, byWeekNo, byDay} = this.opts;
    if (byDay && (this.allByDayMask & (1 << (isoDayOfWeekOfEpochDay(epochDay) - 1))) === 0) {
      return false;
    }
    if (this.numericByMonthMask !== 0 || byMonthDay || byYearDay) {
      const civil = gregorianCivilOfEpochDay(epochDay);
      if (this.numericByMonthMask !== 0 && (this.numericByMonthMask & (1 << civil.month)) === 0) {
        return false;
      }
      if (byMonthDay && !matchesNumericList(civil.day, byMonthDay, civil.daysInMonth)) {
        return false;
      }
      if (byYearDay && !matchesNumericList(civil.dayOfYear, byYearDay, civil.daysInYear)) {
        return false;
      }
    }
    if (byWeekNo) {
      const {week, lastWeek} = isoWeekInfoOfEpochDay(epochDay);
      if (!matchesNumericList(week, byWeekNo, lastWeek)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Unified Gregorian integer generation engine for DAILY, WEEKLY, MONTHLY, and YEARLY
   * rules (both UTC and named zones), including simple MONTHLY/YEARLY, multi-slot
   * MONTHLY, full YEARLY (BYDAY/BYMONTHDAY/BYYEARDAY/BYWEEKNO/BYSETPOS), DAILY/WEEKLY
   * calendar filters & BYSETPOS, DST-gap omission, and streaming iterator callbacks.
   */
  private _allGregorianCalendarFastPath(
    isUtc: boolean,
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
    skipEmitBelowMs?: number,
  ): Temporal.ZonedDateTime[] | null {
    const freq = this.opts.freq;
    if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') {
      return null;
    }
    const interval = this.opts.interval!;
    if (!Number.isSafeInteger(interval) || interval <= 0) return null;
    if (this.opts.byMonth?.some((m) => typeof m !== 'number')) return null;

    if (freq === 'WEEKLY' && (this.opts.byYearDay?.length || this.opts.byWeekNo?.length)) {
      return null;
    }
    if (freq === 'MONTHLY' && (this.opts.byYearDay?.length || this.opts.byWeekNo?.length)) {
      return null;
    }
    if (freq === 'YEARLY' && this.opts.byWeekNo && this.hasOrdinalByDay) {
      return null;
    }
    // Avoid scanning centuries of polyfill TZ transitions for very sparse huge-interval rules.
    if (!isUtc && !isNativeTemporal) {
      if (freq === 'YEARLY' && interval > 25) return null;
      if (freq === 'MONTHLY' && interval > 240) return null;
      if (freq === 'DAILY' && interval > 365 * 20) return null;
    }

    const slots = this.timeSlots;
    if (!slots?.length) return null;

    const resolver = isUtc ? undefined : this.getZoneResolver();
    const startMs = this.getOriginalDtstartEpochMs();
    const lowerBoundMs = queryLowerBound ? Math.max(startMs, queryLowerBound.epochMilliseconds) : startMs;
    const untilMs = this.opts.until?.epochMilliseconds;
    const lastEpochDay = this.untilEpochDay();
    const countLimit = this.opts.count;
    const maxIterations = this.maxIterations;
    const maxCandidates = this.maxCandidateEvaluations;

    const positions = this.opts.bySetPos;
    let posLimit = 0;
    let negLimit = 0;
    let posSet: Set<number> | undefined;
    let negSet: Set<number> | undefined;
    if (positions?.length) {
      for (let i = 0; i < positions.length; i++) {
        const p = positions[i]!;
        if (p > 0) {
          posLimit = Math.max(posLimit, p);
          (posSet ??= new Set()).add(p);
        } else {
          negLimit = Math.max(negLimit, -p);
          (negSet ??= new Set()).add(-p);
        }
      }
    }

    const dates: Temporal.ZonedDateTime[] = [];
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return dates;
    }
    const state = {
      evaluated: 0,
      maximumWork: 0,
      emitted: dates.length,
      skipEmitBelowMs: iterator && !this.includeDtstart ? skipEmitBelowMs : undefined,
    };

    if (freq === 'YEARLY') {
      // An uncached expansion can reuse ranked patterns within this walk, then release them with its result.
      const scanPatterns: Array<GregorianPeriodPattern | undefined> | undefined =
        this.opts.cache === false && positions?.length ? [] : undefined;
      const lastYear = lastEpochDay !== undefined ? gregorianYearMonthOfEpochDay(lastEpochDay).year : undefined;
      let year = this.originalDtstart.year;
      let iterationCount = 0;
      while (true) {
        if (lastYear !== undefined && year > lastYear) return dates;
        if (year <= -271_821 || year >= 275_760) return null;
        if (++iterationCount > maxIterations) {
          throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
        }
        let pattern = this.getGregorianYearlyPattern(year, false, scanPatterns);
        if (pattern.candidates > 0) {
          const jan1Day = gregorianEpochDay(year, 1, 1);
          const days = pattern.dayOffsets;
          if (
            !isUtc &&
            pattern.candidates > days.length * slots.length &&
            resolver!.timeOfDayMayHitGap(
              slots,
              (jan1Day + days[0]! - 1) * MS_PER_DAY,
              (jan1Day + days[days.length - 1]! + 2) * MS_PER_DAY,
            )
          ) {
            // A missing time in the retained ends can pull a discarded middle day into the selection.
            pattern = this.getGregorianYearlyPattern(year, true);
          }
          const status = this.visitGregorianPeriod(
            jan1Day,
            pattern.dayOffsets,
            pattern.selected,
            slots,
            isUtc,
            resolver,
            lowerBoundMs,
            untilMs,
            countLimit,
            maxCandidates,
            posLimit,
            negLimit,
            posSet,
            negSet,
            state,
            dates,
            iterator,
            pattern.candidates,
          );
          if (status === 0) return dates;
          if (status === -1) return null;
        }
        year += interval;
      }
    }

    if (freq === 'MONTHLY') {
      const lastMonthIndex =
        lastEpochDay !== undefined
          ? (() => {
              const {year, month} = gregorianYearMonthOfEpochDay(lastEpochDay);
              return year * 12 + month - 1;
            })()
          : undefined;
      let monthIndex = this.originalDtstart.year * 12 + (this.originalDtstart.month - 1);
      let iterationCount = 0;
      while (true) {
        if (lastMonthIndex !== undefined && monthIndex > lastMonthIndex) return dates;
        if (++iterationCount > maxIterations) {
          throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
        }
        const year = Math.floor(monthIndex / 12);
        const month = monthIndex - year * 12 + 1;
        if (year <= -271_821 || year >= 275_760) return null;
        const pattern = this.getGregorianMonthlyPattern(year, month);
        if (pattern.candidates > 0) {
          const monthStartDay = gregorianEpochDay(year, month, 1);
          const status = this.visitGregorianPeriod(
            monthStartDay,
            pattern.dayOffsets,
            pattern.selected,
            slots,
            isUtc,
            resolver,
            lowerBoundMs,
            untilMs,
            countLimit,
            maxCandidates,
            posLimit,
            negLimit,
            posSet,
            negSet,
            state,
            dates,
            iterator,
          );
          if (status === 0) return dates;
          if (status === -1) return null;
        }
        monthIndex += interval;
      }
    }

    const startWallMs = isUtc ? startMs : this.wallMsOf(this.originalDtstart);
    const startEpochDay = Math.floor(startWallMs / MS_PER_DAY);

    if (freq === 'DAILY') {
      let epochDay = startEpochDay;
      if (this.simpleByDayIsoDays?.length) {
        const firstStep = this.findFirstMatchingDailyStep(
          isoDayOfWeekOfEpochDay(epochDay),
          interval,
          this.simpleByDayIsoDays,
        );
        if (firstStep === null) return dates;
        epochDay += firstStep * interval;
      }
      const singleDayOffsets = [0];
      const dailySelected = positions?.length ? selectedPeriodIndices(slots.length, positions) : undefined;
      let iterationCount = 0;
      while (true) {
        if (lastEpochDay !== undefined && epochDay > lastEpochDay) return dates;
        if (++iterationCount > maxIterations) {
          throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
        }
        if (this.matchesDailyGregorianEpochDay(epochDay)) {
          const status = this.visitGregorianPeriod(
            epochDay,
            singleDayOffsets,
            dailySelected,
            slots,
            isUtc,
            resolver,
            lowerBoundMs,
            untilMs,
            countLimit,
            maxCandidates,
            posLimit,
            negLimit,
            posSet,
            negSet,
            state,
            dates,
            iterator,
          );
          if (status === 0) return dates;
          if (status === -1) return null;
        }
        epochDay += interval;
      }
    }

    // WEEKLY (with BYMONTH / BYMONTHDAY / BYSETPOS / ordinal BYDAY / iterator)
    const startDow = isoDayOfWeekOfEpochDay(startEpochDay);
    const wkstToken = extractWeekdayToken(this.opts.wkst || 'MO') ?? 'MO';
    const wkstDay = weekdayToIsoDay[wkstToken] ?? 1;
    const dows = this.opts.byDay
      ? (this.allByDayIsoDays ?? [])
      : this.opts.byMonthDay?.length
        ? [1, 2, 3, 4, 5, 6, 7]
        : [startDow];
    const baseDayOffsets = dows.map((dw) => (dw - wkstDay + 7) % 7).sort((a, b) => a - b);
    const weekStepDays = interval * 7;
    let weekStartDay = startEpochDay - ((startDow - wkstDay + 7) % 7);
    const hasMonthFilter = this.numericByMonthMask !== 0;
    const byMonthDay = this.opts.byMonthDay;
    const needsDayFilter = hasMonthFilter || Boolean(byMonthDay?.length);
    const filteredOffsets: number[] = [];
    const unfilteredSelected =
      !needsDayFilter && positions?.length
        ? selectedPeriodIndices(baseDayOffsets.length * slots.length, positions)
        : undefined;
    let iterationCount = 0;
    while (true) {
      if (lastEpochDay !== undefined && weekStartDay > lastEpochDay) return dates;
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }
      let activeOffsets: readonly number[] = baseDayOffsets;
      if (needsDayFilter) {
        filteredOffsets.length = 0;
        for (let i = 0; i < baseDayOffsets.length; i++) {
          const offset = baseDayOffsets[i]!;
          const civil = gregorianCivilOfEpochDay(weekStartDay + offset);
          if (hasMonthFilter && (this.numericByMonthMask & (1 << civil.month)) === 0) continue;
          if (byMonthDay && !matchesNumericList(civil.day, byMonthDay, civil.daysInMonth)) continue;
          filteredOffsets.push(offset);
        }
        activeOffsets = filteredOffsets;
      }
      if (activeOffsets.length > 0) {
        const status = this.visitGregorianPeriod(
          weekStartDay,
          activeOffsets,
          needsDayFilter ? undefined : unfilteredSelected,
          slots,
          isUtc,
          resolver,
          lowerBoundMs,
          untilMs,
          countLimit,
          maxCandidates,
          posLimit,
          negLimit,
          posSet,
          negSet,
          state,
          dates,
          iterator,
        );
        if (status === 0) return dates;
        if (status === -1) return null;
      }
      weekStartDay += weekStepDays;
    }
  }

  // --- Epoch-integer fast paths for arbitrary time zones -------------------
  //
  // These mirror the UTC fast paths above, but iterate local wall-clock time
  // as plain integers and resolve each occurrence to an instant through a
  // cached per-zone offset table (see tz-offset.ts), so no Temporal
  // arithmetic runs inside the hot loops. If a generated wall time falls in
  // a DST gap the path bails out (returns null) and the general Temporal
  // engine — the source of truth for that edge — produces the result.

  private getZoneResolver(): ZoneOffsetResolver {
    return (this.zoneResolver ??= getZoneOffsetResolver(this.tzid));
  }

  private getOriginalDtstartEpochMs(): number {
    return (this.originalDtstartEpochMsCache ??= this.originalDtstart.epochMilliseconds);
  }

  private zdtFromEpochMs(epochMs: number): Temporal.ZonedDateTime {
    // Keep this wrapper tiny so V8 inlines native/UTC construction into query hot loops.
    if (isNativeTemporal || this.tzid === 'UTC') {
      return new Temporal.ZonedDateTime(BigInt(epochMs) * NS_PER_MILLISECOND, this.tzid, this.epochCalendarId);
    }
    return this.zdtFromEpochMsPolyfillNamedZone(epochMs);
  }

  private zdtFromEpochMsPolyfillNamedZone(epochMs: number): Temporal.ZonedDateTime {
    let anchor = this.emitAnchorZdt;
    let anchorMs = this.emitAnchorEpochMs ?? 0;
    if (!anchor) {
      if (this.originalDtstart.timeZoneId === this.tzid && this.canUseEpochMillisecondsPrecisionFlag) {
        anchor = this.originalDtstart;
        anchorMs = this.getOriginalDtstartEpochMs();
        this.emitAnchorZdt = anchor;
        this.emitAnchorEpochMs = anchorMs;
      } else {
        anchor = new Temporal.ZonedDateTime(BigInt(epochMs) * NS_PER_MILLISECOND, this.tzid, this.epochCalendarId);
        this.emitAnchorZdt = anchor;
        this.emitAnchorEpochMs = epochMs;
        return anchor;
      }
    }
    const deltaMs = epochMs - anchorMs;
    if (deltaMs === 0) {
      return this.opts.cache === false ? anchor.add(getCachedStepDuration(0)) : anchor;
    }
    if (deltaMs >= -MAX_CACHED_STEP_MS && deltaMs <= MAX_CACHED_STEP_MS) {
      const next = anchor.add(getCachedStepDuration(deltaMs));
      this.emitAnchorZdt = next;
      this.emitAnchorEpochMs = epochMs;
      return next;
    }
    if (this.originalDtstart.timeZoneId === this.tzid && this.canUseEpochMillisecondsPrecisionFlag) {
      const startMs = this.getOriginalDtstartEpochMs();
      const fromStart = epochMs - startMs;
      if (fromStart === 0) {
        this.emitAnchorZdt = this.originalDtstart;
        this.emitAnchorEpochMs = startMs;
        return this.opts.cache === false ? this.originalDtstart.add(getCachedStepDuration(0)) : this.originalDtstart;
      }
      if (fromStart >= -MAX_CACHED_STEP_MS && fromStart <= MAX_CACHED_STEP_MS) {
        const next = this.originalDtstart.add(getCachedStepDuration(fromStart));
        this.emitAnchorZdt = next;
        this.emitAnchorEpochMs = epochMs;
        return next;
      }
    }
    if (Number.isSafeInteger(deltaMs)) {
      const cached = stepDurationCache.get(deltaMs);
      const next = cached !== undefined ? anchor.add(cached) : anchor.add({milliseconds: deltaMs});
      this.emitAnchorZdt = next;
      this.emitAnchorEpochMs = epochMs;
      return next;
    }
    const next = new Temporal.ZonedDateTime(BigInt(epochMs) * NS_PER_MILLISECOND, this.tzid, this.epochCalendarId);
    this.emitAnchorZdt = next;
    this.emitAnchorEpochMs = epochMs;
    return next;
  }

  /** Local wall-clock ms (as-if-UTC) of a ZonedDateTime with ms precision. */
  private wallMsOf(zdt: Temporal.ZonedDateTime): number {
    return zdt.epochMilliseconds + zdt.offsetNanoseconds / 1_000_000;
  }

  /** Local UNTIL day, independent of the distance from the first occurrence. */
  private untilEpochDay(): number | undefined {
    const until = this.opts.until;
    if (!until) return undefined;
    if (this.tzid === 'UTC') return Math.floor(until.epochMilliseconds / MS_PER_DAY);
    const local = until.timeZoneId === this.tzid ? until : until.withTimeZone(this.tzid);
    return Math.floor(this.wallMsOf(local) / MS_PER_DAY);
  }

  private canUseTzEpochFastPaths(): boolean {
    if (
      this.tzid === 'UTC' ||
      this.originalDtstart.timeZoneId !== this.tzid ||
      this.opts.rscale ||
      !['iso8601', 'gregory'].includes(this.originalDtstart.calendarId)
    ) {
      return false;
    }
    if (!this.canUseEpochMillisecondsPrecisionFlag) {
      return false;
    }
    if (this.resolveNumericWallMilliseconds(this.wallMsOf(this.originalDtstart)) !== this.getOriginalDtstartEpochMs()) {
      return false;
    }
    return true;
  }

  /**
   * When the budget can bind, expand a potential gap with the checked visitor.
   * Gap-free DAILY/WEEKLY expansions retain their existing per-occurrence budget.
   */
  private expandedBudgetMayHitGap(slots: TimeSlots): boolean {
    const startMs = this.originalDtstart.epochMilliseconds;
    let endMs: number;
    if (this.opts.until) {
      endMs = this.opts.until.epochMilliseconds;
    } else if (this.opts.count !== undefined) {
      const spanMs = this.tzFastPathCountSpanMs(this.opts.count);
      if (spanMs === undefined) return true;
      endMs = startMs + spanMs + 30 * MS_PER_DAY;
    } else {
      return true;
    }

    const MAX_SPAN_MS = 150 * 366 * MS_PER_DAY;
    if (endMs - startMs > MAX_SPAN_MS) {
      return true; // enormous rules: let the general engine handle them
    }
    return this.getZoneResolver().timeOfDayMayHitGap(slots, startMs - MS_PER_DAY, endMs + MS_PER_DAY);
  }

  /**
   * An upper bound on the wall-clock span from DTSTART to the last of the
   * first `count` occurrences the DAILY and WEEKLY TZ fast paths emit, or
   * undefined when none is known. Each allows a period of candidates before DTSTART.
   */
  private tzFastPathCountSpanMs(count: number): number | undefined {
    const interval = this.opts.interval!;
    const slots = this.timeSlots?.length ?? 1;
    const startWallMs = this.wallMsOf(this.originalDtstart);
    switch (this.opts.freq) {
      case 'DAILY': {
        // Weekday phases repeat every 7 / gcd(INTERVAL, 7) periods.
        const allowedDays = this.simpleByDayIsoDays;
        const cyclePeriods = allowedDays?.length ? 7 / gcd(interval, 7) : 1;
        let matchingPeriods = cyclePeriods;
        if (allowedDays?.length) {
          const startDayOfWeek = isoDayOfWeekOfEpochDay(Math.floor(startWallMs / MS_PER_DAY));
          matchingPeriods = 0;
          for (let period = 0; period < cyclePeriods; period++) {
            if (allowedDays.includes(addIsoDays(startDayOfWeek, period * interval))) matchingPeriods++;
          }
          if (matchingPeriods === 0) return 0;
        }
        return (Math.ceil(count / (matchingPeriods * slots)) + 1) * cyclePeriods * interval * MS_PER_DAY;
      }
      case 'WEEKLY': {
        const days = this.opts.byDay ? (this.allByDayIsoDays?.length ?? 0) : 1;
        if (days === 0) return 0;
        return (Math.ceil(count / (days * slots)) + 1) * interval * MS_PER_WEEK;
      }
    }
    return undefined;
  }

  private allTzEpochFastPath(
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
    skipEmitBelowMs?: number,
  ): Temporal.ZonedDateTime[] | null {
    if (!this.canUseTzEpochFastPaths()) {
      return null;
    }

    const linearEligible =
      !this.opts.byMonth && !this.opts.byMonthDay && !this.opts.byYearDay && !this.opts.byWeekNo && !this.opts.bySetPos;

    if (linearEligible) {
      switch (this.opts.freq) {
        case 'DAILY':
          if (!this.hasOrdinalByDay) {
            return this.opts.byHour || this.opts.byMinute || this.opts.bySecond
              ? this._allTzDailyExpanded(queryLowerBound, iterator)
              : this._allTzDailySimple(iterator);
          }
          break;
        case 'HOURLY':
        case 'MINUTELY':
        case 'SECONDLY':
          if (!this.opts.byDay && !this.opts.byHour && !this.opts.byMinute && !this.opts.bySecond) {
            const stepMs =
              this.opts.freq === 'HOURLY' ? MS_PER_HOUR : this.opts.freq === 'MINUTELY' ? MS_PER_MINUTE : MS_PER_SECOND;
            return this._allTzFixedStepSimple(stepMs * this.opts.interval!, iterator);
          }
          break;
      }
    }

    if (
      this.opts.freq === 'MONTHLY' &&
      !this.opts.byYearDay &&
      !this.opts.byWeekNo &&
      this.hasSingleExpandedTimeSlot() &&
      !!(this.opts.byDay || this.opts.byMonthDay)
    ) {
      return this._allTzMonthlyByDayOrMonthDay(iterator, queryLowerBound);
    }

    if (this.opts.freq === 'WEEKLY' && linearEligible && !this.hasOrdinalByDay) {
      return this.opts.byHour || this.opts.byMinute || this.opts.bySecond
        ? this._allTzWeeklyExpanded(queryLowerBound, iterator)
        : this._allTzWeeklySimple(iterator);
    }

    return this._allGregorianCalendarFastPath(false, iterator, queryLowerBound, skipEmitBelowMs);
  }

  private _allTzDailySimple(iterator?: InternalRRuleTemporalIterator): Temporal.ZonedDateTime[] | null {
    const stepDays = this.opts.interval!;
    if (!isNativeTemporal && stepDays > 365 * 20) return null;

    const dates: Temporal.ZonedDateTime[] = [];
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return dates;
    }

    const resolver = this.getZoneResolver();
    const startWallMs = this.wallMsOf(this.originalDtstart);
    let epochDay = Math.floor(startWallMs / MS_PER_DAY);
    const timeOfDayMs = startWallMs - epochDay * MS_PER_DAY;
    const allowedDays = this.simpleByDayIsoDays;
    const allowedMask = this.simpleByDayMask;
    const untilMs = this.opts.until?.epochMilliseconds;
    const lastEpochDay = this.untilEpochDay();
    const maxIterations = this.maxIterations;
    const countLimit = this.opts.count;
    const maxCandidates = this.maxCandidateEvaluations;
    let dayOfWeek = isoDayOfWeekOfEpochDay(epochDay);

    if (allowedDays?.length) {
      const firstMatchingStep = this.findFirstMatchingDailyStep(dayOfWeek, stepDays, allowedDays);
      if (firstMatchingStep === null) {
        return dates;
      }
      epochDay += firstMatchingStep * stepDays;
      dayOfWeek = addIsoDays(dayOfWeek, firstMatchingStep * stepDays);
    }

    let evaluated = 0;
    let iterationCount = 0;
    while (true) {
      if (lastEpochDay !== undefined && epochDay > lastEpochDay) {
        break;
      }
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }

      if (allowedMask === 0 || (allowedMask & (1 << (dayOfWeek - 1))) !== 0) {
        const wallMs = epochDay * MS_PER_DAY + timeOfDayMs;
        if (!isSafeTemporalEpochMilliseconds(wallMs)) return null;
        const epochMs = resolver.resolveWallEpochMs(wallMs);
        if (Number.isNaN(epochMs)) {
          // Nonexistent wall time in a DST gap: omit without consuming COUNT.
          if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
        } else {
          if (untilMs !== undefined && epochMs > untilMs) {
            break;
          }
          if (iterator) {
            if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
            const zdt = this.zdtFromEpochMs(epochMs);
            if (!iterator(zdt, dates.length)) break;
            dates.push(zdt);
          } else {
            dates.push(this.zdtFromEpochMs(epochMs));
            if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
          }
          if (countLimit !== undefined && dates.length >= countLimit) {
            break;
          }
        }
      }

      epochDay += stepDays;
      dayOfWeek = addIsoDays(dayOfWeek, stepDays);
    }

    return dates;
  }

  private _allTzDailyExpanded(
    queryLowerBound?: Temporal.ZonedDateTime,
    iterator?: InternalRRuleTemporalIterator,
  ): Temporal.ZonedDateTime[] | null {
    const stepDays = this.opts.interval!;
    if (!isNativeTemporal && stepDays > 365 * 20) return null;

    const dates: Temporal.ZonedDateTime[] = [];
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return dates;
    }

    const resolver = this.getZoneResolver();
    const firstEpochMs = this.firstExpandedEpochMs(queryLowerBound);
    const startWallMs = this.wallMsOf(this.originalDtstart);
    const timeSlotOffsets = this.timeSlots!;
    const slotCount = timeSlotOffsets.length;
    const firstSlotOffset = timeSlotOffsets.at(0);
    const lastSlotOffset = timeSlotOffsets.at(slotCount - 1);

    const allowedDays = this.simpleByDayIsoDays;
    const allowedMask = this.simpleByDayMask;
    const untilMs = this.opts.until?.epochMilliseconds;
    const lastEpochDay = this.untilEpochDay();
    const maxIterations = this.maxIterations;
    const countLimit = this.opts.count;
    const maxCandidates = this.maxCandidateEvaluations;
    let epochDay = Math.floor(startWallMs / MS_PER_DAY);
    let dayOfWeek = isoDayOfWeekOfEpochDay(epochDay);

    if (allowedDays?.length) {
      const firstMatchingStep = this.findFirstMatchingDailyStep(dayOfWeek, stepDays, allowedDays);
      if (firstMatchingStep === null) {
        return dates;
      }
      const firstMatchingDayOffset = firstMatchingStep * stepDays;
      epochDay += firstMatchingDayOffset;
      dayOfWeek = addIsoDays(dayOfWeek, firstMatchingDayOffset);
    }

    let fastDays = slotCount > 1 ? Math.floor(maxCandidates / slotCount) : Infinity;
    let evaluated = 0;
    let iterationCount = 0;
    while (true) {
      if (lastEpochDay !== undefined && epochDay > lastEpochDay) {
        return dates;
      }
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }

      if (allowedMask === 0 || (allowedMask & (1 << (dayOfWeek - 1))) !== 0) {
        if (--fastDays < 0) {
          if (iterator || this.expandedBudgetMayHitGap(timeSlotOffsets)) return null;
          fastDays = Infinity;
        }
        const dayStartWallMs = epochDay * MS_PER_DAY;
        if (!isSafeTemporalEpochMilliseconds(dayStartWallMs + lastSlotOffset)) return null;
        const dayOffset = resolver.wallSpanConstantOffsetMs(
          dayStartWallMs + firstSlotOffset,
          dayStartWallMs + lastSlotOffset,
        );
        if (!Number.isNaN(dayOffset)) {
          const dayBaseMs = dayStartWallMs - dayOffset;
          if (dayBaseMs + lastSlotOffset >= firstEpochMs) {
            const firstSlot =
              dayBaseMs + firstSlotOffset < firstEpochMs ? timeSlotOffsets.lowerBound(firstEpochMs - dayBaseMs) : 0;
            for (let slot = firstSlot; slot < slotCount; slot++) {
              const epochMs = dayBaseMs + timeSlotOffsets.at(slot);
              if (untilMs !== undefined && epochMs > untilMs) {
                return dates;
              }
              if (iterator) {
                if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
                const zdt = this.zdtFromEpochMs(epochMs);
                if (!iterator(zdt, dates.length)) return dates;
                dates.push(zdt);
              } else {
                dates.push(this.zdtFromEpochMs(epochMs));
                if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
              }
              if (countLimit !== undefined && dates.length >= countLimit) {
                return dates;
              }
            }
          }
        } else {
          let prevEpochMs = -Infinity;
          for (let slot = 0; slot < slotCount; slot++) {
            const wallMs = dayStartWallMs + timeSlotOffsets.at(slot);
            const epochMs = resolver.resolveWallEpochMs(wallMs);
            if (Number.isNaN(epochMs)) {
              if (wallMs + 18 * MS_PER_HOUR >= firstEpochMs) {
                if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
              }
              continue;
            }
            if (epochMs < prevEpochMs) return null;
            prevEpochMs = epochMs;
            if (epochMs < firstEpochMs) continue;
            if (untilMs !== undefined && epochMs > untilMs) {
              return dates;
            }
            if (iterator) {
              if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
              const zdt = this.zdtFromEpochMs(epochMs);
              if (!iterator(zdt, dates.length)) return dates;
              dates.push(zdt);
            } else {
              dates.push(this.zdtFromEpochMs(epochMs));
              if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
            }
            if (countLimit !== undefined && dates.length >= countLimit) {
              return dates;
            }
          }
        }
      }

      epochDay += stepDays;
      dayOfWeek = addIsoDays(dayOfWeek, stepDays);
    }
  }

  private _allTzFixedStepSimple(
    stepMs: number,
    iterator?: InternalRRuleTemporalIterator,
  ): Temporal.ZonedDateTime[] | null {
    const dates: Temporal.ZonedDateTime[] = [];
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return dates;
    }

    const resolver = this.getZoneResolver();
    const untilMs = this.opts.until?.epochMilliseconds;
    const maxIterations = this.maxIterations;
    const countLimit = this.opts.count;
    // Mirror rawAdvance(): HOURLY with INTERVAL=1 skips the repeated
    // wall-clock hour on DST fall-back.
    const skipRepeatedWallHour = this.opts.freq === 'HOURLY' && this.opts.interval === 1;

    let currentMs = this.getOriginalDtstartEpochMs();
    let iterationCount = 0;
    while (true) {
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }
      if (untilMs !== undefined && currentMs > untilMs) {
        break;
      }

      const zdt = this.zdtFromEpochMs(currentMs);
      if (iterator && !iterator(zdt, dates.length)) {
        break;
      }
      dates.push(zdt);
      if (countLimit !== undefined && dates.length >= countLimit) {
        break;
      }

      let nextMs = currentMs + stepMs;
      if (skipRepeatedWallHour) {
        const curOff = resolver.offsetMsAt(currentMs);
        const nextOff = resolver.offsetMsAt(nextMs);
        if (nextOff !== curOff) {
          const curHour = Math.floor(((((currentMs + curOff) % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY) / MS_PER_HOUR);
          const nextHour = Math.floor(((((nextMs + nextOff) % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY) / MS_PER_HOUR);
          if (nextHour === curHour) {
            nextMs += stepMs;
          }
        }
      }
      currentMs = nextMs;
    }

    return dates;
  }

  private _allTzWeeklySimple(iterator?: InternalRRuleTemporalIterator): Temporal.ZonedDateTime[] | null {
    const stepDaysPerWeek = this.opts.interval! * 7;
    if (!isNativeTemporal && stepDaysPerWeek > 365 * 20) return null;

    const dates: Temporal.ZonedDateTime[] = [];
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return dates;
    }

    const resolver = this.getZoneResolver();
    const start = this.originalDtstart;
    const startEpochMs = this.getOriginalDtstartEpochMs();
    const startWallMs = this.wallMsOf(start);
    const startEpochDay = Math.floor(startWallMs / MS_PER_DAY);
    const timeOfDayMs = startWallMs - startEpochDay * MS_PER_DAY;
    const startDayOfWeek = isoDayOfWeekOfEpochDay(startEpochDay);

    const wkstToken = extractWeekdayToken(this.opts.wkst || 'MO') ?? 'MO';
    const wkstDay = weekdayToIsoDay[wkstToken] ?? 1;
    const targetDays = this.opts.byDay ? [...(this.allByDayIsoDays ?? [])] : [startDayOfWeek];
    const dayOffsets = targetDays.map((day) => (day - wkstDay + 7) % 7).sort((a, b) => a - b);
    const dayCount = dayOffsets.length;
    const weekStartOffset = (startDayOfWeek - wkstDay + 7) % 7;
    const untilMs = this.opts.until?.epochMilliseconds;
    const lastEpochDay = this.untilEpochDay();
    const maxIterations = this.maxIterations;
    const countLimit = this.opts.count;
    const maxCandidates = this.maxCandidateEvaluations;

    let weekStartDay = startEpochDay - weekStartOffset;
    let evaluated = 0;
    let iterationCount = 0;
    while (true) {
      if (lastEpochDay !== undefined && weekStartDay > lastEpochDay) {
        return dates;
      }
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }
      for (let i = 0; i < dayCount; i++) {
        const wallMs = (weekStartDay + dayOffsets[i]!) * MS_PER_DAY + timeOfDayMs;
        if (!isSafeTemporalEpochMilliseconds(wallMs)) return null;
        const epochMs = resolver.resolveWallEpochMs(wallMs);
        if (Number.isNaN(epochMs)) {
          if (wallMs + 18 * MS_PER_HOUR >= startEpochMs) {
            if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
          }
          continue;
        }
        if (epochMs < startEpochMs) {
          continue;
        }
        if (untilMs !== undefined && epochMs > untilMs) {
          return dates;
        }
        if (iterator) {
          if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
          const zdt = this.zdtFromEpochMs(epochMs);
          if (!iterator(zdt, dates.length)) return dates;
          dates.push(zdt);
        } else {
          dates.push(this.zdtFromEpochMs(epochMs));
          if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
        }
        if (countLimit !== undefined && dates.length >= countLimit) {
          return dates;
        }
      }
      weekStartDay += stepDaysPerWeek;
    }
  }

  private _allTzWeeklyExpanded(
    queryLowerBound?: Temporal.ZonedDateTime,
    iterator?: InternalRRuleTemporalIterator,
  ): Temporal.ZonedDateTime[] | null {
    const stepDaysPerWeek = this.opts.interval! * 7;
    if (!isNativeTemporal && stepDaysPerWeek > 365 * 20) return null;

    const dates: Temporal.ZonedDateTime[] = [];
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return dates;
    }

    const resolver = this.getZoneResolver();
    const start = this.originalDtstart;
    const firstEpochMs = this.firstExpandedEpochMs(queryLowerBound);
    const startWallMs = this.wallMsOf(start);
    const startEpochDay = Math.floor(startWallMs / MS_PER_DAY);
    const timeSlotOffsets = this.timeSlots!;
    const slotCount = timeSlotOffsets.length;
    const firstSlotOffset = timeSlotOffsets.at(0);
    const lastSlotOffset = timeSlotOffsets.at(slotCount - 1);

    const startDayOfWeek = isoDayOfWeekOfEpochDay(startEpochDay);
    const wkstToken = extractWeekdayToken(this.opts.wkst || 'MO') ?? 'MO';
    const wkstDay = weekdayToIsoDay[wkstToken] ?? 1;
    const targetDays = this.opts.byDay ? [...(this.allByDayIsoDays ?? [])] : [startDayOfWeek];
    const dayOffsets = targetDays.map((day) => (day - wkstDay + 7) % 7).sort((a, b) => a - b);
    const dayCount = dayOffsets.length;
    const weekStartOffset = (startDayOfWeek - wkstDay + 7) % 7;
    const untilMs = this.opts.until?.epochMilliseconds;
    const lastEpochDay = this.untilEpochDay();
    const maxIterations = this.maxIterations;
    const countLimit = this.opts.count;
    const maxCandidates = this.maxCandidateEvaluations;

    let weekStartDay = startEpochDay - weekStartOffset;
    let fastDays = slotCount > 1 ? Math.floor(maxCandidates / slotCount) : Infinity;
    let evaluated = 0;
    let iterationCount = 0;
    while (true) {
      if (lastEpochDay !== undefined && weekStartDay > lastEpochDay) {
        return dates;
      }
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }
      for (let i = 0; i < dayCount; i++) {
        if (--fastDays < 0) {
          if (iterator || this.expandedBudgetMayHitGap(timeSlotOffsets)) return null;
          fastDays = Infinity;
        }
        const dayStartWallMs = (weekStartDay + dayOffsets[i]!) * MS_PER_DAY;
        if (!isSafeTemporalEpochMilliseconds(dayStartWallMs + lastSlotOffset)) return null;
        const dayOffset = resolver.wallSpanConstantOffsetMs(
          dayStartWallMs + firstSlotOffset,
          dayStartWallMs + lastSlotOffset,
        );
        if (!Number.isNaN(dayOffset)) {
          const dayBaseMs = dayStartWallMs - dayOffset;
          if (dayBaseMs + lastSlotOffset < firstEpochMs) continue;
          const firstSlot =
            dayBaseMs + firstSlotOffset < firstEpochMs ? timeSlotOffsets.lowerBound(firstEpochMs - dayBaseMs) : 0;
          for (let slot = firstSlot; slot < slotCount; slot++) {
            const epochMs = dayBaseMs + timeSlotOffsets.at(slot);
            if (untilMs !== undefined && epochMs > untilMs) {
              return dates;
            }
            if (iterator) {
              if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
              const zdt = this.zdtFromEpochMs(epochMs);
              if (!iterator(zdt, dates.length)) return dates;
              dates.push(zdt);
            } else {
              dates.push(this.zdtFromEpochMs(epochMs));
              if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
            }
            if (countLimit !== undefined && dates.length >= countLimit) {
              return dates;
            }
          }
        } else {
          let prevEpochMs = -Infinity;
          for (let slot = 0; slot < slotCount; slot++) {
            const wallMs = dayStartWallMs + timeSlotOffsets.at(slot);
            const epochMs = resolver.resolveWallEpochMs(wallMs);
            if (Number.isNaN(epochMs)) {
              if (wallMs + 18 * MS_PER_HOUR >= firstEpochMs) {
                if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
              }
              continue;
            }
            if (epochMs < prevEpochMs) return null;
            prevEpochMs = epochMs;
            if (epochMs < firstEpochMs) continue;
            if (untilMs !== undefined && epochMs > untilMs) {
              return dates;
            }
            if (iterator) {
              if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
              const zdt = this.zdtFromEpochMs(epochMs);
              if (!iterator(zdt, dates.length)) return dates;
              dates.push(zdt);
            } else {
              dates.push(this.zdtFromEpochMs(epochMs));
              if (++evaluated > maxCandidates) this.assertCandidateBudget(evaluated);
            }
            if (countLimit !== undefined && dates.length >= countLimit) {
              return dates;
            }
          }
        }
      }
      weekStartDay += stepDaysPerWeek;
    }
  }

  private _allTzMonthlyByDayOrMonthDay(
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
  ): Temporal.ZonedDateTime[] | null {
    return this._allGregorianCalendarFastPath(false, iterator, queryLowerBound);
  }

  private processOccurrences(
    occs: Temporal.ZonedDateTime[],
    dates: Temporal.ZonedDateTime[],
    start: Temporal.ZonedDateTime,
    iterator?: InternalRRuleTemporalIterator,
    extraFilters?: (occ: Temporal.ZonedDateTime) => boolean,
  ): {
    shouldBreak: boolean;
  } {
    for (const occ of occs) {
      if (!this.processOccurrence(occ, dates, start, iterator, extraFilters)) return {shouldBreak: true};
    }
    return {shouldBreak: false};
  }

  /** Process one occurrence and report whether generation should continue. */
  private processOccurrence(
    occurrence: Temporal.ZonedDateTime,
    dates: Temporal.ZonedDateTime[],
    start: Temporal.ZonedDateTime,
    iterator?: InternalRRuleTemporalIterator,
    extraFilters?: (occurrence: Temporal.ZonedDateTime) => boolean,
    work?: CandidateWorkBudget,
  ): boolean {
    if (work) {
      if (work.seenOccurrences.size === 0 && dates.length > 0) {
        for (const date of dates) work.seenOccurrences.add(date.epochNanoseconds);
      }
      if (work.seenOccurrences.has(occurrence.epochNanoseconds)) return true;
      work.seenOccurrences.add(occurrence.epochNanoseconds);
    }
    if (Temporal.ZonedDateTime.compare(occurrence, start) < 0) return true;
    if (this.opts.until && Temporal.ZonedDateTime.compare(occurrence, this.opts.until) > 0) return false;
    if (extraFilters && !extraFilters(occurrence)) return true;
    // EXDATE is applied during generation only for streaming iterator paths;
    // non-streaming recurrence sets subtract it during finalization.
    if (iterator && this.isExcluded(occurrence)) return true;
    if (iterator && !iterator(occurrence, dates.length)) return false;
    dates.push(occurrence);
    return !this.shouldBreakForCountLimit(dates.length);
  }

  /**
   * Returns all occurrences of the rule.
   * @param iterator - An optional callback iterator function that can be used to filter or modify the occurrences.
   * @returns An array of Temporal.ZonedDateTime objects representing all occurrences of the rule.
   */
  private _allMonthlyByDayOrMonthDay(
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
  ): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    const work = this.createCandidateWorkBudget();
    let iterationCount = 0;
    const start = this.originalDtstart;
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return this.applyCountLimitAndMergeRDates(dates, iterator);
    }

    let monthCursor: Temporal.PlainDate | undefined = start.toPlainDate().with({day: 1});
    const untilDate = this.opts.until?.withTimeZone(start.timeZoneId).withCalendar(start.calendarId).toPlainDate();
    const emit = (candidate: Temporal.ZonedDateTime) =>
      this.processOccurrence(candidate, dates, start, iterator, undefined, work);

    // Adjacent months can select different times on a shared date. Without
    // BYSETPOS they select identical times, which processOccurrence deduplicates.
    const mergeTimes =
      this.opts.bySetPos && this.opts.interval === 1 && this.monthDaysWithSkip && !this.hasSingleExpandedTimeSlot();
    let pending: Temporal.ZonedDateTime[] = [];
    let monthDates: Temporal.PlainDate[] | undefined;
    const visit = mergeTimes
      ? (candidate: Temporal.ZonedDateTime) => {
          pending.push(candidate);
          return true;
        }
      : emit;

    while (monthCursor) {
      if (++iterationCount > this.maxIterations) {
        throw new Error(`Maximum iterations (${this.maxIterations}) exceeded in all()`);
      }

      const completed =
        this.visitUtcPeriodCandidates(monthCursor, visit, queryLowerBound ?? start, this.opts.until, work) ??
        this.visitPeriodCandidates(
          monthDates ?? this.generateMonthlyDateCandidates(monthCursor),
          visit,
          queryLowerBound ?? start,
          this.opts.until,
          work,
        );
      if (!completed) break;
      monthCursor = this.nextMonthlyPeriod(monthCursor, untilDate);
      monthDates = undefined;
      if (pending.length) {
        // Rank each month separately, then hold only the shared day for the
        // next month so COUNT and streaming queries see chronological instants.
        const selected = sortedUniqueDates(pending);
        pending = [];
        const last = selected[selected.length - 1]!.toPlainDate();
        if (monthCursor) monthDates = this.generateMonthlyDateCandidates(monthCursor);
        const shared = monthDates?.some((date) => date.equals(last));
        for (const candidate of selected) {
          if (shared && candidate.toPlainDate().equals(last)) pending.push(candidate);
          else if (!emit(candidate)) return this.applyCountLimitAndMergeRDates(dates, iterator);
        }
      }
    }

    return this.applyCountLimitAndMergeRDates(dates, iterator);
  }

  private nextMonthlyPeriod(month: Temporal.PlainDate, until?: Temporal.PlainDate): Temporal.PlainDate | undefined {
    let next: Temporal.PlainDate;
    try {
      next = month.add({months: this.opts.interval!});
    } catch {
      return undefined;
    }
    if (!until || Temporal.PlainDate.compare(next, until) <= 0) return next;

    // A negative BYMONTHDAY can move onto the last day of the previous month.
    if (
      this.opts.skip === 'BACKWARD' &&
      this.monthDaysWithSkip &&
      next.subtract({days: 1}).equals(until) &&
      this.generateMonthlyDateCandidates(next).some((date) => date.equals(until))
    ) {
      return next;
    }
    return undefined;
  }

  private _allWeekly(
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
  ): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    const work = this.createCandidateWorkBudget();
    let iterationCount = 0;
    const start = this.originalDtstart;
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return this.applyCountLimitAndMergeRDates(dates, iterator);
    }

    // Build the list of target weekdays (1=Mon..7=Sun)
    const dayMap = weekdayToIsoDay;
    // If no BYDAY, default to DTSTART’s weekday token
    const dows = this.opts.byDay
      ? [...(this.allByDayIsoDays ?? [])]
      : this.opts.byMonthDay && this.opts.byMonthDay.length > 0
        ? [...Object.values(dayMap)]
        : [start.dayOfWeek];

    // Get the week start day (default to Monday if not specified)
    const wkstToken = extractWeekdayToken(this.opts.wkst || 'MO') ?? 'MO';
    const wkstDay = dayMap[wkstToken] ?? 1;

    // RFC 5545 anchors WEEKLY INTERVAL periods to DTSTART's week. In
    // particular, do not re-anchor the cadence to the following week when all
    // matching weekdays in DTSTART's week are already in the past.
    const startWeekOffset = (start.dayOfWeek - wkstDay + 7) % 7;
    let weekCursor = start.toPlainDate().subtract({days: startWeekOffset});

    while (true) {
      // Generate this week’s occurrences
      if (++iterationCount > this.maxIterations) {
        throw new Error(`Maximum iterations (${this.maxIterations}) exceeded in all()`);
      }

      const dateCandidates = dows
        .map((dw) => {
          const delta = (dw - wkstDay + 7) % 7;
          return weekCursor.add({days: delta});
        })
        .filter((date) => this.matchesByMonth(date) && this.matchesByMonthDay(date));
      const completed = this.visitPeriodCandidates(
        dateCandidates,
        (candidate) => this.processOccurrence(candidate, dates, start, iterator, undefined, work),
        queryLowerBound ?? start,
        this.opts.until,
        work,
      );
      if (!completed) break;
      try {
        weekCursor = weekCursor.add({weeks: this.opts.interval!});
      } catch {
        break;
      }
      if (this.opts.until) {
        const localUntil = this.opts.until.withTimeZone(start.timeZoneId).withCalendar(start.calendarId);
        if (Temporal.PlainDate.compare(weekCursor, localUntil.toPlainDate()) > 0) {
          break;
        }
      }
    }

    return this.applyCountLimitAndMergeRDates(dates, iterator);
  }

  private _allYearlyComplex(
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
  ): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    const work = this.createCandidateWorkBudget();
    let iterationCount = 0;
    const start = this.originalDtstart;
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return this.applyCountLimitAndMergeRDates(dates, iterator);
    }
    if (this.opts.until && Temporal.ZonedDateTime.compare(this.opts.until, start) < 0) {
      return this.applyCountLimitAndMergeRDates(dates, iterator);
    }

    let yearCursor = start.toPlainDate().with({month: 1, day: 1});
    const lastGenerationYear = this.opts.until
      ? this.opts.until.withTimeZone(start.timeZoneId).withCalendar(start.calendarId).year +
        (this.opts.freq === 'WEEKLY' && this.opts.byWeekNo ? 1 : 0)
      : undefined;

    while (true) {
      if (++iterationCount > this.maxIterations) {
        throw new Error(`Maximum iterations (${this.maxIterations}) exceeded in all()`);
      }

      const visit = (candidate: Temporal.ZonedDateTime) =>
        this.processOccurrence(candidate, dates, start, iterator, undefined, work);
      const completed =
        this.visitUtcPeriodCandidates(yearCursor, visit, queryLowerBound ?? start, this.opts.until, work) ??
        this.visitPeriodCandidates(
          this.generateYearlyDateCandidates(yearCursor),
          visit,
          queryLowerBound ?? start,
          this.opts.until,
          work,
        );
      if (!completed) break;

      const interval = this.opts.freq === 'WEEKLY' ? 1 : this.opts.interval!;
      try {
        yearCursor = yearCursor.add({years: interval});
      } catch {
        break;
      }
      if (lastGenerationYear !== undefined && yearCursor.year > lastGenerationYear) break;
    }

    return this.applyCountLimitAndMergeRDates(dates, iterator);
  }

  private _allMinutelySecondlyComplex(iterator?: InternalRRuleTemporalIterator): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    let iterationCount = 0;
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return this.applyCountLimitAndMergeRDates(dates, iterator);
    }
    let current = this.computeFirst();

    while (true) {
      if (++iterationCount > this.maxIterations) {
        throw new Error(`Maximum iterations (${this.maxIterations}) exceeded in all()`);
      }

      if (this.opts.until && Temporal.ZonedDateTime.compare(current, this.opts.until) > 0) {
        break;
      }

      // Check if current date matches all constraints
      if (this.matchesAll(current)) {
        // Skip excluded dates only when iterator is provided
        if (iterator && this.isExcluded(current)) {
          current = this.nextCandidateSameDate(current);
          continue;
        }
        if (iterator && !iterator(current, dates.length)) {
          break;
        }
        dates.push(current);
        if (this.shouldBreakForCountLimit(dates.length)) {
          break;
        }
        current = this.nextCandidateSameDate(current);
      } else {
        // Current date doesn't match constraints, find next candidate efficiently
        current = this.findNextValidDate(current);
      }
    }

    return this.applyCountLimitAndMergeRDates(dates, iterator);
  }

  private _allMonthlyByWeekNo(
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
  ): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    const work = this.createCandidateWorkBudget();
    let iterationCount = 0;
    const start = this.originalDtstart;
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return this.applyCountLimitAndMergeRDates(dates, iterator);
    }

    let current = start;
    const weekNos = [...this.opts.byWeekNo!].sort((a, b) => a - b);
    const interval = this.opts.interval!;
    // Week 1 can start in December of the preceding calendar year. A query
    // cap in that December still needs candidates from the next week-year.
    const lastGenerationYear = this.opts.until
      ? this.opts.until.withTimeZone(start.timeZoneId).withCalendar(start.calendarId).year + 1
      : undefined;
    let monthsAdvanced = 0;
    let lastYearProcessed = -1;

    outer_loop: while (true) {
      if (this.shouldBreakForCountLimit(dates.length)) {
        break;
      }
      if (++iterationCount > this.maxIterations) {
        throw new Error(`Maximum iterations (${this.maxIterations}) exceeded in all()`);
      }

      const year = current.year;

      // Only process each year once, and only when we've advanced enough to reach a new year
      if (year !== lastYearProcessed && current.month >= start.month) {
        lastYearProcessed = year;

        // Numeric BYWEEKNO order is not date order: -1 follows 1 in time.
        // Sort the combined date set before streaming or applying COUNT.
        const dateCandidates = weekNos.flatMap((weekNo) => this.generateDateCandidatesForWeekInYear(year, weekNo));
        const completed = this.visitDateTimeCandidates(
          dateCandidates,
          1,
          (candidate) => this.processOccurrence(candidate, dates, start, iterator, undefined, work),
          queryLowerBound ?? start,
          this.opts.until,
          work,
        );
        if (!completed) break outer_loop;
      }

      // Advance by the specified monthly interval
      monthsAdvanced += interval;
      current = start.add({months: monthsAdvanced});

      if (lastGenerationYear !== undefined && current.year > lastGenerationYear) break;
    }

    return this.applyCountLimitAndMergeRDates(dates, iterator);
  }

  private _allMonthlyByYearDay(
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
  ): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    const work = this.createCandidateWorkBudget();
    let iterationCount = 0;
    const start = this.originalDtstart;
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return this.applyCountLimitAndMergeRDates(dates, iterator);
    }

    let year = start.year;
    const yearDays = [...this.opts.byYearDay!].sort((a, b) => a - b);
    const interval = this.opts.interval!;
    const startMonthAbs = start.year * 12 + start.month;

    outer_loop: while (true) {
      if (this.shouldBreakForCountLimit(dates.length)) {
        break;
      }
      if (++iterationCount > this.maxIterations) {
        throw new Error(`Maximum iterations (${this.maxIterations}) exceeded in all()`);
      }

      const yearStart = start.toPlainDate().with({year, month: 1, day: 1});
      const lastDayOfYear = yearStart.with({month: 12, day: 31}).dayOfYear;

      const dateCandidates: Temporal.PlainDate[] = [];
      for (const yd of yearDays) {
        const dayNum = yd > 0 ? yd : lastDayOfYear + yd + 1;
        if (dayNum <= 0 || dayNum > lastDayOfYear) continue;
        dateCandidates.push(yearStart.add({days: dayNum - 1}));
      }

      const completed = this.visitDateTimeCandidates(
        dateCandidates,
        1,
        (candidate) => {
          const occurrenceMonth = candidate.year * 12 + candidate.month;
          if ((occurrenceMonth - startMonthAbs) % interval !== 0) return true;
          if (!this.matchesByMonth(candidate)) return true;
          return this.processOccurrence(candidate, dates, start, iterator, undefined, work);
        },
        queryLowerBound ?? start,
        this.opts.until,
        work,
      );
      if (!completed) break outer_loop;

      year++;
      if (this.opts.until && year > this.opts.until.year + 2) {
        break;
      }
      if (!this.opts.until && this.opts.count) {
        const yearsToScan = Math.ceil(this.opts.count / (this.opts.byYearDay!.length || 1)) * interval + 5;
        if (year > start.year + yearsToScan) {
          break;
        }
      }
    }
    return this.applyCountLimitAndMergeRDates(dates, iterator);
  }

  private _allDailyMinutelyHourlyWithBySetPos(iterator?: InternalRRuleTemporalIterator): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    let iterationCount = 0;
    const start = this.originalDtstart;
    if (!this.addDtstartIfNeeded(dates, iterator)) {
      return this.applyCountLimitAndMergeRDates(dates, iterator);
    }

    let cursor;
    let duration;

    switch (this.opts.freq) {
      case 'MINUTELY':
        cursor = start.with({second: 0, microsecond: 0, nanosecond: 0});
        duration = {minutes: this.opts.interval!};
        break;
      case 'HOURLY':
        cursor = start.with({minute: 0, second: 0, microsecond: 0, nanosecond: 0});
        duration = {hours: this.opts.interval!};
        break;
      case 'DAILY':
        cursor = start.with({hour: 0, minute: 0, second: 0, microsecond: 0, nanosecond: 0});
        duration = {days: this.opts.interval!};
        break;
      default:
        // Should not be reached
        return this.applyCountLimitAndMergeRDates(dates, iterator);
    }

    while (true) {
      if (++iterationCount > this.maxIterations) {
        throw new Error(`Maximum iterations (${this.maxIterations}) exceeded in all()`);
      }

      // Generate all occurrences for this period
      let periodOccs = this.expandByTime(cursor);
      periodOccs = periodOccs.filter((occ) => this.matchesAll(occ));
      periodOccs = this.applyBySetPos(periodOccs);

      const {shouldBreak} = this.processOccurrences(periodOccs, dates, start, iterator);
      if (shouldBreak) {
        break;
      }

      cursor = cursor.add(duration);
      if (this.opts.until && Temporal.ZonedDateTime.compare(cursor, this.opts.until) > 0) {
        break;
      }
    }
    return this.applyCountLimitAndMergeRDates(dates, iterator);
  }

  private _allFallback(iterator?: InternalRRuleTemporalIterator): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    let iterationCount = 0;
    let current = this.computeFirst();

    // Include dtstart even if it doesn't match the rule when includeDtstart is true
    if (this.includeDtstart && Temporal.ZonedDateTime.compare(current, this.originalDtstart) > 0) {
      // dtstart doesn't match the rule, but we should include it in non-strict mode
      // Skip if dtstart is excluded and we have an iterator
      if (iterator && this.isExcluded(this.originalDtstart)) {
        // Skip this date but continue processing
      } else {
        if (iterator && !iterator(this.originalDtstart, dates.length)) {
          return this.applyCountLimitAndMergeRDates(dates, iterator);
        }
        dates.push(this.originalDtstart);
        if (this.shouldBreakForCountLimit(dates.length)) {
          return this.applyCountLimitAndMergeRDates(dates, iterator);
        }
      }
    }

    while (true) {
      if (++iterationCount > this.maxIterations) {
        throw new Error(`Maximum iterations (${this.maxIterations}) exceeded in all()`);
      }

      if (this.opts.until && Temporal.ZonedDateTime.compare(current, this.opts.until) > 0) {
        break;
      }
      if (this.matchesAll(current)) {
        // Skip excluded dates only when iterator is provided
        if (iterator && this.isExcluded(current)) {
          // Skip this date but continue iterating
        } else {
          if (iterator && !iterator(current, dates.length)) {
            break;
          }
          dates.push(current);
          if (this.shouldBreakForCountLimit(dates.length)) {
            break;
          }
        }
      }
      current = this.nextCandidateSameDate(current);
    }
    return this.applyCountLimitAndMergeRDates(dates, iterator);
  }

  private matchesSubDailyGregorianEpochDay(epochDay: number): boolean {
    const {byDay, byMonthDay, byYearDay, byWeekNo} = this.opts;
    if (byDay && (this.simpleByDayMask & (1 << (isoDayOfWeekOfEpochDay(epochDay) - 1))) === 0) {
      return false;
    }
    if (this.numericByMonthMask !== 0 || byMonthDay || byYearDay) {
      const civil = gregorianCivilOfEpochDay(epochDay);
      if (this.numericByMonthMask !== 0 && (this.numericByMonthMask & (1 << civil.month)) === 0) {
        return false;
      }
      if (byMonthDay && !matchesNumericList(civil.day, byMonthDay, civil.daysInMonth)) {
        return false;
      }
      if (byYearDay && !matchesNumericList(civil.dayOfYear, byYearDay, civil.daysInYear)) {
        return false;
      }
    }
    if (byWeekNo) {
      const {week, lastWeek} = isoWeekInfoOfEpochDay(epochDay);
      if (!matchesNumericList(week, byWeekNo, lastWeek)) {
        return false;
      }
    }
    return true;
  }

  private nextSubDailyGregorianEpochDay(epochDay: number): number {
    const months = this.numericByMonths;
    const {byWeekNo, byYearDay, byMonthDay} = this.opts;
    const civil =
      months?.length || byYearDay?.length || byMonthDay?.length ? gregorianCivilOfEpochDay(epochDay) : undefined;
    if (months?.length && (this.numericByMonthMask & (1 << civil!.month)) === 0) {
      let nextMonth = 13;
      let firstMonth = 13;
      for (let i = 0; i < months.length; i++) {
        const m = months[i]!;
        if (m < firstMonth) firstMonth = m;
        if (m > civil!.month && m < nextMonth) nextMonth = m;
      }
      return nextMonth <= 12
        ? gregorianEpochDay(civil!.year, nextMonth, 1)
        : gregorianEpochDay(civil!.year + 1, firstMonth, 1);
    }
    if (byWeekNo) {
      const {week, lastWeek} = isoWeekInfoOfEpochDay(epochDay);
      if (!matchesNumericList(week, byWeekNo, lastWeek)) {
        return epochDay + (8 - isoDayOfWeekOfEpochDay(epochDay));
      }
    }
    if (byYearDay && !matchesNumericList(civil!.dayOfYear, byYearDay, civil!.daysInYear)) {
      let minNext = Infinity;
      for (let i = 0; i < byYearDay.length; i++) {
        const d = byYearDay[i]!;
        const target = d > 0 ? d : civil!.daysInYear + d + 1;
        if (target > civil!.dayOfYear && target <= civil!.daysInYear && target < minNext) {
          minNext = target;
        }
      }
      return minNext < Infinity ? epochDay + (minNext - civil!.dayOfYear) : gregorianEpochDay(civil!.year + 1, 1, 1);
    }
    if (byMonthDay && !matchesNumericList(civil!.day, byMonthDay, civil!.daysInMonth)) {
      let minNext = Infinity;
      for (let i = 0; i < byMonthDay.length; i++) {
        const d = byMonthDay[i]!;
        const target = d > 0 ? d : civil!.daysInMonth + d + 1;
        if (target > civil!.day && target <= civil!.daysInMonth && target < minNext) {
          minNext = target;
        }
      }
      if (minNext < Infinity) return epochDay + (minNext - civil!.day);
      return civil!.month === 12
        ? gregorianEpochDay(civil!.year + 1, 1, 1)
        : gregorianEpochDay(civil!.year, civil!.month + 1, 1);
    }
    if (!this.hasOrdinalByDay && this.simpleByDayIsoDays?.length) {
      const dow = isoDayOfWeekOfEpochDay(epochDay);
      let minDelta = 8;
      for (let i = 0; i < this.simpleByDayIsoDays.length; i++) {
        const delta = ((this.simpleByDayIsoDays[i]! - dow + 6) % 7) + 1;
        if (delta < minDelta) minDelta = delta;
      }
      return epochDay + minDelta;
    }
    return epochDay + 1;
  }

  /**
   * HOURLY, MINUTELY, and SECONDLY rules with BYxxx parts (RFC 5545 3.3.10).
   * Periods begin at DTSTART + k * INTERVAL units in exact time, the set the
   * rule has without BYxxx parts (HOURLY;INTERVAL=1 visits a repeated wall hour
   * once, as rawAdvance() does). Parts at or above the frequency's own unit
   * limit which periods occur; BYMINUTE/BYSECOND below it expand a period, and
   * BYSETPOS selects within each period. A period outside the limits jumps to
   * the first period of the next window that can satisfy them. The date-level
   * parts are read in the RSCALE calendar when the rule has a non-Gregorian one.
   */
  private _allSubDailyPeriods(
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
  ): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    const work = this.createCandidateWorkBudget();
    const start = this.originalDtstart;
    if (!this.addDtstartIfNeeded(dates, iterator)) return this.applyCountLimitAndMergeRDates(dates, iterator);

    const {freq, byHour, byMinute, bySecond, bySetPos} = this.opts;
    const rscaleCalendar = this.getRscaleCalendarId();
    const zone = this.generationTimeZone;
    const calendar = start.calendarId;
    const resolver = zone === this.tzid ? this.getZoneResolver() : getZoneOffsetResolver(zone);
    const unitNanoseconds = freq === 'HOURLY' ? NS_PER_HOUR : freq === 'MINUTELY' ? NS_PER_MINUTE : NS_PER_SECOND;
    const stepNanoseconds = unitNanoseconds * BigInt(this.opts.interval!);
    const startNanoseconds = start.epochNanoseconds;
    const untilNanoseconds = this.opts.until?.epochNanoseconds;
    const skipRepeatedHour = freq === 'HOURLY' && this.opts.interval === 1;
    const limitMinutes = freq === 'HOURLY' ? undefined : byMinute;
    const limitSeconds = freq === 'SECONDLY' ? bySecond : undefined;
    const expandMinutes = freq === 'HOURLY' ? byMinute : undefined;
    const expandSeconds = freq === 'SECONDLY' ? undefined : bySecond;
    // Whole-unit steps keep DTSTART's fraction of a second in every period.
    const subsecondNanoseconds = BigInt(start.millisecond * 1_000_000 + start.microsecond * 1_000 + start.nanosecond);
    const useFastMsZoned = this.canUseEpochMillisecondsPrecisionFlag && zone === this.tzid;
    const hasDateFilters = Boolean(
      this.opts.byMonth || this.opts.byWeekNo || this.opts.byYearDay || this.opts.byMonthDay || this.opts.byDay,
    );
    const useIntegerGregorianDate =
      !rscaleCalendar && (calendar === 'iso8601' || calendar === 'gregory') && !this.hasOrdinalByDay;
    const countLimit = this.opts.count;
    const maxIterations = this.maxIterations;
    const maxCandidates = this.maxCandidateEvaluations;

    // Precompute O(1) lookup tables for allowed hours, minutes, and seconds.
    let nextHourTable: Int8Array | undefined;
    if (byHour?.length) {
      nextHourTable = new Int8Array(24);
      for (let h = 0; h < 24; h++) {
        let next = 24;
        for (let i = 0; i < byHour.length; i++) {
          if (byHour[i]! >= h) {
            next = byHour[i]!;
            break;
          }
        }
        nextHourTable[h] = next;
      }
    }
    let nextMinuteTable: Int8Array | undefined;
    if (limitMinutes?.length) {
      nextMinuteTable = new Int8Array(60);
      for (let m = 0; m < 60; m++) {
        let next = 60;
        for (let i = 0; i < limitMinutes.length; i++) {
          if (limitMinutes[i]! >= m) {
            next = limitMinutes[i]!;
            break;
          }
        }
        nextMinuteTable[m] = next;
      }
    }
    let nextSecondTable: Int8Array | undefined;
    if (limitSeconds?.length) {
      nextSecondTable = new Int8Array(60);
      for (let s = 0; s < 60; s++) {
        let next = 60;
        for (let i = 0; i < limitSeconds.length; i++) {
          if (limitSeconds[i]! >= s) {
            next = limitSeconds[i]!;
            break;
          }
        }
        nextSecondTable[s] = next;
      }
    }

    const milliseconds = (epochNanoseconds: bigint) => Number(floorDivBigInt(epochNanoseconds, NS_PER_MILLISECOND));
    /** The first offset transition in (from, to], in nanoseconds. */
    const transitionBetween = (from: bigint, to: bigint): bigint | undefined => {
      const transition = resolver.nextTransitionAfter(
        milliseconds(from),
        Number(ceilDivBigInt(to, NS_PER_MILLISECOND)),
      );
      if (transition === undefined) return undefined;
      const nanoseconds = BigInt(transition) * NS_PER_MILLISECOND;
      return nanoseconds > from && nanoseconds <= to ? nanoseconds : undefined;
    };
    // Occurrences are the only values that need Temporal objects.
    let anchor: Temporal.ZonedDateTime | undefined;
    const zoned = (epochNanoseconds: bigint): Temporal.ZonedDateTime => {
      if (useFastMsZoned) {
        return this.zdtFromEpochMs(Number(epochNanoseconds / NS_PER_MILLISECOND));
      }
      if (isNativeTemporal || zone === 'UTC') return new Temporal.ZonedDateTime(epochNanoseconds, zone, calendar);
      anchor ??= new Temporal.ZonedDateTime(epochNanoseconds, zone, calendar);
      const delta = epochNanoseconds - anchor.epochNanoseconds;
      const deltaMilliseconds = floorDivBigInt(delta, NS_PER_MILLISECOND);
      const remNanoseconds = Number(delta - deltaMilliseconds * NS_PER_MILLISECOND);
      if (remNanoseconds === 0) {
        const deltaMsNum = Number(deltaMilliseconds);
        if (deltaMsNum >= -MAX_CACHED_STEP_MS && deltaMsNum <= MAX_CACHED_STEP_MS) {
          const next = anchor.add(getCachedStepDuration(deltaMsNum));
          anchor = next;
          return next;
        }
      }
      return anchor.add({
        milliseconds: Number(deltaMilliseconds),
        nanoseconds: remNanoseconds,
      });
    };
    // The first instant of a date; no earlier instant falls on it.
    const dateStartFromEpochDay = (day: number): bigint => {
      const wallMs = day * MS_PER_DAY;
      if (isSafeTemporalEpochMilliseconds(wallMs)) {
        const epochMs = resolver.resolveWallEpochMs(wallMs);
        if (!Number.isNaN(epochMs) && isSafeTemporalEpochMilliseconds(epochMs)) {
          return BigInt(epochMs) * NS_PER_MILLISECOND;
        }
      }
      const {year, month} = gregorianYearMonthOfEpochDay(day);
      return new Temporal.PlainDate(year, month, day - gregorianEpochDay(year, month, 1) + 1, calendar).toZonedDateTime(
        zone,
      ).epochNanoseconds;
    };
    const dateStart = (date: Temporal.PlainDate): bigint => date.toZonedDateTime(zone).epochNanoseconds;
    // A later hour, minute, or second of the same day, measured in exact time
    // from the period so a repeated hour is not skipped. Stop at any offset
    // transition first; wall fields are read again after it.
    const withinDay = (from: bigint, deltaNanoseconds: bigint): bigint =>
      transitionBetween(from, from + deltaNanoseconds - 1n) ?? from + deltaNanoseconds;

    // Monotonic emission guard avoids BigInt Set hashing on 99.99% of occurrences.
    let maxEmittedNs = dates.length > 0 ? dates[dates.length - 1]!.epochNanoseconds : -(10n ** 30n);
    const emitCandidateNs = (candidateNs: bigint): boolean => {
      if (candidateNs < startNanoseconds) return true;
      if (untilNanoseconds !== undefined && candidateNs > untilNanoseconds) return false;
      if (candidateNs > maxEmittedNs) {
        maxEmittedNs = candidateNs;
        if (work.seenOccurrences.size > 0) {
          work.seenOccurrences.add(candidateNs);
        }
      } else {
        if (work.seenOccurrences.size === 0 && dates.length > 0) {
          for (const date of dates) work.seenOccurrences.add(date.epochNanoseconds);
        }
        if (work.seenOccurrences.has(candidateNs)) return true;
        work.seenOccurrences.add(candidateNs);
      }
      if (iterator && this.isExcludedEpoch(candidateNs)) return true;
      const zdt = zoned(candidateNs);
      if (iterator && !iterator(zdt, dates.length)) return false;
      dates.push(zdt);
      return countLimit === undefined || dates.length < countLimit;
    };

    const hasExpansion = Boolean(expandMinutes || expandSeconds);
    const hasSetPos = Boolean(bySetPos?.length);
    const expMins = expandMinutes;
    const expSecs = expandSeconds;

    let cachedEpochDay: number | undefined;
    let cachedDate: Temporal.PlainDate | undefined;
    let cachedDateMatches = !hasDateFilters;
    let index = 0n;
    if (queryLowerBound && countLimit === undefined) {
      // A period's expansions stay within its own hour or minute.
      const elapsed = queryLowerBound.epochNanoseconds - unitNanoseconds - startNanoseconds;
      if (elapsed > 0n) index = elapsed / stepNanoseconds;
    }
    let iterationCount = 0;
    while (true) {
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }
      const periodNanoseconds = startNanoseconds + index * stepNanoseconds;
      // Expansions stay within the period's hour or minute, so a period that
      // begins two units past UNTIL cannot contain an occurrence.
      if (untilNanoseconds !== undefined && periodNanoseconds - 2n * unitNanoseconds > untilNanoseconds) break;
      const epochMilliseconds = milliseconds(periodNanoseconds);
      const wallMilliseconds = epochMilliseconds + resolver.offsetMsAt(epochMilliseconds);
      const epochDay = Math.floor(wallMilliseconds / MS_PER_DAY);
      const millisecondOfDay = wallMilliseconds - epochDay * MS_PER_DAY;
      const hour = Math.floor(millisecondOfDay / MS_PER_HOUR);
      const minute = Math.floor(millisecondOfDay / MS_PER_MINUTE) % 60;
      const second = Math.floor(millisecondOfDay / MS_PER_SECOND) % 60;
      // HOURLY;INTERVAL=1 visits the second instance of a repeated hour as
      // rawAdvance() does: not at all.
      if (skipRepeatedHour && index > 0n) {
        const previousHourNanoseconds = periodNanoseconds - NS_PER_HOUR;
        if (transitionBetween(previousHourNanoseconds, periodNanoseconds) !== undefined) {
          const previousMilliseconds = milliseconds(previousHourNanoseconds);
          const previousWall = previousMilliseconds + resolver.offsetMsAt(previousMilliseconds);
          if (Math.floor(previousWall / MS_PER_HOUR) === Math.floor(wallMilliseconds / MS_PER_HOUR)) {
            index += 1n;
            continue;
          }
        }
      }
      if (hasDateFilters && epochDay !== cachedEpochDay) {
        cachedEpochDay = epochDay;
        if (useIntegerGregorianDate) {
          cachedDateMatches = this.matchesSubDailyGregorianEpochDay(epochDay);
        } else {
          const {year, month} = gregorianYearMonthOfEpochDay(epochDay);
          cachedDate = new Temporal.PlainDate(year, month, epochDay - gregorianEpochDay(year, month, 1) + 1, calendar);
          if (rscaleCalendar) {
            cachedDate = this.toRscaleDate(cachedDate, rscaleCalendar);
            cachedDateMatches = this.rscaleDateMatches(rscaleCalendar, cachedDate);
          } else {
            cachedDateMatches = this.matchesSubDailyDate(cachedDate);
          }
        }
      }

      // The earliest instant at which a failed limit can next be satisfied.
      let windowStart: bigint | undefined;
      if (!cachedDateMatches) {
        windowStart = useIntegerGregorianDate
          ? dateStartFromEpochDay(this.nextSubDailyGregorianEpochDay(epochDay))
          : dateStart(
              rscaleCalendar
                ? this.rscaleDate(this.rscaleEpochDay(this.nextRscaleDateCandidate(rscaleCalendar, cachedDate!)))
                : this.nextSubDailyDateCandidate(cachedDate!),
            );
      } else if (nextHourTable !== undefined && nextHourTable[hour] !== hour) {
        const nextHour = nextHourTable[hour]!;
        const elapsed = BigInt((minute * 60 + second) * 1_000) * NS_PER_MILLISECOND + subsecondNanoseconds;
        windowStart = withinDay(periodNanoseconds, BigInt(nextHour - hour) * NS_PER_HOUR - elapsed);
      } else if (nextMinuteTable !== undefined && nextMinuteTable[minute] !== minute) {
        const nextMinute = nextMinuteTable[minute]!;
        const elapsed = BigInt(second * 1_000) * NS_PER_MILLISECOND + subsecondNanoseconds;
        windowStart = withinDay(periodNanoseconds, BigInt(nextMinute - minute) * NS_PER_MINUTE - elapsed);
      } else if (nextSecondTable !== undefined && nextSecondTable[second] !== second) {
        const nextSecond = nextSecondTable[second]!;
        windowStart = withinDay(periodNanoseconds, BigInt(nextSecond - second) * NS_PER_SECOND - subsecondNanoseconds);
      }
      if (windowStart !== undefined) {
        if (untilNanoseconds !== undefined && windowStart > untilNanoseconds) break;
        // Continue from the first period at or after that window.
        const offset = windowStart - startNanoseconds;
        const next = offset <= 0n ? 0n : ceilDivBigInt(offset, stepNanoseconds);
        index = next > index ? next : index + 1n;
        continue;
      }

      if (!hasExpansion && !hasSetPos) {
        if (++work.evaluated > maxCandidates) this.assertCandidateBudget(work.evaluated);
        if (!emitCandidateNs(periodNanoseconds)) {
          return this.applyCountLimitAndMergeRDates(dates, iterator);
        }
        index += 1n;
        continue;
      }

      if (!hasSetPos) {
        const minM = expMins ? expMins[0]! : minute;
        const maxM = expMins ? expMins[expMins.length - 1]! : minute;
        const minS = expSecs ? expSecs[0]! : second;
        const maxS = expSecs ? expSecs[expSecs.length - 1]! : second;
        const minDelta = BigInt((minM - minute) * 60 + (minS - second)) * NS_PER_SECOND;
        const maxDelta = BigInt((maxM - minute) * 60 + (maxS - second)) * NS_PER_SECOND;
        const spanStart = minDelta < 0n ? periodNanoseconds + minDelta : periodNanoseconds;
        const spanEnd = maxDelta > 0n ? periodNanoseconds + maxDelta : periodNanoseconds;
        if (transitionBetween(spanStart, spanEnd) === undefined) {
          if (expMins && expSecs) {
            for (let mi = 0; mi < expMins.length; mi++) {
              const mDelta = (expMins[mi]! - minute) * 60;
              for (let si = 0; si < expSecs.length; si++) {
                if (++work.evaluated > maxCandidates) this.assertCandidateBudget(work.evaluated);
                const candidateNs = periodNanoseconds + BigInt(mDelta + (expSecs[si]! - second)) * NS_PER_SECOND;
                if (!emitCandidateNs(candidateNs)) {
                  return this.applyCountLimitAndMergeRDates(dates, iterator);
                }
              }
            }
          } else if (expMins) {
            for (let mi = 0; mi < expMins.length; mi++) {
              if (++work.evaluated > maxCandidates) this.assertCandidateBudget(work.evaluated);
              const candidateNs = periodNanoseconds + BigInt((expMins[mi]! - minute) * 60) * NS_PER_SECOND;
              if (!emitCandidateNs(candidateNs)) {
                return this.applyCountLimitAndMergeRDates(dates, iterator);
              }
            }
          } else {
            for (let si = 0; si < expSecs!.length; si++) {
              if (++work.evaluated > maxCandidates) this.assertCandidateBudget(work.evaluated);
              const candidateNs = periodNanoseconds + BigInt(expSecs![si]! - second) * NS_PER_SECOND;
              if (!emitCandidateNs(candidateNs)) {
                return this.applyCountLimitAndMergeRDates(dates, iterator);
              }
            }
          }
          index += 1n;
          continue;
        }
      }

      const candidates: bigint[] = [];
      let period: Temporal.ZonedDateTime | undefined;
      for (const candidateMinute of expMins ?? [minute]) {
        for (const candidateSecond of expSecs ?? [second]) {
          this.recordCandidateEvaluation(work);
          const delta = BigInt((candidateMinute - minute) * 60 + (candidateSecond - second)) * NS_PER_SECOND;
          const candidateNanoseconds = periodNanoseconds + delta;
          const earlier = delta < 0n ? candidateNanoseconds : periodNanoseconds;
          const later = delta < 0n ? periodNanoseconds : candidateNanoseconds;
          if (delta === 0n || transitionBetween(earlier, later) === undefined) {
            candidates.push(candidateNanoseconds);
            continue;
          }
          // Across a transition, keep the period's offset in a repeated hour and
          // omit times a gap skips.
          period ??= zoned(periodNanoseconds);
          const candidate = period.with({minute: candidateMinute, second: candidateSecond});
          if (candidate.hour === hour && candidate.minute === candidateMinute && candidate.second === candidateSecond) {
            candidates.push(candidate.epochNanoseconds);
          }
        }
      }
      candidates.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
      const selected = hasSetPos
        ? this.applyBySetPosToSortedList(candidates).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
        : candidates;
      for (let position = 0; position < selected.length; position++) {
        const candidate = selected[position]!;
        if (candidate < startNanoseconds || (position > 0 && candidate === selected[position - 1])) continue;
        if (!emitCandidateNs(candidate)) {
          return this.applyCountLimitAndMergeRDates(dates, iterator);
        }
      }
      index += 1n;
    }
    return this.applyCountLimitAndMergeRDates(dates, iterator);
  }

  private matchesSubDailyDate(date: Temporal.PlainDate): boolean {
    return (
      this.matchesByMonth(date) &&
      this.matchesByWeekNo(date) &&
      this.matchesByYearDay(date) &&
      this.matchesByMonthDay(date) &&
      this.matchesByDay(date)
    );
  }

  /** A later date that may satisfy the date-level parts; none before it can. */
  private nextSubDailyDateCandidate(date: Temporal.PlainDate): Temporal.PlainDate {
    const months = this.numericByMonths;
    if (months?.length && !months.includes(date.month)) {
      const sorted = [...months].sort((left, right) => left - right);
      const month = sorted.find((value) => value > date.month);
      return month === undefined
        ? date.with({month: 1, day: 1}).add({years: 1}).with({month: sorted[0]!})
        : date.with({month, day: 1});
    }
    if (!this.matchesByWeekNo(date)) {
      // ISO weeks start on Monday and match or fail as a whole.
      return date.add({days: 8 - date.dayOfWeek});
    }
    if (!this.matchesByYearDay(date)) {
      const daysInYear = date.daysInYear;
      const last = this.lastByYearDay(date);
      const yearDays = this.opts
        .byYearDay!.map((day) => (day > 0 ? day : last + day + 1))
        .filter((day) => day > date.dayOfYear && day <= daysInYear);
      if (yearDays.length) return date.add({days: Math.min(...yearDays) - date.dayOfYear});
      return date.with({month: 1, day: 1}).add({years: 1});
    }
    if (!this.matchesByMonthDay(date)) {
      const daysInMonth = date.daysInMonth;
      const monthDays = this.opts
        .byMonthDay!.map((day) => (day > 0 ? day : daysInMonth + day + 1))
        .filter((day) => day > date.day && day <= daysInMonth);
      if (monthDays.length) return date.with({day: Math.min(...monthDays)});
      return date.with({day: 1}).add({months: 1});
    }
    if (!this.hasOrdinalByDay && this.simpleByDayIsoDays?.length) {
      const deltas = this.simpleByDayIsoDays.map((day) => ((day - date.dayOfWeek + 6) % 7) + 1);
      return date.add({days: Math.min(...deltas)});
    }
    return date.add({days: 1});
  }

  /** Calendar periods advance independently of the dates and times they emit.
   * Invalid inherited dates and nonexistent wall times do not consume COUNT
   * or change DTSTART's fields for the following period (RFC 5545 3.3.10).
   */
  private _allCalendarPeriods(
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
  ): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    const work = this.createCandidateWorkBudget();
    const start = this.originalDtstart;
    const {freq, interval = 1} = this.opts;
    const startDate = start.toPlainDate();
    const untilDate = this.opts.until?.withTimeZone(start.timeZoneId).withCalendar(start.calendarId).toPlainDate();
    let cursor = freq === 'DAILY' ? startDate : startDate.with({day: 1});
    if (freq === 'YEARLY') cursor = cursor.with({month: 1});
    const duration = freq === 'YEARLY' ? {years: interval} : freq === 'MONTHLY' ? {months: interval} : {days: interval};

    if (!this.addDtstartIfNeeded(dates, iterator)) return this.applyCountLimitAndMergeRDates(dates, iterator);
    if (freq === 'DAILY' && this.simpleByDayIsoDays?.length) {
      const firstStep = this.findFirstMatchingDailyStep(cursor.dayOfWeek, interval, this.simpleByDayIsoDays);
      if (firstStep === null) return this.applyCountLimitAndMergeRDates(dates, iterator);
      cursor = cursor.add({days: firstStep * interval});
    }
    for (let iteration = 0; ; iteration++) {
      if (untilDate && Temporal.PlainDate.compare(cursor, untilDate) > 0) break;
      if (iteration >= this.maxIterations) {
        throw new Error(`Maximum iterations (${this.maxIterations}) exceeded in all()`);
      }
      const candidates: Temporal.PlainDate[] = [];
      if (freq === 'DAILY') {
        if (
          this.matchesByMonth(cursor) &&
          this.matchesByMonthDay(cursor) &&
          this.matchesByDay(cursor) &&
          this.matchesByYearDay(cursor) &&
          this.matchesByWeekNo(cursor)
        )
          candidates.push(cursor);
      } else {
        const months = freq === 'YEARLY' ? (this.opts.byMonth ?? [start.monthCode]) : [cursor.month];
        for (const month of months) {
          if (freq === 'MONTHLY' && !this.matchesByMonth(cursor)) continue;
          let monthStart: Temporal.PlainDate;
          try {
            monthStart = cursor.with(typeof month === 'number' ? {month} : {monthCode: month}, {overflow: 'reject'});
          } catch {
            continue;
          }
          const date = this.applySkipForDay(monthStart, start.day);
          if (date) candidates.push(date);
        }
      }
      if (
        !this.visitPeriodCandidates(
          candidates,
          (candidate) => this.processOccurrence(candidate, dates, start, iterator, undefined, work),
          queryLowerBound ?? start,
          this.opts.until,
          work,
        )
      )
        break;
      cursor = cursor.add(duration);
    }
    return this.applyCountLimitAndMergeRDates(dates, iterator);
  }

  private allDirectPublicFastPath(): TOutput[] | null {
    const outputConstructor = this.outputTemporal?.ZonedDateTime;
    if (
      !outputConstructor ||
      (outputConstructor as unknown) === Temporal.ZonedDateTime ||
      this.outputConstructorFastPathAvailable === false ||
      this.opts.rDate?.length ||
      this.opts.exDate?.length ||
      this.includeDtstart ||
      this.opts.count === 0 ||
      this.opts.rscale ||
      !this.canUseEpochMillisecondsPrecisionFlag ||
      this.originalDtstart.timeZoneId !== this.tzid ||
      !['iso8601', 'gregory'].includes(this.originalDtstart.calendarId) ||
      this.opts.byMonth ||
      this.opts.byMonthDay ||
      this.opts.byYearDay ||
      this.opts.byWeekNo ||
      this.opts.bySetPos ||
      this.opts.byDay ||
      this.opts.byHour ||
      this.opts.byMinute ||
      this.opts.bySecond
    ) {
      return null;
    }
    const freq = this.opts.freq;
    if (freq !== 'SECONDLY' && freq !== 'MINUTELY' && freq !== 'HOURLY') {
      return null;
    }
    if (this.opts.count === undefined && !this.opts.until) {
      throw new Error('all() requires iterator when no COUNT/UNTIL');
    }
    const startMs = this.getOriginalDtstartEpochMs();
    const untilMs = this.opts.until?.epochMilliseconds;
    if (untilMs !== undefined && untilMs < startMs) return [];

    const stepMs =
      (freq === 'HOURLY' ? MS_PER_HOUR : freq === 'MINUTELY' ? MS_PER_MINUTE : MS_PER_SECOND) * this.opts.interval!;
    if (!Number.isSafeInteger(stepMs) || stepMs <= 0) return null;

    const tzid = this.tzid;
    const calId = this.originalDtstart.calendarId;
    const skipRepeatedWallHour = tzid !== 'UTC' && freq === 'HOURLY' && this.opts.interval === 1;
    const resolver = skipRepeatedWallHour ? this.getZoneResolver() : undefined;
    const maxIterations = this.maxIterations;
    const countLimit = this.opts.count;

    const out = [this.constructPublicDate(BigInt(startMs) * NS_PER_MILLISECOND, tzid, calId)];
    if (countLimit !== undefined && out.length >= countLimit) return out;
    let iterationCount = 1;
    let currentMs = startMs;
    while (true) {
      let nextMs = currentMs + stepMs;
      if (skipRepeatedWallHour) {
        const curOff = resolver!.offsetMsAt(currentMs);
        const nextOff = resolver!.offsetMsAt(nextMs);
        if (nextOff !== curOff) {
          const curHour = Math.floor(((((currentMs + curOff) % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY) / MS_PER_HOUR);
          const nextHour = Math.floor(((((nextMs + nextOff) % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY) / MS_PER_HOUR);
          if (nextHour === curHour) nextMs += stepMs;
        }
      }
      currentMs = nextMs;
      if (++iterationCount > maxIterations) {
        throw new Error(`Maximum iterations (${maxIterations}) exceeded in all()`);
      }
      if (untilMs !== undefined && currentMs > untilMs) break;
      out.push(this.constructPublicDate(BigInt(currentMs) * NS_PER_MILLISECOND, tzid, calId));
      if (countLimit !== undefined && out.length >= countLimit) break;
    }
    return out;
  }

  /**
   * Returns all occurrences of the rule.
   * @param iterator - An optional callback iterator function that can be used to filter or modify the occurrences.
   * @returns An array of Temporal.ZonedDateTime objects representing all occurrences of the rule.
   */
  all(iterator?: RRuleTemporalIterator<TOutput>): TOutput[] {
    if (iterator) {
      // Convert each emitted value exactly once. The old adapter converted for
      // the callback and then converted the returned internal array a second
      // time after traversal completed.
      const publicDates: TOutput[] = [];
      this.allInternal((date, index) => {
        const publicDate = this.toPublicDate(date)!;
        if (!iterator(publicDate, index)) return false;
        publicDates.push(publicDate);
        return true;
      });
      return publicDates;
    }

    if (this.opts.cache !== false) {
      // Rule instances are immutable, so the full occurrence list of a bounded
      // rule can be computed once and shared; return a copy so callers may
      // mutate the array they receive.
      if (!this.publicAllResultCache) {
        const direct = this.allDirectPublicFastPath();
        if (direct) {
          this.publicAllResultCache = direct;
        } else {
          if (!this.allResultCache) {
            this.allResultCache = this.allInternal();
          }
          this.publicAllResultCache = this.toPublicDates(this.allResultCache);
        }
      }
      return this.publicAllResultCache.slice();
    }
    const direct = this.allDirectPublicFastPath();
    if (direct) return direct;
    return this.toPublicDates(this.allInternal());
  }

  private allInternal(
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
    skipEmitBelowMs?: number,
  ): Temporal.ZonedDateTime[] {
    if (this.opts.count === undefined && !this.opts.until && !iterator) {
      throw new Error('all() requires iterator when no COUNT/UNTIL');
    }

    if (iterator && (this.opts.rDate || this.opts.exDate)) {
      return this.iterateRecurrenceSet(iterator, queryLowerBound);
    }

    // COUNT bounds RRULE generation only. Explicit RDATE values are still
    // merged below when COUNT=0, without entering any recurrence period.
    if (this.opts.count === 0) {
      return this.applyCountLimitAndMergeRDates([], iterator);
    }

    if (this.opts.until && Temporal.ZonedDateTime.compare(this.opts.until, this.originalDtstart) < 0) {
      const dates: Temporal.ZonedDateTime[] = [];
      this.addDtstartIfNeeded(dates, iterator);
      return this.applyCountLimitAndMergeRDates(dates, iterator);
    }

    const rscaleCalendar = this.getRscaleCalendarId();
    if (rscaleCalendar) {
      this.assertRscaleCalendarSupported(rscaleCalendar);
      return ['HOURLY', 'MINUTELY', 'SECONDLY'].includes(this.opts.freq)
        ? this._allSubDailyPeriods(iterator, queryLowerBound)
        : this._allRscalePeriods(rscaleCalendar, iterator, queryLowerBound);
    }
    if (
      (this.opts.byWeekNo && this.opts.byYearDay && !this.hasPossibleYearDayWeekNoCombination()) ||
      this.yearlyDaysNeverMatch()
    ) {
      const dates: Temporal.ZonedDateTime[] = [];
      this.addDtstartIfNeeded(dates, iterator);
      return this.applyCountLimitAndMergeRDates(dates, iterator);
    }
    if (iterator) {
      // Integer paths can restart on the general engine at a range boundary.
      // Let the retry rebuild its prefix without delivering it to the caller twice.
      const visit = iterator;
      let nextIndex = 0;
      iterator = (date, index) => {
        if (index < nextIndex) return true;
        nextIndex = index + 1;
        return visit(date, index);
      };
    }
    const utcFastPathDates = this.allUtcFastPath(iterator, queryLowerBound, skipEmitBelowMs);
    if (utcFastPathDates) {
      return this.opts.rDate || this.opts.exDate
        ? this.applyCountLimitAndMergeRDates(utcFastPathDates)
        : utcFastPathDates;
    }

    const tzFastPathDates = this.allTzEpochFastPath(iterator, queryLowerBound, skipEmitBelowMs);
    if (tzFastPathDates) {
      // Like UTC generation, compute the COUNT-bounded rule first, then union
      // RDATE and subtract EXDATE. Streaming uses the recurrence-set iterator.
      return this.opts.rDate || this.opts.exDate
        ? this.applyCountLimitAndMergeRDates(tzFastPathDates)
        : tzFastPathDates;
    }

    if (
      this.opts.freq === 'DAILY' ||
      (['MONTHLY', 'YEARLY'].includes(this.opts.freq) &&
        !this.opts.byDay &&
        !this.opts.byMonthDay &&
        !this.opts.byYearDay &&
        !this.opts.byWeekNo)
    ) {
      return this._allCalendarPeriods(iterator, queryLowerBound);
    }

    // --- 1) MONTHLY + BYDAY/BYMONTHDAY (multi-day expansions) ---
    if (this.opts.freq === 'MONTHLY' && (this.opts.byDay || this.opts.byMonthDay) && !this.opts.byWeekNo) {
      return this._allMonthlyByDayOrMonthDay(iterator, queryLowerBound);
    }

    // --- 2) WEEKLY + BYDAY (or default to DTSTART's weekday) ---
    if (
      this.opts.freq === 'WEEKLY' &&
      !(this.opts.byYearDay && this.opts.byYearDay.length > 0) &&
      !(this.opts.byWeekNo && this.opts.byWeekNo.length > 0)
    ) {
      return this._allWeekly(iterator, queryLowerBound);
    }

    // --- 5) YEARLY + BY... rules (also handles WEEKLY + BYYEARDAY and WEEKLY + BYWEEKNO) ---
    if (
      (this.opts.freq === 'YEARLY' &&
        (this.opts.byDay || this.opts.byMonthDay || this.opts.byYearDay || this.opts.byWeekNo)) ||
      (this.opts.freq === 'WEEKLY' && this.opts.byYearDay && this.opts.byYearDay.length > 0) ||
      (this.opts.freq === 'WEEKLY' && this.opts.byWeekNo && this.opts.byWeekNo.length > 0)
    ) {
      return this._allYearlyComplex(iterator, queryLowerBound);
    }

    // --- 6) HOURLY/MINUTELY/SECONDLY with BYxxx parts ---
    if (
      ['HOURLY', 'MINUTELY', 'SECONDLY'].includes(this.opts.freq) &&
      !this.opts.rscale &&
      (this.opts.byMonth ||
        this.opts.byWeekNo ||
        this.opts.byYearDay ||
        this.opts.byMonthDay ||
        this.opts.byDay ||
        this.opts.byHour ||
        this.opts.byMinute ||
        this.opts.bySecond ||
        this.opts.bySetPos)
    ) {
      return this._allSubDailyPeriods(iterator);
    }

    // --- 6a) MINUTELY/SECONDLY with limiting BYXXX constraints (special case) ---
    if (
      (this.opts.freq === 'MINUTELY' || this.opts.freq === 'SECONDLY') &&
      (this.opts.byMonth || this.opts.byWeekNo || this.opts.byYearDay || this.opts.byMonthDay || this.opts.byDay)
    ) {
      return this._allMinutelySecondlyComplex(iterator);
    }

    // --- 6c) MONTHLY + BYWEEKNO (special case) ---
    if (this.opts.freq === 'MONTHLY' && this.opts.byWeekNo && this.opts.byWeekNo.length > 0) {
      return this._allMonthlyByWeekNo(iterator, queryLowerBound);
    }

    // --- 6d) MONTHLY + BYYEARDAY (special case) ---
    if (
      this.opts.freq === 'MONTHLY' &&
      this.opts.byYearDay &&
      this.opts.byYearDay.length > 0 &&
      !this.opts.byDay &&
      !this.opts.byMonthDay
    ) {
      return this._allMonthlyByYearDay(iterator, queryLowerBound);
    }

    // --- 7) fallback: step + filter ---
    // Handle MINUTELY/HOURLY/DAILY frequency with BYSETPOS
    if ((this.opts.freq === 'MINUTELY' || this.opts.freq === 'HOURLY') && this.opts.bySetPos) {
      return this._allDailyMinutelyHourlyWithBySetPos(iterator);
    }

    return this._allFallback(iterator);
  }

  /** Merge chronological streams and subtract EXDATE. The generated occurrence wins ties. */
  private mergeRecurrenceDates(dates: Temporal.ZonedDateTime[]): Temporal.ZonedDateTime[] {
    const ruleDates = sortedUniqueDates(dates);
    if (!this.opts.rDate?.length) return this.excludeExDates(ruleDates);

    const rDates = this.getSortedRDates();
    const merged: Temporal.ZonedDateTime[] = [];
    let index = 0;
    let rDateEpoch = rDates[index]?.epochNanoseconds;
    for (const date of ruleDates) {
      const epoch = date.epochNanoseconds;
      while (rDateEpoch !== undefined && rDateEpoch < epoch) {
        merged.push(rDates[index++]!);
        rDateEpoch = rDates[index]?.epochNanoseconds;
      }
      if (!this.isExcludedEpoch(epoch)) merged.push(date);
      if (rDateEpoch === epoch) rDateEpoch = rDates[++index]?.epochNanoseconds;
    }
    while (index < rDates.length) merged.push(rDates[index++]!);
    return merged;
  }

  /**
   * Checks if a date is in the exDate list.
   * @param date - Date to check
   * @returns True if the date is excluded
   */
  private isExcluded(date: Temporal.ZonedDateTime): boolean {
    return this.isExcludedEpoch(date.epochNanoseconds);
  }

  private isExcludedEpoch(epochNanoseconds: bigint): boolean {
    if (!this.opts.exDate || this.opts.exDate.length === 0) return false;
    // ZonedDateTime.compare() === 0 is exact-instant equality, so a Set of
    // epochNanoseconds bigints gives the same semantics in O(1) per lookup.
    if (this.exDateEpochNs === undefined) {
      this.exDateEpochNs = new Set(this.opts.exDate.map((exDate) => exDate.epochNanoseconds));
    }
    return this.exDateEpochNs.has(epochNanoseconds);
  }

  /** Sorted, de-duplicated, and EXDATE-filtered explicit recurrence dates. */
  private getSortedRDates(): Temporal.ZonedDateTime[] {
    return (this.sortedRDatesCache ??= this.excludeExDates(sortedUniqueDates(this.opts.rDate ?? [])));
  }

  private numericRDateLowerBound(targetEpochNanoseconds: bigint, strict: boolean): number {
    const dates = this.getSortedRDates();
    let low = 0;
    let high = dates.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      const epoch = dates[middle]!.epochNanoseconds;
      if (strict ? epoch > targetEpochNanoseconds : epoch >= targetEpochNanoseconds) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    return low;
  }

  /**
   * Excludes exDate entries from the given array of dates.
   * @param dates - Array of dates to filter
   * @returns Filtered array with exDate entries removed
   */
  private excludeExDates(dates: Temporal.ZonedDateTime[]): Temporal.ZonedDateTime[] {
    if (!this.opts.exDate || this.opts.exDate.length === 0) return dates;

    return dates.filter((date) => {
      return !this.isExcluded(date);
    });
  }

  /**
   * Finalizes the recurrence set in RFC 5545 order: bound the RRULE-generated
   * dates by COUNT, union RDATE, then subtract EXDATE.
   * @param dates - Array of dates generated by the rule
   * @param iterator - Optional iterator function
   * @returns Final recurrence set
   */
  private applyCountLimitAndMergeRDates(
    dates: Temporal.ZonedDateTime[],
    iterator?: InternalRRuleTemporalIterator,
  ): Temporal.ZonedDateTime[] {
    const count = this.opts.count;
    const ruleDates = count !== undefined && dates.length > count ? dates.slice(0, Math.max(count, 0)) : dates;
    const result = this.mergeRecurrenceDates(ruleDates);

    if (!iterator || (!this.opts.rDate && !this.opts.exDate)) {
      return result;
    }

    return this.applyIterator(result, iterator);
  }

  /**
   * Streams the final recurrence set without materializing the complete RRULE.
   * A rule-only instance keeps COUNT/UNTIL scoped to RRULE generation while
   * sorted RDATE values are merged and EXDATE values are filtered at emission.
   */
  private iterateRecurrenceSet(
    iterator: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
  ): Temporal.ZonedDateTime[] {
    const finalDates: Temporal.ZonedDateTime[] = [];
    const rDates = this.getSortedRDates();
    let rDateIndex = 0;
    let lastSeenEpoch: bigint | undefined;
    let stopped = false;

    const emit = (date: Temporal.ZonedDateTime): boolean => {
      const epoch = date.epochNanoseconds;
      if (lastSeenEpoch === epoch) return true;
      lastSeenEpoch = epoch;

      if (this.isExcluded(date)) return true;
      if (!iterator(date, finalDates.length)) {
        stopped = true;
        return false;
      }
      finalDates.push(date);
      return true;
    };

    const emitRDatesBefore = (epoch: bigint): boolean => {
      while (rDateIndex < rDates.length && rDates[rDateIndex]!.epochNanoseconds < epoch) {
        if (!emit(rDates[rDateIndex++]!)) return false;
      }
      return true;
    };

    const ruleIterator: InternalRRuleTemporalIterator = (date) => {
      if (!emitRDatesBefore(date.epochNanoseconds)) return false;
      if (!emit(date)) return false;

      // RRULE wins ties, matching mergeRecurrenceDates()'s stable order.
      while (rDateIndex < rDates.length && rDates[rDateIndex]!.epochNanoseconds === date.epochNanoseconds) {
        rDateIndex++;
      }
      return true;
    };

    if (this.opts.count === undefined || this.opts.count > 0) {
      const ruleOnly = new RRuleTemporal({
        ...this.cloneOptions(),
        rDate: undefined,
        exDate: undefined,
        cache: false,
      });
      ruleOnly.allInternal(ruleIterator, queryLowerBound);
    }

    while (!stopped && rDateIndex < rDates.length) {
      if (!emit(rDates[rDateIndex++]!)) break;
    }

    return finalDates;
  }

  private applyIterator(
    dates: Temporal.ZonedDateTime[],
    iterator: InternalRRuleTemporalIterator,
  ): Temporal.ZonedDateTime[] {
    const finalDates: Temporal.ZonedDateTime[] = [];

    for (const d of dates) {
      if (!iterator(d, finalDates.length)) break;
      finalDates.push(d);
    }

    return finalDates;
  }

  /** Stops RRULE generation once COUNT rule occurrences have been found. */
  private shouldBreakForCountLimit(matchCount: number): boolean {
    if (this.opts.count === undefined) return false;
    return matchCount >= this.opts.count;
  }

  private hasTimeOfDayBetween(startTime: Temporal.PlainTime, endTime: Temporal.PlainTime): boolean {
    if (Temporal.PlainTime.compare(startTime, endTime) >= 0) return false;

    const base = this.originalDtstart;
    const hours = this.opts.byHour ?? [base.hour];
    const minutes = this.opts.byMinute ?? [base.minute];
    const seconds = this.opts.bySecond ?? [base.second];

    for (const hour of hours) {
      for (const minute of minutes) {
        for (const second of seconds) {
          const candidate = Temporal.PlainTime.from({
            hour,
            minute,
            second,
            millisecond: base.millisecond,
            microsecond: base.microsecond,
            nanosecond: base.nanosecond,
          });
          if (
            Temporal.PlainTime.compare(candidate, startTime) >= 0 &&
            Temporal.PlainTime.compare(candidate, endTime) < 0
          ) {
            return true;
          }
        }
      }
    }

    return false;
  }

  private assertNumericCandidateReachable(candidate: NumericCandidate | null): void {
    if (candidate && candidate.periodIndex >= this.maxIterations) {
      throw new Error(`Maximum iterations (${this.maxIterations}) exceeded in all()`);
    }
  }

  private numericExhaustionCandidate(plan: NumericQueryPlan): NumericCandidate | null {
    if (plan.count < plan.maximumCount) {
      // UNTIL ended the sequence; the legacy generator reaches the first
      // candidate beyond it before stopping.
      return plan.select(plan.count);
    }
    return plan.count > 0 ? plan.select(plan.count - 1) : null;
  }

  private tryNumericNext(
    targetEpochNanoseconds: bigint,
    inclusive: boolean,
  ): NumericQueryResult<Temporal.ZonedDateTime | null> {
    const plan = this.getNumericQueryPlan();
    if (!plan) return {handled: false};

    let index = plan.lowerBound(targetEpochNanoseconds, !inclusive);
    if (!this.opts.rDate && !this.opts.exDate) {
      if (index >= plan.count) {
        this.assertNumericCandidateReachable(this.numericExhaustionCandidate(plan));
        return {handled: true, value: null};
      }

      const candidate = plan.select(index);
      if (!candidate) return {handled: false};
      this.assertNumericCandidateReachable(candidate);
      return {handled: true, value: this.zdtFromEpochMs(candidate.epochMilliseconds)};
    }

    const rDates = this.getSortedRDates();
    const rDate = rDates[this.numericRDateLowerBound(targetEpochNanoseconds, !inclusive)];

    while (index < plan.count) {
      const candidate = plan.select(index);
      if (!candidate) return {handled: false};
      const candidateEpochNanoseconds = BigInt(candidate.epochMilliseconds) * NS_PER_MILLISECOND;

      // The streaming recurrence-set merge flushes earlier RDATE values from
      // inside the next RRULE callback, after that RRULE period's iteration
      // guard has run. Preserve the same maxIterations boundary here.
      this.assertNumericCandidateReachable(candidate);
      if (rDate && rDate.epochNanoseconds < candidateEpochNanoseconds) {
        return {handled: true, value: rDate};
      }

      if (!this.isExcludedEpoch(candidateEpochNanoseconds)) {
        // RRULE wins an exact-instant tie, matching the recurrence-set merge.
        return {handled: true, value: this.zdtFromEpochMs(candidate.epochMilliseconds)};
      }
      index += 1;
    }

    const exhaustionCandidate = this.numericExhaustionCandidate(plan);
    this.assertNumericCandidateReachable(exhaustionCandidate);
    return {handled: true, value: rDate ?? null};
  }

  private tryNumericPrevious(
    targetEpochNanoseconds: bigint,
    inclusive: boolean,
  ): NumericQueryResult<Temporal.ZonedDateTime | null> {
    const plan = this.getNumericQueryPlan();
    if (!plan) return {handled: false};

    // Inclusive previous() stops at the first candidate > target; exclusive
    // previous() stops at the first candidate >= target.
    const stopIndex = plan.lowerBound(targetEpochNanoseconds, inclusive);
    const reachedCandidate = stopIndex < plan.count ? plan.select(stopIndex) : this.numericExhaustionCandidate(plan);
    this.assertNumericCandidateReachable(reachedCandidate);

    let resultIndex = stopIndex - 1;
    if (!this.opts.rDate && !this.opts.exDate) {
      if (resultIndex < 0) {
        return {handled: true, value: null};
      }
      const candidate = plan.select(resultIndex);
      if (!candidate) return {handled: false};
      return {handled: true, value: this.zdtFromEpochMs(candidate.epochMilliseconds)};
    }

    let ruleCandidate: NumericCandidate | null = null;
    while (resultIndex >= 0) {
      const candidate = plan.select(resultIndex);
      if (!candidate) return {handled: false};
      if (!this.isExcludedEpoch(BigInt(candidate.epochMilliseconds) * NS_PER_MILLISECOND)) {
        ruleCandidate = candidate;
        break;
      }
      resultIndex -= 1;
    }

    const rDates = this.getSortedRDates();
    const rDateIndex = this.numericRDateLowerBound(targetEpochNanoseconds, inclusive) - 1;
    const rDate = rDateIndex >= 0 ? rDates[rDateIndex]! : null;
    if (!ruleCandidate) return {handled: true, value: rDate};
    if (rDate && rDate.epochNanoseconds > BigInt(ruleCandidate.epochMilliseconds) * NS_PER_MILLISECOND) {
      return {handled: true, value: rDate};
    }
    return {handled: true, value: this.zdtFromEpochMs(ruleCandidate.epochMilliseconds)};
  }

  private tryNumericBetween(
    startEpochNanoseconds: bigint,
    endEpochNanoseconds: bigint,
    inclusive: boolean,
  ): NumericQueryResult<Temporal.ZonedDateTime[]> {
    if (startEpochNanoseconds > endEpochNanoseconds) return {handled: false};
    const plan = this.getNumericQueryPlan();
    if (!plan) return {handled: false};

    const firstIndex = plan.lowerBound(startEpochNanoseconds, !inclusive);
    const endIndex = plan.lowerBound(endEpochNanoseconds, inclusive);

    // between() caps the temporary legacy rule with an inclusive UNTIL, so it
    // reaches the first occurrence after the end even when the output itself
    // uses exclusive bounds.
    const scanStopIndex = plan.lowerBound(endEpochNanoseconds, true);
    const reachedCandidate =
      scanStopIndex < plan.count ? plan.select(scanStopIndex) : this.numericExhaustionCandidate(plan);
    this.assertNumericCandidateReachable(reachedCandidate);

    if (firstIndex >= endIndex && !this.opts.rDate) {
      return {handled: true, value: []};
    }
    // Every path but a fixed-step one charges each date to the budget
    if (plan.kind !== 'fixed-step') {
      this.assertCandidateBudget(endIndex - firstIndex);
    }

    if (!this.opts.rDate && !this.opts.exDate) {
      const count = endIndex - firstIndex;
      const dates = new Array<Temporal.ZonedDateTime>(count);
      const epochAt = plan.epochAt;
      if (epochAt) {
        for (let index = firstIndex; index < endIndex; index++) {
          const epochMilliseconds = epochAt(index);
          if (Number.isNaN(epochMilliseconds)) return {handled: false};
          dates[index - firstIndex] = this.zdtFromEpochMs(epochMilliseconds);
        }
      } else {
        for (let index = firstIndex; index < endIndex; index++) {
          const candidate = plan.select(index);
          if (!candidate) return {handled: false};
          dates[index - firstIndex] = this.zdtFromEpochMs(candidate.epochMilliseconds);
        }
      }
      return {handled: true, value: dates};
    }

    const ruleDates: Temporal.ZonedDateTime[] = [];
    const epochAt = plan.epochAt;
    for (let index = firstIndex; index < endIndex; index++) {
      let epochMilliseconds: number;
      if (epochAt) {
        epochMilliseconds = epochAt(index);
        if (Number.isNaN(epochMilliseconds)) return {handled: false};
      } else {
        const candidate = plan.select(index);
        if (!candidate) return {handled: false};
        epochMilliseconds = candidate.epochMilliseconds;
      }
      const candidateEpochNanoseconds = BigInt(epochMilliseconds) * NS_PER_MILLISECOND;
      if (!this.isExcludedEpoch(candidateEpochNanoseconds)) {
        ruleDates.push(this.zdtFromEpochMs(epochMilliseconds));
      }
    }

    const rDates = this.getSortedRDates();
    const firstRDateIndex = this.numericRDateLowerBound(startEpochNanoseconds, !inclusive);
    const endRDateIndex = this.numericRDateLowerBound(endEpochNanoseconds, inclusive);
    const dates: Temporal.ZonedDateTime[] = [];
    let ruleIndex = 0;
    let rDateIndex = firstRDateIndex;
    while (ruleIndex < ruleDates.length || rDateIndex < endRDateIndex) {
      const ruleDate = ruleDates[ruleIndex];
      const rDate = rDates[rDateIndex];
      if (!rDate || (ruleDate && ruleDate.epochNanoseconds <= rDate.epochNanoseconds)) {
        dates.push(ruleDate!);
        ruleIndex += 1;
        if (rDate && rDate.epochNanoseconds === ruleDate!.epochNanoseconds) rDateIndex += 1;
      } else {
        dates.push(rDate);
        rDateIndex += 1;
      }
    }
    return {handled: true, value: dates};
  }

  /**
   * Periods a plan may scan while the general engine it replaces stays within
   * maxIterations and maxCandidateEvaluations. previous() backs its search off
   * in powers of four, so its engine can visit four times the periods scanned.
   */
  private periodScanBudget(plan: PeriodQueryPlan, factor: number, limit: number): number {
    const iterations = Math.floor((this.maxIterations - PERIOD_ITERATION_SLACK) / factor);
    const candidates =
      Math.floor(this.maxCandidateEvaluations / (plan.candidatesPerPeriod * factor)) - PERIOD_ITERATION_SLACK;
    return Math.min(limit, iterations, candidates);
  }

  private isExcludedEpochMilliseconds(epochMilliseconds: number): boolean {
    return Boolean(this.opts.exDate?.length) && this.isExcludedEpoch(BigInt(epochMilliseconds) * NS_PER_MILLISECOND);
  }

  /**
   * First RRULE instant at or after `lowerMs` that EXDATE does not remove. An
   * instant after `stopAfterMs` is returned unchecked: a caller holding an
   * earlier RDATE needs no later rule instant. Returns null when UNTIL ends the
   * rule first, and undefined when the general engine must answer.
   */
  private periodScanForward(
    plan: PeriodQueryPlan,
    lowerMs: number,
    stopAfterMs?: number,
    budgetFactor = 1,
  ): number | null | undefined {
    const startMs = this.originalDtstart.epochMilliseconds;
    const untilMs = this.opts.until?.epochMilliseconds;
    const fromMs = Math.max(lowerMs, startMs);
    if (untilMs !== undefined && fromMs > untilMs) return null;
    const budget = this.periodScanBudget(plan, budgetFactor, PERIOD_SCAN_LIMIT);
    const hasExDate = Boolean(this.opts.exDate?.length);

    const step = plan.stepMilliseconds;
    if (step !== undefined) {
      let epochMilliseconds = startMs + Math.ceil((fromMs - startMs) / step) * step;
      if (epochMilliseconds < fromMs) epochMilliseconds += step;
      else if (epochMilliseconds - step >= fromMs) epochMilliseconds -= step;
      for (let scanned = 0; scanned < budget; scanned++, epochMilliseconds += step) {
        if (!isSafeTemporalEpochMilliseconds(epochMilliseconds)) return undefined;
        if (untilMs !== undefined && epochMilliseconds > untilMs) return null;
        if (stopAfterMs !== undefined && epochMilliseconds > stopAfterMs) return epochMilliseconds;
        if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMilliseconds)) return epochMilliseconds;
      }
      return undefined;
    }

    const patternOf = plan.patternForPeriod!;
    const baseDayOf = plan.baseDayForPeriod!;
    const rankedSpan = plan.rankedPeriodWallSpan;
    const utc = this.tzid === 'UTC';
    const resolver = utc ? undefined : this.getZoneResolver();
    const slots = this.timeSlots!;
    const slotCount = slots.length;
    const firstSlotOffset = slots.at(0);
    const lastSlotOffset = slots.at(slotCount - 1);

    // Any offset is under a day, so earlier periods resolve before fromMs.
    let period = Math.max(0, plan.periodOfWall(utc ? fromMs : fromMs - MS_PER_DAY));
    for (let scanned = 0; scanned < budget; scanned++, period++) {
      if (rankedSpan && !utc) {
        const span = rankedSpan(period);
        if (!span) return undefined;
        if (resolver!.timeOfDayMayHitGap(slots, span[0] - MS_PER_DAY, span[1] + MS_PER_DAY)) return undefined;
      }
      const pattern = patternOf(period);
      if (!pattern) return undefined;
      const count = pattern.count;
      if (count === 0) continue;

      const baseDay = baseDayOf(period);
      const dayOffsets = pattern.dayOffsets;
      const firstWallMs = (baseDay + dayOffsets[0]!) * MS_PER_DAY + firstSlotOffset;
      const lastWallMs = (baseDay + dayOffsets[dayOffsets.length - 1]!) * MS_PER_DAY + lastSlotOffset;
      if (!isSafeTemporalEpochMilliseconds(firstWallMs) || !isSafeTemporalEpochMilliseconds(lastWallMs)) {
        return undefined;
      }

      const constOffset = utc ? 0 : resolver!.wallSpanConstantOffsetMs(firstWallMs, lastWallMs);
      const selected = pattern.selected;

      if (!Number.isNaN(constOffset)) {
        if (
          !isSafeTemporalEpochMilliseconds(firstWallMs - constOffset) ||
          !isSafeTemporalEpochMilliseconds(lastWallMs - constOffset)
        ) {
          return undefined;
        }
        if (lastWallMs - constOffset < fromMs) continue;

        if (count === 1) {
          let epochMs: number;
          if (!selected && slotCount === 1) {
            epochMs = firstWallMs - constOffset;
          } else {
            const idx = selected ? selected[0]! : 0;
            epochMs =
              (baseDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY +
              slots.at(idx % slotCount) -
              constOffset;
          }
          if (epochMs < fromMs) continue;
          if (untilMs !== undefined && epochMs > untilMs) return null;
          if (stopAfterMs !== undefined && epochMs > stopAfterMs) return epochMs;
          if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMs)) return epochMs;
          continue;
        }

        const targetWall = fromMs + constOffset;
        let lo = 0;
        let hi = count;
        if (!selected && slotCount === 1) {
          const baseWall = baseDay * MS_PER_DAY + firstSlotOffset;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (baseWall + dayOffsets[mid]! * MS_PER_DAY >= targetWall) hi = mid;
            else lo = mid + 1;
          }
          for (let i = lo; i < count; i++) {
            const epochMs = baseWall + dayOffsets[i]! * MS_PER_DAY - constOffset;
            if (untilMs !== undefined && epochMs > untilMs) return null;
            if (stopAfterMs !== undefined && epochMs > stopAfterMs) return epochMs;
            if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMs)) return epochMs;
          }
        } else {
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            const idx = selected ? selected[mid]! : mid;
            const wallMs =
              (baseDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY + slots.at(idx % slotCount);
            if (wallMs >= targetWall) hi = mid;
            else lo = mid + 1;
          }
          for (let i = lo; i < count; i++) {
            const idx = selected ? selected[i]! : i;
            const epochMs =
              (baseDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY +
              slots.at(idx % slotCount) -
              constOffset;
            if (untilMs !== undefined && epochMs > untilMs) return null;
            if (stopAfterMs !== undefined && epochMs > stopAfterMs) return epochMs;
            if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMs)) return epochMs;
          }
        }
        continue;
      }

      // Period straddles a DST transition: resolve element-by-element.
      for (let i = 0; i < count; i++) {
        const idx = selected ? selected[i]! : i;
        const wallMs = (baseDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY + slots.at(idx % slotCount);
        const epochMs = resolver!.resolveWallEpochMs(wallMs);
        if (Number.isNaN(epochMs) || !isSafeTemporalEpochMilliseconds(epochMs)) return undefined;
        if (epochMs < fromMs) continue;
        if (untilMs !== undefined && epochMs > untilMs) return null;
        if (stopAfterMs !== undefined && epochMs > stopAfterMs) return epochMs;
        if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMs)) return epochMs;
      }
    }
    return undefined;
  }

  /**
   * Last RRULE instant at or before `upperMs` (and UNTIL) that EXDATE does not
   * remove. An instant before `stopBeforeMs` is returned unchecked: a caller
   * holding a later RDATE needs no earlier rule instant. Returns null before
   * DTSTART, and undefined when the general engine must answer.
   */
  private periodScanBackward(plan: PeriodQueryPlan, upperMs: number, stopBeforeMs?: number): number | null | undefined {
    const startMs = this.originalDtstart.epochMilliseconds;
    const untilMs = this.opts.until?.epochMilliseconds;
    const toMs = untilMs === undefined ? upperMs : Math.min(upperMs, untilMs);
    if (toMs < startMs) return null;
    // The general engine can revisit four times these periods (see tryPeriodPrevious()).
    const budget = this.periodScanBudget(plan, 8, PERIOD_SCAN_LIMIT);
    const hasExDate = Boolean(this.opts.exDate?.length);

    const step = plan.stepMilliseconds;
    if (step !== undefined) {
      let epochMilliseconds = startMs + Math.floor((toMs - startMs) / step) * step;
      if (epochMilliseconds > toMs) epochMilliseconds -= step;
      else if (epochMilliseconds + step <= toMs) epochMilliseconds += step;
      for (let scanned = 0; scanned < budget; scanned++, epochMilliseconds -= step) {
        if (epochMilliseconds < startMs) return null;
        if (stopBeforeMs !== undefined && epochMilliseconds < stopBeforeMs) return epochMilliseconds;
        if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMilliseconds)) return epochMilliseconds;
      }
      return undefined;
    }

    const patternOf = plan.patternForPeriod!;
    const baseDayOf = plan.baseDayForPeriod!;
    const rankedSpan = plan.rankedPeriodWallSpan;
    const utc = this.tzid === 'UTC';
    const resolver = utc ? undefined : this.getZoneResolver();
    const slots = this.timeSlots!;
    const slotCount = slots.length;
    const firstSlotOffset = slots.at(0);
    const lastSlotOffset = slots.at(slotCount - 1);

    // Any offset is under a day, so later periods resolve after toMs.
    let period = plan.periodOfWall(utc ? toMs : toMs + MS_PER_DAY);
    for (let scanned = 0; scanned < budget; scanned++, period--) {
      if (period < 0) return null;
      if (rankedSpan && !utc) {
        const span = rankedSpan(period);
        if (!span) return undefined;
        if (resolver!.timeOfDayMayHitGap(slots, span[0] - MS_PER_DAY, span[1] + MS_PER_DAY)) return undefined;
      }
      const pattern = patternOf(period);
      if (!pattern) return undefined;
      const count = pattern.count;
      if (count === 0) continue;

      const baseDay = baseDayOf(period);
      const dayOffsets = pattern.dayOffsets;
      const firstWallMs = (baseDay + dayOffsets[0]!) * MS_PER_DAY + firstSlotOffset;
      const lastWallMs = (baseDay + dayOffsets[dayOffsets.length - 1]!) * MS_PER_DAY + lastSlotOffset;
      if (!isSafeTemporalEpochMilliseconds(firstWallMs) || !isSafeTemporalEpochMilliseconds(lastWallMs)) {
        return undefined;
      }

      const constOffset = utc ? 0 : resolver!.wallSpanConstantOffsetMs(firstWallMs, lastWallMs);
      const selected = pattern.selected;

      if (!Number.isNaN(constOffset)) {
        if (
          !isSafeTemporalEpochMilliseconds(firstWallMs - constOffset) ||
          !isSafeTemporalEpochMilliseconds(lastWallMs - constOffset)
        ) {
          return undefined;
        }
        if (firstWallMs - constOffset > toMs) continue;

        if (count === 1) {
          let epochMs: number;
          if (!selected && slotCount === 1) {
            epochMs = firstWallMs - constOffset;
          } else {
            const idx = selected ? selected[0]! : 0;
            epochMs =
              (baseDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY +
              slots.at(idx % slotCount) -
              constOffset;
          }
          if (epochMs > toMs) continue;
          if (epochMs < startMs) return null;
          if (stopBeforeMs !== undefined && epochMs < stopBeforeMs) return epochMs;
          if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMs)) return epochMs;
          continue;
        }

        const targetWall = toMs + constOffset;
        let lo = 0;
        let hi = count;
        if (!selected && slotCount === 1) {
          const baseWall = baseDay * MS_PER_DAY + firstSlotOffset;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (baseWall + dayOffsets[mid]! * MS_PER_DAY > targetWall) hi = mid;
            else lo = mid + 1;
          }
          for (let i = lo - 1; i >= 0; i--) {
            const epochMs = baseWall + dayOffsets[i]! * MS_PER_DAY - constOffset;
            if (epochMs < startMs) return null;
            if (stopBeforeMs !== undefined && epochMs < stopBeforeMs) return epochMs;
            if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMs)) return epochMs;
          }
        } else {
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            const idx = selected ? selected[mid]! : mid;
            const wallMs =
              (baseDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY + slots.at(idx % slotCount);
            if (wallMs > targetWall) hi = mid;
            else lo = mid + 1;
          }
          for (let i = lo - 1; i >= 0; i--) {
            const idx = selected ? selected[i]! : i;
            const epochMs =
              (baseDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY +
              slots.at(idx % slotCount) -
              constOffset;
            if (epochMs < startMs) return null;
            if (stopBeforeMs !== undefined && epochMs < stopBeforeMs) return epochMs;
            if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMs)) return epochMs;
          }
        }
        continue;
      }

      // Period straddles a DST transition: resolve element-by-element from end.
      for (let i = count - 1; i >= 0; i--) {
        const idx = selected ? selected[i]! : i;
        const wallMs = (baseDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY + slots.at(idx % slotCount);
        const epochMs = resolver!.resolveWallEpochMs(wallMs);
        if (Number.isNaN(epochMs) || !isSafeTemporalEpochMilliseconds(epochMs)) return undefined;
        if (epochMs > toMs) continue;
        if (epochMs < startMs) return null;
        if (stopBeforeMs !== undefined && epochMs < stopBeforeMs) return epochMs;
        if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMs)) return epochMs;
      }
    }
    return undefined;
  }

  /** RRULE instants in [lowerMs, upperMs] without EXDATEs, or null when the general engine must answer. */
  private periodEpochsBetween(plan: PeriodQueryPlan, lowerMs: number, upperMs: number): number[] | null {
    const startMs = this.originalDtstart.epochMilliseconds;
    const untilMs = this.opts.until?.epochMilliseconds;
    const fromMs = Math.max(lowerMs, startMs);
    const toMs = untilMs === undefined ? upperMs : Math.min(upperMs, untilMs);
    const epochs: number[] = [];
    if (fromMs > toMs) return epochs;
    const budget = this.periodScanBudget(plan, 1, Infinity);
    const hasExDate = Boolean(this.opts.exDate?.length);

    const step = plan.stepMilliseconds;
    if (step !== undefined) {
      let first = startMs + Math.ceil((fromMs - startMs) / step) * step;
      if (first < fromMs) first += step;
      else if (first - step >= fromMs) first -= step;
      if ((toMs - first) / step >= budget) return null;
      for (let epochMilliseconds = first; epochMilliseconds <= toMs; epochMilliseconds += step) {
        if (!isSafeTemporalEpochMilliseconds(epochMilliseconds)) return null;
        if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMilliseconds)) epochs.push(epochMilliseconds);
      }
      return epochs;
    }

    const patternOf = plan.patternForPeriod!;
    const baseDayOf = plan.baseDayForPeriod!;
    const rankedSpan = plan.rankedPeriodWallSpan;
    const utc = this.tzid === 'UTC';
    const resolver = utc ? undefined : this.getZoneResolver();
    const slots = this.timeSlots!;
    const slotCount = slots.length;
    const firstSlotOffset = slots.at(0);
    const lastSlotOffset = slots.at(slotCount - 1);

    const firstPeriod = Math.max(0, plan.periodOfWall(utc ? fromMs : fromMs - MS_PER_DAY));
    const lastPeriod = plan.periodOfWall(utc ? toMs : toMs + MS_PER_DAY);
    if (lastPeriod - firstPeriod >= budget) return null;

    for (let period = firstPeriod; period <= lastPeriod; period++) {
      if (rankedSpan && !utc) {
        const span = rankedSpan(period);
        if (!span) return null;
        if (resolver!.timeOfDayMayHitGap(slots, span[0] - MS_PER_DAY, span[1] + MS_PER_DAY)) return null;
      }
      const pattern = patternOf(period);
      if (!pattern) return null;
      const count = pattern.count;
      if (count === 0) continue;

      const baseDay = baseDayOf(period);
      const dayOffsets = pattern.dayOffsets;
      const firstWallMs = (baseDay + dayOffsets[0]!) * MS_PER_DAY + firstSlotOffset;
      const lastWallMs = (baseDay + dayOffsets[dayOffsets.length - 1]!) * MS_PER_DAY + lastSlotOffset;
      if (!isSafeTemporalEpochMilliseconds(firstWallMs) || !isSafeTemporalEpochMilliseconds(lastWallMs)) {
        return null;
      }

      const constOffset = utc ? 0 : resolver!.wallSpanConstantOffsetMs(firstWallMs, lastWallMs);
      const selected = pattern.selected;

      if (!Number.isNaN(constOffset)) {
        if (
          !isSafeTemporalEpochMilliseconds(firstWallMs - constOffset) ||
          !isSafeTemporalEpochMilliseconds(lastWallMs - constOffset)
        ) {
          return null;
        }
        if (lastWallMs - constOffset < fromMs || firstWallMs - constOffset > toMs) continue;

        if (count === 1) {
          let epochMs: number;
          if (!selected && slotCount === 1) {
            epochMs = firstWallMs - constOffset;
          } else {
            const idx = selected ? selected[0]! : 0;
            epochMs =
              (baseDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY +
              slots.at(idx % slotCount) -
              constOffset;
          }
          if (epochMs >= fromMs && epochMs <= toMs && (!hasExDate || !this.isExcludedEpochMilliseconds(epochMs))) {
            epochs.push(epochMs);
          }
          continue;
        }

        const fromWall = fromMs + constOffset;
        const toWall = toMs + constOffset;
        if (!selected && slotCount === 1) {
          const baseWall = baseDay * MS_PER_DAY + firstSlotOffset;
          let lo = 0;
          if (firstWallMs < fromWall) {
            let hi = count;
            while (lo < hi) {
              const mid = (lo + hi) >>> 1;
              if (baseWall + dayOffsets[mid]! * MS_PER_DAY >= fromWall) hi = mid;
              else lo = mid + 1;
            }
          }
          for (let i = lo; i < count; i++) {
            const wallMs = baseWall + dayOffsets[i]! * MS_PER_DAY;
            if (wallMs > toWall) break;
            const epochMs = wallMs - constOffset;
            if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMs)) epochs.push(epochMs);
          }
        } else {
          let lo = 0;
          if (firstWallMs < fromWall) {
            let hi = count;
            while (lo < hi) {
              const mid = (lo + hi) >>> 1;
              const idx = selected ? selected[mid]! : mid;
              const wallMs =
                (baseDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY + slots.at(idx % slotCount);
              if (wallMs >= fromWall) hi = mid;
              else lo = mid + 1;
            }
          }
          for (let i = lo; i < count; i++) {
            const idx = selected ? selected[i]! : i;
            const wallMs =
              (baseDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY + slots.at(idx % slotCount);
            if (wallMs > toWall) break;
            const epochMs = wallMs - constOffset;
            if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMs)) epochs.push(epochMs);
          }
        }
        continue;
      }

      // Period straddles a DST transition: resolve element-by-element.
      for (let i = 0; i < count; i++) {
        const idx = selected ? selected[i]! : i;
        const wallMs = (baseDay + dayOffsets[Math.floor(idx / slotCount)]!) * MS_PER_DAY + slots.at(idx % slotCount);
        const epochMs = resolver!.resolveWallEpochMs(wallMs);
        if (Number.isNaN(epochMs) || !isSafeTemporalEpochMilliseconds(epochMs)) return null;
        if (epochMs < fromMs || epochMs > toMs) continue;
        if (!hasExDate || !this.isExcludedEpochMilliseconds(epochMs)) epochs.push(epochMs);
      }
    }
    return epochs;
  }

  private tryPeriodNext(
    targetEpochNanoseconds: bigint,
    inclusive: boolean,
  ): NumericQueryResult<Temporal.ZonedDateTime | null> {
    const plan = this.getPeriodQueryPlan();
    if (!plan) return {handled: false};

    const rDate = this.opts.rDate
      ? this.getSortedRDates()[this.numericRDateLowerBound(targetEpochNanoseconds, !inclusive)]
      : undefined;
    const ruleEpoch = this.periodScanForward(
      plan,
      firstMillisecondFrom(targetEpochNanoseconds, !inclusive),
      rDate ? lastMillisecondThrough(rDate.epochNanoseconds, false) : undefined,
    );
    if (ruleEpoch === undefined) return {handled: false};
    // RRULE wins an exact-instant tie, matching the recurrence-set merge.
    if (rDate && (ruleEpoch === null || BigInt(ruleEpoch) * NS_PER_MILLISECOND > rDate.epochNanoseconds)) {
      return {handled: true, value: rDate};
    }
    return {handled: true, value: ruleEpoch === null ? null : this.zdtFromEpochMs(ruleEpoch)};
  }

  private tryPeriodPrevious(
    targetEpochNanoseconds: bigint,
    inclusive: boolean,
  ): NumericQueryResult<Temporal.ZonedDateTime | null> {
    const plan = this.getPeriodQueryPlan();
    if (!plan) return {handled: false};

    const rDateIndex = this.opts.rDate ? this.numericRDateLowerBound(targetEpochNanoseconds, inclusive) - 1 : -1;
    const rDate = rDateIndex >= 0 ? this.getSortedRDates()[rDateIndex]! : null;
    const ruleEpoch = this.periodScanBackward(
      plan,
      lastMillisecondThrough(targetEpochNanoseconds, !inclusive),
      rDate ? firstMillisecondFrom(rDate.epochNanoseconds, false) : undefined,
    );
    if (ruleEpoch === undefined) return {handled: false};
    // The general engine backs its anchor off in powers of four and scans
    // forward until an instant passes the target, or UNTIL ends the rule; it
    // exhausts maxIterations when neither happens. Answer only when both halves
    // of that scan fit the budget.
    if (
      this.periodScanForward(plan, firstMillisecondFrom(targetEpochNanoseconds, inclusive), undefined, 2) === undefined
    ) {
      return {handled: false};
    }
    if (rDate && (ruleEpoch === null || BigInt(ruleEpoch) * NS_PER_MILLISECOND < rDate.epochNanoseconds)) {
      return {handled: true, value: rDate};
    }
    return {handled: true, value: ruleEpoch === null ? null : this.zdtFromEpochMs(ruleEpoch)};
  }

  private tryPeriodBetween(
    startEpochNanoseconds: bigint,
    endEpochNanoseconds: bigint,
    inclusive: boolean,
  ): NumericQueryResult<Temporal.ZonedDateTime[]> {
    if (startEpochNanoseconds > endEpochNanoseconds) return {handled: false};
    const plan = this.getPeriodQueryPlan();
    if (!plan) return {handled: false};

    const ruleEpochs = this.periodEpochsBetween(
      plan,
      firstMillisecondFrom(startEpochNanoseconds, !inclusive),
      lastMillisecondThrough(endEpochNanoseconds, !inclusive),
    );
    if (!ruleEpochs) return {handled: false};
    const ruleDates = new Array<Temporal.ZonedDateTime>(ruleEpochs.length);
    for (let i = 0; i < ruleEpochs.length; i++) {
      ruleDates[i] = this.zdtFromEpochMs(ruleEpochs[i]!);
    }
    if (!this.opts.rDate) return {handled: true, value: ruleDates};

    const rDates = this.getSortedRDates();
    const endRDateIndex = this.numericRDateLowerBound(endEpochNanoseconds, inclusive);
    const dates: Temporal.ZonedDateTime[] = [];
    let ruleIndex = 0;
    let rDateIndex = this.numericRDateLowerBound(startEpochNanoseconds, !inclusive);
    while (ruleIndex < ruleDates.length || rDateIndex < endRDateIndex) {
      const ruleDate = ruleDates[ruleIndex];
      const rDate = rDateIndex < endRDateIndex ? rDates[rDateIndex] : undefined;
      if (!rDate || (ruleDate && ruleDate.epochNanoseconds <= rDate.epochNanoseconds)) {
        dates.push(ruleDate!);
        ruleIndex += 1;
        if (rDate && rDate.epochNanoseconds === ruleDate!.epochNanoseconds) rDateIndex += 1;
      } else {
        dates.push(rDate);
        rDateIndex += 1;
      }
    }
    return {handled: true, value: dates};
  }

  /**
   * Returns all occurrences of the rule within a specified time window.
   * @param after - The start date or Temporal.ZonedDateTime object.
   * @param before - The end date or Temporal.ZonedDateTime object.
   * @param inc - Optional boolean flag to include the start and end dates in the results.
   * @returns An array of Temporal.ZonedDateTime objects representing all occurrences of the rule within the specified time window.
   */
  between(after: DateFilter, before: DateFilter, inc = false): TOutput[] {
    const startEpochNanoseconds = dateFilterEpochNanoseconds(after, 'after');
    const endEpochNanoseconds = dateFilterEpochNanoseconds(before, 'before');

    const numericResult = this.tryNumericBetween(startEpochNanoseconds, endEpochNanoseconds, inc);
    if (numericResult.handled) {
      return this.toPublicDates(numericResult.value);
    }
    const periodResult = this.tryPeriodBetween(startEpochNanoseconds, endEpochNanoseconds, inc);
    if (periodResult.handled) {
      return this.toPublicDates(periodResult.value);
    }

    const startZdt = new Temporal.ZonedDateTime(startEpochNanoseconds, this.tzid, this.originalDtstart.calendarId);
    const beforeZdt = new Temporal.ZonedDateTime(endEpochNanoseconds, this.tzid, this.originalDtstart.calendarId);

    const tempOpts = {...this.opts};

    if (!tempOpts.until || Temporal.ZonedDateTime.compare(beforeZdt, tempOpts.until) < 0) {
      tempOpts.until = beforeZdt;
    }

    // Optimize dtstart when COUNT is not set by anchoring to the original DTSTART
    // phase and jumping forward in multiples of INTERVAL up to the window start.
    // This preserves cadence for INTERVAL > 1 and reduces iteration.
    if (tempOpts.count === undefined) {
      Object.assign(tempOpts, this.alignedQueryStart(startZdt));
    }

    const tempRule = new RRuleTemporal<TOutput>({
      ...tempOpts,
      // The source rule has already been validated in its requested mode.
      // `beforeZdt` is only a traversal cap, not an RRULE UNTIL part, so the
      // internal clone must not reject a valid strict COUNT rule.
      strict: tempOpts.count !== undefined ? false : tempOpts.strict,
      temporal: this.outputTemporal,
    } as RRuleOptions<TOutput>);
    const allDates = tempRule.allInternal(undefined, tempOpts.count === undefined ? startZdt : undefined);

    return this.toPublicDates(
      allDates.filter((date) => {
        const afterStart = inc
          ? date.epochNanoseconds >= startEpochNanoseconds
          : date.epochNanoseconds > startEpochNanoseconds;

        const beforeEnd = inc
          ? date.epochNanoseconds <= endEpochNanoseconds
          : date.epochNanoseconds < endEpochNanoseconds;

        return afterStart && beforeEnd;
      }),
    );
  }

  /**
   * Compute a rule-phase-aligned DTSTART at or just before the given window
   * start, jumping forward from the original DTSTART in whole multiples of
   * INTERVAL. Lets window queries skip iterating occurrences before the
   * window without disturbing cadence. Not valid for COUNT-limited rules,
   * where the occurrence set depends on the index from the true DTSTART.
   */
  private jumpAlignedDtstart(startZdt: Temporal.ZonedDateTime): Temporal.ZonedDateTime {
    startZdt = startZdt.withTimeZone(this.originalDtstart.timeZoneId).withCalendar(this.originalDtstart.calendarId);
    if (startZdt.epochNanoseconds <= this.originalDtstart.epochNanoseconds) return this.originalDtstart;

    // RSCALE and non-ISO month/year stepping own their period/skip semantics.
    // BYWEEKNO's monthly engine visits whole years rather than monthly windows.
    if (
      this.opts.rscale ||
      this.originalDtstart.timeZoneId !== this.tzid ||
      (this.opts.freq === 'MONTHLY' && this.opts.byWeekNo) ||
      (['MONTHLY', 'YEARLY'].includes(this.opts.freq) &&
        !['iso8601', 'gregory'].includes(this.originalDtstart.calendarId))
    )
      return this.originalDtstart;

    const interval = this.opts.interval ?? 1;
    const aligned = startZdt.withPlainTime(this.originalDtstart.toPlainTime());

    // Determine unit for the current frequency
    type LargestUnit = 'years' | 'months' | 'weeks' | 'days' | 'hours' | 'minutes' | 'seconds';
    let unit: LargestUnit;
    switch (this.opts.freq) {
      case 'YEARLY':
        unit = 'years';
        break;
      case 'MONTHLY':
        unit = 'months';
        break;
      case 'WEEKLY':
        unit = 'weeks';
        break;
      case 'DAILY':
        unit = 'days';
        break;
      case 'HOURLY':
        unit = 'hours';
        break;
      case 'MINUTELY':
        unit = 'minutes';
        break;
      default:
        unit = 'seconds';
    }

    const dtstartNormalized = RRuleTemporal.normalizeToPolyfill(this.opts.dtstart);
    const startZdtNormalized = RRuleTemporal.normalizeToPolyfill(startZdt).withTimeZone(dtstartNormalized.timeZoneId);
    const alignedNormalized = RRuleTemporal.normalizeToPolyfill(
      aligned.withPlainTime(this.originalDtstart.toPlainTime()),
    ).withTimeZone(dtstartNormalized.timeZoneId);
    const diffAnchor = ['hours', 'minutes', 'seconds'].includes(unit) ? startZdtNormalized : alignedNormalized;

    const diffDur = dtstartNormalized.until(diffAnchor, {largestUnit: unit});
    const unitsBetween = diffDur[unit]; // may be negative
    let steps = Math.floor(unitsBetween / interval);

    const durationForJump = (jump: number): Temporal.DurationLike => {
      switch (unit) {
        case 'years':
          return {years: jump};
        case 'months':
          return {months: jump};
        case 'weeks':
          return {weeks: jump};
        case 'days':
          return {days: jump};
        case 'hours':
          return {hours: jump};
        case 'minutes':
          return {minutes: jump};
        default:
          return {seconds: jump};
      }
    };

    const calendarUnit = ['years', 'months', 'weeks', 'days'].includes(unit);
    const seekValidAnchor = (): Temporal.ZonedDateTime => {
      while (steps > 0) {
        if (!calendarUnit) return dtstartNormalized.add(durationForJump(steps * interval));
        try {
          const nominal = this.originalDtstart
            .toPlainDateTime()
            .add(durationForJump(steps * interval), {overflow: 'reject'});
          const candidate = this.resolveGeneratedTime(nominal);
          if (candidate) return candidate;
        } catch {
          // An invalid inherited month/day cannot become a synthetic DTSTART.
        }
        steps -= 1;
      }
      return this.originalDtstart;
    };
    let candidate = seekValidAnchor();

    // rawAdvance deliberately skips the repeated HOURLY hour at a fall-back.
    // Starting a clone inside that second hour would put it back in the set.
    if (
      this.opts.freq === 'HOURLY' &&
      interval === 1 &&
      steps > 0 &&
      candidate.subtract({hours: 1}).hour === candidate.hour
    ) {
      steps -= 1;
      candidate = seekValidAnchor();
    }

    if (steps > 0 && ['years', 'months', 'weeks', 'days'].includes(unit)) {
      const sameDate = candidate.toPlainDate().equals(startZdtNormalized.toPlainDate());
      if (sameDate && Temporal.ZonedDateTime.compare(candidate, startZdtNormalized) > 0) {
        if (this.hasTimeOfDayBetween(startZdtNormalized.toPlainTime(), candidate.toPlainTime())) {
          steps -= 1;
          candidate = seekValidAnchor();
        }
      }
    }

    const dtstartForCompare = RRuleTemporal.normalizeToPolyfill(this.opts.dtstart);

    // Ensure we never start before the original DTSTART
    if (Temporal.ZonedDateTime.compare(candidate, dtstartForCompare) < 0) {
      candidate = dtstartForCompare;
    }

    return candidate;
  }

  private tryNumericNextEpochNs(targetEpochNanoseconds: bigint, inclusive: boolean): NumericQueryResult<bigint | null> {
    const plan = this.getNumericQueryPlan();
    if (!plan) return {handled: false};

    let index = plan.lowerBound(targetEpochNanoseconds, !inclusive);
    if (!this.opts.rDate && !this.opts.exDate) {
      if (index >= plan.count) {
        this.assertNumericCandidateReachable(this.numericExhaustionCandidate(plan));
        return {handled: true, value: null};
      }
      const candidate = plan.select(index);
      if (!candidate) return {handled: false};
      this.assertNumericCandidateReachable(candidate);
      return {handled: true, value: BigInt(candidate.epochMilliseconds) * NS_PER_MILLISECOND};
    }

    const rDates = this.getSortedRDates();
    const rDate = rDates[this.numericRDateLowerBound(targetEpochNanoseconds, !inclusive)];

    while (index < plan.count) {
      const candidate = plan.select(index);
      if (!candidate) return {handled: false};
      const candidateEpochNanoseconds = BigInt(candidate.epochMilliseconds) * NS_PER_MILLISECOND;
      this.assertNumericCandidateReachable(candidate);
      if (rDate && rDate.epochNanoseconds < candidateEpochNanoseconds) {
        return {handled: true, value: rDate.epochNanoseconds};
      }
      if (!this.isExcludedEpoch(candidateEpochNanoseconds)) {
        return {handled: true, value: candidateEpochNanoseconds};
      }
      index += 1;
    }

    const exhaustionCandidate = this.numericExhaustionCandidate(plan);
    this.assertNumericCandidateReachable(exhaustionCandidate);
    return {handled: true, value: rDate ? rDate.epochNanoseconds : null};
  }

  private tryPeriodNextEpochNs(targetEpochNanoseconds: bigint, inclusive: boolean): NumericQueryResult<bigint | null> {
    const plan = this.getPeriodQueryPlan();
    if (!plan) return {handled: false};

    const rDate = this.opts.rDate
      ? this.getSortedRDates()[this.numericRDateLowerBound(targetEpochNanoseconds, !inclusive)]
      : undefined;
    const ruleEpoch = this.periodScanForward(
      plan,
      firstMillisecondFrom(targetEpochNanoseconds, !inclusive),
      rDate ? lastMillisecondThrough(rDate.epochNanoseconds, false) : undefined,
    );
    if (ruleEpoch === undefined) return {handled: false};
    if (rDate && (ruleEpoch === null || BigInt(ruleEpoch) * NS_PER_MILLISECOND > rDate.epochNanoseconds)) {
      return {handled: true, value: rDate.epochNanoseconds};
    }
    return {handled: true, value: ruleEpoch === null ? null : BigInt(ruleEpoch) * NS_PER_MILLISECOND};
  }

  private nextEpochNanosecondsInternal(afterEpochNanoseconds: bigint, inc: boolean): bigint | null {
    const numericResult = this.tryNumericNextEpochNs(afterEpochNanoseconds, inc);
    if (numericResult.handled) {
      return numericResult.value;
    }
    const periodResult = this.tryPeriodNextEpochNs(afterEpochNanoseconds, inc);
    if (periodResult.handled) {
      return periodResult.value;
    }
    const next = this.nextInternal(afterEpochNanoseconds, inc);
    return next ? next.epochNanoseconds : null;
  }

  /**
   * Convenience helper: true if the exact instant is an occurrence of the rule.
   * This checks full date-time equality (including time and time zone).
   */
  matches(date: DateFilter): boolean {
    const targetEpochNanoseconds = dateFilterEpochNanoseconds(date, 'date');
    return this.nextEpochNanosecondsInternal(targetEpochNanoseconds, true) === targetEpochNanoseconds;
  }

  /**
   * Convenience helper: true if any occurrence falls on the given calendar day
   * in the rule's time zone. This ignores time-of-day granularity.
   */
  occursOn(date: TemporalPlainDateInput): boolean {
    let year: number | undefined;
    let month: number | undefined;
    let day: number | undefined;

    if (typeof date === 'string') {
      if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        const y = Number(date.slice(0, 4));
        const m = Number(date.slice(5, 7));
        const d = Number(date.slice(8, 10));
        if (m >= 1 && m <= 12 && d >= 1 && d <= this.daysInGregorianMonth(y, m)) {
          year = y;
          month = m;
          day = d;
        }
      }
    } else if (typeof date === 'object' && date !== null) {
      const maybe = date as {year?: unknown; month?: unknown; day?: unknown; calendarId?: unknown};
      if (
        maybe.calendarId === 'iso8601' &&
        typeof maybe.year === 'number' &&
        typeof maybe.month === 'number' &&
        typeof maybe.day === 'number' &&
        Number.isInteger(maybe.year) &&
        Number.isInteger(maybe.month) &&
        Number.isInteger(maybe.day) &&
        maybe.year > -271_820 &&
        maybe.year < 275_759 &&
        maybe.month >= 1 &&
        maybe.month <= 12 &&
        maybe.day >= 1 &&
        maybe.day <= this.daysInGregorianMonth(maybe.year, maybe.month)
      ) {
        year = maybe.year;
        month = maybe.month;
        day = maybe.day;
      }
    }

    if (year !== undefined) {
      const epochDay = gregorianEpochDay(year, month!, day!);
      const startWallMs = epochDay * MS_PER_DAY;
      const endWallMs = (epochDay + 1) * MS_PER_DAY;
      if (this.tzid === 'UTC') {
        const startNs = BigInt(startWallMs) * NS_PER_MILLISECOND;
        const endNs = BigInt(endWallMs) * NS_PER_MILLISECOND;
        const occurrenceNs = this.nextEpochNanosecondsInternal(startNs, true);
        return occurrenceNs !== null && occurrenceNs < endNs;
      }
      const resolver = this.getZoneResolver();
      const startEpochMs = resolver.resolveWallEpochMs(startWallMs);
      const endEpochMs = resolver.resolveWallEpochMs(endWallMs);
      if (!Number.isNaN(startEpochMs) && !Number.isNaN(endEpochMs) && startEpochMs < endEpochMs) {
        const startNs = BigInt(startEpochMs) * NS_PER_MILLISECOND;
        const endNs = BigInt(endEpochMs) * NS_PER_MILLISECOND;
        const occurrenceNs = this.nextEpochNanosecondsInternal(startNs, true);
        return occurrenceNs !== null && occurrenceNs < endNs;
      }
    }

    const midnight = getMidnightPlainTime();
    const plainDate = Temporal.PlainDate.from(date.toString());
    const startOfDay = plainDate.toZonedDateTime({
      timeZone: this.tzid,
      plainTime: midnight,
    });
    // A whole date can be absent, and a midnight gap can shorten the day.
    // Resolve both nominal boundaries independently instead of carrying a
    // shifted start time into the following date.
    if (!startOfDay.toPlainDate().equals(plainDate)) return false;
    const nextDay = plainDate.add({days: 1}).toZonedDateTime({
      timeZone: this.tzid,
      plainTime: midnight,
    });
    const occurrenceNs = this.nextEpochNanosecondsInternal(startOfDay.epochNanoseconds, true);
    return occurrenceNs !== null && occurrenceNs < nextDay.epochNanoseconds;
  }

  private nextInternal(afterEpochNanoseconds: bigint, inc: boolean): Temporal.ZonedDateTime | null {
    const numericResult = this.tryNumericNext(afterEpochNanoseconds, inc);
    if (numericResult.handled) {
      return numericResult.value;
    }
    const periodResult = this.tryPeriodNext(afterEpochNanoseconds, inc);
    if (periodResult.handled) {
      return periodResult.value;
    }

    let result: Temporal.ZonedDateTime | null = null;
    const skipBelowMs =
      !this.includeDtstart && !this.opts.rDate && !this.opts.exDate
        ? firstMillisecondFrom(afterEpochNanoseconds, !inc)
        : undefined;
    const scanFrom = (rule: RRuleTemporal<TOutput>, queryLowerBound?: Temporal.ZonedDateTime) => {
      rule.allInternal(
        (occ) => {
          const ok = inc ? occ.epochNanoseconds >= afterEpochNanoseconds : occ.epochNanoseconds > afterEpochNanoseconds;
          if (ok) {
            // Keep the minimum defensively; recurrence-set iterators emit in
            // chronological order, so this is normally the first match.
            if (!result || occ.epochNanoseconds < result.epochNanoseconds) {
              result = occ;
            }
            return false;
          }
          return true;
        },
        queryLowerBound,
        skipBelowMs,
      );
    };

    // COUNT rules must enumerate from the true DTSTART (the occurrence set
    // depends on the index); otherwise start the scan at a rule-phase-aligned
    // point just before `after` instead of walking the whole rule history.
    if (this.opts.count !== undefined) {
      scanFrom(this);
    } else if (this.getRscaleCalendarId()) {
      scanFrom(this, new Temporal.ZonedDateTime(afterEpochNanoseconds, this.tzid));
    } else {
      scanFrom(this.ruleFromAlignedDtstart(new Temporal.ZonedDateTime(afterEpochNanoseconds, this.tzid)));
    }

    return result;
  }

  /**
   * Returns the next occurrence of the rule after a specified date.
   * @param after - The start date or Temporal.ZonedDateTime object.
   * @param inc - Optional boolean flag to include occurrences on the start date.
   * @returns The next occurrence of the rule after the specified date or null if no occurrences are found.
   */
  next(after: DateFilter = new Date(), inc = false): TOutput | null {
    return this.toPublicDate(this.nextInternal(dateFilterEpochNanoseconds(after, 'after'), inc));
  }

  /**
   * Share traversal-anchor semantics across all query methods. Only the real
   * DTSTART can be forced into the occurrence set by includeDtstart.
   */
  private alignedQueryStart(windowStart: Temporal.ZonedDateTime) {
    const dtstart = this.jumpAlignedDtstart(windowStart);
    const moved = dtstart.epochNanoseconds !== this.originalDtstart.epochNanoseconds;
    const {freq, byWeekNo, byDay, byMonthDay, byYearDay} = this.opts;
    // A YEARLY rule with BYWEEKNO and no other day part takes its weekday from DTSTART.
    // Moving DTSTART by whole years changes that weekday, so the moved rule names it.
    const weekdayFromDtstart = moved && freq === 'YEARLY' && byWeekNo && !byDay && !byMonthDay && !byYearDay;
    return {
      dtstart,
      includeDtstart: this.includeDtstart && !moved,
      ...(weekdayFromDtstart
        ? {byDay: [allowedWeekdays.find((day) => weekdayToIsoDay[day] === this.originalDtstart.dayOfWeek)!]}
        : {}),
    };
  }

  private ruleFromAlignedDtstart(windowStart: Temporal.ZonedDateTime): RRuleTemporal<TOutput> {
    const aligned = this.alignedQueryStart(windowStart);
    if (aligned.dtstart.epochNanoseconds === this.originalDtstart.epochNanoseconds) {
      return this;
    }
    return new RRuleTemporal<TOutput>({
      ...this.opts,
      temporal: this.outputTemporal,
      ...aligned,
    } as RRuleOptions<TOutput>);
  }

  /**
   * Returns the previous occurrence of the rule before a specified date.
   * @param before - The end date or Temporal.ZonedDateTime object.
   * @param inc - Optional boolean flag to include occurrences on the end date.
   * @returns The previous occurrence of the rule before the specified date or null if no occurrences are found.
   */
  previous(before: DateFilter = new Date(), inc = false): TOutput | null {
    const beforeEpochNanoseconds = dateFilterEpochNanoseconds(before, 'before');

    const numericResult = this.tryNumericPrevious(beforeEpochNanoseconds, inc);
    if (numericResult.handled) {
      return this.toPublicDate(numericResult.value);
    }
    const periodResult = this.tryPeriodPrevious(beforeEpochNanoseconds, inc);
    if (periodResult.handled) {
      return this.toPublicDate(periodResult.value);
    }

    let rDate: Temporal.ZonedDateTime | null = null;
    if (this.opts.rDate?.length) {
      const rDateIndex = this.numericRDateLowerBound(beforeEpochNanoseconds, inc) - 1;
      rDate = rDateIndex >= 0 ? this.getSortedRDates()[rDateIndex]! : null;
    }
    const ruleCandidate = this.previousFromRule(beforeEpochNanoseconds, inc, rDate?.epochNanoseconds);

    // The rule half and the RDATE half are composed here rather than scanned together, the
    // way tryNumericPrevious() composes them: whichever of the two is later is the answer.
    if (!ruleCandidate) {
      return this.toPublicDate(rDate);
    }
    if (rDate && rDate.epochNanoseconds > ruleCandidate.epochNanoseconds) {
      return this.toPublicDate(rDate);
    }
    return this.toPublicDate(ruleCandidate);
  }

  /**
   * The latest occurrence of the RRULE itself at or before the target, with explicit RDATEs
   * held out of the scan.
   *
   * They have to be held out. The scan does not start from DTSTART: it starts from a
   * phase-aligned dtstart near the target and walks forward, so the occurrences between the
   * real DTSTART and that anchor are never generated. An RDATE is an absolute instant rather
   * than a phase, so iterateRecurrenceSet() flushes any that predate the anchor into the same
   * pass, and this scan keeps the last date it is handed. That leaves the last flushed RDATE
   * standing in for a rule occurrence the aligned scan never produced -- and because the scan
   * then has a non-null answer, the backoff loop below returns it instead of widening the
   * window to look for the real one. previous() merges the RDATEs back in afterwards.
   */
  private previousFromRule(
    beforeEpochNanoseconds: bigint,
    inc: boolean,
    rDateEpochNanoseconds?: bigint,
  ): Temporal.ZonedDateTime | null {
    const base: RRuleTemporal<TOutput> =
      this.opts.rDate && this.opts.rDate.length > 0
        ? new RRuleTemporal<TOutput>({
            ...this.opts,
            temporal: this.outputTemporal,
            rDate: undefined,
          } as RRuleOptions<TOutput>)
        : this;

    const scanFrom = (rule: RRuleTemporal<TOutput>): Temporal.ZonedDateTime | null => {
      let prev: Temporal.ZonedDateTime | null = null;
      rule.allInternal((occ) => {
        const beyond = inc
          ? occ.epochNanoseconds > beforeEpochNanoseconds
          : occ.epochNanoseconds >= beforeEpochNanoseconds;
        if (beyond) return false;
        prev = occ;
        return true;
      });
      return prev;
    };

    if (base.getRscaleCalendarId())
      return base.previousFromRscaleRule(beforeEpochNanoseconds, inc, rDateEpochNanoseconds);

    // COUNT rules must enumerate from the true DTSTART (see next()).
    if (base.opts.count !== undefined) {
      return scanFrom(base);
    }

    // Scan forward from a phase-aligned start near the target, backing the
    // start off exponentially until an occurrence before the target is found
    // (or the original DTSTART is reached, meaning there is none).
    // Calendar arithmetic must use DTSTART's calendar, even when the query or
    // UNTIL was supplied in a different calendar or time zone.
    const untilEpochNanoseconds = base.opts.until?.epochNanoseconds;
    const anchor = new Temporal.ZonedDateTime(
      untilEpochNanoseconds !== undefined && untilEpochNanoseconds < beforeEpochNanoseconds
        ? untilEpochNanoseconds
        : beforeEpochNanoseconds,
      base.tzid,
      base.originalDtstart.calendarId,
    );
    const interval = base.opts.interval ?? 1;
    for (let backoff = 0; backoff < 16; backoff++) {
      let target = backoff === 0 ? anchor : anchor.subtract(base.freqDuration(interval * 4 ** backoff));
      // Once this instant is covered, older RRULE occurrences cannot beat the
      // eligible RDATE. Clamping also avoids replaying dense, irrelevant history.
      const reachedRDate = rDateEpochNanoseconds !== undefined && target.epochNanoseconds <= rDateEpochNanoseconds;
      if (reachedRDate) {
        target = new Temporal.ZonedDateTime(rDateEpochNanoseconds, base.tzid, base.originalDtstart.calendarId);
      }
      const rule = base.ruleFromAlignedDtstart(target);
      const prev = scanFrom(rule);
      if (prev || rule === base || reachedRDate) {
        return prev;
      }
    }
    return scanFrom(base);
  }

  /**
   * previousFromRule() for a non-Gregorian RSCALE. Its DTSTART cannot be moved without moving the
   * calendar periods, so the search is bounded by the query at both ends. It widens backward until
   * it finds an occurrence, then bisects to the last one instead of walking a dense month or year.
   */
  private previousFromRscaleRule(
    beforeEpochNanoseconds: bigint,
    inc: boolean,
    rDateEpochNanoseconds?: bigint,
  ): Temporal.ZonedDateTime | null {
    const {until, count, interval = 1} = this.opts;
    const unitNanoseconds = {
      YEARLY: 365n * NS_PER_DAY,
      MONTHLY: 30n * NS_PER_DAY,
      WEEKLY: 7n * NS_PER_DAY,
      DAILY: NS_PER_DAY,
      HOURLY: NS_PER_HOUR,
      MINUTELY: NS_PER_MINUTE,
      SECONDLY: NS_PER_SECOND,
    }[this.opts.freq];
    const startEpochNanoseconds = this.originalDtstart.epochNanoseconds;
    const lastEpochNanoseconds = inc ? beforeEpochNanoseconds : beforeEpochNanoseconds - 1n;
    if (lastEpochNanoseconds < startEpochNanoseconds) return null;
    const last =
      until && until.epochNanoseconds < lastEpochNanoseconds
        ? until
        : new Temporal.ZonedDateTime(lastEpochNanoseconds, this.tzid);
    const rule = new RRuleTemporal<TOutput>({
      ...this.opts,
      temporal: this.outputTemporal,
      until: last,
      // As in between(), UNTIL is only a traversal cap here.
      strict: count !== undefined ? false : this.opts.strict,
    } as RRuleOptions<TOutput>);
    const lastFrom = (lowerBound?: Temporal.ZonedDateTime): Temporal.ZonedDateTime | null => {
      const dates = rule.allInternal(undefined, lowerBound);
      return dates[dates.length - 1] ?? null;
    };
    if (count !== undefined) return lastFrom();

    const firstFrom = (lowerBound: Temporal.ZonedDateTime): Temporal.ZonedDateTime | null => {
      let first: Temporal.ZonedDateTime | null = null;
      rule.allInternal((date) => {
        // includeDtstart puts DTSTART in every scan, even one that begins after it.
        if (date.epochNanoseconds < lowerBound.epochNanoseconds) return true;
        first = date;
        return false;
      }, lowerBound);
      return first;
    };
    // An occurrence before an eligible RDATE cannot be the answer.
    const floor =
      rDateEpochNanoseconds !== undefined && rDateEpochNanoseconds > startEpochNanoseconds
        ? rDateEpochNanoseconds
        : startEpochNanoseconds;
    let found: Temporal.ZonedDateTime | null = null;
    for (let backoff = 0; !found; backoff++) {
      let target: Temporal.ZonedDateTime | undefined;
      try {
        target = last.subtract(this.freqDuration(interval * 4 ** backoff));
      } catch {
        // Before the range of Temporal, so before DTSTART
      }
      if (!target || target.epochNanoseconds <= floor) {
        found = firstFrom(new Temporal.ZonedDateTime(floor, this.tzid));
        break;
      }
      found = firstFrom(target);
    }
    if (!found) return null;

    // No occurrence is after `high`, and `found` is one.
    let high = last.epochNanoseconds;
    const narrow = unitNanoseconds * BigInt(interval);
    while (high - found.epochNanoseconds > narrow) {
      const middle = (high + found.epochNanoseconds) / 2n;
      const later = firstFrom(new Temporal.ZonedDateTime(middle, this.tzid));
      if (later) found = later;
      else high = middle - 1n;
    }
    return lastFrom(found);
  }

  /** A duration of `count` steps in this rule's frequency unit. */
  private freqDuration(count: number): Temporal.DurationLike {
    switch (this.opts.freq) {
      case 'YEARLY':
        return {years: count};
      case 'MONTHLY':
        return {months: count};
      case 'WEEKLY':
        return {weeks: count};
      case 'DAILY':
        return {days: count};
      case 'HOURLY':
        return {hours: count};
      case 'MINUTELY':
        return {minutes: count};
      default:
        return {seconds: count};
    }
  }

  toString(): string {
    const dateValues = this.hasDateValues();
    const iso = this.originalDtstart.toString({smallestUnit: 'second'}).replace(/[-:]/g, '');
    const dtLine = dateValues
      ? `DTSTART;VALUE=DATE:${iso.slice(0, 8)}`
      : `DTSTART;TZID=${this.tzid}:${iso.slice(0, 15)}`;
    const rule: string[] = [];
    const {
      freq,
      interval,
      count,
      until,
      byHour,
      byMinute,
      bySecond,
      byDay,
      byMonth,
      byMonthDay,
      bySetPos,
      byWeekNo,
      byYearDay,
      wkst,
      rDate,
      exDate,
    } = this.opts;

    // RFC 7529: include RSCALE/SKIP when present
    if (this.opts.rscale) rule.push(`RSCALE=${this.opts.rscale}`);
    if (this.opts.rscale && this.opts.skip) rule.push(`SKIP=${this.opts.skip}`);
    rule.push(`FREQ=${freq}`);
    if (interval !== 1) rule.push(`INTERVAL=${interval}`);
    // COUNT=Infinity would not parse, and leaving it out keeps every date
    if (count !== undefined && count !== Infinity) rule.push(`COUNT=${count}`);
    if (until) {
      // UNTIL has the value type of DTSTART
      rule.push(`UNTIL=${dateValues ? this.formatIcsDate(until) : this.formatIcsDateTime(until)}`);
    }
    if (byHour) rule.push(`BYHOUR=${byHour.join(',')}`);
    if (byMinute) rule.push(`BYMINUTE=${byMinute.join(',')}`);
    if (bySecond) rule.push(`BYSECOND=${bySecond.join(',')}`);
    if (byDay) rule.push(`BYDAY=${byDay.join(',')}`);
    if (byMonth) rule.push(`BYMONTH=${byMonth.join(',')}`);
    if (byMonthDay) rule.push(`BYMONTHDAY=${byMonthDay.join(',')}`);
    if (bySetPos) rule.push(`BYSETPOS=${bySetPos.join(',')}`);
    if (byWeekNo) rule.push(`BYWEEKNO=${byWeekNo.join(',')}`);
    if (byYearDay) rule.push(`BYYEARDAY=${byYearDay.join(',')}`);
    if (wkst) rule.push(`WKST=${wkst}`);

    const lines = [dtLine, `RRULE:${rule.join(';')}`];
    if (rDate) {
      lines.push(...this.formatDateLines('RDATE', rDate, dateValues));
    }
    if (exDate) {
      lines.push(...this.formatDateLines('EXDATE', exDate, dateValues));
    }
    return lines.join('\n');
  }

  /**
   * RDATE or EXDATE lines. With DATE values, a date at the start of its day is
   * written as a DATE. One with a time of day, or one that was read as a
   * date-time, keeps its time on a line of its own.
   */
  private formatDateLines(name: 'RDATE' | 'EXDATE', dates: Temporal.ZonedDateTime[], dateValues: boolean): string[] {
    if (!dateValues) return [`${name}:${this.joinDates(dates)}`];
    const days: string[] = [];
    const times: Temporal.ZonedDateTime[] = [];
    for (const date of dates) {
      if (this.isStartOfDay(date) && !this.readDateTimes?.has(date.epochNanoseconds)) {
        days.push(this.formatIcsDate(date));
      } else {
        times.push(date);
      }
    }
    const lines: string[] = [];
    if (days.length) lines.push(`${name};VALUE=DATE:${days.join(',')}`);
    if (times.length) lines.push(`${name}:${this.joinDates(times)}`);
    return lines;
  }

  /** An all-day rule has DATE values when its DTSTART is one: the start of its day, with no time of day. */
  private hasDateValues(): boolean {
    return this.opts.allDay === true && this.isStartOfDay(this.originalDtstart);
  }

  /** Whether a date is the start of its day in the rule's zone, which is how a DATE value is read. */
  private isStartOfDay(date: Temporal.ZonedDateTime): boolean {
    const local = date.withTimeZone(this.tzid);
    return local.toPlainDate().toZonedDateTime({timeZone: this.tzid}).epochNanoseconds === local.epochNanoseconds;
  }

  /** The day of a date in the rule's zone, as a DATE value. */
  private formatIcsDate(date: Temporal.ZonedDateTime): string {
    return date.withTimeZone(this.tzid).toString().slice(0, 10).replace(/-/g, '');
  }

  private formatIcsDateTime(date: Temporal.ZonedDateTime): string {
    return date.toInstant().toString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  }

  private joinDates(dates: Temporal.ZonedDateTime[]) {
    return dates.map((d) => this.formatIcsDateTime(d));
  }

  /** Only expanded month days can be invalid. BYWEEKNO and BYYEARDAY already supply actual dates. */
  private get monthDaysWithSkip(): number[] | undefined {
    const {freq, rscale, skip, byMonthDay, byWeekNo, byYearDay} = this.opts;
    if (!rscale || skip === 'OMIT' || byWeekNo || byYearDay) return undefined;
    return freq === 'MONTHLY' || freq === 'YEARLY' ? byMonthDay : undefined;
  }

  /** Resolve calendar dates within a source month before expanding times or applying BYSETPOS. */
  private generateMonthlyDateCandidates(sample: Temporal.PlainDate): Temporal.PlainDate[] {
    const {byDay, byMonth, byMonthDay} = this.opts;
    if (!byDay && !byMonthDay) return [sample];
    if (byMonth && !byMonth.includes(sample.month)) return [];
    const monthStart = sample.day === 1 ? sample : sample.with({day: 1});
    const days = this.monthDaysWithSkip;
    if (days) {
      // RFC 7529 §4.1: BYMONTH selects the source month, then BYDAY tests
      // each resolved date, even when SKIP moved it into another month.
      const dates: Temporal.PlainDate[] = [];
      for (const day of days) {
        const date = this.applySkipForDay(monthStart, day);
        if (date && this.matchesPeriodByDay(date)) dates.push(date);
      }
      return dates;
    }

    const lastDay = monthStart.add({months: 1}).subtract({days: 1}).day;
    const finalDays = this.expandedMonthDays(lastDay, byDay ? monthStart.dayOfWeek : 1);
    return finalDays.map((day) => monthStart.with({day}));
  }

  private generateMonthlyOccurrences(sample: Temporal.ZonedDateTime): Temporal.ZonedDateTime[] {
    const occurrences: Temporal.ZonedDateTime[] = [];
    this.visitDateTimeCandidates(this.generateMonthlyDateCandidates(sample.toPlainDate()), 1, (candidate) => {
      occurrences.push(candidate);
      return true;
    });
    return occurrences;
  }

  /**
   * Resolve one recurrence year's matching calendar dates. BYHOUR,
   * BYMINUTE, BYSECOND, and BYSETPOS deliberately remain outside this helper;
   * callers consume the date x time product incrementally.
   */
  private generateYearlyDateCandidates(sample: Temporal.PlainDate): Temporal.PlainDate[] {
    const months = this.opts.byMonth
      ? this.opts.byMonth.filter((v): v is number => typeof v === 'number').sort((a, b) => a - b)
      : this.opts.byMonthDay || this.opts.byDay
        ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
        : [this.originalDtstart.month];

    let occs: Temporal.PlainDate[] = [];

    // BYDAY and BYMONTHDAY limit the days only in the YEARLY shapes RFC 5545 allows. BYWEEKNO
    // adds its own days, and a WEEKLY rule that gets here for its BYYEARDAY or BYWEEKNO is
    // outside the RFC, so both keep the reading they had.
    const limitsApply = this.opts.freq === 'YEARLY' && !this.opts.byWeekNo;
    const limitYearDays = limitsApply && Boolean(this.opts.byYearDay);
    // The days BYWEEKNO selects are limited by BYMONTHDAY and BYYEARDAY, as every occurrence
    // has to pass every BYxxx part: neither is ignored, and BYYEARDAY adds no days of its own.
    const limitWeekDays =
      this.opts.freq === 'YEARLY' &&
      Boolean(this.opts.byWeekNo) &&
      Boolean(this.opts.byMonthDay || this.opts.byYearDay);
    if (this.hasOrdinalByDay && !this.opts.byMonth && !limitYearDays && !this.monthDaysWithSkip) {
      // nth weekday of year
      const dayMap = weekdayToIsoDay;
      for (const tok of this.opts.byDay!) {
        const parsed = parseByDayToken(tok);
        if (!parsed || parsed.ord === 0) continue;
        const ord = parsed.ord;
        const wd = dayMap[parsed.weekday]!;
        let dt: Temporal.PlainDate;
        if (ord > 0) {
          const jan1 = sample.with({month: 1, day: 1});
          const delta = (wd - jan1.dayOfWeek + 7) % 7;
          dt = jan1.add({days: delta + 7 * (ord - 1)});
        } else {
          const dec31 = sample.with({month: 12, day: 31});
          const delta = (dec31.dayOfWeek - wd + 7) % 7;
          dt = dec31.subtract({days: delta + 7 * (-ord - 1)});
        }
        // byMonth is already checked to be falsy in the outer condition.
        // A year without a 53rd such weekday has no occurrence, rather than one in a neighboring year.
        if (dt.year === sample.year) occs.push(dt);
      }
      if (limitsApply) {
        // A weekday without an ordinal next to ordinal ones still means every such day of the year
        const jan1 = sample.with({month: 1, day: 1});
        for (const tok of this.opts.byDay!) {
          const parsed = parseByDayToken(tok);
          if (!parsed || parsed.ord !== 0) continue;
          let dt = jan1.add({days: (dayMap[parsed.weekday]! - jan1.dayOfWeek + 7) % 7});
          for (; dt.year === jan1.year; dt = dt.add({days: 7})) occs.push(dt);
        }
        // BYMONTHDAY limits the weekdays that BYDAY selects
        if (this.opts.byMonthDay) occs = occs.filter((dt) => this.matchesByMonthDay(dt));
      }
    } else if (!this.opts.byYearDay && !this.opts.byWeekNo) {
      for (const m of months) {
        const monthSample = sample.with({month: m, day: 1});
        occs.push(...this.generateMonthlyDateCandidates(monthSample));
      }
    }

    if (this.opts.byYearDay && !limitWeekDays) {
      const last = sample.with({month: 12, day: 31}).dayOfYear;
      for (const d of this.opts.byYearDay) {
        const dayNum = d > 0 ? d : last + d + 1;
        if (dayNum <= 0 || dayNum > last) continue;
        const dt =
          this.opts.freq === 'MINUTELY'
            ? sample.with({month: 1, day: 1}).add({days: dayNum - 1})
            : sample.with({month: 1, day: 1}).add({days: dayNum - 1});
        if (
          (!this.opts.byMonth || this.opts.byMonth!.includes(dt.month)) &&
          (!limitYearDays || (this.matchesByMonthDay(dt) && this.matchesPeriodByDay(dt)))
        ) {
          occs.push(dt);
        }
      }
    }

    if (this.opts.byWeekNo && this.opts.freq === 'YEARLY') {
      for (const date of this.yearlyWeekDates(sample, limitWeekDays)) {
        if (!this.opts.byMonth || this.opts.byMonth.includes(date.month)) occs.push(date);
      }
      if (limitWeekDays) {
        occs = occs.filter((dt) => this.matchesByMonthDay(dt) && this.matchesByYearDay(dt));
      }
    } else if (this.opts.byWeekNo) {
      // Preserve the non-standard WEEKLY expansion outside strict mode.
      const {lastWeek, firstWeekStart, tokens} = this.isoWeekByDay(sample);
      for (const weekNo of this.opts.byWeekNo) {
        const weekIndex = weekNo > 0 ? weekNo - 1 : lastWeek + weekNo;
        if (weekIndex < 0 || weekIndex >= lastWeek) continue;
        occs.push(...this.addByDayDates(tokens, firstWeekStart.add({weeks: weekIndex})));
      }
    }

    return this.sortedUniqueDateCandidates(occs);
  }

  /**
   * Ordinal weekdays count within the month for MONTHLY and YEARLY with
   * BYMONTH, and within the whole year for YEARLY without BYMONTH.
   */
  private matchesPeriodByDay(date: Temporal.PlainDate): boolean {
    if (!this.opts.byDay) return true;
    const withinMonth = this.opts.freq === 'MONTHLY' || !!this.opts.byMonth;
    for (const token of this.parsedByDayTokens ?? []) {
      if (date.dayOfWeek !== token.isoDay) continue;
      if (token.ord === 0) return true;
      const position = withinMonth ? date.day : date.dayOfYear;
      const length = withinMonth ? date.daysInMonth : date.daysInYear;
      const nth = token.ord > 0 ? Math.ceil(position / 7) : -Math.ceil((length - position + 1) / 7);
      if (nth === token.ord) return true;
    }
    return false;
  }

  private addByDayDates(tokens: string[], weekStart: Temporal.PlainDate): Temporal.PlainDate[] {
    const dayMap = weekdayToIsoDay;
    const wkst = dayMap[(this.opts.wkst || 'MO') as keyof typeof dayMap]!;
    const entries: Temporal.PlainDate[] = [];
    for (const tok of tokens) {
      if (!tok) continue;
      const targetDow = dayMap[tok as keyof typeof dayMap]!;
      const inst = weekStart.add({days: (targetDow - wkst + 7) % 7});
      if (!this.opts.byMonth || this.opts.byMonth!.includes(inst.month)) {
        entries.push(inst);
      }
    }
    return this.sortedUniqueDateCandidates(entries);
  }

  /**
   * Helper to find the next valid value from a sorted array
   */
  private findNextValidValue<T>(currentValue: T, validValues: T[], compare: (a: T, b: T) => number): T | null {
    return validValues.find((v) => compare(v, currentValue) > 0) || null;
  }

  /**
   * Efficiently find the next valid date for MINUTELY and SECONDLY frequency by jumping over
   * large gaps when BYXXX constraints don't match.
   */
  private findNextValidDate(current: Temporal.ZonedDateTime): Temporal.ZonedDateTime {
    if (this.opts.byWeekNo && this.opts.byYearDay) {
      // If both byWeekNo and byYearDay are present, there is a high chance of conflict.
      // To avoid an infinite loop, we can check if any of the byYearDay dates fall within any of the byWeekNo weeks.
      const yearStart = current.with({month: 1, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0});
      const yearDays = this.opts.byYearDay.map((yd) => {
        const lastDayOfYear = yearStart.with({month: 12, day: 31}).dayOfYear;
        return yd > 0 ? yd : lastDayOfYear + yd + 1;
      });

      for (const yd of yearDays) {
        const date = yearStart.add({days: yd - 1});
        if (this.matchesByWeekNo(date)) {
          // At least one combination is possible, so we can proceed with the normal search
          break;
        }
      }
    }

    // Try to jump efficiently based on which constraints are failing

    // Check BYMONTH first (largest potential jump)
    if (this.opts.byMonth) {
      const numericMonths = this.opts.byMonth.filter((v): v is number => typeof v === 'number');
      if (numericMonths.length && !numericMonths.includes(current.month)) {
        const months = [...numericMonths].sort((a, b) => a - b);
        const nextMonth = this.findNextValidValue(current.month, months, (a, b) => a - b);
        if (nextMonth) {
          current = current.with({month: nextMonth, day: 1, hour: 0, minute: 0, second: 0});
        } else {
          // Move to next year and use first valid month
          current = current.add({years: 1}).with({month: months[0], day: 1, hour: 0, minute: 0, second: 0});
        }
        current = this.applyTimeOverride(current);
        return current;
      }
    }

    // Check BYWEEKNO (can jump across weeks/months)
    if (this.opts.byWeekNo && !this.matchesByWeekNo(current)) {
      // This is complex, so for now just advance by a week
      current = current.add({weeks: 1}).with({hour: 0, minute: 0, second: 0});
      current = this.applyTimeOverride(current);
      return current;
    }

    // Check BYYEARDAY (can jump across months)
    if (this.opts.byYearDay && !this.matchesByYearDay(current)) {
      const yearDays = [...this.opts.byYearDay].sort((a, b) => a - b);
      const currentYearDay = current.dayOfYear;
      const lastDayOfYear = current.with({month: 12, day: 31}).dayOfYear;

      let nextYearDay = yearDays.find((d) => {
        const dayNum = d > 0 ? d : lastDayOfYear + d + 1;
        return dayNum > currentYearDay;
      });

      if (nextYearDay) {
        const dayNum = nextYearDay > 0 ? nextYearDay : lastDayOfYear + nextYearDay + 1;
        if (this.opts.freq === 'MINUTELY' || this.opts.freq === 'SECONDLY') {
          current = current
            .with({month: 1, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0})
            .add({days: dayNum - 1});
        } else {
          current = current.with({month: 1, day: 1}).add({days: dayNum - 1});
        }
      } else {
        // Move to next year and use first valid yearday
        const nextYear = current.add({years: 1});
        const nextYearLastDay = nextYear.with({month: 12, day: 31}).dayOfYear;
        const firstYearDay = yearDays[0];
        if (firstYearDay !== undefined) {
          const dayNum = firstYearDay > 0 ? firstYearDay : nextYearLastDay + firstYearDay + 1;
          if (this.opts.freq === 'MINUTELY' || this.opts.freq === 'SECONDLY') {
            current = nextYear
              .with({month: 1, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0})
              .add({days: dayNum - 1});
          } else {
            current = nextYear.with({month: 1, day: 1}).add({days: dayNum - 1});
          }
        }
      }
      current = this.applyTimeOverride(current);
      return current;
    }

    // Check BYMONTHDAY (can jump within month)
    if (this.opts.byMonthDay && !this.matchesByMonthDay(current)) {
      const monthDays = [...this.opts.byMonthDay].sort((a, b) => a - b);
      const lastDayOfMonth = current.with({day: 1}).add({months: 1}).subtract({days: 1}).day;
      const currentDay = current.day;

      // Convert negative monthdays to positive and find valid candidates
      const validDays = monthDays
        .map((d) => (d > 0 ? d : lastDayOfMonth + d + 1))
        .filter((d) => d > 0 && d <= lastDayOfMonth)
        .sort((a, b) => a - b);

      const nextDay = this.findNextValidValue(currentDay, validDays, (a, b) => a - b);

      if (nextDay) {
        current = current.with({day: nextDay, hour: 0, minute: 0, second: 0});
      } else {
        // Move to next month and use first valid day
        const nextMonth = current.add({months: 1}).with({day: 1});
        const nextMonthLastDay = nextMonth.add({months: 1}).subtract({days: 1}).day;
        const firstMonthDay = monthDays[0];
        if (firstMonthDay !== undefined) {
          const dayNum = firstMonthDay > 0 ? firstMonthDay : nextMonthLastDay + firstMonthDay + 1;
          current = nextMonth.with({
            day: Math.max(1, Math.min(dayNum, nextMonthLastDay)),
            hour: 0,
            minute: 0,
            second: 0,
          });
        } else {
          // No valid days in the next month, advance by a full month
          current = current.add({months: 1}).with({day: 1, hour: 0, minute: 0, second: 0});
        }
      }
      current = this.applyTimeOverride(current);
      return current;
    }

    // Check BYDAY (can jump within week)
    if (this.opts.byDay && !this.matchesByDay(current)) {
      const targetDays = this.allByDayIsoDays;
      if (!targetDays?.length) {
        return this.applyTimeOverride(current.add({days: 1}).with({hour: 0, minute: 0, second: 0}));
      }

      const nextDayOfWeek = this.findNextValidValue(current.dayOfWeek, targetDays, (a, b) => a - b);

      if (nextDayOfWeek) {
        const delta = (nextDayOfWeek - current.dayOfWeek + 7) % 7;
        current = current.add({days: delta}).with({hour: 0, minute: 0, second: 0});
      } else {
        // Move to next week and use first valid day
        const delta = (targetDays[0]! - current.dayOfWeek + 7) % 7;
        current = current.add({days: delta + 7}).with({hour: 0, minute: 0, second: 0});
      }
      current = this.applyTimeOverride(current);
      return current;
    }

    // Fallback: if no specific jump can be made, advance by the smallest unit larger than the frequency
    switch (this.opts.freq) {
      case 'SECONDLY':
      case 'MINUTELY':
        current = current.add({days: 1}).with({hour: 0, minute: 0, second: 0});
        break;
      case 'HOURLY':
        current = current.add({days: 1}).with({hour: 0, minute: 0, second: 0});
        break;
      case 'DAILY':
      case 'WEEKLY':
        current = current.add({months: 1}).with({day: 1, hour: 0, minute: 0, second: 0});
        break;
      case 'MONTHLY':
      case 'YEARLY':
        current = current.add({years: 1}).with({month: 1, day: 1, hour: 0, minute: 0, second: 0});
        break;
    }
    return this.applyTimeOverride(current);
  }

  private applyBySetPos(list: Temporal.ZonedDateTime[]): Temporal.ZonedDateTime[] {
    const {bySetPos} = this.opts;
    if (!bySetPos || !bySetPos.length) return list;
    const sorted = [...list].sort((a, b) => Temporal.ZonedDateTime.compare(a, b));
    const out = this.applyBySetPosToSortedList(sorted);
    return out.sort((a, b) => Temporal.ZonedDateTime.compare(a, b));
  }

  private yearlyWeekDates(yearStart: Temporal.PlainDate, limitWeekDays: boolean): Temporal.PlainDate[] {
    const offsets = this.yearlyWeekOffsets(
      yearStart.dayOfWeek,
      yearStart.daysInYear,
      yearStart.subtract({years: 1}).daysInYear,
      yearStart.add({years: 1}).daysInYear,
      limitWeekDays,
    );
    return offsets.map((days) => yearStart.add({days}));
  }

  private isoWeekByDay(sample: Temporal.PlainDate) {
    const dayMap = weekdayToIsoDay;
    const wkst = dayMap[(this.opts.wkst || 'MO') as keyof typeof dayMap]!;
    const jan4 = sample.with({month: 1, day: 4});
    const delta = (jan4.dayOfWeek - wkst + 7) % 7;
    const firstWeekStart = jan4.subtract({days: delta});

    // Use the two week-year boundaries, respecting WKST and the calendar's
    // actual year length. A non-ISO year need not contain 52 or 53 weeks.
    const nextJan4 = jan4.add({years: 1}).with({month: 1, day: 4});
    const nextWeekStart = nextJan4.subtract({days: (nextJan4.dayOfWeek - wkst + 7) % 7});
    const lastWeek = firstWeekStart.until(nextWeekStart, {largestUnit: 'days'}).days / 7;

    const tokens = this.opts.byDay?.length
      ? this.opts.byDay.map((tok) => extractWeekdayToken(tok)).filter((day): day is Weekday => day !== null)
      : [Object.entries(dayMap).find(([, d]) => d === this.originalDtstart.dayOfWeek)![0]];

    return {lastWeek, firstWeekStart, tokens};
  }

  /**
   * Generate occurrences for a specific week number in a given year
   */
  private generateDateCandidatesForWeekInYear(year: number, weekNo: number): Temporal.PlainDate[] {
    const occs: Temporal.PlainDate[] = [];
    const sample = this.originalDtstart.toPlainDate().with({year, month: 1, day: 1});

    const {lastWeek, firstWeekStart, tokens} = this.isoWeekByDay(sample);

    // Skip if week number doesn't exist in this year
    if ((weekNo > 0 && weekNo > lastWeek) || (weekNo < 0 && -weekNo > lastWeek)) {
      return occs;
    }

    const weekIndex = weekNo > 0 ? weekNo - 1 : lastWeek + weekNo;
    const weekStart = firstWeekStart.add({weeks: weekIndex});
    occs.push(...this.addByDayDates(tokens, weekStart));

    return this.sortedUniqueDateCandidates(occs);
  }

  // ===== RSCALE (non-Gregorian) support =====
  /** The Temporal calendar of a non-Gregorian RSCALE, or null when the rule is generated in the Gregorian calendar. */
  private getRscaleCalendarId(): string | null {
    return (this.opts.rscale && rscaleCalendars.get(this.opts.rscale)?.id) || null;
  }

  private assertRscaleCalendarSupported(calId: string) {
    const cached = RRuleTemporal.rscaleCalendarSupport[calId];
    if (cached === true) return;
    if (cached === false) {
      throw new Error(`RSCALE=${this.opts.rscale} is not supported by the current Temporal/Intl implementation`);
    }
    let supported = true;
    try {
      const probe = PolyfillTemporal.ZonedDateTime.from('2000-01-01T00:00:00+00:00[UTC]').withCalendar(calId);
      void probe.year;
      void probe.monthCode;
      void probe.day;
    } catch {
      supported = false;
    }
    RRuleTemporal.rscaleCalendarSupport[calId] = supported;
    if (!supported) {
      throw new Error(`RSCALE=${this.opts.rscale} is not supported by the current Temporal/Intl implementation`);
    }
  }

  private pad2(n: number): string {
    return String(n).padStart(2, '0');
  }

  private monthMatchesToken(monthCode: string, token: number | string): boolean {
    if (typeof token === 'number') {
      return monthCode === `M${this.pad2(token)}`;
    }
    if (/^\d+L$/i.test(token)) {
      const n = parseInt(token, 10);
      return monthCode === `M${this.pad2(n)}L`;
    }
    // Unknown token format: ignore (match nothing)
    return false;
  }

  /** The epoch days of a calendar year. Dates inside it are then integer arithmetic. */
  private rscaleYear(calId: string, year: number): RscaleYear {
    const cache = RRuleTemporal.rscaleYearCache;
    const key = `${calId}:${year}`;
    let entry = cache.get(key);
    if (!entry) {
      const first = this.startOfYear(calId, year);
      const start = this.rscaleEpochDay(first);
      const length = calculatedOr(() => first.daysInYear, null);
      if (length === null) {
        const {codes, lengths} = this.calculateRscaleMonths(calId, year, Infinity);
        const days = lengths.reduce((sum, monthDays) => sum + monthDays, 0);
        return {year, start, days, monthCodes: codes, monthDays: lengths, partial: true}; // Not cached
      }
      entry = {year, start, days: length};
      if (cache.size >= RSCALE_YEAR_CACHE_SIZE) cache.delete(cache.keys().next().value!); // The oldest
      cache.set(key, entry);
    }
    return entry;
  }

  /** The months of a year, up to the first that cannot be calculated. */
  private calculateRscaleMonths(calId: string, year: number, yearDays: number) {
    const codes: string[] = [];
    const lengths: number[] = [];
    let days = 0;
    for (let month = 1; days < yearDays; month++) {
      const next = calculatedOr(() => {
        const first = PolyfillTemporal.PlainDate.from(
          {calendar: calId, year, month, day: 1},
          {overflow: 'reject'}, // A partial year ends at the month it does not have
        );
        return {code: first.monthCode, days: first.daysInMonth};
      }, null);
      if (!next) break;
      codes.push(next.code);
      lengths.push(next.days);
      days += next.days;
    }
    return {codes, lengths, days};
  }

  private rscaleMonths(calId: string, year: RscaleYear): RscaleMonth[] {
    let {monthCodes, monthDays} = year;
    if (!monthCodes || !monthDays) {
      const {codes, lengths, days} = this.calculateRscaleMonths(calId, year.year, year.days);
      monthCodes = codes;
      monthDays = lengths;
      // The last year ends outside the range of Temporal. Any other missing month is a failure, not to be kept.
      if (days >= year.days || year.start + days > MAX_EPOCH_DAY) {
        const shared = RRuleTemporal.rscaleMonthCodes;
        const key = codes.join();
        if (!shared.has(key)) shared.set(key, codes);
        year.monthCodes = shared.get(key);
        year.monthDays = lengths;
      }
    }
    let start = year.start;
    return monthDays.map((days, index) => {
      const month = {code: monthCodes[index]!, start, days};
      start += days;
      return month;
    });
  }

  private rscaleMonth(calId: string, year: RscaleYear, monthCode: string): RscaleMonth | null {
    const months = this.rscaleMonths(calId, year);
    const exact = months.find((month) => month.code === monthCode);
    if (exact) return exact;
    const last = months[months.length - 1];
    if (!last) return null;
    // Only a leap month can be missing. But a year can end early, at the end of the range of Temporal or at
    // a month that cannot be calculated, and its later months are not there to be moved.
    const complete = !year.partial && last.start + last.days >= year.start + year.days;
    if (this.opts.skip === 'BACKWARD') {
      const earlier: RscaleMonth | undefined = months.filter((month) => month.code < monthCode).slice(-1)[0];
      if (!earlier) return null; // An invalid token, such as 0L
      return earlier === last && !complete ? null : earlier;
    }
    if (this.opts.skip === 'FORWARD') {
      const later = months.find((month) => month.code > monthCode);
      if (later || !complete) return later ?? null;
      return this.rscaleMonths(calId, this.rscaleYear(calId, year.year + 1))[0] ?? null;
    }
    return null;
  }

  /** The first day of the month that is `months` after the month of `seed`, across years that cannot be calculated. */
  private rscaleMonthStartAfter(calId: string, seed: Temporal.PlainDate, months: number): Temporal.PlainDate {
    const {meanYear, meanMonths} = rscaleCalendars.get(this.opts.rscale!)!;
    const seedStart = this.rscaleYear(calId, seed.year).start;
    const target = seed.month - 1 + months; // Counted from the start of the seed's year
    const estimate = seed.year + Math.floor(target / meanMonths);
    for (let number = estimate - 1; number <= estimate + 1; number++) {
      const year = calculatedOr(() => this.rscaleYear(calId, number), null);
      if (!year) continue;
      const monthsBefore = Math.round(((year.start - seedStart) / meanYear) * meanMonths);
      const month = this.rscaleMonths(calId, year)[target - monthsBefore];
      if (month) return this.toRscaleDate(this.rscaleDate(month.start), calId);
    }
    throw new RangeError('The month cannot be calculated');
  }

  /** The month of a day in `year`, or of the day before or after it. */
  private rscaleMonthOf(calId: string, year: RscaleYear, day: number): RscaleMonth {
    const months = this.rscaleMonths(calId, this.rscaleYearOf(calId, year, day));
    const month = months.find((month) => day < month.start + month.days);
    if (!month) throw new RangeError('Out-of-bounds date'); // As Temporal does
    return month;
  }

  private rscaleYearOf(calId: string, year: RscaleYear, day: number): RscaleYear {
    if (day < year.start) return this.rscaleYear(calId, year.year - 1);
    if (day < year.start + year.days) return year;
    if (year.partial) throw new RangeError('The year of the day cannot be calculated');
    return this.rscaleYear(calId, year.year + 1);
  }

  private startOfYear(calId: string, year: number): Temporal.PlainDate {
    return PolyfillTemporal.PlainDate.from({calendar: calId, year, month: 1, day: 1});
  }

  /**
   * Convert an ambient date into polyfill space for RSCALE math. Only dates cross over: the two
   * implementations can disagree on the offset of a zone in distant years.
   */
  private toRscaleDate(pd: Temporal.PlainDate, calId: string): Temporal.PlainDate {
    return PolyfillTemporal.PlainDate.from(pd.withCalendar('iso8601').toString()).withCalendar(calId);
  }

  private rscaleEpochDay(pd: Temporal.PlainDate): number {
    const iso = pd.withCalendar('iso8601');
    return gregorianEpochDay(iso.year, iso.month, iso.day);
  }

  /** Calendar arithmetic stays in the pinned polyfill; the dates it finds are built in the ambient Temporal. */
  private rscaleDate(epochDay: number): Temporal.PlainDate {
    const {year, month} = gregorianYearMonthOfEpochDay(epochDay);
    return new Temporal.PlainDate(year, month, epochDay - gregorianEpochDay(year, month, 1) + 1);
  }

  private rscaleMatchesByYearDay(pd: Temporal.PlainDate): boolean {
    const list = this.opts.byYearDay;
    if (!list || list.length === 0) return true;
    return matchesNumericList(pd.dayOfYear, list, list.some((n) => n < 0) ? pd.daysInYear : 0);
  }

  private get rscaleWeekStartDay(): number {
    return weekdayToIsoDay[(this.opts.wkst || 'MO') as Weekday];
  }

  private rscaleMatchesByWeekNo(calId: string, pd: Temporal.PlainDate): boolean {
    const list = this.opts.byWeekNo;
    if (!list || list.length === 0) return true;
    const wkst = this.rscaleWeekStartDay;
    // A week belongs to the year that has at least four of its days, so the one with its fourth day
    const weekStart = this.rscaleEpochDay(pd) - ((pd.dayOfWeek - wkst + 7) % 7);
    const {start, days, partial} = this.rscaleYearOf(calId, this.rscaleYear(calId, pd.year), weekStart + 3);
    const firstWeekOf = (yearStart: number) => yearStart + firstWeekOffset(isoDayOfWeekOfEpochDay(yearStart), wkst);
    const firstStart = firstWeekOf(start);
    const lastWeek = (firstWeekOf(start + days) - firstStart) / 7;
    const idx = (weekStart - firstStart) / 7 + 1;
    return list.some((wn) => (wn > 0 ? idx === wn : !partial && idx === lastWeek + wn + 1));
  }

  private rscaleMatchesByMonth(pd: Temporal.PlainDate): boolean {
    const tokens = this.opts.byMonth as Array<number | string> | undefined;
    if (!tokens || tokens.length === 0) return true;
    return tokens.some((tok) => this.monthMatchesToken(pd.monthCode, tok));
  }

  /** BYMONTH and BYMONTHDAY as limits of a day of `year`. */
  private rscaleMatchesMonthParts(calId: string, year: RscaleYear, day: number): boolean {
    const {byMonth, byMonthDay} = this.opts;
    if (!byMonth && !byMonthDay) return true;
    const month = this.rscaleMonthOf(calId, year, day);
    return (
      (!byMonth || (byMonth as Array<number | string>).some((token) => this.monthMatchesToken(month.code, token))) &&
      (!byMonthDay || matchesNumericList(day - month.start + 1, byMonthDay, month.days))
    );
  }

  /** matchesPeriodByDay() for an epoch day in `year`, or next to it after SKIP. */
  private rscaleMatchesPeriodByDay(calId: string, year: RscaleYear, day: number): boolean {
    if (!this.parsedByDayTokens) return true;
    const isoDay = isoDayOfWeekOfEpochDay(day);
    const tokens = this.parsedByDayTokens.filter((token) => token.isoDay === isoDay);
    if (!tokens.length) return false;
    if (tokens.some((token) => token.ord === 0)) return true;
    const span =
      this.opts.freq === 'MONTHLY' || this.opts.byMonth
        ? this.rscaleMonthOf(calId, year, day)
        : this.rscaleYearOf(calId, year, day);
    const nth = Math.floor((day - span.start) / 7) + 1;
    const nthLast = -Math.floor((span.start + span.days - 1 - day) / 7) - 1;
    return tokens.some((token) => token.ord === nth || (token.ord === nthLast && !('partial' in span)));
  }

  private rscaleMatchesByMonthDay(pd: Temporal.PlainDate): boolean {
    const list = this.opts.byMonthDay;
    if (!list || list.length === 0) return true;
    return matchesNumericList(pd.day, list, list.some((n) => n < 0) ? pd.daysInMonth : 0);
  }

  /** The date-level parts as limits. Ordinals of BYDAY are for MONTHLY and YEARLY only and are not read here. */
  private rscaleDateMatches(calId: string, pd: Temporal.PlainDate): boolean {
    return calculatedOr(
      () =>
        this.rscaleMatchesByMonth(pd) &&
        this.rscaleMatchesByYearDay(pd) &&
        this.rscaleMatchesByWeekNo(calId, pd) &&
        this.rscaleMatchesByMonthDay(pd) &&
        (!this.allByDayIsoDays || this.allByDayIsoDays.includes(pd.dayOfWeek)),
      false,
    );
  }

  /** A date after one that rscaleDateMatches() refused; no date between them matches. */
  private nextRscaleDateCandidate(calId: string, pd: Temporal.PlainDate): Temporal.PlainDate {
    return calculatedOr(() => this.jumpToRscaleDateCandidate(calId, pd), null) ?? pd.add({days: 1});
  }

  private jumpToRscaleDateCandidate(calId: string, pd: Temporal.PlainDate): Temporal.PlainDate {
    const daysUntil = (position: number, length: number, list: number[]): number => {
      const later = list.map((n) => (n > 0 ? n : length + n + 1)).filter((n) => n > position && n <= length);
      return (later.length ? Math.min(...later) : length + 1) - position;
    };
    if (!this.rscaleMatchesByMonth(pd)) {
      let month = pd.with({day: 1}).add({months: 1});
      // A leap month can be decades away, or absent from the calendar: let the caller count each year.
      for (let skipped = 0; skipped < 12 && !this.rscaleMatchesByMonth(month); skipped++) {
        month = month.add({months: 1});
      }
      return month;
    }
    if (!this.rscaleMatchesByYearDay(pd)) {
      return pd.add({days: daysUntil(pd.dayOfYear, pd.daysInYear, this.opts.byYearDay!)});
    }
    if (!this.rscaleMatchesByWeekNo(calId, pd)) {
      return pd.add({days: 7 - ((pd.dayOfWeek - this.rscaleWeekStartDay + 7) % 7)});
    }
    if (!this.rscaleMatchesByMonthDay(pd)) {
      return pd.add({days: daysUntil(pd.day, pd.daysInMonth, this.opts.byMonthDay!)});
    }
    return pd.add({days: 1});
  }

  private applySkipForDay(monthStart: Temporal.PlainDate, day: number): Temporal.PlainDate | null {
    const last = monthStart.daysInMonth;
    const targetDay = day > 0 ? day : last + day + 1;
    if (targetDay >= 1 && targetDay <= last) {
      return monthStart.with({day: targetDay});
    }
    // A negative day can fall before the first, a positive day after the last.
    if (this.opts.skip === 'BACKWARD') {
      return targetDay < 1 ? monthStart.subtract({days: 1}) : monthStart.with({day: last});
    }
    if (this.opts.skip === 'FORWARD') {
      return targetDay < 1 ? monthStart : monthStart.add({months: 1});
    }
    return null; // OMIT
  }

  /** The epoch day of a day of the month, moved by SKIP when the month does not have it. */
  private rscaleMonthDay(month: RscaleMonth, day: number): number | null {
    const target = day > 0 ? day : month.days + day + 1;
    if (target >= 1 && target <= month.days) return month.start + target - 1;
    // A negative day can fall before the first, a positive day after the last.
    if (this.opts.skip === 'BACKWARD') return target < 1 ? month.start - 1 : month.start + month.days - 1;
    if (this.opts.skip === 'FORWARD') return target < 1 ? month.start : month.start + month.days;
    return null; // OMIT
  }

  /** rscaleMonthDay() for a day of the year. BYMONTH and BYMONTHDAY match no day that the year does not have. */
  private rscaleYearDay(year: RscaleYear, day: number): number | null {
    const {byMonth, byMonthDay, rscale, skip} = this.opts;
    const target = day > 0 ? day : year.days + day + 1;
    if (target >= 1 && target <= year.days && (day > 0 || !year.partial)) return year.start + target - 1;
    if (year.partial || byMonth || byMonthDay || !rscaleCalendars.get(rscale!)!.skipYearDay) return null;
    if (skip === 'BACKWARD') return target < 1 ? year.start - 1 : year.start + year.days - 1;
    if (skip === 'FORWARD') return target < 1 ? year.start : year.start + year.days;
    return null; // OMIT
  }

  /** BYDAY as an expansion of a month or year, with ordinals counted within it. */
  private rscaleWeekdaysOf(span: RscaleSpan): number[] {
    const out: number[] = [];
    const firstWeekday = isoDayOfWeekOfEpochDay(span.start);
    for (const {ord, isoDay} of this.parsedByDayTokens ?? []) {
      if (ord < 0 && 'partial' in span) continue;
      const offset = (isoDay - firstWeekday + 7) % 7;
      const count = Math.ceil((span.days - offset) / 7);
      const from = ord === 0 ? 0 : ord > 0 ? ord - 1 : count + ord;
      const to = ord === 0 ? count - 1 : from;
      for (let index = Math.max(from, 0); index <= to && index < count; index++) {
        out.push(span.start + offset + 7 * index);
      }
    }
    return out;
  }

  /** The epoch days of `days` in one month. BYDAY tests each after SKIP has moved it (RFC 7529 section 4.1). */
  private rscaleMonthDays(calId: string, year: RscaleYear, month: RscaleMonth, days: number[]): number[] {
    const matchesByDay = (day: number) => calculatedOr(() => this.rscaleMatchesPeriodByDay(calId, year, day), false);
    return days
      .map((day) => this.rscaleMonthDay(month, day))
      .filter((day): day is number => day !== null && matchesByDay(day));
  }

  private rscaleMonthDates(calId: string, year: RscaleYear, month: RscaleMonth, seedDay: number): number[] {
    const {byDay, byMonthDay} = this.opts;
    if (byDay && !byMonthDay) return this.rscaleWeekdaysOf(month);
    return this.rscaleMonthDays(calId, year, month, byMonthDay ?? [seedDay]);
  }

  private rscaleYearDates(calId: string, year: RscaleYear, seed: Temporal.PlainDate): number[] {
    const {byDay, byMonth, byMonthDay, byWeekNo, byYearDay} = this.opts;
    const matchesMonthParts = (day: number) =>
      calculatedOr(() => this.rscaleMatchesMonthParts(calId, year, day), false);
    if (byWeekNo) {
      // The weeks of a year are numbered from both ends, and NaN matches no number.
      if (year.partial) return [];
      const daysOf = (number: number) => {
        const other = calculatedOr(() => this.rscaleYear(calId, number), null);
        return other && !other.partial ? other.days : NaN;
      };
      // With another day part to limit the week, DTSTART's weekday does not.
      return this.yearlyWeekOffsets(
        isoDayOfWeekOfEpochDay(year.start),
        year.days,
        daysOf(year.year - 1),
        daysOf(year.year + 1),
        Boolean(byMonthDay || byYearDay),
      )
        .filter((offset) => !byYearDay || matchesNumericList(offset + 1, byYearDay, year.days))
        .map((offset) => year.start + offset)
        .filter(matchesMonthParts);
    }
    if (byYearDay) {
      return byYearDay
        .map((day) => this.rscaleYearDay(year, day))
        .filter(
          (day): day is number =>
            day !== null &&
            matchesMonthParts(day) &&
            calculatedOr(() => this.rscaleMatchesPeriodByDay(calId, year, day), false),
        );
    }
    if (!byMonth && byDay && !byMonthDay) return this.rscaleWeekdaysOf(year);
    if (!byMonth && byMonthDay) {
      return this.rscaleMonths(calId, year).flatMap((month) => this.rscaleMonthDays(calId, year, month, byMonthDay));
    }
    // Resolve an inherited month and day independently. Constraining Temporal
    // construction would bypass SKIP=OMIT and move anniversaries.
    const monthCodes = byMonth
      ? (byMonth as Array<number | string>).map((token) =>
          typeof token === 'number' ? `M${this.pad2(token)}` : `M${this.pad2(parseInt(token, 10))}L`,
        )
      : [seed.monthCode];
    return monthCodes.flatMap((monthCode) => {
      const month = calculatedOr(() => this.rscaleMonth(calId, year, monthCode), null);
      return month ? this.rscaleMonthDates(calId, year, month, seed.day) : [];
    });
  }

  /** How many times each date has: BYHOUR x BYMINUTE x BYSECOND. */
  private get timesPerDate(): number {
    const {byHour, byMinute, bySecond} = this.opts;
    return (byHour?.length || 1) * (byMinute?.length || 1) * (bySecond?.length || 1);
  }

  /** What visitPeriodCandidates() charges for `size` candidates when BYSETPOS reaches none of them, or null. */
  private missedSetPositionCost(size: number): number | null {
    const positions = this.opts.bySetPos;
    if (!positions?.length || positions.some((position) => Math.abs(position) <= size)) return null;
    return (
      (positions.some((position) => position > 0) ? size : 0) + (positions.some((position) => position < 0) ? size : 0)
    );
  }

  /**
   * Whether no period of a rule can have an occurrence, whatever its year, and maxIterations is the limit that
   * the search would run into. Such a rule needs no search, which in some calendars costs seconds.
   */
  private rscaleNeverMatches(): boolean {
    const {freq, byDay, byMonthDay, skip} = this.opts;
    // The number of steps is not the number of iterations when DAILY skips dates.
    if (freq === 'DAILY' || !Number.isSafeInteger(this.maxIterations) || this.maxIterations < 0) return false;
    const monthDays = rscaleCalendars.get(this.opts.rscale!)!.monthDays;
    if (freq !== 'WEEKLY' && skip === 'OMIT' && byMonthDay?.every((day) => Math.abs(day) > monthDays)) return true;

    // SKIP can add the day before and after a month, and the month before and after a year.
    const yearly = freq === 'YEARLY';
    const moved = skip === 'OMIT' ? 0 : 2;
    const span =
      (yearly ? RSCALE_MAX_YEAR_DAYS : freq === 'MONTHLY' ? monthDays : 7) + moved * (yearly ? monthDays + 1 : 1);
    let size = span;
    if (byDay) size = Math.min(size, (Math.ceil(span / 7) + moved) * (this.allByDayIsoDays?.length ?? 7));
    if (byMonthDay && yearly) size = Math.min(size, (13 + moved) * byMonthDay.length);
    const cost = this.missedSetPositionCost(size * this.timesPerDate);
    return cost !== null && cost * this.maxIterations <= this.maxCandidateEvaluations;
  }

  private rscaleWeekDates(calId: string, weekStart: Temporal.PlainDate): number[] {
    const weekdays = this.allByDayIsoDays ?? [this.originalDtstart.dayOfWeek];
    return weekdays
      .map((isoDay) => weekStart.add({days: (isoDay - this.rscaleWeekStartDay + 7) % 7}))
      .filter((pd) =>
        calculatedOr(
          () =>
            this.rscaleMatchesByMonth(pd) && this.rscaleMatchesByYearDay(pd) && this.rscaleMatchesByWeekNo(calId, pd),
          false,
        ),
      )
      .map((pd) => this.rscaleEpochDay(pd));
  }

  /** YEARLY, MONTHLY, WEEKLY and DAILY rules whose periods and date-level parts are read in the RSCALE calendar. */
  private _allRscalePeriods(
    calId: string,
    iterator?: InternalRRuleTemporalIterator,
    queryLowerBound?: Temporal.ZonedDateTime,
  ): Temporal.ZonedDateTime[] {
    const dates: Temporal.ZonedDateTime[] = [];
    const work = this.createCandidateWorkBudget();
    const start = this.originalDtstart;
    const {freq, interval = 1, until, count, bySetPos, skip} = this.opts;
    const finish = () => this.applyCountLimitAndMergeRDates(dates, iterator);
    if (!this.addDtstartIfNeeded(dates, iterator)) return finish();

    const localDate = (zdt: Temporal.ZonedDateTime) =>
      this.toRscaleDate(zdt.withTimeZone(this.generationTimeZone).toPlainDate(), calId);
    const seed = this.toRscaleDate(start.toPlainDate(), calId);
    const untilDay = until && this.rscaleEpochDay(localDate(until));
    const from = localDate(queryLowerBound ?? start);
    const lowerDay = this.rscaleEpochDay(from);

    // Every period is a whole number of units after DTSTART's own, whatever INTERVAL and the query are.
    const anchor =
      freq === 'MONTHLY'
        ? seed.with({day: 1})
        : freq === 'WEEKLY'
          ? seed.subtract({days: (seed.dayOfWeek - this.rscaleWeekStartDay + 7) % 7})
          : seed;
    const anchorDay = this.rscaleEpochDay(anchor);
    const {meanYear, meanMonths} = rscaleCalendars.get(this.opts.rscale!)!;
    const unitDays =
      freq === 'YEARLY' ? meanYear : freq === 'MONTHLY' ? meanYear / meanMonths : freq === 'WEEKLY' ? 7 : 1;
    const seedYear = freq === 'YEARLY' ? seed.year : 0;
    // Temporal adds months by walking every year between, so it reaches none after one that it cannot calculate.
    let addsMonths = freq === 'MONTHLY';
    /** null outside the range of Temporal, undefined when the period cannot be calculated. */
    const periodStart = (step: number): Temporal.PlainDate | RscaleYear | null | undefined => {
      const units = step * interval;
      try {
        if (freq === 'YEARLY') return this.rscaleYear(calId, seedYear + units);
        if (freq !== 'MONTHLY') return anchor.add({days: units * unitDays});
        if (addsMonths) return anchor.add({months: units});
      } catch {
        addsMonths = false;
      }
      if (anchorDay + units * unitDays > MAX_EPOCH_DAY - RSCALE_ESTIMATE_MARGIN) return null;
      return freq === 'MONTHLY'
        ? calculatedOr(() => this.rscaleMonthStartAfter(calId, seed, units), undefined)
        : undefined;
    };
    // SKIP=BACKWARD can move a date to the day before its period.
    const earliestDay = (first: Temporal.PlainDate | RscaleYear | undefined, step: number): number => {
      const estimate = anchorDay + step * interval * unitDays;
      if (!first) return Math.floor(estimate) - RSCALE_ESTIMATE_MARGIN;
      if ('start' in first) return first.start - 1;
      return freq === 'MONTHLY' ? this.rscaleEpochDay(first) - 1 : estimate;
    };
    const maxIterationsError = () => new Error(`Maximum iterations (${this.maxIterations}) exceeded in all()`);
    const daysFromAnchor = (pd: Temporal.PlainDate) => anchor.until(pd, {largestUnit: 'days'}).days;

    // SKIP=FORWARD can move a date of the period before DTSTART's onto DTSTART or later. (A week that crosses
    // the new year needs no such step: yearlyWeekOffsets() gives its days to the year they fall in.)
    const firstStep = skip === 'FORWARD' && interval === 1 && (freq === 'MONTHLY' || freq === 'YEARLY') ? -1 : 0;
    let step = firstStep;
    if (queryLowerBound && count === undefined) {
      // SKIP=FORWARD can move a date into the following month or year.
      const elapsed = Math.floor((lowerDay - anchorDay) / unitDays);
      const units =
        freq === 'YEARLY'
          ? calculatedOr(() => from.year - seedYear, elapsed - 1) - 1
          : freq === 'MONTHLY'
            ? calculatedOr(() => anchor.until(from.with({day: 1}), {largestUnit: 'months'}).months, elapsed - 2) - 1
            : elapsed;
      step = Math.max(firstStep, Math.floor(units / interval));
    }
    if (freq === 'DAILY' && this.allByDayIsoDays?.length) {
      // INTERVAL can step over every BYDAY weekday, for example in multiples of 7.
      if (this.findFirstMatchingDailyStep(seed.dayOfWeek, interval, this.allByDayIsoDays) === null) return finish();
    }

    const emit = (candidate: Temporal.ZonedDateTime) =>
      this.processOccurrence(candidate, dates, start, iterator, undefined, work);
    // SKIP can put dates of adjacent periods on one day, where BYSETPOS can select different times of each.
    // Hold what the next period can still precede, so that COUNT and iterators see chronological instants.
    const holdShared =
      Boolean(bySetPos) && interval === 1 && skip !== 'OMIT' && (freq === 'MONTHLY' || freq === 'YEARLY');
    if (this.rscaleNeverMatches()) {
      // The search would end at UNTIL or at the end of Temporal's range, or else at this period.
      const lastStep = step + this.maxIterations;
      const last = periodStart(lastStep);
      if (last !== null && (untilDay === undefined || earliestDay(last, lastStep) <= untilDay))
        throw maxIterationsError();
      return finish();
    }
    let held: Temporal.ZonedDateTime[] = [];
    const visit = holdShared
      ? (candidate: Temporal.ZonedDateTime) => {
          held.push(candidate);
          return true;
        }
      : emit;

    for (let iteration = 1; ; iteration++) {
      const first = periodStart(step);
      if (first === null) break;
      const earliest = earliestDay(first, step);
      if (held.length) {
        held = sortedUniqueDates(held);
        while (held.length) {
          const local = held[0]!.withTimeZone(this.generationTimeZone).toPlainDate();
          if (this.rscaleEpochDay(local) >= earliest) break;
          if (!emit(held.shift()!)) return finish();
        }
      }
      if (untilDay !== undefined && earliest > untilDay) break;
      if (iteration > this.maxIterations) throw maxIterationsError();

      let days: number[];
      if (!first) days = [];
      else if ('start' in first) days = this.rscaleYearDates(calId, first, seed);
      else if (freq === 'MONTHLY') {
        days = calculatedOr(() => {
          if (!this.rscaleMatchesByMonth(first)) return [];
          const year = this.rscaleYear(calId, first.year);
          const month = this.rscaleMonths(calId, year)[first.month - 1];
          return month ? this.rscaleMonthDates(calId, year, month, seed.day) : [];
        }, []);
      } else if (freq === 'WEEKLY') days = this.rscaleWeekDates(calId, first);
      else days = this.rscaleDateMatches(calId, first) ? [earliest] : [];

      // Build Temporal values only for the dates that can be returned. BYSETPOS ranks the others too.
      const matched = days.length > 0;
      const missedCost = bySetPos ? this.missedSetPositionCost(new Set(days).size * this.timesPerDate) : null;
      if (missedCost !== null) {
        this.recordCandidateEvaluation(work, missedCost);
        days = [];
      } else if (!bySetPos) {
        days = days.filter((day) => day >= lowerDay && (untilDay === undefined || day <= untilDay));
      }
      if (
        days.length &&
        !this.visitPeriodCandidates(
          days.map((day) => this.rscaleDate(day)),
          visit,
          queryLowerBound ?? start,
          until,
          work,
        )
      ) {
        return finish();
      }
      step =
        freq === 'DAILY' && !matched && first && !('start' in first)
          ? Math.max(step + 1, Math.ceil(daysFromAnchor(this.nextRscaleDateCandidate(calId, first)) / interval))
          : step + 1;
    }
    for (const candidate of sortedUniqueDates(held)) if (!emit(candidate)) break;
    return finish();
  }
}
