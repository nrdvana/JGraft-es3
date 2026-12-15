# JGraft ECMAScript 3 Implementation

The goal of this library is to create an implementation of JGraft which prioritizes correctness,
and then code size after minification, and can run on fairly old JavaScript implementations,
not strictly limited to ES3 but within the capabilities of the common implementations of the
early 2010s.

The full specification for JGraft is available at `jgraft-spec/SpecV1.md`.
The implementation should be able to apply every conceivable JGraft (within resource limits),
but may disregard optional features (like generating an "undo", or computing diffs) to keep the
code size down.  However, it should include the optional support for JavaScript Date objects.

Some ECMAScript5 features may be polyfilled, and the implementation may assume that a JSON
library exists.  The implementation should also run un-altered in a full ES5 environment, and
use "strict" mode.

## Documentation

The README.md in the root of the project should be a suer-facing description of the project,
explaining the intended applications/environment of the library and how to integrate it into
a project and how to use it.  All agent-facing implementation notes for development should be
kept in IMPLEMENTATION.md.  Developer/Reviewer implementation notes should be maintained in
block comments of the source code itself, grouped adjacent to the series of functions that
implement a particular aspect.  These should be less verbose than the agent-facing notes, but
explain enough for a reviewer to understand the purpose of the code.

## Resource Counters

These are the counts that I envision are important to track.  We might need to modify this list
to catch an excess of expensive operations or be permissive of cheaper operations to not count
too heavily against the limits.

  - mem:
      Maximum estimated number of bytes which can be allocated above the starting size of the data
      structure.
  - ops:
      Total count of operations performed.  Any iterative behavior anywhere in the implementation
      must contribute to this limit (ideally by adding a known count prior to iteration rather
      than incrementing it on every iteration).  Even things like comparing two extremely long
      strings must add a scalar to the ops count, though it could be something like the string
      length multiplied by .001
  - new_obj:
      Total count of times the library may create a new object or array
  - depth:
      Maximum recursion depth of any expression, including the recursive structural iteration of
      expressions even if not implemented as recursive function calls.

## API

The library should be made available as window.JGraft, which should be both a constructor and
a namespace for global functions.  The API only needs to provide a means for constructing a
JGraft from its specification, and applying that object to an input to generate an output.

Structured error objects are preferred, but not to the degree of bulking up the implementation.

## Code Style / Internal Design

By example, code should look roughly like:

    /* This function requires precondition blah, and computes whatever.
     * It always results in X but does not check Y.
     */
    function foo(arg1, arg2) {
       var x;
       // this loop does A and B
       // because of C, D, and E.
       while (something) {
          x = condition? x+1 : x+2;  // guard against problem F
       }
       return x;
    }

Ternary expressions should be used whenever they can reduce code size.  The usual criteria for
"pretty code" take a lower priority than code size or even execution speed.  If you think the
ternary makes the code harder to read, just add more comments.

Traditional for loops should probably be preferred over the more modern callback style, unless
the modern style can actually reduce code size.  (needing the "function" keyword in each loop
body in ES3 is a hinderance to that).  Feel free to declare variables upfront and re-use them
throughout a function for additional savings that a minifier might not be able to make.

The entire library should be wrapped within a function evaluation to avoid polluting external
namespaces, but don't add a level of indent for this.

Because only one graft may execute at a time, and it has been found to provide significant
minification benefits, it is acceptable to use global variables in place of a state object
during graft execution.

While best practices are to use '===' over '==', it saves a character per comparison to use '=='
as long as you've asserted that the input is a non-null integer.  It is even more compact to
write '>' if you have asserted that there are only two possible integer values being considered.
You can rely on the minification tool to convert expressions like
`var CONST=12; ...id > CONST-1...` into `id > 11`, which is the most compact way to express
`id >= 12`, and remains readable during development.

A normal implementation would use a table of action codes and a name-to-ID lookup hash.
Encoding these explicitly would not minify well, though.  I suspect that a good approach to
minify the table would be to encode the various forms of each directive into a compact
string notation which can be unpacked and converted to an anonymous function lazily.  For
example, "HASnmv?8" could parse the leading uppercase characters to discover the symbolic name
of the directive, the next character could indicate the expression type and/or possible return
types of the expression, the characters after that would indicate the argument types and whether
they were optional, possibly listing multiple forms separated by comma, and a final argument
would be an encoding of which function reference should be executed after all the arguments are
checked.  The choice of how best to represent repeating arguments or argument pairs needs careful
consideration to choose encodings that are both compact and require the least code to unpack.
One promising option is to use a single character to mean "repeating name/value expr pairs"
and a different single character to mean "repeating ref expr/value expr pairs" and so on, or
perhaps it is more efficient to collect generic "pairs" and let the expression handler validate
the types of each pair.  Explore multiple solutions and choose the one that minifies the best.
These strings could be concatenated and delivered to a function that builds the table
as something like `init_op_table(actions, -1, "JGRAFT...,RAISE...,AT...,");`, even eliminating
the commas if the argument notation can't contain uppercase letters.  To reduce startup
overhead, the table builder could just leave the strings in the table slots until the first use
of that directive at which time it inflates the string to a proper entry with attributes and an
argument-validation function.

Also explore the possibility of splitting the implementation into two files, where the second
could be fetched from the server at the first instance where less common features are required.
Don't worry about this if the overall implementation fits in around 50K minified.  This could
even be a way to provide the optional "undo" feature, when requested, along with a generic
"diff" tool.

