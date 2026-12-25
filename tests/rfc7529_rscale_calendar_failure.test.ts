import {RRuleTemporal} from '../src';
import {PolyfillTemporal} from '../src/temporal-impl';

// The calendar library reads the Chinese calendar from Intl. With Bun 1.5.0 it cannot calculate the years 2056 and
// 2057 (2056-02-15 to 2058-01-23), nor the length of 2055. It fails in the same way when Intl refuses two months of 2057.
const {formatToParts} = Intl.DateTimeFormat.prototype;
const refuse = (year: number) =>
  vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockImplementation(function (
    this: Intl.DateTimeFormat,
    date,
  ) {
    const refused = Number(date) >= Date.UTC(year, 5, 1) && Number(date) < Date.UTC(year, 7, 1);
    if (refused && this.resolvedOptions().calendar === 'chinese') throw new RangeError();
    return formatToParts.call(this, date);
  });

const parse = (rrule: string) =>
  new RRuleTemporal({rruleString: `DTSTART;TZID=Asia/Shanghai:20250129T090000\nRRULE:RSCALE=CHINESE;${rrule}`});
const day = (date: Temporal.ZonedDateTime | null) => date?.toPlainDate().toString() ?? null;
const between = (rrule: string, first = 2055) =>
  parse(rrule)
    .between(new Date(Date.UTC(first, 0)), new Date(Date.UTC(first + 5, 0)))
    .map(day);
const newYears = ['2055-01-28', '2058-01-24', '2059-02-12'];

