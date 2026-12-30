import {PolyfillTemporal, Temporal} from '../src/temporal-impl';
import {type Freq, RRuleTemporal, type RRuleOptions} from '../src';

const parse = (rrule: string, dtstart = '20250101T090000', tz = 'Africa/Cairo') =>
  new RRuleTemporal({rruleString: `DTSTART;TZID=${tz}:${dtstart}\nRRULE:${rrule}`});
const at = (local: string, tz = 'Africa/Cairo') => Temporal.PlainDateTime.from(local).toZonedDateTime(tz);
const day = (date: Temporal.ZonedDateTime | null) => date?.toPlainDate().toString() ?? null;
const minute = (date: Temporal.ZonedDateTime | null) => date?.toPlainDateTime().toString().slice(0, 16) ?? null;
const first = (rule: RRuleTemporal, count: number) => rule.all((_, index) => index < count);
/** Month code and day in a calendar, from the implementation the engine is pinned to. */
const fields = (calendar: string) => (date: Temporal.ZonedDateTime) => {
  const pd = PolyfillTemporal.PlainDate.from(date.toPlainDate().toString()).withCalendar(calendar);
  return `${pd.monthCode}-${pd.day}`;
};
type ManualParts = Exclude<RRuleOptions, {rruleString: string}>;

describe('RSCALE calendars', () => {
  test('ISLAMIC is Umm al-Qura, and names are case-insensitive', () => {
    const dates = (scale: string) => first(parse(`RSCALE=${scale};FREQ=MONTHLY;BYMONTHDAY=1`), 40).map(day);
    expect(dates('ISLAMIC')).toEqual(dates('ISLAMIC-UMALQURA'));
    expect(dates('islamic')).toEqual(dates('ISLAMIC'));
    const options = {freq: 'MONTHLY', byMonthDay: [1], dtstart: at('2025-01-01T09:00')} as const;
    expect(first(new RRuleTemporal({...options, rscale: 'islamic'}), 40).map(day)).toEqual(dates('ISLAMIC'));
    expect(dates('ISLAMIC')).not.toEqual(dates('ISLAMIC-CIVIL'));
    expect(dates('ISLAMIC-TBLA')).not.toEqual(dates('ISLAMIC-CIVIL'));
  });

  test('ISLAMICC is the deprecated name of ISLAMIC-CIVIL (RFC 7529 section 5)', () => {
    const rule = parse('RSCALE=islamicc;FREQ=YEARLY;SKIP=BACKWARD;BYYEARDAY=355');
    const civil = parse('RSCALE=ISLAMIC-CIVIL;FREQ=YEARLY;SKIP=BACKWARD;BYYEARDAY=355');
    expect(first(rule, 20).map(String)).toEqual(first(civil, 20).map(String));
    // Like ISLAMIC, the name is printed as it was given.
    expect(rule.toString()).toContain('RRULE:RSCALE=ISLAMICC;');
    expect(new RRuleTemporal({rruleString: rule.toString()}).toString()).toBe(rule.toString());
  });

  test('options() has no rscale key without RSCALE', () => {
    expect('rscale' in parse('FREQ=DAILY').options()).toBe(false);
    expect('rscale' in new RRuleTemporal({freq: 'DAILY', dtstart: at('2025-01-01T09:00')}).options()).toBe(false);
    expect(parse('RSCALE=islamic;FREQ=DAILY').options().rscale).toBe('ISLAMIC');
  });

  test('BYMONTH=13 is a month of COPTIC only', () => {
    expect(parse('RSCALE=COPTIC;FREQ=YEARLY;BYMONTH=13').options().byMonth).toEqual([13]);
    expect(parse('RSCALE=ISLAMIC;FREQ=YEARLY;BYMONTH=9,13').options().byMonth).toEqual([9]);
    expect(parse('FREQ=YEARLY;BYMONTH=9,13').options().byMonth).toEqual([9]);
  });

  test('SKIP=BACKWARD ignores a BYMONTH token that no month comes before', () => {
    const rule = parse(
      'RSCALE=ISLAMIC;FREQ=YEARLY;SKIP=BACKWARD;BYMONTH=0L,9;BYMONTHDAY=1;COUNT=2',
      '20250101T090000',
      'UTC',
    );
    expect(rule.all().map(day)).toEqual(['2025-03-01', '2026-02-18']);
  });

  test.each([
    'RSCALE=ISLAMIC;SKIP=OMIT;FREQ=DAILY;BYMONTH=9',
    'RSCALE=ISLAMIC-UMALQURA;SKIP=FORWARD;FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30',
    'RSCALE=ISLAMIC-CIVIL;SKIP=BACKWARD;FREQ=MONTHLY;BYMONTHDAY=30',
    'RSCALE=ISLAMIC-TBLA;SKIP=OMIT;FREQ=HOURLY;BYMONTH=9',
    'RSCALE=COPTIC;SKIP=OMIT;FREQ=YEARLY;BYMONTH=13;BYMONTHDAY=6',
    'RSCALE=HEBREW;SKIP=FORWARD;FREQ=YEARLY;BYMONTH=5L;BYMONTHDAY=8',
  ])('toString round-trips %s', (rrule) => {
    const rule = parse(rrule);
    expect(rule.toString()).toContain('RSCALE=' + rrule.split(/[=;]/)[1]);
    const again = new RRuleTemporal({rruleString: rule.toString()});
    expect(again.toString()).toBe(rule.toString());
    for (const key of ['rscale', 'skip', 'freq', 'byMonth', 'byMonthDay'] as const) {
      expect(again.options()[key]).toEqual(rule.options()[key]);
    }
    expect(first(again, 3).map(String)).toEqual(first(rule, 3).map(String));
  });
});

describe('RSCALE BYMONTH counts in the calendar at every frequency', () => {
  test.each([
    ['ISLAMIC', 'islamic-umalqura', 9],
    ['COPTIC', 'coptic', 13],
    ['HEBREW', 'hebrew', 1],
    ['CHINESE', 'chinese', 1],
    ['INDIAN', 'indian', 1],
  ] as const)('DAILY %s', (scale, calendar, month) => {
    const code = `M${String(month).padStart(2, '0')}`;
    const got = first(parse(`RSCALE=${scale};FREQ=DAILY;BYMONTH=${month}`), 70).map(fields(calendar));
    expect(got.every((value) => value.startsWith(`${code}-`))).toBe(true);
    expect(got[0]).toBe(`${code}-1`);
  });

  test.each(['HOURLY', 'MINUTELY', 'SECONDLY'])('%s begins with Ramadan', (freq) => {
    expect(first(parse(`RSCALE=ISLAMIC;FREQ=${freq};BYMONTH=9`), 2).map(day)).toEqual(['2025-03-01', '2025-03-01']);
  });
});

