import {Temporal, isNativeTemporal} from './temporal-impl';

const MS_PER_SECOND = 1_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

// temporal-polyfill's forward transition search stops about three years past
// the later of its starting instant and the current time, so `null` there only
// means "none within that horizon". Resume well inside it rather than at it.
const POLYFILL_RESUME_STEP_MS = 180 * MS_PER_DAY;
// Extra coverage built around requested instants so tables rarely rebuild.
const COVERAGE_MARGIN_MS = 400 * MS_PER_DAY;
// A UTC offset can never exceed ±18h (RFC 5545 / Temporal both cap at ±14h in
// practice), so probes ±30h from a wall time bracket its possible instants.
const PROBE_DISTANCE_MS = 30 * MS_PER_HOUR;
// Temporal instants lie within ±10^8 days of the epoch.
const MAX_EPOCH_MS = 8_640_000_000_000_000;

export interface WallResolution {
  epochMs: number;
  /** True when the wall time falls in a DST gap and was pushed forward. */
  pushed: boolean;
}

function parseFixedOffsetMs(tzid: string): number | null {
  if (tzid === 'UTC' || tzid === 'Etc/UTC' || tzid === 'Etc/GMT') return 0;
  const match = /^([+-])(\d{2}):?(\d{2})(?::?(\d{2}))?$/.exec(tzid);
  if (!match) return null;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * ((Number(match[2]) * 60 + Number(match[3])) * 60 + Number(match[4] ?? 0)) * MS_PER_SECOND;
}

/**
 * Resolves IANA time zone offsets with a lazily built transition table, so
 * hot loops can convert between wall-clock time and epoch time in O(log n)
 * integer operations instead of going through a Temporal implementation.
 *
 * Wall-clock times are represented as "milliseconds since 1970-01-01T00:00
 * as if the local time were UTC" — the natural output of integer calendar
 * math and `Date.UTC`.
 */
export class ZoneOffsetResolver {
  private readonly fixedOffsetMs: number | null;
  /** transitions[i] is the instant at which offsets[i + 1] takes effect. */
  private transitions: number[] = [];
  private offsets: number[] = [];
  private coverStart = 0;
  private coverEnd = 0;
  private covered = false;
  // O(1) last-regime caches derived purely from (transitions, offsets, coverStart, coverEnd).
  // Half-open [start, end) intervals; initialized empty (start > end) and invalidated on growth.
  private cacheEpochStart = 1;
  private cacheEpochEnd = 0;
  private cacheEpochOffsetMs = 0;
  private cacheWallStart = 1;
  private cacheWallEnd = 0;
  private cacheWallOffsetMs = 0;
  // A fresh schedule can alternate between a historical DTSTART and today's
  // poll. Keep one proven wall interval from the last disjoint window. Its
  // numeric bounds and offset are valid independently of the transition table.
  private previousWallStart = 1;
  private previousWallEnd = 0;
  private previousWallOffsetMs = 0;

  constructor(private readonly tzid: string) {
    this.fixedOffsetMs = parseFixedOffsetMs(tzid);
  }

  private invalidateCaches(): void {
    this.cacheEpochStart = 1;
    this.cacheEpochEnd = 0;
    this.cacheWallStart = 1;
    this.cacheWallEnd = 0;
  }

  private zonedAt(epochMs: number): Temporal.ZonedDateTime {
    return new Temporal.ZonedDateTime(BigInt(epochMs) * 1_000_000n, this.tzid);
  }

