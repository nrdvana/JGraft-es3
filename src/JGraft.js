(function(global) {
"use strict";

/* Trusted built-ins, captured once.  Input objects can shadow any method
 * name, so nothing is ever called through a value that came from the caller.
 */
var hasOwn= Object.prototype.hasOwnProperty,
   objectTag= Object.prototype.toString,
   defineProperty= Object.defineProperty,
   getDescriptor= Object.getOwnPropertyDescriptor;

/* Error codes, as indexes into codeNames.  A Failure is the only thing the
 * library throws internally; apply() converts it to an Error at the boundary.
 */
var NO_MATCH= 0, RUNTIME= 1, INVALID= 2, UNSUPPORTED= 3, RESOURCE= 4;
var codeNames= ["NO_MATCH", "RUNTIME_ERROR", "INVALID_GRAFT", "UNSUPPORTED_GRAFT", "RESOURCE_LIMIT"];

/* Type tags are single bits so a set of accepted types is one mask. */
var T_NULL= 1, T_BOOL= 2, T_NUM= 4, T_STR= 8, T_ARR= 16, T_OBJ= 32, T_DATE= 64, T_MAC= 128;

/* Opcode IDs referenced by name in the code; Terser folds them. */
var X_CAP= -5, X_TEMP= -4, X_STASH= -3, X_CONST= -2, X_EX= -1, X_NODE= 0,
   X_ANY= 1, X_ALL= 2, X_HAS= 3, X_IS= 4, X_NONE= 5, X_EXISTS= 6, X_ARRAY= 7, X_STR= 8,
   X_NUM= 9, X_BOOL= 10, X_DATE= 11, X_CHARS= 12, X_WITH= 13, X_REP= 14, X_START= 15,
   X_END= 16, X_CAN= 17, X_CANT= 18, X_SEQ= 19, X_GROUP= 20, X_LONG= 21, X_SHORT= 22,
   X_NEAR= 23, X_CAPTURE= 40, X_DATA= 41, X_LOCAL= 42, X_ACT= 43, X_VAL= 44, X_PAT= 45,
   X_REG= 46, X_CASTBOOL= 47, X_CASTNUM= 48, X_CASTSTR= 49, X_CASTDATE= 50, X_LENGTH= 51,
   X_PROPS= 52, X_PROPV= 53, X_MKOBJ= 54, X_SLICE= 55, X_CONCAT= 56, X_SPLIT= 57,
   X_JOIN= 58, X_NOT= 59, X_AND= 60, X_OR= 61, X_CASE= 62, X_FAIL= 63, X_CURPROP= 64,
   X_MAP= 65, X_REDUCE= 66, X_FILTER= 67, X_LESS= 68, X_LESSEQ= 69, X_ADD= 70, X_SUB= 71,
   X_MUL= 72, X_DIV= 73, X_MOD= 74, X_POW= 75, X_LOG= 76, X_ROUND= 77;
var A_JGRAFT= -1, A_RAISE= 0, A_AT= 1, A_ATSPLIT= 2, A_MATCH= 3, A_IF= 4, A_COPY= 5,
   A_MOVE= 6, A_SPLICE= 7, A_WHILE= 8, A_CALL= 9;

/* Namespace kinds.  Kind 0 is the input tree or a temporary value standing in
 * for the current node; only kind 0 may have its root overwritten.
 */
var K_NODE= 0, K_CONST= 1, K_STASH= 2, K_TEMP= 3, K_CAP= 4;

var defaults= {mem: 67108864, ops: 4000000, new_obj: 1000000, depth: 200};

/* ---------------------------------------------------------------------------
 * Execution state.  Only one graft runs at a time, so this is module-global.
 * Scoping directives save what they change in locals and restore it; attempt()
 * restores the match-related part when it traps a RUNTIME_ERROR.
 */
var ops, opsMax, mem, memMax, objs, objsMax, depth, depthMax, depthPeak;
var nNs, nPath, nVal;        // current node: namespace, path cell from its root, cached value
var cNs, sNs, tNs, pNs;      // CONST, STASH, TEMP and CAP namespaces
var tOver;                   // chain of TEMP root overrides {k, v, u} from WITH/LOCAL/REDUCE
var mIs;                     // true while "is" mode is in effect
var mRx;                     // true while matching characters
var sink;                    // captures being collected: array of [name, record], or 0
var capBase;                 // path cell of the node where the current match began
var lastLit;                 // was the operand most recently fetched by av() a literal?
var logs;                    // RAISE records of the current attempt
var forbidProto;             // reject "__proto__" keys with UNSUPPORTED_GRAFT
var AM;                      // state of the array match in progress (see the matcher)
var special;                 // a macro or date has been created during this attempt
var at;                      // the directive being executed, for error reports
var rm;                      // SPLIT element metadata of the last value, when it was a direct reference

function Failure(code, message) {
   this.c= code;
   this.message= message;
}

function fail(code, message) {
   throw new Failure(code, message);
}

/* Charge the resource counters before doing the work they describe. */
function use(o, m, n) {
   if ((ops+= o) > opsMax) fail(RESOURCE, "ops");
   if (m && (mem+= m) > memMax) fail(RESOURCE, "mem");
   if (n && (objs+= n) > objsMax) fail(RESOURCE, "new_obj");
}

function enter() {
   if (++depth > depthPeak && (depthPeak= depth) > depthMax) fail(RESOURCE, "depth");
}

/* ---------------------------------------------------------------------------
 * Values
 */

/* Private wrappers for the two value kinds JSON cannot express. */
function Macro(kind, body) {
   special= 1;
   this.k= kind;
   this.b= body;
}

function typeOf(v) {
   var t= typeof v;
   return v === null? T_NULL : t == "boolean"? T_BOOL : t == "number"? T_NUM : t == "string"? T_STR
      : t != "object"? 0 : v instanceof Macro? T_MAC : v instanceof DateV? T_DATE
      : (t= objectTag.call(v)) == "[object Array]"? T_ARR : t == "[object Date]"? T_DATE : T_OBJ;
}

function isArr(v) {
   return typeOf(v) == T_ARR;
}

/* An escaped array is an array whose only element is an array. */
function escaped(v) {
   return v.length == 1 && isArr(v[0]);
}

function isInt(v) {
   return typeof v == "number" && isFinite(v) && Math.floor(v) == v;
}

/* Own-property access that never trusts the prototype chain. */
function owns(o, k) {
   if (k === "__proto__") {
      if (forbidProto) fail(UNSUPPORTED, "__proto__ property");
      return getDescriptor? !!getDescriptor(o, k) : false;
   }
   return hasOwn.call(o, k);
}

function get(o, k) {
   return !owns(o, k)? undefined : k === "__proto__"? getDescriptor(o, k).value : o[k];
}

function set(o, k, v) {
   if (k === "__proto__") {
      if (forbidProto || !defineProperty) fail(UNSUPPORTED, "__proto__ property");
      // some engines ignore a redefinition, so remove an existing property first
      if (getDescriptor(o, k)) delete o[k];
      defineProperty(o, k, {value: v, writable: true, enumerable: true, configurable: true});
   }
   else o[k]= v;
}

function del(o, k) {
   if (owns(o, k)) delete o[k];
}

/* Own enumerable keys, in host order. */
function keys(o) {
   var r= [], k;
   for (k in o) if (owns(o, k)) r.push(k);
   use(r.length);
   return r;
}

/* Strings are sequences of code points; a lone surrogate is one element. */
var surrogate= /[\ud800-\udfff]/, codePoints= /[\ud800-\udbff][\udc00-\udfff]|[\s\S]/g;

function chars(s) {
   use(s.length, s.length * 8, 1);
   return s.match(codePoints) || [];
}

function strLen(s) {
   return surrogate.test(s)? chars(s).length : s.length;
}

/* Code point of a one-character string. */
function codeOf(c) {
   var a= c.charCodeAt(0);
   return c.length > 1? (a - 0xD800) * 0x400 + c.charCodeAt(1) + 0x2400 : a;
}

/* ---------------------------------------------------------------------------
 * Namespaces and ownership
 *
 * A namespace record holds a root value "v" and a parallel ownership tree "o".
 * An ownership node is true (the whole subtree is ours and may be mutated in
 * place), undefined (shared with the caller), or {a, c}: this container is
 * ours, "c" lists children by "$"+key and "a" is the answer for the rest.
 */
function Ns(v, kind, own) {
   this.v= v;
   this.k= kind;
   this.o= own;
}

function ownChild(o, k) {
   return o === true || (o && (hasOwn.call(o.c, k= "$" + k)? o.c[k] : o.a || undefined));
}

/* Shallow copy of a container we are about to modify. */
function shallow(v) {
   var r, i, ks;
   if (isArr(v)) {
      use(v.length, v.length * 8 + 32, 1);
      r= v.slice(0);
      if (v[META]) r[META]= cloneMeta(v[META]);
   }
   else {
      ks= keys(v);
      use(ks.length, ks.length * 16 + 32, 1);
      r= {};
      for (i= 0; i < ks.length; i++) set(r, ks[i], get(v, ks[i]));
   }
   return r;
}

/* Deep copy for storing a value.  The result shares nothing, so its ownership
 * node is simply true.  With "out" set (the destination is the input tree)
 * dates are exported and macros are refused.
 */
function copy(v, out) {
   var t= typeOf(v), r, i, ks;
   if (t == T_ARR) {
      enter();
      use(v.length + 1, v.length * 8 + 32, 1);
      r= [];
      for (i= 0; i < v.length; i++) r[i]= copy(elem(v, i), out);
      if (v[META]) r[META]= cloneMeta(v[META]);
      depth--;
   }
   else if (t == T_OBJ) {
      enter();
      ks= keys(v);
      use(ks.length + 1, ks.length * 16 + 32, 1);
      r= {};
      for (i= 0; i < ks.length; i++) set(r, ks[i], copy(get(v, ks[i]), out));
      depth--;
   }
   else if (t == T_STR) {
      use(1, v.length * 2);
      r= v;
   }
   else if (out && t == T_MAC) fail(RUNTIME, "Macro objects cannot be stored in the data tree");
   else r= out && t == T_DATE? exportDate(v) : v;
   return r;
}

/* Path cells form a linked list from the current node back to its namespace
 * root, so entering and leaving a child is one assignment.
 */
function cellKeys(c) {
   var r= [];
   for (; c; c= c.u) r.unshift(c.k);
   return r;
}

/* Read element i of an array, refusing one that a MOVE has queued for deletion. */
function elem(a, i) {
   if (gone(a, i)) fail(RUNTIME, "Array element is pending deletion");
   return a[i];
}

/* Array metadata lives in one expando property on arrays the library owns:
 * d = map of indexes pending deletion, q = queued half-index insertions,
 * and the SPLIT metadata fields.
 */
var META= "\u0000jg";

function gone(a, i) {
   return isArr(a) && a[META] && a[META].d && a[META].d[i];
}

function revive(a, i) {
   if (gone(a, i)) delete a[META].d[i];
}

/* Resolve one selector against a container for reading.  Returns the child
 * value, or undefined when there is none.  The resolved selector is left in
 * stepKey; stepGone is set when the element exists but is pending deletion.
 */
var stepKey, stepGone, stepArr;
function step(v, k) {
   var t= typeOf(v);
   stepGone= 0;
   stepKey= k;
   stepArr= t == T_ARR? v : 0;
   if (t == T_ARR) {
      if (typeof k != "number") return;
      if (k < 0) stepKey= k+= v.length;
      if (k < 0 || k >= v.length) return;
      if (gone(v, k)) {
         stepGone= 1;
         return;
      }
      return v[k];
   }
   if (t == T_OBJ) return typeof k == "string"? get(v, k) : undefined;
   if (t == T_DATE) return typeof k == "string"? dateField(v, k) : undefined;
}

/* Follow keys from v.  Returns undefined when the path does not exist.  With
 * "cells" given as a starting cell, leaves the final cell in walkCell.
 */
var walkCell, walkGone;
function walk(v, ks, cell) {
   var i;
   use(ks.length);
   walkGone= stepArr= 0;
   for (i= 0; i < ks.length && v !== undefined; i++) {
      v= step(v, ks[i]);
      cell= {u: cell, k: stepKey};
      if (stepGone && i == ks.length - 1) walkGone= 1;
   }
   walkCell= cell;
   return i < ks.length? undefined : v;
}

/* Make the ownership nodes along a path explicit, so a child that is not
 * wholly ours can be recorded beneath a subtree that was.
 */
function explicit(ns, ks) {
   var o= ns, f= "o", i, n;
   for (i= 0; i <= ks.length; i++) {
      n= f == "o"? o.o : o.c[f];
      if (n === true) n= f == "o"? (o.o= {a: true, c: {}}) : (o.c[f]= {a: true, c: {}});
      if (!n || i == ks.length) return;
      o= n;
      f= "$" + (i || !ns.k || typeof ks[0] != "number"? ks[i] : String(ks[i]));
      if (!hasOwn.call(o.c, f)) {
         if (!o.a) return;
         o.c[f]= true;
      }
   }
}

/* Assign value v, with ownership node o, at a path below a namespace root.
 * Containers on the way are created when missing and cloned when shared.
 * mode 0 assigns; mode 1 returns the container and leaves the resolved final
 * selector in stepKey without assigning (used by MOVE and SPLICE).
 */
var putArr, putApp, putRev;
function put(ns, ks, v, o, mode) {
   var n= ks.length, i, hold= ns, hk= "v", cur= ns.v, co= ns.o, po, pk, k, t;
   use(n + 1);
   putArr= 0;
   if (!n) {
      if (ns.k) fail(RUNTIME, "Cannot replace the root of this namespace");
      ns.v= v;
      ns.o= o;
      return;
   }
   if (o !== true) explicit(ns, ks);
   co= ns.o;
   for (i= 0; i < n; i++) {
      k= ks[i];
      if (!i && ns.k && typeof k == "number") k= String(k);
      if (cur === undefined || (hold !== ns && gone(hold, hk))) {
         // auto-vivify; a slot pending deletion counts as empty and is revived
         if (hold !== ns) revive(hold, hk);
         use(1, 32, 1);
         cur= typeof k == "string"? {} : [];
         // a new container is wholly ours unless a shared value is going inside it
         co= o === true || {a: true, c: {}};
         if (hold === ns) {
            ns.v= cur;
            ns.o= co;
         }
         else {
            set(hold, hk, cur);
            if (po) po.c[pk]= co;
         }
      }
      else if (!(typeOf(cur) & (T_ARR | T_OBJ))) fail(RUNTIME, "Path does not match the data");
      else if (!co) {
         cur= shallow(cur);
         co= {a: false, c: {}};
         if (hold === ns) {
            ns.v= cur;
            ns.o= co;
         }
         else {
            set(hold, hk, cur);
            po.c[pk]= co;
         }
      }
      t= typeOf(cur);
      if (i == n - 1 && mode) {
         stepKey= k;
         return cur;
      }
      if (t == T_ARR) {
         if (k === false) k= cur.length;
         if (typeof k != "number") fail(RUNTIME, "Array selector must be an integer");
         if (k < 0) k+= cur.length;
         if (!isInt(k) || k < 0 || k > cur.length) fail(RUNTIME, "Array index out of range");
      }
      else if (t != T_OBJ || typeof k != "string") fail(RUNTIME, "Path does not match the data");
      if (i == n - 1) {
         putArr= putApp= putRev= 0;
         if (t == T_ARR) {
            putArr= cur;
            if (k == cur.length) {
               use(1, 8);
               putApp= 1;
            }
            if (gone(cur, k)) putRev= 1;
            revive(cur, k);
         }
         stepKey= k;
         set(cur, k, v);
         if (co !== true) co.c["$" + k]= o;
         return;
      }
      hold= cur;
      hk= k;
      cur= t == T_ARR? cur[k] : get(cur, k);
      if (co === true) po= 0;
      else {
         po= co;
         pk= "$" + k;
      }
      co= ownChild(co, k);
   }
}

/* ---------------------------------------------------------------------------
 * Directive table
 *
 * Each entry is NAME, a return-type class, the minimum argument count, a
 * shape, and argument classes.  Shapes: a digit is the maximum count, "*" is
 * unbounded, "&" means the last two classes repeat as pairs, "%" means two
 * classes alternate with an optional final argument of the third class.
 * Classes name a context and, for value context, the accepted types:
 *   a action    m node match    q sequence match    r regex    p path
 *   k path selector    l literal name    _ literal name or null    x unchecked
 *   v any  b boolean  n number  i integer  u non-negative integer  s string
 *   y array  o object  t string|array  z number|null  w array|null
 * The three segments are expressions from -5, functions from 40, and actions.
 */
var masks= {v: 255, x: 255, b: 2, n: 4, i: 4, u: 4, s: 8, y: 16, o: 32, t: 24, z: 5, w: 17,
   c: 34, h: 128, d: 64, e: 13, k: 30, g: 12, j: 12, f: 255, "$": 14, "!": 78, "@": 168, "?": 136};
var table= {};
(function() {
   var segs= ("CAPv0*kTEMPv1*kSTASHv0*kCONSTv0*kEXv11pNODEv0*k"
      + "ANYb1*mALLb1*mHASb12mvISb12mvNONEb1*mEXISTSb01pARRAYb0*iqSTRb01rNUMb02zzBOOLb00DATEb00"
      + "CHARSb0*xWITHb3&mlvREPb03uiqSTARTb00ENDb00CANb0*qCANTb0*qSEQb0*qGROUPb1*xqLONGb0*q"
      + "SHORTb0*qNEARb1*xq"
      + "|CAPTUREc11mDATAv11xLOCALv1&v_vACTh11aVALh11vPATh0*qREGh0*r"
      + "CASTBOOLb01$CASTNUMn01gCASTSTRs01!CASTDATEd01vLENGTHn01tPROPSy01oPROPVy01o"
      + "MKOBJo1&wsvSLICEt12xtCONCATt1*tSPLITy12@sJOINs12@yNOTb1*bANDb1*bORb1*b"
      + "CASEv2%mvvFAILf00CURPROPe00MAPy12vyREDUCEv34vlvyFILTERy12myLESSb12vvLESSEQb12vv"
      + "ADDn0*xSUBn22nnMULn0*xDIVn22nnMODn22nnPOWn12nnLOGn12nnROUNDg02xg"
      + "|JGRAFTv1*xaRAISEv23xsvATv1*paATSPLITv2*p@aMATCHv1*maIFv0%maaCOPYv2&vpMOVEv2&xx"
      + "SPLICEv2*pxvWHILEv1*baCALLv1&plv").split("|"), starts= [-5, 40, -1], s;
   function add(all, name, ret, min, shape, cls) {
      var e= {i: starts[s], r: masks[ret], n: +min, s: shape, c: cls, a: s > 1, f: ret == "f"};
      table[name]= table[(s > 1? "a" : "e") + starts[s]++]= e;
   }
   for (s= 0; s < 3; s++) segs[s].replace(/([A-Z]+)(.)(\d)(.)([a-z_$!@?]*)/g, add);
})();

/* Look up the directive at the head of e in the action or expression family. */
function entry(e, action) {
   var op= e[0], ent;
   if (typeof op == "string") {
      ent= hasOwn.call(table, op) && /^[A-Z]/.test(op)? table[op] : 0;
      if (ent && ent.a != !!action) ent= 0;
   }
   else if (isInt(op)) ent= table[(action? "a" : "e") + op];
   if (!ent) fail(INVALID, e.length? "Unknown " + (action? "action" : "expression") : "Empty directive");
   return ent;
}

/* Is the source a directive (an array that is not an escaped array)? */
function isDir(s) {
   return isArr(s) && !escaped(s);
}

/* Pre-evaluation type mask of a value-context source. */
function pre(s) {
   var t= typeOf(s), ent;
   if (t != T_ARR) return t;
   if (escaped(s)) return T_ARR;
   ent= entry(s, 0);
   if (ent.i > X_WITH && ent.i < X_CAPTURE) fail(INVALID, "Sequence test where a single node is expected");
   if (ent.i == X_LOCAL) {
      if (s.length < 2) fail(INVALID, "LOCAL requires an expression");
      return pre(s[1]);
   }
   return ent.r;
}

/* Static check of one argument source against its class.  Nothing is
 * evaluated; only the opcode of a directive argument is inspected.
 */
function okVal(v, ch) {
   return (typeOf(v) & masks[ch]) && (typeof v != "number" || !(ch == "i" || ch == "u" || ch == "j")
      || (isInt(v) && (ch != "u" || v >= 0)));
}

function chk(s, ch, sq) {
   var t= typeOf(s), dir= t == T_ARR && !escaped(s), id;
   if (sq && ch == "m") ch= "q";
   if (ch == "x") return;
   if (ch == "a") {
      if (!dir) fail(INVALID, "Expected an action");
      entry(s, 1);
   }
   else if (ch == "l" || ch == "_") {
      if (!(t == T_STR || isInt(s) || (ch == "_" && s === null))) fail(INVALID, "Expected a literal name");
   }
   else if (dir && (ch == "m" || ch == "q" || ch == "r" || ch == "p")) {
      id= entry(s, 0).i;
      if (ch == "m" && id > X_WITH && id < X_CAPTURE) fail(INVALID, "Sequence test where a single node is expected");
      if (ch == "p" && (id > X_NODE || id == X_EX)) fail(INVALID, "Expected a reference expression");
   }
   else if (ch == "m" || ch == "q") return;
   else if (ch == "r") {
      if (!(t == T_STR || (isInt(s) && s >= 0))) fail(INVALID, "Invalid literal in regex context");
   }
   else if (ch == "p" || (ch == "k" && t != T_ARR)) {
      if (!(t == T_STR || s === false || (t == T_NUM && isFinite(s) && isInt(s * 2)))) fail(INVALID, "Invalid path selector");
   }
   else {
      if (!(pre(s) & masks[ch])) fail(INVALID, "Argument type can never be valid");
      if (!dir && !okVal(t == T_OBJ? {} : t == T_ARR? [] : s, ch)) fail(INVALID, "Literal argument is outside its domain");
   }
}

/* The up-front check of a directive: arity, then each argument's class. */
function check(e, ent, sq) {
   var n= e.length - 1, c= ent.c, L= c.length, sh= ent.s, i;
   if (n < ent.n || (sh == "&"? (n - L) % 2 : sh != "%" && sh != "*" && n > +sh))
      fail(INVALID, "Wrong number of arguments");
   for (i= 0; i < n; i++)
      chk(e[i + 1], sh == "&"? c.charAt(i < L - 2? i : L - 2 + (i - L + 2) % 2)
         : sh == "%"? c.charAt(i == n - 1 && n % 2? 2 : i % 2) : c.charAt(i < L? i : L - 1), sq);
}

/* Evaluate argument i in value context and check the result against a class.
 * A mismatch here is always RUNTIME_ERROR: literals were checked up front.
 */
function av(e, i, ch) {
   var s= e[i], v= val(s);
   lastLit= !(typeOf(s) & (T_ARR | T_OBJ));
   if (!okVal(v, ch)) fail(RUNTIME, "Argument has the wrong type");
   return v;
}

/* Fail for a bad operand: INVALID_GRAFT when it was literal, else RUNTIME_ERROR. */
function fault(message, lit) {
   fail((lit === undefined? lastLit : lit)? INVALID : RUNTIME, message);
}

/* ---------------------------------------------------------------------------
 * Value context
 */
function val(s) {
   var t= typeOf(s), r, i, ks, ms, any;
   if (t == T_ARR) {
      if (!escaped(s)) return exec(s);
      s= s[0];
      use(s.length + 1, s.length * 8 + 32, 1);
      r= [];
      ms= [];
      for (i= 0; i < s.length; i++) {
         r[i]= val(s[i]);
         if ((ms[i]= rm)) any= 1;
      }
      if (any) setMetas(r, ms);
      rm= 0;
      return r;
   }
   rm= 0;
   if (t == T_OBJ) {
      ks= keys(s);
      use(1, ks.length * 16 + 32, 1);
      r= {};
      for (i= 0; i < ks.length; i++) set(r, ks[i], val(get(s, ks[i])));
      rm= 0;
      return r;
   }
   return s;
}

/* ---------------------------------------------------------------------------
 * Paths
 */

/* Append the selector(s) produced by one path argument to ks. */
var pathLit;
function selector(s, ks, half) {
   var lit= !(typeOf(s) & (T_ARR | T_OBJ)), v= lit? s : val(s), i, list= isArr(v)? v : [v];
   if (!lit) pathLit= 0;
   for (i= 0; i < list.length; i++) {
      v= list[i];
      if (!(typeof v == "string" || v === false || (typeof v == "number" && isFinite(v)
            && (Math.floor(v) == v || (half && Math.floor(v * 2) == v * 2)))))
         fault("Invalid path selector", lit);
      ks.push(v);
   }
}

/* Resolve a path-context source to {i: namespace opcode, k: selectors}. */
function pathOf(s, dflt, half) {
   var ks= [], i, id= dflt;
   pathLit= 1;
   if (isArr(s)) {
      id= entry(s, 0).i;
      if (id > X_NODE || id == X_EX || escaped(s)) fail(INVALID, "Expected a reference expression");
      check(s, entry(s, 0));
      for (i= 1; i < s.length; i++) selector(s[i], ks, half && i == s.length - 1);
   }
   else selector(s, ks, half);
   return {i: id, k: ks, lit: pathLit};
}

function nsOf(id) {
   return id == X_CAP? pNs : id == X_TEMP? tNs : id == X_STASH? sNs : id == X_CONST? cNs : nNs;
}

/* Read a resolved path.  Returns undefined when it does not exist; walkGone
 * then says whether the final element exists but is pending deletion.
 */
function readPath(p) {
   var ks= p.k, v, o;
   if (p.i == X_NODE) return walk(nVal, ks, nPath);
   if (ks.length && typeof ks[0] == "number") {
      if (!isInt(ks[0])) return;
      ks= ks.slice(0);
      ks[0]= String(ks[0]);
   }
   if (p.i == X_TEMP) {
      if (!ks.length) fail(RUNTIME, "The TEMP namespace root cannot be referenced");
      for (o= tOver; o; o= o.u)
         if (o.k === ks[0]) {
            if (o.v instanceof Failure) throw o.v;
            return walk(o.v, ks.slice(1));
         }
   }
   return walk(nsOf(p.i).v, ks);
}

/* Read a path that must exist. */
function fetch(p) {
   var v= readPath(p);
   if (v === undefined) fail(RUNTIME, "Path does not exist");
   return v;
}

/* Namespace record and absolute selectors for writing a resolved path. */
function target(p) {
   if (p.i == X_CAP || p.i == X_CONST) fail(INVALID, "Namespace is read-only");
   if (p.i != X_NODE && !p.k.length) fault("A namespace root cannot be written", p.lit);
   return p.i == X_NODE? {n: nNs, k: cellKeys(nPath).concat(p.k)} : {n: nsOf(p.i), k: p.k};
}

/* Refresh the cached value of the current node after the tree changed. */
function sync() {
   nVal= walk(nNs.v, cellKeys(nPath));
}

/* ---------------------------------------------------------------------------
 * Matching single nodes
 */

/* Run fn(a, b) as a match attempt.  A RUNTIME_ERROR inside becomes a false
 * result with the match state put back; every other failure propagates.
 */
function attempt(fn, a, b) {
   var sD= depth, sN= nNs, sP= nPath, sV= nVal, sO= tOver, sI= mIs, sR= mRx, sS= sink,
      sL= sink && sink.length, sB= capBase, sA= AM, sT= at;
   try {
      return fn(a, b);
   }
   catch (x) {
      if (!(x instanceof Failure) || x.c != RUNTIME) throw x;
      depth= sD; nNs= sN; nPath= sP; nVal= sV; tOver= sO; mIs= sI; mRx= sR; sink= sS;
      if (sS) sS.length= sL;
      capBase= sB; AM= sA; at= sT;
      return false;
   }
}

/* Scalar equality as the match rules define it. */
function same(a, b) {
   var t= typeOf(a);
   return t == typeOf(b) && (t == T_DATE? dateCmp(a, b, 1) === 0 : a === b);
}

/* Does the current node match spec s?  With lit set, s is plain data (the
 * value of a function or reference) and its arrays are element lists.
 */
function match(s, lit) {
   var t= typeOf(s), v= nVal, ks, i, sP, r;
   use(1);
   if (mRx) {
      // a character: v is its code point
      if (t == T_STR && strLen(s) == 1) return v === codeOf(s);
      if (t == T_NUM) return v === s;
      if (t != T_ARR || lit || escaped(s)) fault("Value cannot match a character", !lit);
   }
   if (t == T_OBJ) {
      if (typeOf(v) != T_OBJ) return false;
      enter();
      if (mIs) {
         ks= keys(v);
         for (i= 0; i < ks.length; i++) if (!owns(s, ks[i])) return depth--, false;
      }
      ks= keys(s);
      sP= nPath;
      r= true;
      for (i= 0; r && i < ks.length; i++) {
         nPath= {u: sP, k: ks[i]};
         nVal= get(v, ks[i]);
         r= match(get(s, ks[i]), lit);
      }
      nPath= sP;
      nVal= v;
      depth--;
      return r;
   }
   if (t == T_ARR) {
      if (lit || escaped(s)) return isArr(v) && arrayMatch(lit? s : s[0], v, lit? 1 : 0);
      return matchOp(s);
   }
   return same(v, s);
}

/* Run a match of spec against a substitute current node. */
function matchValue(spec, value, lit) {
   var sN= nNs, sP= nPath, sV= nVal, sB= capBase, sR= mRx, r;
   nNs= new Ns(value, K_NODE);
   nPath= capBase= null;
   nVal= value;
   mRx= 0;
   r= match(spec, lit);
   nNs= sN; nPath= sP; nVal= sV; capBase= sB; mRx= sR;
   return r;
}

/* A directive in match context. */
function matchOp(e) {
   var sA= at, ent= entry(at= e, 0), id= ent.i, n= e.length, v= nVal, i, r, sS, sI, x, t;
   if (id < X_ANY || id > X_NEAR) {
      if (id == X_EX) {
         x= macro(e);
         if (x.k != X_VAL) {
            if (x.k == X_ACT || (x.k == X_REG) != !!mRx) fail(INVALID, "Macro expanded in the wrong context");
            enter();
            r= match(x.b);
            depth--;
            at= sA;
            return r;
         }
      }
      at= sA;
      return match(exec(e), 1);
   }
   if (id > X_WITH) fail(INVALID, "Sequence test where a single node is expected");
   enter();
   check(e, ent);
   switch (id) {
   case X_ANY:
   case X_NONE:
      sS= sink;
      sink= 0;
      for (i= 1, r= false; !r && i < n; i++) r= attempt(match, e[i]);
      sink= sS;
      if (id == X_NONE) r= !r;
      break;
   case X_ALL:
      for (i= 1, r= true; r && i < n; i++) r= match(e[i]);
      break;
   case X_HAS:
   case X_IS:
      sI= mIs;
      mIs= id == X_IS;
      if (n > 2) {
         x= av(e, 2, "v");
         // a reference or function spec is evaluated against the original node
         t= isDir(e[1]) && ((i= entry(e[1], 0).i) < X_ANY || i > X_NEAR) && (i != X_EX || macro(e[1]).k == X_VAL);
         r= matchValue(t? val(e[1]) : e[1], x, t);
      }
      else r= match(e[1]);
      mIs= sI;
      break;
   case X_EXISTS:
      if (n > 1) {
         x= pathOf(e[1], X_NODE);
         r= readPath(x) !== undefined || !!walkGone;
      }
      else r= v !== undefined;
      break;
   case X_ARRAY:
      r= isArr(v);
      if (r && n > 1) {
         x= av(e, 1, "i");
         if (n == 2) {
            r= mIs? v.length == x : v.length >= x;
         }
         else {
            if (x < 0) x+= v.length;
            r= x >= 0 && x <= v.length && arrayMatch(e, v, 2, x);
         }
      }
      break;
   case X_STR:
      r= typeof v == "string" && (n < 2 || arrayMatch(e[1], v, 3));
      break;
   case X_NUM:
      r= typeof v == "number";
      for (i= 1; i < n; i++) {
         x= av(e, i, "z");
         if (x !== null && !isFinite(x)) fault("Range bound must be finite");
         if (x !== null && r) r= i == 1? x <= v : v <= x;
      }
      break;
   case X_BOOL:
      r= typeof v == "boolean";
      break;
   case X_DATE:
      r= isDate(v);
      break;
   case X_CHARS:
      r= inChars(e, v);
      break;
   default: // WITH
      sS= tOver;
      bind(e, 2);
      r= match(e[1]);
      tOver= sS;
   }
   depth--;
   at= sA;
   return r;
}

/* Evaluate name/value pairs from e[i] on, stacking them as TEMP overrides.
 * A null name (LOCAL only) rebinds the current node instead.
 */
function bind(e, i) {
   var v;
   for (; i < e.length; i+= 2) {
      v= val(e[i + 1]);
      if (e[i] === null) {
         nNs= new Ns(v, K_NODE);
         nPath= null;
         nVal= v;
      }
      else tOver= {k: String(e[i]), v: v, u: tOver};
   }
}

/* Resolve the macro object an EX refers to. */
function macro(e) {
   var m;
   check(e, entry(e, 0));
   m= fetch(pathOf(e[1], X_CONST));
   if (!(m instanceof Macro)) fail(RUNTIME, "EX requires a macro object");
   use(1);
   return m;
}

/* Begin a new match state on the current node.  Returns false, or on success
 * true (want = 0) or the captures as an object (want = 1).
 */
function tryMatch(spec, want) {
   var sS= sink, sB= capBase, sI= mIs, sR= mRx, sA= AM, r, o, i, k;
   sink= want? [] : 0;
   capBase= nPath;
   mIs= false;
   mRx= 0;
   AM= 0;
   r= attempt(match, spec);
   if (r && want) {
      o= {};
      for (i= 0; i < sink.length; i++) {
         k= sink[i][0];
         if (owns(o, k)) fail(INVALID, "Duplicate capture name");
         set(o, k, sink[i][1]);
      }
      r= o;
   }
   sink= sS; capBase= sB; mIs= sI; mRx= sR; AM= sA;
   return r;
}

/* ---------------------------------------------------------------------------
 * Matching arrays and strings
 *
 * An array match first prepares a tree of small records from the pattern
 * (prep), then computes which positions are reachable (go), and only when
 * captures are wanted resolves the preferences (resolve/trace).
 *
 * Sets of positions are sorted lists of disjoint inclusive intervals stored
 * flat: [lo, hi, lo, hi, ...].  A wildcard is then one interval, whatever
 * its bounds.
 */
var N_LEAF= 0, N_SEQ= 1, N_ANY= 2, N_ALL= 3, N_REP= 4, N_CAN= 5, N_CANT= 6, N_START= 7, N_END= 8, N_WITH= 9;

/* Append an interval.  Out-of-order input is flagged for norm() to repair. */
function add(r, lo, hi) {
   var n= r.length;
   if (n && lo >= r[n - 2] && lo <= r[n - 1] + 1) {
      if (hi > r[n - 1]) r[n - 1]= hi;
   }
   else {
      if (n && lo < r[n - 2]) r.x= 1;
      r.push(lo, hi);
   }
}

function norm(r) {
   var p= [], i, o= [];
   if (!r.x) return r;
   use(r.length * 4);
   for (i= 0; i < r.length; i+= 2) p.push([r[i], r[i + 1]]);
   p.sort(function(a, b) {
      return a[0] - b[0];
   });
   for (i= 0; i < p.length; i++) add(o, p[i][0], p[i][1]);
   return o;
}

function inter(a, b) {
   var r= [], i= 0, j= 0, lo, hi;
   use((a.length + b.length) / 2);
   while (i < a.length && j < b.length) {
      lo= a[i] > b[j]? a[i] : b[j];
      hi= a[i + 1] < b[j + 1]? a[i + 1] : b[j + 1];
      if (lo <= hi) r.push(lo, hi);
      if (a[i + 1] < b[j + 1]) i+= 2; else j+= 2;
   }
   return r;
}

/* a without b */
function minus(a, b) {
   var r= [], i, j= 0, lo, hi;
   use((a.length + b.length) / 2);
   for (i= 0; i < a.length; i+= 2) {
      lo= a[i];
      hi= a[i + 1];
      while (j < b.length && b[j + 1] < lo) j+= 2;
      for (; j < b.length && b[j] <= hi; j+= 2) {
         if (b[j] > lo) r.push(lo, b[j] - 1);
         lo= b[j + 1] + 1;
         if (lo > hi) break;
      }
      if (lo <= hi) r.push(lo, hi);
   }
   return r;
}

function union(a, b) {
   var r= a.slice(0), i;
   for (i= 0; i < b.length; i+= 2) add(r, b[i], b[i + 1]);
   return norm(r);
}

function sameSet(a, b) {
   var i= a.length;
   if (i != b.length) return false;
   while (i--) if (a[i] != b[i]) return false;
   return true;
}

/* --- preparation --- */

/* Named options.  A literal object is checked before anything is evaluated
 * (INVALID_GRAFT); the value is then evaluated in full and checked again
 * (RUNTIME_ERROR).  spec maps each permitted key to an argument class.
 * Returns the evaluated value, which the caller inspects if not an object.
 */
function opts(src, spec) {
   var ks, i, k, v, x;
   if (typeOf(src) == T_OBJ) {
      ks= keys(src);
      for (i= 0; i < ks.length; i++) {
         k= ks[i];
         if (!hasOwn.call(spec, k)) fail(INVALID, "Unknown option " + k);
         chk(get(src, k), spec[k]);
      }
   }
   v= val(src);
   lastLit= !isDir(src);
   if (typeOf(v) == T_OBJ) {
      ks= keys(v);
      for (i= 0; i < ks.length; i++) {
         k= ks[i];
         if (!hasOwn.call(spec, k)) fail(RUNTIME, "Unknown option " + k);
         if (!okVal(get(v, k), spec[k])) fail(RUNTIME, "Option " + k + " has the wrong type");
      }
   }
   return v;
}

var groupSpec= {name: "j", prefix: "s", near: "i", "long": "b", exact: "b"};

function wild(mn, mx) {
   return {t: N_REP, mn: mn, mx: mx, i: AM.i++, pure: 1};
}

function kids(s, i, tr) {
   var r= [];
   for (; i < s.length; i++) r.push(prep(s[i], tr));
   return r;
}

/* Evaluate a WITH binding during preparation, keeping a failure as its value. */
function held(s) {
   var r= attempt(function() {
      return [val(s)];
   });
   return r? r[0] : new Failure(RUNTIME, "WITH binding failed during preparation");
}

/* Literal REP bounds as [min, max], max -1 meaning unbounded.  lit says
 * whether a violation is the graft's fault or the data's.
 */
function repBounds(e, lit) {
   var mn= e.length > 1? av(e, 1, "u") : 0, mx= e.length > 2? av(e, 2, "i") : e.length > 1? mn : -1;
   if (!mx) mx= mn;
   if (mx < -1 || (mx >= 0 && mx < mn)) fault("Invalid repetition bounds", lit);
   return [mn, mx];
}

/* Build the record for one element of a sequence pattern.  tr is true while
 * preferences and captures still count (not under ANY, REP, CAN, CANT).
 */
function prep(s, tr) {
   var X= {t: N_LEAF, x: s, is: mIs, w: 1, i: AM.i++, pure: !tr}, id= 99, ent, n= s && s.length, c, t= typeOf(s),
      sI= mIs, sP= AM.p, sQ= AM.q, sO= tOver, i, v;
   use(2, 96, 1);
   if (t == T_ARR && !escaped(s)) {
      ent= entry(s, 0);
      id= ent.i;
      if (id == X_EX) {
         v= macro(s);
         if (v.k != X_VAL) {
            if (v.k == X_ACT || (v.k == X_REG) != !!mRx) fail(INVALID, "Macro expanded in the wrong context");
            enter();
            X= prep(v.b, tr);
            depth--;
            return X;
         }
         if (mRx) X.w= undefined;
      }
      else if (id < X_ANY || id > X_NEAR) {
         // references and functions are evaluated per element
         if (mRx) X.w= undefined;
      }
      else if (id == X_ANY || id == X_ALL) {
         check(s, ent, 1);
         X.t= id == X_ANY? N_ANY : N_ALL;
         X.k= kids(s, 1, tr && id == X_ALL);
      }
      else if (id == X_WITH) {
         check(s, ent, 1);
         X.t= N_WITH;
         X.e= s;
         for (i= 2; i < n; i+= 2) tOver= {k: String(s[i]), v: held(s[i + 1]), u: tOver};
         X.k= [prep(s[1], tr)];
         tOver= sO;
      }
      else if (id == X_REP) {
         check(s, ent, 1);
         X.t= N_REP;
         X.e= s;
         if (!(isDir(s[1]) || isDir(s[2]))) {
            v= repBounds(s, 1);
            X.mn= v[0];
            X.mx= v[1];
         }
         else if (typeof s[2] == "number" && s[2] < -1) fail(INVALID, "Invalid repetition bounds");
         if (n > 3 && !(isDir(s[3]) && entry(s[3], 0).i == X_EXISTS && s[3].length == 1)) {
            X.k= [prep(s[3], 0)];
            X.run= !X.k[0].t && X.k[0].w == 1;
         }
      }
      else if (id > X_REP && id < X_SEQ) {
         check(s, ent, 1);
         X.t= id == X_START? N_START : id == X_END? N_END : id == X_CAN? N_CAN : N_CANT;
         if (id > X_END) X.k= [{t: N_SEQ, k: kids(s, 1, 0), pure: 1}];
      }
      else if (id > X_CANT) {
         // SEQ, GROUP, LONG, SHORT, NEAR
         check(s, ent, 1);
         X.t= N_SEQ;
         c= {};
         i= 1;
         if (id == X_LONG || id == X_SHORT) c["long"]= id == X_LONG;
         else if (id == X_NEAR) {
            chk(s[1], "i");
            c.near= av(s, 1, "i");
            i= 2;
         }
         else if (id == X_GROUP) {
            i= 2;
            v= opts(s[1], groupSpec);
            t= typeOf(v);
            if (t == T_OBJ) c= v;
            else if (t == T_BOOL) c["long"]= v;
            else if (t == T_STR || isInt(v)) c.name= v;
            else if (t != T_NULL) fault("Invalid GROUP configuration");
         }
         if (owns(c, "exact")) mIs= c.exact;
         if (owns(c, "name")) {
            if (!owns(c, "long")) c["long"]= true;
            if (tr) X.nm= AM.p + c.name;
         }
         if (owns(c, "near")) {
            if (AM.q) fail(INVALID, "Nested position preferences");
            AM.q= 1;
            if (tr) {
               X.near= c.near < 0? c.near + AM.n : c.near;
               AM.K[0].push({X: X, m: 0});
            }
         }
         if (tr && owns(c, "long")) {
            X.lg= c["long"];
            AM.K[1].push({X: X, m: 1});
         }
         if (X.near !== undefined || X.lg !== undefined) {
            X.key= 1;
            AM.K[2].push({X: X, m: 2});
         }
         if (owns(c, "prefix")) AM.p+= c.prefix;
         X.k= kids(s, i, tr);
         mIs= sI;
         AM.p= sP;
         AM.q= sQ;
         if (id == X_NEAR) X= {t: N_SEQ, k: [wild(0, -1), X], pure: !tr};
      }
      else check(s, ent);
   }
   if (!X.t) {
      if (mRx && id == 99) {
         // literal in regex context
         if (t == T_STR) {
            c= chars(s);
            for (i= 0; i < c.length; i++) c[i]= codeOf(c[i]);
            X.w= c.length;
            X.x= c;
            X.lit= 1;
         }
         else if (isInt(s) && s >= 0) {
            X.x= [s];
            X.lit= 1;
         }
         else fail(INVALID, "Value cannot match a character");
      }
      else if (tr && (t == T_OBJ || id == 99 && t == T_ARR || id == X_ARRAY || id == X_STR || id == X_IS || id == X_HAS)) {
         X.key= 1;
         AM.K[3].push({X: X, m: 2});
      }
   }
   return X;
}

/* --- reachability --- */

/* Test a leaf at position p with the element as the current node.  Returns
 * the number of elements consumed, or -1.
 */
function leafTest(X, p) {
   var sP= nPath, sV= nVal, sI= mIs, r, v, i, c, a= AM.a;
   if (X.lit) {
      c= X.x;
      for (i= 0; i < c.length; i++) if (a[p + i] !== c[i]) return -1;
      return c.length;
   }
   if (AM.g && gone(a, p)) fail(RUNTIME, "Array element is pending deletion");
   nPath= {u: AM.c, k: p};
   nVal= a[p];
   mIs= X.is;
   if (X.w === undefined) {
      // a computed value in regex context: a code point or a literal string
      v= val(X.x);
      r= -1;
      if (typeof v == "string") {
         c= chars(v);
         for (i= 0; i < c.length && a[p + i] === codeOf(c[i]); i++);
         if (i == c.length) r= i;
      }
      else if (typeof v == "number") {
         if (v === nVal) r= 1;
      }
      else fail(RUNTIME, "Value cannot match a character");
   }
   else r= p < AM.n && match(X.x)? 1 : -1;
   nPath= sP; nVal= sV; mIs= sI;
   return r;
}

function hit(X, p) {
   var k= X.i * (AM.n + 1) + p, r= AM.m[k], sS;
   if (r === undefined) {
      use(1);
      sS= sink;
      sink= 0;
      r= attempt(leafTest, X, p);
      sink= sS;
      AM.m[k]= r= r === false? -1 : r;
   }
   return r;
}

/* Map each string in the subject to the ascending list of its positions. */
function index() {
   var a= AM.a, n= AM.n, ix= AM.ix= {}, p, v, l;
   use(n, n * 16 + 32, 1);
   for (p= 0; p < n; p++)
      if (typeof (v= a[p]) == "string") {
         l= get(ix, v);
         if (!l) set(ix, v, l= []);
         l.push(p);
      }
   return ix;
}

/* With E absent: every position X can end at when started somewhere in S.
 * With E: the positions in S from which X can end somewhere in E.
 */
function go(X, S, E) {
   var r= [], t= X.t, i, j, p, e, w, T;
   if (X.A) S= inter(S, X.A);
   use(S.length + 1);
   if (t == N_START || t == N_END) return inter(E? inter(S, E) : S, t == N_START? [0, 0] : [AM.n, AM.n]);
   if (t == N_ANY) {
      for (i= 0; i < X.k.length; i++) {
         T= go(X.k[i], S, E);
         for (j= 0; j < T.length; j+= 2) add(r, T[j], T[j + 1]);
      }
      return norm(r);
   }
   if (t == N_SEQ && X.L === undefined) return fold(X, S, E);
   if (t == N_LEAF) {
      w= X.w;
      if (!E && typeof X.x == "string" && !mRx && !AM.g && S.length && S[S.length - 1] - S[0] > 16) {
         // a literal string over a wide span: look its positions up instead of testing each element
         T= get(AM.ix || index(), X.x) || [];
         use(T.length + 1);
         for (i= j= 0; i < T.length && j < S.length;) {
            p= T[i];
            if (p > S[j + 1]) j+= 2;
            else {
               if (p >= S[j]) add(r, p + 1, p + 1);
               i++;
            }
         }
         return r;
      }
      if (E && w !== undefined) {
         T= [];
         for (i= 0; i < E.length; i+= 2) if (E[i + 1] >= w) T.push(E[i] < w? 0 : E[i] - w, E[i + 1] - w);
         S= inter(S, T);
      }
   }
   for (i= 0; i < S.length; i+= 2)
      for (p= S[i]; p <= S[i + 1]; p++) {
         if (t == N_LEAF) {
            e= hit(X, p);
            if (e >= 0 && (!E || w !== undefined || inter(E, [p + e, p + e]).length)) add(r, E? p : p + e, E? p : p + e);
         }
         else {
            e= one(X, p);
            if (E) {
               if (inter(e, E).length) add(r, p, p);
            }
            else for (j= 0; j < e.length; j+= 2) add(r, e[j], e[j + 1]);
         }
      }
   return norm(r);
}

/* Run the children of a sequence over S.  With E, fold back to the starts
 * that reach E; with keep, return every intermediate trimmed set.
 */
function fold(X, S, E, keep) {
   var F= [S], n= X.k.length, i, T;
   for (i= 0; i < n; i++) F.push(go(X.k[i], F[i]));
   if (!E) return F[n];
   T= [];
   T[n]= inter(F[n], E);
   for (i= n; i--;) T[i]= go(X.k[i], F[i], T[i + 1]);
   return keep? T : T[0];
}

/* Bind a WITH's values for start s, then call fn under them with fresh memo
 * tables.  Returns fn's result, or undefined when a binding fails.
 */
function inWith(X, s, fn, a, b, c) {
   var sO= tOver, sM= AM.m, sQ= AM.o, sP= nPath, sV= nVal, r;
   nPath= {u: AM.c, k: s};
   nVal= AM.a[s];
   r= attempt(function() {
      bind(X.e, 2);
      return 1;
   });
   nPath= sP; nVal= sV;
   if (r) {
      AM.m= {};
      AM.o= {};
      r= fn(a, b, c);
      AM.m= sM;
      AM.o= sQ;
   }
   else r= undefined;
   tOver= sO;
   return r;
}

/* Evaluate computed REP bounds with the element at s as the current node. */
function boundsAt(X, s) {
   var sP= nPath, sV= nVal, r;
   nPath= {u: AM.c, k: s};
   nVal= AM.a[s];
   r= repBounds(X.e, 0);
   nPath= sP; nVal= sV;
   return r;
}

/* Count of consecutive hits of leaf L from s, memoised per position. */
function runLen(L, s) {
   var n= AM.n, base= -(L.i * (n + 1)) - 1, p= s, c;
   while (p < n && (c= AM.o[base - p]) === undefined && hit(L, p) >= 0) p++;
   if (c === undefined || p == n) {
      c= 0;
      if (p < n) AM.o[base - p]= 0;
   }
   while (p > s) AM.o[base - --p]= ++c;
   return c;
}

/* Ends reachable by one of the nodes that must be run a start at a time. */
function one(X, s) {
   var t= X.t, k= X.i * (AM.n + 1) + s, r, i, n= AM.n, mn, mx, cur, acc, nw, nxt, c;
   if (X.pure && (r= AM.o[k])) return r;
   use(1);
   if (t == N_SEQ) r= inter(fold(X, [s, s]), [s + X.L, s + X.L]);
   else if (t == N_ALL) {
      r= go(X.k[0], [s, s]);
      for (i= 1; r.length && i < X.k.length; i++) r= inter(r, go(X.k[i], [s, s]));
   }
   else if (t == N_CAN || t == N_CANT) r= (go(X.k[0], [s, s]).length > 0) == (t == N_CAN)? [s, s] : [];
   else if (t == N_WITH) r= inWith(X, s, go, X.k[0], [s, s]) || [];
   else {
      // REP
      r= [];
      mn= X.mn;
      mx= X.mx;
      if (mn === undefined) {
         c= attempt(boundsAt, X, s);
         if (c) {
            mn= c[0];
            mx= c[1];
         }
      }
      if (mn === undefined);
      else if (!X.k) {
         if (s + mn <= n) r= [s + mn, mx < 0 || s + mx > n? n : s + mx];
      }
      else if (X.run) {
         c= runLen(X.k[0], s);
         if (c >= mn) r= [s + mn, s + (mx < 0 || mx > c? c : mx)];
      }
      else {
         cur= [s, s];
         for (i= 0; ; i++) {
            if (i >= mn) {
               nw= minus(cur, r);
               r= union(r, cur);
               if (i > mn) cur= nw;
            }
            if ((mx >= 0 && i >= mx) || !cur.length) break;
            use(1);
            nxt= go(X.k[0], cur);
            if (i < mn && sameSet(nxt, cur)) {
               r= cur;
               break;
            }
            cur= nxt;
         }
      }
   }
   if (X.pure) AM.o[k]= r;
   return r;
}

/* --- resolution --- */

/* Path of the subject from the node where the match began. */
function capPath() {
   var r= [], c;
   for (c= AM.c; c && c !== capBase; c= c.u) r.unshift(c.k);
   return r;
}

/* Record that keyed node X can span s..e (e a set) in a complete match; in
 * the final pass, emit its capture instead.
 */
function note(X, s, e) {
   var sS;
   if (!AM.f) X.rec.push(s, e);
   else if (!X.done) {
      X.done= 1;
      use(1, 96, 2);
      if (!X.t) {
         sS= sink;
         sink= AM.s;
         attempt(leafTest, X, s);
         sink= sS;
      }
      else if (X.nm !== undefined) AM.s.push([X.nm, {path: capPath(), ofs: s, len: e[0] - s, lim: e[0]}]);
   }
}

/* Visit the tracked nodes below X using only starts in S and ends in E that
 * lie on complete matches.
 */
function trace(X, S, E) {
   var t= X.t, i, j, s, e, T;
   if (X.A) S= inter(S, X.A);
   use(S.length + 1);
   if (!t) {
      if (X.key) {
         T= go(X, S, E);
         for (i= 0; i < T.length; i+= 2) for (s= T[i]; s <= T[i + 1]; s++) note(X, s, [s + 1, s + 1]);
      }
   }
   else if (t == N_SEQ && !X.key) traceKids(X, S, E);
   else if (t == N_SEQ || t == N_ALL || t == N_WITH)
      for (i= 0; i < S.length; i+= 2)
         for (s= S[i]; s <= S[i + 1]; s++) {
            if (t == N_WITH) inWith(X, s, trace, X.k[0], [s, s], E);
            else {
               e= t == N_ALL? one(X, s) : fold(X, [s, s]);
               if (X.L !== undefined) e= inter(e, [s + X.L, s + X.L]);
               e= inter(e, E);
               if (e.length) {
                  if (X.key) {
                     note(X, s, e);
                     traceKids(X, [s, s], e);
                  }
                  else for (j= 0; j < X.k.length; j++) trace(X.k[j], [s, s], e);
               }
            }
         }
}

function traceKids(X, S, E) {
   var T= fold(X, S, E, 1), i;
   for (i= 0; i < X.k.length; i++) trace(X.k[i], T[i], T[i + 1]);
}

/* Apply the preference keys in priority order, then emit the captures.
 * first, when given, is a key list that outranks the rest (regex root).
 */
function resolve(root, E, first, mid) {
   var K= AM.K, all= (first || []).concat(K[0], K[1], mid || [], K[2], K[3]), i, j, k, X, lo, hi, a, b, r, e;
   function retrace() {
      for (j= 0; j < all.length; j++) all[j].X.rec= [];
      trace(root, AM.S || [0, 0], E);
   }
   for (j= 0; j < all.length; j++) all[j].X.A= all[j].X.L= undefined;
   retrace();
   for (i= 0; i < all.length; i++) {
      k= all[i].m;
      X= all[i].X;
      r= X.rec;
      lo= 1 / 0;
      hi= -lo;
      for (j= 0; j < r.length; j+= 2) {
         e= r[j + 1];
         a= b= r[j];
         if (!k) a= b= Math.abs(a - X.near);
         else if (k == 1) {
            a= e[0] - r[j];
            b= e[e.length - 1] - r[j];
            if (X.lg) {
               e= -a;
               a= -b;
               b= e;
            }
         }
         if (a < lo) lo= a;
         if (b > hi) hi= b;
      }
      if (lo < hi) {
         if (!k) {
            a= [];
            if (lo) add(a, X.near - lo, X.near - lo);
            add(a, X.near + lo, X.near + lo);
            X.A= inter(X.A || [0, AM.n], a);
         }
         else if (k == 1) X.L= X.lg? -lo : lo;
         else X.A= [lo, lo];
         retrace();
      }
   }
   if (sink) {
      AM.f= 1;
      AM.s= sink;
      trace(root, AM.S || [0, 0], E);
      AM.f= 0;
   }
}

/* Compare the current array with plain data: every element in "is" mode,
 * a prefix in "has" mode.
 */
function litArray(d, v) {
   var sP= nPath, i, r= mIs? v.length == d.length : v.length >= d.length;
   use(d.length);
   enter();
   for (i= 0; r && i < d.length; i++) {
      nPath= {u: sP, k: i};
      nVal= elem(v, i);
      r= match(d[i], 1);
   }
   nPath= sP;
   nVal= v;
   depth--;
   return r;
}

/* Match the current node, an array or string v.
 * kind 0: spec is the element list of an escaped array.
 * kind 1: spec is plain data.
 * kind 2: spec is an ARRAY expression whose elements start at ofs.
 * kind 3: spec is the regex of a STR expression; v is a string.
 */
function arrayMatch(spec, v, kind, ofs) {
   var sA= AM, sR= mRx, root, R, E, r, a= v, i, n;
   if (kind == 1) return litArray(spec, v);
   enter();
   if (kind == 3) {
      a= chars(v);
      for (i= 0; i < a.length; i++) a[i]= codeOf(a[i]);
   }
   n= a.length;
   use(4, 256, 4);
   AM= {a: a, n: n, c: nPath, m: {}, o: {}, i: 0, p: "", q: 0, K: [[], [], [], []], g: a[META] && a[META].d};
   mRx= kind == 3;
   root= {t: N_SEQ};
   if (kind == 3) {
      R= {t: N_SEQ, k: [prep(spec, 1)], key: 1, lg: true};
      root.k= [wild(0, -1), R];
   }
   else root.k= kind? [wild(ofs, ofs)].concat(kids(spec, 2, 1)) : kids(spec, 0, 1);
   E= !kind && mIs? [n, n] : [0, n];
   r= inter(go(root, [0, 0]), E).length > 0;
   if (r && sink && AM.K[2].length + AM.K[3].length)
      resolve(root, E, R && [{X: R, m: 2}], R && [{X: R, m: 1}]);
   AM= sA;
   mRx= sR;
   depth--;
   return r;
}



/* ---------------------------------------------------------------------------
 * Expressions
 */

/* Visit each element of an array as the current node.  When own is set the
 * array is the current node itself; otherwise it stands in a namespace of its
 * own.  fn(i) is called with the node positioned.
 */
function each(a, own, fn) {
   var sN= nNs, sP= nPath, sV= nVal, i;
   use(a.length);
   if (!own) nNs= new Ns(a, K_NODE);
   for (i= 0; i < a.length; i++) {
      nPath= {u: own? sP : null, k: i};
      nVal= elem(a, i);
      fn(i);
   }
   nNs= sN; nPath= sP; nVal= sV;
}

/* The array operand of an iteration function: argument i, or the current node. */
function arrayArg(e, i) {
   var v= e.length > i? av(e, i, "y") : nVal;
   if (!isArr(v)) fail(RUNTIME, "Expected an array");
   return v;
}

/* Optional operand i, defaulting to the current node, which must exist. */
function operand(e, i, ch) {
   var v;
   if (e.length > i) return av(e, i, ch || "v");
   v= nVal;
   lastLit= 0;
   if (v === undefined || (ch && !(typeOf(v) & masks[ch]))) fail(RUNTIME, "Current node has the wrong type");
   return v;
}

function exec(e) {
   var sA= at, ent, id, n= e.length, r, i, v, x, sO, sN, sP, sV, ks;
   at= e;
   ent= entry(e, 0);
   id= ent.i;
   enter();
   check(e, ent);
   use(1);
   if (id > X_NODE && id < X_CAPTURE) {
      if (id > X_WITH) fail(INVALID, "Sequence test where a single node is expected");
      r= !!tryMatch(e, 0);
   }
   else switch (id) {
   case X_EX:
      x= macro(e);
      if (x.k == X_ACT || x.k == X_REG) fail(INVALID, "Macro expanded in the wrong context");
      r= x.k == X_VAL? val(x.b) : !!tryMatch(x.b, 0);
      break;
   case X_CAP:
   case X_TEMP:
   case X_STASH:
   case X_CONST:
   case X_NODE:
      r= fetch(pathOf(e, id));
      x= stepArr && getM(stepArr, stepKey);
      depth--;
      at= sA;
      rm= x || 0;
      return r;
   case X_CAPTURE:
      r= tryMatch(e[1], 1);
      break;
   case X_DATA:
      r= e[1];
      break;
   case X_LOCAL:
      sO= tOver; sN= nNs; sP= nPath; sV= nVal;
      bind(e, 2);
      r= val(e[1]);
      tOver= sO; nNs= sN; nPath= sP; nVal= sV;
      break;
   case X_ACT:
   case X_VAL:
      r= new Macro(id, e[1]);
      break;
   case X_PAT:
   case X_REG:
      r= new Macro(id, n == 2? e[1] : [X_SEQ].concat(e.slice(1)));
      break;
   case X_NOT:
   case X_AND:
   case X_OR:
      for (i= 1, r= id == X_AND; i < n && r == (id == X_AND); i++) r= av(e, i, "b");
      if (id == X_NOT) r= !r;
      break;
   case X_CASE:
      for (i= 1; i + 1 < n && !tryMatch(e[i], 0); i+= 2);
      if (i + 1 < n) r= val(e[i + 1]);
      else if (i < n) r= val(e[i]);
      else fail(RUNTIME, "No CASE condition matched");
      break;
   case X_FAIL:
      fail(RUNTIME, "FAIL");
   case X_CURPROP:
      r= nPath? nPath.k : null;
      break;
   case X_LENGTH:
      v= operand(e, 1, "t");
      r= isArr(v)? v.length : strLen(v);
      break;
   case X_MAP:
      v= arrayArg(e, 2);
      use(v.length, v.length * 8 + 32, 1);
      r= [];
      each(v, n < 3, function(i) {
         r[i]= val(e[1]);
      });
      if (v[META]) mapMeta(v, r);
      break;
   case X_FILTER:
      v= arrayArg(e, 2);
      use(v.length, v.length * 8 + 32, 1);
      r= [];
      x= [];
      each(v, n < 3, function(i) {
         if (tryMatch(e[1], 0)) {
            r.push(nVal);
            x.push(i);
         }
      });
      if (v[META]) pickMeta(v, r, x);
      break;
   case X_REDUCE:
      r= val(e[3]);
      v= arrayArg(e, 4);
      sO= tOver;
      each(v, n < 5, function() {
         tOver= {k: String(e[2]), v: r, u: sO};
         r= val(e[1]);
      });
      tOver= sO;
      break;
   default:
      r= execMore(e, id, n);
   }
   depth--;
   at= sA;
   rm= 0;
   return r;
}

/* ---------------------------------------------------------------------------
 * Function expressions
 */

/* Compare strings by code point.  UTF-16 order differs only between
 * surrogates and U+E000..U+FFFF, so those units are remapped.
 */
function strCmp(a, b) {
   var i= 0, n= a.length < b.length? a.length : b.length, x, y;
   use(n / 8 + 1);
   while (i < n && a.charCodeAt(i) == b.charCodeAt(i)) i++;
   if (i == n) return a.length - b.length;
   x= a.charCodeAt(i);
   y= b.charCodeAt(i);
   if (x > 0xD7FF) x+= x < 0xE000? 0x2000 : -0x800;
   if (y > 0xD7FF) y+= y < 0xE000? 0x2000 : -0x800;
   return x - y;
}

/* Three-way comparison of two values of the same comparable type. */
function cmp(a, b) {
   var t= typeOf(a), i, r;
   if (t != typeOf(b) || !(t & (T_BOOL | T_NUM | T_STR | T_ARR | T_DATE))) fail(RUNTIME, "Values cannot be compared");
   if (t == T_STR) return strCmp(a, b);
   if (t == T_DATE) return dateCmp(a, b);
   if (t != T_ARR) return a < b? -1 : a > b? 1 : 0;
   use(a.length);
   for (i= 0; i < a.length && i < b.length; i++)
      if ((r= cmp(elem(a, i), elem(b, i)))) return r;
   return a.length - b.length;
}

/* Static agreement of argument types: the pre-evaluation types of e[i..]
 * must share a member of mask.
 */
function agree(e, i, mask) {
   for (; i < e.length; i++) mask&= pre(e[i]);
   if (!mask) fail(INVALID, "Argument types can never agree");
}

/* A numeric result must be finite, and must not have underflowed to zero. */
function fin(r, nonzero) {
   if (!isFinite(r) || (nonzero && !r)) fail(RUNTIME, "Numeric result out of range");
   return r;
}

/* Resolve ofs/len/lim options against a length L.  Returns [ofs, lim].
 * lit says the options were all literal, which makes an inconsistency
 * between them INVALID_GRAFT unless a negative alias was involved.
 */
function span(c, L, lit) {
   var o= get(c, "ofs"), n= get(c, "len"), m= get(c, "lim");
   if (o === undefined && n === undefined && m === undefined) fault("One of ofs, len, lim is required", lit);
   if (o < 0) {
      o+= L;
      lit= 0;
   }
   if (o !== undefined && n !== undefined && m !== undefined) {
      if (o + n != m) fault("ofs + len must equal lim", lit);
   }
   else if (o === undefined) {
      if (m === undefined) m= n;
      o= n === undefined? 0 : m - n;
   }
   else if (m === undefined) {
      if (n === undefined) lit= 0;
      m= n === undefined? L : o + n;
   }
   if (o > m || o < 0) fault("Invalid span", lit);
   if (m > L) fail(RUNTIME, "Span is outside the target");
   return [o, m];
}

/* Is the options source entirely literal for the purposes of span()? */
function litSpan(s) {
   var t= typeOf(s);
   return t == T_OBJ? !(isDir(get(s, "ofs")) || isDir(get(s, "len")) || isDir(get(s, "lim")))
      : t != T_ARR || (escaped(s) && !isDir(s[0][0]) && !isDir(s[0][1]));
}

var spanSpec= {ofs: "i", len: "u", lim: "u", path: "y"};

/* Evaluate span options in any of their forms into an options object. */
function spanOpts(src, L0) {
   var c= opts(src, spanSpec), t= typeOf(c);
   if (t == T_NUM) {
      if (!isInt(c)) fault("Offset must be an integer");
      c= {ofs: c};
   }
   else if (t == T_ARR) {
      if (c.length != 2 || !isInt(c[0]) || !isInt(c[1])) fault("Span array must be two integers", litSpan(src));
      c= c[1] < 0? {ofs: c[0], lim: c[1]} : {ofs: c[0], len: c[1]};
      c.neg= c.lim !== undefined;
   }
   else if (t != T_OBJ) fault("Invalid span options");
   return c;
}

/* Take elements o..m of a string or array. */
function cut(v, o, m) {
   var r;
   if (typeof v == "string") {
      if (!surrogate.test(v)) return v.substring(o, m);
      use(m - o, (m - o) * 4);
      return chars(v).slice(o, m).join("");
   }
   use(m - o, (m - o) * 8 + 32, 1);
   for (r= o; r < m; r++) elem(v, r);
   r= v.slice(o, m);
   if (v[META]) sliceMeta(v, r, o, m);
   return r;
}

function slice(e) {
   var src= e[1], c, v, p, t, L;
   // literal forms are checked before the source operand is evaluated
   t= typeOf(src);
   if (t == T_ARR && escaped(src)) {
      if (src[0].length != 2) fail(INVALID, "Span array must be two integers");
      chk(src[0][0], "i");
      chk(src[0][1], "i");
   }
   else if (!isDir(src) && t != T_OBJ) chk(src, "i");
   if (t == T_OBJ && litSpan(src)) {
      c= {};
      for (p in spanSpec) if (owns(src, p) && p != "path") c[p]= src[p];
      chk(get(src, "ofs") === undefined? 0 : src.ofs, "i");
      if (get(src, "len") !== undefined) chk(src.len, "u");
      if (get(src, "lim") !== undefined) chk(src.lim, "u");
      if (!(c.ofs < 0)) span(c, 1 / 0, 1);
   }
   c= spanOpts(src);
   v= e.length > 2? val(e[2]) : nVal;
   if (v === undefined) fail(RUNTIME, "Current node does not exist");
   if ((p= get(c, "path")) !== undefined) {
      v= walk(v, p);
      if (v === undefined) fail(RUNTIME, "Path does not exist");
   }
   t= typeOf(v);
   if (!(t & (T_STR | T_ARR))) fail(RUNTIME, "Expected a string or array");
   L= t == T_STR? strLen(v) : v.length;
   if (c.neg) c.lim+= L;
   p= span(c, L, litSpan(src) && !c.neg);
   return cut(v, p[0], p[1]);
}

/* Decide membership of code point c in the set described by a CHARS
 * expression.  Items are processed in order; the last one covering c wins.
 */
function charSet(e, c) {
   var i, n= e.length, inc= true, r= e[1] === false, s, t, lo, hi, v, j;
   use(n);
   function single(x) {
      var t= typeOf(x);
      return t == T_NULL? 0x10FFFF : t == T_NUM? x : t == T_STR && strLen(x) == 1? codeOf(x) : -1;
   }
   for (i= 1; i < n; i++) {
      s= e[i];
      t= typeOf(s);
      if (t == T_BOOL) inc= s;
      else if (isDir(s)) {
         v= val(s);
         if (typeof v == "string") {
            v= chars(v);
            for (j= 0; j < v.length; j++) if (codeOf(v[j]) === c) r= inc;
         }
         else if (v instanceof Macro && v.k == X_REG && isDir(v.b) && entry(v.b, 0).i == X_CHARS) {
            if (charSet(v.b, c)) r= inc;
         }
         else fail(RUNTIME, "Invalid CHARS operand");
      }
      else if (t == T_STR && strLen(s) != 1) {
         v= chars(s);
         for (j= 0; j < v.length; j++) if (codeOf(v[j]) === c) r= inc;
      }
      else {
         if (!(t & (T_STR | T_NULL)) && !(isInt(s) && s >= 0 && s <= 0x10FFFF)) fail(INVALID, "Invalid CHARS operand");
         lo= hi= single(s);
         if (i + 1 < n && !isDir(e[i + 1]) && typeOf(e[i + 1]) != T_BOOL && (hi= single(e[i + 1])) >= 0
               && (isInt(e[i + 1])? e[i + 1] <= 0x10FFFF : 1)) {
            i++;
            if (hi < lo) fail(INVALID, "CHARS range is not ascending");
         }
         else hi= lo;
         if (c >= lo && c <= hi) r= inc;
      }
   }
   return r;
}

function inChars(e, v) {
   var c= typeof v == "string"? (strLen(v) == 1? codeOf(v) : -2) : isInt(v)? v : -2;
   return charSet(e, c) && c >= 0;
}

function execMore(e, id, n) {
   var r, v, x, i, t, ks, a, b;
   switch (id) {
   case X_CASTBOOL:
      v= operand(e, 1);
      r= v === true || v === 1 || v === "true"? true : v === false || v === 0 || v === "false"? false
         : fault("Value cannot be cast to boolean");
      break;
   case X_CASTNUM:
      v= operand(e, 1);
      if (typeof v == "string") {
         if (!numberSyntax.test(v)) fault("Not a number");
         use(v.length);
         r= fin(+v, /[1-9]/.test(v.replace(/[eE].*/, "")));
      }
      else if (typeof v == "number") r= v;
      else fault("Value cannot be cast to a number");
      break;
   case X_CASTSTR:
      v= operand(e, 1);
      t= typeOf(v);
      r= t == T_STR? v : t == T_BOOL? String(v) : t == T_NUM? numStr(v) : t == T_DATE? dateStr(v)
         : fault("Value cannot be cast to a string");
      break;
   case X_CASTDATE:
      r= castDate(operand(e, 1));
      break;
   case X_PROPS:
   case X_PROPV:
      v= operand(e, 1, "o");
      ks= keys(v);
      use(ks.length * 4, ks.length * 24 + 32, ks.length + 1);
      ks.sort(strCmp);
      r= ks;
      if (id == X_PROPV) for (r= [], i= 0; i < ks.length; i++) r.push([ks[i], get(v, ks[i])]);
      break;
   case X_MKOBJ:
      v= av(e, 1, "w");
      r= {};
      if (v) {
         use(v.length, v.length * 16 + 32, 1);
         for (i= 0; i < v.length; i++) {
            x= elem(v, i);
            if (x !== null) {
               if (!isArr(x) || x.length != 2 || typeof x[0] != "string") fail(RUNTIME, "MKOBJ requires [name, value] elements");
               set(r, x[0], x[1]);
            }
         }
      }
      for (i= 2; i < n; i+= 2) {
         x= av(e, i, "s");
         set(r, x, val(e[i + 1]));
      }
      break;
   case X_SLICE:
      r= slice(e);
      break;
   case X_CONCAT:
      agree(e, 1, T_STR | T_ARR);
      x= [];
      for (i= 1; i < n; i++) {
         v= av(e, i, "t");
         if (i > 1 && typeOf(v) != t) fail(RUNTIME, "CONCAT arguments must have one type");
         t= typeOf(v);
         x.push(v);
      }
      if (t == T_STR) {
         r= x.join("");
         use(r.length / 8 + n, r.length * 2);
      }
      else r= concatArrays(x);
      break;
   case X_SPLIT:
      r= split(e);
      break;
   case X_JOIN:
      r= join(splitSpec(e[1]), e.length > 2? av(e, 2, "y") : operand(e, 2, "y"));
      break;
   case X_LESS:
   case X_LESSEQ:
      agree(e, 1, T_BOOL | T_NUM | T_STR | T_ARR | T_DATE);
      a= n > 2? av(e, 1, "v") : operand(e, 9);
      b= av(e, n - 1, "v");
      r= cmp(a, b);
      r= id == X_LESS? r < 0 : r <= 0;
      break;
   case X_ADD:
   case X_MUL:
      if (n == 2) {
         chk(e[1], "y");
         x= av(e, 1, "y");
      }
      else {
         for (i= 1; i < n; i++) chk(e[i], "z");
         for (x= [], i= 1; i < n; i++) x.push(av(e, i, "z"));
      }
      use(x.length);
      r= id == X_ADD? 0 : 1;
      t= 1;
      for (i= 0; i < x.length; i++) {
         v= elem(x, i);
         if (v !== null) {
            if (typeof v != "number") fail(RUNTIME, "Expected a number or null");
            if (!v) t= 0;
            r= fin(id == X_ADD? r + v : r * v, id == X_MUL && t);
         }
      }
      break;
   case X_SUB:
      r= fin(av(e, 1, "n") - av(e, 2, "n"));
      break;
   case X_DIV:
   case X_MOD:
      a= av(e, 1, "n");
      b= av(e, 2, "n");
      if (!b) fail(RUNTIME, "Division by zero");
      r= id == X_DIV? fin(a / b, a) : fin(a - b * Math.floor(a / b));
      if (id == X_MOD && r && (r < 0) != (b < 0)) r+= b;
      if (id == X_MOD && Math.abs(r) >= Math.abs(b)) r= 0;
      break;
   case X_POW:
      a= av(e, 1, "n");
      x= lastLit;
      b= n > 2? av(e, 2, "n") : operand(e, 9, "n");
      if (a < 0) fault("POW domain error", x);
      if (!a && b < 0) fault("POW domain error", x && lastLit);
      if (isInt(a) && isInt(b) && b >= 0) {
         // exact while the product stays within 2^53
         use(b > 64? 64 : b);
         for (r= 1, i= 0; i < b && r <= 9007199254740992 && (a > 1 || !i); i++) r*= a;
         if (r > 9007199254740992 || i < b && a > 1) r= Math.pow(a, b);
         else if (i < b) r= a? 1 : 0;
      }
      else r= Math.pow(a, b);
      r= fin(r, a);
      break;
   case X_LOG:
      a= av(e, 1, "n");
      if (a <= 0 || a == 1) fault("LOG domain error");
      b= n > 2? av(e, 2, "n") : operand(e, 9, "n");
      if (b <= 0) fault("LOG domain error");
      r= Math.log(b) / Math.log(a);
      x= Math.round(r);
      if (Math.pow(a, x) == b) r= x;
      r= fin(r);
      break;
   default:
      r= round(e);
   }
   return r;
}
/* ---------------------------------------------------------------------------
 * Decimal arithmetic on digit strings, for ROUND and CASTSTR.
 */
var numberSyntax= /^([+-]?)(0|[1-9]\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

/* Parse decimal text into sign n, digits d without leading zeros ("" for
 * zero), x = decimal position of the last digit, and p = the position of the
 * last significant digit (trailing zeros of a plain integer do not count).
 */
function dec(s) {
   var m= numberSyntax.exec(s), d, x, p, z;
   if (!m) return;
   use(s.length);
   d= m[2] + (m[3] || "");
   x= (m[4]? +m[4] : 0) - (m[3] || "").length;
   p= x;
   if (m[3] === undefined && !m[4]) {
      z= /0*$/.exec(d)[0].length;
      p= z == d.length? 0 : z;
   }
   d= d.replace(/^0+/, "");
   if (!isFinite(x)) fail(RUNTIME, "Exponent out of range");
   return {n: m[1] == "-", d: d, x: x, p: p};
}

/* A string of n zeros, charged before it is built. */
function zeros(n) {
   var r= "", z= "0";
   use(n / 64 + 1, n * 2);
   for (; n > 0; n= Math.floor(n / 2), z+= z) if (n % 2) r+= z;
   return r;
}

/* Digits of an integer-valued number without exponent notation. */
function numStr(v) {
   var s= String(v), q;
   if (!/e/.test(s) || !isInt(v)) return s;
   q= dec(s);
   return (q.n? "-" : "") + q.d + zeros(q.x);
}

var roundModes= ["DOWN", "HALF_UP", "HALF_EVEN", "CEILING", "FLOOR", "UP"], roundAs= ["NUM", "INT", "STR", "SIG"];
var roundSpec= {mode: "j", at: "i", shift: "i", as: "j"};

function round(e) {
   var src= e[1], c, v, q, mode= 1, at= 0, as, i, k, d, x, p, first, rest, kept, inc, r, lit, t;
   function pick(name, list, dflt) {
      var o= get(c, name), j;
      if (o === undefined) return dflt;
      for (j= list.length; j-- && o !== j && o !== list[j];);
      if (j < 0) fault("Invalid " + name, typeOf(src) == T_OBJ && !isDir(get(src, name)));
      return j;
   }
   if (e.length > 1 && !isDir(src) && typeOf(src) != T_OBJ) chk(src, "i");
   if (typeOf(src) == T_OBJ) {
      // literal option values are checked before anything is evaluated
      c= src;
      if (!isDir(get(src, "mode"))) pick("mode", roundModes, 1);
      if (!isDir(get(src, "as"))) pick("as", roundAs, 0);
   }
   c= e.length > 1? opts(src, roundSpec) : {};
   if (isInt(c)) c= {shift: c};
   else if (typeOf(c) != T_OBJ) fault("Invalid ROUND options");
   mode= pick("mode", roundModes, 1);
   as= pick("as", roundAs, -1);
   at= get(c, "at") || 0;
   v= operand(e, 2, "g");
   lit= lastLit;
   t= typeof v == "string";
   if (as < 0) as= t? 2 : 0;
   q= dec(t? v : String(v));
   if (!q) fault("Not a number", lit);
   d= q.d;
   x= q.x + (get(c, "shift") || 0);
   p= -at;
   use(d.length);
   if (x < p) {
      // drop the digits below position p and decide whether to round up
      k= p - x;
      i= d.length - k;
      kept= i > 0? d.substring(0, i) : "";
      first= i >= 0? +d.charAt(i) : 0;
      rest= i >= 0? /[1-9]/.test(d.substring(i + 1)) : d != "";
      inc= mode == 0? 0 : mode == 5? first || rest : mode == 3? !q.n && (first || rest) : mode == 4? q.n && (first || rest)
         : first > 5 || (first == 5 && (mode == 1 || rest || (kept && +kept.charAt(kept.length - 1) % 2)));
      if (inc) {
         for (i= kept.length; i-- && kept.charAt(i) == "9";);
         kept= i < 0? "1" + zeros(kept.length) : kept.substring(0, i) + (+kept.charAt(i) + 1) + zeros(kept.length - 1 - i);
      }
      d= kept;
      x= p;
   }
   // the precision of the result: the coarser of the input's and the rounding position
   k= q.p + (get(c, "shift") || 0);
   if (k < p) k= p;
   r= q.n? "-" : "";
   if (as < 2) {
      // drop trailing zeros so the exponent stays small
      i= /0*$/.exec(d)[0].length;
      v= +(r + (d.substring(0, d.length - i) || "0") + "e" + (x + i));
      if (!isFinite(v) || (!v && d)) fail(RUNTIME, "Numeric result out of range");
      if (as && (!isInt(v) || Math.abs(v) > 9007199254740992 || (x + i < 0 && d))) fail(RUNTIME, "Result is not an exact integer");
      return v;
   }
   if (as == 2) {
      if (!d) {
         d= "0";
         x= 0;
         if (!t) r= "";
      }
      if (at > 0) {
         // exactly "at" digits after the point
         d+= zeros(x + at);
         if (d.length <= at) d= zeros(at + 1 - d.length) + d;
         return r + d.substring(0, d.length - at) + "." + d.substring(d.length - at);
      }
      return r + d + zeros(x);
   }
   // SIG: keep digits down to position k
   if (x > k) {
      d= d? d + zeros(x - k) : d;
      x= k;
   }
   else if (x < k) {
      // rounding was coarser than needed only when nothing was dropped; trim to k
      d= d.substring(0, d.length - (k - x));
      x= k;
   }
   if (!d) d= "0";
   if (x < 0) {
      if (d.length <= -x) d= zeros(1 - x - d.length) + d;
      return r + d.substring(0, d.length + x) + "." + d.substring(d.length + x);
   }
   if (!x && (d == "0" || d.charAt(d.length - 1) != "0")) return r + d;
   return r + d.charAt(0) + (d.length > 1? "." + d.substring(1) : "") + "e" + (x + d.length - 1);
}
/* ---------------------------------------------------------------------------
 * Dates
 *
 * A DateV holds n fields (3 = date, 6 = datetime, 7 = timestamp) in p:
 * year, month, day, hour, minute, second, tz_offset in minutes.
 */
var dateFields= ["year", "month", "day", "hour", "minute", "second", "tz_offset"];
var datePattern= /^(\d{4,})(-?)(\d\d)(-?)(\d\d)(?:[T ](\d\d)(:?)(\d\d)(:?)(\d\d)(?:[.,](\d+))?(?:(Z)|([+\-\u2212])(\d\d)(?::?(\d\d))?)?)?$/;

function DateV(p, n) {
   special= 1;
   use(1, 96, 2);
   this.p= p;
   this.n= n;
}

function monthDays(y, m) {
   return m == 2? (y % 4 == 0 && (y % 100 != 0 || y % 400 == 0)? 29 : 28) : m == 4 || m == 6 || m == 9 || m == 11? 30 : 31;
}

/* Days since the civil epoch, valid for any Gregorian year. */
function dayNumber(y, m, d) {
   var era, yoe;
   if (m < 3) y--;
   era= Math.floor(y / 400);
   yoe= y - era * 400;
   return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100)
      + Math.floor((153 * (m + (m > 2? -3 : 9)) + 2) / 5) + d - 1;
}

/* Validate fields and build the value; lit decides the error code. */
function makeDate(p, n, lit) {
   var i;
   for (i= 0; i < n; i++) if (typeof p[i] != "number" || !isFinite(p[i]) || (i != 5 && !isInt(p[i]))) fault("Invalid date field", lit);
   if (p[0] < 1583 || p[1] < 1 || p[1] > 12 || p[2] < 1 || p[2] > monthDays(p[0], p[1])
         || (n > 3 && (p[3] < 0 || p[3] > 23 || p[4] < 0 || p[4] > 59 || p[5] < 0 || p[5] >= 61))
         || (n > 6 && Math.abs(p[6]) >= 1440))
      fault("Date is out of range", lit);
   return new DateV(p, n);
}

function castDate(v) {
   var t= typeOf(v), lit= lastLit, m, p, n= 3, i, ks;
   if (v instanceof DateV) return v;
   if (t == T_DATE) {
      // a host Date is a timestamp in UTC
      m= Date.prototype.getTime.call(v);
      if (!isFinite(m)) fail(RUNTIME, "Invalid Date");
      v= new Date(m);
      return new DateV([v.getUTCFullYear(), v.getUTCMonth() + 1, v.getUTCDate(), v.getUTCHours(), v.getUTCMinutes(),
         v.getUTCSeconds() + v.getUTCMilliseconds() / 1000, 0], 7);
   }
   if (t == T_STR) {
      use(v.length);
      m= datePattern.exec(v);
      // separators may be dropped only with a four-digit year, and consistently
      if (!m || (m[1].length > 4 && !m[2]) || m[2] != m[4] || (m[6] && m[7] != m[9])) fault("Unrecognised date", lit);
      p= [+m[1], +m[3], +m[5]];
      if (m[6]) {
         n= 6;
         p.push(+m[6], +m[8], +(m[10] + "." + (m[11] || "0")));
         if (m[12] || m[13]) {
            n= 7;
            i= m[13]? (+m[14] * 60 + +(m[15] || 0)) * (m[13] == "+"? 1 : -1) : 0;
            if (m[13] && (+m[15] > 59 || (m[13] != "+" && !i))) fault("Invalid time zone", lit);
            p.push(i);
         }
      }
      return makeDate(p, n, lit);
   }
   if (t == T_OBJ) {
      ks= keys(v);
      p= [undefined, 1, 1, 0, 0, 0, 0];
      for (m= 0; m < ks.length; m++) {
         for (i= 7; i-- && dateFields[i] != ks[m];);
         if (i < 0) fault("Unknown date field", lit);
         p[i]= get(v, ks[m]);
         if (i > 5) n= 7;
         else if (i > 2 && n < 6) n= 6;
      }
      return makeDate(p, n, lit);
   }
   fault("Value cannot be cast to a date", lit);
}

function isDate(v) {
   return v !== undefined && !!attempt(function() {
      lastLit= 0;
      return castDate(v);
   });
}

function pad(v, n) {
   v= String(v);
   return v.length < n? zeros(n - v.length) + v : v;
}

function dateStr(v) {
   var p, r, s, z;
   if (!(v instanceof DateV)) v= castDate(v);
   p= v.p;
   r= pad(p[0], 4) + "-" + pad(p[1], 2) + "-" + pad(p[2], 2);
   if (v.n > 3) {
      s= String(p[5]);
      if (/e/.test(s)) s= p[5].toFixed(20).replace(/0+$/, "");
      r+= (v.n > 6? "T" : " ") + pad(p[3], 2) + ":" + pad(p[4], 2) + ":" + (p[5] < 10? "0" : "") + s;
   }
   if (v.n > 6) {
      z= Math.abs(p[6]);
      r+= z? (p[6] < 0? "-" : "+") + pad(Math.floor(z / 60), 2) + ":" + pad(z % 60, 2) : "Z";
   }
   return r;
}

function exportDate(v) {
   return v instanceof DateV? dateStr(v) : new Date(Date.prototype.getTime.call(v));
}

function dateField(v, k) {
   var i;
   if (!(v instanceof DateV)) v= castDate(v);
   for (i= v.n; i-- && dateFields[i] != k;);
   return i < 0? undefined : v.p[i];
}

/* Compare two dates.  With eq set, values of different kinds are simply
 * unequal; otherwise comparing them is an error.
 */
function dateCmp(a, b, eq) {
   var i, x, y, p, q;
   if (!(a instanceof DateV)) a= castDate(a);
   if (!(b instanceof DateV)) b= castDate(b);
   if (a.n != b.n) return eq? 1 : fail(RUNTIME, "Dates of different kinds cannot be compared");
   p= a.p;
   q= b.p;
   if (a.n > 6) {
      // compare instants: whole minutes first, then seconds
      x= (dayNumber(p[0], p[1], p[2]) * 24 + p[3]) * 60 + p[4] - p[6];
      y= (dayNumber(q[0], q[1], q[2]) * 24 + q[3]) * 60 + q[4] - q[6];
      return x != y? x - y : p[5] - q[5];
   }
   for (i= 0; i < a.n; i++) if (p[i] != q[i]) return p[i] - q[i];
   return 0;
}
/* ---------------------------------------------------------------------------
 * SPLIT metadata
 *
 * The metadata record of an array may carry o (the origin tag of the SPLIT
 * that produced it) and parallel per-element arrays s (separator following
 * the element), l and r (trimmed text).  An "element meta" is the slice of
 * that for one element: {o, s, l, r}, a field being undefined when the array
 * has no such channel.
 */
var origins= 0;

function getM(a, i) {
   var M= a[META];
   return M && M.o? {o: M.o, s: M.s? M.s[i] : undefined, l: M.l? M.l[i] : undefined, r: M.r? M.r[i] : undefined} : 0;
}

function metas(a) {
   var r= [], i;
   for (i= 0; i < a.length; i++) r[i]= getM(a, i);
   return r;
}

/* Give array a the element metas in list.  Entries that are missing, or from
 * another origin than the array's, receive "adjacent element metadata".  The
 * origin is the one given, else that of the first entry that has one.
 */
function setMetas(a, list, origin) {
   var n= a.length, M= a[META], first= 0, i, m, S, L, R, x;
   for (i= 0; i < n && !first; i++) {
      m= list[i];
      if (m && (!origin || m.o == origin)) first= m;
   }
   if (!first || !n) {
      if (M) {
         delete M.o; delete M.s; delete M.l; delete M.r;
         if (!hasKeys(M)) delete a[META];
      }
      return;
   }
   use(n, n * 24 + 64, 4);
   M= meta(a);
   M.o= origin= first.o;
   S= first.s !== undefined && [];
   L= first.l !== undefined && [];
   R= first.r !== undefined && [];
   for (i= 0; i < n; i++) {
      m= list[i];
      if (!m || m.o != origin) m= 0;
      if (S) S[i]= m? m.s : i? S[i - 1] : undefined;
      if (L) L[i]= m? m.l : i? L[i - 1] : "";
      if (R) R[i]= m? m.r : "";
   }
   if (S) {
      // leading insertions take the separator of the first original after them
      for (i= 0; i < n && S[i] === undefined; i++);
      x= i < n? S[i] : null;
      while (i--) S[i]= x;
      M.s= S;
   }
   else delete M.s;
   if (L) M.l= L; else delete M.l;
   if (R) M.r= R; else delete M.r;
}

/* Copy of a metadata record for a copied array: SPLIT fields only. */
function cloneMeta(M) {
   var r= {};
   if (!M.o) return undefined;
   use(1, 64, 4);
   r.o= M.o;
   if (M.s) r.s= M.s.slice(0);
   if (M.l) r.l= M.l.slice(0);
   if (M.r) r.r= M.r.slice(0);
   return r;
}

/* Element m (or none) was just appended to a. */
function appendMeta(a, m) {
   var list;
   if (!m && !(a[META] && a[META].o)) return;
   list= metas(a);
   list[a.length - 1]= m;
   setMetas(a, list, a[META] && a[META].o);
}

function sliceMeta(v, r, o, m) {
   setMetas(r, metas(v).slice(o, m));
}

function mapMeta(v, r) {
   var m= cloneMeta(v[META]);
   if (m) r[META]= m;
}

function pickMeta(v, r, idx) {
   var list= [], i;
   for (i= 0; i < idx.length; i++) list.push(getM(v, idx[i]));
   setMetas(r, list);
}

function concatArrays(x) {
   var r= [], list= [], i, j, v, any= 0;
   for (i= 0; i < x.length; i++) {
      v= x[i];
      use(v.length, v.length * 8);
      for (j= 0; j < v.length; j++) {
         r.push(elem(v, j));
         list.push(getM(v, j));
      }
      if (v[META] && v[META].o) any= 1;
   }
   use(1, 32, 1);
   if (any) setMetas(r, list);
   return r;
}

/* ---------------------------------------------------------------------------
 * SPLIT, JOIN, ATSPLIT
 */
var splitOpts= {sep: "?", element: "h", "default": "s", keep: "s", ltrim: "?", rtrim: "?", trim: "?", discard: "b"};

/* Validate a split specification value; lit selects the error code. */
function splitCheck(c, lit) {
   var k, v;
   if (get(c, "keep") !== undefined && !/^[<>@]$/.test(c.keep)) fault("Invalid keep", lit && !isDir(c.keep));
   if (owns(c, "trim") && (owns(c, "ltrim") || owns(c, "rtrim"))) fault("trim excludes ltrim and rtrim", lit);
}

/* Evaluate a split specification into {sep, element, def, keep, lt, rt, discard}. */
function splitSpec(src) {
   var lit= typeOf(src) == T_OBJ, c, t, k, v;
   if (lit) splitCheck(src, 1);
   c= opts(src, splitOpts);
   t= typeOf(c);
   if (t & (T_STR | T_MAC)) c= {sep: c};
   else if (t != T_OBJ) fault("Invalid split specification");
   else splitCheck(c, 0);
   for (k in splitOpts) {
      v= get(c, k);
      if (v instanceof Macro && v.k != X_REG) fail(RUNTIME, "Split patterns must be REG macros");
   }
   if (get(c, "sep") === undefined) fault("A split specification requires sep", lit);
   v= get(c, "trim");
   return {sep: c.sep, element: get(c, "element"), def: get(c, "default"), keep: get(c, "keep"),
      lt: v !== undefined? v : get(c, "ltrim"), rt: v !== undefined? v : get(c, "rtrim"),
      discard: get(c, "discard"), lit: lit};
}

function codes(s) {
   var a= chars(s), i;
   for (i= 0; i < a.length; i++) a[i]= codeOf(a[i]);
   return a;
}

/* Prepare regex macro m over the code array a.  The context is installed as
 * AM by the caller before using it.
 */
function rxOpen(m, a) {
   var sA= AM, ctx;
   use(4, 256, 4);
   AM= ctx= {a: a, n: a.length, c: nPath, m: {}, o: {}, i: 0, p: "", q: 0, K: [[], [], [], []]};
   ctx.R= {t: N_SEQ, k: [prep(m.b, 1)], key: 1, lg: true};
   AM= sA;
   return ctx;
}

/* End of the preferred (longest) match of ctx anchored at s and ending at
 * lo or later, or -1.
 */
function rxEnd(ctx, s, lo) {
   var sA= AM, R= ctx.R, e, r= -1;
   AM= ctx;
   e= inter(go(R, [s, s]), [lo, ctx.n]);
   if (e.length) {
      r= e[e.length - 1];
      if (ctx.K[0].length + ctx.K[1].length) {
         ctx.S= [s, s];
         resolve(R, e, 0, [{X: R, m: 1}]);
         r= R.L !== undefined? s + R.L : R.rec[1][0];
      }
   }
   AM= sA;
   return r;
}

function litAt(a, p, c) {
   var i;
   if (p < 0 || p + c.length > a.length) return false;
   for (i= 0; i < c.length; i++) if (a[p + i] !== c[i]) return false;
   return true;
}

function doSplit(c, str) {
   var ch= chars(str), n= ch.length, a= [], i, out= [], S= [], Lt= [], Rt= [], pos= 0, s, e, j, V, found,
      sA= AM, sR= mRx, keep= c.keep, sepC, ctxS, ctxE, pre= "", M,
      storeS= !keep && typeof c.sep != "string", storeT= (c.lt !== undefined || c.rt !== undefined) && !c.discard;
   function emit(b, e2, s0, e0) {
      var cod= a.slice(b, e2), len= e2 - b, l= 0, r= 0, x, ctx, rest, sep= s0 < 0? null : ch.slice(s0, e0).join(""), el;
      if (typeof c.lt == "string") {
         x= codes(c.lt);
         if (litAt(cod, 0, x)) l= x.length;
      }
      else if (c.lt) {
         x= rxEnd(rxOpen(c.lt, cod), 0, 0);
         if (x > 0) l= x;
      }
      rest= cod.slice(l);
      if (typeof c.rt == "string") {
         x= codes(c.rt);
         if (litAt(rest, rest.length - x.length, x)) r= x.length;
      }
      else if (c.rt) {
         AM= ctx= rxOpen(c.rt, rest);
         x= go(ctx.R, [0, rest.length], [rest.length, rest.length]);
         if (x.length) r= rest.length - x[0];
      }
      el= ch.slice(b + l, e2 - r).join("");
      use(len + 1, len * 2 + 32);
      out.push(pre + el + (keep == "<" && sep? sep : ""));
      pre= keep == ">" && sep? sep : "";
      S.push(sep);
      Lt.push(ch.slice(b, b + l).join(""));
      Rt.push(ch.slice(e2 - r, e2).join(""));
      if (keep == "@" && sep !== null) {
         out.push(sep);
         Lt.push("");
         Rt.push("");
      }
   }
   for (i= 0; i < n; i++) a[i]= codeOf(ch[i]);
   mRx= 1;
   if (typeof c.sep == "string") sepC= codes(c.sep);
   else ctxS= rxOpen(c.sep, a);
   if (c.element) ctxE= rxOpen(c.element, a);
   while (pos < n) {
      if (ctxE) {
         AM= ctxE;
         V= go(ctxE.R, [pos, pos]);
      }
      else V= [pos, n - 1];
      found= -1;
      for (j= 0; j < V.length && found < 0; j+= 2)
         for (s= V[j]; s <= V[j + 1] && s < n; s++) {
            use(1);
            e= sepC? (sepC.length? (litAt(a, s, sepC)? s + sepC.length : -1) : s > pos? s : -1)
               : rxEnd(ctxS, s, s == pos? s + 1 : s);
            if (e >= 0) {
               found= s;
               break;
            }
         }
      if (found < 0) break;
      emit(pos, found, found, e);
      pos= e;
   }
   emit(pos, n, -1);
   AM= sA;
   mRx= sR;
   i= S.length;
   S[i - 1]= i > 1? S[i - 2] : null;
   if (storeS || storeT) {
      M= meta(out);
      M.o= ++origins;
      if (storeS) M.s= S;
      if (storeT) {
         M.l= Lt;
         M.r= Rt;
      }
   }
   return out;
}

function split(e) {
   var c= splitSpec(e[1]);
   return doSplit(c, operand(e, 2, "s"));
}

function join(c, arr) {
   var n= arr.length, M= arr[META], parts= [], i, x, cs= typeof c.sep == "string", r;
   if (!c.keep && !cs && c.def === undefined) fault("A regex separator requires a default", c.lit);
   if (!(M && M.o)) M= 0;
   use(n * 2);
   for (i= 0; i < n; i++) {
      x= elem(arr, i);
      if (typeof x != "string") fail(RUNTIME, "JOIN requires string elements");
      if (M && !c.discard) x= (M.l? M.l[i] : "") + x + (M.r? M.r[i] : "");
      parts.push(x);
      if (i < n - 1) parts.push(c.keep? "" : cs? c.sep : M && M.s && M.s[i] != null? M.s[i] : c.def);
   }
   r= parts.join("");
   use(1, r.length * 2);
   return r;
}

function atsplit(a) {
   var p= pathOf(a[1], X_NODE), c, v, t, arr, sN= nNs, sP= nPath;
   if (p.i != X_NODE) fail(INVALID, "ATSPLIT cannot leave the current node");
   c= splitSpec(a[2]);
   v= readPath(p);
   if (typeof v != "string") fail(RUNTIME, "ATSPLIT requires a string");
   t= target(p);
   arr= doSplit(c, v);
   nNs= new Ns(arr, K_NODE, true);
   nPath= null;
   nVal= arr;
   run(a, 3);
   v= nNs.v;
   if (!isArr(v)) fail(RUNTIME, "ATSPLIT result must be an array");
   v= join(c, v);
   nNs= sN;
   nPath= sP;
   put(t.n, t.k, v, true);
   sync();
}



/* ---------------------------------------------------------------------------
 * Actions
 */
var levels= ["info", "warn", "fail"];

function run(a, i) {
   for (; i < a.length; i++) act(a[i]);
}

/* Store a value by deep copy at a resolved path. */
function store(p, v, m) {
   var t= target(p);
   put(t.n, t.k, copy(v, t.n.k == K_NODE), true);
   if (putArr && putApp) appendMeta(putArr, m);
}

function act(a) {
   var ent, id, n, sT= tNs, sO= tOver, i, v, x, p, sN, sP, sV, sC, sS, m, ks, k, sA;
   if (!isDir(a)) fail(INVALID, "Expected an action");
   sA= at;
   at= a;
   ent= entry(a, 1);
   id= ent.i;
   n= a.length;
   enter();
   check(a, ent);
   use(1, 64, 2);
   tNs= new Ns({}, K_TEMP, true);
   tOver= null;
   switch (id) {
   case A_JGRAFT:
      m= a[1];
      if (typeOf(m) != T_OBJ) fail(INVALID, "JGRAFT metadata must be an object");
      if (owns(m, "v")) {
         if (!isInt(m.v)) fail(INVALID, "JGRAFT version must be an integer");
         if (m.v != 1) fail(UNSUPPORTED, "Unsupported JGraft version");
      }
      for (ks= keys(m), i= 0; i < ks.length; i++) {
         k= ks[i];
         if (/^[a-z][A-Za-z0-9]*$/.test(k) && (k == "writer" || k == "comment"? typeof m[k] != "string" : k != "v" && k != "const"))
            fail(INVALID, "Invalid JGRAFT metadata");
      }
      sC= cNs;
      sS= sNs;
      if (owns(m, "const")) {
         x= m["const"];
         if (!isArr(x) || x.length % 2) fail(INVALID, "JGRAFT const must be an array of pairs");
         for (i= 0; i < x.length; i+= 2) chk(x[i], "l"), chk(x[i + 1], "v");
         cNs= new Ns(shallow(cNs.v), K_CONST, true);
         for (i= 0; i < x.length; i+= 2) set(cNs.v, String(x[i]), copy(val(x[i + 1])));
      }
      sNs= new Ns({}, K_STASH, true);
      run(a, 2);
      cNs= sC;
      sNs= sS;
      break;
   case A_RAISE:
      v= a[1];
      for (i= 0; i < 3 && v !== i && v !== levels[i]; i++);
      if (i > 2) fail(INVALID, "Invalid RAISE level");
      m= av(a, 2, "s");
      if (/[\x00-\x1f\x7f-\x9f\ufdd0-\ufdef\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?:[^\ud800-\udbff]|^)[\udc00-\udfff]|[\ud83f\ud87f\ud8bf\ud8ff\ud93f\ud97f\ud9bf\ud9ff\uda3f\uda7f\udabf\udaff\udb3f\udb7f\udbbf\udbff][\udffe\udfff]/.test(m))
         fault("RAISE message contains forbidden characters");
      x= {level: levels[i], message: m};
      if (n > 3) x.data= copy(val(a[3]), 1);
      logs.push(x);
      if (i > 1) fail(NO_MATCH, m);
      break;
   case A_AT:
      p= pathOf(a[1], X_NODE);
      if (p.i != X_NODE) fail(INVALID, "AT cannot leave the current node");
      sP= nPath;
      v= readPath(p);
      if (v === undefined) fail(RUNTIME, "AT path does not exist");
      nPath= walkCell;
      nVal= v;
      run(a, 2);
      nPath= sP;
      sync();
      break;
   case A_MATCH:
      v= tryMatch(a[1], 1);
      if (!v) fail(NO_MATCH, "MATCH failed");
      sS= pNs;
      pNs= new Ns(v, K_CAP);
      run(a, 2);
      pNs= sS;
      break;
   case A_IF:
      for (i= 1; i + 1 < n; i+= 2) {
         v= tryMatch(a[i], 1);
         if (v) {
            sS= pNs;
            pNs= new Ns(v, K_CAP);
            act(a[i + 1]);
            pNs= sS;
            break;
         }
      }
      if (i + 1 == n) act(a[i]);
      break;
   case A_COPY:
      for (i= 1; i < n; i+= 2) {
         v= val(a[i]);
         x= rm;
         store(pathOf(a[i + 1], X_NODE), v, x);
         sync();
      }
      break;
   case A_WHILE:
      while (av(a, 1, "b")) {
         use(1);
         run(a, 2);
      }
      break;
   case A_CALL:
      m= fetch(pathOf(a[1], X_CONST));
      if (!(m instanceof Macro) || m.k != X_ACT) fail(RUNTIME, "CALL requires an action macro");
      sS= sNs;
      sNs= new Ns(shallow(sS.v), K_STASH, sS.o === true? true : {a: sS.o.a, c: shallow(sS.o.c)});
      x= {};
      for (i= 2; i < n; i+= 2) {
         k= String(a[i]);
         v= copy(val(a[i + 1]));
         put(sNs, [k], v, true);
         x["$" + k]= 1;
      }
      act(m.b);
      // deep changes below properties that were not overridden survive the call
      ks= keys(sS.v);
      for (i= 0; i < ks.length; i++) {
         k= ks[i];
         if (!x["$" + k] && owns(sNs.v, k)) {
            v= ownChild(sNs.o, k);
            put(sS, [k], get(sNs.v, k), v === undefined? false : v);
         }
      }
      sNs= sS;
      break;
   default:
      actMore(a, id, n);
   }
   tNs= sT;
   tOver= sO;
   at= sA;
   depth--;
}

/* Ownership node at a path. */
function ownAt(ns, ks) {
   var o= ns.o, i;
   for (i= 0; i < ks.length; i++) o= ownChild(o, !i && ns.k && typeof ks[0] == "number"? String(ks[0]) : ks[i]);
   return o;
}

/* The metadata record of an array we own, created on demand. */
function meta(a) {
   if (!a[META]) {
      use(1, 64, 1);
      a[META]= {};
   }
   return a[META];
}

/* MOVE: relocate values without copying.  Array deletions and half-index
 * insertions are queued on the array and applied once at the end.
 */
function move(a) {
   var n= a.length, i, s, d, sp, dp, t, v, o, c, k, m, touched= [], h, x, j, q, r, on, L, list;
   for (i= 1; i < n; i++) {
      s= a[i];
      if (s !== null && !(typeof s == "number" && isFinite(s) && i % 2 == 0)) chk(s, "p");
   }
   try {
      for (i= 1; i < n; i+= 2) {
         s= a[i];
         d= a[i + 1];
         sp= s === null? null : pathOf(s, X_NODE);
         dp= d === null? null : pathOf(d, X_NODE, 1);
         v= null;
         o= true;
         m= 0;
         if (sp) {
            t= target(sp);
            if (!t.k.length && (t.n.k || sp.i != X_NODE)) fault("Cannot move a namespace root", sp.lit);
            v= readPath(sp);
            if (v === undefined) fail(RUNTIME, "MOVE source does not exist");
            if (dp) target(dp);
            o= ownAt(t.n, t.k);
            if (sp.i == X_NODE && !sp.k.length) put(t.n, t.k, undefined, undefined);
            else {
               c= put(t.n, t.k, 0, 0, 1);
               k= stepKey;
               if (isArr(c)) {
                  if (k < 0) k+= c.length;
                  x= meta(c);
                  if (!x.d) {
                     x.d= {};
                     x.q= [];
                     x.on= ownNode(t.n, t.k.slice(0, -1));
                     touched.push(c);
                  }
                  x.d[k]= 1;
                  m= getM(c, k);
               }
               else del(c, k);
            }
         }
         if (dp) {
            t= target(dp);
            k= t.k[t.k.length - 1];
            if (typeof k == "number" && !isInt(k)) {
               c= put(t.n, t.k, 0, 0, 1);
               if (!isArr(c)) fail(RUNTIME, "Half index requires an array");
               if (k < -0.5) k+= c.length;
               if (k < -0.5 || k > c.length - 0.5) fail(RUNTIME, "Half index out of range");
               x= meta(c);
               if (!x.d) {
                  x.d= {};
                  x.q= [];
                  x.on= ownNode(t.n, t.k.slice(0, -1));
                  touched.push(c);
               }
               use(1, 32, 1);
               x.q.push([k, v, m]);
            }
            else {
               if (!t.k.length && t.n.k) fault("Cannot replace a namespace root", dp.lit);
               if (special && t.n.k == K_NODE && typeOf(v) & (T_ARR | T_OBJ | T_DATE | T_MAC)) {
                  v= copy(v, 1);
                  o= true;
               }
               put(t.n, t.k, v, o);
               if (putArr) {
                  if (putApp) appendMeta(putArr, m);
                  else if (putRev) {
                     // a revived slot counts as an insertion when the array is rebuilt
                     x= putArr[META];
                     (x.f || (x.f= {}))[stepKey]= m;
                  }
               }
            }
         }
         sync();
      }
   }
   finally {
      for (i= 0; i < touched.length; i++) {
         c= touched[i];
         x= c[META];
         L= c.length;
         use(L + x.q.length, (L + x.q.length) * 8, 1);
         q= {};
         for (j= 0; j < x.q.length; j++) {
            h= x.q[j];
            (q[h[0]] || (q[h[0]]= [])).push(h);
         }
         // surviving elements in index order, each followed by what was queued after it
         r= [];
         list= [];
         for (j= -1; j < L; j++) {
            if (j >= 0 && !x.d[j]) {
               r.push(c[j]);
               list.push(x.f && hasOwn.call(x.f, j)? x.f[j] : getM(c, j));
            }
            if ((h= q[j + 0.5]))
               for (k= 0; k < h.length; k++) {
                  r.push(h[k][1]);
                  list.push(h[k][2]);
               }
         }
         delete x.d;
         delete x.q;
         delete x.f;
         on= x.on;
         delete x.on;
         c.length= 0;
         for (j= 0; j < r.length; j++) c[j]= r[j];
         if (on && on !== true) {
            on.a= false;
            on.c= {};
         }
         setMetas(c, list, x.o);
         if (c[META] && !hasKeys(c[META])) delete c[META];
      }
   }
   if (nVal === undefined) fail(RUNTIME, "MOVE left the current node undefined");
}

function hasKeys(o) {
   var k;
   for (k in o) if (hasOwn.call(o, k)) return 1;
}

/* Make the ownership node of an owned container explicit and return it. */
function ownNode(ns, ks) {
   explicit(ns, ks);
   return ownAt(ns, ks);
}

/* SPLICE: replace a span of an array in place. */
function splice(a) {
   var n= a.length, p= pathOf(a[1], X_NODE), src= a[2], c, t, v, i, L, o, m, arr, r= [], ks, lit= litSpan(src), on, list;
   if (!isDir(src) && typeOf(src) != T_OBJ) chk(src, "i");
   c= opts(src, spanSpec);
   t= target(p);
   ks= t.k;
   if (typeof c == "number") {
      if (!isInt(c)) fault("SPLICE length must be an integer");
      if (!p.k.length) fault("SPLICE cannot address the current node as an element", p.lit && !isDir(src));
      arr= walk(t.n.v, ks.slice(0, -1));
      if (!isArr(arr)) fail(RUNTIME, "SPLICE target is not an array element");
      L= arr.length;
      o= ks[ks.length - 1];
      if (o === false) o= L;
      if (typeof o != "number") fail(RUNTIME, "SPLICE target is not an array element");
      if (o < 0) o+= L;
      m= c < 0? L + c : o + c;
      if (o < 0 || o > L || m < o || m > L) fail(RUNTIME, "SPLICE span is outside the array");
      ks= ks.slice(0, -1);
   }
   else if (typeOf(c) == T_OBJ) {
      if (owns(c, "path")) ks= ks.concat(c.path);
      arr= walk(t.n.v, ks);
      if (!isArr(arr)) fail(RUNTIME, "SPLICE target is not an array");
      L= arr.length;
      v= span(c, L, lit);
      o= v[0];
      m= v[1];
   }
   else fault("Invalid SPLICE options");
   list= [];
   for (i= 3; i < n; i++) {
      r.push(copy(val(a[i]), t.n.k == K_NODE));
      list.push(rm);
   }
   arr= put(t.n, ks.concat([0]), 0, 0, 1);
   use(L + r.length, r.length * 8);
   v= metas(arr);
   list= v.slice(0, o).concat(list, v.slice(m));
   v= arr[META] && arr[META].o;
   arr.splice.apply(arr, [o, m - o].concat(r));
   setMetas(arr, list, v);
   on= ownAt(t.n, ks);
   if (on && on !== true) {
      on.a= false;
      on.c= {};
   }
   sync();
}

function actMore(a, id, n) {
   if (id == A_MOVE) move(a);
   else if (id == A_SPLICE) splice(a);
   else atsplit(a);
}



/* ---------------------------------------------------------------------------
 * Public API
 */
function JGraft(graft, config) {
   var k, l= {};
   if (!(this instanceof JGraft)) return new JGraft(graft, config);
   for (k in defaults) if (hasOwn.call(defaults, k)) l[k]= defaults[k];
   if (config && config.limits)
      for (k in defaults)
         if (hasOwn.call(config.limits, k) && typeof config.limits[k] == "number" && !(config.limits[k] < 0))
            l[k]= config.limits[k];
   this.graft= graft;
   this._limits= l;
   this.forbidProto= config && typeof config.forbidProto == "boolean"? config.forbidProto : brokenProto;
   this.logs= null;
   this.counts= null;
}

/* Does this engine fail to keep "__proto__" as an ordinary own property? */
var brokenProto= (function() {
   var o= {}, r= true;
   try {
      if (defineProperty && getDescriptor) {
         defineProperty(o, "__proto__", {value: 1, writable: true, enumerable: true, configurable: true});
         r= !(getDescriptor(o, "__proto__") && getDescriptor(o, "__proto__").value === 1 && hasOwn.call(o, "__proto__")
            && typeof JSON != "undefined" && hasOwn.call(JSON.parse('{"__proto__":1}'), "__proto__"));
      }
   }
   catch (x) {}
   return r;
})();

JGraft.prototype.apply= function(input, options) {
   var l= this._limits, root, error, k, out, self= this, x;
   function counts() {
      return {ops: Math.ceil(ops), mem: mem, new_obj: objs, depth: depthPeak};
   }
   if (ops !== undefined) throw new Error("JGraft.apply is not reentrant");
   ops= mem= objs= depth= depthPeak= 0;
   opsMax= l.ops; memMax= l.mem; objsMax= l.new_obj; depthMax= l.depth;
   forbidProto= this.forbidProto;
   logs= this.logs= [];
   root= nNs= new Ns(input, K_NODE);
   nPath= capBase= tOver= null;
   nVal= input;
   cNs= new Ns({}, K_CONST, true);
   sNs= new Ns({}, K_STASH, true);
   tNs= new Ns({}, K_TEMP, true);
   pNs= new Ns({}, K_CAP, true);
   mIs= false;
   mRx= sink= AM= special= at= 0;
   try {
      use(1);
      if (!isDir(this.graft) || entry(this.graft, 1).i != A_JGRAFT) fail(INVALID, "A graft must be a JGRAFT action");
      act(this.graft);
      out= finish(root, options && options.clone);
   }
   catch (caught) {
      x= caught;
      if (!(x instanceof Failure) && x && (x instanceof RangeError || /stack|recursion/i.test(String(x.message))))
         x= new Failure(RESOURCE, "depth");
      if (x instanceof Failure) {
         error= new Error(codeNames[x.c] + ": " + x.message);
         error.name= "JGraftError";
         error.code= codeNames[x.c];
         if (x.c == RESOURCE) error.resource= x.message;
         error.limits= {};
         for (k in l) if (hasOwn.call(l, k)) error.limits[k]= l[k];
         error.logs= logs;
         error.counts= this.counts= counts();
         // the diagnostics below must not fail on the budget that just ran out
         opsMax= memMax= objsMax= depthMax= 1 / 0;
         try {
            error.inputPath= cellKeys(nPath);
            error.graftPath= locate(this.graft, at, []);
            error.partial= finish(root);
         }
         catch (ignored) {}
      }
      else error= x;
   }
   if (!error) this.counts= counts();
   ops= undefined;
   if (error) throw error;
   return out;
};

/* Path of directive d within the graft g, by identity; undefined if absent. */
function locate(g, d, path) {
   var i, ks, r;
   if (g === d) return path;
   if (isArr(g)) {
      for (i= 0; i < g.length; i++) if ((r= locate(g[i], d, path.concat(i)))) return r;
   }
   else if (typeOf(g) == T_OBJ)
      for (ks in g) if (hasOwn.call(g, ks) && (r= locate(g[ks], d, path.concat(ks)))) return r;
}

/* Prepare the output tree for the caller: remove array metadata from the
 * parts we own, and optionally detach it from the input entirely.
 */
function finish(root, clone) {
   strip(root.v, root.o);
   return clone? copy(root.v, 1) : root.v;
}

function strip(v, o) {
   var t= typeOf(v), i, ks;
   if (!o || !(t & (T_ARR | T_OBJ))) return;
   if (t == T_ARR) {
      if (v[META]) delete v[META];
      for (i= 0; i < v.length; i++) strip(v[i], ownChild(o, i));
   }
   else for (ks= keys(v), i= 0; i < ks.length; i++) strip(get(v, ks[i]), ownChild(o, ks[i]));
}

global.JGraft= JGraft;

})(typeof window !== "undefined"? window : typeof global !== "undefined"? global : this);