describe('RSCALE YEARLY expansion and limits (RFC 5545 section 3.3.10)', () => {
  test.each([
    ['ISLAMIC', 'islamic-umalqura', 12],
    ['COPTIC', 'coptic', 13],
    ['INDIAN', 'indian', 12],
  ] as const)('%s: BYMONTHDAY expands over every month', (scale, calendar, months) => {
    const got = first(parse(`RSCALE=${scale};FREQ=YEARLY;BYMONTHDAY=1`), 2 * months).map(fields(calendar));
    expect(got.every((value) => value.endsWith('-1'))).toBe(true);
    expect(new Set(got.slice(0, months)).size).toBe(months);
  });

  test.each([
    ['HEBREW', 'hebrew', '20231001T090000', 'M05L-1'],
    ['CHINESE', 'chinese', '20250129T090000', 'M06L-1'],
  ])('%s: BYMONTHDAY includes the leap month', (scale, calendar, dtstart, leap) => {
    expect(first(parse(`RSCALE=${scale};FREQ=YEARLY;BYMONTHDAY=1`, dtstart), 13).map(fields(calendar))).toContain(leap);
  });

  test('BYDAY expands over the year, with ordinals counted in the year', () => {
    // 1 Muharram 1447 is Thursday 2025-06-26, 1 Muharram 1448 Tuesday 2026-06-16.
    const rule = parse('RSCALE=ISLAMIC;FREQ=YEARLY;BYDAY=1FR,-1FR', '20250626T090000');
    expect(first(rule, 3).map(day)).toEqual(['2025-06-27', '2026-06-12', '2026-06-19']);
    const weekly = first(parse('RSCALE=ISLAMIC;FREQ=YEARLY;BYDAY=FR', '20250626T090000'), 60);
    expect(weekly.every((date, i) => i === 0 || date.since(weekly[i - 1]!, {largestUnit: 'days'}).days === 7)).toBe(
      true,
    );
  });

  test.each(['HEBREW', 'CHINESE', 'INDIAN', 'ISLAMIC', 'COPTIC'])('%s: BYDAY limits BYMONTHDAY', (scale) => {
    for (const freq of ['YEARLY', 'MONTHLY']) {
      const got = first(parse(`RSCALE=${scale};FREQ=${freq};BYMONTHDAY=13;BYDAY=FR`), 5);
      const days = first(parse(`RSCALE=${scale};FREQ=${freq};BYMONTHDAY=13`), 80);
      expect(got.map(day)).toEqual(
        days
          .filter((date) => date.dayOfWeek === 5)
          .slice(0, 5)
          .map(day),
      );
    }
  });

  test('BYDAY tests the date after SKIP has moved it (RFC 7529 section 4.1)', () => {
    const moved = first(parse('RSCALE=ISLAMIC-CIVIL;FREQ=MONTHLY;SKIP=FORWARD;BYMONTHDAY=30'), 60);
    const limited = first(parse('RSCALE=ISLAMIC-CIVIL;FREQ=MONTHLY;SKIP=FORWARD;BYMONTHDAY=30;BYDAY=SA'), 5);
    expect(limited.map(day)).toEqual(
      moved
        .filter((date) => date.dayOfWeek === 6)
        .slice(0, 5)
        .map(day),
    );
    expect(limited.map(fields('islamic-civil')).some((value) => value.endsWith('-1'))).toBe(true);
  });

  test.each(['HEBREW', 'CHINESE', 'INDIAN', 'ISLAMIC', 'COPTIC'])('%s: BYYEARDAY and BYWEEKNO are limited', (scale) => {
    const until = at('2060-01-01T00:00');
    const dates = (rrule: string) =>
      parse(`RSCALE=${scale};FREQ=YEARLY;${rrule}`).between(at('2025-01-01T00:00'), until);
    const calendar = {
      HEBREW: 'hebrew',
      CHINESE: 'chinese',
      INDIAN: 'indian',
      ISLAMIC: 'islamic-umalqura',
      COPTIC: 'coptic',
    }[scale]!;
    const onDay = (n: number) => (date: Temporal.ZonedDateTime) => fields(calendar)(date).endsWith(`-${n}`);

    const yearDays = dates('BYYEARDAY=10,40,70,100');
    expect(dates('BYYEARDAY=10,40,70,100;BYDAY=FR').map(day)).toEqual(
      yearDays.filter((d) => d.dayOfWeek === 5).map(day),
    );
    expect(dates('BYYEARDAY=10,40,70,100;BYMONTHDAY=10').map(day)).toEqual(yearDays.filter(onDay(10)).map(day));

    const week = dates('BYWEEKNO=20;BYDAY=MO,TU,WE,TH,FR,SA,SU');
    // Without BYDAY, BYMONTHDAY chooses the day of the week, so DTSTART's weekday does not.
    expect(dates('BYWEEKNO=20;BYMONTHDAY=15').map(day)).toEqual(week.filter(onDay(15)).map(day));
    expect(week.filter(onDay(15)).length).toBeGreaterThan(0);
  });

  test('Hebrew leap month with SKIP=FORWARD (RFC 7529 section 4.3.3)', () => {
    const rule = parse('RSCALE=HEBREW;FREQ=YEARLY;BYMONTH=5L;BYMONTHDAY=8;SKIP=FORWARD', '20140208T000000', 'UTC');
    expect(first(rule, 5).map(day)).toEqual(['2014-02-08', '2015-02-27', '2016-02-17', '2017-03-06', '2018-02-23']);
  });

  test('negative BYWEEKNO counts whole weeks when it limits a DAILY rule', () => {
    const yearly = parse('RSCALE=INDIAN;FREQ=YEARLY;BYWEEKNO=-1;BYDAY=MO,TU,WE,TH,FR,SA,SU;WKST=SU');
    const daily = parse('RSCALE=INDIAN;FREQ=DAILY;BYWEEKNO=-1;WKST=SU');
    expect(first(daily, 70).map(day)).toEqual(first(yearly, 70).map(day));
  });

  test('SKIP and BYSETPOS keep adjacent months in chronological order', () => {
    // Safar has 29 days, so its day 30 is 1 Rabi al-Awwal, which the next month selects at another time.
    const rrule = 'RSCALE=ISLAMIC-CIVIL;FREQ=MONTHLY;SKIP=FORWARD;BYMONTHDAY=1,30;BYHOUR=9,17;BYSETPOS=1,-1';
    // Without COUNT, the callback sees each date as the engine finds it, and all() does not sort them.
    const seen: Temporal.ZonedDateTime[] = [];
    parse(rrule, '20250727T000000').all((date) => seen.push(date) < 8);
    const expected = [
      '2025-07-27T09:00',
      '2025-08-25T09:00',
      '2025-08-25T17:00',
      '2025-09-23T17:00',
      '2025-09-24T09:00',
      '2025-10-23T09:00',
      '2025-10-23T17:00',
      '2025-11-21T17:00',
    ];
    expect(seen.map(minute)).toEqual(expected);
    expect(parse(`${rrule};COUNT=8`, '20250727T000000').all().map(minute)).toEqual(expected);
  });

  test('BYYEARDAY chooses the days of a BYWEEKNO week, so the weekday of DTSTART does not', () => {
    const rule = parse('RSCALE=ISLAMIC-CIVIL;FREQ=YEARLY;BYWEEKNO=1,2;BYYEARDAY=4,5,6');
    const expected = ['2025-06-30', '2025-07-01', '2025-07-02', '2026-06-20', '2026-06-21', '2026-06-22'];
    expect(first(rule, 6).map(day)).toEqual(expected);
  });

  test('SKIP and BYSETPOS keep adjacent years in chronological order', () => {
    // Dhu al-Hijja 1447 has 29 days, so its day 30 is 1 Muharram 1448.
    const rrule =
      'RSCALE=ISLAMIC-CIVIL;FREQ=YEARLY;SKIP=FORWARD;BYMONTH=1,12;BYMONTHDAY=1,30;BYHOUR=9,17;BYSETPOS=1,-1';
    const seen = first(parse(rrule, '20250601T000000'), 8);
    expect(seen).toHaveLength(8);
    expect(seen.map(minute)).toEqual([...seen].sort(Temporal.ZonedDateTime.compare).map(minute));
    expect(seen.map(minute).slice(0, 2)).toEqual(['2025-06-27T09:00', '2025-06-27T17:00']);
  });

  test('SKIP=FORWARD moves day 31 and day -30 to the first of a month', () => {
    const dates = (day: number) => first(parse(`RSCALE=ISLAMIC-CIVIL;FREQ=MONTHLY;SKIP=FORWARD;BYMONTHDAY=${day}`), 12);
    expect(dates(31).map(day)).toEqual(dates(1).map(day));
    expect(dates(-30).map(day)).toEqual(dates(1).map(day));
  });

  test('BYDAY ordinals of a date that SKIP moves out of the year count in the year it moves to', () => {
    const week = (ord: number) => ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'].map((token) => ord + token).join(',');
    const dates = (skip: string, monthDay: number, ord: number) =>
      first(parse(`RSCALE=ISLAMIC;FREQ=YEARLY;SKIP=${skip};BYMONTHDAY=${monthDay};BYDAY=${week(ord)}`), 4).map(day);
    // 1 Muharram after a 29-day Dhu al-Hijja, and the last of Dhu al-Hijja before a 29-day Muharram.
    expect(dates('FORWARD', 30, 1)).toEqual(['2025-06-26', '2026-06-16', '2028-05-25', '2029-05-14']);
    expect(dates('BACKWARD', -30, -1)).toEqual(['2026-06-15', '2027-06-05', '2033-03-31', '2034-03-21']);
  });

  test('BYSETPOS counts the times of a date', () => {
    const rule = parse('RSCALE=ISLAMIC;FREQ=YEARLY;BYHOUR=1,23;BYSETPOS=2');
    expect(first(rule, 3).map(minute)).toEqual(['2025-01-01T23:00', '2025-12-21T23:00', '2026-12-10T23:00']);
  });

  test('BYMONTHDAY does not apply to WEEKLY', () => {
    const got = first(parse('RSCALE=ISLAMIC;FREQ=WEEKLY;BYMONTHDAY=31'), 3);
    expect(got.map(day)).toEqual(['2025-01-01', '2025-01-08', '2025-01-15']);
  });
});

