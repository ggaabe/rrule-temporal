# RRule Temporal

The first and only fully compliant Recurrence rule ([RFC-5545](https://www.rfc-editor.org/rfc/rfc5545.html)) processing JS/TS library built on the Temporal API, now with support for [RFC-7529](https://www.rfc-editor.org/rfc/rfc7529.html) (RSCALE / SKIP) for non-Gregorian calendars.
The library accepts the familiar `RRULE` format and returns
`Temporal.ZonedDateTime` instances for easy time‑zone aware scheduling.

See the [demo site](https://ggaabe.github.io/rrule-temporal/) for an interactive playground.

If rrule-temporal saves you or your company time, please consider [sponsoring it](https://github.com/sponsors/ggaabe).

> RRule-temporal was created to advance the JS RRule ecosystem to use Temporal instead of Date, and to properly support cross-timezone and calendar aware recurrence rules, as per the suggestion of rrule.js contributors.
>https://github.com/jkbrzt/rrule/issues/450#issuecomment-1055853095

## Installation

```bash
npm install rrule-temporal
```

## Quick start

Parse an ICS snippet and enumerate the occurrences:

```typescript
import { RRuleTemporal } from "rrule-temporal";

const rule = new RRuleTemporal({
  rruleString: `DTSTART;TZID=UTC:20250101T090000\nRRULE:FREQ=DAILY;COUNT=3`
});

rule.all().forEach(dt => console.log(dt.toString()));
// 2025-01-01T09:00:00[UTC]
// 2025-01-02T09:00:00[UTC]
// 2025-01-03T09:00:00[UTC]

// Only the first 10 events
const firstTen = rule.all((_, i) => i < 10);
```

## Separating DTSTART and RRULE

Per RFC 5545, DTSTART and RRULE are separate properties. You can provide them separately:

```typescript
import { Temporal } from "temporal-polyfill";

const rule = new RRuleTemporal({
  rruleString: 'FREQ=DAILY;COUNT=5',
  dtstart: Temporal.ZonedDateTime.from('2025-01-01T09:00:00[UTC]')
});

const occurrences = rule.all();
```

This is useful when:
- Parsing iCalendar files where DTSTART and RRULE are on different lines
- Storing recurrence patterns separately from start dates in databases
- Building rules programmatically from user input

Note on `UNTIL` (RFC 5545): if `DTSTART` is a DATE-TIME with a `TZID` or UTC (`Z`),
`UNTIL` must be a DATE-TIME in UTC (trailing `Z`). If `DTSTART` is `VALUE=DATE`,
`UNTIL` must be a DATE (no time). Floating DATE-TIME rules (no `TZID`, no `Z`)
allow a floating `UNTIL`.
In default mode (`strict: false`), `UNTIL=YYYYMMDD` with a DATE-TIME `DTSTART`
is accepted for compatibility and treated as inclusive end-of-day in `DTSTART`'s
zone (converted to UTC when required). Set `strict: true` to reject it.

## Creating a rule with options

Instead of a full ICS string you can supply the recurrence parameters directly:

```typescript
import { Temporal } from "temporal-polyfill";

const rule = new RRuleTemporal({
  freq: "DAILY",
  interval: 2,
  count: 3,
  byHour: [9],
  byMinute: [15],
  tzid: "America/Chicago",
  dtstart: Temporal.ZonedDateTime.from({
    year: 2025, month: 4, day: 20,
    hour: 8, minute: 30,
    timeZone: "America/Chicago"
  })
});

rule.all().forEach(dt => console.log(dt.toString()));
```

### Manual options

When creating a rule with individual fields you can specify any of the options
below. These correspond to the recurrence rule parts defined in RFC&nbsp;5545:

| Option | Description |
| ------ | ----------- |
| `freq` | Recurrence frequency (`"YEARLY"`, `"MONTHLY"`, `"WEEKLY"`, `"DAILY"`, `"HOURLY"`, `"MINUTELY"`, `"SECONDLY"`). |
| `interval` | Interval between each occurrence of `freq`. |
| `count` | Total number of occurrences. |
| `until` | Last possible occurrence as `Temporal.ZonedDateTime`. |
| `byHour` | Hours to include (0&ndash;23). |
| `byMinute` | Minutes to include (0&ndash;59). |
| `bySecond` | Seconds to include (0&ndash;59). |
| `byDay` | List of weekday codes, e.g. `["MO", "WE", "FR"]`. |
| `byMonth` | Months of the year (1&ndash;12, and 13 with `RSCALE=COPTIC`). |
| `byMonthDay` | Days of the month (1&ndash;31 or negative from end). |
| `byYearDay` | Days of the year (1&ndash;366 or negative from end). |
| `byWeekNo` | Week numbers (1&ndash;53 or negative from the end). Weeks start on `wkst`. Week 1 contains the fourth day of the year. For `YEARLY`, `interval` and `bySetPos` use the date's calendar year even when its week belongs to another year. |
| `bySetPos` | Select n-th occurrence(s) after other filters. |
| `wkst` | Weekday on which the week starts (`"MO"`..`"SU"`). |
| `rDate` | Additional dates to include. |
| `exDate` | Exception dates to exclude. |
| `tzid` | Time zone identifier for interpreting dates. |
| `maxIterations` | Safety cap for advancing outer recurrence periods (defaults to 10,000). |
| `maxCandidateEvaluations` | Safety cap for candidate datetimes evaluated within recurrence periods (defaults to 1,000,000). A query that passes it throws; raise it for a window of more dates. |
| `includeDtstart` | Include `DTSTART` even if it does not match the pattern. |
| `allDay` | The rule has DATE values, as an all-day event does: `toString()` writes `DTSTART`, `RDATE` and `EXDATE` with `VALUE=DATE` and `UNTIL` as a date. Set for a rule read from a `VALUE=DATE` `DTSTART`. Takes effect when `dtstart` is the start of its day in the rule's time zone; the occurrences are the same either way. An `RDATE` or `EXDATE` with a time of day, or one that was read as a date-time, keeps its time. |
| `strict` | Enforce RFC 5545 constraints strictly (defaults to false). |
| `temporal` | Optional Temporal namespace used for public output values and their inferred types. |
| `dtstart` | First occurrence as `Temporal.ZonedDateTime`. |

### Reusable Option Lists

The library also exports runtime option lists you can use to populate UI controls:

```typescript
import { allowedFreq, allowedWeekdays } from "rrule-temporal";

// ["YEARLY", "MONTHLY", ...]
console.log(allowedFreq);

// ["MO", "TU", ...]
console.log(allowedWeekdays);
```

## Querying occurrences

Use the provided methods to enumerate or search for occurrences:

```typescript
// Get all events within a window
const start = new Date(Date.UTC(2025, 3, 2, 0, 0));
const end = new Date(Date.UTC(2025, 3, 4, 5, 0));
const hits = rule.between(start, end, true);

// Next and previous occurrences
const next = rule.next();
const prev = rule.previous(new Date("2025-05-01T00:00Z"));
```

## Converting to human-readable text

The `toText` helper converts a rule into a human readable description.
`UNTIL` (and optional `DTSTART`) dates are locale-aware via `toLocaleString`.

```typescript
import { Temporal } from "temporal-polyfill";
import { RRuleTemporal } from "rrule-temporal";
import { toText } from "rrule-temporal/totext";

const rule = new RRuleTemporal({
  rruleString: `DTSTART;TZID=UTC:20250101T090000\nRRULE:FREQ=DAILY;COUNT=3`
});

rule.toString();
// "DTSTART;TZID=UTC:20250101T090000\nRRULE:FREQ=DAILY;COUNT=3"
toText(rule);             // uses the runtime locale, defaults to English
toText(rule, "es");      // Spanish description
toText(rule, "en", { includeDtstart: true }); // include "starting from <DTSTART date>"
toText(rule, "en", { excludeTzAbbreviation: true }); // omit timezone abbreviation in the output
toText(rule);
// "every day for 3 times"

const weekly = new RRuleTemporal({
  freq: "WEEKLY",
  byDay: ["SU"],
  byHour: [10],
  dtstart: Temporal.ZonedDateTime.from({
    year: 2025, month: 1, day: 1, hour: 10, timeZone: "UTC"
  })
});

toText(weekly);
// "every week on Sunday at 10 AM UTC"
toText(weekly, "es");
// "cada semana en domingo a las 10 AM UTC"
```

### `toText` supported languages

`toText()` currently ships translations for the following languages:

| Code | Language |
| ---- | -------- |
| en | English |
| es | Spanish |
| hi | Hindi |
| yue | Cantonese |
| ar | Arabic |
| he | Hebrew |
| zh | Mandarin |
| de | German |
| fr | French |

**NOTE:** At build time you can reduce bundle size by
defining the `TOTEXT_LANGS` environment variable (read from `process.env`),
e.g. `TOTEXT_LANGS=en,es,ar`. When this environment variable is unavailable
(such as in browser builds where `process` is undefined) all languages are
included by default.

### Invalid recurrence dates and times

Following RFC 5545, generated dates that do not exist are omitted and do not
consume `COUNT`. A monthly rule starting January 31 keeps the 31st, skipping
shorter months; a yearly rule starting February 29 skips non-leap years.
Generated local times inside a daylight-saving gap are also omitted before
`BYSETPOS` selects occurrences. Later periods retain the original calendar
fields, time, and `INTERVAL` phase.

Explicit `DTSTART` and `RDATE` values follow the separate RFC date-time
interpretation rules. `RSCALE` with `SKIP=BACKWARD` or `SKIP=FORWARD` can
explicitly adjust invalid calendar dates as described below.

### RFC 7529 (RSCALE / SKIP)

This library implements the iCalendar RSCALE and SKIP extensions described in RFC 7529 for defining recurrence rules in non‑Gregorian calendars and for controlling how invalid dates are handled.

- Spec: RFC 7529 — Non‑Gregorian Recurrence Rules in iCalendar
  https://www.rfc-editor.org/rfc/rfc7529.html

### Supported Calendars

| Calendar | Description                      |
|--------------------|----------------------------------|
| GREGORIAN          | Gregorian calendar (default)     |
| CHINESE            | Chinese calendar                 |
| HEBREW             | Hebrew calendar                  |
| INDIAN             | Saka/Indian National Calendar    |
| ISLAMIC            | Hijri calendar, Umm al-Qura (same as ISLAMIC-UMALQURA) |
| ISLAMIC-UMALQURA   | Hijri calendar, Umm al-Qura      |
| ISLAMIC-CIVIL      | Hijri calendar, arithmetic, civil (Friday) epoch |
| ISLAMICC           | Deprecated name of ISLAMIC-CIVIL |
| ISLAMIC-TBLA       | Hijri calendar, arithmetic, astronomical (Thursday) epoch |
| COPTIC             | Coptic calendar, 13 months       |

Hijri calendars:
- `RSCALE=ISLAMIC` means Umm al-Qura. CLDR leaves the variant of the plain name open; `java.time` resolves it the same way.
- Umm al-Qura months are tabulated for AH 1300 to 1600 (1882 to 2174). Outside those years the civil calendar is used.
- All of these dates are calculated. Where a month begins with a local moon sighting, the observed date can differ, usually by a day.

What RSCALE does:
- Extends `RRULE` with `RSCALE=<calendar>` to choose the calendar used for recurrence generation while keeping DTSTART/RECURRENCE‑ID/RDATE/EXDATE in Gregorian.
- Interprets `BY*` parts (month, day, week, etc.) in the specified calendar when expanding occurrences, then converts the generated dates back to the requested time zone.

What SKIP does:
- Extends `RRULE` with `SKIP=OMIT|BACKWARD|FORWARD` (only when `RSCALE` is present).
- Controls how invalid dates produced by the rule are handled (e.g., Feb 29 in non‑leap years, or months that don’t have the desired day):
  - `OMIT` (default): drop the invalid occurrence.
  - `BACKWARD`: move to the previous valid day/month (e.g., Feb 28).
  - `FORWARD`: move to the next valid day/month (e.g., Mar 1).
- RFC 7529 defines the evaluation order; notably, SKIP may apply after `BYMONTH` (invalid month) and after `BYMONTHDAY` (invalid day). If SKIP changes the month and that leads to an invalid day‑of‑month, SKIP is re‑applied for the day step.
- With `FREQ=YEARLY` in the Hijri and Coptic calendars, `SKIP` also moves a `BYYEARDAY` that the year does not have, before `BYDAY` limits it:
  - A day after the end of the year (e.g., `355` in a 354‑day year) becomes the last day of the year with `BACKWARD`, and the first day of the next year with `FORWARD`.
  - A day before the start of the year (e.g., `-355`) becomes the last day of the previous year with `BACKWARD`, and the first day of the year with `FORWARD`.
  - The day is omitted when the rule also has `BYMONTH`, `BYMONTHDAY` or `BYWEEKNO`. The other calendars always omit it.
- A `BYWEEKNO` week that the year does not have is always omitted.

Leap months and BYMONTH:
- `BYMONTH` accepts the calendar’s own month numbers: 1 to 12, and 13 with `RSCALE=COPTIC`.
- `BYMONTH` accepts leap‑month tokens with an `L` suffix (e.g., `5L`) under RSCALE. These are matched against the target calendar’s `monthCode` (e.g., Chinese `M06L`, Hebrew `M05L`).
- Example tokens:
  - Chinese: `5L` matches `monthCode=M05L` (leap 5th) or `M06L` depending on calendar system; we match by the numeric part + `L` via `monthCode`.
  - Hebrew: `5L` typically corresponds to Adar I (`monthCode=M05L`).
  - Numeric months without `L` (e.g., `5`) match the regular month (e.g., `monthCode=M05`).

Supported RSCALE coverage in this library:
- Frequencies: all of them, in every non‑Gregorian calendar above. The points below are about these calendars.
  - `RSCALE=GREGORIAN` rules with `FREQ=DAILY`, `WEEKLY`, `MONTHLY` or `YEARLY` are generated like rules without `RSCALE`, apart from `SKIP`.
  - `HOURLY`, `MINUTELY` and `SECONDLY` rules with `BY*` parts can give other times with `RSCALE=GREGORIAN` than without it. For example, with `DTSTART` at 01:30, `FREQ=HOURLY;BYDAY=TU` gives 00:30, 01:30 and so on, but 00:00, 01:00 and so on with `RSCALE=GREGORIAN`.
- Constraints: `BYMONTH` (including leap tokens), `BYMONTHDAY`, `BYDAY` (weekday tokens; ordinal support at monthly/yearly levels), `BYYEARDAY`, `BYWEEKNO`, `BYSETPOS`. They expand or limit as in the table of RFC 5545 section 3.3.10. For example, `BYDAY` limits the days of `BYMONTHDAY`, after `SKIP` has moved them.
- `MONTHLY` ignores `BYYEARDAY` and `BYWEEKNO`, and `WEEKLY` ignores `BYMONTHDAY`. RFC 5545 does not allow these combinations, and `strict` rejects them.
- `DAILY`: `BYMONTH`, `BYMONTHDAY`, `BYYEARDAY`, `BYWEEKNO` and `BYDAY` select days in the RSCALE calendar, and `BYHOUR`/`BYMINUTE`/`BYSECOND` expand each one.
- Sub‑daily (`HOURLY`, `MINUTELY`, `SECONDLY`):
  - Every `INTERVAL` step of elapsed time since `DTSTART` that falls on a selected day is an occurrence, so `FREQ=HOURLY;BYMONTH=9` gives every hour of the month.
  - `BYHOUR`, `BYMINUTE` and `BYSECOND` limit the steps when they are at or above the frequency’s unit, and expand each step when they are below it. `BYSETPOS` selects within one hour, minute or second.
  - Times, including those around DST changes, are the same as for the Gregorian rule without the calendar parts.
- Ordinal `BYDAY` (e.g., `1MO`, `-1SU`) is for `MONTHLY`/`YEARLY` only. At other frequencies the ordinal is ignored.

Examples

Chinese New Year (1st day of 1st Chinese month), year over year from a Gregorian DTSTART:

```ics
DTSTART;VALUE=DATE:20130210
RRULE:RSCALE=CHINESE;FREQ=YEARLY
```

Hebrew New Year (Tishrei 1) — using BYYEARDAY=1 in Hebrew calendar:

```ics
DTSTART;TZID=UTC:20230916T090000
RRULE:RSCALE=HEBREW;FREQ=YEARLY;BYYEARDAY=1;BYHOUR=9
```

Every day of Ramadan, and the first day of the 13th Coptic month:

```ics
DTSTART;TZID=Africa/Cairo:20250301T090000
RRULE:RSCALE=ISLAMIC;FREQ=DAILY;BYMONTH=9
```

```ics
DTSTART;TZID=Africa/Cairo:20250906T090000
RRULE:RSCALE=COPTIC;FREQ=YEARLY;BYMONTH=13;BYMONTHDAY=1
```

Feb 29 birthday — SKIP strategies:

```ics
DTSTART;TZID=UTC:20160229T120000
RRULE:RSCALE=GREGORIAN;FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;SKIP=OMIT
```

```ics
DTSTART;TZID=UTC:20160229T120000
RRULE:RSCALE=GREGORIAN;FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;SKIP=BACKWARD
```

```ics
DTSTART;TZID=UTC:20160229T120000
RRULE:RSCALE=GREGORIAN;FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;SKIP=FORWARD
```

Notes
- SKIP MUST NOT be present unless RSCALE is present (per RFC 7529).
- Default SKIP is `OMIT` when RSCALE is present.
- This library surfaces `RSCALE`/`SKIP` in `toText()` at the end of the description: e.g., `(RSCALE=HEBREW;SKIP=OMIT)`. It names the months of non‑Gregorian calendars by number (`month 9`).

## API

| Method | Description |
| ------ | ----------- |
| `new RRuleTemporal(opts)` | Create a rule from an ICS snippet or manual options. |
| `all(iterator?)` | Return every occurrence. When the rule has no end the optional iterator is required. |
| `between(after, before, inclusive?)` | Occurrences within a time range. |
| `matches(date)` | Convenience helper: true if the exact instant is an occurrence (accepts `Date` or `Temporal.ZonedDateTime`). |
| `occursOn(date)` | Convenience helper: true if any occurrence falls on the given `Temporal.PlainDate` in the rule's time zone (date-only, ignores time). |
| `next(after?, inclusive?)` | Next occurrence after a given date. |
| `previous(before?, inclusive?)` | Previous occurrence before a date. |
| `toString()` | Convert the rule back into `DTSTART` and `RRULE` lines. An `allDay` rule, such as one read from a `VALUE=DATE` `DTSTART`, keeps `DTSTART`, `UNTIL`, `RDATE` and `EXDATE` as DATE values. |
| `toText(rule, locale?, options?)` | Human readable description (`en`, `es`, `hi`, `yue`, `ar`, `he`, `zh`, `fr`). Options: `{ includeDtstart?: boolean, excludeTzAbbreviation?: boolean }`. |
| `options()` | Return the normalized options object. |

## Benchmarks

### Uncached recurrence generation against RRule.js

Measured December 6, 2026 on an Apple M2 Max with Node 26.14.0, native Temporal, and RRule.js (`rrule@2.8.1`).
Each operation expands one pre-parsed rule with `all()` and returns every occurrence. Both libraries have result caching disabled.
The benchmark checks that every occurrence has the same epoch millisecond in both libraries before timing and uses UTC as the process time zone.
The measured production build is [commit 5b35599](https://github.com/ggaabe/rrule-temporal/commit/5b35599ee94758cdfccbb45d9edd09027a91ec7c).

Throughput is the median of seven 250 ms samples per library after a 250 ms warmup. The harness alternates which library runs first.
Higher ops/s means more complete expansions per second. Speedup uses the unrounded medians.

| Rule | Time zone | rrule-temporal ops/s | RRule.js ops/s | Speedup |
| --- | --- | ---: | ---: | ---: |
| 8 weekly occurrences | UTC | 266,229 | 62,754 | 4.24× |
| 8 weekly occurrences | America/Chicago | 186,098 | 1,459 | 127.59× |
| 30 daily occurrences | UTC | 88,546 | 20,429 | 4.33× |
| 30 daily occurrences | America/Chicago | 53,827 | 381 | 141.35× |
| 520 weekdays | UTC | 5,088 | 846 | 6.02× |
| 520 weekdays | America/Chicago | 3,097 | 22.2 | 139.39× |
| 1,000 daily time-slot occurrences | UTC | 2,694 | 1,679 | 1.60× |
| 1,000 daily time-slot occurrences | America/Chicago | 1,393 | 12.8 | 108.98× |
| 720 hourly occurrences | UTC | 3,850 | 807 | 4.77× |
| 720 hourly occurrences | America/Chicago | 2,262 | 16.3 | 138.92× |
| 1,440 minutely occurrences | UTC | 1,915 | 397 | 4.83× |
| 1,440 minutely occurrences | America/Chicago | 1,132 | 8.2 | 138.07× |
| 3,600 secondly occurrences | UTC | 777 | 158 | 4.93× |
| 3,600 secondly occurrences | America/Chicago | 458 | 3.3 | 137.86× |
| 780 Mon/Wed/Fri occurrences | UTC | 3,463 | 1,470 | 2.36× |
| 780 Mon/Wed/Fri occurrences | America/Chicago | 1,826 | 16.7 | 109.23× |
| 1,000 weekly time-slot occurrences | UTC | 2,702 | 1,926 | 1.40× |
| 1,000 weekly time-slot occurrences | America/Chicago | 1,407 | 13.4 | 105.14× |
| 240 monthly last weekdays | UTC | 9,811 | 1,094 | 8.97× |
| 240 monthly last weekdays | America/Chicago | 5,632 | 46.9 | 119.95× |
| 480 monthly first and last weekdays | UTC | 5,251 | 1,446 | 3.63× |
| 480 monthly first and last weekdays | America/Chicago | 3,026 | 25.6 | 118.25× |
| 100 annual last weekdays | UTC | 17,041 | 1,517 | 11.23× |
| 100 annual last weekdays | America/Chicago | 10,282 | 112 | 92.14× |

To reproduce on Node 26.14.0, run these commands from the repository root.

```bash
npm ci
npm ci --prefix benchmarks
npm --prefix benchmarks run benchmark:rrulejs -- --samples=7 --warmup-ms=250 --sample-ms=250
```

Pull requests also compare startup, retained heap, scheduler polling, and calendar queries against the base commit on Node 24 and 26. [PR performance checks and reproduction instructions](benchmarks/README.md#checking-a-pr-against-its-base)

## Further examples

Enumerating weekdays within a month or rotating through months can be achieved
with the more advanced RFC&nbsp;5545 fields:

```typescript
// 2nd & 4th Fridays each month at midnight CT, first 6 occurrences
const ruleA = new RRuleTemporal({
  rruleString: `DTSTART;TZID=America/Chicago:20250325T000000\nRRULE:FREQ=MONTHLY;BYDAY=2FR,4FR;BYHOUR=0;BYMINUTE=0;COUNT=6`
});
ruleA.all().forEach(dt => console.log(dt.toString()));

// Rotate yearly through Jan, Jun and Dec at 09:00 UTC
const dtstart = Temporal.ZonedDateTime.from({
  year: 2025, month: 1, day: 10, hour: 9, minute: 0, timeZone: "UTC"
});
const ruleB = new RRuleTemporal({
  freq: "YEARLY",
  interval: 1,
  count: 4,
  byMonth: [1, 6, 12],
  byHour: [9],
  byMinute: [0],
  dtstart
});
ruleB.all().forEach(dt => console.log(dt.toString()));
```

### Working with extra and excluded dates

```typescript
import { Temporal } from "temporal-polyfill";

const start = Temporal.ZonedDateTime.from({
  year: 2025, month: 1, day: 1, hour: 12, timeZone: "UTC"
});
const ruleC = new RRuleTemporal({
  freq: "WEEKLY",
  count: 5,
  rDate: [start.add({ days: 1 })],           // add one extra day
  exDate: [start.add({ weeks: 2 })],         // skip the third week
  dtstart: start
});

// First five occurrences (with rDate/exDate accounted for)
ruleC.all((_, i) => i < 5).forEach(dt => console.log(dt.toString()));

// Occurrences within a window
const hits = ruleC.between(
  new Date("2025-01-01T00:00Z"),
  new Date("2025-02-01T00:00Z"),
  true
);
```

### Temporal implementations and interoperability

`rrule-temporal` uses the runtime's **native `Temporal`** when it exists
(Node 26+, Chrome 144+, Firefox 139+) and otherwise falls back to a bundled
copy of **`temporal-polyfill`** — no polyfill setup is required either way.
Inputs are accepted from **any** Temporal implementation: `dtstart`, `until`,
`rDate`, `exDate` and date filters are normalized internally, so you can pass
objects from `@js-temporal/polyfill`, `temporal-polyfill`, or native Temporal
interchangeably.

By default, returned occurrences come from the library's active implementation
(native when available, the bundled polyfill otherwise) and use
implementation-neutral `temporal-spec` types. To return instances from your
application's Temporal implementation with its exact inferred TypeScript
types, pass the optional `temporal` namespace:

```ts
import { Temporal } from "@js-temporal/polyfill";
import { RRuleTemporal } from "rrule-temporal";

const rule = new RRuleTemporal({
  temporal: Temporal,
  freq: "WEEKLY",
  count: 4,
  dtstart: Temporal.ZonedDateTime.from(
    "2030-05-05T10:00[America/Chicago]"
  ),
});

const occurrence = rule.next(); // Temporal.ZonedDateTime | null
const date = occurrence?.toPlainDate(); // Temporal.PlainDate | undefined
```

The selected implementation is used for values returned by `all()`,
`between()`, `next()`, `previous()`, iterator callbacks, `options()`, and
rules created with `with()`. Recurrence calculations still use the optimized
active implementation internally. Omitting `temporal` preserves the default
behavior.

Returned values from different implementations are fully spec-shaped but do
not satisfy `instanceof` checks against each other's classes. If a rule was
created without `temporal`, you can still re-hydrate individual results:

```ts
import { Temporal as AppTemporal } from "@js-temporal/polyfill";

const rawOccurrences = existingRule.all();
const appOccurrences = rawOccurrences.map((zdt) =>
  AppTemporal.ZonedDateTime.from(zdt.toString())
);
```

#### Why `.toString()`?

`Temporal.*.from()` accepts ISO 8601 strings (including bracketed time-zone
annotations), so calling `toString()` sidesteps the internal-slot branding
that makes objects from different implementations incompatible.

#### Nanosecond precision variant

```ts
const appOccurrences = rawOccurrences.map((zdt) =>
  AppTemporal.ZonedDateTime.fromEpochNanoseconds(zdt.epochNanoseconds)
);
```

Both approaches preserve the original calendar, time-zone and nanosecond accuracy.

#### Non-Gregorian RSCALE rules

RFC 7529 `RSCALE` rules in a non-Gregorian calendar always compute calendar
math with the bundled polyfill, even when native Temporal is active:
implementations disagree on non-ISO calendar details (for example V8 numbers
Chinese calendar years in a continuous era), and recurrence results must not
change with the runtime.

## Sponsor

rrule-temporal powers RRULE scheduling in [pg-boss](https://github.com/timgit/pg-boss), is used by [node-ical](https://github.com/jens-maus/node-ical), and is installed millions of times a week. [Sponsoring it on GitHub](https://github.com/sponsors/ggaabe) helps keep it maintained. Company sponsors get a link here and on the [demo site](https://ggaabe.github.io/rrule-temporal/).

### Bronze sponsors

> [PostalForm 💌](https://postalform.com/?utm_source=github&utm_medium=readme&utm_campaign=rrule-temporal) — upload a PDF and we print + mail it via USPS (no printer or stamps needed). The only mailing platform for AI Agents via MCP, and the easiest one for humans!

Need help with recurring events, time zones, or iCalendar in your own product? I'm available for consulting: reach me on [X](https://x.com/gabgarrett).

## Author

Built and maintained by [Gabriel Garrett](https://github.com/ggaabe).
