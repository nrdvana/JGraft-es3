#!/usr/bin/env node
/* Renumbers JGraft opcodes consistently, for size experiments or to follow a
 * change of IDs in the specification.
 *
 *   node tools/renumber-opcodes.js --list src/JGraft.js
 *   node tools/renumber-opcodes.js src/JGraft.js out.js ORDER
 *
 * ORDER is JSON, or the name of a file holding JSON, with up to three lists
 * of directive names, each giving the new order of one table:
 *
 *   {"act":  ["JGRAFT", "RAISE", ...],     actions, numbered from -1
 *    "expr": ["CAP", "TEMP", ...],         references and matchers, from -5
 *    "func": ["CAPTURE", "DATA", ...]}     function expressions, from 40
 *
 * A list must contain exactly the names its table has now; a table that is
 * not mentioned keeps its order.  --list prints the current order in this
 * format.
 *
 * Two things in the source are rewritten together, because they must agree:
 * the strings passed to the three build_table() calls, where position gives
 * the ID, and the `X_NAME= n` / `A_NAME= n` constants.
 *
 * Not rewritten: code that depends on the ORDER of IDs.  The source compares
 * against boundary constants in several places (for example
 * `opcode < X_ALL || opcode > X_NEAR` for "not a matcher", `opcode > X_WITH`
 * for "sequence-only", `opcode > X_NODE` for "not a namespace root",
 * `opcode > X_REP && opcode < X_SEQ` in prep).  A new order must keep the
 * same directives at those boundaries and the same members between them, or
 * those comparisons must be edited by hand.  `grep -n "[<>] *[XA]_" src/JGraft.js`
 * lists them.  The starting IDs (-1, -5, 40) are not changed either.
 *
 * Afterwards run the tests on the result: `JGRAFT_JS=out.js prove`.  (The
 * conformance fixtures name directives, so they do not notice new numbers.)
 */
"use strict";
var fs= require("fs");
var args= process.argv.slice(2), list= args[0] == "--list";
if (list) args.shift();
if (args.length != (list? 1 : 3)) {
   console.error("usage: renumber-opcodes.js --list in.js\n       renumber-opcodes.js in.js out.js ORDER");
   process.exit(2);
}
var src= fs.readFileSync(args[0], "utf8");
var want= list? {} : JSON.parse(/^\s*\{/.test(args[2])? args[2] : fs.readFileSync(args[2], "utf8"));

// The three build_table(table, firstId, strings) calls, by table and first ID.
var tables= {
   "actions,-1":     {key: "act",  prefix: "A_"},
   "expressions,-5": {key: "expr", prefix: "X_"},
   "expressions,40": {key: "func", prefix: "X_"}
};
var ENTRY= /([A-Z]+)(.)(\d)(.)([a-z_$!@?]*)/g;   // same pattern as build_table
var ids= {}, current= {}, found= 0;

src= src.replace(/(build_table\((\w+), (-?\d+),\n)([^;]*?)(\n *\);)/g, function(all, head, table, start, body, tail) {
   var info= tables[table + "," + start], entries= {}, order= [], next, out= "";
   if (!info) throw new Error("unexpected build_table(" + table + ", " + start + ")");
   found++;
   // body is a concatenation of string literals; evaluate it to get the spec
   eval("(" + body + ")").replace(ENTRY, function(entry, name) { entries[name]= entry; order.push(name); });
   current[info.key]= order;
   next= want[info.key] || order;
   if (next.slice().sort().join() != order.slice().sort().join())
      throw new Error("\"" + info.key + "\" must list exactly: " + order.join(" "));
   next.forEach(function(name, i) { ids[info.prefix + name]= +start + i; });
   // four entries per line, padded into columns like the original
   next.forEach(function(name, i) {
      var text= JSON.stringify(entries[name]), lastOnLine= i % 4 == 3 || i == next.length - 1;
      out+= (i % 4? " + " : i? "\n    + " : "      ") + (lastOnLine? text : (text + "              ").slice(0, Math.max(14, text.length)));
   });
   return head + out + tail;
});
if (found != 3) throw new Error("expected three build_table calls, found " + found);

if (list) {
   console.log(JSON.stringify(current).replace(/,"/g, ", \"").replace(/\], /g, "],\n "));
   process.exit(0);
}
// Every opcode constant must belong to a table; an unknown one means the
// source and this tool disagree about the naming scheme.
src= src.replace(/\b([XA]_[A-Z]+)= -?\d+/g, function(all, name) {
   if (!ids.hasOwnProperty(name)) throw new Error("constant " + name + " has no table entry");
   return name + "= " + ids[name];
});
fs.writeFileSync(args[1], src);