describe('RSCALE time zone', () => {
  test('is the tzid option when DTSTART is in another zone', () => {
    const rule = new RRuleTemporal({
      freq: 'MONTHLY',
      rscale: 'ISLAMIC',
      byMonthDay: [1],
      tzid: 'Pacific/Auckland',
      dtstart: at('2025-01-01T02:00', 'UTC'),
    });
    expect(first(rule, 2).map(String)).toEqual([
      '2025-01-31T02:00:00+13:00[Pacific/Auckland]',
      '2025-03-01T02:00:00+13:00[Pacific/Auckland]',
    ]);
  });

  test.each([
    ['HOURLY', {}, ['2025-01-06T20:00:00+00:00[UTC]', '2025-01-06T21:00:00+00:00[UTC]']],
    ['HOURLY', {byDay: ['TU']}, ['2025-01-07T00:00:00+00:00[UTC]', '2025-01-07T01:00:00+00:00[UTC]']],
    ['MINUTELY', {byHour: [9]}, ['2025-01-07T09:00:00+00:00[UTC]', '2025-01-07T09:01:00+00:00[UTC]']],
    ['SECONDLY', {}, ['2025-01-06T20:00:00+00:00[UTC]', '2025-01-06T20:00:01+00:00[UTC]']],
    // Month day 7 of the Hebrew month begins with 2025-01-07 in Tokyo.
    ['HOURLY', {byMonthDay: [7]}, ['2025-01-07T05:00:00+09:00[Asia/Tokyo]', '2025-01-07T06:00:00+09:00[Asia/Tokyo]']],
  ] as [Freq, Partial<ManualParts>, string[]][])(
    'is that of DTSTART in %s rules without a numbered day: %j',
    (freq, parts, expected) => {
      const dtstart = at('2025-01-06T20:00', 'UTC');
      const rule = new RRuleTemporal({freq, ...parts, rscale: 'HEBREW', tzid: 'Asia/Tokyo', dtstart});
      expect(first(rule, 2).map(String)).toEqual(expected);
    },
  );
});

describe('RSCALE calendar of the returned dates', () => {
  const calendars = (freq: Freq, parts: Partial<ManualParts>, calendar: string, rscale: string) => {
    const dtstart = at('2025-01-01T09:00').withCalendar(calendar);
    const rule = new RRuleTemporal({freq, ...parts, rscale, dtstart});
    const dates = [
      ...first(rule, 2),
      rule.next(at('2025-02-01T00:00'))!,
      rule.previous(at('2027-01-01T00:00'))!,
      ...rule.between(at('2025-02-01T00:00'), at('2025-02-20T00:00')),
    ];
    return [...new Set(dates.map((date) => date.calendarId))];
  };

  describe.each(['hebrew', 'islamic-civil', 'gregory', 'iso8601'])('DTSTART in %s', (calendar) => {
    test.each([
      ['YEARLY', {}, 'iso8601'],
      ['YEARLY', {byMonth: [5], byMonthDay: [3]}, 'iso8601'],
      ['MONTHLY', {}, 'iso8601'],
      ['MONTHLY', {byMonthDay: [3]}, 'iso8601'],
      ['WEEKLY', {}, 'iso8601'],
      ['WEEKLY', {byDay: ['MO']}, 'iso8601'],
      ['DAILY', {}, calendar],
      ['DAILY', {byDay: ['MO']}, calendar],
      ['DAILY', {byMonth: [5]}, calendar],
      ['DAILY', {byHour: [9, 17], bySetPos: [-1]}, calendar],
      ['DAILY', {byMonthDay: [3]}, 'iso8601'],
      ['DAILY', {byYearDay: [150]}, 'iso8601'],
      ['DAILY', {byWeekNo: [20]}, 'iso8601'],
      ['HOURLY', {}, calendar],
      ['HOURLY', {byDay: ['MO']}, calendar],
      ['HOURLY', {byMonthDay: [3]}, calendar],
      ['MINUTELY', {interval: 30}, calendar],
      ['SECONDLY', {interval: 1800}, calendar],
    ] as [Freq, Partial<ManualParts>, string][])('%s %j', (freq, parts, expected) => {
      expect(calendars(freq, parts, calendar, 'HEBREW')).toEqual([expected]);
      expect(calendars(freq, parts, calendar, 'ISLAMIC')).toEqual([expected]);
    });
  });

  test('DAILY keeps the calendar fields of DTSTART', () => {
    const dtstart = Temporal.ZonedDateTime.from('2025-01-01T09:00[UTC][u-ca=hebrew]');
    const [, second] = first(new RRuleTemporal({freq: 'DAILY', rscale: 'HEBREW', dtstart}), 2);
    expect([second!.year, second!.monthCode, second!.day]).toEqual([5785, 'M04', 2]);
  });
});

