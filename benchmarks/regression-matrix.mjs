import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Temporal} from 'temporal-polyfill/full';

const args = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, '').split('=')));
if (!args['baseline-root']) {
  throw new Error('Pass --baseline-root=/absolute/path/to/built/baseline');
}
const samples = Number(args.samples ?? 5);
const warmupMs = Number(args['warmup-ms'] ?? 120);
const sampleMs = Number(args['sample-ms'] ?? 60);
const failBelow = args['fail-below'] !== undefined ? Number(args['fail-below']) : undefined;

const {RRuleTemporal: Base} = await import(pathToFileURL(resolve(args['baseline-root'], 'dist/index.js')).href);
const {RRuleTemporal: Cur} = await import(
  args['package-root'] ? pathToFileURL(resolve(args['package-root'], 'dist/index.js')).href : '../dist/index.js'
);

const dtUtc = Temporal.ZonedDateTime.from('2025-01-15T09:00:00Z[UTC]');
const dtChi = Temporal.ZonedDateTime.from('2025-01-15T09:00:00[America/Chicago]');
const dtSubMs = Temporal.ZonedDateTime.from('2025-01-15T09:00:00.123456789Z[UTC]');
const dtSubMsChi = Temporal.ZonedDateTime.from('2025-01-15T09:00:00.123456789[America/Chicago]');
const dtLordHowe = Temporal.ZonedDateTime.from('2025-01-15T02:15:00[Australia/Lord_Howe]');
const dtCasablanca = Temporal.ZonedDateTime.from('2025-01-15T02:30:00[Africa/Casablanca]');
const dtSaoPaulo = Temporal.ZonedDateTime.from('2018-10-01T00:00:00[America/Sao_Paulo]');
const dtOffset = Temporal.ZonedDateTime.from('2025-01-15T09:00:00+05:45[+05:45]');

const icsDaily = 'DTSTART;TZID=America/Chicago:20250115T090000\nRRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=100';
const icsComplex =
  'DTSTART;TZID=Europe/Berlin:20250115T090000\n' +
  'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=60\n' +
  'EXDATE;TZID=Europe/Berlin:20250228T090000,20250331T090000\n' +
  'RDATE;TZID=Europe/Berlin:20250214T090000';
const rscaleHebrew =
  'DTSTART;TZID=UTC:20250101T090000Z\nRRULE:RSCALE=HEBREW;FREQ=YEARLY;BYMONTH=7;BYMONTHDAY=1;COUNT=20';
const rscaleChinese =
  'DTSTART;TZID=Asia/Shanghai:20250101T090000\nRRULE:RSCALE=CHINESE;FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1;COUNT=15';

const constructableTemporal = {ZonedDateTime: Temporal.ZonedDateTime};
const fromOnlyTemporal = {ZonedDateTime: {from: (value) => Temporal.ZonedDateTime.from(value)}};

