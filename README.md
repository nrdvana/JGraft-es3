# JGraft-es3

Apply [JGraft](jgraft-spec/SpecV1.md) tree edits in old and new JavaScript
engines, from one small file.

## Synopsis

```html
<script src="JGraft.js"></script>
```

```javascript
// A graft is plain JSON-compatible data, usually received from elsewhere.
// This one renames the list, then finds the "bread" between "eggs" and "jam"
// somewhere near index 1, and replaces it with two other items.
var graft= new JGraft(
   ['JGRAFT', {v: 1},
      ['COPY', 'Shopping', 'title'],
      ['AT', 'items',
         ['MATCH',
            [[ ['NEAR', 1, 'eggs', ['GROUP', 'edit', 'bread'], 'jam'] ]],
            ['SPLICE', ['CAP', 'edit'], 'rye bread', 'butter']]]]
);

var doc= {title: 'Groceries', items: ['milk', 'eggs', 'bread', 'jam']};
var out= graft.apply(doc);
// out: {title: 'Shopping', items: ['milk', 'eggs', 'rye bread', 'butter', 'jam']}
// doc: unchanged

// The same graft still applies after someone else has edited the list
out= graft.apply({title: 'Groceries',
                  items: ['tea', 'salt', 'milk', 'eggs', 'bread', 'jam', 'rice']});
// out.items: ['tea', 'salt', 'milk', 'eggs', 'rye bread', 'butter', 'jam', 'rice']

// ...and is refused when the thing it wants to edit is gone
try {
   graft.apply({title: 'Groceries', items: ['milk', 'eggs', 'jam']});
}
catch (e) {
   e.code;       // 'NO_MATCH'
   e.message;    // 'NO_MATCH: MATCH failed'
   e.graftPath;  // [3, 2]     the MATCH, as indexes into the graft
   e.inputPath;  // ['items']  where in the data it was looking
   e.partial;    // the data as edited up to the failure
}

// Grafts from an untrusted source can be given a smaller execution budget
graft= new JGraft(JSON.parse(text), {limits: {ops: 100000, mem: 1048576}});
```

## Description

JGraft is a data structure that describes how to edit a tree of JSON-like
data. It carries the idea of a unified diff over to trees: a graft first
*matches* the parts of the data it expects to find, and then edits relative to
what it found. Like a text patch that still applies when the lines have moved,
a graft can still apply after the data has been changed by someone else, and
fails cleanly with `NO_MATCH` when it can't. It can search arrays for a
sequence of elements, edit inside strings, and choose its edits according to
the shape of the data, none of which a rigid patch format such as RFC 6902
"JSON Patch" can express. That makes it suited to optimistic editing, where
changes are made against a copy of the data that may be out of date.

A graft is itself JSON, so it can be generated, stored and sent like any other
data. It is in effect a small Lisp-like language: a few actions that change
the tree (`COPY`, `MOVE`, `SPLICE`...) directed by a larger set of
pattern-matching and value-building expressions. The language, and how to
write grafts in it, is described by the
[JGraft specification](jgraft-spec/SpecV1.md). This document only describes
the JavaScript API for applying one.