JGraft permits arbitrary property names on objects, including `__proto__`.  An ES3 implementation
will need to be continuously guarding against this, possibly just by using a helper function to
read or write paths.  Additionally, old JS engines may have a JSON module that incorrectly adds
external data to the prototype of an object when it contains a `__proto__` property.  We must
guard against that by never using methods on objects that came from the input.

  * Treat all input subtrees as external, including those moved into temporary storage.
  * Read only own properties and use safe property-writing helpers.
  * Call trusted built-in methods explicitly, never methods obtained from input objects.
  * Keep internal bookkeeping separate from user-controlled properties.

No operations should be inlined for speed in a parent function unless the size change to the code
is negligible.  The library should have a collection of helper functions that perform most of the
error checking and JGraft semantics, and these should be used liberally instead of writing
one-off tests in each action and expression.  After each pass of development, look for
opportunities to collapse common patterns into helper functions, and also look for ways to
combine helper functions into a single function that can vary its behavior using a few optional
call-site parameters.  Whatever results in the smallest post-minification size is preferred.
But, don't pre-minimize the identifiers in the code; use natural variable names on the assumption
they will be replaced by a minification tool.  Also try to main complete but concise
documentatinon on the semantics of each helper function.

To isolate edits from the original input, the library should use the copy-on-write approach of
shallow-cloning parents of a change up to the root element.  To avoid doing this repeatedly, a
parallel tree should be built to track which elements have been previously cloned. So, a write
to "a.b.c" in the main data tree should check for a true value along the path of "cloned.a.b"
with `true` meaning the whole subtree is unshared, and objects meaning that this node is cloned
but sub-properties need checked.  If it is still shared, shallow clone "a.b= clone(a.b)" and
create "cloned.a.b= {}" and then proceed with modifying property 'c'.  This also needs tracked
for the shared and temp namespace if shared data ends up there.  Actually, if you have better
ideas for handling copy-on-write, feel free to use that instead and notify me in the prompt so
I can update these instructions.

## Testing

The suite is self-contained Perl TAP plus JavaScript; no npm packages are required.
The jgraft-spec submodule supplies standard fixtures in jgraft-spec/conformance.
Read its README.md before adding fixtures; initialize a missing submodule with
`git submodule update --init`.

Read [IMPLEMENTATION.md](IMPLEMENTATION.md) for current coverage, the test-file map,
installed engine versions, focused regression commands, implementation notes, and
known failures. Keep those evolving details there when adding features or tests.

Run `prove` from the repository root, or pass the absolute t/ path from elsewhere.
Use `prove -v path/to/test.t` for detailed output. Engine selection is controlled by
TESTJS: unset/empty prefers PhantomJS and falls back to Node; explicit phantomjs or node
never falls back. `TESTJS=all prove` runs both in parallel and reports their output as
sequential TAP subtests. Engine names are resolved through PATH, so prepend a legacy
engine's bin directory to select its version. TESTJS_TIMEOUT is a per-engine wall-clock
limit in milliseconds (default 10000), enforced by Perl even for synchronous loops.

`TESTJS=opera prove` runs the suite in Opera 9.23 on a virtual display, as the stand-in for
the oldest device browsers. It is never chosen by default and is not part of `all`: it needs
the development image (Xvfb and the `opera` wrapper), starts a browser per test file, and
reports an uncaught error in a test file as a timeout because that browser has no
`window.onerror`. Raise TESTJS_TIMEOUT for it (60000 suffices). Engine quirks the source works around are
listed under "The Opera engine" in IMPLEMENTATION.md.

Most .t files are JavaScript with a one-line Perl preamble:

    //; use lib do { (my $x= __FILE__) =~ s{[^/]+\z}{lib}; $x }; use TestJGraft -load => '../src/JGraft.js';

The -load option accepts a filename or array of filenames relative to the test. The
Perl wrapper t/lib/TestJGraft.pm launches t/lib/run-node.js, t/lib/run-phantomjs.js or
t/lib/run-opera.pl, preloads tap.js and TestJGraft.js, and executes original files to preserve filenames
and line numbers. Shared helpers live in TestJGraft.js; these are private project
utilities without a stable API. Plain Perl tests also work.

Use `TAP(function(t) { ...; t.done_testing(); });` and `t.subtest(name, callback)`.
`t.todo(reason, callback)` scopes expected failures to a synchronous callback and its
subtests. Use TODO only for intentionally pending behavior; do not hide regressions.
Use `TestJGraft.runConformanceTests(t, fileOrSuite[, apply])` for conformance suites.
The helper checks unchanged input on success and failure and validates outputs/error
codes. RESOURCE_LIMIT fixture flags require a resource failure even when an output is
also supplied. TestJGraft.readFile resolves fixture paths relative to the test file.
Test resource budgets and ownership behavior rather than exact counter totals.

Use conforming JSON parsing for arbitrary keys. Do not accommodate broken parsers by
trusting inherited properties, altering fixtures, or weakening output comparison.
Use the implementation's safe property helpers when investigating engine differences.

The optional Mojolicious::Lite app t/serve-tests supports manual browser testing:

    t/serve-tests daemon -l 'http://*:3000'

Mojolicious is not required by the normal suite; server checks skip when unavailable.
The repository is the server root: / lists tests, .t URLs render HTML, and ?raw=1 returns
source. Only Git-known files (including submodule files) are fetchable, with no other
directory indexes. New files must be added to Git's index before browser fetching;
do not bypass that restriction. Browser behavior shares tap.js, tap.css, and TestJGraft.js
with headless tests.
