import {spawnSync} from 'node:child_process';
import {appendFileSync, writeFileSync} from 'node:fs';
import {cpus, platform, arch} from 'node:os';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {assess, budgets, verdict} from './pr-budgets.mjs';

const {values} = parseArgs({
  options: {
    baseline: {type: 'string'},
    candidate: {type: 'string', default: '.'},
    json: {type: 'string'},
  },
});
if (!values.baseline)
  throw Error(
    'Usage: node benchmarks/pr-compare.mjs --baseline <built checkout> [--candidate <built checkout>] [--json <file>]',
  );
const base = resolve(values.baseline),
  head = resolve(values.candidate);
const roots = {base, control: base, head};
const worker = fileURLToPath(new URL('./pr-workloads.mjs', import.meta.url));
const orders = [
  ['base', 'head', 'control'],
  ['control', 'head', 'base'],
  ['head', 'control', 'base'],
  ['base', 'control', 'head'],
  ['control', 'base', 'head'],
  ['head', 'base', 'control'],
];

function revision(root) {
  const git = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], {encoding: 'utf8'});
  return git.status === 0 ? git.stdout.trim() : null;
}
const report = {
  node: process.version,
  v8: process.versions.v8,
  platform: platform(),
  arch: arch(),
  cpu: cpus()[0].model,
  base: revision(base),
  head: revision(head),
  budgets,
  rounds: [],
  verdicts: {},
};

function sample(root, format) {
  const run = spawnSync(process.execPath, ['--expose-gc', worker, root, format], {
    encoding: 'utf8',
    timeout: 90_000,
    env: {...process.env, TZ: 'UTC', NODE_DISABLE_COMPILE_CACHE: '1'},
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw Error(`Worker failed for ${root} (${format})\n${run.stderr}`);
  return JSON.parse(run.stdout);
}

function round(sequence) {
  const pairs = [];
  const result = {pairs};
  report.rounds.push(result);
  for (const order of sequence) {
    const pair = {order};
    pairs.push(pair);
    for (const role of order) {
      pair[role] = {...sample(roots[role], 'cjs'), ...sample(roots[role], 'esm')};
    }
  }
  result.metrics = Object.fromEntries(Object.entries(budgets).map(([id, budget]) => [id, assess(pairs, id, budget)]));
  return result.metrics;
}

const lines = ['### PR performance on Node ' + process.version, ''];
try {
  const first = round(orders);
  const needsRepeat = Object.values(first).some((value) => verdict(value) === 'repeat');
  if (needsRepeat) console.log('Repeating in fresh processes to check a budget crossing or noisy control.');
  const repeat = needsRepeat ? round([...orders].reverse()) : null;
  for (const id of Object.keys(budgets)) {
    report.verdicts[id] = verdict(first[id], repeat?.[id]);
    if (['regression', 'inconclusive'].includes(report.verdicts[id])) process.exitCode = 1;
  }
  for (const [index, {metrics}] of report.rounds.entries()) {
    lines.push(
      `Round ${index + 1}. Paired changes are positive when the candidate costs more.`,
      '',
      '| Workload | Unit | Base | PR | Paired change | A/A noise¹ | Decision |',
      '| --- | --- | ---: | ---: | ---: | ---: | --- |',
    );
    for (const [id, {label, unit}] of Object.entries(budgets)) {
      const {base, head, delta, percent, noisePercent} = metrics[id];
      const value = (x) => x.toFixed(unit === 'B/rule' ? 0 : 3);
      lines.push(
        `| ${label} | ${unit} | ${value(base)} | ${value(head)} | ${value(delta)} (${percent.toFixed(1)}%) | ${noisePercent.toFixed(1)}% | ${report.verdicts[id]} |`,
      );
    }
    lines.push('');
  }
  lines.push('¹ Median absolute difference between two fresh processes running the base, relative to the base.');
} catch (error) {
  report.error = String(error);
  lines.push('Measurement failed.', '', '```', report.error, '```');
  process.exitCode = 1;
} finally {
  const markdown = lines.join('\n') + '\n';
  console.log(markdown);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 2) + '\n');
}
