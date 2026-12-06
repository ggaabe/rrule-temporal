import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import RRulePkg from 'rrule';
import * as Rust from 'rrule-rust';

import { RRuleTemporal } from '../dist/index.js';
import { SCENARIOS, TIMEZONES } from './scenarios.mjs';

const { rrulestr } = RRulePkg;

const DEFAULTS = {
  warmupMs: 200,
  sampleMs: 200,
  samples: 5,
};

function parseArgs(argv) {
  const args = { ...DEFAULTS };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token?.startsWith('--')) continue;

    const [rawKey, rawValue] = token.slice(2).split('=');
    const key = rawKey?.trim();
    const value = rawValue ?? argv[i + 1];

    if (!key || value == null) continue;
    if (rawValue == null) i += 1;

    if (key === 'warmup-ms') args.warmupMs = Number(value);
    if (key === 'sample-ms') args.sampleMs = Number(value);
    if (key === 'samples') args.samples = Number(value);
  }

  return args;
}

function assertCount(label, actual, expected) {
  if (actual !== expected) {
    throw new Error(`${label} returned ${actual} occurrences, expected ${expected}`);
  }
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const midpoint = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0 ? (sorted[midpoint - 1] + sorted[midpoint]) / 2 : sorted[midpoint];
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;

  return {
    mean,
    median,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    stddev: Math.sqrt(variance),
  };
}

function sampleOps(fn, durationMs) {
  let iterations = 0;
  const start = performance.now();
  let elapsedMs;
  do {
    fn();
    iterations++;
    elapsedMs = performance.now() - start;
  } while (elapsedMs < durationMs);
  return iterations * 1000 / elapsedMs;
}

function measure(fn, config) {
  sampleOps(fn, config.warmupMs);
  const ops = Array.from({ length: config.samples }, () => sampleOps(fn, config.sampleMs));
  return { opsPerSec: summarize(ops), nsPerOp: summarize(ops.map(value => 1e9 / value)) };
}

function buildBenchmarks(ics, expectedCount) {
  const temporalNoCache = new RRuleTemporal({ rruleString: ics, cache: false });
  const temporalCached = new RRuleTemporal({ rruleString: ics });
  temporalCached.all();

  const nodeNoCache = rrulestr(ics, { forceset: true, cache: false });
  const nodeCached = rrulestr(ics, { forceset: true, cache: true });
  nodeCached.all();

  const rustNoCache = Rust.RRuleSet.fromString(ics);
  rustNoCache.cache.disable();

  const rustCached = Rust.RRuleSet.fromString(ics);
  rustCached.all();

  return [
    {
      library: 'rrule-temporal',
      cache: 'off',
      fn: () => assertCount('rrule-temporal', temporalNoCache.all().length, expectedCount),
    },
    {
      library: 'rrule-temporal',
      cache: 'on',
      fn: () => assertCount('rrule-temporal (cache)', temporalCached.all().length, expectedCount),
    },
    {
      library: 'rrule',
      cache: 'off',
      fn: () => assertCount('rrule', nodeNoCache.all().length, expectedCount),
    },
    {
      library: 'rrule',
      cache: 'on',
      fn: () => assertCount('rrule (cache)', nodeCached.all().length, expectedCount),
    },
    {
      library: 'rrule-rust',
      cache: 'off',
      fn: () => assertCount('rrule-rust', rustNoCache.all().length, expectedCount),
    },
    {
      library: 'rrule-rust',
      cache: 'on',
      fn: () => assertCount('rrule-rust (cache)', rustCached.all().length, expectedCount),
    },
  ];
}

function formatNumber(value, fractionDigits = 0) {
  return new Intl.NumberFormat('en-US', {
    maximumFractionDigits: fractionDigits,
    minimumFractionDigits: fractionDigits,
  }).format(value);
}

function formatOps(value) {
  return formatNumber(value, value >= 100 ? 0 : 1);
}

function formatUs(value) {
  return formatNumber(value / 1e3, value / 1e3 >= 100 ? 0 : 1);
}

