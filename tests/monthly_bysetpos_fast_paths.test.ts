import {parse, assertDates} from './helpers';

describe('Monthly BYSETPOS regressions', () => {
  it('keeps ordinal weekdays and signed month days aligned over a Gregorian cycle', () => {
    const rule = parse(
      'DTSTART:19000101T120000Z\nRRULE:FREQ=MONTHLY;BYDAY=1MO,-1FR;BYMONTHDAY=1,2,3,-1,-2,-3;UNTIL=22991231T235959Z',
    );
    const expected: number[] = [];
    for (let year = 1900; year < 2300; year++) {
      for (let month = 0; month < 12; month++) {
        const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
        for (const day of [1, 2, 3, lastDay - 2, lastDay - 1, lastDay]) {
          const epoch = Date.UTC(year, month, day, 12);
          const weekday = new Date(epoch).getUTCDay();
          if ((day <= 3 && weekday === 1) || (day >= lastDay - 2 && weekday === 5)) expected.push(epoch);
        }
      }
    }
    expect(rule.all().map((date) => date.epochMilliseconds)).toEqual(expected);
  });

  it('keeps last-weekday monthly selection in UTC', () => {
    const rule = parse(`DTSTART;TZID=UTC:20250101T120000
RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=4`.trim());

    assertDates({rule}, [
      '2025-01-31T12:00:00.000Z',
      '2025-02-28T12:00:00.000Z',
      '2025-03-31T12:00:00.000Z',
      '2025-04-30T12:00:00.000Z',
    ]);
  });

  it('keeps first-and-last weekday selection when there is a single expanded time slot', () => {
    const rule = parse(`DTSTART;TZID=UTC:20250101T120000
RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=1,-1;BYHOUR=8;BYMINUTE=0;COUNT=6`.trim());

    assertDates({rule}, [
      '2025-01-31T08:00:00.000Z',
      '2025-02-03T08:00:00.000Z',
      '2025-02-28T08:00:00.000Z',
      '2025-03-03T08:00:00.000Z',
      '2025-03-31T08:00:00.000Z',
      '2025-04-01T08:00:00.000Z',
    ]);
  });

  it('still applies BYSETPOS after time expansion when multiple BYHOUR values are present', () => {
    const rule = parse(`DTSTART;TZID=UTC:20250101T000000
RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;BYHOUR=8,20;BYMINUTE=0;COUNT=3`.trim());

    assertDates({rule}, [
      '2025-01-31T20:00:00.000Z',
      '2025-02-28T20:00:00.000Z',
      '2025-03-31T20:00:00.000Z',
    ]);
  });

  it('returns BYSETPOS selections in chronological order even when positions are reversed', () => {
    const rule = parse(`DTSTART;TZID=UTC:20250101T120000
RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1,1;BYHOUR=8;BYMINUTE=0;COUNT=6`.trim());

    assertDates({rule}, [
      '2025-01-31T08:00:00.000Z',
      '2025-02-03T08:00:00.000Z',
      '2025-02-28T08:00:00.000Z',
      '2025-03-03T08:00:00.000Z',
      '2025-03-31T08:00:00.000Z',
      '2025-04-01T08:00:00.000Z',
    ]);
  });

  it('handles leap-day monthly rules correctly across 2100 in UTC', () => {
    const rule = parse(`DTSTART;TZID=UTC:20990101T090000
RRULE:FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=29;COUNT=2`.trim());

    assertDates({rule}, [
      '2104-02-29T09:00:00.000Z',
      '2108-02-29T09:00:00.000Z',
    ]);
  });
});
