# JGraft for older JavaScript engines

An implementation of [JGraft](jgraft-spec/SpecV1.md) version 1 in one file,
written for size and for JavaScript engines of the early 2010s. It uses strict
mode and ES3 syntax, and relies on a few ES5 runtime facilities
(`Object.defineProperty` and `Object.getOwnPropertyDescriptor` when a property
named `__proto__` has to be handled). It is tested on PhantomJS 1.9, Node 0.10
and current Node. Minified it is about 39 KB (17 KB gzipped).

All eleven actions and all sixty-seven expressions of the specification are
implemented, including JavaScript `Date` support. The optional "undo" graft
and diff generation are not. Validation is lazy: a directive is checked when
it is executed or when an array match prepares it, as the specification
requires of every implementation; there is no separate strict validation pass.

## Use

Load `src/JGraft.js`. It defines `JGraft` on `window`, or on the host global
when there is no browser.

```javascript
var graft= new JGraft(
   ['JGRAFT', {v: 1}, ['COPY', 42, 'answer']],
   {limits: {ops: 100000}}
);
var output= graft.apply(input);
var independentOutput= graft.apply(input, {clone: true});
var withDates= graft.apply(input, {outputDate: true});
```

The graft is used as given, not copied: do not modify it while the instance is
in use. One instance can be applied any number of times. `apply` is
synchronous and not reentrant.

### Results and the input tree

`apply` never modifies its input. Containers on the path to a change are
shallow-cloned once, and untouched subtrees are shared between the input and
the result. A value stored by COPY or SPLICE is deep-copied, so it never
aliases another part of any tree. MOVE relocates a value without copying it.
Because untouched subtrees are shared, a caller that later mutates the result
can affect the input; pass `{clone: true}` to receive a result that shares
nothing with the input.

### Dates in the result

By default a date made by CASTDATE is written into the data as a string. The
`outputDate` option of `apply` changes that:

  * `{outputDate: true}` writes timestamps as JavaScript `Date` objects. Dates
    and datetimes, which name no instant, remain strings. A `Date` cannot hold
    the time zone offset, digits beyond milliseconds or a leap second: the
    offset is dropped, the time is rounded to the millisecond, and a second of
    60 becomes the first second of the next minute. A timestamp outside the
    range of `Date` fails with `RUNTIME_ERROR`.
  * `{outputDate: function(d) {...}}` calls the function for every date
    written, and stores what it returns. `d.type` is `"date"`, `"datetime"` or
    `"timestamp"`, `d.string` is the default string form, and `d.year`,
    `d.month`, `d.day`, then `d.hour`, `d.minute`, `d.second`, then
    `d.tz_offset` (minutes) and `d.unix_seconds` are present as the type has
    them. Return a new value each time; returning `undefined` fails with `RUNTIME_ERROR`.

The conversion happens when the graft writes the value, not at the end, so a
graft that reads the value back from the data sees the converted form. A
`Date` already present in the input is never passed to the function.

### Resource limits

Every application is bounded by four counters. Pass overrides in
`config.limits`; `Infinity` disables a limit. Values that are not non-negative
numbers are ignored.

| Counter | Meaning | Default |
| --- | --- | --- |
| `ops` | Work units: evaluation steps, iteration, copying, comparison | 4,000,000 |
| `mem` | Estimated bytes allocated, with no credit for reclaimed memory | 67,108,864 |
| `new_obj` | Objects and arrays created, including internal bookkeeping | 1,000,000 |
| `depth` | Nesting of actions, expressions, matches and copied data | 200 |

These are accounting units, not measurements. After each application,
`graft.counts` holds the totals (`depth` is the peak) for that attempt,
including a failed one. A host stack overflow is reported as a `depth`
failure.

### Errors

A failed application throws an `Error` whose `name` is `"JGraftError"`, with:

