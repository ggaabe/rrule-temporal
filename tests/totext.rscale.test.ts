import {RRuleTemporal} from '../src';
import {toText} from '../src/totext';

describe('toText: RSCALE/SKIP mention', () => {
  test('includes RSCALE and SKIP when present', () => {
    const rule = new RRuleTemporal({
      rruleString: `DTSTART;TZID=UTC:20250131T080000\nRRULE:RSCALE=GREGORIAN;SKIP=BACKWARD;FREQ=MONTHLY;COUNT=2`,
    });
    const txt = toText(rule, 'en');
    expect(txt).toContain('RSCALE=GREGORIAN');
    expect(txt).toContain('SKIP=BACKWARD');
  });
});

describe('toText: BYMONTH with RSCALE', () => {
  const parse = (rrule: string) => new RRuleTemporal({rruleString: `DTSTART;TZID=UTC:20250101T090000\nRRULE:${rrule}`});

  test('numbers the months of other calendars', () => {
    const text = toText(parse('RSCALE=ISLAMIC;FREQ=DAILY;BYMONTH=9,10'), 'en');
    expect(text).toContain('in month 9 and month 10');
    expect(text).not.toMatch(/September|October/);
    expect(toText(parse('RSCALE=COPTIC;FREQ=YEARLY;BYMONTH=13'), 'en')).toContain('in month 13');
    expect(toText(parse('RSCALE=HEBREW;FREQ=YEARLY;BYMONTH=5L'), 'en')).toContain('in month 5L');
    expect(toText(parse('RSCALE=CHINESE;FREQ=YEARLY;BYMONTH=8'), 'zh')).toContain('8月');
    expect(toText(parse('RSCALE=INDIAN;FREQ=YEARLY;BYMONTH=1'), 'fr')).not.toContain('janvier');
  });

  test('keeps the names of Gregorian months', () => {
    expect(toText(parse('RSCALE=GREGORIAN;FREQ=YEARLY;BYMONTH=9'), 'en')).toContain('in September');
    expect(toText(parse('FREQ=YEARLY;BYMONTH=9'), 'en')).toContain('in September');
  });

  test('numbers a leap month in a calendar that has no dates of its own here', () => {
    const text = toText(parse('RSCALE=DANGI;FREQ=YEARLY;BYMONTH=5L,6'), 'en');
    expect(text).toContain('in June and month 5L');
  });

  test.each(['FOO', 'JAPANESE', 'BUDDHIST'])(
    'RSCALE=%s has Gregorian dates, so its months keep their names',
    (rscale) => {
      expect(toText(parse(`RSCALE=${rscale};FREQ=YEARLY;BYMONTH=5`), 'en')).toContain('every year in May');
    },
  );
});