describe('SKIP and a BYYEARDAY that the year does not have (RFC 7529 section 4.1)', () => {
  // The civil Hijri years 1445 and 1447 have 355 days, 1446, 1448 and 1449 have 354.
  // 1446 begins on 2024-07-08, 1447 on 2025-06-27, 1448 on 2026-06-17 and 1449 on 2027-06-06.
  const dates = (rrule: string, count = 4, scale = 'ISLAMIC-CIVIL') =>
    first(parse(`RSCALE=${scale};FREQ=YEARLY;${rrule}`, '20240707T090000'), count).map(day);

  test.each([
    ['BACKWARD', 355, ['2024-07-07', '2025-06-26', '2026-06-16', '2027-06-05']],
    ['FORWARD', 355, ['2024-07-07', '2025-06-27', '2026-06-16', '2027-06-06']],
    ['BACKWARD', -355, ['2024-07-07', '2025-06-27', '2026-06-16', '2027-06-05']],
    ['FORWARD', -355, ['2024-07-08', '2025-06-27', '2026-06-17', '2027-06-06']],
    ['OMIT', 355, ['2024-07-07', '2026-06-16', '2029-05-14', '2032-04-11']],
  ])('SKIP=%s;BYYEARDAY=%i', (skip, yearDay, expected) => {
    expect(dates(`SKIP=${skip};BYYEARDAY=${yearDay}`)).toEqual(expected);
  });

  test('BYDAY limits the moved date', () => {
    const moved = dates('SKIP=BACKWARD;BYYEARDAY=355', 60);
    const limited = dates('SKIP=BACKWARD;BYYEARDAY=355;BYDAY=TH', 5);
    const thursdays = moved.filter((date) => Temporal.PlainDate.from(date!).dayOfWeek === 4);
    expect(limited).toEqual(thursdays.slice(0, 5));
    expect(limited[0]).toBe('2025-06-26');
  });

  test('a date that two years produce counts once', () => {
    const expected = ['2024-07-07', '2024-07-08', '2025-06-27', '2026-06-16', '2026-06-17', '2027-06-06'];
    const rrule = 'RSCALE=ISLAMIC-CIVIL;FREQ=YEARLY;SKIP=FORWARD;BYYEARDAY=1,355;COUNT=6';
    expect(parse(rrule, '20240707T090000').all().map(day)).toEqual(expected);
  });

  test('a date that one year produces twice has one BYSETPOS position', () => {
    expect(dates('SKIP=BACKWARD;BYYEARDAY=354,355;BYSETPOS=2', 3)).toEqual(['2024-07-07', '2026-06-16', '2029-05-14']);
  });

  test.each([
    'BYMONTH=12;BYYEARDAY=355',
    'BYMONTHDAY=29,30;BYYEARDAY=355',
    'BYWEEKNO=50,51,52,53;BYYEARDAY=355',
    'BYWEEKNO=51',
  ])('%s omits what the year does not have', (parts) => {
    const omitted = dates(`SKIP=OMIT;${parts}`, 3);
    expect(dates(`SKIP=BACKWARD;${parts}`, 3)).toEqual(omitted);
    expect(dates(`SKIP=FORWARD;${parts}`, 3)).toEqual(omitted);
  });

  test.each(['DAILY', 'HOURLY'])('%s: BYYEARDAY only limits', (freq) => {
    const limited = (skip: string) =>
      first(parse(`RSCALE=ISLAMIC-CIVIL;FREQ=${freq};SKIP=${skip};BYYEARDAY=355`, '20240801T090000'), 3).map(minute);
    expect(limited('OMIT')[0]).toContain('2026-06-16');
    expect(limited('BACKWARD')).toEqual(limited('OMIT'));
    expect(limited('FORWARD')).toEqual(limited('OMIT'));
  });

  test.each(['GREGORIAN', 'HEBREW', 'INDIAN', 'CHINESE'])('%s still omits the day', (scale) => {
    const omitted = dates('SKIP=OMIT;BYYEARDAY=1,366', 6, scale);
    expect(dates('SKIP=BACKWARD;BYYEARDAY=1,366', 6, scale)).toEqual(omitted);
    expect(dates('SKIP=FORWARD;BYYEARDAY=1,366', 6, scale)).toEqual(omitted);
  });
});

describe('RSCALE BYSETPOS at the last position that a period can have', () => {
  const week = 'MO,TU,WE,TH,FR,SA,SU';
  test.each([
    // Weeks and months of the greatest length
    ['RSCALE=ISLAMIC;FREQ=WEEKLY;BYDAY=TU,TH,FR', 3],
    ['RSCALE=COPTIC;FREQ=MONTHLY;BYDAY=MO', 5],
    ['RSCALE=COPTIC;FREQ=MONTHLY;SKIP=FORWARD;BYDAY=MO', 5],
    [`RSCALE=ISLAMIC;FREQ=MONTHLY;BYDAY=${week}`, 30],
    [`RSCALE=INDIAN;FREQ=MONTHLY;BYDAY=${week}`, 31],
    ['RSCALE=ISLAMIC;FREQ=MONTHLY;SKIP=BACKWARD;BYMONTHDAY=1,-30', 2],
    // 355 and 366 days, and the 385 of a Hebrew leap year that begins on a Monday
    [`RSCALE=ISLAMIC;FREQ=YEARLY;BYDAY=${week}`, 355],
    [`RSCALE=COPTIC;FREQ=YEARLY;BYDAY=${week}`, 366],
    [`RSCALE=HEBREW;FREQ=YEARLY;BYDAY=${week}`, 385],
    ['RSCALE=HEBREW;FREQ=YEARLY;BYDAY=MO', 55],
    // 13 months
    ['RSCALE=HEBREW;FREQ=YEARLY;BYMONTHDAY=1', 13],
    ['RSCALE=COPTIC;FREQ=YEARLY;SKIP=FORWARD;BYMONTHDAY=1', 13],
  ])('%s has position %i', (rrule, last) => {
    for (const [hours, size] of [
      ['', last],
      [';BYHOUR=0,9,23', 3 * last],
    ] as const) {
      if (size > 400) continue; // Runs into maxCandidateEvaluations
      const dates = (position: number, count: number) =>
        first(parse(`${rrule}${hours};BYSETPOS=${position}`), count).map(minute);
      // In a period of that size, position n is also -1, and -n is also 1.
      expect(dates(-1, 60)).toEqual(expect.arrayContaining(dates(size, 2)));
      expect(dates(1, 60)).toEqual(expect.arrayContaining(dates(-size, 2)));
      expect(() => dates(size + 1, 1)).toThrow('Maximum');
    }
  });

  test('the longest year is found with a low maxIterations too', () => {
    const rule = new RRuleTemporal({
      rruleString:
        'DTSTART:20250101T090000Z\nRRULE:RSCALE=HEBREW;FREQ=YEARLY;BYDAY=MO,TU,WE,TH,FR,SA,SU;BYSETPOS=385;COUNT=1',
      maxIterations: 100,
    });
    expect(rule.all().map(fields('hebrew'))).toEqual(['M12-29']);
  });

  test('dates of the independent review', () => {
    const month = parse(
      'RSCALE=COPTIC;FREQ=MONTHLY;SKIP=FORWARD;BYDAY=MO;BYSETPOS=5',
      '20050623T000000',
      'America/New_York',
    );
    expect(first(month, 2).map(day)).toEqual(['2005-09-05', '2005-10-10']);
    const weekly = parse(
      'RSCALE=COPTIC;FREQ=WEEKLY;BYDAY=FR,TU,TH;BYHOUR=0,23,9;BYSETPOS=14,8',
      '20100223T000000',
      'America/New_York',
    );
    expect(first(weekly, 2).map(minute)).toEqual(['2010-02-26T09:00', '2010-03-05T09:00']);
  });
});

