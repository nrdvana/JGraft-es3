# Implementation notes

Agent-facing notes for the rewrite of `src/JGraft.js` against the current
`jgraft-spec/SpecV1.md` (submodule commit `fd1717f`). Stable conventions live in
[AGENTS.md](AGENTS.md); the public API is described in [README.md](README.md).

## Status

`src/JGraft.js` is a complete rewrite for spec `b5b3e93`. All 3,408 conformance
cases pass (`lazy` expectations) on PhantomJS 1.9.2, Node 0.10.48 and current
Node, in both source and minified form. Minified size is 39,085 bytes (17,476
gzipped), or 38,758 with the switch preprocessor, with the Terser command under [Engines and build](#engines-and-build),
after one size pass (it was 43,737 before). The previous implementation is in Git history
(`src/JGraft.js` before the rewrite).

Standing decisions:

  * Lazy evaluation only. The `strict` expectations in fixtures are ignored.
  * The JSON graft is interpreted directly; no AST or compile step. The only
    derived structure is the per-invocation prepared tree of an array match.
  * Execution state lives in module globals, saved/restored by scoping
    directives.
  * One file.
  * Array metadata is an expando property on library-owned arrays.
  * Strings are sequences of code points everywhere; lone surrogates are
    single elements (files 03, 04, 13, 93).

Not done, in rough priority order:

 1. Further size work. Candidates are listed under [Size notes](#size-notes).
 2. A review read-through of the whole source for comment quality; sections
    were written in the order of the work and some comments are terse. About
    sixty lines are longer than 120 columns since locals were given full names.
 3. `SPLIT` with an `element` pattern and inner preferences in a separator
    are implemented but have little fixture coverage; the matcher fuzz does
    not reach regex context.
 4. The `README.md` limits table and the `defaults` object must be kept in
    step by hand.

## Source map

Sections of `src/JGraft.js`, in file order:

| Section | Main functions |
| --- | --- |
| Execution state | globals, `Failure`, `fail`, `use`, `enter` |
| Values | `typeOf`, `owns`/`get`/`set`/`keys`, `chars`, `codeOf` |
| Namespaces and ownership | `Ns`, `ownChild`, `shallow`, `copy`, `step`, `walk`, `explicit`, `put` |
| Directive table | `expressions`, `actions`, `entry(expr, table)`, `pre`, `chk`, `check`, `av`, `fault` |
| Value context, Paths | `val`, `selector`, `pathOf`, `readPath`, `fetch`, `target`, `sync` |
| Matching single nodes | `attempt`, `match`, `matchValue`, `matchOp`, `bind`, `macro`, `tryMatch` |
| Matching arrays and strings | interval helpers, `opts`, `prep`, `leafTest`, `hit`, `index`, `go`, `fold`, `inWith`, `one`, `note`, `trace`, `resolve`, `arrayMatch` |
| Expressions, Function expressions | `each`, `exec`, `execMore`, `cmp`, `span`, `slice`, `charSet` |
| Decimal arithmetic | `dec`, `zeros`, `numStr`, `round` |
| Dates | `DateV`, `castDate`, `dateStr`, `dateCmp` |
| SPLIT metadata | `getM`, `setMetas`, `appendMeta`, `concatArrays` |
| SPLIT, JOIN, ATSPLIT | `splitSpec`, `rxOpen`, `rxEnd`, `doSplit`, `join`, `atsplit` |
| Actions | `act`, `store`, `move`, `splice` |
| Public API | `JGraft`, `apply`, `locate`, `finish`, `strip` |

## What the fixtures require of lazy mode

`jgraft-spec/conformance` has 3,408 leaf cases in 23 files
(`94-directive-ids.json` is the only one that uses numeric opcodes). Every `lazy`
expectation is deterministic except three numeric-range cases in file 06 that
allow `output` or `runtime_error`. Consequences:

  * When a directive begins executing, everything decidable from its own
    arguments without evaluating them is checked first and raises
    `INVALID_GRAFT` immediately: arity, a missing/unknown opcode on any
    argument that is a directive, pre-evaluation types, literal domains,
    literal-only constraints between arguments, and the keys and literal
    properties of a literal options object. `["AND",false,["LENGTH"]]`,
    `["OR",true,[]]` and `["WHILE",false,["unknown-action"]]` all fail.
  * Only the *opcode* of a child is inspected by its parent. A child with a
    valid opcode but bad arity or bad arguments fails only when it is itself
    reached: `["OR",true,["BOOL",1]]` succeeds. `LOCAL` is the exception: its
    pre-evaluation type is that of its first argument (fixture "LOCAL exposes
    an incompatible result type").
  * After those checks, a type mismatch on a computed value is
    `RUNTIME_ERROR`. `FAIL`, `CASE` and references are any-type.
  * Array-match preparation runs over unused branches too, with NODE set to
    the array. `WITH` bindings are evaluated during preparation (errors
    retained) and again per element with the element as NODE.
  * Fixtures carry no per-case limits. Defaults must pass file 90 (400-NEAR
    chain over 1,200 elements, 2,048-pair MOVE, `REP` bounds of 1e9, 64-way
    `ALL` of wildcards, 4,096-element MAP) and stop file 91 quickly.

## Parsing and validation, as built

### Directive table

Action and expression names are disjoint, so one name lookup serves both.
Entries are packed in a string of three segments (expressions from -5,
functions from 40, actions from -1), IDs implied by position:

    NAME  ret  min  shape  classes…

  * `ret`: one character naming the return-type mask.
  * `min`: one digit, the minimum argument count.
  * `shape`: a digit (maximum count), `*` (unbounded), `&` (the last two
    classes repeat as pairs: COPY, MOVE, WITH, LOCAL, MKOBJ, CALL), or `%`
    (two classes alternate, with an optional final argument of the third:
    IF, CASE).
  * `classes`: one character per argument, the last repeating. Contexts are
    `a` action, `m` node match, `q` sequence match, `r` regex, `p` path,
    `k` path selector, `l` literal name, `_` literal name or null,
    `x` unchecked. Value classes carry a type mask (`masks`) and for
    `i`/`u`/`j` an integer domain.

Names are the only uppercase letters, so one
`replace(/([A-Z]+)(.)(\d)(.)([a-z_$!@?]*)/g, fn)` unpacks everything at load.
Keep class characters out of `[A-Z]` and be careful with mechanical edits to
the string: `0E` and `0P` once turned `END` into a shape character.

`check(e, entry)` runs before every handler with no evaluation: arity and
pairing, then `chk(source, class)` per argument. `chk` looks only at a
directive argument's opcode (through `LOCAL`'s first argument, in `pre`), so a
child with bad arity fails only when reached. During array preparation
`check(…, 1)` lets `m` accept sequence opcodes.

What the table cannot express is done by the handler before its first
evaluation: `REP` bounds, `SLICE`/`SPLICE` spans (`slice`, `span`, `litSpan`),
type agreement (`agree` for CONCAT/LESS), option objects (`opts`), CHARS
operands, ADD/MUL operand forms.

Dispatch is a `switch` on the ID in `exec`/`execMore`/`act`/`matchOp`.

### Operand helpers

  * `av(e, i, class)` — evaluate `e[i]` in value context and check the result;
    a mismatch is `RUNTIME_ERROR`. Sets `lastLit`.
  * `operand(e, i, class)` — the same for an optional operand that defaults to
    the current node.
  * `fault(message[, lit])` — `INVALID_GRAFT` when the operand was literal
    (`lastLit`, or the explicit flag), else `RUNTIME_ERROR`.
  * `opts(src, spec)` — named options: a literal object is checked first
    (`INVALID_GRAFT`), then the value is evaluated in full and checked again
    (`RUNTIME_ERROR`). Used by GROUP, SLICE/SPLICE, ROUND, SPLIT/JOIN.
  * `agree(e, i, mask)` — static type agreement between arguments.

### State and error trapping

Globals: current node (`nodeNs`, `nodePath`, cached `nodeVal`), the namespaces
(`constNs`, `stashNs`, `tempNs`, `capNs`), `tempOver` (chain of TEMP root overrides from
WITH/LOCAL/REDUCE), `isMode`, `rxMode`, `sink` (captures, or 0), `capBase`, `matcher`
(the array match in progress), `currentDir` (directive being executed, for error
paths), `refMeta` (SPLIT element metadata of the last value), `special` (a macro
or date exists), `lastLit`, and the counters. Scoping directives save what
they change in locals and restore on exit.

One function, `attempt(fn, a, b)`, holds the only `try/catch` used for match
semantics. It saves the globals, calls `fn`, and on `RUNTIME_ERROR` restores
them and returns "failed"; every other code propagates. Call sites: each
`ANY`/`NONE` argument, each leaf test and each REP-bound or WITH-binding
evaluation in an array match, array-match preparation, and the root of a
match. `CANT` needs none of its own because its body is leaves and bounds.

Internally only `Failure` objects are thrown (cheap, no stack). `apply`
converts one to an `Error` and adds the diagnostic fields. The catch block
lifts the limits before computing them, because `locate` and `finish` charge
the same counters that may just have run out.

### Data model and ownership

Type tags are single bits so that a mask test is one `&`: null, boolean,
number, string, array, object, date, macro. One `typeOf(v)` built on a single
`Object.prototype.toString` lookup returns the bit. Dates and macros are
instances of two private constructors (date kind and fields; macro kind and
body), so both are recognised by `instanceof` before the string lookup.

A namespace is a record `{v: root, k: kind, o: own}`. `own` is a parallel tree
saying what the library may mutate in place: `true` = this whole subtree is
ours; `undefined` = shared with the caller; `{a, c}` = this container is ours,
`c` lists children under `"$" + key` and `a` is the answer for unlisted
children. There is one for the input tree, one for STASH and one
per action for TEMP. Rules:

  * A write walks from the namespace root along the path, shallow-cloning
    every container not yet ours and recording it in `own`. An auto-vivified
    container is `true`, unless the value being placed inside it is not wholly
    ours (a MOVE of a shared subtree), in which case it is `{a: true, c: {}}`
    so the child can be recorded. `explicit(ns, keys)` does the same
    conversion for existing `true` nodes along the path. Both cases, and
    "never mark the namespace root when the parent was `true`", are covered
    by `t/30` and `t/31`; they were real bugs.
  * A value stored by COPY, SPLICE, CALL overrides or `const` is deep-cloned
    by the store, so the stored subtree is `true` and can never alias another
    tree. The same walk exports dates and rejects macros when the target is
    the input tree; for STASH/TEMP it keeps both. This replaces any attempt to
    track whether an expression result is fresh.
  * MOVE does not clone. It detaches the value together with its `own` node
    and attaches both at the destination, in whichever namespace that is.
  * When an array's layout changes (MOVE rebuild, SPLICE), the per-index
    children of its `own` node are dropped. Elements are then treated as
    shared and re-cloned on a later write, which is correct and avoids
    maintaining a third parallel array.
  * CALL swaps in a shallow clone of the STASH root. On return, properties
    that were not overridden and exist in the saved root are copied back with
    their `own` nodes, so deep changes made by the callee survive even where
    copy-on-write replaced a container.

This is the AGENTS.md scheme extended to all three writable namespaces, with
"deep-clone on store" doing the work that tracking shared COPY results would
otherwise need. Expressions never write, so WITH/LOCAL/MAP/REDUCE bindings
hold plain references.

The current node is `nodeNs` plus `nodePath` (a linked list of `{u: parent, k:
key}` cells, so entering and leaving a child is one assignment and a trapped
error restores it by assignment) plus `nodeVal`, the cached value, `undefined`
when the node does not exist. Reads start from `nodeVal`; writes walk
`cellKeys(nodePath)` from the namespace root, and `sync()` refreshes `nodeVal`
after any mutation.
`LOCAL` with a `null` key, 2-argument `IS`/`HAS`, and iteration over a
computed array use a throwaway read-only namespace around the value, so
`CURPROP` is `null` at its root and the index inside MAP.

`pathOf(src, defaultNs[, half])` turns a path-context argument into
`{i: namespace opcode, k: selectors, lit}`, expanding computed arrays one
level. `readPath`/`fetch` read it (through `walk` and `step`, which resolve
aliases and honour pending deletions); `target` gives the namespace and
absolute selectors for `put(ns, keys, value, own[, mode])`, the only writer.
With `mode` set, `put` returns the owned container of the final selector
without assigning, which MOVE and SPLICE use.

### Node matching

`match(spec)` tests `curVal` against a match-context spec and returns a
boolean. Scalars compare by type and value; objects recurse per property with
the current node moved (possibly to the sentinel); an escaped array, `ARRAY`
with operands, and `STR` with a pattern call the array matcher; match
opcodes are handled inline; any other directive is evaluated as a value and
compared as literal data. A sequence opcode here is `INVALID_GRAFT`.

Captures go to a global sink, an array of `[name, record]`, or 0 when
nothing is listening. `ANY` and `NONE` set it to 0 for their arguments. The
capture path is a global array of keys from the root of the match; 2-argument
`IS`/`HAS` start a new one. `MATCH`, `IF` and `CAPTURE` create the sink, and
after a successful match turn it into an object, raising `INVALID_GRAFT` on a
duplicate name. That is the only place duplicates are checked.

### Array and string matcher

Checked by the fixtures and by `t/32-matcher-fuzz.t`, which compares captures
with a brute-force oracle. The 400-NEAR cases resolve in one pass.

**Subject.** An array, or for regex context the string split into an array
of code-point strings with one
`match(/[\ud800-\udbff][\udc00-\udfff]|[\s\S]/g)`. `n` is its length;
positions run 0..n.

**Preparation** turns the pattern into a tree of small records, in one
depth-first pass with NODE = the subject array. It performs the local
validation the spec requires of every sequence directive, including unused
branches. Record types:

  * leaf: any node test or literal. Fields: the spec, the is/has mode in
    effect, a width (1; in regex context a literal string of k characters is
    one leaf of width k, and `""` is an empty sequence).
  * seq: `SEQ`/`GROUP`/`LONG`/`SHORT`, the root, and the bodies of `CAN`,
    `CANT`, `PAT`/`REG`. `NEAR` becomes seq(wildcard rep, seq with `near`).
    Configuration is evaluated here; `prefix` accumulates through a global
    saved around the children; negative `near` is resolved against `n`.
  * any, all: children prepared in place.
  * rep: bounds source and a body. No body, or a body that is literally the
    no-argument `EXISTS`, marks it a wildcard. A body that is a single
    width-1 leaf marks it a *run* (below). Literal bounds are validated and
    stored; computed bounds are evaluated per start position.
  * can, cant, start, end.
  * with: binding sources and a body. Bindings are evaluated during
    preparation with errors retained as a private error value that re-raises
    when read through TEMP; the body is prepared under those bindings.
  * `EX`: the path is resolved now. A pattern macro of the right kind is
    prepared in place of the `EX` (depth-counted, so recursive macros reach
    `RESOURCE_LIMIT`); the wrong kind is `INVALID_GRAFT`; a value macro is a
    leaf.

A "tracked" flag is true at the root and cleared under any, rep, can and
cant. Only tracked nodes get keys:

  * a seq with `near` gets a position key;
  * a seq with `long` (explicit, or implied by a name) gets a length key;
  * either of those also gets a start key;
  * a leaf that is an object, escaped array, `ARRAY`, `STR`, `IS` or `HAS`
    gets a start key in a separate list (rule 5).

A tracked seq with `near` inside another one is `INVALID_GRAFT`. The key
lists are concatenated as position, length, [root length when the caller
asks for longest], start, rule-5; preparation order is the pre-order the
spec asks for.

**Position sets** are sorted lists of disjoint intervals in a flat array
`[lo, hi, lo, hi, …]`. A wildcard produces one interval however large its
bounds, so `[REP,1000000000]` and 64-way `ALL` of wildcards cost nothing
per position. Helpers: intersect, append-with-coalesce (inputs arrive in
ascending order in every loop below except computed REP bounds, which fall
back to a sort), and iterate.

**Reachability.** One function serves both directions:

    go(X, S)      -> every end reachable by X from some start in S
    go(X, S, E)   -> the starts in S from which X can reach some end in E

  * leaf: filter positions by the memoised test, then shift by the width.
    With `E`, the candidates are `S ∩ (E - width)`, so a backward step over a
    literal costs the size of `E`, not of `S`.
  * start, end, can, cant: filters; the result is the same in both forms.
  * any: union over branches.
  * seq without a fixed length: fold the children forward; for the `E` form
    keep the intermediate sets and fold back through them.
  * all, rep, with, and a seq whose length has been fixed: computed one
    start at a time (`one(X, s)`), then either unioned or tested against `E`.
    `all` intersects its branches from the single start; a fixed-length seq
    keeps only `s + L`.

Allowed-start constraints (below) are applied by intersecting `S` on entry.

Leaf results are memoised per (leaf, position); `one` results are memoised
per (node, start) for nodes with no tracked descendants. Both tables are
swapped for fresh ones while a `with` body runs for a given start, because
its bindings change what the leaves see.

Repetition from a start `s`, with bounds `min`/`max` evaluated at `s`
(NODE = element there or nonexistent at `n`, CURPROP = `s`):

  * wildcard: the interval `[s+min, min(s+max, n)]`, empty if `s+min > n`.
  * run (single width-1 leaf): `r(s)` = number of consecutive hits from `s`,
    found by scanning until a miss or a position whose `r` is known, and
    memoised. Result `[s+min, s+min(max, r(s))]`. This makes character-class
    repetition linear over all starts, which regex patterns depend on.
  * general: iterate `cur = go(body, cur)` counting repetitions. Below `min`
    keep exact sets and stop early if a set repeats (a zero-width body), in
    which case that set is the answer for every larger count. From `min` on,
    accumulate and carry forward only positions not seen before; stop at
    `max` or when nothing new appears. The sequence of sets cannot cycle
    without repeating immediately because positions never decrease, so this
    terminates within `n + 1` productive iterations whatever the bounds.

A boolean match is `go(root, {0})` intersected with the accepted ends
(`{n}` in "is" mode, everything in "has" mode). Nothing else runs when the
capture sink is 0, or when preparation produced no keys and the caller does
not need bounds.

**Resolution.** Tracked nodes are never under alternation or repetition, so
each is visited exactly once in any complete match, and a complete match is
an assignment of one (start, end) to each. `walk(X, S, E)` mirrors `go` but
descends only through seq, all, with and tracked leaves, using the trimmed
sets from the forward-and-back fold, and records on every keyed node the
(start, ends) pairs that lie on some complete match. Keyed seqs and `all`
are walked one start at a time so pairs stay associated.

Keys are then processed in priority order. For each, the metric (distance
from `near`; length, negated for long; start) is evaluated over the node's
records. If every record gives the same value the key is skipped. Otherwise
the best value becomes a constraint on the node and `walk` runs again:

  * position key: allowed starts become `{near-d, near+d}` (both are kept so
    later keys can break the tie, as the spec's prefix/target example needs);
  * length key: fixed length `L`;
  * start key: allowed starts become the single best start.

When the keys are exhausted every named seq has one (start, end) and every
rule-5 leaf one position. A last walk emits the sequence captures and
re-runs each rule-5 leaf at its position with the sink enabled, which is
where nested arrays and strings resolve their own captures. Leaf tests
before that run with the sink at 0, so nested matches stay boolean and cheap.

Cost: one forward-and-back pass per key that actually discriminates, plus
two. A NEAR chain whose sequences each match in one place needs no
constraints at all.

**Literal index.** A forward step of a literal-string leaf over a span wider
than 16 positions uses `index()`: a per-match map from string value to
ascending positions, built on first use. Without it the 400-NEAR fixtures
cost pattern × input leaf tests (600,000 ops, 120 ms); with it 132,000 ops
and 4 ms.

**Regex context** uses the same code with the regex flag set: leaves
compare characters (a number is a code point, `CHARS` is a range list built
once when its operands are literal), `REG` macros expand instead of `PAT`,
and captures report code-point offsets. `STR` is unanchored and wants the
leftmost, then longest, match: the root is seq(wildcard, R) where R gets a
start key ahead of all other keys and a long length key in the root-length
slot. SPLIT separators, `element` and trims call the same entry with their
own anchoring.

As built, the regex subject is an array of code-point *numbers*. Literal
characters and strings become `lit` leaves compared directly; a computed
value in regex context is a leaf of unknown width (`w === undefined`) that
is evaluated per position. SPLIT keeps one prepared context per pattern
(`rxOpen`) for the whole string and asks `rxEnd(ctx, s, lo)` for the preferred
end of a match anchored at `s`, so each position is tried once; it runs
`resolve` only when the pattern contains preference groups. Trims and
`element` use contexts over the element's own characters.

### Resource accounting

Counters `ops`, `mem`, `new_obj`, `depth` as in AGENTS.md, charged through
one helper `use(ops, bytes, objects)` that throws `RESOURCE_LIMIT`. Charges
are made before loops from known counts: array length for MAP and friends,
string length for comparisons and CONCAT, interval count for set operations,
one per leaf test. Depth is incremented by the dispatcher, by `match`, by
macro expansion and by array-match preparation. ROUND and CASTSTR compute the
output length arithmetically and charge it before building any string, so
file 91's 1e14-digit cases fail at once. Defaults: ops 4,000,000, mem 64 MB,
new_obj 1,000,000, depth 200. The largest passing fixture uses 132,000 ops,
173 KB and 2,055 objects; file 91 stops in under 0.2 s per case.

### Array metadata

SPLIT metadata and MOVE's pending insert/delete queues hang off the array as
one expando property with a fixed private name. Metadata is only ever attached
to arrays the library owns (see ownership above), never to caller-owned input.
Verified on Node 20, Node 0.10.48 and PhantomJS 1.9.2: the property survives
`push`/`splice`/`length=`, is not copied by `slice`/`concat`, is ignored by
`JSON.stringify`, and deletes cleanly. It *is* visible to `for-in` (ES3 has no
non-enumerable properties), so library code must index arrays numerically.
Before `apply` returns or throws, one walk over the owned regions of the
output (the `own` tree says where they are) deletes the property; RAISE data
is cloned without it.

The record's fields: `d` (indexes pending deletion), `q` (queued half-index
insertions), `f` (slots revived during the MOVE, with the element metadata
they arrived with), `on` (the array's ownership node, to reset after the
rebuild), and the SPLIT fields `o` (origin), `s`, `l`, `r` (per-element
separator and trims).

SPLIT element metadata travels with "direct references" only. `exec` sets
the global `refMeta` after a reference expression whose last step was an array
element, and every other evaluation clears it. COPY, SPLICE and array
construction read `refMeta` right after evaluating each operand. `setMetas(array,
list, origin)` is the single place that applies the carry-over, origin and
"adjacent element metadata" rules; every array operation builds a list of
per-element metas and calls it.

Reading an element costs one extra property test (`a[META] && ...`) for the
pending-deletion check. MOVE keeps a list of the arrays it queued work on and
rebuilds each once at the end, data and SPLIT metadata in the same loop, which
gives the required `O(n + m)`.

### Other items

  * Macro objects (ACT/VAL/PAT/REG) are instances of a private constructor
    and a distinct type tag. The walk that exports dates on write into the
    input tree also rejects macros.
  * One decimal helper (sign, digit string, exponent) serves ROUND, CASTSTR
    of large integers (`String(1e21)` is `"1e+21"`), and CASTNUM validation.
    ROUND must handle exponents near ±1e9 without materialising digits.
  * Error codes are the five spec names. The old `INVALID_TARGET` and
    `INVALID_OPERAND` are gone.

### outputDate

`apply(input, {outputDate: ...})` is held in the module variable `dateOut`
and read only by `exportDate`, which `copy` calls for every date stored into
the data (so also for `clone` and RAISE snapshots). `true` converts
timestamps (n == 7) to host Dates; a function receives `{type, string,
year.., unix_seconds}` and its result is stored unchecked, except that `undefined` fails.
The feature cost 339 bytes minified. Tests: `t/33-output-date.t`.

### unix_seconds

Spec `b5b3e93`. `dateFields[7]` is the name; it is never stored in a DateV.

  * Reading: `dateField` returns `epochMinutes(parts) * 60 + min(second, 60)`
    for timestamps (the leap-second clamp), rounded with `toFixed(places(..))`
    because the sum cancels digits before the epoch (-60 + 59.3).
  * Constructing: `unixDate(seconds, offset, literal)` rounds the count with
    `toPrecision(15)`, lets the host `Date` turn whole seconds into fields,
    and rounds `second` to the decimal places 15 digits leave. The user
    agreed this rule (decimal fractions must not show binary residue); the
    spec wording for it was not yet in the submodule at `b5b3e93`, and the
    fixtures there only use binary-exact fractions, so `t/33` covers it.
  * A host Date now goes through `unixDate` too (ms / 1000).
  * Range: `makeDate` still rejects years before 1583; `Date` bounds
    `unix_seconds` at about +-275,760 years. Both fail through `fault`, which
    the range fixtures accept (they list an output and an error).
  * `epochMinutes` is shared by `dateCmp`, `exportDate` and `dateField`.
  * Cost: 247 bytes minified.


Done in the first pass (bytes saved, minified):

  * Error messages pooled into 15 category constants (`E_*`): 2,988. The
    directive is identified by `graftPath`, so the message only names the kind
    of problem.
  * `undefined` taken as a parameter of the wrapper function, and `isStr` /
    `isNum` instead of `typeof` comparisons: 1,094.
  * `sizeOf(x)` instead of `x.length` for reads (259 places): 773. No
    measurable slowdown on PhantomJS.
  * Redundant literal pre-checks removed from SLICE/SPLICE; MOVE's queue
    setup shared: 312.
  * Separate `expressions` and `actions` tables, with the table passed to
    `entry(expr, table)` instead of a flag and a key prefix: 49 (gzip 30).
    The name check `/^[A-Z]/` stays so a numeric string cannot select an
    opcode key.

Switch preprocessing (`tools/switchtree.js`, see Engines and build) saves 310
bytes minified but only about 30 gzipped. Per switch: matchOp 57, exec 127,
execMore 105, act 20. It is less than the case/break byte count suggests
because most branch bodies are statement lists that need braces as if/else
arms. A balanced tree minifies smaller than a linear `else if` chain (by
about 75 bytes).

Renumbering opcodes for it gains little: with the current IDs the tool
already needs only one comparison more than the minimum (branches - 1). Making
every branch contiguous (NONE next to ANY; LENGTH, NOT..FILTER directly after
REG; MUL next to ADD) gives 38,149 bytes, 41 fewer (gzip 13 fewer). All 3,207
fixtures of that time passed with those IDs (they named every directive).
The spec has since adopted the ALL/ANY/NONE and
MUL/SUB part of that (spec `7394c4b`); the LENGTH/NOT..FILTER move was not
made. `tools/renumber-opcodes.js` rewrites the table
strings and constants together for such experiments (its header lists the
order-dependent comparisons it does not rewrite).

Naming: locals, parameters and module state use full names, which Terser
mangles, so they cost nothing. Properties are not mangled, so the fields of
internal records stay one or two letters and are listed in a legend above the
matcher's node types. Mangling them (`--mangle-props` with a reserved
suffix) would allow long names there too, at the price of a build command
that differs from the plain one above; not done.

The renaming was applied with a scope-aware script built on Terser's parser
(resolve every identifier to its definition, rewrite the source text at the
token positions, then confirm that the symbol bindings of the result are
isomorphic to the original). A local must not take the name of a function it
calls: `meta` and `entry` were both caught that way.

Ideas not yet tried, largest expected gain first:

  * The dispatcher's per-argument classes are repeated in handlers as the
    class letter passed to `av`; handlers could take evaluated arguments.
  * `execMore`, `matchOp` and `act` are long `switch` statements; the old
    code measured range-based decision trees as slightly smaller.
  * `span`/`litSpan`/`spanOpts` still overlap.
  * `dateStr`/`pad`/`zeros` and `numStr` could share more with `dec`.

## Spec questions and answers

Settled with the spec author (spec `fd1717f`); the spec is pre-production and
can still change where a change benefits implementations in general.

 1. Up-front local validation per directive, as described above. A table
    signature with per-argument masks checked by the dispatcher is now the
    natural design; handlers still need the mask for the runtime check.
 2. Options objects: literal keys and literal properties are part of the
    up-front check. The argument is then evaluated in full and anything found
    afterwards is `RUNTIME_ERROR`. No look-back at the source is needed.
 3. Array-match preparation "uses" every sequence directive it visits, so
    those get full local validation even in unexplored branches. Boundary
    nodes (node tests, functions) only need a valid opcode. Errors inside a
    node test surface only if the matcher evaluates it; fixtures allow both
    outcomes there (file 17, "Node tests at the preparation boundary").
 4. `REP` bounds are evaluated when a match state reaches the REP, with NODE
    = the element at the cursor; not during preparation. Literal bounds are
    still validated in preparation by rule 3.
 5. "Resolve the correct error if interrupted by an exception" means
    reclassifying an internal failure, not evaluate-then-classify.

 6. Resolution rule 5 ranks "potentially capturing" nodes, classified after
    preparation has expanded macros in the sequence: objects, escaped arrays,
    `ARRAY`, `STR`, `IS`, `HAS`. Nodes under `ANY`, `REP` (even an exact
    count of 1), `CAN`, `CANT` and `NONE` are excluded. The classification
    is by root opcode only; no analysis of whether a capture is possible.
    Fixtures: file 12 "Potential subtree captures", file 14 "Capture
    priority after pattern expansion".
 7. `REP` bounds are evaluated once per initial position (not per
    repetition) with NODE = element there and CURPROP = its index. At
    cursor == length CURPROP is the length and NODE is undefined, so reading
    it fails that state (`CANT` can observe the failure). `max` 0 means
    "same as min", -1 unbounded. Fixtures: file 11 "Repetition at a
    candidate position"; these include an exact-count REP of an empty `SEQ`
    at the end, so zero-width repetition must terminate.
 8. An options object is evaluated in full after the up-front checks; unused
    properties are evaluated and validated (file 15 "Evaluation of unused
    options").
 9. `LOCAL` is the one argument whose first argument is inspected up front
    (recursively through nested `LOCAL`), because its pre-evaluation type
    comes from that root (file 17 "LOCAL roots and value-object
    evaluation").
10. Property evaluation order of a literal object in value context is
    implementation-defined, so either error may surface when two properties
    fail differently. Any order is conforming; use whatever is smallest.

Wording nits reported to the author, none affecting the design: rule 5's
"usual exclusions" are not enumerated in the text; "final position" in the
`NODE` section means cursor == length; `CURPROP` "may" return the length
where the fixtures require it.

## Tests

| Files | Purpose |
| --- | --- |
| `t/00`–`t/04` | The harness itself (loader, Perl and JS helpers, server, TAP) |
| `t/05-conformance-inventory.t` | Every fixture file has a runner |
| `t/10-api.t` | Constructor, `apply`, counts, error fields |
| `t/20-NN-*.t` | One runner per fixture file `NN` |
| `t/30-ownership.t` | Hand-written copy-on-write cases; the input must not change |
| `t/31-ownership-fuzz.t` | Random COPY/MOVE/SPLICE grafts, grown one accepted action at a time; input unchanged, and shared result equals `{clone: true}` result |
| `t/32-matcher-fuzz.t` | Random sequence patterns against a brute-force oracle that enumerates every complete match and applies the resolution rules literally |
| `t/33-output-date.t` | The `outputDate` option of `apply`: default strings, `true` for timestamps as Dates, a callback, and failure cases; `unix_seconds` with decimal fractions and host Dates |

The harness (`t/lib/TestJGraft.js`) reads `lazy` from spec fixtures and maps it
onto its older internal shape (`output`, `errors`, `logs`); inline suites in
`t/02` still use that shape directly. It maps `needJsonProto` to the skip used
when `forbidProto` is on, and for the suite named for `__proto__` it then also
accepts `UNSUPPORTED_GRAFT`, as the fixture README permits.

Both fuzzers found or guard real defects: `t/31` reproduces two ownership
bugs fixed during the rewrite (a vivified path under an owned container
marked the whole namespace as owned; a shared value moved into a newly
created container was treated as owned). Longer runs: copy the body into a
Node script, or raise the counts in the `fuzz(seed, …)` calls; 90,000 matcher
cases and 50,000 editing actions were run clean before the counts were
reduced for the suite. Use a generator of the form `seed * 16807 % 2147483647`;
a 31-bit LCG with a large multiplier loses precision in doubles and makes
every seed converge on the same stream.

Useful when debugging: `TESTJS_SUBTESTS='regex'` selects subtests by name or
`suite / case` path; `t.noteDifferences(old, new)` prints structural diffs;
`TestJGraft.noteError(t, error, fixture)` prints code, paths, counts and
partial output.

## Engines and build

  * PhantomJS 1.9.2 at `/usr/local/bin/phantomjs`; Node 0.10.48 at
    `/opt/node-0.10/bin/node`; system Node for tooling.
  * `PATH=/opt/node-0.10/bin:$PATH TESTJS=node prove` runs the legacy Node.
    `TESTJS=all prove` runs PhantomJS and whichever `node` is first in PATH.
  * Size is measured with Terser 5.44.0 (run under system Node):

        terser src/JGraft.js --ecma 5 --ie8 --compress passes=3 --mangle --format ascii_only=true --output /tmp/JGraft.min.js
        wc -c < /tmp/JGraft.min.js; gzip -9 -n -c /tmp/JGraft.min.js | wc -c

    Minified output must be run through the test suite on all three engines.
  * `tools/switchtree.js` is an optional build step that rewrites the four
    opcode switches as binary searches of comparisons before minifying
    (39,085 -> 38,758 bytes, gzip 17,476 -> 17,420):

        node tools/switchtree.js src/JGraft.js > /tmp/JGraft.pre.js
        terser /tmp/JGraft.pre.js --ecma 5 --ie8 --compress passes=3 --mangle --format ascii_only=true --output /tmp/JGraft.min.js

    The source keeps its `switch` statements; never hand-edit the output.
    The tool reads the `X_*` / `A_*` constants, so changing IDs needs no other
    change. A `default: // only X_A..X_B, X_C` comment tells it which
    unlabelled IDs can reach the default clause (the code before the switch
    has excluded the rest); a wrong hint produces wrong code, so after
    touching a switch or a hint, build with `--check` (adds a runtime
    assertion of the assumed ID set) and run the suite on that build.
    `fail` is assumed never to return (`--noreturn` to change). The tool's
    header comment documents the options and the fall-through handling.
  * `tools/perf-workload.js build.js` does a fixed amount of work for
    comparing builds under `perf stat` (see its header). Measured that way,
    the switchtree build executes 1.6-1.7% fewer instructions than the plain
    one on PhantomJS 1.9.2 and Node 0.10.48, and the same on Node 20.
  * `JGRAFT_JS=/path/to/build.js prove` runs the whole suite against another
    build (preprocessed, checked or minified) in place of `src/JGraft.js`.

## Legacy findings

What the previous implementation (spec `b0a5b38`, 54 expressions, 9 actions)
established. It measured 43,208 bytes minified / 16,858 gzip and passed its
7,684 fixtures on all three engines.

### Size experiments (minified bytes, same Terser settings)

  * Module-level state binding instead of a `state` parameter: -1,768. A
    four-field context *object* for scope/depth: +926 (rejected). Bare globals
    for scope and depth were never tried.
  * Dispatch table of functions for 29 function expressions: -6 (no gain);
    range-based decision trees on opcode IDs: about -270.
  * Private `var` opcode constants fold completely; `id > HAS - 1` emits
    `id>0`. Named numeric type tags with one `Object.prototype.toString`
    lookup: -662.
  * `isNull`/`isBoolean`/`isNumber`/`isString`/`isArray` helpers: -891
    together. `isObject` and `isDate` helpers cost more than they save.
  * Pooling the four most frequent error-code strings: -1,592 (but +198 gzip).
  * One cursor/dispatcher shared by array and string matching beat
    mechanically specialised copies by 961 bytes.
  * Loose `==` on opcodes saved 96 bytes but was rejected then; AGENTS.md now
    permits it after an integer check.

### Engine quirks

  * Node 0.10's `JSON.parse` drops scalar `__proto__` values and installs
    object values as real prototypes. The constructor probed the parser and
    defaulted `forbidProto` on; forbidden names raise `UNSUPPORTED_GRAFT`.
  * Old V8 can ignore an own `__proto__` data property on bracket reads and
    refuses to delete it even when configurable. Old JavaScriptCore reports
    the magic accessor as own, and PhantomJS ignores value changes when
    redefining an own `__proto__` (recreate it instead). Probe these once at
    load; never use a bare bracket read or `hasOwnProperty` on input.
  * PhantomJS throws in strict mode on a repeated `delete` of a missing array
    slot, and its UTF-8 file reader replaces literal noncharacters (fixtures
    must use `\u` escapes).
  * `/$/` accepts a trailing newline; use `(?![\s\S])` for an absolute end.
  * Default `sort` is UTF-16 order; PROPS needs codepoint order for astral
    characters versus U+E000–U+FFFF.
  * Node 0.10 `vm` wants the filename as a string, and neither legacy engine
    reports syntax-error locations; the runners have fallbacks with regression
    tests in `t/01`.

### Behaviour that carried no spec text

  * A failed MOVE left `null` in slots pending deletion and dropped queued
    half-index insertions in the partial output.
  * Date resolution was probed per instance (`truncateDateResolution`).
  * The old array-metadata identity table was a linear scan per lookup; do
    not reuse it.
