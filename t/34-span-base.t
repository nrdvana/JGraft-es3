//; use lib do { (my $x= __FILE__) =~ s{[^/]+\z}{lib}; $x }; use TestJGraft -load => '../src/JGraft.js';

// SLICE/SPLICE "base" and string-target cases that the spec fixtures (file 03)
// leave open.  The first group follows from spec text.  The second records
// choices this implementation made where the text is silent; see "SLICE and
// SPLICE" in IMPLEMENTATION.md before treating one of those as a regression.
TAP(function(top) {
   var t;   // the subtest that run() reports to
   function run(name, input, actions, expected, header) {
      var graft= ['JGRAFT', header || {v: 1}].concat(actions), before= JSON.stringify(input), got;
      try { got= JSON.stringify(new JGraft(graft).apply(input)); }
      catch (e) { got= e.code || String(e); }
      t.is(got, typeof expected == 'string' && /^[A-Z_]+$/.test(expected)? expected : JSON.stringify(expected), name);
      t.is(JSON.stringify(input), before, name + ': input is unchanged');
   }

   top.subtest('from spec text', function(sub) {
      t= sub;
      run('a date is not a string replacement', 'abc',
         [['SPLICE', 0, ['CASTDATE', '2020-01-02']]], 'RUNTIME_ERROR');
      run('a capture namespace is not writable', [0, 1],
         [['MATCH', [[['GROUP', 'g', 0], 1]], ['SPLICE', {base: ['VAL', ['CAP', 'g']], len: 0}, 'x']]], 'RUNTIME_ERROR');
      run('an explicit NODE reference is the default base', [0, 1],
         [['SPLICE', {base: ['VAL', ['NODE']], len: 0}, 'x']], ['x', 0, 1]);
      run('a stash root with no path below it is not a span target', [0, 1],
         [['SPLICE', {base: ['VAL', ['STASH']], len: 0}, 'x']], 'RUNTIME_ERROR');
      run('a macro stays a macro when spliced into a stashed array', [0],
         [['COPY', [[1]], ['STASH', 'a']],
            ['SPLICE', {base: ['VAL', ['STASH', 'a']], ofs: 0}, ['VAL', ['LENGTH']]],
            ['COPY', ['EX', ['STASH', 'a', 0]], ['NODE']]], 1);
      run('a macro cannot be spliced into the data', [0], [['SPLICE', 0, ['VAL', 1]]], 'RUNTIME_ERROR');
      run('a lone surrogate is one position', 'a\ud83dz', [['SPLICE', [[1, 1]], 'b']], 'abz');
      run('a capture in a stashed string is spliced by adding a base', 'x',
         [['COPY', 'hello', ['STASH', 's']],
            ['MATCH', ['IS', ['STR', ['GROUP', 0, 'll']], ['STASH', 's']],
               ['SPLICE', ['MKOBJ', ['PROPV', ['CAP', 0]], 'base', ['VAL', ['STASH', 's']]], 'LL']],
            ['COPY', ['STASH', 's'], ['NODE']]], 'heLLo');
      run('a base macro that slices itself runs out of depth', [0],
         [['COPY', ['SLICE', 0, ['CONST', 'm']], ['NODE']]], 'RESOURCE_LIMIT',
         {v: 1, 'const': ['m', ['VAL', ['SLICE', 0, ['CONST', 'm']]]]});
      t.done_testing();
   });

   top.subtest('choices where the spec is silent', function(sub) {
      t= sub;
      run('literal positional base of an impossible type', [0, 1], [['COPY', ['SLICE', 0, 7], ['NODE']]], 'INVALID_GRAFT');
      run('literal base option of an impossible type', [0, 1], [['COPY', ['SLICE', {ofs: 0, base: null}], ['NODE']]], 'INVALID_GRAFT');
      run('SLICE base macro of another kind written in place', [0, 1], [['COPY', ['SLICE', 0, ['PAT', 1]], ['NODE']]], 'INVALID_GRAFT');
      run('SLICE base macro of another kind through a reference', [0, 1],
         [['COPY', ['PAT', 1], ['TEMP', 'm']], ['COPY', ['SLICE', 0, ['TEMP', 'm']], ['NODE']]], 'RUNTIME_ERROR');
      run('SLICE base macro that expands to a macro', [0, 1],
         [['COPY', ['SLICE', 0, ['VAL', ['VAL', ['NODE']]]], ['NODE']]], 'RUNTIME_ERROR');
      run('SPLICE literal base that is not a macro', 'abc', [['SPLICE', {base: 'xyz', ofs: 1}, 'q']], 'RUNTIME_ERROR');
      run('SPLICE base expression that cannot return a macro', 'abc',
         [['SPLICE', {base: ['CONCAT', ['NODE'], 'x'], ofs: 1}, 'q']], 'RUNTIME_ERROR');
      run('SPLICE base naming TEMP finds nothing there', [0, 1],
         [['SPLICE', {base: ['VAL', ['TEMP', 'x']], len: 0}, 'q']], 'RUNTIME_ERROR');
      run('SPLICE base macro with a literal body', [0, 1], [['SPLICE', {base: ['VAL', 'abc'], len: 0}, 'q']], 'RUNTIME_ERROR');
      run('SPLICE base reference wrapped in LOCAL', [0, 1],
         [['SPLICE', {base: ['VAL', ['LOCAL', ['NODE']]], len: 0}, 'q']], 'RUNTIME_ERROR');
      // EX itself refuses an action macro, as it does anywhere else
      run('SPLICE base that reaches an action macro', [0, 1],
         [['SPLICE', {base: ['VAL', ['EX', 'a']], len: 0}, 'q']], 'INVALID_GRAFT', {v: 1, 'const': ['a', ['ACT', ['COPY', 1, 'x']]]});
      run('SPLICE base macro with an unknown directive', [0, 1],
         [['SPLICE', {base: ['VAL', ['UNKNOWN']], len: 0}, 'q']], 'INVALID_GRAFT');
      t.done_testing();
   });
   top.done_testing();
});