describe('RSCALE years with a leap month', () => {
  // Hebrew 5787 has 385 days, Chinese 2025 has 384. Both have 55 Monday-based weeks.
  test.each([
    ['HEBREW', '20260912', 'BYYEARDAY=385', '2027-10-01'],
    ['HEBREW', '20260912', 'BYYEARDAY=-385', '2026-09-12'],
    ['HEBREW', '20260912', 'BYWEEKNO=55;BYDAY=MO', '2027-09-27'],
    ['HEBREW', '20260912', 'BYWEEKNO=-55;BYDAY=MO', '2026-09-14'],
    ['CHINESE', '20250129', 'BYYEARDAY=384', '2026-02-16'],
    ['CHINESE', '20250129', 'BYWEEKNO=55;BYDAY=MO', '2026-02-09'],
  ])('%s keeps %s with %s', (scale, start, filter, expected) => {
    const rule = parse(`RSCALE=${scale};FREQ=YEARLY;COUNT=1;${filter}`, `${start}T090000`, 'UTC');
    expect(rule.toString()).toContain(filter.split(';')[0]);
    const query = at(`${expected}T09:00`, 'UTC');
    expect(rule.all().map(day)).toEqual([expected]);
    expect(day(rule.next(query, true))).toBe(expected);
    expect(day(rule.previous(query, true))).toBe(expected);
    expect(rule.between(query, query, true).map(day)).toEqual([expected]);
  });

  test('keeps the existing limits on Gregorian day and week numbers', () => {
    const rule = parse('FREQ=YEARLY;BYYEARDAY=366,367;BYWEEKNO=53,54');
    expect(rule.options().byYearDay).toEqual([366]);
    expect(rule.options().byWeekNo).toEqual([53]);
  });
});

describe('RSCALE BYWEEKNO weeks that cross a new year', () => {
  // Such a week depends on the length of the year before or after.
  const between = (rrule: string, dtstart: string, from: string, to: string) =>
    parse(rrule, dtstart, 'America/New_York')
      .between(at(from, 'America/New_York'), at(to, 'America/New_York'))
      .map(day);

  test('week 1 has the fourth day of the week in the new year', () => {
    // 1 Tout 1725 is Thursday 2008-09-11, so the week of Monday 2008-09-08 has just four days in 1725.
    const rrule = 'RSCALE=COPTIC;FREQ=WEEKLY;BYWEEKNO=1;BYDAY=MO,SU';
    const dates = between(rrule, '20030101T090000', '2008-08-15T00:00', '2008-10-15T00:00');
    expect(dates).toEqual(['2008-09-08', '2008-09-14']);
  });

  test('before a leap year', () => {
    // 1 Tout 1727 is Saturday 2010-09-11, so that weekend is in the last week of 1726, its week 52.
    const rrule = 'RSCALE=COPTIC;FREQ=YEARLY;BYWEEKNO=52;BYDAY=SU,SA';
    const dates = between(rrule, '20050101T090000', '2010-08-15T00:00', '2010-10-15T00:00');
    expect(dates).toEqual(['2010-09-11', '2010-09-12']);
  });

  test('before a year of another length', () => {
    const rrule = 'RSCALE=HEBREW;FREQ=YEARLY;SKIP=BACKWARD;BYWEEKNO=-51,-1;BYDAY=WE';
    const dates = between(rrule, '20030909T090000', '2004-08-15T00:00', '2004-10-15T00:00');
    expect(dates).toEqual(['2004-09-08', '2004-10-13']);
  });
});

describe('RSCALE clock changes', () => {
  // Apia had no 30 December 2011, a Friday. Lord Howe's clocks go back by 30 minutes on 7 April 2024.
  test.each([
    ['FREQ=DAILY;COUNT=5', '20111228T090000', 'Pacific/Apia', '2012-01-02T09:00'],
    ['FREQ=WEEKLY;BYDAY=FR;COUNT=4', '20111216T090000', 'Pacific/Apia', '2012-01-13T09:00'],
    ['FREQ=HOURLY;BYMINUTE=0,30;COUNT=8', '20240407T001500', 'Australia/Lord_Howe', '2024-04-07T04:00'],
  ])('%s from %s %s', (rrule, dtstart, tz, last) => {
    const gregorian = parse(rrule, dtstart, tz).all();
    expect(minute(gregorian[gregorian.length - 1]!)).toBe(last);
    for (const scale of ['ISLAMIC', 'COPTIC']) {
      expect(parse(`RSCALE=${scale};${rrule}`, dtstart, tz).all().map(String)).toEqual(gregorian.map(String));
    }
  });
});

describe('RSCALE UNTIL', () => {
  test('includes a date that SKIP=BACKWARD moves to the day before its month', () => {
    const rule = parse(
      'RSCALE=ISLAMIC-CIVIL;FREQ=MONTHLY;SKIP=BACKWARD;BYMONTHDAY=-30;UNTIL=20250330T090000Z',
      '20250101T090000',
      'UTC',
    );
    expect(rule.all().map(day)).toEqual(['2025-01-01', '2025-01-30', '2025-03-01', '2025-03-30']);
  });

  test('is read in the time zone of DTSTART', () => {
    // 17:00Z on 2 March is 06:00 on 3 March in Auckland.
    const rule = parse('RSCALE=ISLAMIC;FREQ=DAILY;UNTIL=20250302T170000Z', '20250301T060000', 'Pacific/Auckland');
    expect(rule.all().map(day)).toEqual(['2025-03-01', '2025-03-02', '2025-03-03']);
  });
});

