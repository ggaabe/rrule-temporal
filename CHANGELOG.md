# Changelog

## 2.4.0 (2026-12-30)

- Added Hijri and Coptic recurrence calendars ([#176](https://github.com/ggaabe/rrule-temporal/pull/176)).
  `RSCALE=ISLAMIC` selects Umm al-Qura. Calculated dates can differ from
  local moon sightings. Coptic rules can select the 13th month with
  `BYMONTH=13`. Earlier versions treated these calendars as Gregorian.
- Corrected how Hebrew, Chinese and Indian rules combine calendar filters.
  For example, `BYMONTHDAY=1,2,3;BYDAY=TU` now selects only Tuesdays among
  those three days. Hebrew and Chinese rules also retain day numbers through
  385 and week numbers through 55, including positions counted from the end
  of the year. These corrections can change existing schedules. See the
  [calendar notes](README.md#supported-calendars).
- Fixed `EXDATE` and `RDATE` handling when `dtstart` is supplied separately.
  Dates from the string and the options now work together ([#180](https://github.com/ggaabe/rrule-temporal/pull/180)).
- Fixed round trips for fixed-offset time zones such as `+05:30`, including
  strings saved by earlier versions ([#175](https://github.com/ggaabe/rrule-temporal/pull/175)).
- `toText()` now keeps weekdays on multi-week schedules, shows the `UNTIL`
  date in the start time zone, and distinguishes negative positions such as
  the last and second-to-last Friday ([#177](https://github.com/ggaabe/rrule-temporal/pull/177),
  [#178](https://github.com/ggaabe/rrule-temporal/pull/178), [#179](https://github.com/ggaabe/rrule-temporal/pull/179)).
- `toText()` now uses month numbers for supported non-Gregorian calendars
  and leap months. For example, a Coptic rule with `BYMONTH=13` reads
  “in month 13”.

## 2.3.2 (2026-12-14)

- Fixed yearly rules with `BYWEEKNO` losing matching dates in early January
  when the rule or a query starts in the new year
  ([#173](https://github.com/ggaabe/rrule-temporal/issues/173)). For example,
  January 1, 2027 is a Friday in week 53 of 2026. `next()`, `between()`,
  `matches()` and `occursOn()` now agree with `all()` on that date.
- With `BYWEEKNO`, `INTERVAL` and `BYSETPOS` now use the calendar year of
  each matching date. Starting January 2, 2024, Tuesdays in week 1 every
  other year include December 31, 2024 and skip December 30, 2025.
  Thanks to @lo5 for the report.
- Fixed monthly and yearly rules with `RSCALE` and an explicit `BYMONTHDAY`
  ([#170](https://github.com/ggaabe/rrule-temporal/issues/170)).
  `SKIP` now adjusts each invalid day before `BYDAY` and `BYSETPOS`. For example,
  `BYMONTHDAY=31,15` with `SKIP=BACKWARD` yields April 15 and 30. In April,
  `-31` moves back to March 31 or forward to April 1. Thanks to @lo5 for
  the report.
- Fixed ordering when adjacent months select different times on the same
  date. `COUNT` and iterators see the earlier time first. Dates shifted back
  onto `UNTIL` or the end of an inclusive `between()` window are included.
- Sped up Gregorian calendar queries and time zone calculations
  ([#169](https://github.com/ggaabe/rrule-temporal/pull/169)). Across 11
  runtimes, finding yearly last weekdays was 4.31–8.90× faster than 2.3.1.
  On Node 24, a Chicago `occursOn()` query fell from 13.03 µs to 0.29 µs.
  Expanding 30 daily dates in UTC stayed close to 2.3.1 at 0.98–1.03×.
- The gzipped ESM build measured in #169 grew from 51.3 to 61.4 kB.
  Cold imports took 0.40–0.91 ms longer on Node, and a live weekly rule
  retained 359–420 more bytes after its first query.
  [Benchmark chart](benchmarks/results/pr169-2026-12-06/runtime-performance.png) ·
  [Timings](benchmarks/results/pr169-2026-12-06/runtime-performance.csv) ·
  [Startup and memory](benchmarks/results/pr169-2026-12-06/runtime-startup-heap.csv)

## 2.3.1 (2026-12-04)

- Reduced the time and memory needed to query rules with large `BYHOUR`,
  `BYMINUTE` and `BYSECOND` lists. On Node 24, 32 daily rules with a slot
  every second retained 0.26 MiB after their first query, down from 28.21 MiB.
- Sped up Gregorian weekday and month-day filters. On Node 24, generating
  1,000 yearly last weekdays took 3.33 ms, down from 19.67 ms. Finding the
  next monthly last weekday late in a 9,000-occurrence rule took 4.61 µs,
  down from 19.93 µs.
- Fixed stack overflows when merging large `RDATE` lists and when checking
  long `BYSETPOS` lists on yearly rules. Regression tests cover 150,000
  entries in each case.
- Two uncached weekly `all()` benchmarks generating 780 and 1,000 occurrences
  took 13–24 µs longer per call on Node 24. Both ran faster on Node 26 with
  native Temporal. [Benchmark results and methodology](https://github.com/ggaabe/rrule-temporal/blob/v2.3.1/benchmarks/README.md#time-slots-and-gregorian-month-filters-november-29-2026)

## 2.3.0 (2026-11-18)

- Added an `allDay` option that says a rule has DATE values, so a rule built
  from options can be written that way too. `options()` returns it for a rule
  read from a `VALUE=DATE` DTSTART, so a rule rebuilt from its options keeps its
  dates. It only changes what `toString()` writes.
- Fixed `next()`, `previous()`, `between()`, `matches()` and `occursOn()` on a
  YEARLY rule with BYWEEKNO and no BYDAY returning another weekday than `all()`
  once the query started after the year of DTSTART. From a Wednesday DTSTART,
  `FREQ=YEARLY;BYWEEKNO=20` returned Thursday 14 May 2026 from `next()` instead
  of Wednesday 13 May. Rules with COUNT were not affected.
- Fixed YEARLY rules with BYWEEKNO ignoring BYMONTHDAY, and adding the days of
  BYYEARDAY to the numbered weeks instead of limiting them (#161).
  `FREQ=YEARLY;BYWEEKNO=20;BYMONTHDAY=15` returned the weekday of DTSTART in
  week 20 of every year; it now returns 15 May in the years it falls in week 20,
  as python-dateutil and rrule.js do. Parts that never agree, such as
  `BYWEEKNO=20;BYMONTHDAY=1`, leave no occurrences. Rules with BYWEEKNO alone or
  with BYDAY keep their results, and so do WEEKLY rules outside strict mode.
  Thanks to @trackoor for the report.
- Fixed `toString()` writing a rule read from a `VALUE=DATE` DTSTART as
  date-times at midnight (#162). DTSTART, RDATE and EXDATE keep `VALUE=DATE` and
  UNTIL is written as a date, also after `with()`. An RDATE or EXDATE that was
  read as a date-time stays one. A DATE has no time zone, so a rule read with a
  `tzid` option needs the same option when its string is read back. Rules with
  times, also at midnight UTC, are written as before. Thanks to @kolaworld for
  the report.
- Validated all 1,740 tests on Node 20, 22, 24, and 26, plus 30,720 differential
  queries against 2.2.9, 6,200 BYWEEKNO rules against a brute-force reading and
  3,500 against python-dateutil, and `toString()` on 12,000 timed and 6,000
  date-only rules.

## 2.2.9 (2026-11-13)

- Fixed a non-numeric INTERVAL, such as `INTERVAL=abc`, passing the constructor
  and then failing `between()` and `all()` with an unrelated `RangeError` (#157).
  It now throws the same error as `INTERVAL=0`. A fractional or infinite
  `interval`, which failed in some methods and not in others, throws
  `interval must be an integer`.
- Fixed a non-numeric COUNT, such as `COUNT=abc`, passing the constructor, so
  `between()` found no dates for rules like `FREQ=YEARLY;COUNT=abc` while
  `next()` and `matches()` did (#157). It now throws when the rule is created.
  `toString()` leaves out an infinite `count` instead of writing
  `COUNT=Infinity`; outside strict mode a stored `COUNT=Infinity` still reads
  as no COUNT, and so does a `null` count.
- Fixed a non-numeric BYMONTH value in a rule string, such as `BYMONTH=abc`,
  never matching, so a YEARLY rule had no dates (#157). Outside strict mode
  it's now dropped, like an out-of-range month.
- Fixed YEARLY rules ignoring BYDAY and BYMONTHDAY next to BYYEARDAY, and
  ignoring BYMONTHDAY and plain weekdays next to a BYDAY ordinal counted over
  the year (#158). `FREQ=YEARLY;BYYEARDAY=-2;BYDAY=TH` returned every
  30 December, whatever its weekday, and `FREQ=YEARLY;BYDAY=MO,2TU` only the
  second Tuesday. Parts that never agree, such as `BYYEARDAY=1;BYMONTHDAY=2`,
  leave no occurrences, as does a BYSETPOS beyond the days that remain. Rules
  with BYWEEKNO, and WEEKLY rules outside strict mode, keep their results.
  Thanks to @simonkundrik for the fix.
- Fixed query methods materializing a dense YEARLY rule's candidates before
  checking `maxCandidateEvaluations`, which exhausted the heap again since 2.2.3
  (#133, #154). `all()` was not affected.
- Fixed `all()` and queries on a YEARLY rule with an ordinal BYDAY that a year
  lacks, such as `53MO`, finding an occurrence in the next or previous year
  (#154).
- Fixed dense DAILY, WEEKLY and MONTHLY queries skipping `maxCandidateEvaluations`
  at its default, which let a one-year `between()` build tens of millions of dates
  (#155). They now throw at the budget, as a lower budget already did. A window
  of more than 1,000,000 dates needs a higher `maxCandidateEvaluations`, and
  raising or lowering it no longer turns the UTC and time zone fast paths off.
  For a rule without COUNT, only dates inside the query window count toward it.
- Fixed DAILY, WEEKLY and MONTHLY rules without BYHOUR, BYMINUTE or BYSECOND
  skipping `maxCandidateEvaluations` when a raised `maxIterations` let them pass
  1,000,000 dates.
- Fixed COUNT rules keeping every candidate of their first period for later
  queries, about 75 MB for a dense YEARLY or MONTHLY rule, so a few dozen of
  them exhausted the heap (#156). A query now computes each candidate from the
  period's days and the rule's times: 60 dense rules take 6 MB instead of
  exhausting the heap, and a query late in such a rule no longer rebuilds a
  whole period per result. A one-year `between()` on a YEARLY COUNT rule with
  17,520 candidates a year went from 13.6 s to under 50 ms.
- Thanks to @thomasbachem for the reports and fixes in #154, #155, #156 and
  #157.
- Validated all 1,704 tests on Node 20, 22, 24, and 26, plus 41,280 differential
  queries against 2.2.8 and 117,130 comparisons of the previous and new COUNT
  query plans.

## 2.2.8 (2026-10-01)

- Fixed `includeDtstart` omitting a DTSTART that matches every BYxxx part but
  that BYSETPOS skips, such as a Friday DTSTART for a last-Friday rule (#150).
  DTSTART is now added and counted toward COUNT by generation and every query
  method. Thanks to @m0dded for the report.
- Accepted quoted TZID parameters, such as `TZID="America/New_York"`, in
  DTSTART, EXDATE, and RDATE (#144). Thanks to @bensynapse for the fix.
- Validated all 1,607 tests on Node 20, 24, and 26, plus 4,549 differential
  checks of `includeDtstart` with BYSETPOS across every query method and
  151,168 query-window fuzz comparisons.

## 2.2.7 (2026-09-25)

- Accelerated `next()`, `previous()`, `between()`, `matches()`, and
  `occursOn()` for rules without COUNT (unbounded or UNTIL-bounded). Simple
  DAILY/WEEKLY/MONTHLY/YEARLY and fixed-step shapes now visit only the
  recurrence periods around the query in integer time instead of cloning the
  rule and replaying it through Temporal; RDATE/EXDATE merge as for COUNT
  plans. Unsupported shapes, DST gaps, and scans the general engine could not
  finish within `maxIterations` keep the existing path. Local polyfill
  benchmarks against v2.2.6 measured 31.67-118x faster `next()`/`previous()`
  calls for the selected shapes and 2.30-5.66x faster one-month `between()`
  windows.
- Built timezone transition tables from the Temporal implementation's own
  transitions instead of daily Intl probes. First queries in a new zone are
  several times cheaper on the polyfill (a fresh process's first Chicago
  weekday `all()` went from 23.3 ms to 4.6 ms), and optimized paths now agree
  with the general engine where the polyfill's offsets differ from Intl (e.g.
  Africa/Casablanca, Africa/Cairo, Pacific/Fiji).
- Fixed transition tables doubling toward the past on every forward miss,
  which made long-running processes that query later and later dates slow
  down exponentially. Tables now extend only toward requests, incrementally.
- Allowed UTC WEEKLY, MONTHLY, and expanded DAILY generation to keep their
  fast paths when RDATE/EXDATE are present, as named-zone generation does.
  The selected WEEKLY exception benchmark improved by 18.02x.
- Bounded the DST-gap checks of named-zone DAILY/WEEKLY COUNT generation by
  the rule's actual span, so long rules no longer fall back to the general
  engine; rule clones reuse already-normalized dates.
- Fixed monthly fast paths and COUNT query plans emitting (and counting) a
  candidate twice when positive and negative BYSETPOS positions select it,
  e.g. `BYMONTHDAY=1,2,3;BYSETPOS=1,-3`.
- Fixed named-zone MONTHLY generation with BYSETPOS checking DST gaps at
  DTSTART's time instead of a BYHOUR/BYMINUTE/BYSECOND time, which ranked a
  nonexistent candidate. Months are now checked as they are generated, so
  long MONTHLY COUNT rules also keep their fast path.
- Fixed HOURLY, MINUTELY, and SECONDLY rules with BYxxx parts ignoring the
  INTERVAL cadence. They jumped to the next BYxxx value instead of the next
  `DTSTART + k * INTERVAL` instant, so `FREQ=MINUTELY;INTERVAL=3;BYMINUTE=0,17,45`
  from 23:30 returned only 23:45 from `all()` while `previous()` returned an
  off-cadence 01:17; other rules skipped weeks, emitted occurrences before
  DTSTART, or never finished. Periods now start at `DTSTART + k * INTERVAL`
  in exact time, limiting parts select them, finer BYMINUTE/BYSECOND expand
  them, and BYSETPOS applies per period. Results match python-dateutil for
  152 reference rules and an independent oracle across DST transitions, and
  the selected sub-daily benchmarks generated 1.81-3.70x faster.
  SECONDLY/MINUTELY rules limited by BYDAY now begin at the matching day's
  first second or minute rather than at DTSTART's time of day.
- Validated all 1,567 tests on Node 20, 24, and 26, plus 377,164 extended
  seeded fuzz comparisons of the new query plans and sub-daily engine against
  the general engine and independent oracles. Sub-daily rules also matched
  v2.2.6 for 1,436 rules across 15 DTSTART calendars.

## 2.2.6 (2026-09-17)

- Fixed invalid inherited dates in MONTHLY and YEARLY rules (#140). Missing
  days are omitted without consuming COUNT or changing later occurrences;
  January 31 stays on the 31st and February 29 stays on leap days. BYMONTH,
  interval alignment, numeric queries, and RSCALE SKIP use the same policy.
- Fixed generated starts in DST gaps being shifted and counted (#141).
  Calendar dates remain nominal until time expansion, and nonexistent times
  are omitted before BYSETPOS and COUNT. Explicit DTSTART/RDATE inputs and
  the first occurrence of a repeated local time retain their interpretation.
- Fixed weekly BYSETPOS ranking before date filters, backward-moving subdaily
  cursors after time overrides in gaps, RSCALE partial-period termination,
  and `occursOn()` boundaries on shortened or skipped calendar dates.
- Stopped bounded monthly fast paths at UNTIL even when no candidates match.
  Added direct RFC regressions and an independent seeded calendar oracle,
  alongside the existing optimization/query differential fuzzing.
- Fixed `between()` forcing an aligned query anchor into the recurrence set
  when `includeDtstart` is enabled (#139). All query methods now share the
  same rule for retaining inclusion of the real DTSTART.
- Preserved DAILY `INTERVAL` cadence through weekday filters in both general
  generation and optimized generation/queries.
- Preserved calendars in query anchors and optimized output, and clipped
  period bounds using the candidates' timezone and calendar.
- Preserved inherited fields when seeking month ends and leap days without
  replaying the rule's entire history. RSCALE and unsupported calendar
  alignment shapes retain the general traversal.
- Fixed DST wall-time drift in weekly/period generation, skipped time slots
  after gaps, and phantom HOURLY occurrences during fall-back. Calendar fold
  occurrences use the first instant while explicit later-fold DTSTART values
  retain their meaning and bypass incompatible fast paths.
- Ordered mixed positive/negative week numbers before streaming and applying
  COUNT, included week-year spillover at query bounds, and respected WKST and
  non-ISO year lengths when counting weeks.
- Fixed cached timezone transitions shifted by input milliseconds or missed
  by fifteen-day sampling. Native Temporal reads exact transitions; the
  polyfill fallback probes daily.
- Added repeatable query-window fuzzing, direct issue and boundary regressions,
  and timezone tests covering thirteen short-lived offset regimes.
- Validated all 1,321 tests on Node 20, 24, and 26, plus 211,200 seeded
  calendar/query comparisons and 600 numeric-query fuzz cases. Independent
  calendar reference checks complement comparisons between library paths.

## 2.2.5 (2026-09-12)

- Fixed `previous()` skipping RRULE occurrences when an earlier `RDATE` ended
  its aligned search prematurely (#138). Rule occurrences and explicit dates
  are now resolved separately, preserving exclusions, query bounds, and
  distant-query performance. Thanks to @timgit for the report and original fix.
- Bounded the backward search by the latest eligible RDATE so sparse rules do
  not replay older dense periods when an explicit date already wins.
- Preserved the DTSTART calendar in `previous()` search anchors, including
  when UNTIL uses another calendar or time zone, to avoid calendar mismatch
  errors for non-ISO recurrences.
- Added 39 regression cases covering recurrence-set boundaries, exclusions,
  COUNT/UNTIL, BYSETPOS, DST transitions, calendars, nanosecond precision, and
  distant live or expired rules. All 1,218 tests pass on Node 20, 24, and 26.

## 2.2.4 (2026-09-05)

- Accelerated UTC `MONTHLY` and `YEARLY` generation by selecting calendar days,
  time slots, and `BYSETPOS` ranks numerically before constructing occurrences.
  Targeted local polyfill benchmarks against v2.2.3 measured 5.37-67.75x gains
  for the selected monthly/yearly shapes; callback generation remains lazy.
- Kept simple UTC generators on their fast paths when `RDATE`/`EXDATE` are
  present, preserving recurrence-set ordering. The selected DAILY and SECONDLY
  exception benchmarks improved by 5.06x and 1.93x respectively.
- Fixed calendar recurrences keeping a shifted wall time after a daylight-saving
  gap when time fields are inherited from `DTSTART` (#136, #137). Later occurrences
  restore the original time, including queries after consecutive gap occurrences
  and half-hour timezone transitions. Thanks to @timgit for the original fix.
- Avoided redundant time conversions in the DST fix and added regression coverage
  for generation, queries, intervals, exceptions, and subsecond precision. All
  1,167 tests pass on both Temporal backends and CI's Node 20, 24, and 26 matrix.

## 2.2.3 (2026-09-03)

- Added conservative numeric rank/select plans for Gregorian `YEARLY` rules
  and exception-aware `RDATE`/`EXDATE` merging across supported COUNT-bound
  plans. Boolean and point queries now avoid replaying or materializing the
  complete recurrence set when the optimized shape is proven safe.
- Reduced Temporal conversion overhead by consuming compatible
  `epochNanoseconds` values directly, constructing selected public Temporal
  outputs without string round-trips when supported, caching converted
  `all()` results, and converting iterator values only once.
- Minified the production ESM and CommonJS bundles, disabling
  `temporal-polyfill`'s development-only per-instance debug strings. On the
  documented Node 25 benchmark, UTC generation is now 1.27-5.26x faster than
  `rrule`, while named-zone generation is 42-107x faster.
- Added deterministic differential fuzzing for optimized query plans,
  expanded regression coverage, and refreshed the query and full-generation
  benchmark tables. The public API and recurrence semantics are unchanged.

## 2.2.0 (2026-08-10)

- Added the optional `temporal` rule option for selecting the Temporal
  implementation used by public output values. TypeScript infers that
  implementation's exact `ZonedDateTime` return type, including the matching
  `PlainDate` type returned by `toPlainDate()`.
- Applied the selected implementation consistently to `all()`, `between()`,
  `next()`, `previous()`, iterator callbacks, resolved `options()`, and rules
  created with `with()`. The default native-or-bundled implementation and
  implementation-neutral `temporal-spec` types remain unchanged when the
  option is omitted.

## 2.1.0 (2026-08-10)

- Added lazily cached numeric query plans for proven COUNT-bound `SECONDLY`,
  `MINUTELY`, `HOURLY`, `DAILY`, `WEEKLY`, and Gregorian `MONTHLY` shapes.
  `next()`, `previous()`, narrow `between()`, and `matches()` now rank/select
  epoch or wall-clock values and materialize only returned Temporal objects
  instead of replaying every occurrence from `DTSTART`.
- Preserved exact nanosecond query bounds, inclusive `UNTIL`, recurrence-period
  `maxIterations`, DST-fold instant ordering, and the RFC recurrence-set stream.
  Rules with `RDATE`/`EXDATE`, gap-sensitive wall times, sub-millisecond
  occurrences, `includeDtstart`, RSCALE/non-ISO calendars, or unsupported
  BYxxx combinations automatically use the existing engine.
- Aligned interval-based weekly queries with the recurrence phase returned by
  `all()` and `between()` when the first BYDAY in DTSTART's week has already
  passed.
- Corrected UTC monthly generation for years 0000 through 0099 by replacing
  `Date.UTC`'s 1900 offset behavior with proleptic Gregorian integer math.
- Added differential query tests and a dedicated first-call/warm benchmark.
  On a MacBook Pro M2 Max with Node 25, warmed distant COUNT queries improved
  from 48-806 ms to 9-13 microseconds for fixed-step/simple daily/weekly
  selection, and a narrow expanded daily `between()` improved from 30.4 ms to
  34.7 microseconds. A 9,000-count monthly last-weekday query improved from
  186.3 ms to 31.9 microseconds, while both COUNT-128 cases also became faster.

## 2.0.3 (2026-08-06)

- Corrected RFC 5545 recurrence-set ordering so `COUNT` and `UNTIL` bound
  RRULE-generated occurrences before `RDATE` values are added and `EXDATE`
  values are removed.
- Preserved lazy iterator behavior for recurrence sets with `RDATE` or
  `EXDATE`, keeping `next()` and `previous()` from materializing the complete
  bounded rule before returning.

## 2.0.2 (2026-07-25)

- Added epoch-integer fast paths for simple `SECONDLY` rules and for
  `BYHOUR`/`BYMINUTE`/`BYSECOND` expansion in `DAILY` and `WEEKLY` rules.
  Named-zone paths retain the existing DST-gap fallback to the general
  Temporal engine.
- Expanded differential fast-path coverage and corrected the profiling
  harness to measure uncached recurrence generation.
- Focused before/after median generation times on a MacBook Pro M2 Max with
  Node 25 improved by 34.2% for 3,600 UTC `SECONDLY` occurrences; 64.6% in UTC
  and 62.2% in `America/Chicago` for 1,000 `DAILY` time-slot occurrences; and
  71.9% in UTC and 72.2% in `America/Chicago` for 1,000 `WEEKLY` day/time-slot
  occurrences. The named-zone `SECONDLY` case remained effectively flat
  (+0.3%).

## 2.0.1 (2026-07-21)

- Removed the `engines.node >=20` declaration. It reflected the oldest Node
  version in the project's CI matrix, not a runtime requirement of the
  published package, and unnecessarily warned consumers using older Node
  versions.

## 2.0.0 (2026-07-02)

The recurrence engine was rebuilt around integer epoch math and a pluggable
Temporal implementation. Time-zone-aware rules run **25–60× faster** than
1.6.0 (e.g. "monthly last weekday over 20 years" in `America/Chicago` went
from ~29 ms to ~0.9 ms per `all()` on the polyfill backend and ~0.45 ms on
native Temporal), `next()`/`previous()` no longer scan the whole rule
history, and repeated `all()` calls are served from a cache. Behavior is
locked in by ~80 new tests, including differential fast-path-vs-general
checks across DST transitions in six time zones, and the full suite passes
on both the polyfill and native Temporal backends.

### Breaking changes

- **Returned Temporal objects come from a different implementation.**
  1.x returned `@js-temporal/polyfill` instances. 2.0 returns instances from
  the runtime's **native `Temporal`** when it exists (Node 26+, Chrome 144+,
  Firefox 139+) and otherwise from a bundled **`temporal-polyfill`**. The
  TypeScript surface is unchanged (`temporal-spec` structural types), but:
  - `instanceof` checks against `@js-temporal/polyfill` classes now fail.
  - Passing returned objects into a *different* implementation's methods
    (e.g. `theirZdt.equals(occurrence)`) can throw errors such as
    `TypeError: Missing timeZone`. Re-hydrate instead:

    ```ts
    import { Temporal as AppTemporal } from "@js-temporal/polyfill"; // or any implementation
    const converted = rule.all().map((zdt) => AppTemporal.ZonedDateTime.from(zdt.toString()));
    // or, preserving nanosecond precision:
    // AppTemporal.ZonedDateTime.fromEpochNanoseconds(zdt.epochNanoseconds)
    ```
  Inputs were and remain accepted from any implementation — `dtstart`,
  `until`, `rDate`, `exDate`, and date filters are normalized internally.
- **`@js-temporal/polyfill` is no longer a dependency.** The polyfill
  fallback (`temporal-polyfill/full`) is bundled into the published files,
  so `rrule-temporal` has no runtime Temporal dependency to install. If your
  code imported `@js-temporal/polyfill` transitively through this package,
  add it to your own dependencies.
- **`all()` memoizes results per rule instance.** Callers receive a fresh
  array each call, but the `ZonedDateTime` instances inside are shared
  across calls, and bounded rules keep their occurrence list alive for the
  lifetime of the rule object. Opt out per rule with `cache: false`.
- **`next()`/`previous()` start near the query point** (for rules without
  `COUNT`) instead of iterating from `DTSTART`. Far-future queries that
  previously exhausted `maxIterations` and threw now return the correct
  occurrence; the iteration cap still protects rules that can never match.
- **Parse-error message text changed.** Invalid values are still rejected
  (same call sites, still `throw`), but the message strings come from the
  active Temporal implementation and are not a stable API.
- **`engines` now declares Node >= 20**, matching what CI tests (20, 24, 26).

### Added

- `cache?: boolean` rule option (default `true`) controlling `all()`
  memoization.
- Native Temporal support: on runtimes that ship `Temporal`, the library
  uses it automatically — no polyfill code runs and occurrence
  materialization is several times faster.
- Epoch-integer fast paths for **every** time zone (previously UTC-only):
  daily, hourly/minutely fixed-step, weekly, and monthly BYDAY/BYMONTHDAY
  rules iterate wall-clock time as integers and resolve instants through a
  cached per-zone offset-transition table with RFC 5545 `compatible`
  gap/fold semantics. Rules whose time of day can fall inside a DST gap
  automatically use the general engine so gap behavior is unchanged.

### Changed

- RFC 7529 `RSCALE` non-Gregorian rules (Chinese, Hebrew, Indian) always
  compute calendar math with the bundled polyfill, even when native Temporal
  is active: implementations disagree on non-ISO calendar details (V8
  numbers Chinese calendar years in a continuous era, and its Hebrew date
  arithmetic is incomplete), and recurrence results must not change with the
  runtime.
- `toText()` formats times and dates via `Intl.DateTimeFormat` directly, so
  output is identical across Temporal implementations.
- `EXDATE` exclusion uses a set of epoch values; `RDATE` merging skips
  re-sorting already-chronological results.
- Benchmarks in `benchmarks/` now measure cached and uncached modes for all
  three libraries; both README tables were refreshed.

## 1.6.0 and earlier

See the [GitHub releases](https://github.com/ggaabe/rrule-temporal/releases).
