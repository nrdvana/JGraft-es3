//; use lib do { (my $x= __FILE__) =~ s{[^/]+\z}{lib}; $x }; use TestJGraft -load => '../src/JGraft.js';

// Copy-on-write and ownership behaviour that the spec fixtures cannot observe:
// the caller's input must never change, values must not become shared between
// trees, and untouched subtrees should be shared with the output.
TAP(function(t) {
   function run(name, input, actions, expected, check) {
      var before= JSON.stringify(input), graft= ['JGRAFT', {v: 1}].concat(actions), out, again;
      out= new JGraft(graft).apply(input);
      t.is(JSON.stringify(input), before, name + ': input is unchanged');
      t.is(JSON.stringify(out), JSON.stringify(expected), name + ': output');
      again= new JGraft(graft).apply(input);
      t.is(JSON.stringify(again), JSON.stringify(expected), name + ': a second application agrees');
      if (check) check(out, input);
   }

   run('untouched subtrees are shared', {a: {x: 1}, b: {y: 2}}, [['COPY', 3, ['NODE', 'a', 'x']]],
      {a: {x: 3}, b: {y: 2}},
      function(out, input) {
         t.ok(out.b === input.b, 'sibling subtree is the same object');
         t.ok(out.a !== input.a, 'edited subtree was cloned');
      });

   run('a copied subtree is independent of its source', {a: {x: [1, 2]}},
      [['COPY', ['NODE', 'a'], 'b'], ['COPY', 9, ['NODE', 'b', 'x', 0]], ['COPY', 8, ['NODE', 'a', 'x', 1]]],
      {a: {x: [1, 8]}, b: {x: [9, 2]}});

   run('a value copied into the stash does not follow later edits', {a: {x: 1}},
      [['COPY', ['NODE', 'a'], ['STASH', 's']], ['COPY', 2, ['NODE', 'a', 'x']], ['COPY', ['STASH', 's'], 'saved']],
      {a: {x: 2}, saved: {x: 1}});

   run('a value copied out of the stash does not follow later edits', {},
      [['COPY', {x: 1}, ['STASH', 's']], ['COPY', ['STASH', 's'], 'a'], ['COPY', 2, ['STASH', 's', 'x']],
         ['COPY', ['STASH', 's'], 'b']],
      {a: {x: 1}, b: {x: 2}});

   run('a moved input subtree can be edited in the stash', {a: {deep: {x: 1}}, keep: 1},
      [['MOVE', 'a', ['STASH', 's']], ['COPY', 2, ['STASH', 's', 'deep', 'x']], ['COPY', ['STASH', 's'], 'b']],
      {keep: 1, b: {deep: {x: 2}}});

   run('a subtree moved within the input can be edited', {a: {deep: {x: 1}}},
      [['MOVE', 'a', 'b'], ['COPY', 2, ['NODE', 'b', 'deep', 'x']]],
      {b: {deep: {x: 2}}});

   run('a subtree moved out and back can be edited', {a: {deep: {x: [1]}}},
      [['MOVE', 'a', ['STASH', 's']], ['MOVE', ['STASH', 's'], 'c'], ['COPY', 2, ['NODE', 'c', 'deep', 'x', false]]],
      {c: {deep: {x: [1, 2]}}});

   run('moving into a freshly copied container keeps the moved value shared', {a: {x: {y: 1}}, src: {z: [1]}},
      [['COPY', {}, 'n'], ['MOVE', 'src', ['NODE', 'n', 'm']], ['COPY', 5, ['NODE', 'n', 'm', 'z', 0]]],
      {a: {x: {y: 1}}, n: {m: {z: [5]}}});

   run('creating a path inside an owned container does not claim the rest of the tree', {a: {b: 1}},
      [['COPY', {}, 'n'], ['COPY', 1, ['NODE', 'n', 'x', 'y']], ['COPY', 2, ['NODE', 'a', 'b']]],
      {a: {b: 2}, n: {x: {y: 1}}});

   run('a shared value moved into a new path stays shared', {src: {z: [1]}},
      [['MOVE', 'src', ['NODE', 'made', 'up', 'm']], ['COPY', 5, ['NODE', 'made', 'up', 'm', 'z', 0]]],
      {made: {up: {m: {z: [5]}}}});

   run('a shared value moved through TEMP stays shared', {src: {z: [1]}, t: 1},
      [['MOVE', 'src', ['TEMP', 'x', 'y'], ['TEMP', 'x'], 'dst'], ['COPY', 5, ['NODE', 'dst', 'y', 'z', 0]]],
      {t: 1, dst: {y: {z: [5]}}});

   run('array elements moved by half index', {list: [{n: 0}, {n: 1}, {n: 2}]},
      [['AT', 'list', ['MOVE', 2, -0.5]], ['COPY', 9, ['NODE', 'list', 0, 'n']], ['COPY', 7, ['NODE', 'list', 2, 'n']]],
      {list: [{n: 9}, {n: 0}, {n: 7}]});

   run('splice into a shared array', {list: [{n: 0}, {n: 1}], other: 1},
      [['SPLICE', {path: [['list']], ofs: 1, len: 0}, ['NODE', 'list', 0]], ['COPY', 5, ['NODE', 'list', 1, 'n']],
         ['COPY', 6, ['NODE', 'list', 2, 'n']]],
      {list: [{n: 0}, {n: 5}, {n: 6}], other: 1});

   run('constants are stable while the input changes', {a: {x: 1}},
      [['JGRAFT', {'const': ['c', ['NODE', 'a']]}, ['COPY', 2, ['NODE', 'a', 'x']], ['COPY', ['CONST', 'c'], 'b']]],
      {a: {x: 2}, b: {x: 1}});

   run('deep stash changes survive a CALL but overrides do not', {},
      [['JGRAFT', {'const': ['f', ['ACT', ['AT', ['NODE'],
            ['COPY', 2, ['STASH', 'keep', 'x']], ['COPY', 3, ['STASH', 'arg', 'x']], ['COPY', 4, ['STASH', 'fresh']]]]]},
         ['COPY', {x: 1}, ['STASH', 'keep']],
         ['COPY', {x: 1}, ['STASH', 'arg']],
         ['CALL', 'f', 'arg', {x: 0}],
         ['COPY', ['STASH'], ['NODE']]]],
      {keep: {x: 2}, arg: {x: 1}});

   run('captures address the tree as it was matched', ['a', 'b', 'c', 'd'],
      [['MATCH', [[['REP'], ['GROUP', 'hit', 'b', 'c'], ['REP']]],
         ['SPLICE', ['CAP', 'hit'], 'X']]],
      ['a', 'X', 'd']);

   run('splice of a string below a shared container', {a: {text: 'abc', keep: [1]}, b: {y: 2}},
      [['SPLICE', {path: [['a', 'text']], ofs: 1, len: 1}, 'X', 'Y']],
      {a: {text: 'aXYc', keep: [1]}, b: {y: 2}},
      function(out, input) {
         t.ok(out.b === input.b, 'sibling subtree is the same object');
         t.ok(out.a.keep === input.a.keep, 'sibling of the string is the same object');
      });

   run('splice of a string that is the root', 'abc', [['SPLICE', -1, 'd', 'e']], 'abde');

   run('splice through a stash reference leaves the copied source alone', {list: [{n: 0}, {n: 1}]},
      [['COPY', ['NODE', 'list'], ['STASH', 's', 'list']],
         ['SPLICE', {base: ['VAL', ['STASH', 's']], path: [['list']], ofs: 0, len: 1}, ['NODE', 'list', 1]],
         ['COPY', 7, ['STASH', 's', 'list', 0, 'n']],
         ['COPY', ['STASH', 's', 'list'], 'saved']],
      {list: [{n: 0}, {n: 1}], saved: [{n: 7}, {n: 1}]});

   run('a slice through a base macro is a snapshot', {list: [{n: 0}, {n: 1}]},
      [['COPY', ['SLICE', {base: ['VAL', ['NODE', 'list']], len: 1}], 'part'], ['COPY', 5, ['NODE', 'list', 0, 'n']]],
      {list: [{n: 5}, {n: 1}], part: [{n: 0}]});

   run('RAISE data is a snapshot', {a: {x: 1}},
      [['RAISE', 'info', 'note', ['NODE', 'a']], ['COPY', 2, ['NODE', 'a', 'x']]],
      {a: {x: 2}});
   (function() {
      var g= new JGraft(['JGRAFT', {v: 1}, ['RAISE', 'info', 'note', ['NODE', 'a']], ['COPY', 2, ['NODE', 'a', 'x']]]);
      g.apply({a: {x: 1}});
      t.is(JSON.stringify(g.logs), '[{"level":"info","message":"note","data":{"x":1}}]', 'logged data keeps its value');
   })();

   // Ownership records are keyed by real index, so a selector written as an
   // alias (negative index, false) must be resolved before they are consulted.
   // Each of these moved a shared subtree and then wrote into it as if owned.
   run('a shared value moved out of an array by negative index stays shared', {c: {deep: {x: 0}}},
      [['MOVE', ['NODE', 'c', 'deep'], ['NODE', 'n', false]], ['MOVE', ['NODE', 'n', -1], ['NODE', 'a']],
         ['COPY', 1, ['NODE', 'a', 'x']]],
      {c: {}, n: [], a: {x: 1}});

   run('the same, in the stash', {c: {deep: {x: 0}}},
      [['MOVE', ['NODE', 'c', 'deep'], ['STASH', 'n', false]], ['MOVE', ['STASH', 'n', -1], ['STASH', 'q']],
         ['COPY', 1, ['STASH', 'q', 'x']], ['COPY', ['STASH', 'q'], 'a']],
      {c: {}, a: {x: 1}});

   run('a shared value moved below an owned array element named by negative index', {c: {deep: {x: 0}}},
      [['COPY', [[{}]], 'n'], ['MOVE', ['NODE', 'c', 'deep'], ['NODE', 'n', -1, 'k']],
         ['COPY', 1, ['NODE', 'n', 0, 'k', 'x']]],
      {c: {}, n: [{k: {x: 1}}]});

   run('a shared array moved under itself, then out by negative index', {h: [1, [2, 3], {a: 4}], a: {}},
      [['MOVE', ['NODE', 'h'], ['NODE', 'h', 0, 'n1'], ['NODE', 'h', -1], ['NODE', 'a', 'b']],
         ['MOVE', ['NODE', 'a', 'b', 'n1', 2], ['NODE', 'a', 'e']]],
      {a: {b: {n1: [1, [2, 3]]}, e: {a: 4}}, h: []});

   // Array metadata must never be visible in results.
   (function() {
      var out= new JGraft(['JGRAFT', {v: 1},
         ['COPY', ['SPLIT', {sep: ['REG', ['CHARS', ',;']], 'default': ','}, ['NODE', 'text']], 'parts'],
         ['AT', 'parts', ['MOVE', 0, 1.5]]]).apply({text: 'a,b;c'}), k, seen= [];
      for (k in out.parts) seen.push(k);
      t.is(seen.join(), '0,1,2', 'no extra enumerable keys on a returned array');
      t.is(JSON.stringify(out.parts), '["b","a","c"]', 'moved split elements');
   })();
   t.done_testing();
});
