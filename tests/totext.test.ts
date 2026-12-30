import {expectedLocaleText} from './helpers';
import {RRuleTemporal} from '../src';
import {toText} from '../src/totext';
import {Temporal} from '../src/temporal-impl';

function zdt(y: number, m: number, d: number, h: number, tz = 'UTC') {
  return Temporal.ZonedDateTime.from({
    year: y,
    month: m,
    day: d,
    hour: h,
    minute: 0,
    timeZone: tz,
  });
}

describe('RRuleTemporal.toText', () => {
  test('daily rule', () => {
    const rule = new RRuleTemporal({
      freq: 'DAILY',
      dtstart: zdt(2025, 1, 1, 0),
    });
    expect(toText(rule)).toBe('every day');
  });

  test('can include DTSTART in text output', () => {
    const rule = new RRuleTemporal({
      freq: 'DAILY',
      dtstart: zdt(2025, 1, 1, 0),
    });
    expect(toText(rule, 'en', {includeDtstart: true})).toBe('every day starting from January 1, 2025');
  });

  test('can exclude timezone abbreviation in text output', () => {
    const rule = new RRuleTemporal({
      freq: 'WEEKLY',
      dtstart: zdt(2025, 1, 1, 8),
    });
    expect(toText(rule, 'en', {excludeTzAbbreviation: true})).toBe('every week on Wednesday at 8 AM');
  });

  test('daily with hours', () => {
    const rule = new RRuleTemporal({
      freq: 'DAILY',
      byHour: [10, 12, 17],
      dtstart: zdt(2025, 1, 1, 0),
    });
    expect(toText(rule)).toBe('every day at 10 AM, 12 PM and 5 PM UTC');
  });

  test('weekly with byday and hours', () => {
    const rule = new RRuleTemporal({
      freq: 'WEEKLY',
      byDay: ['SU'],
      byHour: [10, 12, 17],
      dtstart: zdt(2025, 1, 1, 0),
    });
    expect(toText(rule)).toBe('every week on Sunday at 10 AM, 12 PM and 5 PM UTC');
  });

  test('daily with hour and minute', () => {
    const rule = new RRuleTemporal({
      freq: 'DAILY',
      byHour: [17],
      byMinute: [30],
      dtstart: zdt(2025, 1, 1, 0, 'America/Chicago'),
    });
    expect(toText(rule)).toBe('every day at 5:30 PM CST');
  });

  test('daily with seconds', () => {
    const rule = new RRuleTemporal({
      freq: 'DAILY',
      byHour: [6],
      byMinute: [15],
      bySecond: [45],
      dtstart: zdt(2025, 1, 1, 0, 'UTC'),
    });
    expect(toText(rule)).toBe('every day at 6:15:45 AM UTC');
  });

  test('weekdays shortcut', () => {
    const rule = new RRuleTemporal({
      freq: 'WEEKLY',
      byDay: ['MO', 'TU', 'WE', 'TH', 'FR'],
      dtstart: zdt(2025, 1, 1, 0),
    });
    expect(toText(rule)).toBe('every weekday');
  });

  test('minutely interval', () => {
    const rule = new RRuleTemporal({
      freq: 'MINUTELY',
      interval: 2,
      dtstart: zdt(2025, 1, 1, 0),
    });
    expect(toText(rule)).toBe('every 2 minutes');
  });

  test('until formatted', () => {
    const until = Temporal.Instant.from('2012-11-10T00:00:00Z').toZonedDateTimeISO('UTC');
    const rule = new RRuleTemporal({
      freq: 'WEEKLY',
      until,
      dtstart: zdt(2012, 1, 1, 0),
    });
    expect(toText(rule)).toBe('every week on Sunday until November 10, 2012');
  });

  test('until is the last day in the time zone of DTSTART', () => {
    const rule = new RRuleTemporal({
      rruleString: 'DTSTART;TZID=America/New_York:20250101T090000\nRRULE:FREQ=DAILY;UNTIL=20250301',
    });
    expect(rule.previous(new Date('2026-01-01'))?.toPlainDate().toString()).toBe('2025-03-01');
    expect(toText(rule)).toBe('every day at 9 AM EST until March 1, 2025');
    expect(toText(rule.toString())).toBe(toText(rule));
  });

  test('formats a UTC cutoff on the next day in a fixed-offset zone', () => {
    const rule = new RRuleTemporal({
      dtstart: zdt(2025, 1, 1, 1, '+05:30'),
      freq: 'DAILY',
      until: Temporal.ZonedDateTime.from('2025-01-02T20:00[UTC]'),
    });
    const text = toText(rule, 'en-US', {includeDtstart: true});
    expect(text).toContain('starting from January 1, 2025 until January 3, 2025');
    expect(toText(rule.toString(), 'en-US', {includeDtstart: true})).toBe(text);
  });

  test('yearly byyearday', () => {
    const rule = new RRuleTemporal({
      freq: 'YEARLY',
      byYearDay: [100],
      dtstart: zdt(2025, 1, 1, 0, 'UTC'),
    });
    expect(toText(rule)).toBe('every year on the 100th day of the year');
  });

  test('yearly byweekno', () => {
    const rule = new RRuleTemporal({
      freq: 'YEARLY',
      byWeekNo: [20],
      dtstart: zdt(2025, 1, 1, 0, 'UTC'),
    });
    expect(toText(rule)).toBe('every year in week 20');
  });

  test('monthly with bysetpos', () => {
    const rule = new RRuleTemporal({
      freq: 'MONTHLY',
      byDay: ['MO', 'WE'],
      bySetPos: [2],
      dtstart: zdt(2025, 1, 1, 0, 'UTC'),
    });
    expect(toText(rule)).toBe('every month on Monday and Wednesday on the 2nd instance');
  });

  test('rDate and exDate counts', () => {
    const rDate = [zdt(2025, 2, 10, 0, 'UTC')];
    const exDate = [zdt(2025, 3, 10, 0, 'UTC'), zdt(2025, 4, 10, 0, 'UTC')];
    const rule = new RRuleTemporal({
      freq: 'MONTHLY',
      count: 1,
      rDate,
      exDate,
      dtstart: zdt(2025, 1, 1, 0, 'UTC'),
    });
    expect(toText(rule)).toBe('every month for 1 time with 1 additional date excluding 2 dates');
  });

  test('weekly inherits dtstart minutes when BYMINUTE is omitted', () => {
    const rule = new RRuleTemporal({
      freq: 'WEEKLY',
      byDay: ['SU'],
      byHour: [12],
      dtstart: Temporal.ZonedDateTime.from({
        year: 2026,
        month: 1,
        day: 1,
        hour: 10,
        minute: 30,
        timeZone: 'UTC',
      }),
    });
    expect(toText(rule)).toBe('every week on Sunday at 12:30 PM UTC');
  });

  test('weekly inherits weekday and time from DTSTART when BYDAY is omitted', () => {
    const rule = new RRuleTemporal({
      freq: 'WEEKLY',
      dtstart: Temporal.ZonedDateTime.from({
        year: 2026,
        month: 1,
        day: 1,
        hour: 10,
        minute: 30,
        timeZone: 'UTC',
      }),
    });
    expect(toText(rule)).toBe('every week on Thursday at 10:30 AM UTC');
  });

  test('should display the requested wall-clock time for DST spring-forward (nonexistent local time)', () => {
    const rule = new RRuleTemporal({
      dtstart: Temporal.ZonedDateTime.from('2025-03-09T02:30:00[America/New_York]'),
      freq: 'YEARLY',
      byHour: [2],
      byMinute: [30],
    });
    const text = toText(rule, 'en');
    expect(text).toContain('2:30'); // Should not display 3:30
  });

  test('yue-Hant and zh-Hant use their respective day-period wording', () => {
    const rule = new RRuleTemporal({
      freq: 'DAILY',
      byHour: [10],
      dtstart: zdt(2025, 1, 1, 0),
    });

    expect(toText(rule, 'yue-Hant', {excludeTzAbbreviation: true})).toContain(expectedLocaleText('上晝10時', 'yue-Hant'));
    expect(toText(rule, 'zh-Hant', {excludeTzAbbreviation: true})).toContain('上午10時');
  });
});