describe('RSCALE rules that never match', () => {
  const never = [
    'RSCALE=ISLAMIC;FREQ=YEARLY;BYDAY=MO;BYSETPOS=60',
    'RSCALE=HEBREW;FREQ=YEARLY;SKIP=FORWARD;BYDAY=MO;BYSETPOS=-90',
    'RSCALE=COPTIC;FREQ=YEARLY;BYMONTHDAY=31',
    'RSCALE=INDIAN;FREQ=MONTHLY;BYDAY=MO;BYSETPOS=6',
    'RSCALE=ISLAMIC;FREQ=WEEKLY;BYDAY=MO;BYSETPOS=3',
    'RSCALE=ISLAMIC;FREQ=YEARLY;BYYEARDAY=1,2,3;BYMONTHDAY=9',
    'RSCALE=ISLAMIC-CIVIL;FREQ=WEEKLY;BYWEEKNO=52;BYDAY=MO,TU,WE,TH,FR,SA,SU',
  ];

  test.each(never)('%s ends at maxIterations or at UNTIL', (rrule) => {
    const error = 'Maximum iterations (10000) exceeded in all()';
    expect(() => parse(rrule).next(at('2026-01-01T00:00'))).toThrow(error);
    expect(() => parse(rrule).all(() => true)).toThrow(error);
    expect(parse(`${rrule};UNTIL=20400101T000000Z`).all()).toEqual([]);
    expect(parse(`${rrule};UNTIL=20400101T000000Z`).next(at('2026-01-01T00:00'))).toBeNull();
  });

  test('maxIterations allows as many periods as it says', () => {
    // 1 Muharram 1449, the start of the fourth year, is 2027-06-06. SKIP=BACKWARD could reach the day before it.
    const rule = (until: string) =>
      new RRuleTemporal({
        rruleString: `DTSTART:20250101T090000Z\nRRULE:RSCALE=ISLAMIC;FREQ=YEARLY;BYDAY=MO;BYSETPOS=60;UNTIL=${until}T120000Z`,
        maxIterations: 3,
      });
    expect(rule('20270604').all()).toEqual([]);
    expect(() => rule('20270605').all()).toThrow('Maximum iterations (3) exceeded in all()');
  });

  test('DAILY counts only the dates it stops at', () => {
    expect(parse('RSCALE=ISLAMIC;FREQ=DAILY;BYMONTHDAY=31;UNTIL=20600101T000000Z').all()).toEqual([]);
    expect(first(parse('RSCALE=ISLAMIC;FREQ=DAILY;INTERVAL=7;BYDAY=TU'), 1)).toEqual([]);
    // The next leap month 1 is in 2262, further than 30 years of the search.
    const rule = new RRuleTemporal({
      rruleString: 'DTSTART:20250101T090000Z\nRRULE:RSCALE=CHINESE;FREQ=DAILY;BYMONTH=1L',
      maxIterations: 30,
    });
    expect(() => rule.next(at('2026-01-01T00:00'))).toThrow('Maximum iterations (30) exceeded in all()');
  });

  test.each(['ISLAMIC', 'ISLAMIC-CIVIL', 'COPTIC', 'HEBREW'])('%s ends with the range of Temporal', (rscale) => {
    // The last day is +275760-09-13, so the last year has only some of its months.
    const dtstart = Temporal.ZonedDateTime.from('+275755-01-01T09:00[UTC]');
    const monthly = first(new RRuleTemporal({freq: 'MONTHLY', rscale, byMonthDay: [1], dtstart}), 60);
    const yearly = new RRuleTemporal({freq: 'YEARLY', rscale, byMonthDay: [1], dtstart}).all(() => true);
    expect(yearly.slice(0, 60).map(day)).toEqual(monthly.map(day));
    expect(yearly[yearly.length - 1]!.year).toBe(275760);
    expect(yearly[yearly.length - 1]!.month).toBeGreaterThan(7);
  });

  test('BYSETPOS does not count in a year that is partly past the range of Temporal', () => {
    const dtstart = Temporal.ZonedDateTime.from('+275757-01-01T09:00[UTC]');
    const rule = new RRuleTemporal({
      freq: 'YEARLY',
      rscale: 'ISLAMIC',
      byMonth: [1, 12],
      byMonthDay: [1],
      bySetPos: [-1],
      dtstart,
    });
    // Month 1 of the last year is +275760-04-26, and its month 12 is out of range.
    expect(rule.all(() => true).map(day)).toEqual(['+275757-04-30', '+275758-04-19', '+275759-04-08', '+275760-03-28']);
  });

  test('SKIP=BACKWARD does not move a month that is past the range of Temporal', () => {
    const dtstart = Temporal.ZonedDateTime.from('+275757-01-01T09:00[UTC]');
    const dates = (byMonth: number | string) =>
      new RRuleTemporal({
        freq: 'YEARLY',
        rscale: 'ISLAMIC-CIVIL',
        skip: 'BACKWARD',
        byMonth: [byMonth],
        byMonthDay: [1],
        dtstart,
      })
        .all(() => true)
        .map(day);
    expect(dates(12)).toEqual(['+275757-04-30', '+275758-04-19', '+275759-04-08', '+275760-03-28']);
    expect(dates('12L')).toEqual(dates(12));
    // Month 3 of the last year is there, so a leap month 3 still moves to it.
    expect(dates('3L')).toEqual(dates(3));
    expect(dates(3)).toHaveLength(4);
  });

  test('a rule whose search leaves the range of Temporal ends without an error', () => {
    expect(first(parse('RSCALE=ISLAMIC;FREQ=YEARLY;INTERVAL=1000;BYDAY=MO;BYSETPOS=60'), 1)).toEqual([]);
  });

  test.each([1, -1])('maxCandidateEvaluations counts the candidates that BYSETPOS=%i00 misses', (sign) => {
    // Each year has 50 or 51 Mondays, so the limit is passed in the second year.
    const rule = new RRuleTemporal({
      rruleString: `DTSTART:20250101T090000Z\nRRULE:RSCALE=ISLAMIC;FREQ=YEARLY;BYDAY=MO;BYSETPOS=${sign * 100}`,
      maxCandidateEvaluations: 60,
    });
    expect(() => rule.next(at('2026-01-01T00:00'))).toThrow('Maximum candidate evaluations (60) exceeded');
  });

  test('BYSETPOS can reach the weeks of a month that SKIP brings in from the next year', () => {
    // A leap month 12 that the year does not have is month 1 of the next year with SKIP=FORWARD.
    const months = Array.from({length: 12}, (_, index) => `${index + 1},${index + 1}L`).join(',');
    const rule = parse(
      `RSCALE=CHINESE;FREQ=YEARLY;SKIP=FORWARD;BYMONTH=${months};BYDAY=MO;BYSETPOS=59`,
      '20200101T090000',
    );
    expect(first(rule, 3).map(day)).toEqual(['2021-03-08', '2024-03-04', '2026-03-16']);
  });
});