  private ensureCoverage(fromMs: number, toMs: number): void {
    if (this.fixedOffsetMs !== null) return;
    if (this.covered && fromMs >= this.coverStart && toMs <= this.coverEnd) return;

    // Extensions scan only the newly covered span, so the margin alone
    // amortizes them. Grow only toward the request: growing both ends on every
    // miss doubled the table away from the queries.
    // For distant, disjoint requests start a new window around the requested span.
    // Sparse recurrences never visit the intervening transitions.
    const newWindow =
      !this.covered || fromMs > this.coverEnd + COVERAGE_MARGIN_MS || toMs < this.coverStart - COVERAGE_MARGIN_MS;
    let newStart = newWindow || fromMs < this.coverStart ? fromMs - COVERAGE_MARGIN_MS : this.coverStart;
    let newEnd = newWindow || toMs > this.coverEnd ? toMs + COVERAGE_MARGIN_MS : this.coverEnd;
    // Margins and growth must not push an in-range request out of range.
    newStart = Math.max(newStart, Math.min(fromMs, -MAX_EPOCH_MS));
    newEnd = Math.min(newEnd, Math.max(toMs, MAX_EPOCH_MS));
    // Transition instants are second-aligned. Carrying the requesting
    // occurrence's milliseconds into the binary search shifts every boundary.
    newStart = Math.floor(newStart / MS_PER_SECOND) * MS_PER_SECOND;
    newEnd = Math.ceil(newEnd / MS_PER_SECOND) * MS_PER_SECOND;

    if (newWindow) {
      const table = this.scan(newStart, newEnd);
      if (this.cacheWallStart < this.cacheWallEnd) {
        this.previousWallStart = this.cacheWallStart;
        this.previousWallEnd = this.cacheWallEnd;
        this.previousWallOffsetMs = this.cacheWallOffsetMs;
      }
      this.transitions = table.transitions;
      this.offsets = table.offsets;
    } else {
      // Scan only the newly covered spans and splice them onto the table.
      if (newStart < this.coverStart) {
        const head = this.scan(newStart, this.coverStart);
        this.transitions = head.transitions.concat(this.transitions);
        this.offsets = head.offsets.concat(this.offsets.slice(1));
      }
      if (newEnd > this.coverEnd) {
        const tail = this.scan(this.coverEnd, newEnd);
        for (let i = 0; i < tail.transitions.length; i++) {
          this.transitions.push(tail.transitions[i]!);
        }
        for (let i = 1; i < tail.offsets.length; i++) {
          this.offsets.push(tail.offsets[i]!);
        }
      }
    }
    this.coverStart = newStart;
    this.coverEnd = newEnd;
    this.covered = true;
    this.invalidateCaches();
  }

  /**
   * Transitions in (startMs, endMs], with offsets[0] in effect at startMs.
   * Reads them from the Temporal implementation that constructs this
   * library's values, so the table agrees with every ZonedDateTime emitted.
   * Probing Intl directly can disagree with the polyfill, whose own sampling
   * misses some short regimes (e.g. Morocco's Ramadan offsets), and costs a
   * formatToParts() call per day of coverage.
   */
  private scan(startMs: number, endMs: number): {transitions: number[]; offsets: number[]} {
    let cursor = this.zonedAt(startMs);
    const transitions: number[] = [];
    const offsets = [cursor.offsetNanoseconds / 1_000_000];
    while (true) {
      const next = cursor.getTimeZoneTransition('next');
      if (next) {
        if (next.epochMilliseconds > endMs) break;
        transitions.push(next.epochMilliseconds);
        offsets.push(next.offsetNanoseconds / 1_000_000);
        cursor = next;
        continue;
      }
      if (isNativeTemporal) break;
      const resumeMs =
        Math.ceil((Math.max(cursor.epochMilliseconds, Date.now()) + POLYFILL_RESUME_STEP_MS) / MS_PER_SECOND) *
        MS_PER_SECOND;
      if (resumeMs >= endMs || resumeMs > MAX_EPOCH_MS) break;
      const resumed = this.zonedAt(resumeMs);
      const lastOffset = offsets[offsets.length - 1]!;
      if (resumed.offsetNanoseconds / 1_000_000 !== lastOffset) {
        // Only reachable if the polyfill's search horizon shrinks below the
        // resume step: bisect to the second for the transition it skipped.
        let lo = cursor.epochMilliseconds;
        let hi = resumeMs;
        while (hi - lo > MS_PER_SECOND) {
          let mid = lo + Math.floor((hi - lo) / 2 / MS_PER_SECOND) * MS_PER_SECOND;
          if (mid <= lo) mid = lo + MS_PER_SECOND;
          if (this.zonedAt(mid).offsetNanoseconds / 1_000_000 === lastOffset) lo = mid;
          else hi = mid;
        }
        transitions.push(hi);
        offsets.push(this.zonedAt(hi).offsetNanoseconds / 1_000_000);
      }
      cursor = resumed;
    }
    return {transitions, offsets};
  }