function printSuiteTable(title, rows) {
  const baseline = rows.find((row) => row.library === 'rrule-temporal');
  const baselineMedian = baseline?.stats.opsPerSec.median ?? null;

  console.log(`\n## ${title}`);
  console.log('');
  console.log('| Library | Cache | Median ops/s | Mean ops/s | Median us/op | vs rrule-temporal |');
  console.log('| --- | --- | ---: | ---: | ---: | ---: |');

  for (const row of rows) {
    const median = row.stats.opsPerSec.median;
    const relative = baselineMedian ? `${formatNumber(median / baselineMedian, 2)}x` : 'n/a';
    console.log(
      `| ${row.library} | ${row.cache} | ${formatOps(median)} | ${formatOps(
        row.stats.opsPerSec.mean,
      )} | ${formatUs(row.stats.nsPerOp.median)} | ${relative} |`,
    );
  }
}

function printSummary(results) {
  console.log(`# RRULE Benchmark Comparison`);
  console.log('');
  console.log(
    `Config: warmup ${results.config.warmupMs} ms, sample ${results.config.sampleMs} ms, samples ${results.config.samples}.`,
  );
  console.log('');
  console.log(
    `Cached variants for all three libraries are pre-warmed before timing; uncached rows measure recurrence generation and occurrence materialization.`,
  );

  for (const suite of results.suites) {
    printSuiteTable(
      `${suite.scenario.label} | ${suite.timezone.label}`,
      suite.rows,
    );
  }
}

function compareRRuleJs(config) {
  // RRule.js interprets named-zone results relative to the process time zone.
  process.env.TZ = 'UTC';
  const weeklyMeeting = {
    label: '8 weekly occurrences',
    expectedCount: 8,
    buildIcs: zone => `DTSTART;TZID=${zone}:20250203T090000\nRRULE:FREQ=WEEKLY;COUNT=8`,
  };
  const yearlyLastWeekday = {
    label: '100 annual last weekdays',
    expectedCount: 100,
    buildIcs: zone => `DTSTART;TZID=${zone}:20250203T090000\nRRULE:FREQ=YEARLY;COUNT=100;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1`,
  };
  console.log(`Node ${process.version}, ${config.samples} × ${config.sampleMs} ms, warmup ${config.warmupMs} ms, TZ=UTC`);
  console.log('| Uncached all() | Time zone | rrule-temporal ops/s | RRule.js ops/s | Speedup |');
  console.log('| --- | --- | ---: | ---: | ---: |');
  for (const scenario of [weeklyMeeting, ...SCENARIOS, yearlyLastWeekday]) {
    for (const { id: zone } of TIMEZONES) {
      const ics = scenario.buildIcs(zone);
      const temporal = new RRuleTemporal({ rruleString: ics, cache: false });
      const rrule = rrulestr(ics, { cache: false });
      const reference = rrule.all().map(date => date.getTime());
      assert.equal(reference.length, scenario.expectedCount);
      assert.deepEqual(temporal.all().map(date => date.epochMilliseconds), reference, `${scenario.label} ${zone}`);

      const calls = [
        () => assertCount('rrule-temporal', temporal.all().length, reference.length),
        () => assertCount('RRule.js', rrule.all().length, reference.length),
      ];
      const samples = [[], []];
      for (const call of calls) sampleOps(call, config.warmupMs);
      for (let i = 0; i < config.samples; i++) {
        for (const index of [i % 2, 1 - i % 2]) {
          samples[index].push(sampleOps(calls[index], config.sampleMs));
        }
      }
      const [ours, theirs] = samples.map(values => summarize(values).median);
      console.log(`| ${scenario.label} | ${zone} | ${formatOps(ours)} | ${formatOps(theirs)} | ${(ours / theirs).toFixed(2)}× |`);
    }
  }
}

function main() {
  const args = process.argv.slice(2);
  const config = parseArgs(args.filter(arg => arg !== '--rrulejs'));
  if (args.includes('--rrulejs')) return compareRRuleJs(config);
  const suites = [];

  for (const scenario of SCENARIOS) {
    for (const timezone of TIMEZONES) {
      const ics = scenario.buildIcs(timezone.id);
      const rows = [];

      for (const benchmark of buildBenchmarks(ics, scenario.expectedCount)) {
        rows.push({
          ...benchmark,
          stats: measure(benchmark.fn, config),
        });
      }

      suites.push({
        scenario,
        timezone,
        rows,
      });
    }
  }

  printSummary({ config, suites });
}

main();