| Property | Content |
| --- | --- |
| `code` | `NO_MATCH`, `RUNTIME_ERROR`, `INVALID_GRAFT`, `UNSUPPORTED_GRAFT` or `RESOURCE_LIMIT` |
| `message` | The code and a short category such as "wrong type" or "no such path" |
| `graftPath` | Indexes from the root of the graft to the failing directive |
| `inputPath` | Path of the current node in the data when it failed |
| `partial` | The data as edited so far; may share subtrees with the input |
| `counts`, `limits` | Counter totals and the limits in effect |
| `resource` | For `RESOURCE_LIMIT`, the counter that ran out |
| `logs` | The RAISE records of this attempt |

If a MOVE fails part-way, the array deletions and insertions it had already
queued are applied before `partial` is produced.

### Diagnostics

RAISE records are collected in `graft.logs`, a fresh array for each
application. Each record is `{level, message}` with `level` one of `"info"`,
`"warn"`, `"fail"`, plus `data` when the action supplied it. `data` is a
snapshot taken when the record was made. A `"fail"` record is added before
`NO_MATCH` is thrown.

## Data model

  * **Strings** are sequences of Unicode code points for LENGTH, SLICE,
    SPLICE, captures and character matching. A surrogate pair is one character; a lone
    surrogate is one character.
  * **Numbers** are JavaScript doubles. Results that overflow, are not a
    number, or underflow to zero from a nonzero value fail with
    `RUNTIME_ERROR`. POW is exact for integer results up to 2^53. ROUND works
    on decimal digits, so it handles strings with exponents far outside the
    range of a double.
  * **Dates.** CASTDATE produces a private date, datetime or timestamp value
    that keeps its kind, time zone offset and leap second while it stays in
    CONST, STASH or TEMP. When such a value is written into the data it becomes
    a string in the format CASTSTR gives, unless `outputDate` says otherwise
    (below). A JavaScript `Date` found in the input is treated as a UTC
    timestamp and is copied as a `Date`. Years before 1583 are rejected;
    there is no upper limit on calendar years, but `unix_seconds` conversion
    is limited to the range of a JavaScript `Date` (about 275,000 years
    either side of 1970). A `unix_seconds` count is rounded to 15 significant
    digits, so `1700000005.1` gives a `second` of `25.1` exactly.
  * **Macros** made by ACT, VAL, PAT and REG cannot be written into the data.

## The `__proto__` property

JGraft allows any property name. Engines with a magic `__proto__` need
`Object.defineProperty` and `Object.getOwnPropertyDescriptor` to treat that
name as ordinary data, and some old `JSON.parse` implementations drop or
misplace it before this library ever sees the data.

`config.forbidProto` makes any use of an own property named `__proto__` fail
with `UNSUPPORTED_GRAFT`, whether in a path, a pattern, a constructed value or
existing data that is read. By default the constructor probes the engine and
its `JSON.parse` and turns the restriction on when either mishandles the name
(as Node 0.10 does); `graft.forbidProto` reports the effective setting. Pass
`true` or `false` to choose explicitly, for example `false` when the data was
built with a conforming parser. The check happens where a property is used;
untouched subtrees are not scanned.

The library never reads inherited properties and never calls a method found
on an input object. Objects with accessors, functions or cycles are outside
the supported input model.

## Tests

Run `prove` from the repository root. The suite is Perl TAP driving JavaScript
and needs no npm packages. `TESTJS=node`, `TESTJS=phantomjs` or `TESTJS=all`
selects the engine; the default is PhantomJS when installed, otherwise Node.

`t/20-*.t` run the 3,520 conformance cases supplied by the specification
(`jgraft-spec/conformance`, a Git submodule), using their `lazy` expectations.
`t/30`–`t/33` add checks the fixtures cannot make: the `outputDate` option, that the input is never
modified, with a randomised editing test, and a randomised comparison of the
array matcher against a brute-force oracle.

`t/serve-tests daemon -l http://*:3000` (optional, needs Mojolicious) serves
the test pages for a real browser.
