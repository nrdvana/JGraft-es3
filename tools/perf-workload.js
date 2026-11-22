/* A fixed amount of JGraft work for comparing two builds of the library,
 * for example the plain minified file against the one made with
 * tools/switchtree.js.
 *
 *   node tools/perf-workload.js build.js [workload]
 *   phantomjs tools/perf-workload.js build.js [workload]
 *
 * It does not time anything itself.  The same work is done on every run, so
 * measure the whole process from outside, where CPU instruction counts are
 * far more repeatable than wall-clock time:
 *
 *   perf stat -r 5 -e instructions:u,branch-misses:u,task-clock:u \
 *      node tools/perf-workload.js /tmp/JGraft.min.js
 *
 * Run each build more than once, alternating, and compare like with like:
 * the count includes engine start-up and, on Node, the JIT (add --jitless to
 * see the interpreter alone).  Use `timeout` when scripting it; a healthy run
 * takes a few seconds at most.
 *
 * Workloads (all run by default, or name one):
 *   arith      a WHILE loop of ADD, MUL, MOD, SUB, DIV, POW over the stash
 *   mapfilter  MAP, FILTER, REDUCE, CASE and JOIN with object/array matching
 *   actions    a WHILE loop of AT, IF, MATCH, COPY, MOVE over 200 records
 * They are synthetic and chosen to exercise opcode dispatch; they are not a
 * profile of real grafts.  Prints "ok", or the error if a graft fails.
 *
 * Written in ES3 so that the old engines can run it.
 */
var isPh= typeof phantom != 'undefined', argv= isPh? require('system').args.slice(1) : process.argv.slice(2), JG;
try {
if (isPh) { phantom.injectJs(argv[0]); JG= window.JGraft; }
else { require('vm').runInThisContext(require('fs').readFileSync(argv[0], 'utf8'), argv[0]); JG= (typeof JGraft != 'undefined' && JGraft) || global.JGraft; }
var L= {limits: {ops: Infinity, mem: Infinity, new_obj: Infinity}}, input= {list: [], n: 0}, i;
for (i= 0; i < 200; i++) input.list.push({id: i, name: 'item' + i, tags: ['a', 'b', i % 3? 'c' : 'd'], price: i * 1.5});
var work= {
  arith: new JG(['JGRAFT', {v: 1}, ['COPY', 0, ['STASH', 'i'], 0, ['STASH', 's']],
     ['WHILE', ['LESS', ['STASH', 'i'], 3000],
        ['COPY', ['ADD', ['STASH', 's'], ['MUL', ['MOD', ['STASH', 'i'], 7], ['SUB', 3, 1]], ['POW', ['DIV', ['STASH', 'i'], 3], 2]], ['STASH', 's'],
                 ['ADD', ['STASH', 'i'], 1], ['STASH', 'i']]],
     ['COPY', ['STASH', 's'], 'n']], L),
  mapfilter: new JG(['JGRAFT', {v: 1},
     ['COPY', ['MAP', ['CONCAT', ['CASTSTR', ['NODE', 'id']], ':', ['NODE', 'name']], ['FILTER', ['HAS', {price: ['NUM', 30], tags: [[['REP'], ['ANY', 'c', 'x'], ['REP']]]}], ['NODE', 'list']]], 'out'],
     ['COPY', ['REDUCE', ['ADD', ['TEMP', 'acc'], ['NODE', 'price']], 'acc', 0, ['NODE', 'list']], 'sum'],
     ['COPY', ['JOIN', ',', ['MAP', ['CASE', ['NUM', 100], 'hi', ['ALL', ['NUM'], ['NONE', 3, 4]], 'lo', 'x'], ['MAP', ['NODE', 'price'], ['NODE', 'list']]]], 'j']], L),
  actions: new JG(['JGRAFT', {v: 1}, ['COPY', 0, ['STASH', 'i']],
     ['WHILE', ['LESS', ['STASH', 'i'], 200],
        ['AT', ['NODE', 'list', ['STASH', 'i']],
           ['IF', ['HAS', {tags: [[['REP'], 'd']]}], ['COPY', true, 'flag'], ['MOVE', 'name', 'label']],
           ['MATCH', {id: ['NUM']}, ['COPY', ['LENGTH', ['NODE', 'tags']], 'count']]],
        ['COPY', ['ADD', ['STASH', 'i'], 1], ['STASH', 'i']]]], L)
};
var reps= {arith: 20, mapfilter: 60, actions: 60}, name, k;
for (name in work) if (!argv[1] || argv[1] == name) for (k= 0; k < reps[name]; k++) work[name].apply(input);
console.log('ok');
} catch (e) { console.log('ERROR ' + (e.code || '') + ' ' + e.message + ' ' + JSON.stringify(e.graftPath)); }
if (isPh) phantom.exit();
