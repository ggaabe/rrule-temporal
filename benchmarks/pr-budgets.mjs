// A slowdown must exceed both a percentage and a cost per operation.
const query = {unit: 'µs', percent: 10, absolute: 1};
const startup = {unit: 'ms', percent: 15, absolute: 1};
export const budgets = {
  importEsm: {label: 'Fresh ESM import', ...startup},
  importCjs: {label: 'Fresh CJS require', ...startup},
  dailyAll: {label: 'Daily × 30, uncached all', ...query},
  dailyCached: {label: 'Daily × 30, cached all', ...query, absolute: 0.05},
  monthlyLastWeekday: {label: 'Monthly last weekday × 240', ...query},
  pollEmpty: {label: 'Daily UTC, empty poll', ...query},
  pollDue: {label: 'Daily UTC, due poll', ...query},
  pollWeeklyEmpty: {label: 'Weekly Chicago, empty poll', ...query},
  pollWeekly: {label: 'Weekly Chicago, due poll', ...query},
  monthUtc: {label: 'Weekly UTC, month window', ...query},
  monthChicago: {label: 'Weekly Chicago, DST month', ...query},
  distantNext: {label: 'Weekly UTC, distant next', ...query},
  queriedHeap: {label: 'Live queried weekly rule', unit: 'B/rule', percent: 15, absolute: 512},
};

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
}

export function assess(pairs, id, budget) {
  const samples = pairs.map(({base, control, head}) => {
    const a = base[id],
      b = head[id],
      c = control[id];
    if (![a, b, c].every((x) => Number.isFinite(x) && x > 0)) throw Error('Invalid measurement for ' + id);
    return {
      base: a,
      head: b,
      delta: b - a,
      percent: (100 * (b - a)) / a,
      noise: Math.abs(c - a),
      noisePercent: (100 * Math.abs(c - a)) / a,
    };
  });
  const m = (key) => median(samples.map((s) => s[key]));
  const delta = m('delta'),
    percent = m('percent'),
    noisePercent = m('noisePercent');
  const over = delta > budget.absolute && percent > budget.percent;
  const noisy = m('noise') > budget.absolute && noisePercent > budget.percent;
  return {
    base: m('base'),
    head: m('head'),
    delta,
    percent,
    noisePercent,
    over,
    noisy,
    clear: over && percent > 2 * noisePercent,
  };
}

export function verdict(first, repeat) {
  if (!repeat) return first.over || first.noisy ? 'repeat' : 'pass';
  if (first.clear && repeat.clear) return 'regression';
  if ((first.over || first.noisy) && (repeat.over || repeat.noisy)) return 'inconclusive';
  if (first.over || repeat.over || first.noisy || repeat.noisy) return 'unconfirmed';
  return 'pass';
}
