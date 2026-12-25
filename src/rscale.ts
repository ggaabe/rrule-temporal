export interface RscaleCalendar {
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
export const rscaleCalendars: ReadonlyMap<string, RscaleCalendar> = new Map<string, RscaleCalendar>([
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
