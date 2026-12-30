import {RRuleTemporal} from '../src';
import {toText} from '../src/totext';
import {Temporal} from '../src/temporal-impl';

function make(ruleStr: string): RRuleTemporal {
  const dtstart = Temporal.ZonedDateTime.from({
    year: 2025,
    month: 6,
    day: 1,
    hour: 0,
    minute: 0,
    timeZone: 'America/New_York',
  });
  const dt = dtstart.toPlainDateTime().toString().replace(/[-:]/g, '');
  const ics = `DTSTART;TZID=${dtstart.timeZoneId}:${dt}\n${ruleStr}`;
  return new RRuleTemporal({rruleString: ics});
}

describe('toText', () => {
  const cases: [string, string][] = [
    ['Every day', 'RRULE:FREQ=DAILY'],
    ['Every day at 10 AM, 12 PM and 5 PM EDT', 'RRULE:FREQ=DAILY;BYHOUR=10,12,17'],
    ['Every week on Sunday at 10 AM, 12 PM and 5 PM EDT', 'RRULE:FREQ=WEEKLY;BYDAY=SU;BYHOUR=10,12,17'],
    ['Every week on Sunday', 'RRULE:FREQ=WEEKLY'],
    ['Every hour', 'RRULE:FREQ=HOURLY'],
    ['Every 4 hours', 'RRULE:INTERVAL=4;FREQ=HOURLY'],
    ['Every week on Tuesday', 'RRULE:FREQ=WEEKLY;BYDAY=TU'],
    ['Every week on Monday and Wednesday', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE'],
    ['Every weekday', 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'],
    ['Every 2 weeks on Sunday', 'RRULE:INTERVAL=2;FREQ=WEEKLY'],
    [
      'Every 2 weeks on Monday, Tuesday, Wednesday, Thursday and Friday',
      'RRULE:INTERVAL=2;FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
    ],
    [
      'Every 2 weeks on Monday, Tuesday, Wednesday, Thursday, Friday, Saturday and Sunday',
      'RRULE:INTERVAL=2;FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU',
    ],
    ['Every month', 'RRULE:FREQ=MONTHLY'],
    ['Every 6 months', 'RRULE:INTERVAL=6;FREQ=MONTHLY'],
    ['Every month on last Friday', 'RRULE:FREQ=MONTHLY;BYDAY=-1FR'],
    ['Every month on 2nd last Friday', 'RRULE:FREQ=MONTHLY;BYDAY=-2FR'],
    ['Every month on the 1st, 3rd last and last day of the month', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=1,-3,-1'],
    ['Every month on Tuesday and Thursday on the 2nd last instance', 'RRULE:FREQ=MONTHLY;BYDAY=TU,TH;BYSETPOS=-2'],
    ['Every year on the 100th last day of the year', 'RRULE:FREQ=YEARLY;BYYEARDAY=-100'],
    ['Every year', 'RRULE:FREQ=YEARLY'],
    ['Every year on 1st Friday', 'RRULE:FREQ=YEARLY;BYDAY=+1FR'],
    ['Every year on 13th Friday', 'RRULE:FREQ=YEARLY;BYDAY=+13FR'],
    ['Every day at 5:30 PM EDT', 'RRULE:FREQ=DAILY;BYHOUR=17;BYMINUTE=30'],
    ['Every week on Monday and Wednesday at 10 AM and 4 PM EDT', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=10,16'],
    [
      'Every week on Tuesday and Thursday at 9:30 AM and 3:30 PM EDT',
      'RRULE:FREQ=WEEKLY;BYDAY=TU,TH;BYHOUR=9,15;BYMINUTE=30',
    ],
  ];

  test.each([
    ['de', 'am vorletzten Freitag'],
    ['es', 'en penúltimo viernes'],
    ['fr', "l'avant-dernier vendredi"],
    ['zh-Hans', '倒数第2 星期五'],
    ['yue-Hant', '倒數第2 星期五'],
    ['ar', 'الثاني من النهاية'],
    ['he', 'שני מהסוף'],
    ['hi', 'अंत से 2वां'],
  ])('counts from the end in %s', (locale, text) => {
    expect(toText(make('RRULE:FREQ=MONTHLY;BYDAY=-2FR'), locale)).toContain(text);
  });

  test.each(cases)('%s', (text, ruleStr) => {
    const rule = make(ruleStr);
    expect(toText(rule).toLowerCase()).toBe(text.toLowerCase());
  });
});
