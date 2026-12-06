import {ZoneOffsetResolver} from '../src/tz-offset';
import {Temporal} from '../src/temporal-impl';
import {RRuleTemporal} from '../src';

// Midpoints of known short offset regimes. Compare against this runtime's
// Intl data, since historical corrections and future timezone rules change.
const cases = [
  ['Africa/Tunis', '1943-04-21T00:30:00Z'],
  ['America/Argentina/Tucuman', '2004-06-07T03:30:00Z'],
  ['America/Boa_Vista', '2000-10-11T15:30:00Z'],
  ['America/Fortaleza', '2000-10-15T02:30:00Z'],
  ['America/Maceio', '2000-10-15T02:30:00Z'],
  ['America/Noronha', '2000-10-11T13:30:00Z'],
  ['America/Recife', '2000-10-11T14:30:00Z'],
  ['Asia/Gaza', '2040-10-23T11:30:00Z'],
  ['Asia/Hebron', '2040-10-23T11:30:00Z'],
  ['Europe/Riga', '1944-10-07T12:00:00Z'],
  ['Europe/Simferopol', '1944-04-07T23:30:00Z'],
  ['Europe/Tirane', '1943-04-04T01:00:00Z'],
  ['Europe/Vienna', '1945-04-07T01:00:00Z'],
] as const;

function intlOffset(zone: string, epochMs: number): number {
  const fields = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(epochMs)
      .map(({type, value}) => [type, Number(value)]),
  );
  return Date.UTC(fields.year!, fields.month! - 1, fields.day!, fields.hour!, fields.minute!, fields.second!) - epochMs;
}

it.each(cases)('finds the short offset regime in %s at %s', (zone, instant) => {
  const midpoint = Date.parse(instant);
  const expected = intlOffset(zone, midpoint);
  for (let shift = 0; shift < 30; shift++) {
    const resolver = new ZoneOffsetResolver(zone);
    resolver.offsetMsAt(midpoint - (30 + shift) * 86_400_000);
    expect(resolver.offsetMsAt(midpoint), `cache starts ${30 + shift} days earlier`).toBe(expected);
  }
});

it('resolves distant yearly endpoints without indexing the intervening centuries', () => {
  const dtstart = Temporal.ZonedDateTime.from('2025-01-15T09:00[America/Winnipeg]');
  const end = dtstart.with({year: 9999});
  const transitions = vi.spyOn(Temporal.ZonedDateTime.prototype, 'getTimeZoneTransition');
  try {
    const until = new RRuleTemporal({freq: 'YEARLY', dtstart, until: end.withTimeZone('UTC')});
    const first = vi.fn(() => false);
    expect(until.all(first)).toEqual([]);
    expect(first).toHaveBeenCalledTimes(1);
    expect(transitions.mock.calls.length).toBeLessThan(40);

    transitions.mockClear();
    const sparse = new RRuleTemporal({freq: 'YEARLY', dtstart, interval: 9999 - 2025, count: 2});
    expect(sparse.all().map(String)).toEqual([dtstart, end].map(String));
    expect(transitions.mock.calls.length).toBeLessThan(40);
    // Revisit the old window with a date on the other side of DST.
    const resolver = new ZoneOffsetResolver(dtstart.timeZoneId);
    for (const date of [dtstart, end, dtstart.with({month: 7})]) {
      expect(resolver.offsetMsAt(date.epochMilliseconds)).toBe(date.offsetNanoseconds / 1_000_000);
    }
  } finally {
    transitions.mockRestore();
  }
});
