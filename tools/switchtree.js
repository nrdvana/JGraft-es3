#!/usr/bin/env node
/* Build-time preprocessor: rewrites `switch (id) { case CONST: ... }` over
 * opcode constants as a binary search of if/else comparisons, which minifies
 * smaller than case labels and breaks.
 *
 *   node tools/switchtree.js [options] src/JGraft.js > JGraft.pre.js
 *
 *   --check     also emit a runtime assertion that the discriminant is inside
 *               the assumed set of IDs (run the tests on this to prove hints)
 *   --only N    convert only the Nth switch (1-based), for measuring
 *   --ids LIST  override constants, e.g. --ids X_FOO=41,X_BAR=40 (experiments)
 *   --noreturn LIST  functions that always throw (default: fail), so a clause
 *               ending in a call to one does not fall through
 *   --quiet     no report on stderr
 *
 * The source stays the readable truth; nothing here is edited by hand.
 *
 * Which IDs can occur: the case labels must be constants named with a common
 * prefix (X_, A_) defined as `NAME= <integer>` in the source.  All constants
 * with that prefix form the universe.  IDs without a case label go to the
 * default clause; when the code before the switch has already excluded some
 * of them, say so on the default clause:
 *
 *      default: // only X_CASTBOOL..X_ROUND, X_FOO
 *
 * (IDs in that list that have their own case are ignored.)  With no default
 * clause the unlabelled IDs do nothing, and are still tested for.
 *
 * Fall-through is kept: clauses that run into the next one become a single
 * branch whose earlier parts are guarded by a test of the entry label.
 *
 * Terser is located through $TERSER (module directory), require("terser"),
 * or the `terser` executable on PATH.
 */
"use strict";
var fs= require("fs"), path= require("path"), child= require("child_process");

function loadTerser() {
   var tries= [process.env.TERSER, "terser"], i, bin;
   try {
      bin= fs.realpathSync(child.execSync("command -v terser", {shell: "/bin/sh"}).toString().trim());
      tries.push(path.resolve(path.dirname(bin), ".."));
   } catch (e) {}
   for (i= 0; i < tries.length; i++)
      if (tries[i]) try { return require(tries[i]); } catch (e) {}
   throw new Error("cannot find the terser module; set TERSER to its directory");
}

var args= process.argv.slice(2), opt= {check: false, only: 0, quiet: false, ids: "", noreturn: ["fail"]}, file;
while (args.length) {
   var arg= args.shift();
   if (arg == "--check") opt.check= true;
   else if (arg == "--quiet") opt.quiet= true;
   else if (arg == "--only") opt.only= +args.shift();
   else if (arg == "--ids") opt.ids= args.shift();
   else if (arg == "--noreturn") opt.noreturn= args.shift().split(",");
   else file= arg;
}
if (!file) { console.error("usage: switchtree.js [--check] [--only N] [--ids LIST] [--noreturn LIST] [--quiet] file.js"); process.exit(2); }

var src= fs.readFileSync(file, "utf8");
process.stdout.write(transform(src, opt).code);