describe('RSCALE dates that SKIP=FORWARD moves out of the period before DTSTART', () => {
  test('COUNT includes a DTSTART that was moved to its date', () => {
    // Sha'ban 1446 has 29 days, so its day 30 is 1 Ramadan, 2025-03-01.
    const rrule = 'RSCALE=ISLAMIC;FREQ=MONTHLY;SKIP=FORWARD;BYMONTHDAY=30;COUNT=3';
    const expected = ['2025-03-01', '2025-03-30', '2025-04-28'];
    for (const includeDtstart of [false, true]) {
      const rule = new RRuleTemporal({
        rruleString: `DTSTART;TZID=Africa/Cairo:20250301T090000\nRRULE:${rrule}`,
        includeDtstart,
      });
      expect(rule.all().map(day)).toEqual(expected);
      expect(rule.between(at('2025-03-01T00:00'), at('2026-01-01T00:00')).map(day)).toEqual(expected);
      expect(day(rule.next(at('2025-01-01T00:00')))).toBe('2025-03-01');
      expect(day(rule.previous(at('2025-03-02T00:00')))).toBe('2025-03-01');
      expect(day(rule.previous(at('2026-01-01T00:00')))).toBe('2025-04-28');
      expect(rule.next(at('2025-04-28T09:00'))).toBeNull();
      expect(rule.matches(at('2025-03-01T09:00'))).toBe(true);
    }
  });

  test('INTERVAL above 1 keeps the phase of DTSTART', () => {
    const rule = parse('RSCALE=ISLAMIC-CIVIL;FREQ=MONTHLY;INTERVAL=2;SKIP=FORWARD;BYMONTHDAY=30', '20250301T090000');
    expect(first(rule, 3).map(fields('islamic-civil'))).toEqual(['M09-30', 'M11-30', 'M01-30']);
  });

  test.each([
    ['HEBREW', 'BYMONTHDAY=30'],
    ['CHINESE', 'BYMONTHDAY=30'],
    ['INDIAN', 'BYMONTHDAY=31'],
    ['ISLAMIC', 'BYMONTHDAY=30,10'],
    ['ISLAMIC', 'BYMONTHDAY=10,20,30;BYHOUR=9,17;BYSETPOS=1,-1'],
    ['COPTIC', 'BYMONTHDAY=6,20'],
    ['COPTIC', 'BYMONTHDAY=6,20;BYSETPOS=-1'],
  ])('%s %s gives the same dates from any DTSTART', (scale, parts) => {
    for (const freq of ['MONTHLY', 'YEARLY']) {
      // An occurrence does not depend on DTSTART when INTERVAL is 1 and the rule names its days.
      const rrule = `RSCALE=${scale};FREQ=${freq};SKIP=FORWARD;${parts}`;
      const dates = first(parse(rrule, '20200101T090000'), 60);
      for (let index = 1; index < 50; index++) {
        const dtstart = dates[index]!.toPlainDateTime().toString({smallestUnit: 'second'}).replace(/[-:]/g, '');
        const rule = parse(rrule, dtstart);
        expect(first(rule, 3).map(String)).toEqual(dates.slice(index, index + 3).map(String));
        expect(String(rule.next(dates[index]!, true))).toBe(String(dates[index]));
        expect(String(rule.previous(dates[index + 1]!))).toBe(String(dates[index]));
      }
    }
  });
});

describe('RSCALE sub-daily rules', () => {
  const zones = {
    'America/New_York': ['20250308T200000', '20251101T200000'],
    'Africa/Cairo': ['20250424T200000', '20251030T200000'],
    'Australia/Lord_Howe': ['20250405T200000', '20251004T200000'],
  };

  test.each([
    'FREQ=HOURLY',
    'FREQ=HOURLY;INTERVAL=5',
    'FREQ=HOURLY;BYHOUR=1,2,3',
    'FREQ=HOURLY;BYMINUTE=0,20,40',
    'FREQ=HOURLY;BYMINUTE=10,50;BYSECOND=5,15;BYSETPOS=2,-1',
    'FREQ=MINUTELY;INTERVAL=25',
    'FREQ=MINUTELY;INTERVAL=7;BYHOUR=1,2',
    'FREQ=MINUTELY;INTERVAL=30;BYSECOND=10,20,30;BYSETPOS=-1',
    'FREQ=SECONDLY;INTERVAL=600',
    'FREQ=SECONDLY;INTERVAL=45;BYMINUTE=0,30',
  ])('%s matches the Gregorian rule across DST changes', (rrule) => {
    for (const [tz, starts] of Object.entries(zones)) {
      for (const dtstart of starts) {
        const gregorian = first(parse(rrule, dtstart, tz), 150);
        for (const scale of ['ISLAMIC', 'COPTIC', 'HEBREW', 'CHINESE', 'INDIAN']) {
          expect(first(parse(`RSCALE=${scale};${rrule}`, dtstart, tz), 150).map(String)).toEqual(gregorian.map(String));
        }
        // A date limit keeps the occurrences of the matching days, and no others.
        const calendar = fields('islamic-umalqura');
        const monthDay = calendar(gregorian[100]!).split('-')[1]!;
        const limited = parse(`RSCALE=ISLAMIC;${rrule};BYMONTHDAY=${monthDay}`, dtstart, tz);
        const inWindow = limited.between(gregorian[0]!, gregorian[149]!, true).map(String);
        expect(inWindow).toEqual(gregorian.filter((date) => calendar(date).endsWith(`-${monthDay}`)).map(String));
      }
    }
  });

  test('every hour of a matching day is an occurrence', () => {
    const rule = parse('RSCALE=ISLAMIC;FREQ=HOURLY;BYMONTH=9;BYMONTHDAY=1');
    const got = rule.between(at('2025-02-01T00:00'), at('2025-04-01T00:00'));
    expect(got).toHaveLength(24);
    expect([minute(got[0]!), minute(got[23]!)]).toEqual(['2025-03-01T00:00', '2025-03-01T23:00']);
  });
});