const scenarios = [
  // Construction & parsing
  ['ctor_options_daily_utc', (C) => () => new C({freq: 'DAILY', count: 100, dtstart: dtUtc})],
  ['ctor_options_daily_chi', (C) => () => new C({freq: 'DAILY', count: 100, dtstart: dtChi})],
  ['ctor_ics_daily_chi', (C) => () => new C({rruleString: icsDaily})],
  ['ctor_ics_complex_berlin', (C) => () => new C({rruleString: icsComplex})],

  // Single-shot cold (construct + single call)
  ['oneshot_daily_30_utc', (C) => () => new C({freq: 'DAILY', count: 30, dtstart: dtUtc}).all()],
  ['oneshot_daily_30_chi', (C) => () => new C({freq: 'DAILY', count: 30, dtstart: dtChi}).all()],
  [
    'oneshot_monthly_next_9k_utc',
    (C) => () =>
      new C({freq: 'MONTHLY', byDay: ['MO', 'TU', 'WE', 'TH', 'FR'], bySetPos: [-1], count: 9000, dtstart: dtUtc}).next(
        dtUtc.add({years: 20}),
      ),
  ],
  [
    'oneshot_yearly_next_9k_utc',
    (C) => () =>
      new C({freq: 'YEARLY', byMonth: [3, 9], byMonthDay: [15, -1], count: 9000, dtstart: dtUtc}).next(
        dtUtc.add({years: 50}),
      ),
  ],
  [
    'oneshot_weekly_between_chi',
    (C) => () =>
      new C({freq: 'WEEKLY', byDay: ['MO', 'WE', 'FR'], dtstart: dtChi}).between(
        dtChi.add({months: 6}),
        dtChi.add({months: 7}),
        true,
      ),
  ],
  [
    'oneshot_occursOn_chi',
    (C) => () =>
      new C({freq: 'DAILY', byDay: ['MO', 'WE', 'FR'], count: 500, dtstart: dtChi}).occursOn(
        Temporal.PlainDate.from('2025-06-16'),
      ),
  ],

  // Cache hit repeat
  [
    'cached_all_repeat',
    (C) => {
      const rule = new C({freq: 'DAILY', count: 500, dtstart: dtChi, cache: true});
      rule.all();
      return () => rule.all();
    },
  ],

  // Fixed-offset & unusual DST timezones
  [
    'fixed_offset_daily_365',
    (C) => {
      const rule = new C({freq: 'DAILY', count: 365, dtstart: dtOffset, cache: false});
      return () => rule.all();
    },
  ],
  [
    'lord_howe_daily_365',
    (C) => {
      const rule = new C({freq: 'DAILY', count: 365, dtstart: dtLordHowe, cache: false});
      return () => rule.all();
    },
  ],
  [
    'casablanca_daily_365',
    (C) => {
      const rule = new C({freq: 'DAILY', count: 365, dtstart: dtCasablanca, cache: false});
      return () => rule.all();
    },
  ],
  [
    'sao_paulo_midnight_365',
    (C) => {
      const rule = new C({freq: 'DAILY', count: 365, dtstart: dtSaoPaulo, cache: false});
      return () => rule.all();
    },
  ],
  [
    'sao_paulo_occursOn_gapday',
    (C) => {
      const rule = new C({freq: 'DAILY', count: 400, dtstart: dtSaoPaulo});
      const day = Temporal.PlainDate.from('2018-11-04');
      return () => rule.occursOn(day);
    },
  ],

  // Sub-millisecond DTSTART (fallback precision path)
  [
    'subms_utc_daily_200',
    (C) => {
      const rule = new C({freq: 'DAILY', count: 200, dtstart: dtSubMs, cache: false});
      return () => rule.all();
    },
  ],
  [
    'subms_chi_daily_200',
    (C) => {
      const rule = new C({freq: 'DAILY', count: 200, dtstart: dtSubMsChi, cache: false});
      return () => rule.all();
    },
  ],
  [
    'subms_hourly_bymin_200',
    (C) => {
      const rule = new C({freq: 'HOURLY', byMinute: [0, 30], count: 200, dtstart: dtSubMsChi, cache: false});
      return () => rule.all();
    },
  ],

  // includeDtstart: true
  [
    'includeDtstart_daily_300',
    (C) => {
      const rule = new C({
        freq: 'DAILY',
        byDay: ['MO', 'FR'],
        includeDtstart: true,
        count: 300,
        dtstart: dtChi,
        cache: false,
      });
      return () => rule.all();
    },
  ],
  [
    'includeDtstart_monthly_next',
    (C) => {
      const rule = new C({freq: 'MONTHLY', byMonthDay: [1], includeDtstart: true, count: 200, dtstart: dtChi});
      const target = dtChi.add({years: 5});
      return () => rule.next(target, true);
    },
  ],

  // RSCALE non-Gregorian calendars
  [
    'rscale_hebrew_20',
    (C) => {
      const rule = new C({rruleString: rscaleHebrew, cache: false});
      return () => rule.all();
    },
  ],
  [
    'rscale_chinese_15',
    (C) => {
      const rule = new C({rruleString: rscaleChinese, cache: false});
      return () => rule.all();
    },
  ],

  // External options.temporal adapters
  [
    'ext_temporal_daily_500_chi',
    (C) => {
      const rule = new C({freq: 'DAILY', count: 500, dtstart: dtChi, cache: false, temporal: constructableTemporal});
      return () => rule.all();
    },
  ],
  [
    'ext_from_only_daily_200_chi',
    (C) => {
      const rule = new C({freq: 'DAILY', count: 200, dtstart: dtChi, cache: false, temporal: fromOnlyTemporal});
      return () => rule.all();
    },
  ],
  [
    'ext_temporal_secondly_1000',
    (C) => {
      const rule = new C({
        freq: 'SECONDLY',
        count: 1000,
        dtstart: dtUtc,
        cache: false,
        temporal: constructableTemporal,
      });
      return () => rule.all();
    },
  ],

  // Huge interval fallback (interval > 25 YEARLY on named zone)
  [
    'huge_interval_yearly_50_chi',
    (C) => {
      const rule = new C({freq: 'YEARLY', interval: 50, count: 20, dtstart: dtChi, cache: false});
      return () => rule.all();
    },
  ],

  // matches() & occursOn() across diverse shapes
  [
    'matches_daily_unbounded_chi',
    (C) => {
      const rule = new C({freq: 'DAILY', byDay: ['MO', 'WE', 'FR'], dtstart: dtChi});
      const target = Temporal.ZonedDateTime.from('2026-06-15T09:00:00[America/Chicago]');
      return () => rule.matches(target);
    },
  ],
  [
    'occursOn_string_chi',
    (C) => {
      const rule = new C({freq: 'WEEKLY', byDay: ['MO', 'WE', 'FR'], dtstart: dtChi});
      return () => rule.occursOn('2026-06-15');
    },
  ],
  [
    'occursOn_plaindate_monthly',
    (C) => {
      const rule = new C({freq: 'MONTHLY', byDay: ['-1FR'], dtstart: dtChi});
      const day = Temporal.PlainDate.from('2026-06-26');
      return () => rule.occursOn(day);
    },
  ],

  // previous() & between() on non-plan shapes
  [
    'prev_yearly_byweekno_chi',
    (C) => {
      const rule = new C({freq: 'YEARLY', byWeekNo: [10, 30], byDay: ['MO'], dtstart: dtChi});
      const target = Temporal.ZonedDateTime.from('2035-06-01T00:00:00[America/Chicago]');
      return () => rule.previous(target, true);
    },
  ],
  [
    'between_yearly_byyearday_chi',
    (C) => {
      const rule = new C({freq: 'YEARLY', byYearDay: [1, 100, 200, -1], dtstart: dtChi});
      const from = Temporal.ZonedDateTime.from('2030-01-01T00:00:00[America/Chicago]');
      const to = Temporal.ZonedDateTime.from('2040-01-01T00:00:00[America/Chicago]');
      return () => rule.between(from, to, true);
    },
  ],
  [
    'between_hourly_bymin_chi',
    (C) => {
      const rule = new C({freq: 'HOURLY', byHour: [9, 12, 17], byMinute: [0, 30], dtstart: dtChi});
      const from = Temporal.ZonedDateTime.from('2025-06-01T00:00:00[America/Chicago]');
      const to = Temporal.ZonedDateTime.from('2025-06-30T23:59:59[America/Chicago]');
      return () => rule.between(from, to, true);
    },
  ],

  // Serialization & cloning
  [
    'toString_complex',
    (C) => {
      const rule = new C({rruleString: icsComplex});
      return () => rule.toString();
    },
  ],
  [
    'with_override_count',
    (C) => {
      const rule = new C({freq: 'DAILY', count: 100, dtstart: dtChi});
      return () => rule.with({count: 200});
    },
  ],
].filter(([name]) => !args.filter || name.includes(args.filter));

