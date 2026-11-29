import {RRuleTemporal} from '../src';
import {Temporal} from '../src/temporal-impl';

function dates(rruleString: string): string[] {
  return new RRuleTemporal({rruleString}).all().map((date) => date.toPlainDate().toString());
}

describe('YEARLY rules with BYYEARDAY or an ordinal BYDAY', () => {
  test('BYDAY limits BYYEARDAY', () => {
    // Day -2 of the year is Dec 30, and it is a Thursday only in some years.
    expect(dates('DTSTART:20271230T090000Z\nRRULE:FREQ=YEARLY;BYYEARDAY=-2;BYDAY=TH;COUNT=4')).toEqual([
      '2027-12-30',
      '2032-12-30',
      '2038-12-30',
      '2049-12-30',
    ]);

    // Day 366 only exists in leap years and has to be a Sunday as well.
    expect(dates('DTSTART:20281231T090000Z\nRRULE:FREQ=YEARLY;BYYEARDAY=366;BYDAY=SU;COUNT=3')).toEqual([
      '2028-12-31',
      '2056-12-31',
      '2084-12-31',
    ]);

    expect(
      dates('DTSTART:20250106T090000Z\nRRULE:FREQ=YEARLY;INTERVAL=2;BYYEARDAY=1,2,3,4,5,6,7;BYDAY=MO;COUNT=5'),
    ).toEqual(['2025-01-06', '2027-01-04', '2029-01-01', '2031-01-06', '2033-01-03']);
  });

  test('BYMONTHDAY limits BYYEARDAY', () => {
    // Day 60 is Mar 1 only in a common year (Feb 29 in a leap year).
    expect(dates('DTSTART:20230101T090000Z\nRRULE:FREQ=YEARLY;BYYEARDAY=1,60,100,200;BYMONTHDAY=1;COUNT=6')).toEqual([
      '2023-01-01',
      '2023-03-01',
      '2024-01-01',
      '2025-01-01',
      '2025-03-01',
      '2026-01-01',
    ]);
  });

  test('BYMONTHDAY limits an ordinal BYDAY counted over the year', () => {
    expect(dates('DTSTART:20241229T090000Z\nRRULE:FREQ=YEARLY;BYMONTHDAY=-3,-2;BYDAY=-1SU;COUNT=5')).toEqual([
      '2024-12-29',
      '2029-12-30',
      '2030-12-29',
      '2035-12-30',
      '2040-12-30',
    ]);
  });

  test('BYYEARDAY and an ordinal BYDAY have to agree instead of adding up', () => {
    // Dec 31 is the last Sunday of the year only when it is a Sunday.
    expect(dates('DTSTART:20281231T123700Z\nRRULE:FREQ=YEARLY;BYYEARDAY=366;BYDAY=-2WE,3SA,-1SU;COUNT=4')).toEqual([
      '2028-12-31',
      '2056-12-31',
      '2084-12-31',
      '2124-12-31',
    ]);
  });

  test('a weekday without an ordinal keeps meaning every such day next to an ordinal one', () => {
    expect(dates('DTSTART:20250101T090000Z\nRRULE:FREQ=YEARLY;BYDAY=MO,2TU;COUNT=5')).toEqual([
      '2025-01-06',
      '2025-01-13',
      '2025-01-14',
      '2025-01-20',
      '2025-01-27',
    ]);

    // Mondays on the 5th last day of a month, and the last Friday of the year when it is one
    expect(dates('DTSTART:20240101T090000Z\nRRULE:FREQ=YEARLY;BYDAY=MO,-1FR;BYMONTHDAY=-5;COUNT=4')).toEqual([
      '2024-05-27',
      '2024-12-27',
      '2025-01-27',
      '2025-02-24',
    ]);
  });

  test('parts that can never agree give no occurrences instead of running out of iterations', () => {
    // Jan 1 is never the 2nd, and the 2nd Monday of a year is never the 1st of a month
    expect(dates('DTSTART:20250101T090000Z\nRRULE:FREQ=YEARLY;BYYEARDAY=1;BYMONTHDAY=2;COUNT=1')).toEqual([]);
    expect(dates('DTSTART:20250101T090000Z\nRRULE:FREQ=YEARLY;BYMONTHDAY=1;BYDAY=2MO;COUNT=1')).toEqual([]);
    // Day 366 needs a leap year, and every 400th year from 2025 is a common one
    expect(dates('DTSTART:20251231T090000Z\nRRULE:FREQ=YEARLY;INTERVAL=400;BYYEARDAY=366;BYDAY=WE;COUNT=1')).toEqual(
      [],
    );

    const rule = new RRuleTemporal({
      rruleString: 'DTSTART:20250101T090000Z\nRRULE:FREQ=YEARLY;BYYEARDAY=1;BYMONTHDAY=2',
    });
    expect(rule.next(new Date('2025-01-02T00:00:00Z'))).toBeNull();
    expect(rule.previous(new Date('2050-01-01T00:00:00Z'))).toBeNull();
    expect(rule.between(new Date('2025-01-01T00:00:00Z'), new Date('2050-01-01T00:00:00Z'))).toEqual([]);

    // A combination that needs a long wait still finds its day
    expect(dates('DTSTART:20250101T090000Z\nRRULE:FREQ=YEARLY;BYYEARDAY=366;BYDAY=SU;COUNT=2')).toEqual([
      '2028-12-31',
      '2056-12-31',
    ]);
  });

  test('a DTSTART in a non-Gregorian calendar is not cut off after 400 of its years', () => {
    // The years of a Hebrew-calendar DTSTART do not repeat every 400 years: day 179 of the
    // year is a Sunday and the 1st of its month only in a 355-day year that starts on a
    // Thursday, and every 131st year from 5786 is first such a year 810 steps later.
    const rule = new RRuleTemporal({
      freq: 'YEARLY',
      dtstart: Temporal.ZonedDateTime.from('2025-09-23T09:00:00[UTC][u-ca=hebrew]'),
      interval: 131,
      byYearDay: [179],
      byMonthDay: [1],
      byDay: ['SU'],
      count: 1,
    });
    expect(rule.all().map((date) => date.withCalendar('iso8601').toPlainDate().toString())).toEqual(['+108137-06-16']);
  });

  test('a named zone gives the same days as UTC', () => {
    expect(
      dates('DTSTART;TZID=America/New_York:20271230T090000\nRRULE:FREQ=YEARLY;BYYEARDAY=-2;BYDAY=TH;COUNT=4'),
    ).toEqual(['2027-12-30', '2032-12-30', '2038-12-30', '2049-12-30']);
    expect(
      dates('DTSTART;TZID=Europe/Paris:20241229T090000\nRRULE:FREQ=YEARLY;BYMONTHDAY=-3,-2;BYDAY=-1SU;COUNT=5'),
    ).toEqual(['2024-12-29', '2029-12-30', '2030-12-29', '2035-12-30', '2040-12-30']);
    expect(dates('DTSTART;TZID=Europe/Paris:20250101T090000\nRRULE:FREQ=YEARLY;BYDAY=MO,2TU;COUNT=5')).toEqual([
      '2025-01-06',
      '2025-01-13',
      '2025-01-14',
      '2025-01-20',
      '2025-01-27',
    ]);
  });

  test('BYWEEKNO keeps its own days next to an ordinal BYDAY', () => {
    // RFC 5545 forbids an ordinal BYDAY with BYWEEKNO, so these keep the reading they had:
    // the plain weekday stays inside the numbered week instead of meaning every such day
    // of the year. BYMONTHDAY limits them, as it limits every day BYWEEKNO selects.
    expect(dates('DTSTART:20250101T090000Z\nRRULE:FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO,2TU;COUNT=6')).toEqual([
      '2025-01-14',
      '2025-05-12',
      '2025-05-13',
      '2026-01-13',
      '2026-05-11',
      '2026-05-12',
    ]);
    expect(dates('DTSTART:20250101T090000Z\nRRULE:FREQ=YEARLY;BYWEEKNO=20;BYDAY=2TU;BYMONTHDAY=13;COUNT=4')).toEqual([
      '2025-05-13',
      '2026-01-13',
      '2031-05-13',
      '2032-01-13',
    ]);
    expect(dates('DTSTART:20250101T090000Z\nRRULE:FREQ=WEEKLY;BYWEEKNO=20;BYDAY=MO,2TU;COUNT=3')).toEqual([
      '2025-01-14',
      '2025-05-12',
      '2025-05-13',
    ]);
  });

  test('a WEEKLY rule with BYYEARDAY keeps the reading it had', () => {
    // BYYEARDAY is not valid with FREQ=WEEKLY, and such a rule shares the YEARLY code
    expect(dates('DTSTART:20090405T070000Z\nRRULE:FREQ=WEEKLY;BYYEARDAY=60;BYDAY=TU;COUNT=5')).toEqual([
      '2010-03-01',
      '2011-03-01',
      '2012-02-29',
      '2013-03-01',
      '2014-03-01',
    ]);
    expect(
      dates('DTSTART:20090405T070000Z\nRRULE:FREQ=WEEKLY;BYYEARDAY=60,61,62,63,64,65,66;BYDAY=1TU;COUNT=5'),
    ).toEqual(['2010-01-05', '2010-03-01', '2010-03-02', '2010-03-03', '2010-03-04']);
  });

  test('a long position list can select a single yearly occurrence', () => {
    const dtstart = Temporal.ZonedDateTime.from('2025-01-01T00:00[UTC]');
    const bySetPos = Array.from({length: 150_000}, (_, index) => -(150_000 - index));
    const rule = new RRuleTemporal({freq: 'YEARLY', byYearDay: [1], byMonthDay: [1], bySetPos, count: 1, dtstart});
    expect(rule.all().map(String)).toEqual([dtstart.toString()]);
  });

  test('a BYSETPOS that no year can reach leaves no occurrences', () => {
    // At most one day a year, so there is never a 3rd or 5th candidate
    expect(
      dates('DTSTART:20040229T180000Z\nRRULE:FREQ=YEARLY;INTERVAL=3;BYYEARDAY=-2,-366;BYDAY=1WE;BYSETPOS=5,3;COUNT=4'),
    ).toEqual([]);
    expect(dates('DTSTART:20011231T114500Z\nRRULE:FREQ=YEARLY;BYDAY=-52WE;BYSETPOS=3;COUNT=1')).toEqual([]);
    expect(dates('DTSTART:20250101T090000Z\nRRULE:FREQ=YEARLY;BYYEARDAY=1;BYMONTHDAY=1;BYSETPOS=-2;COUNT=1')).toEqual(
      [],
    );

    const rule = new RRuleTemporal({
      rruleString: 'DTSTART:20250101T090000Z\nRRULE:FREQ=YEARLY;BYYEARDAY=1;BYMONTHDAY=1;BYSETPOS=2',
    });
    expect(rule.next(new Date('2025-01-01T00:00:00Z'))).toBeNull();
    expect(rule.between(new Date('2025-01-01T00:00:00Z'), new Date('2035-01-01T00:00:00Z'))).toEqual([]);
  });

  test('a BYSETPOS within reach of the days and times still selects', () => {
    expect(
      dates(
        'DTSTART:20250101T090000Z\nRRULE:FREQ=YEARLY;BYYEARDAY=1,2,3;BYDAY=MO,TU,WE,TH,FR,SA,SU;BYSETPOS=3;COUNT=2',
      ),
    ).toEqual(['2025-01-03', '2026-01-03']);
    // One day a year, but three times on it
    expect(
      new RRuleTemporal({
        rruleString:
          'DTSTART:20250101T090000Z\nRRULE:FREQ=YEARLY;BYYEARDAY=1;BYMONTHDAY=1;BYHOUR=9,10,11;BYSETPOS=3;COUNT=2',
      })
        .all()
        .map((date) => date.toString()),
    ).toEqual(['2025-01-01T11:00:00+00:00[UTC]', '2026-01-01T11:00:00+00:00[UTC]']);
  });

  test('next(), previous() and between() follow all()', () => {
    const rule = new RRuleTemporal({
      rruleString: 'DTSTART:20271230T090000Z\nRRULE:FREQ=YEARLY;BYYEARDAY=-2;BYDAY=TH',
    });
    expect(rule.next(new Date('2027-12-31T00:00:00Z'))?.toPlainDate().toString()).toBe('2032-12-30');
    expect(rule.previous(new Date('2050-01-01T00:00:00Z'))?.toPlainDate().toString()).toBe('2049-12-30');
    expect(
      rule
        .between(new Date('2028-01-01T00:00:00Z'), new Date('2050-01-01T00:00:00Z'))
        .map((date) => date.toPlainDate().toString()),
    ).toEqual(['2032-12-30', '2038-12-30', '2049-12-30']);
  });
});
