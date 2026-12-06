import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join, resolve} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {findScenario} from './scenarios.mjs';

const [root, format] = process.argv.slice(2);
const dist = resolve(root, 'dist');
const metrics = {};
const require = createRequire(import.meta.url);

if (format === 'cjs') {
  const filename = join(dist, 'index.cjs');
  const start = performance.now();
  const library = require(filename);
  metrics.importCjs = performance.now() - start;
  assert.equal(typeof library.RRuleTemporal, 'function');
} else {
  const entry = pathToFileURL(join(dist, 'index.js')).href;
  const start = performance.now();
  const {RRuleTemporal} = await import(entry);
  metrics.importEsm = performance.now() - start;
  await measureRules(RRuleTemporal);
}
console.log(JSON.stringify(metrics));

// Each operation returns its normal public result. Check complete results outside
// the timed blocks so materializing a checksum doesn't dominate a cheap query.
function measure(id, run, expected, zone = 'UTC') {
  const result = run();
  const dates = Array.isArray(result) ? result : [result];
  assert.deepEqual(
    dates.map((d) => d.epochMilliseconds),
    expected,
    id,
  );
  assert.ok(
    dates.every((d) => d.timeZoneId === zone),
    id,
  );
  const batch = new Array(32);
  function block(ms) {
    const start = performance.now();
    let count = 0;
    let elapsed;
    do {
      for (let i = 0; i < batch.length; i++) batch[i] = run();
      count += batch.length;
      elapsed = performance.now() - start;
    } while (elapsed < ms);
    assert.ok(
      batch.every((result) => result != null),
      id,
    );
    return (elapsed * 1000) / count;
  }
  block(80);
  metrics[id] = [block(100), block(100), block(100)].sort((a, b) => a - b)[1];
}

async function measureRules(Rule) {
  const weeklyIcs = 'DTSTART;TZID=UTC:20250203T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=780';
  const feb4 = new Date('2025-02-04T12:00Z');
  const feb5 = Date.parse('2025-02-05T09:00Z');
  function queriedRule() {
    const rule = new Rule({rruleString: weeklyIcs, cache: false});
    assert.equal(rule.next(feb4).epochMilliseconds, feb5);
    return rule;
  }
  async function heap() {
    await tick();
    for (let i = 0; i < 3; i++) global.gc();
    return process.memoryUsage().heapUsed;
  }
  for (let i = 0; i < 150; i++) queriedRule();
  const before = await heap();
  globalThis.heldRules = Array.from({length: 3500}, queriedRule);
  metrics.queriedHeap = ((await heap()) - before) / globalThis.heldRules.length;
  globalThis.heldRules = null;
  await heap();

  const dailyIcs = findScenario('daily_30').buildIcs('UTC');
  const days = Array.from({length: 30}, (_, i) => Date.UTC(2023, 1, 21 + i, 23, 59));
  for (const cache of [false, true]) {
    const rule = new Rule({rruleString: dailyIcs, cache});
    measure(cache ? 'dailyCached' : 'dailyAll', () => rule.all(), days);
  }

  const monthEnds = findScenario('monthly_last_weekday_240');
  const monthly = new Rule({rruleString: monthEnds.buildIcs('UTC'), cache: false});
  const weekdays = Array.from({length: monthEnds.expectedCount}, (_, i) => {
    const last = new Date(Date.UTC(2023, 2 + i, 0, 23, 59));
    const day = last.getUTCDay();
    if (day === 0 || day === 6) last.setUTCDate(last.getUTCDate() - (day === 0 ? 2 : 1));
    return last.getTime();
  });
  measure('monthlyLastWeekday', () => monthly.all(), weekdays);

  // pg-boss anchors bare rules on 1970-01-01 and rebuilds one for each poll.
  // Its public window excludes the lower bound and includes the upper bound.
  function poll(expression, zone, until) {
    const before = new Date(until - 60_000);
    const after = new Date(until + 1);
    const options = {rruleString: 'DTSTART:19700101T000000\nRRULE:' + expression, tzid: zone, strict: true};
    return () => new Rule(options).between(before, after);
  }
  const due = Date.parse('2026-09-07T09:00Z');
  const daily = 'FREQ=DAILY;BYHOUR=9';
  measure('pollEmpty', poll(daily, 'UTC', due + 60_000), []);
  measure('pollDue', poll(daily, 'UTC', due), [due]);
  const chicago = 'America/Chicago';
  const monday = Date.parse('2026-09-07T14:00Z');
  const mwf = 'FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9';
  measure('pollWeeklyEmpty', poll(mwf, chicago, monday + 60_000), [], chicago);
  measure('pollWeekly', poll(mwf, chicago, monday), [monday], chicago);

  const from = new Date('2025-03-01T00:00Z');
  const to = new Date('2025-04-01T00:00Z');
  for (const zone of ['UTC', chicago]) {
    const rule = new Rule({rruleString: weeklyIcs.replace('UTC', zone), cache: false});
    const march = [3, 5, 7, 10, 12, 14, 17, 19, 21, 24, 26, 28, 31];
    const times = march.map((day) => Date.UTC(2025, 2, day, zone === 'UTC' ? 9 : day < 9 ? 15 : 14));
    measure(zone === 'UTC' ? 'monthUtc' : 'monthChicago', () => rule.between(from, to), times, zone);
  }
  const weekly = new Rule({rruleString: weeklyIcs, cache: false});
  const distant = new Date('2029-12-31T12:00Z');
  measure('distantNext', () => weekly.next(distant), [Date.parse('2030-01-02T09:00Z')]);
}