  private upperBoundTransition(epochMs: number): number {
    const transitions = this.transitions;
    let lo = 0;
    let hi = transitions.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (transitions[mid]! <= epochMs) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  private updateEpochCache(idx: number): void {
    const transitions = this.transitions;
    const start = idx > 0 ? transitions[idx - 1]! : this.coverStart;
    const end = idx < transitions.length ? transitions[idx]! : this.coverEnd;
    if (start < end) {
      this.cacheEpochStart = start;
      this.cacheEpochEnd = end;
      this.cacheEpochOffsetMs = this.offsets[idx]!;
    }
  }

  private offsetMsAtCovered(epochMs: number): number {
    if (epochMs >= this.cacheEpochStart && epochMs < this.cacheEpochEnd) {
      return this.cacheEpochOffsetMs;
    }
    const idx = this.upperBoundTransition(epochMs);
    this.updateEpochCache(idx);
    return this.offsets[idx]!;
  }

  /**
   * Cache a well-separated regime's safe wall-clock bracket [wallStart, wallEnd).
   * Inside this interval, every wall time resolves unambiguously (or as the
   * earlier side of a fall-back fold) to `wallMs - offsets[idx]`, with no gaps.
   * Short regimes (within 2 * PROBE_DISTANCE_MS of an adjacent transition) are
   * left uncached so the exact two-probe path handles them.
   */
  private updateWallCache(idx: number): void {
    const transitions = this.transitions;
    const offsets = this.offsets;
    const len = transitions.length;
    const minGap = 2 * PROBE_DISTANCE_MS;
    const offset = offsets[idx]!;

    let wallStart: number;
    if (idx === 0) {
      wallStart = this.coverStart + PROBE_DISTANCE_MS;
    } else {
      const prevT = transitions[idx - 1]!;
      const prevSpan = idx === 1 ? prevT - this.coverStart : prevT - transitions[idx - 2]!;
      const currSpan = idx === len ? this.coverEnd - prevT : transitions[idx]! - prevT;
      if (prevSpan <= minGap || currSpan <= minGap) return;
      const prevOffset = offsets[idx - 1]!;
      wallStart = Math.max(this.coverStart + PROBE_DISTANCE_MS, prevT + (prevOffset > offset ? prevOffset : offset));
    }

    let wallEnd: number;
    if (idx === len) {
      wallEnd = this.coverEnd - PROBE_DISTANCE_MS;
    } else {
      const nextT = transitions[idx]!;
      const currSpan = idx === 0 ? nextT - this.coverStart : nextT - transitions[idx - 1]!;
      const nextSpan = idx + 1 === len ? this.coverEnd - nextT : transitions[idx + 1]! - nextT;
      if (currSpan <= minGap || nextSpan <= minGap) return;
      wallEnd = Math.min(this.coverEnd - PROBE_DISTANCE_MS, nextT + offset);
    }

    if (wallStart < wallEnd) {
      this.cacheWallStart = wallStart;
      this.cacheWallEnd = wallEnd;
      this.cacheWallOffsetMs = offset;
    }
  }

  offsetMsAt(epochMs: number): number {
    if (this.fixedOffsetMs !== null) return this.fixedOffsetMs;
    if (epochMs >= this.cacheEpochStart && epochMs < this.cacheEpochEnd) {
      return this.cacheEpochOffsetMs;
    }
    this.ensureCoverage(epochMs, epochMs);
    const idx = this.upperBoundTransition(epochMs);
    this.updateEpochCache(idx);
    return this.offsets[idx]!;
  }

  /** The first transition instant in (fromEpochMs, toEpochMs], if any. */
  nextTransitionAfter(fromEpochMs: number, toEpochMs: number): number | undefined {
    if (this.fixedOffsetMs !== null) return undefined;
    if (fromEpochMs >= this.cacheEpochStart && toEpochMs < this.cacheEpochEnd) {
      return undefined;
    }
    this.ensureCoverage(fromEpochMs, toEpochMs);
    const idx = this.upperBoundTransition(fromEpochMs);
    this.updateEpochCache(idx);
    const transition = this.transitions[idx];
    return transition !== undefined && transition <= toEpochMs ? transition : undefined;
  }

  /**
   * Zero-allocation wall-clock resolution. Returns the resolved epoch
   * milliseconds using RFC 5545 ('compatible') disambiguation, or `NaN` when
   * `wallMs` falls inside a DST gap.
   */
  resolveWallEpochMs(wallMs: number): number {
    if (this.fixedOffsetMs !== null) {
      return wallMs - this.fixedOffsetMs;
    }
    if (wallMs >= this.cacheWallStart && wallMs < this.cacheWallEnd) {
      return wallMs - this.cacheWallOffsetMs;
    }
    if (wallMs >= this.previousWallStart && wallMs < this.previousWallEnd) {
      return wallMs - this.previousWallOffsetMs;
    }
    return this.resolveWallUsingTable(wallMs);
  }

  private resolveWallUsingTable(wallMs: number): number {
    this.ensureCoverage(wallMs - PROBE_DISTANCE_MS, wallMs + PROBE_DISTANCE_MS);

    const offsetBefore = this.offsetMsAtCovered(wallMs - PROBE_DISTANCE_MS);
    const epochWithBefore = wallMs - offsetBefore;
    const idxBefore = this.upperBoundTransition(epochWithBefore);
    if (this.offsets[idxBefore]! === offsetBefore) {
      this.updateWallCache(idxBefore);
      return epochWithBefore;
    }

    const offsetAfter = this.offsetMsAtCovered(wallMs + PROBE_DISTANCE_MS);
    const epochWithAfter = wallMs - offsetAfter;
    const idxAfter = this.upperBoundTransition(epochWithAfter);
    if (this.offsets[idxAfter]! === offsetAfter) {
      this.updateWallCache(idxAfter);
      return epochWithAfter;
    }

    return Number.NaN;
  }

  /**
   * If every wall-clock time in [fromWallMs, toWallMs] resolves cleanly with
   * a single constant UTC offset (no DST gap and no offset change), returns
   * that offset in milliseconds; otherwise returns `NaN`.
   */
  wallSpanConstantOffsetMs(fromWallMs: number, toWallMs: number): number {
    if (this.fixedOffsetMs !== null) return this.fixedOffsetMs;
    if (fromWallMs >= this.cacheWallStart && toWallMs < this.cacheWallEnd) {
      return this.cacheWallOffsetMs;
    }
    if (fromWallMs >= this.previousWallStart && toWallMs < this.previousWallEnd) {
      return this.previousWallOffsetMs;
    }
    // Resolve against the table so a span starting inside the saved interval
    // and ending outside it can establish a new bracket for the whole span.
    const probe = this.resolveWallUsingTable(fromWallMs);
    if (!Number.isNaN(probe) && fromWallMs >= this.cacheWallStart && toWallMs < this.cacheWallEnd) {
      return this.cacheWallOffsetMs;
    }
    return Number.NaN;
  }

  /**
   * Resolve a local wall-clock time to an instant using RFC 5545 semantics
   * (Temporal's 'compatible' disambiguation): ambiguous times take the
   * earlier interpretation, skipped times are pushed forward past the gap.
   */
  epochMsForWall(wallMs: number): WallResolution {
    if (this.fixedOffsetMs !== null) {
      return {epochMs: wallMs - this.fixedOffsetMs, pushed: false};
    }
    if (wallMs >= this.cacheWallStart && wallMs < this.cacheWallEnd) {
      return {epochMs: wallMs - this.cacheWallOffsetMs, pushed: false};
    }
    if (wallMs >= this.previousWallStart && wallMs < this.previousWallEnd) {
      return {epochMs: wallMs - this.previousWallOffsetMs, pushed: false};
    }
    this.ensureCoverage(wallMs - PROBE_DISTANCE_MS, wallMs + PROBE_DISTANCE_MS);

    const offsetBefore = this.offsetMsAtCovered(wallMs - PROBE_DISTANCE_MS);
    const epochWithBefore = wallMs - offsetBefore;
    const idxBefore = this.upperBoundTransition(epochWithBefore);
    if (this.offsets[idxBefore]! === offsetBefore) {
      this.updateWallCache(idxBefore);
      // Unambiguous, or the earlier of two interpretations (fold).
      return {epochMs: epochWithBefore, pushed: false};
    }

    const offsetAfter = this.offsetMsAtCovered(wallMs + PROBE_DISTANCE_MS);
    const epochWithAfter = wallMs - offsetAfter;
    const idxAfter = this.upperBoundTransition(epochWithAfter);
    if (this.offsets[idxAfter]! === offsetAfter) {
      this.updateWallCache(idxAfter);
      return {epochMs: epochWithAfter, pushed: false};
    }

    // DST gap: push forward using the pre-transition offset.
    return {epochMs: epochWithBefore, pushed: true};
  }

  /**
   * True if any supplied wall-clock time of day can fall inside a DST gap for
   * any transition within [fromEpochMs, toEpochMs]. A skipped time changes
   * candidate ranks. Callers defer to checked generation to omit it before
   * applying BYSETPOS or COUNT.
   */
  timeOfDayMayHitGap(
    times: number | {firstAtOrAfter(offset: number): number},
    fromEpochMs: number,
    toEpochMs: number,
  ): boolean {
    if (this.fixedOffsetMs !== null) return false;
    if (fromEpochMs > this.cacheEpochStart && toEpochMs < this.cacheEpochEnd) {
      return false;
    }
    this.ensureCoverage(fromEpochMs, toEpochMs);
    const transitions = this.transitions;
    let first = 0;
    let last = transitions.length;
    while (first < last) {
      const mid = (first + last) >> 1;
      if (transitions[mid]! < fromEpochMs) first = mid + 1;
      else last = mid;
    }
    for (let i = first; i < transitions.length && transitions[i]! <= toEpochMs; i++) {
      const transition = transitions[i]!;
      const offsetBefore = this.offsets[i]!;
      const offsetAfter = this.offsets[i + 1]!;
      const gapMs = offsetAfter - offsetBefore;
      if (gapMs <= 0) continue; // fall-back transitions create folds, not gaps
      const gapStartTod = (((transition + offsetBefore) % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY;
      // Test the first slot at or after the start, including tomorrow's first
      // slot when the gap crosses midnight. The gap's end is exclusive.
      const firstSlot =
        typeof times === 'number'
          ? times < gapStartTod
            ? times + MS_PER_DAY
            : times
          : times.firstAtOrAfter(gapStartTod);
      if (firstSlot < gapStartTod + gapMs) return true;
    }
    return false;
  }
}

const resolverCache = new Map<string, ZoneOffsetResolver>();

export function getZoneOffsetResolver(tzid: string): ZoneOffsetResolver {
  let resolver = resolverCache.get(tzid);
  if (!resolver) {
    resolver = new ZoneOffsetResolver(tzid);
    resolverCache.set(tzid, resolver);
  }
  return resolver;
}
