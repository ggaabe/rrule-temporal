import {Temporal} from '../src/temporal-impl';
import {RRuleTemporal} from '../src';

describe('RFC 7529 RSCALE/SKIP (Gregorian)', () => {
  const tz = 'UTC';

  test('parses SKIP before RSCALE when provided later in rule', () => {
    expect(() => {
      const rule = new RRuleTemporal({
        rruleString: `DTSTART;TZID=${tz}:20250131T080000
RRULE:SKIP=BACKWARD;RSCALE=GREGORIAN;FREQ=MONTHLY;COUNT=3`,
      });
      rule.all();
    }).not.toThrow();
  });

  test('YEARLY Feb 29 with SKIP=OMIT (leap years only)', () => {
    const rule = new RRuleTemporal({
      rruleString: `DTSTART;TZID=${tz}:20160229T000000\nRRULE:RSCALE=GREGORIAN;SKIP=OMIT;FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;COUNT=6`,
    });
    const out = rule.all();
    const got = out.map((z) => z.toString({smallestUnit: 'second'}));
    const expYears = [2016, 2020, 2024, 2028, 2032, 2036];
    const exp = expYears.map((y) => Temporal.ZonedDateTime.from({year: y, month: 2, day: 29, timeZone: tz}).toString({smallestUnit: 'second'}));
    expect(got).toEqual(exp);
  });

  test('YEARLY Feb 29 with SKIP=BACKWARD (Feb 28 in non-leap years)', () => {
    const rule = new RRuleTemporal({
      rruleString: `DTSTART;TZID=${tz}:20160229T000000\nRRULE:RSCALE=GREGORIAN;SKIP=BACKWARD;FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;COUNT=6`,
    });
    const out = rule.all();
    const got = out.map((z) => z.toString({smallestUnit: 'second'}));
    const expDates = [
      [2016, 2, 29],
      [2017, 2, 28],
      [2018, 2, 28],
      [2019, 2, 28],
      [2020, 2, 29],
      [2021, 2, 28],
    ];
    const exp = expDates.map(([y, m, d]) => Temporal.ZonedDateTime.from({year: y, month: m, day: d, timeZone: tz}).toString({smallestUnit: 'second'}));
    expect(got).toEqual(exp);
  });

  test('YEARLY Feb 29 with SKIP=FORWARD (Mar 1 in non-leap years)', () => {
    const rule = new RRuleTemporal({
      rruleString: `DTSTART;TZID=${tz}:20160229T000000\nRRULE:RSCALE=GREGORIAN;SKIP=FORWARD;FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;COUNT=6`,
    });
    const out = rule.all();
    const got = out.map((z) => z.toString({smallestUnit: 'second'}));
    const expDates = [
      [2016, 2, 29],
      [2017, 3, 1],
      [2018, 3, 1],
      [2019, 3, 1],
      [2020, 2, 29],
      [2021, 3, 1],
    ];
    const exp = expDates.map(([y, m, d]) => Temporal.ZonedDateTime.from({year: y, month: m, day: d, timeZone: tz}).toString({smallestUnit: 'second'}));
    expect(got).toEqual(exp);
  });

  test('MONTHLY Jan 31 with SKIP=OMIT (skip short months)', () => {
    const rule = new RRuleTemporal({
      rruleString: `DTSTART;TZID=${tz}:20250131T080000\nRRULE:RSCALE=GREGORIAN;SKIP=OMIT;FREQ=MONTHLY;COUNT=6`,
    });
    const out = rule.all();
    const got = out.map((z) => z.toString({smallestUnit: 'second'}));
    const expDates = [
      [2025, 1, 31],
      [2025, 3, 31],
      [2025, 5, 31],
      [2025, 7, 31],
      [2025, 8, 31],
      [2025, 10, 31],
    ];
    const exp = expDates.map(([y, m, d]) => Temporal.ZonedDateTime.from({year: y, month: m, day: d, hour: 8, timeZone: tz}).toString({smallestUnit: 'second'}));
    expect(got).toEqual(exp);
  });

  test('MONTHLY Jan 31 with SKIP=BACKWARD (clamp to month end)', () => {
    const rule = new RRuleTemporal({
      rruleString: `DTSTART;TZID=${tz}:20250131T080000\nRRULE:RSCALE=GREGORIAN;SKIP=BACKWARD;FREQ=MONTHLY;COUNT=6`,
    });
    const out = rule.all();
    const got = out.map((z) => z.toString({smallestUnit: 'second'}));
    const expDates = [
      [2025, 1, 31],
      [2025, 2, 28],
      [2025, 3, 31],
      [2025, 4, 30],
      [2025, 5, 31],
      [2025, 6, 30],
    ];
    const exp = expDates.map(([y, m, d]) => Temporal.ZonedDateTime.from({year: y, month: m, day: d, hour: 8, timeZone: tz}).toString({smallestUnit: 'second'}));
    expect(got).toEqual(exp);
  });

  test('MONTHLY Jan 31 with SKIP=FORWARD (first of next month)', () => {
    const rule = new RRuleTemporal({
      rruleString: `DTSTART;TZID=${tz}:20250131T080000\nRRULE:RSCALE=GREGORIAN;SKIP=FORWARD;FREQ=MONTHLY;COUNT=6`,
    });
    const out = rule.all();
    const got = out.map((z) => z.toString({smallestUnit: 'second'}));
    const expDates = [
      [2025, 1, 31],
      [2025, 3, 1],
      [2025, 3, 31],
      [2025, 5, 1],
      [2025, 5, 31],
      [2025, 7, 1],
    ];
    const exp = expDates.map(([y, m, d]) => Temporal.ZonedDateTime.from({year: y, month: m, day: d, hour: 8, timeZone: tz}).toString({smallestUnit: 'second'}));
    expect(got).toEqual(exp);
  });

  test('RSCALE and SKIP are serialized in RRULE', () => {
    const rruleString = `DTSTART;TZID=${tz}:20250131T080000\nRRULE:RSCALE=GREGORIAN;SKIP=BACKWARD;FREQ=MONTHLY;COUNT=2`;
    const rule = new RRuleTemporal({rruleString});
    const out = rule.toString();
    expect(out).toContain('RSCALE=GREGORIAN');
    expect(out).toContain('SKIP=BACKWARD');
  });
});

