import {readFileSync} from 'node:fs';
import {Temporal} from '../src/temporal-impl';
import {RRuleTemporal} from '../src';

// Expected dates come from an independent implementation of RFC 5545 section 3.3.10 and RFC 7529
// section 4 that has its own calendar arithmetic and the published Umm al-Qura month lengths.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/rscale-hijri-coptic.json', import.meta.url), 'utf8')) as {
  note: string;
  rule: string;
  dtstart: string;
  until: string;
  expected: string[];
}[];

describe('RSCALE Hijri and Coptic reference dates', () => {
  test.each(fixture)('$note: $rule', ({rule: rrule, dtstart, until, expected}) => {
    const rruleString = `DTSTART;TZID=Africa/Cairo:${dtstart.replace(/-/g, '')}T090000\nRRULE:${rrule}`;
    const rule = new RRuleTemporal({rruleString});
    const date = (value: Temporal.ZonedDateTime | null) => value?.toPlainDate().toString() ?? null;
    const at = (day: string) =>
      Temporal.PlainDate.from(day).toZonedDateTime({timeZone: 'Africa/Cairo', plainTime: '09:00'});
    expect(expected.length).toBeGreaterThan(0);

    expect(rule.between(at(dtstart), at(until), true).map(date)).toEqual(expected);
    expect(rule.all((_, index) => index < expected.length).map(date)).toEqual(expected);
    expect(date(rule.previous(at(until), true))).toBe(expected[expected.length - 1]);
    expect(date(rule.next(at(dtstart), true))).toBe(expected[0]);
    for (let index = 1; index < Math.min(expected.length, 12); index++) {
      expect(date(rule.next(at(expected[index - 1]!)))).toBe(expected[index]);
      expect(date(rule.previous(at(expected[index]!)))).toBe(expected[index - 1]);
    }

    const text = rule.toString();
    expect(text).toContain(rrule.split(';')[0]);
    const parsed = new RRuleTemporal({rruleString: text});
    expect(parsed.toString()).toBe(text);
    expect(parsed.between(at(dtstart), at(until), true).map(date)).toEqual(expected);
  });
});