const normalize = (value) => {
  if (value && typeof value === 'object' && 'all' in value) return value.toString();
  if (Array.isArray(value)) return value.map((item) => item?.toString?.() ?? item);
  if (value && typeof value === 'object' && typeof value.toString === 'function') return value.toString();
  return value;
};

function measurePaired(baseFn, curFn) {
  const warmEnd = performance.now() + warmupMs;
  let warmIters = 0;
  while (performance.now() < warmEnd || warmIters < 10) {
    baseFn();
    curFn();
    warmIters += 1;
  }
  const probeStart = performance.now();
  baseFn();
  const estMs = Math.max(0.001, performance.now() - probeStart);
  const iters = Math.max(3, Math.min(2000, Math.round(sampleMs / estMs)));
  const baseSamples = [];
  const curSamples = [];
  for (let s = 0; s < samples; s += 1) {
    const runBase = () => {
      const t0 = performance.now();
      for (let i = 0; i < iters; i += 1) baseFn();
      return (performance.now() - t0) / iters;
    };
    const runCur = () => {
      const t0 = performance.now();
      for (let i = 0; i < iters; i += 1) curFn();
      return (performance.now() - t0) / iters;
    };
    if (s % 2 === 0) {
      baseSamples.push(runBase());
      curSamples.push(runCur());
    } else {
      curSamples.push(runCur());
      baseSamples.push(runBase());
    }
  }
  baseSamples.sort((a, b) => a - b);
  curSamples.sort((a, b) => a - b);
  const mid = Math.floor(samples / 2);
  return {baseMs: baseSamples[mid], curMs: curSamples[mid]};
}

const fmt = (ms) => (ms >= 1 ? `${ms.toFixed(2)} ms` : `${(ms * 1000).toFixed(2)} us`);
const flagged = [];

for (const [name, make] of scenarios) {
  const baseFn = make(Base);
  const curFn = make(Cur);
  const expected = JSON.stringify(normalize(baseFn()));
  const actual = JSON.stringify(normalize(curFn()));
  if (expected !== actual) {
    throw new Error(`Output mismatch on ${name}`);
  }
  const {baseMs, curMs} = measurePaired(baseFn, curFn);
  const speedup = baseMs / curMs;
  const isSlow = failBelow !== undefined && speedup < failBelow;
  if (isSlow) flagged.push({name, speedup});
  console.log(
    `${name.padEnd(32)} ${fmt(baseMs).padStart(10)} -> ${fmt(curMs).padStart(10)}   ${`${speedup.toFixed(2)}x`.padStart(7)}${isSlow ? '  <-- REGRESSION' : ''}`,
  );
}

if (flagged.length > 0) {
  console.error(`Regressions below ${failBelow}x:`, flagged);
  process.exit(1);
}