describe('RSCALE years that the calendar library cannot calculate', () => {
  beforeEach(() => {
    refuse(2057);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('are left out, and the search goes on', () => {
    const rule = parse('FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1');
    // The start of 2055 can be calculated, but not its length.
    expect(day(rule.next(new Date('2054-06-01T00:00:00Z')))).toBe('2055-01-28');
    expect(day(rule.next(new Date('2056-03-01T00:00:00Z')))).toBe('2058-01-24');
    expect(day(rule.next(new Date('2057-06-15T00:00:00Z')))).toBe('2058-01-24');
    expect(day(rule.previous(new Date('2057-06-15T00:00:00Z')))).toBe('2055-01-28');
    const dates = parse('FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1;COUNT=60').all().map(day);
    expect(dates).toHaveLength(60);
    expect(dates.slice(30, 33)).toEqual(newYears);
  });

  test.each([
    ['YEARLY', newYears],
    ['YEARLY;BYYEARDAY=1', newYears],
    ['MONTHLY;BYMONTH=1', newYears],
    ['MONTHLY;BYMONTH=1;BYMONTHDAY=1', newYears],
    ['DAILY;BYYEARDAY=1', newYears],
    ['DAILY;BYMONTH=1;BYMONTHDAY=1', newYears],
    ['HOURLY;INTERVAL=24;BYMONTH=1;BYMONTHDAY=1', newYears],
    ['WEEKLY;BYYEARDAY=1,2,3,4,5,6,7;BYDAY=MO', ['2055-02-01', '2058-01-28', '2059-02-17']],
    ['WEEKLY;BYWEEKNO=2;BYDAY=MO', ['2055-02-01', '2058-01-28', '2059-02-17']],
    // Positions from the end need the length of the year, and so do the week numbers of a YEARLY rule.
    ['YEARLY;BYYEARDAY=-1', ['2055-01-27', '2059-02-11']],
    ['DAILY;BYYEARDAY=-1', ['2055-01-27', '2059-02-11']],
    ['WEEKLY;BYWEEKNO=-1;BYDAY=MO', ['2055-01-18', '2059-02-03']],
    ['YEARLY;BYDAY=2MO,-1MO', ['2055-01-25', '2055-02-08', '2058-02-04', '2059-02-10', '2059-02-24']],
    ['YEARLY;BYWEEKNO=2;BYDAY=MO', ['2058-01-28', '2059-02-17']],
    // SKIP does not move month 12 of 2055, which exists but cannot be calculated.
    ['YEARLY;SKIP=BACKWARD;BYMONTH=12;BYMONTHDAY=1', ['2059-01-14']],
    ['YEARLY;SKIP=FORWARD;BYMONTH=12;BYMONTHDAY=30', ['2055-01-27', '2059-02-12']],
    // The months after them are counted across them.
    [
      'MONTHLY;INTERVAL=5',
      ['2055-05-26', '2055-10-20', '2058-03-24', '2058-08-19', '2059-01-14', '2059-06-10', '2059-11-05'],
    ],
  ])('FREQ=%s', (rrule, expected) => {
    expect(between(`FREQ=${rrule}`)).toEqual(expected);
  });

  // BYSETPOS would count wrong positions in what is left of such a year.
  test.each([
    ['BYDAY=MO;BYSETPOS=-1', ['2055-01-25', '2059-02-10']],
    ['BYMONTH=1,12;BYMONTHDAY=1;BYSETPOS=-1', ['2059-01-14']],
    ['BYDAY=1MO,-1MO;BYSETPOS=-1', ['2055-01-25', '2059-02-10']],
    // The first day of 2058 is in the last week of 2057, whose number is unknown.
    ['WKST=FR;BYWEEKNO=-1,20;BYDAY=TH;BYSETPOS=1', ['2059-02-13']],
  ])('FREQ=YEARLY;%s leaves out an incomplete year', (rrule, expected) => {
    expect(between(`FREQ=YEARLY;${rrule}`)).toEqual(expected);
  });

  test('a monthly search can start after them', () => {
    const rule = parse('FREQ=MONTHLY;BYMONTHDAY=1');
    expect(day(rule.next(new Date('2059-03-20T00:00:00Z')))).toBe('2059-04-12');
  });

  test('UNTIL just after them does not end the rule too early', () => {
    const rruleString =
      'DTSTART;TZID=Asia/Shanghai:20510209T090000\nRRULE:RSCALE=CHINESE;FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1;UNTIL=20580201T000000Z';
    expect(new RRuleTemporal({rruleString}).all().map(day).pop()).toBe('2058-01-24');
  });

  test('UNTIL inside them ends the rule', () => {
    expect(parse('FREQ=YEARLY;UNTIL=20570601T000000Z').all().map(day).pop()).toBe('2055-01-28');
  });

  test('are not kept: a later search finds their dates when they can be calculated', () => {
    const rrule = 'FREQ=YEARLY;BYMONTH=1,12;BYMONTHDAY=1';
    const known = ['2115-01-26', '2118-01-22', '2119-01-11', '2119-02-10'];
    // The calendar library keeps what it calculates, so no other test may use these years.
    refuse(2117);
    expect(between(rrule, 2115)).toEqual(known);
    vi.restoreAllMocks();
    expect(between(rrule, 2115)).toEqual(
      [...known, '2116-01-15', '2116-02-14', '2117-01-03', '2117-02-02', '2117-12-23'].sort(),
    );
  });
});

test('a single RSCALE month that cannot be calculated is not moved by SKIP, and is not kept', () => {
  const {from} = PolyfillTemporal.PlainDate;
  const spy = vi.spyOn(PolyfillTemporal.PlainDate, 'from').mockImplementation((item, options) => {
    if (typeof item === 'object' && 'year' in item && item.year === 1450 && item.month === 12) throw new RangeError();
    return from.call(PolyfillTemporal.PlainDate, item, options);
  });
  const dates = (skip: string) =>
    new RRuleTemporal({
      rruleString: `DTSTART:20270101T090000Z\nRRULE:RSCALE=ISLAMIC-CIVIL;FREQ=YEARLY;SKIP=${skip};BYMONTH=12;BYMONTHDAY=1;UNTIL=20310101T000000Z`,
    })
      .all()
      .map(day);
  for (const skip of ['OMIT', 'BACKWARD', 'FORWARD'])
    expect(dates(skip)).toEqual(['2027-05-08', '2028-04-26', '2030-04-05']);
  spy.mockRestore();
  expect(dates('OMIT')).toEqual(['2027-05-08', '2028-04-26', '2029-04-15', '2030-04-05']);
});

test.each(['from', 'monthCode'])('an error in %s that is not a RangeError is thrown', (name) => {
  const mistake = () => {
    throw new TypeError('mistake');
  };
  if (name === 'from') vi.spyOn(PolyfillTemporal.PlainDate, 'from').mockImplementation(mistake);
  else vi.spyOn(PolyfillTemporal.PlainDate.prototype, 'monthCode', 'get').mockImplementation(mistake);
  try {
    for (const freq of ['YEARLY', 'MONTHLY', 'WEEKLY', 'DAILY', 'HOURLY']) {
      // No other test has put these years into the cache.
      const rruleString = `DTSTART:22000101T090000Z\nRRULE:RSCALE=CHINESE;FREQ=${freq};BYMONTH=3;COUNT=1`;
      expect(() => new RRuleTemporal({rruleString}).all()).toThrow(new TypeError('mistake'));
    }
  } finally {
    vi.restoreAllMocks();
  }
});
