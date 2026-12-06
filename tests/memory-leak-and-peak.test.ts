import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

describe('memory safety: constrained-heap peak usage and GC reclamation', () => {
  test('dense unbounded queries, long streams, and rule churn stay within a 64 MiB heap with zero leaked instances', () => {
    const fixture = fileURLToPath(new URL('./fixtures/memory-leak-and-peak-child.mjs', import.meta.url));
    const output = execFileSync(process.execPath, ['--expose-gc', '--max-old-space-size=64', fixture], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    const report = JSON.parse(output) as {
      retainedRefs: number;
      steadyDeltaKB: number;
      liveRulesKiB: number;
    };

    expect(report.retainedRefs).toBe(0);
    // Steady-state delta across 1,000 churned rules (spanning >256 step deltas) must stay flat.
    expect(report.steadyDeltaKB).toBeLessThan(2_048);
    // Holding 120 rules with a single annual selection previously retained over 6 MiB.
    expect(report.liveRulesKiB).toBeLessThan(2_048);
  });
});