This implementation exists for pages that must work in the browsers of the
early 2010s, or that simply don't want to pay much for the feature:

  * **One file, no dependencies**, about 38 KB minified (17 KB gzipped).
  * **ES3 syntax in strict mode.** It is tested on PhantomJS 1.9, Node 0.10
    and current Node, and runs unaltered in modern engines.
  * **Complete.** All eleven actions and all sixty-seven expressions of
    version 1 of the specification are implemented, including support for
    JavaScript `Date` objects, and it passes the specification's conformance
    suite.
  * **Safe to hand untrusted grafts and data.** Every application runs within
    [resource limits](#resource-limits), the input is not modified, and no
    inherited property or method of an input object is ever used.

It only *applies* grafts. The optional features of the specification for
generating an "undo" graft or computing a graft from the difference of two
trees are not included.

## Installation

Copy `src/JGraft.js` into your project and load it with a `<script>` tag, or
append it to your bundle. There is no build step and no package to install.

The file defines one global, `JGraft`, on `window`. Where there is no `window`
it uses the host's global object, so in Node

```javascript
require('./src/JGraft.js');   // defines global.JGraft; exports nothing
```

The engine needs to provide `JSON` only if your application uses it to parse
grafts; the library itself does not. `Object.defineProperty` and
`Object.getOwnPropertyDescriptor` are used when available, and are needed only
for data with a [property named `__proto__`](#the-__proto__-property).

To produce the minified file, the command used to measure the size above is

    terser src/JGraft.js --ecma 5 --ie8 --compress passes=3 --mangle \
       --format ascii_only=true --output JGraft.min.js

## Constructor

### `new JGraft(graft[, config])`

```javascript
var graft= new JGraft(['JGRAFT', {v: 1}, ['COPY', 42, 'answer']]);
var graft= new JGraft(graftData, {limits: {ops: 100000}, forbidProto: true});
```

Wraps the specification of a graft, as decoded from JSON: an array beginning
with `"JGRAFT"`. `new` is optional.

The constructor does not inspect `graft`. Validation is lazy, as the
specification allows: each directive is checked when it is executed, so an
invalid graft is reported by [`apply`](#graftapplyinput-options) as
`INVALID_GRAFT`, and only if execution reaches the invalid part. The data is
used as given rather than copied, so don't modify it while the instance is in
use.

`config` is an optional object with these properties:

  * **`limits`** — object

    Overrides for the [resource limits](#resource-limits) of every application
    of this graft: any of `ops`, `mem`, `new_obj` and `depth`. The values are
    read once, by the constructor.

  * **`forbidProto`** — boolean

    Whether to refuse data and grafts that use a property named `__proto__`.
    The default depends on the engine; see
    [The `__proto__` property](#the-__proto__-property).

## Methods

### `graft.apply(input[, options])`

```javascript
var output= graft.apply(input);
var output= graft.apply(input, {clone: true, outputDate: true});
```

Applies the graft to `input` and returns the edited tree, or throws a
[`JGraftError`](#errors). `input` is any JSON-like value; usually an object or
array, but a graft can also edit (or replace) a string or other scalar.
One instance can be applied any number of times, including after a failure.

**`input` is not modified.** Containers on the path to a change are
shallow-cloned once, and everything untouched is shared between the input and
the result:

```javascript
var input= {a: {x: 1}, b: {y: 2}};
var output= new JGraft(['JGRAFT', {v: 1}, ['COPY', 5, ['NODE', 'a', 'x']]]).apply(input);
// input.a.x is still 1, output.a.x is 5
// output.b === input.b
```

This makes an application cheap for a small change to a large tree, but it
means that if you later modify the result in place you may also be modifying
the input. (Within the result itself nothing is aliased: a value stored by
`COPY` or `SPLICE` is deep-copied, and `MOVE` relocates a value rather than
copying it.)

`apply` is synchronous, and only one application can run at a time: calling
`apply` on any instance from inside an `outputDate` callback throws a plain
`Error`.

`options` is an optional object with these properties:

  * **`clone`** — boolean

    When true, the result is deep-copied before it is returned so that it
    shares nothing with `input`. The copy is charged to the resource limits.

  * **`outputDate`** — `true`, or function

    How to write a date created by the graft's `CASTDATE` expression into the
    result. By default it is written as a string. See
    [Dates](#dates).

## Properties

### `graft.graft`

The graft specification that was passed to the constructor.

### `graft.forbidProto`

The effective setting of the `forbidProto` option: the value given to the
constructor, or else the result of probing the engine.

### `graft.logs`

The diagnostics of the most recent application, or `null` before the first.
Each call to `apply` starts a new array, so a reference to an earlier one
remains valid.

A graft emits diagnostics with its `RAISE` action. Each record is
`{level, message}` where `level` is `"info"`, `"warn"` or `"fail"`, with
the additional property `data` when the action supplied it. `data` is a
snapshot from the time of the record. A `"fail"` record ends the application
with `NO_MATCH`, and is added before the error is thrown.

```javascript
var graft= new JGraft(
   ['JGRAFT', {v: 1},
      ['RAISE', 'info', 'old title', ['NODE', 'title']],
      ['IF', {title: 'Groceries'}, ['COPY', 'Shopping', 'title'],
         ['RAISE', 'fail', 'title was already changed']]]
);
graft.apply({title: 'Groceries'});
// graft.logs: [{level: 'info', message: 'old title', data: 'Groceries'}]
```

### `graft.counts`

The resource usage of the most recent application, successful or not, as
`{ops, mem, new_obj, depth}`, or `null` before the first. Each application
produces a new object. See [Resource limits](#resource-limits).

## Errors

A failed application throws an `Error` whose `name` is `"JGraftError"`.
There is no `JGraftError` constructor to test with `instanceof`; check
`e.name` or `e.code`. Anything else thrown out of `apply` (such as an
exception from your `outputDate` callback) is passed through untouched.

| Property | Content |
| --- | --- |
| `code` | One of the codes below |
| `message` | The code and a short category, such as `"RUNTIME_ERROR: no such path"` |
| `graftPath` | Array of indexes from the root of the graft to the directive that failed |
| `inputPath` | Array of keys from the root of the data to the node that was current |
| `partial` | The data as edited so far; like a result, it may share subtrees with the input |
| `logs` | The `RAISE` records of this attempt; the same array as `graft.logs` |
| `counts` | Resource usage of this attempt; the same object as `graft.counts` |
| `limits` | A copy of the limits that were in effect |
| `resource` | For `RESOURCE_LIMIT`, the name of the counter that ran out |

The `code` is one of the five defined by the specification:

| Code | Meaning |
| --- | --- |
| `NO_MATCH` | The graft rejected the data: a `MATCH` did not match, or a `RAISE` of level `"fail"` was executed. This is the ordinary "patch does not apply" result. |
| `RUNTIME_ERROR` | An operation was given a computed value it can't use, such as a path that doesn't exist. Usually a defect of the graft, which should have matched the shape of the data first. |
| `INVALID_GRAFT` | The graft is malformed. |
| `UNSUPPORTED_GRAFT` | The graft declares a version other than 1, or a property named `__proto__` was used where that is forbidden. |
| `RESOURCE_LIMIT` | A [resource limit](#resource-limits) was exceeded. |

If a `MOVE` fails part-way, the array deletions and insertions it had already
queued are completed before `partial` is produced.

## Resource limits

A graft is a program, and can describe work that needs unbounded time or
memory. So that grafts and data from untrusted sources can be processed
safely, every application is bounded by four counters:

| Counter | Meaning | Default |
| --- | --- | --- |
| `ops` | Work units: evaluation steps, iteration, copying, comparison | 4,000,000 |
| `mem` | Estimated bytes allocated, with no credit for memory released | 4,194,304 |
| `new_obj` | Objects and arrays created, including internal bookkeeping | 1,000,000 |
| `depth` | Nesting of actions, expressions, matches and copied data | 200 |

Override them with the `limits` option of the constructor. `Infinity` disables
a limit. A value that is not a non-negative number is ignored, leaving the
default.

```javascript
var graft= new JGraft(['JGRAFT', {v: 1}, ['WHILE', true]], {limits: {ops: 1000}});
try { graft.apply({}); }
catch (e) {
   e.code;      // 'RESOURCE_LIMIT'
   e.resource;  // 'ops'
   e.counts;    // {ops: 1001, mem: 128, new_obj: 4, depth: 2}
}
```

These are accounting units rather than measurements, and the exact totals may
change between versions of the library. To choose limits for your application,
apply representative grafts and read `graft.counts` afterward; `depth` there is
the peak, and the others are totals. The default `mem` is small enough for old
browsers (Opera 9 hangs on strings of a few megabytes); raise it if your engine
and data need more. If the engine's own call stack overflows
before the `depth` limit is reached, that is also reported as a
`RESOURCE_LIMIT` for `depth`.

## Dates

JSON has no date type, but JGraft has one internally: the `CASTDATE`
expression produces a date (`2026-12-02`), a datetime (`2026-12-02T10:00:00`)
or a timestamp (a datetime with a time zone, naming an instant). These keep
their kind, time zone offset and leap second for as long as they stay in the
graft's own variables. When a graft writes one into the data, it becomes by
default a string in the format `CASTSTR` gives it.

The `outputDate` option of `apply` changes that:

  * **`{outputDate: true}`** writes timestamps as JavaScript `Date` objects.
    Dates and datetimes name no instant, and remain strings. A `Date` cannot
    hold the time zone offset, digits beyond milliseconds or a leap second:
    the offset is dropped, the time is rounded to the millisecond, and a
    second of 60 becomes the first second of the next minute. A timestamp
    outside the range of `Date` fails with `RUNTIME_ERROR`.

  * **`{outputDate: function(d) {...}}`** calls the function for every date
    written, and stores what it returns. Return a new value each time;
    returning `undefined` fails with `RUNTIME_ERROR`. The argument describes
    the date:

    | Property | Present for | Content |
    | --- | --- | --- |
    | `type` | all | `"date"`, `"datetime"` or `"timestamp"` |
    | `string` | all | The default string form |
    | `year`, `month`, `day` | all | Calendar date; `month` counts from 1 |
    | `hour`, `minute`, `second` | datetime, timestamp | `second` may have a fraction |
    | `tz_offset` | timestamp | Minutes east of UTC |
    | `unix_seconds` | timestamp | Seconds since 1970-01-01T00:00:00Z, with fraction |

    ```javascript
    var graft= new JGraft(
       ['JGRAFT', {v: 1}, ['COPY', ['CASTDATE', '2026-12-02T10:00:00+05:00'], 'when']]
    );
    graft.apply({}).when;                      // '2026-12-02T10:00:00+05:00'
    graft.apply({}, {outputDate: true}).when;  // Date of 2026-12-02T05:00:00.000Z
    graft.apply({}, {outputDate: function(d) { return d.unix_seconds * 1000; }}).when;
                                               // 1796187600000
    ```

The conversion happens when the graft writes the value, not at the end, so a
graft that reads the value back out of the data sees the converted form.

A JavaScript `Date` found in the *input* is treated by the graft as a UTC
timestamp. It is copied as a `Date`, and is never passed to an `outputDate`
function.

Years before 1583 are rejected. There is no upper limit on calendar years, but
conversion to and from `unix_seconds` is limited to the range of a JavaScript
`Date` (about 275,000 years either side of 1970). A `unix_seconds` count is
rounded to 15 significant digits, so `1700000005.1` gives a `second` of
exactly `25.1`.

## Data model

The specification leaves some details of the data to each implementation.
In this one:

  * **Input** should be a tree of plain objects, arrays, strings, finite
    numbers, booleans, `null` and `Date` objects. Objects with accessors,
    functions or cycles are outside the supported model. Only own properties
    are read.
  * **Strings** are sequences of Unicode code points for `LENGTH`, `SLICE`,
    `SPLICE`, captures and character matching. A surrogate pair is one
    character, and a lone surrogate is also one character.
  * **Numbers** are JavaScript doubles. A result that overflows, is not a
    number, or underflows to zero from a nonzero value fails with
    `RUNTIME_ERROR`. `POW` is exact for integer results up to 2^53. `ROUND`
    works on decimal digits, so it handles strings with exponents far outside
    the range of a double.
  * **Macros** made by `ACT`, `VAL`, `PAT` and `REG` cannot be written into
    the data.

## The `__proto__` property

JGraft allows any property name, and JSON data from an untrusted source can
contain a property named `__proto__`. In JavaScript that name is magic, and
treating it as ordinary data needs `Object.defineProperty` and
`Object.getOwnPropertyDescriptor`. Worse, the `JSON.parse` of some old
engines drops or misplaces the property before this library ever sees the
data.

With the `forbidProto` option on, any use of an own property named `__proto__`
fails with `UNSUPPORTED_GRAFT`, whether it is in a path, a pattern, a value the
graft constructs, or existing data that the graft reads. The check is made
where a property is used; subtrees that the graft doesn't touch are not
scanned.

By default the constructor probes the engine and its `JSON.parse`, and turns
the option on when either mishandles the name (as Node 0.10 does).
`graft.forbidProto` reports the result. Pass `true` or `false` to choose for
yourself: `true` to guarantee that the same graft behaves the same in every
browser, or `false` when you know your data was built by a conforming parser.

Regardless of this option, the library never reads an inherited property and
never calls a method found on an input object.

## Development

The tests are Perl TAP driving JavaScript, and need no npm packages. The
conformance fixtures come from the specification, a Git submodule:

    git submodule update --init
    prove

`TESTJS=node`, `TESTJS=phantomjs` or `TESTJS=all` selects the engine; the
default is PhantomJS when installed, otherwise Node.
You can easily build an environment with old javascript engines using the
supplied `tools/Dockerfile`.  Use `JGRAFT_JS=/path/to/build.js prove`
to test another build, such as a minified one, in place of `src/JGraft.js`.

  * `t/20-*.t` run the 3,520 conformance cases of `jgraft-spec/conformance`,
    using their `lazy` expectations.
  * `t/30`–`t/34` check what the fixtures can't: that the input is never
    modified (with a randomized editing test), the array matcher against a
    brute-force oracle, the `outputDate` option, and corner cases of
    `SLICE`/`SPLICE`.
  * `t/serve-tests daemon -l 'http://*:3000'` (optional, needs Mojolicious)
    serves the same tests as pages for a real browser.

[IMPLEMENTATION.md](IMPLEMENTATION.md) holds the notes on how the library is
built.

## See also

  * [The JGraft specification](jgraft-spec/SpecV1.md), for the graft language
    itself: actions, expressions, matching and paths.
  * [RFC 6902, JSON Patch](https://www.rfc-editor.org/rfc/rfc6902), the rigid
    alternative, for when the data is known to be exactly the revision the
    patch was made from.

## Copyright and License

This software is primarily composed of LLM-generated code, with human
direction for various design aspects.  To the extend permitted by law, it is
copyright (c) 2006 by Michael Conrad and distributed under the terms of the
[BSD 3-Clause License](LICENSE).
