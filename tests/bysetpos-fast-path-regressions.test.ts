import {RRuleTemporal} from '../src';
import {Temporal} from '../src/temporal-impl';

const dates = (values: Array<{toString(): string}>) => values.map(String);

describe('BYSETPOS on numeric fast paths', () => {
  it('reaches back past a skipped final weekday when ranking yearly slots', () => {
    const text = 'DTSTART;TZID=Pacific/Apia:20110101T000000\nRRULE:FREQ=YEARLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=1,-2;BYHOUR=0,9';
    // Friday December 30 was skipped in Apia. The second-last slot belongs to Thursday.
    const end = Temporal.ZonedDateTime.from('2011-12-31T23:59[Pacific/Apia]');
    const expected = Temporal.ZonedDateTime.from('2011-12-29T00:00[Pacific/Apia]');
    const january = Temporal.ZonedDateTime.from('2011-01-03T00:00[Pacific/Apia]');
    for (const suffix of ['', ';COUNT=4']) {
      const rule = new RRuleTemporal({rruleString: text + suffix, cache: false});
      expect(String(rule.next(january))).toBe(String(expected));
      expect(String(rule.previous(end))).toBe(String(expected));
      expect(rule.between(january, end, true).map(String)).toEqual([String(january), String(expected)]);
    }
    const counted = new RRuleTemporal({rruleString: text + ';COUNT=2'});
    expect(counted.all().map(String)).toEqual([String(january), String(expected)]);
    expect(counted.all(() => true).map(String)).toEqual([String(january), String(expected)]);
  });

  it.each(['UTC', 'America/Chicago'])(
    'emits a candidate selected by two positions once and counts it once (%s)',
    (zone) => {
      const rruleString = `DTSTART;TZID=${zone}:20260101T090000\nRRULE:FREQ=MONTHLY;BYMONTHDAY=1,2,3;BYSETPOS=1,-3;COUNT=4`;
      const rule = new RRuleTemporal({rruleString, cache: false});
      const expected = ['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01'].map((day) =>
        Temporal.ZonedDateTime.from(`${day}T09:00:00[${zone}]`).toString(),
      );
      expect(dates(rule.all())).toEqual(expected);
      expect(dates(rule.all(() => true))).toEqual(expected);
      const after = Temporal.ZonedDateTime.from(`2026-01-01T09:00:00[${zone}]`);
      expect(String(rule.next(after))).toBe(expected[1]);
      expect(dates(rule.between(after, after.add({months: 3}), true))).toEqual(expected);

      const unbounded = new RRuleTemporal({rruleString: rruleString.replace(';COUNT=4', '')});
      expect(String(unbounded.next(after))).toBe(expected[1]);
      expect(dates(unbounded.between(after, after.add({months: 3}), true))).toEqual(expected);
    },
  );

  describe('omits a skipped candidate before ranking', () => {
    it.each([
      ['Australia/Lord_Howe', '20250901', '2025-10-01', 'BYMONTHDAY=5;BYHOUR=2,4', '2025-10-05T04:00'],
      ['America/Toronto', '19190101', '1919-03-01', 'BYMONTHDAY=31;BYHOUR=0,1', '1919-03-31T01:00'],
    ])('ranks multiple slots across a partial-hour gap in %s', (zone, start, month, fields, expectedLocal) => {
      // Lord Howe skips 02:00 to 02:30. Toronto's 1919 gap crosses midnight
      // and skips 00:00 to 00:30 on the 31st. In both cases the second valid
      // slot is different even though the nominal second slot exists.
      const text = `DTSTART;TZID=${zone}:${start}T000000\nRRULE:FREQ=MONTHLY;${fields};BYMINUTE=30,0;BYSETPOS=2`;
      const from = Temporal.ZonedDateTime.from(`${month}T00:00[${zone}]`);
      const end = from.add({months: 1});
      const expected = Temporal.ZonedDateTime.from(`${expectedLocal}[${zone}]`).toString();
      for (const suffix of ['', ';COUNT=5']) {
        const rule = new RRuleTemporal({rruleString: text + suffix});
        expect(String(rule.next(from))).toBe(expected);
        expect(String(rule.previous(end))).toBe(expected);
        expect(dates(rule.between(from, end))).toEqual([expected]);
      }
    });

    // US DST starts on 2026-03-08, the second Sunday, so 02:00 does not exist
    // then: the third Sunday at 02:00 that exists is March 22, not March 15.
    const rruleString = 'DTSTART;TZID=America/Chicago:20260101T090000\nRRULE:FREQ=MONTHLY;BYDAY=SU;BYSETPOS=3;BYHOUR=2';
    const march = '2026-03-22T02:00:00-05:00[America/Chicago]';

    it('in generation', () => {
      const rule = new RRuleTemporal({rruleString: `${rruleString};COUNT=6`, cache: false});
      expect(dates(rule.all())[2]).toBe(march);
      expect(dates(rule.all())).toEqual(dates(rule.all(() => true)));
    });

    it('in queries on rules without COUNT', () => {
      const rule = new RRuleTemporal({rruleString});
      const target = Temporal.ZonedDateTime.from('2026-03-01T00:00:00[America/Chicago]');
      expect(String(rule.next(target))).toBe(march);
      expect(String(rule.previous(target.add({days: 22})))).toBe(march);
      expect(dates(rule.between(target, target.add({days: 30})))).toEqual([march]);
      expect(rule.matches(Temporal.ZonedDateTime.from('2026-03-15T02:00:00-05:00[America/Chicago]'))).toBe(false);
    });
  });
});
