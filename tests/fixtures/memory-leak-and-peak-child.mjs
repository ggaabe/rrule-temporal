// Runs under `--expose-gc --max-old-space-size=64` to prove:
// 1. Dense unbounded PeriodQueryPlan queries, long named-zone streams, and
//    sub-daily expansions stay comfortably inside a 64 MiB old-space heap.
// 2. Discarded RRuleTemporal instances are 100% GC-reclaimed (no leaks from
//    stepDurationCache, ZoneOffsetResolver, or internal caches).
// 3. Repeated churn across >256 distinct step intervals stays flat in steady state.
import {RRuleTemporal} from '../../dist/index.js';

const range = (start, end) => Array.from({length: end - start + 1}, (_, index) => start + index).join(',');
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 15));
  global.gc();
  await new Promise((resolve) => setTimeout(resolve, 15));
  global.gc();
};

// 1. Dense unbounded YEARLY (86,400 slots/day) in America/Chicago inside 64 MiB.
{
  const rule = new RRuleTemporal({
    rruleString: [
      'DTSTART;TZID=America/Chicago:20250115T090000',
      `RRULE:FREQ=YEARLY;BYMONTH=1,6,12;BYMONTHDAY=1,15;BYHOUR=${range(0, 23)};BYMINUTE=${range(0, 59)};BYSECOND=${range(0, 59)}`,
    ].join('\n'),
  });
  for (let year = 2025; year < 2033; year += 1) {
    const probe = new Date(`${year}-06-15T14:00:00Z`);
    const next = rule.next(probe, true);
    const prev = rule.previous(probe, true);
    const window = rule.between(probe, new Date(probe.getTime() + 10_000), true);
    if (!next || !prev || window.length !== 11 || !rule.matches(probe) || !rule.occursOn(`${year}-06-15`)) {
      throw new Error(`Unexpected dense unbounded YEARLY query result for ${year}`);
    }
  }
}

// 2. Streaming 25,000 DAILY Chicago occurrences + 10,000 sub-daily expanded occurrences.
{
  const daily = new RRuleTemporal({
    rruleString: 'DTSTART;TZID=America/Chicago:20250115T090000\nRRULE:FREQ=DAILY',
    maxIterations: 50_000,
    cache: false,
  });
  let streamed = 0;
  daily.all(() => {
    streamed += 1;
    return streamed < 25_000;
  });
  if (streamed !== 25_000) throw new Error(`Unexpected streamed count: ${streamed}`);

  const subdaily = new RRuleTemporal({
    rruleString:
      'DTSTART;TZID=America/Chicago:20250115T090000\nRRULE:FREQ=HOURLY;BYHOUR=9,10,11,14,15,16;BYMINUTE=0,15,30,45;BYSECOND=0,30;COUNT=10000',
    maxIterations: 25_000,
    cache: false,
  });
  if (subdaily.all().length !== 10_000) throw new Error('Unexpected subdaily count');
}

// 3. GC reclamation (WeakRef) + bounded-cache steady-state check across >256 step deltas.
const zones = ['UTC', 'America/Chicago', 'Europe/Berlin', 'Asia/Tokyo', 'Australia/Lord_Howe'];
const freqs = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY', 'HOURLY', 'MINUTELY', 'SECONDLY'];
const refs = [];

function runChurnBatch(count, recordRefs) {
  for (let i = 0; i < count; i += 1) {
    const tz = zones[i % zones.length];
    const freq = freqs[i % freqs.length];
    // Span >300 distinct step intervals for sub-daily/daily/weekly rules while keeping
    // YEARLY/MONTHLY spans realistic so temporal-polyfill's own TZ table stays bounded.
    const interval = freq === 'YEARLY' ? 1 + (i % 5) : freq === 'MONTHLY' ? 1 + (i % 12) : 1 + (i % 320);
    const rule = new RRuleTemporal({
      rruleString: `DTSTART;TZID=${tz}:20250101T090000\nRRULE:FREQ=${freq};INTERVAL=${interval};COUNT=12`,
      cache: false,
    });
    const occs = rule.all();
    if (occs.length !== 12) throw new Error(`Expected 12 occurrences for ${freq}/${interval}`);
    rule.next(new Date('2025-01-02T00:00:00Z'));
    rule.occursOn('2025-01-01');
    if (recordRefs && i < 200) {
      refs.push(new WeakRef(rule));
    }
  }
}

runChurnBatch(1_000, true);
await settle();
const heapAfterBatch1 = process.memoryUsage().heapUsed;

runChurnBatch(1_000, false);
await settle();
const heapAfterBatch2 = process.memoryUsage().heapUsed;

runChurnBatch(1_000, false);
await settle();
const heapAfterBatch3 = process.memoryUsage().heapUsed;

const retainedRefs = refs.filter((ref) => ref.deref() !== undefined).length;
const steadyDeltaBytes = heapAfterBatch3 - heapAfterBatch2;

function lastWeekdayRule() {
  const rule = new RRuleTemporal({
    rruleString: 'DTSTART;TZID=America/Chicago:20250115T090000\nRRULE:FREQ=YEARLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=35',
    cache: false,
  });
  if (rule.all().length !== 35) throw new Error('Unexpected last-weekday count');
  return rule;
}
for (let i = 0; i < 12; i++) lastWeekdayRule();
await settle();
const beforeLiveRules = process.memoryUsage().heapUsed;
const liveRules = Array.from({length: 120}, lastWeekdayRule);
await settle();
const liveRulesKiB = Math.round((process.memoryUsage().heapUsed - beforeLiveRules) / 1024);
if (liveRules.some(rule => !(rule instanceof RRuleTemporal))) throw new Error('Expected live rule instances');

process.stdout.write(
  JSON.stringify({
    retainedRefs,
    liveRulesKiB,
    heapAfterBatch1KB: Math.round(heapAfterBatch1 / 1024),
    heapAfterBatch2KB: Math.round(heapAfterBatch2 / 1024),
    heapAfterBatch3KB: Math.round(heapAfterBatch3 / 1024),
    steadyDeltaKB: Math.round(steadyDeltaBytes / 1024),
  }),
);