describe('RFC 7529 §4.1 — SKIP after BYMONTHDAY (#170)', () => {
  function gregorian(parts: string, start = '20260101T090000Z') {
    return new RRuleTemporal({rruleString: `DTSTART:${start}\nRRULE:RSCALE=GREGORIAN;${parts}`});
  }

  function dates(parts: string, start?: string) {
    return gregorian(parts, start)
      .all()
      .map((date) => date.toPlainDate().toString());
  }

  test.each(['MONTHLY', 'YEARLY'])('%s still omits invalid days by default and with SKIP=OMIT', (freq) => {
    const parts = `FREQ=${freq};BYMONTH=2,4;BYMONTHDAY=31,15,-31;COUNT=2`;
    expect(dates(parts)).toEqual(['2026-02-15', '2026-04-15']);
    expect(dates(`${parts};SKIP=OMIT`)).toEqual(dates(parts));
  });

  test('MONTHLY adjusts an explicit day in each source month', () => {
    expect(dates('FREQ=MONTHLY;BYMONTHDAY=31;SKIP=BACKWARD;COUNT=6')).toEqual([
      '2026-01-31',
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
      '2026-05-31',
      '2026-06-30',
    ]);
    expect(dates('FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=30;SKIP=FORWARD;COUNT=3')).toEqual([
      '2026-03-01',
      '2027-03-01',
      '2028-03-01',
    ]);
  });

  test('YEARLY keeps valid days alongside adjusted days and merges collisions', () => {
    expect(dates('FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=31,15;SKIP=BACKWARD;UNTIL=20271231T235959Z')).toEqual([
      '2026-04-15',
      '2026-04-30',
      '2027-04-15',
      '2027-04-30',
    ]);
    expect(dates('FREQ=YEARLY;BYMONTH=2,4;BYMONTHDAY=-1,30;SKIP=FORWARD;UNTIL=20271231T235959Z')).toEqual([
      '2026-02-28',
      '2026-03-01',
      '2026-04-30',
      '2027-02-28',
      '2027-03-01',
      '2027-04-30',
    ]);
  });

  test.each(['31,15', '15,31'])('BYDAY filters every adjusted date for BYMONTHDAY=%s', (days) => {
    expect(dates(`FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=${days};BYDAY=TH;SKIP=BACKWARD;UNTIL=20291231T235959Z`)).toEqual([
      '2026-04-30',
      '2027-04-15',
    ]);
  });

  test.each(['MONTHLY', 'YEARLY'])('%s resolves a negative day before the start of the month', (freq) => {
    const parts = `FREQ=${freq};BYMONTH=4;BYMONTHDAY=-31;COUNT=2`;
    expect(dates(`${parts};SKIP=FORWARD`)).toEqual(['2026-04-01', '2027-04-01']);
    expect(dates(`${parts};SKIP=BACKWARD`)).toEqual(['2026-03-31', '2027-03-31']);
  });

  test('ordinal BYDAY counts the adjusted date in its month or year', () => {
    expect(dates('FREQ=MONTHLY;BYMONTHDAY=30;BYDAY=1SU;SKIP=FORWARD;UNTIL=20271231T235959Z')).toEqual(['2026-03-01']);
    expect(dates('FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=31;BYDAY=-1TH;SKIP=BACKWARD;UNTIL=20271231T235959Z')).toEqual([
      '2026-04-30',
    ]);
    expect(
      dates('FREQ=YEARLY;BYMONTHDAY=29;BYDAY=9SA;SKIP=BACKWARD;UNTIL=20301231T235959Z', '20200229T090000Z'),
    ).toEqual(['2020-02-29', '2026-02-28']);
    // The ninth Saturday can never be a 31st, but it can be February's last day.
    expect(dates('FREQ=YEARLY;BYMONTHDAY=31;BYDAY=9SA;SKIP=BACKWARD;COUNT=1')).toEqual(['2026-02-28']);
  });

  test('BYSETPOS ranks distinct dates after SKIP, before clipping to the query window', () => {
    const rule = gregorian(
      'FREQ=YEARLY;BYMONTH=2,4;BYMONTHDAY=30,31,-1;SKIP=FORWARD;BYSETPOS=3;UNTIL=20271231T235959Z',
    );
    expect(rule.all().map((date) => date.toPlainDate().toString())).toEqual(['2026-04-30', '2027-04-30']);
    const april = Temporal.ZonedDateTime.from('2026-04-30T09:00[UTC]');
    expect(rule.between(april, april, true).map(String)).toEqual([String(april)]);
  });

  test.each([
    ['FORWARD', '1,31', '20260201', '2026-02-01', '2026-03-01'],
    ['BACKWARD', '-31,-1', '20260101', '2026-01-01', '2026-01-31'],
  ])('MONTHLY SKIP=%s merges times selected on the same date before COUNT', (skip, days, start, first, shared) => {
    const rule = gregorian(
      `FREQ=MONTHLY;BYMONTHDAY=${days};SKIP=${skip};BYHOUR=9,15;BYSETPOS=1,-1;COUNT=2`,
      `${start}T090000Z`,
    );
    // The earlier source month selects 15:00, the later one selects 09:00.
    const expected = [first, shared].map((date) => `${date}T09:00:00`);
    expect(rule.all().map((date) => date.toPlainDateTime().toString())).toEqual(expected);
    const seen: string[] = [];
    rule.with({count: 3}).all((date) => {
      seen.push(date.toPlainDateTime().toString());
      return true;
    });
    expect(seen).toEqual([...expected, `${shared}T15:00:00`]);
    const next = rule.next(new Date(`${first}T09:00Z`));
    expect(next?.toPlainDateTime().toString()).toBe(expected[1]);
  });

  test('the next source month can move a date back onto UNTIL or the end of a query', () => {
    const rule = gregorian('FREQ=MONTHLY;BYMONTH=4;BYMONTHDAY=-31;SKIP=BACKWARD;UNTIL=20260331T090000Z');
    const end = Temporal.ZonedDateTime.from('2026-03-31T09:00[UTC]');
    expect(rule.all().map(String)).toEqual([String(end)]);
    expect(rule.with({until: undefined}).between(end, end, true).map(String)).toEqual([String(end)]);
    expect(rule.next(end, true)?.toString()).toBe(String(end));
    expect(rule.previous(end, true)?.toString()).toBe(String(end));
  });

  test('a moved date still omits nonexistent local times before BYSETPOS', () => {
    const rule = new RRuleTemporal({
      dtstart: Temporal.ZonedDateTime.from('2024-01-01T01:30[Europe/London]'),
      freq: 'MONTHLY',
      rscale: 'GREGORIAN',
      byMonth: [4],
      byMonthDay: [-31],
      skip: 'BACKWARD',
      byHour: [1, 2],
      bySetPos: [1],
      count: 2,
    });
    expect(rule.all().map(String)).toEqual([
      '2024-03-31T02:30:00+01:00[Europe/London]',
      '2025-03-31T01:30:00+01:00[Europe/London]',
    ]);
  });
});
