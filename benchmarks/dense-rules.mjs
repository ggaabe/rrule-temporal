import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Run in a fresh process for each build. Keep the queried rules reachable across GC.
if (!global.gc) throw new Error('Run with node --expose-gc');
const packageUrl = process.argv[2]
  ? pathToFileURL(resolve(process.argv[2], 'dist/index.js'))
  : new URL('../dist/index.js', import.meta.url);
const {RRuleTemporal} = await import(packageUrl.href);
const copies = 32;
const range = (length) => Array.from({length}, (_, index) => index);
const everySecond = {byHour: range(24), byMinute: range(60), bySecond: range(60)};

function measure(zone, freq) {
  const start = new RRuleTemporal({
    rruleString: `DTSTART;TZID=${zone}:20250105T235900\nRRULE:FREQ=DAILY;COUNT=1`,
  }).all()[0];
  const options = {freq, dtstart: start, count: 500_000, ...everySecond};
  if (freq === 'WEEKLY') options.byDay = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
  const expected = start.epochNanoseconds + 1_000_000_000n;
  // Warm the runtime and any shared zone data before measuring per-rule work.
  assert.equal(new RRuleTemporal(options).next(start).epochNanoseconds, expected);
  global.gc();
  const initialHeap = process.memoryUsage().heapUsed;
  const begin = performance.now();
  const rules = [];
  for (let copy = 0; copy < copies; copy++) {
    const rule = new RRuleTemporal(options);
    assert.equal(rule.next(start).epochNanoseconds, expected);
    rules.push(rule);
  }
  const msPerRule = (performance.now() - begin) / copies;
  global.gc();
  const retainedBytes = process.memoryUsage().heapUsed - initialHeap;
  for (const rule of rules) assert.equal(rule.next(start).epochNanoseconds, expected);
  return {zone, freq, copies, msPerRule, retainedBytes};
}

for (const zone of ['UTC', 'America/Chicago']) {
  for (const freq of ['DAILY', 'WEEKLY']) console.log(JSON.stringify(measure(zone, freq)));
}