describe('RSCALE queries far from DTSTART', () => {
  test.each([
    'RSCALE=ISLAMIC;FREQ=DAILY;INTERVAL=3;BYMONTH=9',
    'RSCALE=HEBREW;FREQ=DAILY;INTERVAL=5',
    'RSCALE=CHINESE;FREQ=MONTHLY;INTERVAL=5;BYMONTHDAY=-1',
    'RSCALE=HEBREW;FREQ=MONTHLY;INTERVAL=7;SKIP=FORWARD;BYMONTHDAY=30',
    'RSCALE=INDIAN;FREQ=WEEKLY;INTERVAL=3;BYMONTH=2',
    'RSCALE=COPTIC;FREQ=YEARLY;INTERVAL=4;SKIP=BACKWARD;BYMONTH=13;BYMONTHDAY=6',
    'RSCALE=ISLAMIC;FREQ=HOURLY;INTERVAL=37;BYMONTH=9',
  ])('%s keeps its INTERVAL phase', (rrule) => {
    const [from, to] = [at('2085-01-01T00:00'), at('2093-01-01T00:00')];
    // A high COUNT makes the engine generate from DTSTART.
    const options = {
      rruleString: `DTSTART;TZID=Africa/Cairo:19700101T090000\nRRULE:${rrule};COUNT=1000000`,
      maxIterations: 1_000_000,
    };
    const expected = new RRuleTemporal(options).between(from, to).map(String);
    const rule = parse(rrule, '19700101T090000');
    expect(expected.length).toBeGreaterThan(1);
    expect(rule.between(from, to).map(String)).toEqual(expected);
    expect(String(rule.next(from))).toBe(expected[0]);
    expect(String(rule.previous(to))).toBe(expected[expected.length - 1]);
    expect(rule.occursOn(Temporal.PlainDate.from(expected[1]!.slice(0, 10)))).toBe(true);
  });

  test('dense sub-daily rules do not run into maxIterations', () => {
    const rule = parse('RSCALE=ISLAMIC;FREQ=MINUTELY;BYMONTH=9', '19000101T000000');
    expect(day(rule.next(at('2030-03-01T00:00')))).toBe('2030-12-26');
    const last = rule.previous(at('2025-12-01T00:00'));
    expect(minute(last)).toBe('2025-03-29T23:59');
  });

  test('previous() after the end of the rule', () => {
    const rrule = 'RSCALE=ISLAMIC;FREQ=MONTHLY;BYMONTHDAY=1';
    expect(day(parse(`${rrule};UNTIL=20250601T000000Z`).previous(at('2026-01-01T00:00')))).toBe('2025-05-28');
    const counted = new RRuleTemporal({
      rruleString: `DTSTART;TZID=Africa/Cairo:20250101T090000\nRRULE:${rrule};COUNT=5`,
      strict: true,
    });
    expect(day(counted.previous(at('2026-01-01T00:00')))).toBe(day(counted.all()[4]!));
  });

  test('dense sub-daily rules with an EXDATE start at the query too', () => {
    const rule = new RRuleTemporal({
      rruleString: [
        'DTSTART;TZID=UTC:20000101T000000',
        'RRULE:RSCALE=ISLAMIC;FREQ=MINUTELY;BYMONTH=9',
        'EXDATE;TZID=UTC:20000102T000000',
      ].join('\n'),
    });
    expect(minute(rule.next(at('2025-02-01T00:00', 'UTC')))).toBe('2025-03-01T00:00');
  });

  test('sparse BYMONTH with COUNT skips the months between', () => {
    const got = parse('RSCALE=ISLAMIC;FREQ=DAILY;BYMONTH=9;BYMONTHDAY=1;COUNT=40').all();
    expect(got).toHaveLength(40);
    expect(day(got[39]!)).toBe(day(first(parse('RSCALE=ISLAMIC;FREQ=YEARLY;BYMONTH=9;BYMONTHDAY=1'), 40)[39]!));
  });

  test('previous() and next() with RDATE, EXDATE and includeDtstart', () => {
    const rule = new RRuleTemporal({
      rruleString: [
        'DTSTART;TZID=UTC:20250101T090000',
        'RRULE:RSCALE=ISLAMIC;FREQ=YEARLY;BYMONTH=9;BYMONTHDAY=1',
        'RDATE;TZID=UTC:20271001T090000',
        'EXDATE;TZID=UTC:20260218T090000',
      ].join('\n'),
      includeDtstart: true,
    });
    const all = ['2025-01-01', '2025-03-01', '2027-02-08', '2027-10-01', '2028-01-28'];
    expect(first(rule, 5).map(day)).toEqual(all);
    for (let index = 1; index < all.length; index++) {
      expect(day(rule.next(at(`${all[index - 1]}T09:00`, 'UTC')))).toBe(all[index]);
      expect(day(rule.previous(at(`${all[index]}T09:00`, 'UTC')))).toBe(all[index - 1]);
    }
    expect(rule.previous(at('2025-01-01T09:00', 'UTC'))).toBeNull();
  });
});

describe('RSCALE boundaries', () => {
  test('includeDtstart adds a DTSTART that matches only in the Gregorian calendar', () => {
    const rule = new RRuleTemporal({
      rruleString: 'DTSTART:20250901T090000Z\nRRULE:RSCALE=ISLAMIC;FREQ=YEARLY;BYMONTH=9;BYMONTHDAY=1;COUNT=2',
      includeDtstart: true,
    });
    expect(rule.all().map(day)).toEqual(['2025-09-01', '2026-02-18']);
  });

  test('includeDtstart does not add a DTSTART that matches only in the RSCALE calendar', () => {
    const rule = new RRuleTemporal({
      freq: 'YEARLY',
      rscale: 'ISLAMIC',
      byMonth: [9],
      byMonthDay: [1],
      count: 2,
      dtstart: at('2025-03-01T09:00', 'UTC').withCalendar('gregory'),
      includeDtstart: true,
    });
    // The rule generates it, as an ISO date.
    expect(rule.all().map(String)).toEqual(['2025-03-01T09:00:00+00:00[UTC]', '2026-02-18T09:00:00+00:00[UTC]']);
  });

  test('day 1 belongs to its own month when BYMONTH limits BYYEARDAY', () => {
    // Day 31 of a Coptic year is day 1 of month 2.
    const rule = (month: number) => parse(`RSCALE=COPTIC;FREQ=YEARLY;BYYEARDAY=31;BYMONTH=${month};COUNT=2`);
    expect(rule(2).all().map(fields('coptic'))).toEqual(['M02-1', 'M02-1']);
    expect(rule(2).all().map(day)).toEqual(['2025-10-11', '2026-10-11']);
  });

  test('BYDAY=5MO skips a month that has four Mondays', () => {
    const calendar = fields('islamic-civil');
    const dates = first(parse('RSCALE=ISLAMIC-CIVIL;FREQ=MONTHLY;BYDAY=5MO'), 24);
    // The fifth Monday is on day 29 or 30.
    expect(dates.map(calendar).every((value) => /-(29|30)$/.test(value))).toBe(true);
  });

  test('a query more than maxIterations periods after DTSTART starts near the query', () => {
    const rule = parse('RSCALE=HEBREW;FREQ=DAILY', '19000101T090000', 'UTC');
    expect(minute(rule.next(at('2025-01-01T12:00', 'UTC')))).toBe('2025-01-02T09:00');
  });

  test('BYSETPOS dates that SKIP=BACKWARD moves to the end of the month before stay in order', () => {
    const rule = parse(
      'RSCALE=ISLAMIC-CIVIL;FREQ=MONTHLY;SKIP=BACKWARD;BYMONTHDAY=-30,-1;BYHOUR=9,17;BYSETPOS=1,-1',
      '20250727T090000',
      'UTC',
    );
    const dates = first(rule, 40).map(String);
    expect(dates).toEqual([...new Set(dates)].sort());
    // Months 2 and 4 have 29 days, so their day -30 is the last day of the month before.
    expect(dates.slice(0, 6).map((date) => date.slice(0, 16))).toEqual([
      '2025-08-24T17:00',
      '2025-08-25T09:00',
      '2025-09-23T09:00',
      '2025-09-23T17:00',
      '2025-10-22T17:00',
      '2025-10-23T09:00',
    ]);
  });
});