function transform(src, opt) {
   var ast= loadTerser().minify_sync(src, {parse: {}, compress: false, mangle: false, format: {ast: true, code: false}}).ast;
   var consts= {}, edits= [], switches= [], report= [], counter= 0, INDENT= "   ";

   src.replace(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]+)= (-?\d+)\b/g, function(all, name, value) { consts[name]= +value; });
   (opt.ids || "").replace(/(\w+)=(-?\d+)/g, function(all, name, value) { consts[name]= +value; });

   function warn(message) { report.push("warning: " + message); }
   function endOf(node) { return node.end.endpos != null? node.end.endpos : node.end.pos + String(node.end.value).length; }
   // Visit node and descendants; fn returning true prunes the subtree.
   function walk(node, fn) {
      node._walk({_visit: function(n, descend) { if (fn(n) !== true && descend) descend.call(n); },
         push: function() {}, pop: function() {}, parent: function() {}});
   }
   // Source text of [from, to) with the pending edits inside it applied.
   function render(from, to) {
      var inside= edits.filter(function(e) { return e.a >= from && e.b <= to; }).sort(function(x, y) { return x.a - y.a; });
      var out= "", at= from;
      inside.forEach(function(e) { out+= src.slice(at, e.a) + e.text; at= e.b; });
      edits= edits.filter(function(e) { return inside.indexOf(e) < 0; });
      return out + src.slice(at, to);
   }
   // Remove common indentation and blank edges, then indent by pad.
   function reindent(text, pad) {
      var lines= text.replace(/[ \t]+$/gm, "").replace(/^\n+|\n+$/g, "").split("\n"), common= Infinity;
      if (lines.length == 1 && !lines[0]) return "";
      lines.forEach(function(line) { if (line) common= Math.min(common, /^ */.exec(line)[0].length); });
      return lines.map(function(line) { return line? pad + line.slice(common) : ""; }).join("\n");
   }
   function valueOf(node) {
      if (node.TYPE == "SymbolRef" && consts.hasOwnProperty(node.name)) return consts[node.name];
      if (node.TYPE == "Number") return node.value;
      if (node.TYPE == "UnaryPrefix" && node.operator == "-" && node.expression.TYPE == "Number") return -node.expression.value;
      return null;
   }
   // Does control never run off the end of this statement?  2 = by leaving
   // the function or loop (return/throw/continue), 1 = by a break of ours.
   function leaves(node) {
      var a, b;
      if (!node) return 0;
      if (node.TYPE == "Return" || node.TYPE == "Throw" || node.TYPE == "Continue") return 2;
      if (node.TYPE == "SimpleStatement" && node.body.TYPE == "Call" && node.body.expression.TYPE == "SymbolRef"
         && opt.noreturn.indexOf(node.body.expression.name) >= 0) return 2;
      if (node.TYPE == "Break") return node.label? 2 : 1;
      if (node.TYPE == "BlockStatement") return node.body.length? leaves(node.body[node.body.length - 1]) : 0;
      if (node.TYPE == "If") return (a= leaves(node.body)) && (b= leaves(node.alternative))? Math.min(a, b) : 0;
      return 0;
   }

   /* Membership tests.  domain is the sorted list of IDs still possible,
    * set a subset of it.  Returns the shortest expression that is true
    * exactly for the members, as an OR of ranges or an AND of excluded ranges.
    */
   function shortest(lo, hi) {
      var best= null, k;
      for (k= lo; k <= hi; k++) if (best === null || String(k).length < String(best).length) best= k;
      return best;
   }
   function runs(domain, member) {
      var out= [], i, start= -1;
      for (i= 0; i <= domain.length; i++) {
         if (i < domain.length && member(domain[i])) { if (start < 0) start= i; }
         else if (start >= 0) { out.push([start, i - 1]); start= -1; }
      }
      return out;
   }
   function below(domain, i) { return shortest(domain[i - 1] + 1, domain[i]); }      // id < K splits before index i
   function above(domain, i) { return shortest(domain[i], domain[i + 1] - 1); }      // id > K splits after index i
   function test(id, domain, set) {
      var last= domain.length - 1, has= function(v) { return set.indexOf(v) >= 0; };
      var inRuns= runs(domain, has), outRuns= runs(domain, function(v) { return !has(v); });
      if (!inRuns.length) return "false";
      if (!outRuns.length) return "true";
      var plain= inRuns.map(function(r) {
         return !r[0]? id + " < " + below(domain, r[1] + 1)
            : r[1] == last? id + " > " + above(domain, r[0] - 1)
            : r[0] == r[1]? id + " == " + domain[r[0]]
            : id + " > " + above(domain, r[0] - 1) + " && " + id + " < " + below(domain, r[1] + 1);
      });
      var negated= outRuns.map(function(r) {
         return !r[0]? id + " > " + above(domain, r[1])
            : r[1] == last? id + " < " + below(domain, r[0])
            : r[0] == r[1]? id + " != " + domain[r[0]]
            : "(" + id + " < " + below(domain, r[0]) + " || " + id + " > " + above(domain, r[1]) + ")";
      });
      plain= plain.length > 1? plain.map(function(t) { return /&&/.test(t)? "(" + t + ")" : t; }).join(" || ") : plain[0];
      negated= negated.join(" && ");
      return minLen(negated) < minLen(plain)? negated : plain;
   }
   // Rough minified length of a test (one-letter identifier, no spaces).
   function minLen(text) { return text.replace(/[A-Za-z_]\w*/g, "x").replace(/\s+/g, "").length; }
   function caseLen(ids) { return ids.reduce(function(sum, v) { return sum + ("case " + v + ":").replace("case -", "case-").length; }, 0); }

   function convert(node, number) {
      var id= node.expression, clauses= node.body, family, universe, labelled= {}, chains= [], chain= null, pending= [];
      var where= "switch " + number + " (line " + node.start.line + ")", needLabel= false, label= "jgSwitch" + number;
      var hasDefault= false, defaultOnly= null, problem= null, stats= {tests: 0, testBytes: 0, caseBytes: 0};

      if (id.TYPE != "SymbolRef") return warn(where + ": discriminant is not a plain variable; left alone");
      clauses.forEach(function(clause) {
         var value;
         if (clause.TYPE == "Default") return;
         value= valueOf(clause.expression);
         if (value === null || Math.floor(value) != value) problem= "a case label is not an integer constant";
         else if (labelled.hasOwnProperty(value)) problem= "duplicate case " + value;
         else labelled[value]= clause.expression.name || String(value);
         if (clause.expression.TYPE == "SymbolRef") {
            var prefix= /^[A-Z0-9]+_/.exec(clause.expression.name)[0];
            if (family && family != prefix) problem= "case labels mix constant families";
            family= prefix;
         }
      });
      if (!family) problem= problem || "case labels are not named constants";
      if (problem) return warn(where + ": " + problem + "; left alone");
      universe= Object.keys(consts).filter(function(name) { return name.indexOf(family) == 0; })
         .map(function(name) { return consts[name]; }).sort(function(x, y) { return x - y; });
      function nameOf(value) {
         var found= Object.keys(consts).filter(function(name) { return name.indexOf(family) == 0 && consts[name] == value; });
         return found[0] || String(value);
      }

      // Split the clauses into fall-through chains of {ids, text} parts.
      clauses.forEach(function(clause, index) {
         var isDefault= clause.TYPE == "Default", colon, bodyEnd, last, exit, hint;
         colon= src.indexOf(":", isDefault? clause.start.pos : endOf(clause.expression)) + 1;
         bodyEnd= index + 1 < clauses.length? clauses[index + 1].start.pos : endOf(node) - 1;
         if (isDefault) {
            hasDefault= true;
            hint= /^[ \t]*\/[\/*][ \t]*only\b([^\n*]*)/.exec(src.slice(colon, bodyEnd));
            if (hint) {
               defaultOnly= [];
               hint[1].replace(/(\w+)(?:\s*\.\.\s*(\w+))?/g, function(all, from, to) {
                  if (!consts.hasOwnProperty(from) || (to && !consts.hasOwnProperty(to))) throw new Error(where + ": unknown constant in '" + all + "'");
                  universe.forEach(function(v) { if (v >= consts[from] && v <= consts[to || from]) defaultOnly.push(v); });
               });
            }
            pending.push("default");
         }
         else pending.push(valueOf(clause.expression));
         // breaks that leave this switch
         clause.body.forEach(function(statement, at) {
            walk(statement, function(n) {
               if (/^(Switch|For|ForIn|While|Do|Function|Defun|Lambda)$/.test(n.TYPE)) return true;
               if (n.TYPE == "Break" && !n.label) {
                  if (n === statement && at == clause.body.length - 1) edits.push({a: n.start.pos, b: endOf(n), text: ""});
                  else { needLabel= true; edits.push({a: n.start.pos, b: endOf(n), text: "break " + label + ";"}); }
               }
            });
         });
         last= clause.body[clause.body.length - 1];
         exit= leaves(last);
         if (!clause.body.length) return;                 // label only: joins the next clause
         if (!chain) chains.push(chain= {parts: [], exits: false, broke: false});
         chain.parts.push({ids: pending, text: render(colon, bodyEnd)});
         pending= [];
         if (exit || index == clauses.length - 1) {
            chain.exits= exit == 2;
            chain.broke= exit == 1;
            chain= null;
         }
      });
      if (pending.length) {                                // trailing labels with no body
         if (!chain) chains.push(chain= {parts: [], exits: false, broke: false});
         chain.parts.push({ids: pending, text: ""});
      }

      // Resolve "default" to the IDs that reach it, and fix the domain.
      var rest= (defaultOnly || universe).filter(function(v) { return !labelled.hasOwnProperty(v); });
      var domain= Object.keys(labelled).map(Number).concat(rest).sort(function(x, y) { return x - y; });
      var branchOf= {};
      if (!hasDefault && rest.length) chains.push({parts: [{ids: ["default"], text: ""}], exits: false, broke: false, implicit: true});
      chains.forEach(function(c, index) {
         c.set= [];
         c.parts.forEach(function(part) {
            var ids= [];
            part.ids.forEach(function(v) { if (v == "default") ids= ids.concat(rest); else ids.push(v); });
            part.ids= ids;
            c.set= c.set.concat(ids);
         });
         c.set.forEach(function(v) { branchOf[v]= index; });
      });
      Object.keys(labelled).forEach(function(v) {
         if (universe.indexOf(+v) < 0) warn(where + ": case " + labelled[v] + " is not in the " + family + " constants");
      });

      function countTest(text, replacedIds, what) {
         stats.tests++;
         stats.testBytes+= minLen(text);
         if (replacedIds && minLen(text) > caseLen(replacedIds) + 6)
            warn(where + ": " + what + " `" + text + "` (" + minLen(text) + " bytes) costs more than its "
               + replacedIds.length + " case label(s) and break (" + (caseLen(replacedIds) + 6) + ")");
      }
      // The body of one chain, given the IDs known possible on arrival.
      function body(c, known, pad) {
         var out= [], seen= [], names= known.map(nameOf).join(", ");
         out.push(pad + "// " + (names.length > 100? names.slice(0, 97) + "..." : names));
         c.parts.forEach(function(part) {
            var text, guard;
            seen= seen.concat(part.ids);
            guard= seen.filter(function(v) { return known.indexOf(v) >= 0; });
            if (!guard.length || !/\S/.test(part.text)) return;
            if (guard.length == known.length) out.push(reindent(part.text, pad));
            else {
               text= test(id.name, known, guard);
               countTest(text, guard, "fall-through guard");
               out.push(pad + "if (" + text + ") {", reindent(part.text, pad + INDENT), pad + "}");
            }
         });
         return out.length > 1? out.join("\n") : "";
      }
      // Decision tree over the IDs in ids (sorted).  Returns {text, exits}.
      function tree(ids, pad) {
         var present= [], i, cuts= [], best, left, right, cond, c, choice, cost, others;
         ids.forEach(function(v) { if (present.indexOf(branchOf[v]) < 0) present.push(branchOf[v]); });
         if (present.length == 1) {
            c= chains[present[0]];
            return {text: body(c, ids, pad), exits: c.exits};
         }
         // Cut points that keep every branch on one side.
         for (i= 1; i < ids.length; i++) {
            if (branchOf[ids[i]] == branchOf[ids[i - 1]]) continue;
            left= ids.slice(0, i); right= ids.slice(i);
            if (left.every(function(v) { return right.every(function(w) { return branchOf[w] != branchOf[v]; }); }))
               cuts.push(i);
         }
         if (cuts.length) {
            // balance by number of branches on each side
            best= cuts[0];
            cuts.forEach(function(cut) {
               function spread(at) {
                  var l= {}, r= {};
                  ids.slice(0, at).forEach(function(v) { l[branchOf[v]]= 1; });
                  ids.slice(at).forEach(function(v) { r[branchOf[v]]= 1; });
                  return Math.abs(Object.keys(l).length - Object.keys(r).length);
               }
               if (spread(cut) < spread(best)) best= cut;
            });
            left= ids.slice(0, best); right= ids.slice(best);
            cond= id.name + " < " + below(ids, best);
            countTest(cond);
         }
         else {
            // Interleaved branches: take one out with an explicit test.
            present.forEach(function(index) {
               var members= ids.filter(function(v) { return branchOf[v] == index; });
               var text= test(id.name, ids, members);
               if (!choice || minLen(text) < cost) { choice= index; cost= minLen(text); cond= text; left= members; }
            });
            right= ids.filter(function(v) { return branchOf[v] != choice; });
            countTest(cond, chains[choice].implicit? null : left, "test");
         }
         left= tree(left, pad + INDENT);
         // an empty or returning "then" side needs no else
         if (!left.text) {
            right= tree(right, pad + INDENT);
            cond= negate(cond);
            return {text: right.text? pad + "if (" + cond + ") {\n" + right.text + "\n" + pad + "}" : "", exits: false, chain: true};
         }
         if (left.exits) {
            right= tree(right, pad);
            return {text: pad + "if (" + cond + ") {\n" + left.text + "\n" + pad + "}" + (right.text? "\n" + right.text : ""), exits: right.exits};
         }
         // a nested test on the else side reads better as "else if"
         right= tree(right, pad);
         if (right.text) right.text= right.chain? pad + "else " + right.text.slice(pad.length)
            : pad + "else {\n" + right.text.replace(/^(?=.)/gm, INDENT) + "\n" + pad + "}";
         return {text: pad + "if (" + cond + ") {\n" + left.text + "\n" + pad + "}" + (right.text? "\n" + right.text : ""), exits: false, chain: true};
      }
      function negate(cond) {
         var m= /^(\w+) (<|>|==|!=) (-?\d+)$/.exec(cond);
         return !m? "!(" + cond + ")" : m[2] == "<"? m[1] + " > " + (m[3] - 1) : m[2] == ">"? m[1] + " < " + (+m[3] + 1)
            : m[1] + (m[2] == "=="? " != " : " == ") + m[3];
      }

      var lineStart= src.lastIndexOf("\n", node.start.pos) + 1, pad= /^[ \t]*/.exec(src.slice(lineStart))[0];
      var result= tree(domain, pad + INDENT), text;
      text= "{ // switch (" + id.name + ")\n";
      if (opt.check) {
         text+= pad + INDENT + "if (!(" + runs(range(domain[0], domain[domain.length - 1]), function(v) { return domain.indexOf(v) >= 0; })
            .map(function(r) { return id.name + " >= " + (domain[0] + r[0]) + " && " + id.name + " <= " + (domain[0] + r[1]); }).join(" || ")
            + ")) throw new Error(\"switchtree: unexpected id \" + " + id.name + " + \" at " + where + "\");\n";
      }
      text+= result.text + "\n" + pad + "}";
      if (needLabel) text= label + ": " + text;
      edits.push({a: node.start.pos, b: endOf(node), text: text});

      clauses.forEach(function(clause) { if (clause.TYPE != "Default") stats.caseBytes+= caseLen([valueOf(clause.expression)]); });
      stats.caseBytes+= (hasDefault? 8 : 0) + chains.filter(function(c) { return c.broke; }).length * 6 + ("switch(x){}").length;
      report.push(where + ": " + domain.length + " ids, " + chains.length + " branches, " + stats.tests + " tests; estimated "
         + stats.caseBytes + " bytes of switch syntax -> " + (stats.testBytes + stats.tests * 9) + " bytes of tests" + (needLabel? " (labelled block)" : ""));
   }
   function range(lo, hi) { var out= [], v; for (v= lo; v <= hi; v++) out.push(v); return out; }

   walk(ast, function(n) { if (n.TYPE == "Switch") switches.push(n); });
   // Inner switches start later than the ones containing them: do them first.
   switches.map(function(node, index) { return {node: node, number: index + 1}; }).reverse().forEach(function(entry) {
      if (!opt.only || opt.only == entry.number) convert(entry.node, entry.number);
   });
   var code= render(0, src.length);
   if (!opt.quiet) console.error(report.reverse().join("\n"));
   return {code: code, report: report};
}
