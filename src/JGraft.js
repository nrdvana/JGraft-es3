(function(global, undefined) {
"use strict";

/* Trusted built-ins, captured once.  Input objects can shadow any method
 * name, so nothing is ever called through a value that came from the caller.
 */
var hasOwn= Object.prototype.hasOwnProperty,
   objectTag= Object.prototype.toString,
   defineProperty= Object.defineProperty,
   getDescriptor= Object.getOwnPropertyDescriptor,
   floor= Math.floor,
   abs= Math.abs,
   PROTO= "__proto__";

/* Error codes, as indexes into codeNames.  A Failure is the only thing the
 * library throws internally; apply() converts it to an Error at the boundary.
 */
var NO_MATCH= 0, RUNTIME= 1, INVALID= 2, UNSUPPORTED= 3, RESOURCE= 4;
var codeNames= ["NO_MATCH", "RUNTIME_ERROR", "INVALID_GRAFT", "UNSUPPORTED_GRAFT", "RESOURCE_LIMIT"];

/* Error messages are pooled: with graftPath naming the directive, a short
 * category is enough, and each distinct string costs its length only once.
 */
var E_FAIL= "FAIL",
   E_PROTO= PROTO + " is not supported here",
   E_ARGS= "wrong number of arguments",
   E_OPTION= "invalid option",
   E_CAPTURE= "duplicate capture name",
   E_CONTEXT= "not valid in this context",
   E_ROOT= "cannot write here",
   E_PATH= "no such path",
   E_SELECTOR= "invalid path selector",
   E_MATH= "numeric result out of range",
   E_DATE= "invalid date",
   E_VERSION= "unsupported version",
   E_TYPE= "wrong type",
   E_VALUE= "invalid value",
   E_OPCODE= "unknown directive";

/* Type tags are single bits so a set of accepted types is one mask. */
var T_NULL= 1, T_BOOL= 2, T_NUM= 4, T_STR= 8, T_ARR= 16, T_OBJ= 32, T_DATE= 64, T_MAC= 128;

/* Opcode IDs referenced by name in the code; Terser folds them. */
var X_CAP= -5, X_TEMP= -4, X_STASH= -3, X_CONST= -2, X_EX= -1, X_NODE= 0,
   X_ALL= 1, X_ANY= 2, X_NONE= 3, X_HAS= 4, X_IS= 5, X_EXISTS= 6, X_ARRAY= 7, X_STR= 8,
   X_NUM= 9, X_BOOL= 10, X_DATE= 11, X_CHARS= 12, X_WITH= 13, X_REP= 14, X_START= 15,
   X_END= 16, X_CAN= 17, X_CANT= 18, X_SEQ= 19, X_GROUP= 20, X_LONG= 21, X_SHORT= 22,
   X_NEAR= 23, X_CAPTURE= 40, X_DATA= 41, X_LOCAL= 42, X_ACT= 43, X_VAL= 44, X_PAT= 45,
   X_REG= 46, X_CASTBOOL= 47, X_CASTNUM= 48, X_CASTSTR= 49, X_CASTDATE= 50, X_LENGTH= 51,
   X_PROPS= 52, X_PROPV= 53, X_MKOBJ= 54, X_SLICE= 55, X_CONCAT= 56, X_SPLIT= 57,
   X_JOIN= 58, X_NOT= 59, X_AND= 60, X_OR= 61, X_CASE= 62, X_FAIL= 63, X_CURPROP= 64,
   X_MAP= 65, X_REDUCE= 66, X_FILTER= 67, X_LESS= 68, X_LESSEQ= 69, X_ADD= 70, X_MUL= 71,
   X_SUB= 72, X_DIV= 73, X_MOD= 74, X_POW= 75, X_LOG= 76, X_ROUND= 77;
var A_JGRAFT= -1, A_RAISE= 0, A_AT= 1, A_ATSPLIT= 2, A_MATCH= 3, A_IF= 4, A_COPY= 5,
   A_MOVE= 6, A_SPLICE= 7, A_WHILE= 8, A_CALL= 9;

/* Namespace kinds.  Kind 0 is the input tree or a temporary value standing in
 * for the current node; only kind 0 may have its root overwritten.
 */
var K_NODE= 0, K_CONST= 1, K_STASH= 2, K_TEMP= 3, K_CAP= 4;

var defaults= {mem: 4194304, ops: 4000000, new_obj: 1000000, depth: 200};

/* ---------------------------------------------------------------------------
 * Execution state.  Only one graft runs at a time, so this is module-global.
 * Scoping directives save what they change in locals and restore it; attempt()
 * restores the match-related part when it traps a RUNTIME_ERROR.
 */
var ops, opsMax, mem, memMax, objects, objectsMax, depth, depthMax, depthPeak;
var nodeNs, nodePath, nodeVal;       // current node: namespace, path cell from its root, cached value
var constNs, stashNs, tempNs, capNs; // CONST, STASH, TEMP and CAP namespaces
var tempOver;                        // chain of TEMP root overrides {k, v, u} from WITH/LOCAL/REDUCE
var isMode;                          // true while "is" mode is in effect
var rxMode;                          // true while matching characters
var sink;                            // captures being collected: array of [name, record], or 0
var capBase;                         // path cell of the node where the current match began
var boxValue;                        // the value boxed() last produced
var kept;                            // the failure val() left in the value it last built, or 0
var lastFail;                        // the RUNTIME_ERROR most recently trapped by attempt()
var T_SCALAR= T_NULL | T_BOOL | T_NUM | T_STR;
var lastLit;                         // was the operand most recently fetched by av() a literal?
var logs;                            // RAISE records of the current attempt
var forbidProto;                     // reject "__proto__" keys with UNSUPPORTED_GRAFT
var matcher;                         // state of the array match in progress (see the matcher)
var special;                         // a macro or date has been created during this attempt
var dateOut;                         // apply option outputDate: how dates are exported
var currentDir;                      // the directive being executed, for error reports
var refMeta;                         // SPLIT element metadata of the last value, when it was a direct reference
var refPath;                         // resolved path of the last value, when a reference (possibly through EX) produced it

function Failure(code, message) {
   this.c= code;
   this.message= message;
}

function fail(code, message) {
   throw new Failure(code, message);
}

/* Charge the resource counters before doing the work they describe. */
function use(opCount, bytes, created) {
   if ((ops+= opCount) > opsMax) fail(RESOURCE, "ops");
   if (bytes && (mem+= bytes) > memMax) fail(RESOURCE, "mem");
   if (created && (objects+= created) > objectsMax) fail(RESOURCE, "new_obj");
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

function typeOf(value) {
   var type= typeof value;
   return value === null? T_NULL : type == "boolean"? T_BOOL : type == "number"? T_NUM : type == "string"? T_STR
      : type != "object"? 0 : value instanceof Macro? T_MAC << value.k - X_ACT : value instanceof DateV? T_DATE
      : (type= objectTag.call(value)) == "[object Array]"? T_ARR : type == "[object Date]"? T_DATE : T_OBJ;
}

/* Small predicates; each use is shorter than a typeof comparison. */
function isStr(value) {
   return typeof value == "string";
}

function isNum(value) {
   return typeof value == "number";
}

/* Length of an array or string. */
function sizeOf(value) {
   return value.length;
}

function isArr(value) {
   return typeOf(value) == T_ARR;
}

/* An escaped array is an array whose only element is an array. */
function escaped(value) {
   return sizeOf(value) == 1 && isArr(value[0]);
}

function isInt(value) {
   return isNum(value) && isFinite(value) && floor(value) == value;
}

/* Own-property access that never trusts the prototype chain. */
function owns(object, key) {
   if (key === PROTO) {
      if (forbidProto) fail(UNSUPPORTED, E_PROTO);
      return getDescriptor? !!getDescriptor(object, key) : false;
   }
   return hasOwn.call(object, key);
}

function get(object, key) {
   return !owns(object, key)? undefined : key === PROTO? getDescriptor(object, key).value : object[key];
}

function set(object, key, value) {
   if (key === PROTO) {
      if (forbidProto || !defineProperty) fail(UNSUPPORTED, E_PROTO);
      // some engines ignore a redefinition, so remove an existing property first
      if (getDescriptor(object, key)) delete object[key];
      defineProperty(object, key, {value: value, writable: true, enumerable: true, configurable: true});
   }
   else object[key]= value;
}

function del(object, key) {
   if (owns(object, key)) delete object[key];
}

/* Own enumerable keys, in host order. */
function keys(object) {
   var result= [], key;
   // Opera 9 for-in lists only one of "" and "\0"; every other name is > "\0".
   for (key in object) if (key > "\0" && owns(object, key)) result.push(key);
   if (owns(object, "")) result.push("");
   if (owns(object, "\0")) result.push("\0");
   use(sizeOf(result));
   return result;
}

/* Strings are sequences of code points; a lone surrogate is one element. */
var surrogate= /[\ud800-\udfff]/, codePoints= /[\ud800-\udbff][\udc00-\udfff]|[\s\S]/g;

function chars(str) {
   use(sizeOf(str), sizeOf(str) * 8, 1);
   return str.match(codePoints) || [];
}

function strLen(str) {
   return surrogate.test(str)? chars(str).length : sizeOf(str);
}

/* Code point of a one-character string. */
function codeOf(character) {
   var unit= character.charCodeAt(0);
   return sizeOf(character) > 1? (unit - 0xD800) * 0x400 + character.charCodeAt(1) + 0x2400 : unit;
}

/* ---------------------------------------------------------------------------
 * Namespaces and ownership
 *
 * A namespace record holds a root value "v" and a parallel ownership tree "o".
 * An ownership node is true (the whole subtree is ours and may be mutated in
 * place), undefined (shared with the caller), or {a, c}: this container is
 * ours, "c" lists children by "$"+key and "a" is the answer for the rest.
 */
function Ns(value, kind, own) {
   this.v= value;
   this.k= kind;
   this.o= own;
}

function ownChild(own, key) {
   return own === true || (own && (hasOwn.call(own.c, key= "$" + key)? own.c[key] : own.a || undefined));
}

/* Shallow copy of a container we are about to modify. */
function shallow(value) {
   var result, i, keyList;
   if (isArr(value)) {
      use(sizeOf(value), sizeOf(value) * 8 + 32, 1);
      result= value.slice(0);
      if (value[META]) result[META]= cloneMeta(value[META]);
   }
   else {
      keyList= keys(value);
      use(sizeOf(keyList), sizeOf(keyList) * 16 + 32, 1);
      result= {};
      for (i= 0; i < sizeOf(keyList); i++) set(result, keyList[i], get(value, keyList[i]));
   }
   return result;
}

/* Deep copy for storing a value.  The result shares nothing, so its ownership
 * node is simply true.  With "out" set (the destination is the input tree)
 * dates are exported and macros are refused.
 */
function copy(value, forData) {
   var type= typeOf(value), result, i, keyList;
   if (type == T_ARR) {
      enter();
      use(sizeOf(value) + 1, sizeOf(value) * 8 + 32, 1);
      result= [];
      for (i= 0; i < sizeOf(value); i++) result[i]= copy(elem(value, i), forData);
      if (value[META]) result[META]= cloneMeta(value[META]);
      depth--;
   }
   else if (type == T_OBJ) {
      enter();
      keyList= keys(value);
      use(sizeOf(keyList) + 1, sizeOf(keyList) * 16 + 32, 1);
      result= {};
      for (i= 0; i < sizeOf(keyList); i++) set(result, keyList[i], copy(get(value, keyList[i]), forData));
      depth--;
   }
   else if (type == T_STR) {
      use(1, sizeOf(value) * 2);
      result= value;
   }
   else if (forData && type > T_DATE) fail(RUNTIME, E_CONTEXT);
   else result= forData && type == T_DATE? exportDate(value) : value;
   return result;
}

/* Path cells form a linked list from the current node back to its namespace
 * root, so entering and leaving a child is one assignment.
 */
function cellKeys(cell) {
   var result= [];
   for (; cell; cell= cell.u) result.unshift(cell.k);
   return result;
}

/* Read element i of an array, refusing one that a MOVE has queued for deletion. */
function elem(array, index) {
   if (gone(array, index)) fail(RUNTIME, E_PATH);
   return array[index];
}

/* Array metadata lives in one expando property on arrays the library owns:
 * d = map of indexes pending deletion, q = queued half-index insertions,
 * and the SPLIT metadata fields.
 */
var META= "\u0000jg";

function gone(array, index) {
   return isArr(array) && array[META] && array[META].d && array[META].d[index];
}

function revive(array, index) {
   if (gone(array, index)) delete array[META].d[index];
}

/* Resolve one selector against a container for reading.  Returns the child
 * value, or undefined when there is none.  The resolved selector is left in
 * stepKey; stepGone is set when the element exists but is pending deletion.
 */
var stepKey, stepGone, stepArray;
function step(value, key) {
   var type= typeOf(value);
   stepGone= 0;
   stepKey= key;
   stepArray= type == T_ARR? value : 0;
   if (type == T_ARR) {
      if (!isNum(key)) return;
      if (key < 0) stepKey= key+= sizeOf(value);
      if (key < 0 || key >= sizeOf(value)) return;
      if (gone(value, key)) {
         stepGone= 1;
         return;
      }
      return value[key];
   }
   if (type == T_OBJ) return isStr(key)? get(value, key) : undefined;
   if (type == T_DATE) return isStr(key)? dateField(value, key) : undefined;
}

/* Follow keyList from value.  Returns undefined when the path does not exist.  With
 * "cells" given as a starting cell, leaves the final cell in walkCell.
 */
var walkCell, walkGone;
function walk(value, keyList, cell) {
   var i;
   use(sizeOf(keyList));
   walkGone= stepArray= 0;
   for (i= 0; i < sizeOf(keyList) && value !== undefined; i++) {
      value= step(value, keyList[i]);
      cell= {u: cell, k: stepKey};
      if (stepGone && i == sizeOf(keyList) - 1) walkGone= 1;
   }
   walkCell= cell;
   return i < sizeOf(keyList)? undefined : value;
}

/* Make the ownership nodes along a path explicit, so a child that is not
 * wholly ours can be recorded beneath a subtree that was.
 */
function explicit(ns, keyList) {
   var holder= ns, field= "o", i, node;
   for (i= 0; i <= sizeOf(keyList); i++) {
      node= field == "o"? holder.o : holder.c[field];
      if (node === true) node= field == "o"? (holder.o= {a: true, c: {}}) : (holder.c[field]= {a: true, c: {}});
      if (!node || i == sizeOf(keyList)) return;
      holder= node;
      field= "$" + (i || !ns.k || !isNum(keyList[0])? keyList[i] : ("" + keyList[i]));
      if (!hasOwn.call(holder.c, field)) {
         if (!holder.a) return;
         holder.c[field]= true;
      }
   }
}

/* Assign value, with ownership node own, at a path below a namespace root.
 * Containers on the way are created when missing and cloned when shared.
 * mode 0 assigns; mode 1 returns the container and leaves the resolved final
 * selector in stepKey without assigning (used by MOVE and SPLICE).
 */
var putArray, putAppended, putRevived;
function put(ns, keyList, value, own, mode) {
   var count= sizeOf(keyList), i, holder= ns, holderKey= "v", current= ns.v, currentOwn= ns.o, parentOwn, parentKey, key, type, fresh;
   use(count + 1);
   putArray= 0;
   if (!count) {
      if (ns.k) fail(RUNTIME, E_ROOT);
      ns.v= value;
      ns.o= own;
      return;
   }
   if (own !== true) explicit(ns, keyList);
   currentOwn= ns.o;
   for (i= 0; i < count; i++) {
      key= keyList[i];
      if (!i && ns.k && isNum(key)) key= ("" + key);
      if (current === undefined || (holder !== ns && gone(holder, holderKey))) {
         // auto-vivify; a slot pending deletion counts as empty and is revived
         if (holder !== ns) revive(holder, holderKey);
         use(1, 32, 1);
         current= isStr(key)? {} : [];
         // a new container is wholly ours unless a shared value is going inside it
         currentOwn= own === true || {a: true, c: {}};
         fresh= 1;
      }
      else if (!(typeOf(current) & (T_ARR | T_OBJ))) fail(RUNTIME, E_PATH);
      else if (!currentOwn) {
         current= shallow(current);
         currentOwn= {a: false, c: {}};
         fresh= 1;
      }
      if (fresh) {
         // attach the new container; the root of a namespace is its "v"
         set(holder, holderKey, current);
         if (holder === ns) ns.o= currentOwn;
         else if (parentOwn) parentOwn.c[parentKey]= currentOwn;
         fresh= 0;
      }
      type= typeOf(current);
      if (i == count - 1 && mode) {
         stepKey= key;
         return current;
      }
      if (type == T_ARR) {
         if (key === false) key= sizeOf(current);
         if (!isNum(key)) fail(RUNTIME, E_PATH);
         if (key < 0) key+= sizeOf(current);
         if (!isInt(key) || key < 0 || key > sizeOf(current)) fail(RUNTIME, E_PATH);
      }
      else if (type != T_OBJ || !isStr(key)) fail(RUNTIME, E_PATH);
      if (i == count - 1) {
         putArray= putAppended= putRevived= 0;
         if (type == T_ARR) {
            putArray= current;
            if (key == sizeOf(current)) {
               use(1, 8);
               putAppended= 1;
            }
            if (gone(current, key)) putRevived= 1;
            revive(current, key);
         }
         stepKey= key;
         set(current, key, value);
         if (currentOwn !== true) currentOwn.c["$" + key]= own;
         return;
      }
      holder= current;
      holderKey= key;
      current= type == T_ARR? current[key] : get(current, key);
      if (currentOwn === true) parentOwn= 0;
      else {
         parentOwn= currentOwn;
         parentKey= "$" + key;
      }
      currentOwn= ownChild(currentOwn, key);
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
 *   # span base: string|array|object|VAL macro
 * A macro has one type bit per kind (ACT, VAL, PAT, REG, in opcode order from
 * T_MAC), so a macro of the wrong kind fails an argument's type test like
 * any other value: statically when the generator is written in place, and
 * as a computed value otherwise.  h, @ and ? accept a REG macro.
 * and the options argument of a directive which also accepts a scalar form:
 *   : span: integer|array|object    ; ROUND: integer|object
 *   , GROUP: boolean|integer|string|object
 * The three segments are expressions from -5, functions from 40, and actions.
 */
var masks= {v: 2047, x: 2047, b: 2, n: 4, i: 4, u: 4, s: 8, y: 16, o: 32, t: 24, z: 5, w: 17,
   c: 34, h: 1024, "^": 128, "~": 256, "|": 512, d: 64, e: 13, k: 30, g: 12, j: 12, f: 2047, "$": 14, "!": 78, "@": 1064, "?": 1032, "#": 312, ":": 52, ";": 36, ",": 46};
var expressions= {}, actions= {};
(function() {
   function build_table(table, id, spec) {
      spec.replace(/([A-Z]+)(.)(\d)(.)([a-z_$!@?#:;,]*)/g, function(all, name, ret, min, shape, cls) {
         table[name]= table[id]= {
            i: id++,
            r: masks[ret],
            n: +min,
            s: shape,
            c: cls,
            f: ret == "f"
         }
     })
   }
   build_table(actions, -1,
      "JGRAFTv1*xa"  + "RAISEv23xsv"  + "ATv1*pa"      + "ATSPLITv2*p@a"
    + "MATCHv1*ma"   + "IFv0%maa"     + "COPYv2&vp"    + "MOVEv2&xx"
    + "SPLICEv1*:v"  + "WHILEv1*ba"   + "CALLv1&plv"
   );
   build_table(expressions, -5,
      "CAPv0*k"      + "TEMPv1*k"     + "STASHv0*k"    + "CONSTv0*k"
    + "EXv11p"       + "NODEv0*k"     + "ALLb1*m"      + "ANYb1*m"
    + "NONEb1*m"     + "HASb12mv"     + "ISb12mv"      + "EXISTSb01p"
    + "ARRAYb0*iq"   + "STRb01r"      + "NUMb02zz"     + "BOOLb00"
    + "DATEb00"      + "CHARSb0*x"    + "WITHb3&mlv"   + "REPb03uiq"
    + "STARTb00"     + "ENDb00"       + "CANb0*q"      + "CANTb0*q"
    + "SEQb0*q"      + "GROUPb1*,q"   + "LONGb0*q"     + "SHORTb0*q"
    + "NEARb1*xq"
   );
   build_table(expressions, 40,
      "CAPTUREc11m"  + "DATAv11x"     + "LOCALv1&v_v"  + "ACT^11a"
    + "VAL~11v"      + "PAT|0*q"      + "REGh0*r"      + "CASTBOOLb01$"
    + "CASTNUMn01g"  + "CASTSTRs01!"  + "CASTDATEd01v" + "LENGTHn01t"
    + "PROPSy01o"    + "PROPVy01o"    + "MKOBJo1&wsv"  + "SLICEt12:#"
    + "CONCATt1*t"   + "SPLITy12@s"   + "JOINs12@y"    + "NOTb1*b"
    + "ANDb1*b"      + "ORb1*b"       + "CASEv2%mvv"   + "FAILf00"
    + "CURPROPe00"   + "MAPy12vy"     + "REDUCEv34vlvy" + "FILTERy12my"
    + "LESSb12vv"    + "LESSEQb12vv"  + "ADDn0*x"      + "MULn0*x"
    + "SUBn22nn"     + "DIVn22nn"     + "MODn22nn"     + "POWn12nn"
    + "LOGn12nn"     + "ROUNDg02;g"
   );
})();

/* Look up the directive at the head of expr in the given table (expressions
 * or actions), by name or by opcode.  A numeric string is not an opcode.
 */
function entry(expr, table) {
   var op= expr[0];
   if (!((isStr(op)? /^[A-Z]/.test(op) : isInt(op)) && hasOwn.call(table, op))) fail(INVALID, E_OPCODE);
   return table[op];
}

/* Is the source a directive (an array that is not an escaped array)? */
function isDir(source) {
   return isArr(source) && !escaped(source);
}

/* Type of a source whose value is known without evaluation: a literal, or
 * the argument of DATA, which validation treats as the literal it holds.
 * False for any other directive.
 */
function known(source) {
   return isDir(source)? entry(source, expressions).i == X_DATA && typeOf(source[1]) : typeOf(source);
}

/* Pre-evaluation type mask of a value-context source. */
function pre(source) {
   var type= known(source), def;
   if (type !== false) return type;
   def= entry(source, expressions);
   if (def.i > X_WITH && def.i < X_CAPTURE) fail(INVALID, E_CONTEXT);
   if (def.i == X_LOCAL) {
      if (sizeOf(source) < 2) fail(INVALID, E_ARGS);
      return pre(source[1]);
   }
   return def.r;
}

/* Static check of one argument source against its class.  Nothing is
 * evaluated; only the opcode of a directive argument is inspected.
 */
function okVal(value, argClass) {
   return (typeOf(value) & masks[argClass]) && (!isNum(value) || !/[iuj:;,]/.test(argClass)
      || (isInt(value) && (argClass != "u" || value >= 0)));
}

function chk(source, argClass, seqOk) {
   var type= typeOf(source), isDirective= type == T_ARR && !escaped(source), opcode;
   if (seqOk && argClass == "m") argClass= "q";
   if (argClass == "x") return;
   if (argClass == "a") {
      if (!isDirective) fail(INVALID, E_CONTEXT);
      entry(source, actions);
   }
   else if (argClass == "l" || argClass == "_") {
      if (!(type == T_STR || isInt(source) || (argClass == "_" && source === null))) fail(INVALID, E_SELECTOR);
   }
   else if (isDirective && /[mqrp]/.test(argClass)) {
      opcode= entry(source, expressions).i;
      if (argClass == "m" && opcode > X_WITH && opcode < X_CAPTURE) fail(INVALID, E_CONTEXT);
      if (argClass == "p" && (opcode > X_NODE || opcode == X_EX)) fail(INVALID, E_CONTEXT);
   }
   else if (argClass == "m" || argClass == "q") return;
   else if (argClass == "r") {
      if (!(type == T_STR || (isInt(source) && source >= 0))) fail(INVALID, E_CONTEXT);
   }
   else if (argClass == "p" || (argClass == "k" && type != T_ARR)) {
      if (!(type == T_STR || source === false || (type == T_NUM && isInt(source * 2)))) fail(INVALID, E_SELECTOR);
   }
   else {
      if (!(pre(source) & masks[argClass])) fail(INVALID, E_TYPE);
      if (known(source) == T_NUM && !okVal(isDirective? source[1] : source, argClass)) fail(INVALID, E_VALUE);
   }
}

/* The up-front check of a directive: arity, then each argument's class. */
function check(expr, def, seqOk) {
   var argCount= sizeOf(expr) - 1, classes= def.c, classCount= sizeOf(classes), shape= def.s, i;
   if (argCount < def.n || (shape == "&"? (argCount - classCount) % 2 : shape != "%" && shape != "*" && argCount > +shape))
      fail(INVALID, E_ARGS);
   for (i= 0; i < argCount; i++)
      chk(expr[i + 1], classes.charAt(shape == "&"? (i < classCount - 2? i : classCount - 2 + (i - classCount + 2) % 2)
         : shape == "%"? (i == argCount - 1 && argCount % 2? 2 : i % 2) : i < classCount? i : classCount - 1), seqOk);
}

/* Evaluate argument i in value context and check the result against a class.
 * A mismatch here is always RUNTIME_ERROR: literals were checked up front.
 */
function av(expr, index, argClass) {
   var source= expr[index], value= val(source);
   lastLit= known(source) & T_SCALAR;
   if (!okVal(value, argClass)) fail(RUNTIME, E_TYPE);
   return value;
}

/* Fail for a bad operand: INVALID_GRAFT when it was literal, else RUNTIME_ERROR. */
function fault(message, literal) {
   fail((literal === undefined? lastLit : literal)? INVALID : RUNTIME, message);
}

/* ---------------------------------------------------------------------------
 * Value context
 */
/* Evaluate a value-context source.  The members of a literal object or
 * escaped array are each evaluated even after one has failed, so that an
 * INVALID_GRAFT in any of them is reported in preference to a RUNTIME_ERROR.
 * The first such failure is then raised, unless keep is set: it then stays
 * in place of the member's value, and is also left in kept.
 *
 * boxed() is val() in a form attempt() can run: it leaves the value in
 * boxValue and returns true, so that a false value is not taken for a failure.
 */
function boxed(source) {
   boxValue= val(source);
   return 1;
}

function val(source, keep) {
   var type= typeOf(source), isList= type == T_ARR, result, i, keyList, metaList= [], anyMeta, item, failure= 0;
   if (isList) {
      if (!escaped(source)) return exec(source);
      source= source[0];
   }
   refMeta= 0;
   if (!(type & (T_ARR | T_OBJ))) return source;
   keyList= isList? source : keys(source);
   use(sizeOf(keyList) + 1, sizeOf(keyList) * 16 + 32, 1);
   result= isList? [] : {};
   for (i= 0; i < sizeOf(keyList); i++) {
      item= attempt(boxed, isList? source[i] : get(source, keyList[i]));
      if (item && isList && (metaList[i]= refMeta)) anyMeta= 1;
      set(result, isList? i : keyList[i], item? boxValue : (failure= lastFail));
   }
   if (anyMeta) setMetas(result, metaList);
   refMeta= refPath= 0;
   kept= failure;
   if (failure && !keep) throw failure;
   return result;
}

/* ---------------------------------------------------------------------------
 * Paths
 */

/* Append the selector(s) produced by one path argument to keyList. */
function selector(source, keyList, half) {
   var literal= known(source) & T_SCALAR, value= val(source), i, list= isArr(value)? value : [value];
   for (i= 0; i < sizeOf(list); i++) {
      value= list[i];
      if (!(isStr(value) || value === false || isInt(value) || (half && isNum(value) && isInt(value * 2))))
         fault(E_SELECTOR, literal);
      keyList.push(value);
   }
}

/* Resolve a path-context source to {i: namespace opcode, k: selectors}. */
function pathOf(source, defaultNs, half) {
   var keyList= [], i, opcode= defaultNs;
   if (isArr(source)) {
      opcode= entry(source, expressions).i;
      if (opcode > X_NODE || opcode == X_EX || escaped(source)) fail(INVALID, E_CONTEXT);
      check(source, entry(source, expressions));
      for (i= 1; i < sizeOf(source); i++) selector(source[i], keyList, half && i == sizeOf(source) - 1);
   }
   else selector(source, keyList, half);
   return {i: opcode, k: keyList};
}

function nsOf(opcode) {
   return opcode == X_CAP? capNs : opcode == X_TEMP? tempNs : opcode == X_STASH? stashNs : opcode == X_CONST? constNs : nodeNs;
}

/* Read a resolved path.  Returns undefined when it does not exist; walkGone
 * then says whether the final element exists but is pending deletion.
 */
function readPath(path) {
   var keyList= path.k, value, over;
   if (path.i == X_NODE) return walk(nodeVal, keyList, nodePath);
   if (sizeOf(keyList) && isNum(keyList[0])) {
      if (!isInt(keyList[0])) return;
      keyList= keyList.slice(0);
      keyList[0]= ("" + keyList[0]);
   }
   if (path.i == X_TEMP) {
      if (!sizeOf(keyList)) fail(RUNTIME, E_ROOT);
      for (over= tempOver; over; over= over.u)
         if (over.k === keyList[0]) {
            if (over.v instanceof Failure) throw over.v;
            return walk(over.v, keyList.slice(1));
         }
   }
   return walk(nsOf(path.i).v, keyList);
}

/* Read a path that must exist. */
function fetch(path) {
   var value= readPath(path);
   if (value === undefined) fail(RUNTIME, E_PATH);
   return value;
}

/* Namespace record and absolute selectors for writing a resolved path.  The
 * namespace is known from the opcode of the path argument, so a read-only one
 * is outside the argument's domain (INVALID_GRAFT).  That the selectors lead
 * nowhere but the root is only known from inside the reference: RUNTIME_ERROR.
 */
function target(path) {
   var ns;
   if (path.i == X_CAP || path.i == X_CONST) fail(INVALID, E_ROOT);
   if (path.i != X_NODE && !sizeOf(path.k)) fail(RUNTIME, E_ROOT);
   ns= nsOf(path.i);
   return {n: ns, k: real(ns, path.i == X_NODE? cellKeys(nodePath).concat(path.k) : path.k)};
}

/* Copy of the selectors of a path to be written, with the array aliases
 * (negative index, false) replaced by the index they mean now.  Ownership
 * records are keyed by real index, so every lookup in them needs this.  It
 * stops where the path stops existing, or enters a slot pending deletion:
 * put() creates what lies beyond, and a new array is empty.
 */
function real(ns, keyList) {
   var value= ns.v, i, key;
   keyList= keyList.slice(0);
   use(sizeOf(keyList));
   for (i= 0; i < sizeOf(keyList) && value !== undefined; i++) {
      key= keyList[i];
      if (key === false && isArr(value)) {
         keyList[i]= sizeOf(value);
         break;
      }
      value= step(value, !i && ns.k && isNum(key)? ("" + key) : key);
      // out of range leaves the alias alone, for put() to refuse
      if (stepArray && (value !== undefined || stepGone)) keyList[i]= stepKey;
   }
   return keyList;
}

/* Refresh the cached value of the current node after the tree changed. */
function sync() {
   nodeVal= walk(nodeNs.v, cellKeys(nodePath));
}

/* ---------------------------------------------------------------------------
 * Matching single nodes
 */

/* Run fn(arg1, arg2) as a match attempt.  A RUNTIME_ERROR inside becomes a false
 * result with the match state put back; every other failure propagates.
 */
function attempt(fn, arg1, arg2) {
   var savedDepth= depth, savedNs= nodeNs, savedPath= nodePath, savedVal= nodeVal, savedOver= tempOver, savedIs= isMode, savedRx= rxMode, savedSink= sink,
      savedSinkLen= sink && sizeOf(sink), savedBase= capBase, savedMatcher= matcher, savedDir= currentDir;
   try {
      return fn(arg1, arg2);
   }
   catch (x) {
      if (!(x instanceof Failure) || x.c != RUNTIME) throw x;
      lastFail= x;
      depth= savedDepth; nodeNs= savedNs; nodePath= savedPath; nodeVal= savedVal; tempOver= savedOver; isMode= savedIs; rxMode= savedRx; sink= savedSink;
      if (savedSink) savedSink.length= savedSinkLen;
      capBase= savedBase; matcher= savedMatcher; currentDir= savedDir;
      return false;
   }
}

/* Scalar equality as the match rules define it. */
function same(left, right) {
   var type= typeOf(left);
   return type == typeOf(right) && (type == T_DATE? dateCmp(left, right, 1) === 0 : left === right);
}

/* Does the current node match spec?  With literal set, spec is plain data (the
 * value of a function or reference) and its arrays are element lists.
 */
function match(spec, literal) {
   var type= typeOf(spec), value= nodeVal, keyList, i, savedPath, result;
   use(1);
   if (rxMode) {
      // a character: value is its code point
      if (type == T_STR && strLen(spec) == 1) return value === codeOf(spec);
      if (type == T_NUM) return value === spec;
      if (type != T_ARR || literal || escaped(spec)) fault(E_CONTEXT, !literal);
   }
   if (type == T_OBJ) {
      if (typeOf(value) != T_OBJ) return false;
      enter();
      if (isMode) {
         keyList= keys(value);
         for (i= 0; i < sizeOf(keyList); i++) if (!owns(spec, keyList[i])) return depth--, false;
      }
      keyList= keys(spec);
      savedPath= nodePath;
      result= true;
      for (i= 0; result && i < sizeOf(keyList); i++) {
         nodePath= {u: savedPath, k: keyList[i]};
         nodeVal= get(value, keyList[i]);
         result= match(get(spec, keyList[i]), literal);
      }
      nodePath= savedPath;
      nodeVal= value;
      depth--;
      return result;
   }
   if (type == T_ARR) {
      if (literal || escaped(spec)) return isArr(value) && arrayMatch(literal? spec : spec[0], value, literal? 1 : 0);
      return matchOp(spec);
   }
   return same(value, spec);
}

/* Run a match of spec against a substitute current node. */
function matchValue(spec, value, literal) {
   var savedNs= nodeNs, savedPath= nodePath, savedVal= nodeVal, savedBase= capBase, savedRx= rxMode, result;
   nodeNs= new Ns(value, K_NODE);
   nodePath= capBase= null;
   nodeVal= value;
   rxMode= 0;
   result= match(spec, literal);
   nodeNs= savedNs; nodePath= savedPath; nodeVal= savedVal; capBase= savedBase; rxMode= savedRx;
   return result;
}

/* A directive in match context. */
function matchOp(expr) {
   var savedDir= currentDir, def= entry(currentDir= expr, expressions), opcode= def.i, length= sizeOf(expr), value= nodeVal, i, result, savedScope, savedIs, temp, type;
   if (opcode < X_ALL || opcode > X_NEAR) {
      if (opcode == X_EX) {
         temp= macro(expr);
         if (temp.k != X_VAL) {
            if (temp.k == X_ACT || (temp.k == X_REG) != !!rxMode) fail(INVALID, E_CONTEXT);
            enter();
            result= match(temp.b);
            depth--;
            currentDir= savedDir;
            return result;
         }
      }
      currentDir= savedDir;
      return match(exec(expr), 1);
   }
   if (opcode > X_WITH) fail(INVALID, E_CONTEXT);
   enter();
   check(expr, def);
   switch (opcode) {
   case X_ANY:
   case X_NONE:
      savedScope= sink;
      sink= 0;
      for (i= 1, result= false; !result && i < length; i++) result= attempt(match, expr[i]);
      sink= savedScope;
      if (opcode == X_NONE) result= !result;
      break;
   case X_ALL:
      for (i= 1, result= true; result && i < length; i++) result= match(expr[i]);
      break;
   case X_HAS:
   case X_IS:
      savedIs= isMode;
      isMode= opcode == X_IS;
      if (length > 2) {
         temp= av(expr, 2, "v");
         // a reference or function spec is evaluated against the original node
         type= isDir(expr[1]) && ((i= entry(expr[1], expressions).i) < X_ALL || i > X_NEAR) && (i != X_EX || macro(expr[1]).k == X_VAL);
         result= matchValue(type? val(expr[1]) : expr[1], temp, type);
      }
      else result= match(expr[1]);
      isMode= savedIs;
      break;
   case X_EXISTS:
      if (length > 1) {
         temp= pathOf(expr[1], X_NODE);
         result= readPath(temp) !== undefined || !!walkGone;
      }
      else result= value !== undefined;
      break;
   case X_ARRAY:
      result= isArr(value);
      if (result && length > 1) {
         temp= av(expr, 1, "i");
         if (length == 2) {
            result= isMode? sizeOf(value) == temp : sizeOf(value) >= temp;
         }
         else {
            if (temp < 0) temp+= sizeOf(value);
            result= temp >= 0 && temp <= sizeOf(value) && arrayMatch(expr, value, 2, temp);
         }
      }
      break;
   case X_STR:
      result= isStr(value) && (length < 2 || arrayMatch(expr[1], value, 3));
      break;
   case X_NUM:
      result= isNum(value);
      for (i= 1; i < length; i++) {
         temp= av(expr, i, "z");
         if (temp !== null && !isFinite(temp)) fault(E_VALUE);
         if (temp !== null && result) result= i == 1? temp <= value : value <= temp;
      }
      break;
   case X_BOOL:
      result= value === !!value;
      break;
   case X_DATE:
      result= isDate(value);
      break;
   case X_CHARS:
      result= inChars(expr, value);
      break;
   default: // only X_WITH
      savedScope= tempOver;
      bind(expr, 2);
      result= match(expr[1]);
      tempOver= savedScope;
   }
   depth--;
   currentDir= savedDir;
   return result;
}

/* Evaluate name/value pairs from expr[index] on, stacking them as TEMP overrides.
 * A null name (LOCAL only) rebinds the current node instead.
 */
function bind(expr, index) {
   var value;
   for (; index < sizeOf(expr); index+= 2) {
      value= val(expr[index + 1]);
      if (expr[index] === null) {
         nodeNs= new Ns(value, K_NODE);
         nodePath= null;
         nodeVal= value;
      }
      else tempOver= {k: ("" + expr[index]), v: value, u: tempOver};
   }
}

/* Resolve the macro object an EX refers to. */
function macro(expr) {
   var macroObj;
   check(expr, entry(expr, expressions));
   macroObj= fetch(pathOf(expr[1], X_CONST));
   if (!(macroObj instanceof Macro)) fail(RUNTIME, E_TYPE);
   use(1);
   return macroObj;
}

/* Begin a new match state on the current node.  Returns false, or on success
 * true (want = 0) or the captures as an object (want = 1).
 */
function tryMatch(spec, want) {
   var savedSink= sink, savedBase= capBase, savedIs= isMode, savedRx= rxMode, savedMatcher= matcher, result, captures, i, name;
   sink= want? [] : 0;
   capBase= nodePath;
   isMode= false;
   rxMode= 0;
   matcher= 0;
   result= attempt(match, spec);
   if (result && want) {
      captures= {};
      for (i= 0; i < sizeOf(sink); i++) {
         name= sink[i][0];
         if (owns(captures, name)) fail(INVALID, E_CAPTURE);
         set(captures, name, sink[i][1]);
      }
      result= captures;
   }
   sink= savedSink; capBase= savedBase; isMode= savedIs; rxMode= savedRx; matcher= savedMatcher;
   return result;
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
/* Property names of internal records are kept short because the minifier
 * does not rename properties.
 *
 * The "matcher" record describes the array match in progress:
 *   a  subject array (code points for a string)     n  its length
 *   c  path cell of the subject                     g  subject has pending deletions
 *   m  memo of leaf tests by leaf id and position   o  memo of one() and runLen()
 *   i  next node id       p  capture-name prefix    q  inside a group with "near"
 *   K  key lists: [position, length, start, capturing leaf]
 *   ix literal string index      S  start set for resolve()      R  regex root
 *   f  final (capturing) pass of trace()            s  capture sink for that pass
 *
 * A prepared pattern node:
 *   t  type (N_*)          k  children             x  spec (leaf) or code list
 *   is "is" mode at a leaf w  width (undefined = computed per position)
 *   i  id for the memos    pure  no tracked nodes below, so results can be memoised
 *   e  the REP or WITH expression                  mn, mx  literal REP bounds
 *   run  REP of a single one-element leaf          lit  literal regex leaf
 *   key  takes part in resolution    nm  capture name    near, lg  preferences
 *   A  allowed starts (constraint)   L  fixed length (constraint)
 *   rec  [start, ends, ...] recorded by trace()    done  capture already emitted
 */
var N_LEAF= 0, N_SEQ= 1, N_ANY= 2, N_ALL= 3, N_REP= 4, N_CAN= 5, N_CANT= 6, N_START= 7, N_END= 8, N_WITH= 9;

/* Append an interval.  Out-of-order input is flagged for norm() to repair. */
function add(set, lo, hi) {
   var length= sizeOf(set);
   if (length && lo >= set[length - 2] && lo <= set[length - 1] + 1) {
      if (hi > set[length - 1]) set[length - 1]= hi;
   }
   else {
      if (length && lo < set[length - 2]) set.x= 1;
      set.push(lo, hi);
   }
}

function norm(set) {
   var pairs= [], i, out= [];
   if (!set.x) return set;
   use(sizeOf(set) * 4);
   for (i= 0; i < sizeOf(set); i+= 2) pairs.push([set[i], set[i + 1]]);
   pairs.sort(function(left, right) {
      return left[0] - right[0];
   });
   for (i= 0; i < sizeOf(pairs); i++) add(out, pairs[i][0], pairs[i][1]);
   return out;
}

function inter(setA, setB) {
   var result= [], i= 0, j= 0, lo, hi;
   use((sizeOf(setA) + sizeOf(setB)) / 2);
   while (i < sizeOf(setA) && j < sizeOf(setB)) {
      lo= setA[i] > setB[j]? setA[i] : setB[j];
      hi= setA[i + 1] < setB[j + 1]? setA[i + 1] : setB[j + 1];
      if (lo <= hi) result.push(lo, hi);
      if (setA[i + 1] < setB[j + 1]) i+= 2; else j+= 2;
   }
   return result;
}

/* a without b */
function minus(setA, setB) {
   var result= [], i, j= 0, lo, hi;
   use((sizeOf(setA) + sizeOf(setB)) / 2);
   for (i= 0; i < sizeOf(setA); i+= 2) {
      lo= setA[i];
      hi= setA[i + 1];
      while (j < sizeOf(setB) && setB[j + 1] < lo) j+= 2;
      for (; j < sizeOf(setB) && setB[j] <= hi; j+= 2) {
         if (setB[j] > lo) result.push(lo, setB[j] - 1);
         lo= setB[j + 1] + 1;
         if (lo > hi) break;
      }
      if (lo <= hi) result.push(lo, hi);
   }
   return result;
}

function union(setA, setB) {
   var result= setA.slice(0), i;
   for (i= 0; i < sizeOf(setB); i+= 2) add(result, setB[i], setB[i + 1]);
   return norm(result);
}

function sameSet(setA, setB) {
   var i= sizeOf(setA);
   if (i != sizeOf(setB)) return false;
   while (i--) if (setA[i] != setB[i]) return false;
   return true;
}

/* --- preparation --- */

/* Named options.  spec lists the permitted options as "Cname" words, C being
 * the argument class.  Returns the option values in spec order.  Its d is a
 * bit mask of the slots whose value was computed, so a caller can tell
 * whether every option involved in a failed check was literal.
 *
 * The properties of a literal object are all checked before any is evaluated
 * (INVALID_GRAFT), and are then evaluated one at a time.  A RUNTIME_ERROR
 * from one of them is held: the failure takes the place of the value and is
 * also returned as e, for the caller to raise with due() once it has checked
 * the literal options.  A computed object is checked as data (RUNTIME_ERROR).
 * Options given through DATA are literal but hold no expressions: they are
 * checked as data too, and every fault in them is INVALID_GRAFT.
 *
 * A value which is not an object supplies the option at index scalar, or, as
 * an array when tuple is given, the slots tuple lists (integers).
 */
function opts(src, spec, scalar, tuple) {
   var names= spec.split(" "), result= [], source= src, pass, i, j, keyList, value;
   result.d= known(src)? 0 : -1;
   for (pass= 0; pass < 2; pass++) {
      if (pass) {
         kept= 0;
         source= val(src, 1);
         result.e= kept;
      }
      if (typeOf(source) == T_OBJ) {
         keyList= keys(source);
         for (i= 0; i < sizeOf(keyList); i++) {
            for (j= sizeOf(names); j-- && names[j].slice(1) != keyList[i];);
            if (j < 0) fail(result.d < 0? RUNTIME : INVALID, E_OPTION);
            value= get(source, keyList[i]);
            if (!pass) {
               chk(value, names[j].charAt(0));
               if (isDir(value)) result.d|= 1 << j;
            }
            else if (!((result[j]= value) instanceof Failure || okVal(value, names[j].charAt(0))))
               result.e= result[j]= new Failure(result.d >> j & 1? RUNTIME : INVALID, E_OPTION);
         }
      }
      else if (pass) {
         if (tuple && isArr(source)) {
            for (i= 2; i--;) {
               if (escaped(src) && isDir(src[0][i])) result.d|= 1 << tuple[i];
               if (sizeOf(source) != 2 || !((result[tuple[i]]= source[i]) instanceof Failure || isInt(source[i])))
                  fault(E_TYPE, !(result.d >> tuple[i] & 1));
            }
         }
         else if (!okVal(result[scalar]= source, (names[scalar] || "x").charAt(0))) fail(RUNTIME, E_OPTION);
      }
   }
   return result;
}

/* Raise the failure opts() held, if any. */
function due(config) {
   if (config.e) throw config.e;
}

var groupSpec= "jname sprefix inear blong bexact";

function wild(minimum, maximum) {
   return {t: N_REP, mn: minimum, mx: maximum, i: matcher.i++, pure: 1};
}

function kids(list, from, tracked) {
   var result= [];
   for (; from < sizeOf(list); from++) result.push(prep(list[from], tracked));
   return result;
}

/* Evaluate a WITH binding during preparation, keeping a failure as its value. */
function held(source) {
   var result= attempt(boxed, source);
   return result? boxValue : new Failure(RUNTIME, "WITH binding failed during preparation");
}

/* Literal REP bounds as [min, max], max -1 meaning unbounded.  literal says
 * whether a violation is the graft's fault or the data's.
 */
function repBounds(expr, literal) {
   var minimum= sizeOf(expr) > 1? av(expr, 1, "u") : 0, maximum= sizeOf(expr) > 2? av(expr, 2, "i") : sizeOf(expr) > 1? minimum : -1;
   if (!maximum) maximum= minimum;
   if (maximum < -1 || (maximum >= 0 && maximum < minimum)) fault(E_VALUE, literal);
   return [minimum, maximum];
}

/* Build the record for one element of a sequence pattern.  tracked is true while
 * preferences and captures still count (not under ANY, REP, CAN, CANT).
 */
function prep(spec, tracked) {
   var node= {t: N_LEAF, x: spec, is: isMode, w: 1, i: matcher.i++, pure: !tracked}, opcode= 99, def, length= spec && sizeOf(spec), config, type= typeOf(spec),
      savedIs= isMode, savedPrefix= matcher.p, savedNear= matcher.q, savedOver= tempOver, i, value;
   use(2, 96, 1);
   if (type == T_ARR && !escaped(spec)) {
      def= entry(spec, expressions);
      opcode= def.i;
      if (opcode == X_EX) {
         value= macro(spec);
         if (value.k != X_VAL) {
            if (value.k == X_ACT || (value.k == X_REG) != !!rxMode) fail(INVALID, E_CONTEXT);
            enter();
            node= prep(value.b, tracked);
            depth--;
            return node;
         }
         if (rxMode) node.w= undefined;
      }
      else if (opcode < X_ALL || opcode > X_NEAR) {
         // references and functions are evaluated per element
         if (rxMode) node.w= undefined;
      }
      else if (opcode == X_ANY || opcode == X_ALL) {
         check(spec, def, 1);
         node.t= opcode == X_ANY? N_ANY : N_ALL;
         node.k= kids(spec, 1, tracked && opcode == X_ALL);
      }
      else if (opcode == X_WITH) {
         check(spec, def, 1);
         node.t= N_WITH;
         node.e= spec;
         for (i= 2; i < length; i+= 2) tempOver= {k: ("" + spec[i]), v: held(spec[i + 1]), u: tempOver};
         node.k= [prep(spec[1], tracked)];
         tempOver= savedOver;
      }
      else if (opcode == X_REP) {
         check(spec, def, 1);
         node.t= N_REP;
         node.e= spec;
         if (!(isDir(spec[1]) || isDir(spec[2]))) {
            value= repBounds(spec, 1);
            node.mn= value[0];
            node.mx= value[1];
         }
         else if (isNum(spec[2]) && spec[2] < -1) fail(INVALID, E_VALUE);
         if (length > 3 && !(isDir(spec[3]) && entry(spec[3], expressions).i == X_EXISTS && sizeOf(spec[3]) == 1)) {
            node.k= [prep(spec[3], 0)];
            node.run= !node.k[0].t && node.k[0].w == 1;
         }
      }
      else if (opcode > X_REP && opcode < X_SEQ) {
         check(spec, def, 1);
         node.t= opcode == X_START? N_START : opcode == X_END? N_END : opcode == X_CAN? N_CAN : N_CANT;
         if (opcode > X_END) node.k= [{t: N_SEQ, k: kids(spec, 1, 0), pure: 1}];
      }
      else if (opcode > X_CANT) {
         // SEQ, GROUP, LONG, SHORT, NEAR
         check(spec, def, 1);
         node.t= N_SEQ;
         // config is [name, prefix, near, long, exact]
         config= [];
         i= 1;
         if (opcode == X_LONG || opcode == X_SHORT) config[3]= opcode == X_LONG;
         else if (opcode == X_NEAR) {
            chk(spec[1], "i");
            config[2]= av(spec, 1, "i");
            i= 2;
         }
         else if (opcode == X_GROUP) {
            i= 2;
            config= opts(spec[1], groupSpec, 5);
            value= config[5];
            if (value === !!value) config[3]= value;
            else if (isStr(value) || isInt(value)) config[0]= value;
            else if (value !== undefined) fail(RUNTIME, E_OPTION);
            due(config);
         }
         if (config[4] !== undefined) isMode= config[4];
         if (config[0] !== undefined) {
            if (config[3] === undefined) config[3]= true;
            if (tracked) node.nm= matcher.p + config[0];
         }
         if (config[2] !== undefined) {
            if (matcher.q) fail(INVALID, E_CONTEXT);
            matcher.q= 1;
            if (tracked) {
               node.near= config[2] < 0? config[2] + matcher.n : config[2];
               matcher.K[0].push({X: node, m: 0});
            }
         }
         if (tracked && config[3] !== undefined) {
            node.lg= config[3];
            matcher.K[1].push({X: node, m: 1});
         }
         if (node.near !== undefined || node.lg !== undefined) {
            node.key= 1;
            matcher.K[2].push({X: node, m: 2});
         }
         if (config[1] !== undefined) matcher.p+= config[1];
         node.k= kids(spec, i, tracked);
         isMode= savedIs;
         matcher.p= savedPrefix;
         matcher.q= savedNear;
         if (opcode == X_NEAR) node= {t: N_SEQ, k: [wild(0, -1), node], pure: !tracked};
      }
      else check(spec, def);
   }
   if (!node.t) {
      if (rxMode && opcode == 99) {
         // literal in regex context
         if (type == T_STR) {
            node.x= config= codes(spec);
            node.w= sizeOf(config);
            node.lit= 1;
         }
         else if (isInt(spec) && spec >= 0) {
            node.x= [spec];
            node.lit= 1;
         }
         else fail(INVALID, E_CONTEXT);
      }
      else if (tracked && (type == T_OBJ || opcode == 99 && type == T_ARR || opcode == X_ARRAY || opcode == X_STR || opcode == X_IS || opcode == X_HAS)) {
         node.key= 1;
         matcher.K[3].push({X: node, m: 2});
      }
   }
   return node;
}

/* --- reachability --- */

/* Make element pos of the subject the current node. */
function seat(pos) {
   nodePath= {u: matcher.c, k: pos};
   nodeVal= matcher.a[pos];
}

/* Test a leaf at position pos with the element as the current node.  Returns
 * the number of elements consumed, or -1.
 */
function leafTest(leaf, pos) {
   var savedPath= nodePath, savedVal= nodeVal, savedIs= isMode, result, value, i, codeList, subject= matcher.a;
   if (leaf.lit) {
      codeList= leaf.x;
      for (i= 0; i < sizeOf(codeList); i++) if (subject[pos + i] !== codeList[i]) return -1;
      return sizeOf(codeList);
   }
   if (matcher.g && gone(subject, pos)) fail(RUNTIME, E_PATH);
   seat(pos);
   isMode= leaf.is;
   if (leaf.w === undefined) {
      // a computed value in regex context: a code point or a literal string
      value= val(leaf.x);
      result= -1;
      if (isStr(value)) {
         codeList= chars(value);
         for (i= 0; i < sizeOf(codeList) && subject[pos + i] === codeOf(codeList[i]); i++);
         if (i == sizeOf(codeList)) result= i;
      }
      else if (isNum(value)) {
         if (value === nodeVal) result= 1;
      }
      else fail(RUNTIME, E_CONTEXT);
   }
   else result= pos < matcher.n && match(leaf.x)? 1 : -1;
   nodePath= savedPath; nodeVal= savedVal; isMode= savedIs;
   return result;
}

function hit(leaf, pos) {
   var key= leaf.i * (matcher.n + 1) + pos, result= matcher.m[key], savedSink;
   if (result === undefined) {
      use(1);
      savedSink= sink;
      sink= 0;
      result= attempt(leafTest, leaf, pos);
      sink= savedSink;
      matcher.m[key]= result= result === false? -1 : result;
   }
   return result;
}

/* Map each string in the subject to the ascending list of its positions. */
function index() {
   var subject= matcher.a, length= matcher.n, map= matcher.ix= {}, pos, value, list;
   use(length, length * 16 + 32, 1);
   for (pos= 0; pos < length; pos++)
      if (typeof (value= subject[pos]) == "string") {
         list= get(map, value);
         if (!list) set(map, value, list= []);
         list.push(pos);
      }
   return map;
}

/* Without ends: every position node can end at when started somewhere in starts.
 * With ends: the positions in starts from which node can end somewhere in ends.
 */
function go(node, starts, ends) {
   var result= [], type= node.t, i, j, pos, reached, width, set;
   if (node.A) starts= inter(starts, node.A);
   use(sizeOf(starts) + 1);
   if (type == N_START || type == N_END) return inter(ends? inter(starts, ends) : starts, type == N_START? [0, 0] : [matcher.n, matcher.n]);
   if (type == N_ANY) {
      for (i= 0; i < sizeOf(node.k); i++) {
         set= go(node.k[i], starts, ends);
         for (j= 0; j < sizeOf(set); j+= 2) add(result, set[j], set[j + 1]);
      }
      return norm(result);
   }
   if (type == N_SEQ && node.L === undefined) return fold(node, starts, ends);
   if (type == N_LEAF) {
      width= node.w;
      if (!ends && isStr(node.x) && !rxMode && !matcher.g && sizeOf(starts) && starts[sizeOf(starts) - 1] - starts[0] > 16) {
         // a literal string over a wide span: look its positions up instead of testing each element
         set= get(matcher.ix || index(), node.x) || [];
         use(sizeOf(set) + 1);
         for (i= j= 0; i < sizeOf(set) && j < sizeOf(starts);) {
            pos= set[i];
            if (pos > starts[j + 1]) j+= 2;
            else {
               if (pos >= starts[j]) add(result, pos + 1, pos + 1);
               i++;
            }
         }
         return result;
      }
      if (ends && width !== undefined) {
         set= [];
         for (i= 0; i < sizeOf(ends); i+= 2) if (ends[i + 1] >= width) set.push(ends[i] < width? 0 : ends[i] - width, ends[i + 1] - width);
         starts= inter(starts, set);
      }
   }
   for (i= 0; i < sizeOf(starts); i+= 2)
      for (pos= starts[i]; pos <= starts[i + 1]; pos++) {
         if (type == N_LEAF) {
            reached= hit(node, pos);
            if (reached >= 0 && (!ends || width !== undefined || inter(ends, [pos + reached, pos + reached]).length)) add(result, ends? pos : pos + reached, ends? pos : pos + reached);
         }
         else {
            reached= one(node, pos);
            if (ends) {
               if (inter(reached, ends).length) add(result, pos, pos);
            }
            else for (j= 0; j < sizeOf(reached); j+= 2) add(result, reached[j], reached[j + 1]);
         }
      }
   return norm(result);
}

/* Run the children of a sequence over starts.  With ends, fold back to the starts
 * that reach them; with keep, return every intermediate trimmed set.
 */
function fold(node, starts, ends, keep) {
   var forward= [starts], count= sizeOf(node.k), i, trimmed;
   for (i= 0; i < count; i++) forward.push(go(node.k[i], forward[i]));
   if (!ends) return forward[count];
   trimmed= [];
   trimmed[count]= inter(forward[count], ends);
   for (i= count; i--;) trimmed[i]= go(node.k[i], forward[i], trimmed[i + 1]);
   return keep? trimmed : trimmed[0];
}

/* Bind a WITH's values for a start position, then call fn under them with fresh memo
 * tables.  Returns fn's result, or undefined when a binding fails.
 */
function inWith(node, start, fn, arg1, arg2, arg3) {
   var savedOver= tempOver, savedMemo= matcher.m, savedOnce= matcher.o, savedPath= nodePath, savedVal= nodeVal, result;
   seat(start);
   result= attempt(function() {
      bind(node.e, 2);
      return 1;
   });
   nodePath= savedPath; nodeVal= savedVal;
   if (result) {
      matcher.m= {};
      matcher.o= {};
      result= fn(arg1, arg2, arg3);
      matcher.m= savedMemo;
      matcher.o= savedOnce;
   }
   else result= undefined;
   tempOver= savedOver;
   return result;
}

/* Evaluate computed REP bounds with the element at start as the current node. */
function boundsAt(node, start) {
   var savedPath= nodePath, savedVal= nodeVal, result;
   seat(start);
   result= repBounds(node.e, 0);
   nodePath= savedPath; nodeVal= savedVal;
   return result;
}

/* Count of consecutive hits of a leaf from start, memoised per position. */
function runLen(leaf, start) {
   var length= matcher.n, base= -(leaf.i * (length + 1)) - 1, pos= start, count;
   while (pos < length && (count= matcher.o[base - pos]) === undefined && hit(leaf, pos) >= 0) pos++;
   if (count === undefined || pos == length) {
      count= 0;
      if (pos < length) matcher.o[base - pos]= 0;
   }
   while (pos > start) matcher.o[base - --pos]= ++count;
   return count;
}

/* Ends reachable by one of the nodes that must be run a start at a time. */
function one(node, start) {
   var type= node.t, key= node.i * (matcher.n + 1) + start, result, i, length= matcher.n, minimum, maximum, current, acc, fresh, next, found;
   if (node.pure && (result= matcher.o[key])) return result;
   use(1);
   if (type == N_SEQ) result= inter(fold(node, [start, start]), [start + node.L, start + node.L]);
   else if (type == N_ALL) {
      result= go(node.k[0], [start, start]);
      for (i= 1; sizeOf(result) && i < sizeOf(node.k); i++) result= inter(result, go(node.k[i], [start, start]));
   }
   else if (type == N_CAN || type == N_CANT) result= (go(node.k[0], [start, start]).length > 0) == (type == N_CAN)? [start, start] : [];
   else if (type == N_WITH) result= inWith(node, start, go, node.k[0], [start, start]) || [];
   else {
      // REP
      result= [];
      minimum= node.mn;
      maximum= node.mx;
      if (minimum === undefined) {
         found= attempt(boundsAt, node, start);
         if (found) {
            minimum= found[0];
            maximum= found[1];
         }
      }
      if (minimum === undefined);
      else if (!node.k) {
         if (start + minimum <= length) result= [start + minimum, maximum < 0 || start + maximum > length? length : start + maximum];
      }
      else if (node.run) {
         found= runLen(node.k[0], start);
         if (found >= minimum) result= [start + minimum, start + (maximum < 0 || maximum > found? found : maximum)];
      }
      else {
         current= [start, start];
         for (i= 0; ; i++) {
            if (i >= minimum) {
               fresh= minus(current, result);
               result= union(result, current);
               if (i > minimum) current= fresh;
            }
            if ((maximum >= 0 && i >= maximum) || !sizeOf(current)) break;
            use(1);
            next= go(node.k[0], current);
            if (i < minimum && sameSet(next, current)) {
               result= current;
               break;
            }
            current= next;
         }
      }
   }
   if (node.pure) matcher.o[key]= result;
   return result;
}

/* --- resolution --- */

/* Path of the subject from the node where the match began. */
function capPath() {
   var result= [], cell;
   for (cell= matcher.c; cell && cell !== capBase; cell= cell.u) result.unshift(cell.k);
   return result;
}

/* Record that a keyed node can span start..ends (ends a set) in a complete match; in
 * the final pass, emit its capture instead.
 */
function note(node, start, ends) {
   var savedSink;
   if (!matcher.f) node.rec.push(start, ends);
   else if (!node.done) {
      node.done= 1;
      use(1, 96, 2);
      if (!node.t) {
         savedSink= sink;
         sink= matcher.s;
         attempt(leafTest, node, start);
         sink= savedSink;
      }
      else if (node.nm !== undefined) matcher.s.push([node.nm, {path: capPath(), ofs: start, len: ends[0] - start, lim: ends[0]}]);
   }
}

/* Visit the tracked nodes below node using only the given starts and ends that
 * lie on complete matches.
 */
function trace(node, starts, ends) {
   var type= node.t, i, j, start, reach, set;
   if (node.A) starts= inter(starts, node.A);
   use(sizeOf(starts) + 1);
   if (!type) {
      if (node.key) {
         set= go(node, starts, ends);
         for (i= 0; i < sizeOf(set); i+= 2) for (start= set[i]; start <= set[i + 1]; start++) note(node, start, [start + 1, start + 1]);
      }
   }
   else if (type == N_SEQ && !node.key) traceKids(node, starts, ends);
   else if (type == N_SEQ || type == N_ALL || type == N_WITH)
      for (i= 0; i < sizeOf(starts); i+= 2)
         for (start= starts[i]; start <= starts[i + 1]; start++) {
            if (type == N_WITH) inWith(node, start, trace, node.k[0], [start, start], ends);
            else {
               reach= type == N_ALL? one(node, start) : fold(node, [start, start]);
               if (node.L !== undefined) reach= inter(reach, [start + node.L, start + node.L]);
               reach= inter(reach, ends);
               if (sizeOf(reach)) {
                  if (node.key) {
                     note(node, start, reach);
                     traceKids(node, [start, start], reach);
                  }
                  else for (j= 0; j < sizeOf(node.k); j++) trace(node.k[j], [start, start], reach);
               }
            }
         }
}

function traceKids(node, starts, ends) {
   var trimmed= fold(node, starts, ends, 1), i;
   for (i= 0; i < sizeOf(node.k); i++) trace(node.k[i], trimmed[i], trimmed[i + 1]);
}

/* Apply the preference keys in priority order, then emit the captures.
 * first, when given, is a key list that outranks the rest (regex root).
 */
function resolve(root, ends, first, mid) {
   var keyLists= matcher.K, all= (first || []).concat(keyLists[0], keyLists[1], mid || [], keyLists[2], keyLists[3]), i, j, kind, node, lowest, highest, metricLo, metricHi, records, endSet;
   function retrace() {
      for (j= 0; j < sizeOf(all); j++) all[j].X.rec= [];
      trace(root, matcher.S || [0, 0], ends);
   }
   for (j= 0; j < sizeOf(all); j++) all[j].X.A= all[j].X.L= undefined;
   retrace();
   for (i= 0; i < sizeOf(all); i++) {
      kind= all[i].m;
      node= all[i].X;
      records= node.rec;
      lowest= 1 / 0;
      highest= -lowest;
      for (j= 0; j < sizeOf(records); j+= 2) {
         endSet= records[j + 1];
         metricLo= metricHi= records[j];
         if (!kind) metricLo= metricHi= abs(metricLo - node.near);
         else if (kind == 1) {
            metricLo= endSet[0] - records[j];
            metricHi= endSet[sizeOf(endSet) - 1] - records[j];
            if (node.lg) {
               endSet= -metricLo;
               metricLo= -metricHi;
               metricHi= endSet;
            }
         }
         if (metricLo < lowest) lowest= metricLo;
         if (metricHi > highest) highest= metricHi;
      }
      if (lowest < highest) {
         if (!kind) {
            metricLo= [];
            if (lowest) add(metricLo, node.near - lowest, node.near - lowest);
            add(metricLo, node.near + lowest, node.near + lowest);
            node.A= inter(node.A || [0, matcher.n], metricLo);
         }
         else if (kind == 1) node.L= node.lg? -lowest : lowest;
         else node.A= [lowest, lowest];
         retrace();
      }
   }
   if (sink) {
      matcher.f= 1;
      matcher.s= sink;
      trace(root, matcher.S || [0, 0], ends);
      matcher.f= 0;
   }
}

/* A matcher record for a subject at the current node. */
function newMatcher(subject) {
   use(4, 256, 4);
   return {a: subject, n: sizeOf(subject), c: nodePath, m: {}, o: {}, i: 0, p: "", q: 0, K: [[], [], [], []], g: subject[META] && subject[META].d};
}

/* Compare the current array with plain data: every element in "is" mode,
 * a prefix in "has" mode.
 */
function litArray(data, value) {
   var savedPath= nodePath, i, result= isMode? sizeOf(value) == sizeOf(data) : sizeOf(value) >= sizeOf(data);
   use(sizeOf(data));
   enter();
   for (i= 0; result && i < sizeOf(data); i++) {
      nodePath= {u: savedPath, k: i};
      nodeVal= elem(value, i);
      result= match(data[i], 1);
   }
   nodePath= savedPath;
   nodeVal= value;
   depth--;
   return result;
}

/* Match the current node, an array or string value.
 * kind 0: spec is the element list of an escaped array.
 * kind 1: spec is plain data.
 * kind 2: spec is an ARRAY expression whose elements start at ofs.
 * kind 3: spec is the regex of a STR expression; value is a string.
 */
function arrayMatch(spec, value, kind, ofs) {
   var savedMatcher= matcher, savedRx= rxMode, root, rxRoot, ends, result, subject= value, i, length;
   if (kind == 1) return litArray(spec, value);
   enter();
   if (kind == 3) subject= codes(value);
   length= sizeOf(subject);
   matcher= newMatcher(subject);
   rxMode= kind == 3;
   root= {t: N_SEQ};
   if (kind == 3) {
      rxRoot= {t: N_SEQ, k: [prep(spec, 1)], key: 1, lg: true};
      root.k= [wild(0, -1), rxRoot];
   }
   else root.k= kind? [wild(ofs, ofs)].concat(kids(spec, 2, 1)) : kids(spec, 0, 1);
   ends= !kind && isMode? [length, length] : [0, length];
   result= inter(go(root, [0, 0]), ends).length > 0;
   if (result && sink && sizeOf(matcher.K[2]) + sizeOf(matcher.K[3]))
      resolve(root, ends, rxRoot && [{X: rxRoot, m: 2}], rxRoot && [{X: rxRoot, m: 1}]);
   matcher= savedMatcher;
   rxMode= savedRx;
   depth--;
   return result;
}



/* ---------------------------------------------------------------------------
 * Expressions
 */

/* Visit each element of an array as the current node.  When own is set the
 * array is the current node itself; otherwise it stands in a namespace of its
 * own.  fn(i) is called with the node positioned.
 */
function each(array, own, fn) {
   var savedNs= nodeNs, savedPath= nodePath, savedVal= nodeVal, i;
   use(sizeOf(array));
   if (!own) nodeNs= new Ns(array, K_NODE);
   for (i= 0; i < sizeOf(array); i++) {
      nodePath= {u: own? savedPath : null, k: i};
      nodeVal= elem(array, i);
      fn(i);
   }
   nodeNs= savedNs; nodePath= savedPath; nodeVal= savedVal;
}

/* Optional operand i, defaulting to the current node, which must exist. */
function operand(expr, index, argClass) {
   var value;
   if (sizeOf(expr) > index) return av(expr, index, argClass || "v");
   value= nodeVal;
   lastLit= 0;
   if (value === undefined || (argClass && !(typeOf(value) & masks[argClass]))) fail(RUNTIME, E_TYPE);
   return value;
}

function exec(expr) {
   var savedDir= currentDir, def, opcode, length= sizeOf(expr), result, i, value, temp, savedOver, savedNs, savedPath, savedVal, meta= 0, path= 0;
   currentDir= expr;
   def= entry(expr, expressions);
   opcode= def.i;
   enter();
   check(expr, def);
   use(1);
   if (opcode > X_NODE && opcode < X_CAPTURE) {
      if (opcode > X_WITH) fail(INVALID, E_CONTEXT);
      result= !!tryMatch(expr, 0);
   }
   else switch (opcode) {
   case X_EX:
      temp= macro(expr);
      if (temp.k == X_ACT || temp.k == X_REG) fail(INVALID, E_CONTEXT);
      if (temp.k == X_VAL) {
         // a value macro is transparent to refPath: whatever its body left there stands
         result= val(temp.b);
         path= refPath;
      }
      else result= !!tryMatch(temp.b, 0);
      break;
   case X_CAP:
   case X_TEMP:
   case X_STASH:
   case X_CONST:
   case X_NODE:
      result= fetch(path= pathOf(expr, opcode));
      meta= stepArray && getM(stepArray, stepKey) || 0;
      break;
   case X_CAPTURE:
      result= tryMatch(expr[1], 1);
      break;
   case X_DATA:
      result= expr[1];
      break;
   case X_LOCAL:
      savedOver= tempOver; savedNs= nodeNs; savedPath= nodePath; savedVal= nodeVal;
      bind(expr, 2);
      result= val(expr[1]);
      tempOver= savedOver; nodeNs= savedNs; nodePath= savedPath; nodeVal= savedVal;
      break;
   case X_ACT:
   case X_VAL:
      result= new Macro(opcode, expr[1]);
      break;
   case X_PAT:
   case X_REG:
      result= new Macro(opcode, length == 2? expr[1] : [X_SEQ].concat(expr.slice(1)));
      break;
   case X_NOT:
   case X_AND:
   case X_OR:
      for (i= 1, result= opcode == X_AND; i < length && result == (opcode == X_AND); i++) result= av(expr, i, "b");
      if (opcode == X_NOT) result= !result;
      break;
   case X_CASE:
      for (i= 1; i + 1 < length && !tryMatch(expr[i], 0); i+= 2);
      if (i + 1 < length) result= val(expr[i + 1]);
      else if (i < length) result= val(expr[i]);
      else fail(RUNTIME, E_FAIL);
      break;
   case X_FAIL:
      fail(RUNTIME, E_FAIL);
   case X_CURPROP:
      result= nodePath? nodePath.k : null;
      break;
   case X_LENGTH:
      value= operand(expr, 1, "t");
      result= isArr(value)? sizeOf(value) : strLen(value);
      break;
   case X_MAP:
   case X_FILTER:
      value= operand(expr, 2, "y");
      use(sizeOf(value), sizeOf(value) * 8 + 32, 1);
      result= [];
      temp= [];
      each(value, length < 3, function(i) {
         if (opcode == X_MAP) result[i]= val(expr[1]);
         else if (tryMatch(expr[1], 0)) {
            result.push(nodeVal);
            temp.push(i);
         }
      });
      if (value[META]) opcode == X_MAP? mapMeta(value, result) : pickMeta(value, result, temp);
      break;
   case X_REDUCE:
      result= val(expr[3]);
      value= operand(expr, 4, "y");
      savedOver= tempOver;
      each(value, length < 5, function() {
         tempOver= {k: ("" + expr[2]), v: result, u: savedOver};
         result= val(expr[1]);
      });
      tempOver= savedOver;
      break;
   default: // only X_CAPTURE..X_ROUND
      result= execMore(expr, opcode, length);
   }
   depth--;
   currentDir= savedDir;
   // only a reference leaves these for its caller
   refMeta= meta;
   refPath= path;
   return result;
}

/* ---------------------------------------------------------------------------
 * Function expressions
 */

/* Compare strings by code point.  UTF-16 order differs only between
 * surrogates and U+E000..U+FFFF, so those units are remapped.
 */
function strCmp(left, right) {
   var i= 0, common= sizeOf(left) < sizeOf(right)? sizeOf(left) : sizeOf(right), unitA, unitB;
   use(common / 8 + 1);
   while (i < common && left.charCodeAt(i) == right.charCodeAt(i)) i++;
   if (i == common) return sizeOf(left) - sizeOf(right);
   unitA= left.charCodeAt(i);
   unitB= right.charCodeAt(i);
   if (unitA > 0xD7FF) unitA+= unitA < 0xE000? 0x2000 : -0x800;
   if (unitB > 0xD7FF) unitB+= unitB < 0xE000? 0x2000 : -0x800;
   return unitA - unitB;
}

/* Three-way comparison of two values of the same comparable type. */
function cmp(left, right) {
   var type= typeOf(left), i, result;
   if (type != typeOf(right) || !(type & (T_BOOL | T_NUM | T_STR | T_ARR | T_DATE))) fail(RUNTIME, E_TYPE);
   if (type == T_STR) return strCmp(left, right);
   if (type == T_DATE) return dateCmp(left, right);
   if (type != T_ARR) return left < right? -1 : left > right? 1 : 0;
   use(sizeOf(left));
   for (i= 0; i < sizeOf(left) && i < sizeOf(right); i++)
      if ((result= cmp(elem(left, i), elem(right, i)))) return result;
   return sizeOf(left) - sizeOf(right);
}

/* Static agreement of argument types: the pre-evaluation types of expr[index..]
 * must share a member of mask.
 */
function agree(expr, index, mask) {
   for (; index < sizeOf(expr); index++) mask&= pre(expr[index]);
   if (!mask) fail(INVALID, E_TYPE);
}

/* A numeric result must be finite, and must not have underflowed to zero. */
function fin(result, nonzero) {
   if (!isFinite(result) || (nonzero && !result)) fail(RUNTIME, E_MATH);
   return result;
}

/* Resolve the [ofs, len, lim] options against a length.  Returns [ofs, lim].
 * An inconsistency between options which were all literal is INVALID_GRAFT,
 * unless the length was needed to interpret them.
 */
function span(config, length) {
   var ofs= config[0], len= config[1], lim= config[2], literal= !(config.d & 39);
   if (ofs === undefined && len === undefined && lim === undefined) fault(E_OPTION, literal);
   if (ofs < 0) {
      ofs+= length;
      literal= 0;
   }
   if (ofs !== undefined && len !== undefined && lim !== undefined) {
      if (ofs + len != lim) fault(E_VALUE, literal);
   }
   else if (ofs === undefined) {
      if (lim === undefined) lim= len;
      ofs= len === undefined? 0 : lim - len;
   }
   else if (lim === undefined) {
      if (len === undefined) literal= 0;
      lim= len === undefined? length : ofs + len;
   }
   if (ofs > lim || ofs < 0) fault(E_VALUE, literal);
   if (lim > length) fail(RUNTIME, E_VALUE);
   return [ofs, lim];
}

var spanSpec= "iofs ulen ulim ypath #base";

/* Take elements from..to of a string or array. */
function cut(value, from, to) {
   var result;
   if (isStr(value)) {
      if (!surrogate.test(value)) return value.substring(from, to);
      use(to - from, (to - from) * 4);
      return chars(value).slice(from, to).join("");
   }
   use(to - from, (to - from) * 8 + 32, 1);
   for (result= from; result < to; result++) elem(value, result);
   result= value.slice(from, to);
   if (value[META]) sliceMeta(value, result, from, to);
   return result;
}

/* SLICE and SPLICE.  expr[1] is the span configuration; both resolve the
 * same target: the base (the current node unless given), then the "path"
 * option below it, which must lead to an existing array or string.
 *
 * Reading (SLICE): expr[2], when present, overrides the "base" option.  The
 * base is an ordinary value, or a VAL macro which is expanded here.  Returns
 * the selected part.
 *
 * Writing (SPLICE, write set): a base must be a VAL macro whose expansion is
 * a NODE, STASH or TEMP reference, directly or through EX.  exec() leaves the
 * path of such a result in refPath, and that is the location written to.  A
 * base that leaves none is a failed value check, RUNTIME_ERROR, not a
 * validation failure.  expr[2..] are the
 * replacements, all evaluated before the target changes: one element each
 * for an array, strings to concatenate for a string.  An array is edited in
 * place with its SPLIT metadata; a string is stored back as a new value,
 * which leaves the metadata of the element holding it alone.
 */
function slice(expr, write) {
   var config= opts(expr[1], spanSpec, 0, [0, 5]), alias= config[5], value= nodeVal, ns= nodeNs,
      keyList= write && cellKeys(nodePath), base, part, type, length, from, to, i, list= [], items= [];
   // the second tuple element is a length, or when negative a limit counted from the end
   if (alias < 0) config.d= -1;
   else if (alias >= 0) config[1]= alias;
   // literal options are checked against each other before anything else is evaluated
   if (!(config.d & 39 || config[0] < 0)) span(config, 1 / 0);
   due(config);
   base= !write && sizeOf(expr) > 2? av(expr, 2, "#") : config[4];
   if (base !== undefined) {
      refPath= 0;
      value= base instanceof Macro? val(base.b) : base;
      if (write) {
         part= refPath;
         if (!part || part.i == X_CAP || part.i == X_CONST) fail(RUNTIME, E_ROOT);
         if (part.i == X_NODE) keyList= keyList.concat(part.k);
         else {
            ns= nsOf(part.i);
            keyList= part.k;
         }
      }
   }
   if ((part= config[3]) !== undefined) {
      value= walk(value, part);
      keyList= write && keyList.concat(part);
   }
   if (value === undefined) fail(RUNTIME, E_PATH);
   type= typeOf(value);
   if (!(type & (T_STR | T_ARR))) fail(RUNTIME, E_TYPE);
   length= type == T_STR? strLen(value) : sizeOf(value);
   if (alias < 0) config[2]= alias + length;
   part= span(config, length);
   from= part[0];
   to= part[1];
   if (!write) return cut(value, from, to);
   for (i= 2; i < sizeOf(expr); i++) {
      part= val(expr[i]);
      list.push(refMeta);
      // Text must already be a string (a date is not converted).  An element is stored by
      // deep copy; ns.k is 0 for the input tree, where dates are exported and macros refused.
      items.push(type != T_STR? copy(part, !ns.k) : isStr(part)? part : fail(RUNTIME, E_TYPE));
   }
   if (write) keyList= real(ns, keyList);
   if (type == T_STR) {
      part= cut(value, 0, from) + items.join("") + cut(value, to, length);
      use(sizeOf(part) / 8 + 1, sizeOf(part) * 2);
      put(ns, keyList, part, true);
   }
   else {
      // the array itself, cloned if it was shared: the container of a selector below it
      value= put(ns, keyList.concat([0]), 0, 0, 1);
      use(length + sizeOf(items), sizeOf(items) * 8);
      part= metas(value);
      list= part.slice(0, from).concat(list, part.slice(to));
      part= value[META] && value[META].o;
      value.splice.apply(value, [from, to - from].concat(items));
      setMetas(value, list, part);
      // the layout changed, so per-index ownership records no longer apply
      part= ownAt(ns, keyList);
      if (part && part !== true) {
         part.a= false;
         part.c= {};
      }
   }
   sync();
}

/* Decide membership of a code point in the set described by a CHARS
 * expression.  Items are processed in order; the last one covering it wins.
 */
function charSet(expr, code) {
   var i, length= sizeOf(expr), include= true, result= expr[1] === false, item, type, lo, hi, value, j;
   use(length);
   function single(item) {
      var type= typeOf(item);
      return type == T_NULL? 0x10FFFF : type == T_NUM? item : type == T_STR && strLen(item) == 1? codeOf(item) : -1;
   }
   for (i= 1; i < length; i++) {
      item= expr[i];
      type= typeOf(item);
      if (type == T_BOOL) include= item;
      else if (isDir(item)) {
         value= val(item);
         if (isStr(value)) {
            value= chars(value);
            for (j= 0; j < sizeOf(value); j++) if (codeOf(value[j]) === code) result= include;
         }
         else if (value instanceof Macro && value.k == X_REG && isDir(value.b) && entry(value.b, expressions).i == X_CHARS) {
            if (charSet(value.b, code)) result= include;
         }
         else fail(RUNTIME, E_CONTEXT);
      }
      else if (type == T_STR && strLen(item) != 1) {
         value= chars(item);
         for (j= 0; j < sizeOf(value); j++) if (codeOf(value[j]) === code) result= include;
      }
      else {
         if (!(type & (T_STR | T_NULL)) && !(isInt(item) && item >= 0 && item <= 0x10FFFF)) fail(INVALID, E_CONTEXT);
         lo= hi= single(item);
         if (i + 1 < length && !isDir(expr[i + 1]) && typeOf(expr[i + 1]) != T_BOOL && (hi= single(expr[i + 1])) >= 0
               && (isInt(expr[i + 1])? expr[i + 1] <= 0x10FFFF : 1)) {
            i++;
            if (hi < lo) fail(INVALID, E_VALUE);
         }
         else hi= lo;
         if (code >= lo && code <= hi) result= include;
      }
   }
   return result;
}

function inChars(expr, value) {
   var code= isStr(value)? (strLen(value) == 1? codeOf(value) : -2) : isInt(value)? value : -2;
   return charSet(expr, code) && code >= 0;
}

function execMore(expr, opcode, length) {
   var result, value, temp, i, type, keyList, left, right;
   // Operands that a whole group of directives takes the same way are
   // evaluated here, in argument order, and the handlers use the values.
   // The casts and PROPS/PROPV: one operand, defaulting to the current node.
   if (opcode < X_MKOBJ) value= operand(expr, 1, opcode > X_LENGTH && "o");
   // SUB..LOG: two numbers, the second defaulting to the current node; temp
   // says whether the first was literal.  LOG rejects its base before the
   // other operand is evaluated.
   if (opcode > X_MUL && opcode < X_ROUND) {
      left= av(expr, 1, "n");
      temp= lastLit;
      if (opcode == X_LOG && (left <= 0 || left == 1)) fault(E_MATH);
      right= operand(expr, 2, "n");
   }
   switch (opcode) {
   case X_CASTBOOL:
      result= value === true || value === 1 || value === "true"? true : value === false || value === 0 || value === "false"? false
         : fault(E_TYPE);
      break;
   case X_CASTNUM:
      if (isStr(value)) {
         if (!numberSyntax.test(value)) fault(E_TYPE);
         use(sizeOf(value));
         result= fin(+value, /[1-9]/.test(value.replace(/[eE].*/, "")));
      }
      else if (isNum(value)) result= value;
      else fault(E_TYPE);
      break;
   case X_CASTSTR:
      type= typeOf(value);
      result= type == T_STR? value : type == T_BOOL? ("" + value) : type == T_NUM? numStr(value) : type == T_DATE? dateStr(value)
         : fault(E_TYPE);
      break;
   case X_CASTDATE:
      result= castDate(value);
      break;
   case X_PROPS:
   case X_PROPV:
      keyList= keys(value);
      use(sizeOf(keyList) * 4, sizeOf(keyList) * 24 + 32, sizeOf(keyList) + 1);
      keyList.sort(strCmp);
      result= keyList;
      if (opcode == X_PROPV) for (result= [], i= 0; i < sizeOf(keyList); i++) result.push([keyList[i], get(value, keyList[i])]);
      break;
   case X_MKOBJ:
      value= av(expr, 1, "w");
      result= {};
      if (value) {
         use(sizeOf(value), sizeOf(value) * 16 + 32, 1);
         for (i= 0; i < sizeOf(value); i++) {
            temp= elem(value, i);
            if (temp !== null) {
               if (!isArr(temp) || sizeOf(temp) != 2 || !isStr(temp[0])) fail(RUNTIME, E_TYPE);
               set(result, temp[0], temp[1]);
            }
         }
      }
      for (i= 2; i < length; i+= 2) {
         temp= av(expr, i, "s");
         set(result, temp, val(expr[i + 1]));
      }
      break;
   case X_SLICE:
      result= slice(expr);
      break;
   case X_CONCAT:
      agree(expr, 1, T_STR | T_ARR);
      temp= [];
      for (i= 1; i < length; i++) {
         value= av(expr, i, "t");
         if (i > 1 && typeOf(value) != type) fail(RUNTIME, E_TYPE);
         type= typeOf(value);
         temp.push(value);
      }
      if (type == T_STR) {
         result= temp.join("");
         use(sizeOf(result) / 8 + length, sizeOf(result) * 2);
      }
      else result= concatArrays(temp);
      break;
   case X_SPLIT:
      result= split(expr);
      break;
   case X_JOIN:
      result= join(splitSpec(expr[1]), operand(expr, 2, "y"));
      break;
   case X_LESS:
   case X_LESSEQ:
      agree(expr, 1, T_BOOL | T_NUM | T_STR | T_ARR | T_DATE);
      left= length > 2? av(expr, 1, "v") : operand(expr, 9);
      right= av(expr, length - 1, "v");
      result= cmp(left, right);
      result= opcode == X_LESS? result < 0 : result <= 0;
      break;
   case X_ADD:
   case X_MUL:
      if (length == 2) {
         chk(expr[1], "y");
         temp= av(expr, 1, "y");
      }
      else {
         for (i= 1; i < length; i++) chk(expr[i], "z");
         for (temp= [], i= 1; i < length; i++) temp.push(av(expr, i, "z"));
      }
      use(sizeOf(temp));
      result= opcode == X_ADD? 0 : 1;
      type= 1;
      for (i= 0; i < sizeOf(temp); i++) {
         value= elem(temp, i);
         if (value !== null) {
            if (!isNum(value)) fail(RUNTIME, E_TYPE);
            if (!value) type= 0;
            result= fin(opcode == X_ADD? result + value : result * value, opcode == X_MUL && type);
         }
      }
      break;
   case X_SUB:
      result= fin(left - right);
      break;
   case X_DIV:
   case X_MOD:
      if (!right) fail(RUNTIME, E_MATH);
      result= opcode == X_DIV? fin(left / right, left) : fin(left - right * floor(left / right));
      if (opcode == X_MOD && result && (result < 0) != (right < 0)) result+= right;
      if (opcode == X_MOD && abs(result) >= abs(right)) result= 0;
      break;
   case X_POW:
      if (left < 0) fault(E_MATH, temp);
      if (!left && right < 0) fault(E_MATH, temp && lastLit);
      if (isInt(left) && isInt(right) && right >= 0) {
         // exact while the product stays within 2^53
         use(right > 64? 64 : right);
         for (result= 1, i= 0; i < right && result <= 9007199254740992 && (left > 1 || !i); i++) result*= left;
         if (result > 9007199254740992 || i < right && left > 1) result= Math.pow(left, right);
         else if (i < right) result= left? 1 : 0;
      }
      else result= Math.pow(left, right);
      result= fin(result, left);
      break;
   case X_LOG:
      if (right <= 0) fault(E_MATH);
      result= Math.log(right) / Math.log(left);
      temp= Math.round(result);
      if (Math.pow(left, temp) == right) result= temp;
      result= fin(result);
      break;
   default: // only X_ROUND
      result= round(expr);
   }
   return result;
}
/* ---------------------------------------------------------------------------
 * Decimal arithmetic on digit strings, for ROUND and CASTSTR.
 */
var numberSyntax= /^([+-]?)(0|[1-9]\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

/* Parse decimal text into sign n, digits d without leading zeros ("" for
 * zero), x = decimal position of the last digit, and p = the position of the
 * last significant digit (trailing zeros of a plain integer do not count).
 */
function dec(text) {
   var parts= numberSyntax.exec(text), digits, exponent, precision, zeroCount;
   if (!parts) return;
   use(sizeOf(text));
   digits= parts[2] + (parts[3] || "");
   exponent= (parts[4]? +parts[4] : 0) - (parts[3] || "").length;
   precision= exponent;
   if (parts[3] === undefined && !parts[4]) {
      zeroCount= /0*$/.exec(digits)[0].length;
      precision= zeroCount == sizeOf(digits)? 0 : zeroCount;
   }
   digits= digits.replace(/^0+/, "");
   if (!isFinite(exponent)) fail(RUNTIME, E_MATH);
   return {n: parts[1] == "-", d: digits, x: exponent, p: precision};
}

/* A string of n zeros, charged before it is built. */
function zeros(count) {
   var result= "", chunk= "0";
   use(count / 64 + 1, count * 2);
   for (; count > 0; count= floor(count / 2), chunk+= chunk) if (count % 2) result+= chunk;
   return result;
}

/* Digits of an integer-valued number without exponent notation. */
function numStr(value) {
   var text= ("" + value), parsed;
   if (!/e/.test(text) || !isInt(value)) return text;
   parsed= dec(text);
   return (parsed.n? "-" : "") + parsed.d + zeros(parsed.x);
}

var roundModes= ["DOWN", "HALF_UP", "HALF_EVEN", "CEILING", "FLOOR", "UP"], roundAs= ["NUM", "INT", "STR", "SIG"];
var roundSpec= "jmode iat ishift jas";

function round(expr) {
   var options= sizeOf(expr) > 1? opts(expr[1], roundSpec, 2) : [], value, parsed, mode, at= options[1] || 0, as, i, count, digits, exponent, position, first, rest, kept, roundUp, result, literal, isString;
   function pick(index, list, dflt) {
      var option= options[index], j;
      if (option === undefined) return dflt;
      for (j= sizeOf(list); j-- && option !== j && option !== list[j];);
      if (j < 0) fault(E_VALUE, !(options.d & 1 << index));
      return j;
   }
   mode= pick(0, roundModes, 1);
   as= pick(3, roundAs, -1);
   due(options);
   value= operand(expr, 2, "g");
   literal= lastLit;
   isString= isStr(value);
   if (as < 0) as= isString? 2 : 0;
   parsed= dec(isString? value : ("" + value));
   if (!parsed) fault(E_TYPE, literal);
   digits= parsed.d;
   exponent= parsed.x + (options[2] || 0);
   position= -at;
   use(sizeOf(digits));
   if (exponent < position) {
      // drop the digits below the rounding position and decide whether to round up
      count= position - exponent;
      i= sizeOf(digits) - count;
      kept= i > 0? digits.substring(0, i) : "";
      first= i >= 0? +digits.charAt(i) : 0;
      rest= i >= 0? /[1-9]/.test(digits.substring(i + 1)) : digits != "";
      roundUp= mode == 0? 0 : mode == 5? first || rest : mode == 3? !parsed.n && (first || rest) : mode == 4? parsed.n && (first || rest)
         : first > 5 || (first == 5 && (mode == 1 || rest || (kept && +kept.charAt(sizeOf(kept) - 1) % 2)));
      if (roundUp) {
         for (i= sizeOf(kept); i-- && kept.charAt(i) == "9";);
         kept= i < 0? "1" + zeros(sizeOf(kept)) : kept.substring(0, i) + (+kept.charAt(i) + 1) + zeros(sizeOf(kept) - 1 - i);
      }
      digits= kept;
      exponent= position;
   }
   // the precision of the result: the coarser of the input's and the rounding position
   count= parsed.p + (options[2] || 0);
   if (count < position) count= position;
   result= parsed.n? "-" : "";
   if (as < 2) {
      // drop trailing zeros so the exponent stays small
      i= /0*$/.exec(digits)[0].length;
      value= +(result + (digits.substring(0, sizeOf(digits) - i) || "0") + "e" + (exponent + i));
      if (!isFinite(value) || (!value && digits)) fail(RUNTIME, E_MATH);
      if (as && (!isInt(value) || abs(value) > 9007199254740992 || (exponent + i < 0 && digits))) fail(RUNTIME, E_MATH);
      return value;
   }
   if (as == 2) {
      if (!digits) {
         digits= "0";
         exponent= 0;
         if (!isString) result= "";
      }
      if (at > 0) {
         // exactly "at" digits after the point
         digits+= zeros(exponent + at);
         if (sizeOf(digits) <= at) digits= zeros(at + 1 - sizeOf(digits)) + digits;
         return result + digits.substring(0, sizeOf(digits) - at) + "." + digits.substring(sizeOf(digits) - at);
      }
      return result + digits + zeros(exponent);
   }
   // SIG: keep digits down to the precision position (count)
   if (exponent > count) {
      digits= digits? digits + zeros(exponent - count) : digits;
      exponent= count;
   }
   else if (exponent < count) {
      // rounding was coarser than needed only when nothing was dropped; trim to that position
      digits= digits.substring(0, sizeOf(digits) - (count - exponent));
      exponent= count;
   }
   if (!digits) digits= "0";
   if (exponent < 0) {
      if (sizeOf(digits) <= -exponent) digits= zeros(1 - exponent - sizeOf(digits)) + digits;
      return result + digits.substring(0, sizeOf(digits) + exponent) + "." + digits.substring(sizeOf(digits) + exponent);
   }
   if (!exponent && (digits == "0" || digits.charAt(sizeOf(digits) - 1) != "0")) return result + digits;
   return result + digits.charAt(0) + (sizeOf(digits) > 1? "." + digits.substring(1) : "") + "e" + (exponent + sizeOf(digits) - 1);
}
/* ---------------------------------------------------------------------------
 * Dates
 *
 * A DateV holds n fields (3 = date, 6 = datetime, 7 = timestamp) in p:
 * year, month, day, hour, minute, second, tz_offset in minutes.  The eighth
 * name is not stored: unix_seconds is computed from a timestamp when read,
 * and is an alternative way to give CASTDATE an instant.
 */
var dateFields= ["year", "month", "day", "hour", "minute", "second", "tz_offset", "unix_seconds"];
var datePattern= /^(\d{4,})(-?)(\d\d)(-?)(\d\d)(?:[T ](\d\d)(:?)(\d\d)(:?)(\d\d)(?:[.,](\d+))?(?:(Z)|([+\-\u2212])(\d\d)(?::?(\d\d))?)?)?$/;

function DateV(parts, count) {
   special= 1;
   use(1, 96, 2);
   this.p= parts;
   this.n= count;
}

function monthDays(year, month) {
   return month == 2? (year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)? 29 : 28) : 30 + (month + (month > 7)) % 2;
}

/* Days since the civil epoch, valid for any Gregorian year. */
function dayNumber(year, month, day) {
   var era, yoe;
   if (month < 3) year--;
   era= floor(year / 400);
   yoe= year - era * 400;
   return era * 146097 + yoe * 365 + floor(yoe / 4) - floor(yoe / 100)
      + floor((153 * (month + (month > 2? -3 : 9)) + 2) / 5) + day - 1;
}

/* Minutes from the Unix epoch to the start of a timestamp's minute. */
function epochMinutes(parts) {
   // 719468 is dayNumber(1970, 1, 1)
   return (dayNumber(parts[0], parts[1], parts[2]) - 719468) * 1440 + parts[3] * 60 + parts[4] - parts[6];
}

/* Decimal places left to a number of this size within 15 significant digits. */
function places(value) {
   return Math.max(0, 15 - sizeOf(("" + abs(value))));
}

/* A timestamp from seconds since the Unix epoch, shown at the given offset.
 * The count is first rounded to 15 significant digits, and the seconds field
 * to the decimal places that leaves, so that 1700000005.1 gives 5.1 and not
 * the binary residue of the subtraction.  The host Date does the calendar
 * arithmetic on whole seconds; anything it cannot represent, and any year
 * makeDate refuses, fails there.
 */
function unixDate(seconds, offset, literal) {
   var whole, date;
   if (!isNum(seconds)) fault(E_DATE, literal);
   seconds= +seconds.toPrecision(15);
   whole= floor(seconds);
   date= new Date((whole + offset * 60) * 1000);
   return makeDate([date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(),
      +(date.getUTCSeconds() + seconds - whole).toFixed(places(whole)), offset], 7, literal);
}

/* Validate fields and build the value; literal decides the error code. */
function makeDate(parts, count, literal) {
   var i;
   for (i= 0; i < count; i++) if (!(i == 5? isNum(parts[i]) && isFinite(parts[i]) : isInt(parts[i]))) fault(E_DATE, literal);
   if (parts[0] < 1583 || parts[1] < 1 || parts[1] > 12 || parts[2] < 1 || parts[2] > monthDays(parts[0], parts[1])
         || (count > 3 && (parts[3] < 0 || parts[3] > 23 || parts[4] < 0 || parts[4] > 59 || parts[5] < 0 || parts[5] >= 61))
         || (count > 6 && abs(parts[6]) >= 1440))
      fault(E_DATE, literal);
   return new DateV(parts, count);
}

function castDate(value) {
   var type= typeOf(value), literal= lastLit, found, parts, count= 3, i, keyList, calendar;
   if (value instanceof DateV) return value;
   // a host Date is a timestamp in UTC
   if (type == T_DATE) return unixDate(Date.prototype.getTime.call(value) / 1000, 0, literal);
   if (type == T_STR) {
      use(sizeOf(value));
      found= datePattern.exec(value);
      // separators may be dropped only with a four-digit year, and consistently
      if (!found || (sizeOf(found[1]) > 4 && !found[2]) || found[2] != found[4] || (found[6] && found[7] != found[9])) fault(E_DATE, literal);
      parts= [+found[1], +found[3], +found[5]];
      if (found[6]) {
         count= 6;
         parts.push(+found[6], +found[8], +(found[10] + "." + (found[11] || "0")));
         if (found[12] || found[13]) {
            count= 7;
            i= found[13]? (+found[14] * 60 + +(found[15] || 0)) * (found[13] == "+"? 1 : -1) : 0;
            if (found[13] && (+found[15] > 59 || (found[13] != "+" && !i))) fault(E_DATE, literal);
            parts.push(i);
         }
      }
      return makeDate(parts, count, literal);
   }
   if (type == T_OBJ) {
      keyList= keys(value);
      parts= [undefined, 1, 1, 0, 0, 0, 0];
      for (found= 0; found < sizeOf(keyList); found++) {
         for (i= 8; i-- && dateFields[i] != keyList[found];);
         if (i < 0) fault(E_OPTION, literal);
         parts[i]= get(value, keyList[found]);
         if (i > 5) count= 7;
         else {
            calendar= 1;
            if (i > 2 && count < 6) count= 6;
         }
      }
      // unix_seconds stands alone, apart from tz_offset
      if (sizeOf(parts) > 7) return calendar? fault(E_OPTION, literal) : unixDate(parts[7], parts[6], literal);
      return makeDate(parts, count, literal);
   }
   fault(E_DATE, literal);
}

function isDate(value) {
   return value !== undefined && !!attempt(function() {
      lastLit= 0;
      return castDate(value);
   });
}

function pad(value, width) {
   value= ("" + value);
   return sizeOf(value) < width? zeros(width - sizeOf(value)) + value : value;
}

function dateStr(value) {
   var parts, result, seconds, zone;
   value= castDate(value);
   parts= value.p;
   result= pad(parts[0], 4) + "-" + pad(parts[1], 2) + "-" + pad(parts[2], 2);
   if (value.n > 3) {
      seconds= ("" + parts[5]);
      if (/e/.test(seconds)) seconds= parts[5].toFixed(20).replace(/0+$/, "");
      result+= (value.n > 6? "T" : " ") + pad(parts[3], 2) + ":" + pad(parts[4], 2) + ":" + (parts[5] < 10? "0" : "") + seconds;
   }
   if (value.n > 6) {
      zone= abs(parts[6]);
      result+= zone? (parts[6] < 0? "-" : "+") + pad(floor(zone / 60), 2) + ":" + pad(zone % 60, 2) : "Z";
   }
   return result;
}

/* The form a date takes when it is written into the data.  A host Date is
 * copied.  A DateV becomes its CASTSTR string unless the caller of apply()
 * asked otherwise with outputDate: true turns timestamps into host Dates
 * (the offset and digits beyond milliseconds are lost, and a leap second
 * runs into the next minute); a function receives the kind, the string and
 * the fields, and whatever it returns is stored as it is.
 */
function exportDate(value) {
   var parts, count, i, info;
   if (!(value instanceof DateV)) return new Date(Date.prototype.getTime.call(value));
   parts= value.p;
   count= value.n;
   if (typeof dateOut == "function") {
      info= {type: count > 6? "timestamp" : count > 3? "datetime" : "date", string: dateStr(value)};
      for (i= 0; i < count; i++) info[dateFields[i]]= parts[i];
      if (count > 6) info[dateFields[7]]= dateField(value, dateFields[7]);
      // undefined would mean "delete" to the caller of copy
      return (info= dateOut(info)) === undefined? fail(RUNTIME, E_DATE) : info;
   }
   if (!dateOut || count < 7) return dateStr(value);
   info= new Date(epochMinutes(parts) * 60000 + Math.round(parts[5] * 1000));
   return isFinite(info.getTime())? info : fail(RUNTIME, E_DATE);
}

function dateField(value, key) {
   var i;
   value= castDate(value);
   // within a leap second, unix_seconds is the start of the next minute; the
   // sum is rounded like unixDate's, as it cancels digits before the epoch
   if (key == dateFields[7])
      return value.n > 6? +((i= epochMinutes(value.p) * 60) + Math.min(value.p[5], 60)).toFixed(places(i)) : undefined;
   for (i= value.n; i-- && dateFields[i] != key;);
   return i < 0? undefined : value.p[i];
}

/* Compare two dates.  With eq set, values of different kinds are simply
 * unequal; otherwise comparing them is an error.
 */
function dateCmp(left, right, eq) {
   var i, minutesA, minutesB, partsA, partsB;
   left= castDate(left);
   right= castDate(right);
   if (left.n != right.n) return eq? 1 : fail(RUNTIME, E_DATE);
   partsA= left.p;
   partsB= right.p;
   if (left.n > 6) {
      // compare instants: whole minutes first, then seconds
      minutesA= epochMinutes(partsA);
      minutesB= epochMinutes(partsB);
      return minutesA != minutesB? minutesA - minutesB : partsA[5] - partsB[5];
   }
   for (i= 0; i < left.n; i++) if (partsA[i] != partsB[i]) return partsA[i] - partsB[i];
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

function getM(array, index) {
   var meta= array[META];
   return meta && meta.o? {o: meta.o, s: meta.s? meta.s[index] : undefined, l: meta.l? meta.l[index] : undefined, r: meta.r? meta.r[index] : undefined} : 0;
}

function metas(array) {
   var result= [], i;
   for (i= 0; i < sizeOf(array); i++) result[i]= getM(array, i);
   return result;
}

/* Give array a the element metas in list.  Entries that are missing, or from
 * another origin than the array's, receive "adjacent element metadata".  The
 * origin is the one given, else that of the first entry that has one.
 */
function setMetas(array, list, origin) {
   var length= sizeOf(array), record= array[META], first= 0, i, item, seps, ltrims, rtrims, temp;
   for (i= 0; i < length && !first; i++) {
      item= list[i];
      if (item && (!origin || item.o == origin)) first= item;
   }
   if (!first || !length) {
      if (record) {
         delete record.o; delete record.s; delete record.l; delete record.r;
         if (!hasKeys(record)) delete array[META];
      }
      return;
   }
   use(length, length * 24 + 64, 4);
   record= meta(array);
   record.o= origin= first.o;
   seps= first.s !== undefined && [];
   ltrims= first.l !== undefined && [];
   rtrims= first.r !== undefined && [];
   for (i= 0; i < length; i++) {
      item= list[i];
      if (!item || item.o != origin) item= 0;
      if (seps) seps[i]= item? item.s : i? seps[i - 1] : undefined;
      if (ltrims) ltrims[i]= item? item.l : i? ltrims[i - 1] : "";
      if (rtrims) rtrims[i]= item? item.r : "";
   }
   if (seps) {
      // leading insertions take the separator of the first original after them
      for (i= 0; i < length && seps[i] === undefined; i++);
      temp= i < length? seps[i] : null;
      while (i--) seps[i]= temp;
      record.s= seps;
   }
   else delete record.s;
   if (ltrims) record.l= ltrims; else delete record.l;
   if (rtrims) record.r= rtrims; else delete record.r;
}

/* Copy of a metadata record for a copied array: SPLIT fields only. */
function cloneMeta(meta) {
   var result= {};
   if (!meta.o) return undefined;
   use(1, 64, 4);
   result.o= meta.o;
   if (meta.s) result.s= meta.s.slice(0);
   if (meta.l) result.l= meta.l.slice(0);
   if (meta.r) result.r= meta.r.slice(0);
   return result;
}

/* Element meta item (or none) belongs to the element just appended to array. */
function appendMeta(array, item) {
   var list;
   if (!item && !(array[META] && array[META].o)) return;
   list= metas(array);
   list[sizeOf(array) - 1]= item;
   setMetas(array, list, array[META] && array[META].o);
}

function sliceMeta(source, target, from, to) {
   setMetas(target, metas(source).slice(from, to));
}

function mapMeta(source, target) {
   var copied= cloneMeta(source[META]);
   if (copied) target[META]= copied;
}

function pickMeta(source, target, idx) {
   var list= [], i;
   for (i= 0; i < sizeOf(idx); i++) list.push(getM(source, idx[i]));
   setMetas(target, list);
}

function concatArrays(arrays) {
   var result= [], list= [], i, j, array, anyMeta= 0;
   for (i= 0; i < sizeOf(arrays); i++) {
      array= arrays[i];
      use(sizeOf(array), sizeOf(array) * 8);
      for (j= 0; j < sizeOf(array); j++) {
         result.push(elem(array, j));
         list.push(getM(array, j));
      }
      if (array[META] && array[META].o) anyMeta= 1;
   }
   use(1, 32, 1);
   if (anyMeta) setMetas(result, list);
   return result;
}

/* ---------------------------------------------------------------------------
 * SPLIT, JOIN, ATSPLIT
 */
var splitOpts= "?sep helement sdefault skeep ?ltrim ?rtrim ?trim bdiscard";

/* Evaluate a split specification into the list of its options, in the order
 * of splitOpts: [sep, element, default, keep, ltrim, rtrim, trim, discard].
 */
function splitSpec(src) {
   var config= opts(src, splitOpts, 0), literal= config.d >= 0, value= config[6];
   if (config[3] !== undefined && !/^[<>@]$/.test(config[3])) fault(E_OPTION, !(config.d & 8));
   if (value !== undefined && (config[4] !== undefined || config[5] !== undefined)) fault(E_OPTION, literal);
   due(config);
   if (config[0] === undefined) fault(E_OPTION, literal);
   // "trim" stands for both sides; slot 8 says whether the options were literal
   if (value !== undefined) config[4]= config[5]= value;
   config[8]= literal;
   return config;
}

function codes(str) {
   var list= chars(str), i;
   for (i= 0; i < sizeOf(list); i++) list[i]= codeOf(list[i]);
   return list;
}

/* Prepare a regex macro over the code array subject.  The context is installed as
 * AM by the caller before using it.
 */
function rxOpen(macroObj, subject) {
   var savedMatcher= matcher, ctx;
   matcher= ctx= newMatcher(subject);
   ctx.R= {t: N_SEQ, k: [prep(macroObj.b, 1)], key: 1, lg: true};
   matcher= savedMatcher;
   return ctx;
}

/* End of the preferred (longest) match of ctx anchored at start and ending at
 * lo or later, or -1.
 */
function rxEnd(ctx, start, lo) {
   var savedMatcher= matcher, root= ctx.R, ends, result= -1;
   matcher= ctx;
   ends= inter(go(root, [start, start]), [lo, ctx.n]);
   if (sizeOf(ends)) {
      result= ends[sizeOf(ends) - 1];
      if (sizeOf(ctx.K[0]) + sizeOf(ctx.K[1])) {
         ctx.S= [start, start];
         resolve(root, ends, 0, [{X: root, m: 1}]);
         result= root.L !== undefined? start + root.L : root.rec[1][0];
      }
   }
   matcher= savedMatcher;
   return result;
}

function litAt(subject, pos, codeList) {
   var i;
   if (pos < 0 || pos + sizeOf(codeList) > sizeOf(subject)) return false;
   for (i= 0; i < sizeOf(codeList); i++) if (subject[pos + i] !== codeList[i]) return false;
   return true;
}

function doSplit(config, str) {
   var charList= chars(str), length= sizeOf(charList), subject= [], i, out= [], seps= [], ltrims= [], rtrims= [], pos= 0, start, end, j, candidates, found,
      savedMatcher= matcher, savedRx= rxMode, keep= config[3], sepCodes, ctxS, ctxE, prefix= "", record,
      storeS= !keep && !isStr(config[0]), storeT= (config[4] !== undefined || config[5] !== undefined) && !config[7];
   function emit(from, to, sepFrom, sepTo) {
      var codeList= subject.slice(from, to), len= to - from, left= 0, right= 0, temp, ctx, rest, sep= sepFrom < 0? null : charList.slice(sepFrom, sepTo).join(""), element;
      if (isStr(config[4])) {
         temp= codes(config[4]);
         if (litAt(codeList, 0, temp)) left= sizeOf(temp);
      }
      else if (config[4]) {
         temp= rxEnd(rxOpen(config[4], codeList), 0, 0);
         if (temp > 0) left= temp;
      }
      rest= codeList.slice(left);
      if (isStr(config[5])) {
         temp= codes(config[5]);
         if (litAt(rest, sizeOf(rest) - sizeOf(temp), temp)) right= sizeOf(temp);
      }
      else if (config[5]) {
         matcher= ctx= rxOpen(config[5], rest);
         temp= go(ctx.R, [0, sizeOf(rest)], [sizeOf(rest), sizeOf(rest)]);
         if (sizeOf(temp)) right= sizeOf(rest) - temp[0];
      }
      element= charList.slice(from + left, to - right).join("");
      use(len + 1, len * 2 + 32);
      out.push(prefix + element + (keep == "<" && sep? sep : ""));
      prefix= keep == ">" && sep? sep : "";
      seps.push(sep);
      ltrims.push(charList.slice(from, from + left).join(""));
      rtrims.push(charList.slice(to - right, to).join(""));
      if (keep == "@" && sep !== null) {
         out.push(sep);
         ltrims.push("");
         rtrims.push("");
      }
   }
   for (i= 0; i < length; i++) subject[i]= codeOf(charList[i]);
   rxMode= 1;
   if (isStr(config[0])) sepCodes= codes(config[0]);
   else ctxS= rxOpen(config[0], subject);
   if (config[1]) ctxE= rxOpen(config[1], subject);
   while (pos < length) {
      if (ctxE) {
         matcher= ctxE;
         candidates= go(ctxE.R, [pos, pos]);
      }
      else candidates= [pos, length - 1];
      found= -1;
      for (j= 0; j < sizeOf(candidates) && found < 0; j+= 2)
         for (start= candidates[j]; start <= candidates[j + 1] && start < length; start++) {
            use(1);
            end= sepCodes? (sizeOf(sepCodes)? (litAt(subject, start, sepCodes)? start + sizeOf(sepCodes) : -1) : start > pos? start : -1)
               : rxEnd(ctxS, start, start == pos? start + 1 : start);
            if (end >= 0) {
               found= start;
               break;
            }
         }
      if (found < 0) break;
      emit(pos, found, found, end);
      pos= end;
   }
   emit(pos, length, -1);
   matcher= savedMatcher;
   rxMode= savedRx;
   i= sizeOf(seps);
   seps[i - 1]= i > 1? seps[i - 2] : null;
   if (storeS || storeT) {
      record= meta(out);
      record.o= ++origins;
      if (storeS) record.s= seps;
      if (storeT) {
         record.l= ltrims;
         record.r= rtrims;
      }
   }
   return out;
}

function split(expr) {
   var config= splitSpec(expr[1]);
   return doSplit(config, operand(expr, 2, "s"));
}

function join(config, arr) {
   var length= sizeOf(arr), meta= arr[META], parts= [], i, piece, constSep= isStr(config[0]), result;
   if (!config[3] && !constSep && config[2] === undefined) fault(E_OPTION, config[8]);
   if (!(meta && meta.o)) meta= 0;
   use(length * 2);
   for (i= 0; i < length; i++) {
      piece= elem(arr, i);
      if (!isStr(piece)) fail(RUNTIME, E_TYPE);
      if (meta && !config[7]) piece= (meta.l? meta.l[i] : "") + piece + (meta.r? meta.r[i] : "");
      parts.push(piece);
      if (i < length - 1) parts.push(config[3]? "" : constSep? config[0] : meta && meta.s && meta.s[i] != null? meta.s[i] : config[2]);
   }
   result= parts.join("");
   use(1, sizeOf(result) * 2);
   return result;
}

function atsplit(action) {
   var path= pathOf(action[1], X_NODE), config, value, dest, arr, savedNs= nodeNs, savedPath= nodePath;
   if (path.i != X_NODE) fail(INVALID, E_CONTEXT);
   config= splitSpec(action[2]);
   value= readPath(path);
   if (!isStr(value)) fail(RUNTIME, E_TYPE);
   dest= target(path);
   arr= doSplit(config, value);
   nodeNs= new Ns(arr, K_NODE, true);
   nodePath= null;
   nodeVal= arr;
   run(action, 3);
   value= nodeNs.v;
   if (!isArr(value)) fail(RUNTIME, E_TYPE);
   value= join(config, value);
   nodeNs= savedNs;
   nodePath= savedPath;
   put(dest.n, dest.k, value, true);
   sync();
}



/* ---------------------------------------------------------------------------
 * Actions
 */
var levels= ["info", "warn", "fail"];

function run(action, from) {
   for (; from < sizeOf(action); from++) act(action[from]);
}

/* Store a value by deep copy at a resolved path. */
function store(path, value, item) {
   var dest= target(path);
   put(dest.n, dest.k, copy(value, dest.n.k == K_NODE), true);
   if (putArray && putAppended) appendMeta(putArray, item);
}

function act(action) {
   var def, opcode, length, savedTemp= tempNs, savedOver= tempOver, i, value, temp, path, savedNs, savedPath, savedVal, savedConst, savedOuter, item, keyList, key, savedDir;
   if (!isDir(action)) fail(INVALID, E_CONTEXT);
   savedDir= currentDir;
   currentDir= action;
   def= entry(action, actions);
   opcode= def.i;
   length= sizeOf(action);
   enter();
   check(action, def);
   use(1, 64, 2);
   tempNs= new Ns({}, K_TEMP, true);
   tempOver= null;
   switch (opcode) {
   case A_JGRAFT:
      item= action[1];
      if (typeOf(item) != T_OBJ) fail(INVALID, E_TYPE);
      if (owns(item, "v")) {
         if (!isInt(item.v)) fail(INVALID, E_VERSION);
         if (item.v != 1) fail(UNSUPPORTED, E_VERSION);
      }
      for (keyList= keys(item), i= 0; i < sizeOf(keyList); i++) {
         key= keyList[i];
         if (/^[a-z][A-Za-z0-9]*$/.test(key) && (key == "writer" || key == "comment"? !isStr(item[key]) : key != "v" && key != "const"))
            fail(INVALID, E_VALUE);
      }
      savedConst= constNs;
      savedOuter= stashNs;
      if (owns(item, "const")) {
         temp= item["const"];
         if (!isArr(temp) || sizeOf(temp) % 2) fail(INVALID, E_ARGS);
         for (i= 0; i < sizeOf(temp); i+= 2) chk(temp[i], "l"), chk(temp[i + 1], "v");
         constNs= new Ns(shallow(constNs.v), K_CONST, true);
         for (i= 0; i < sizeOf(temp); i+= 2) set(constNs.v, ("" + temp[i]), copy(val(temp[i + 1])));
      }
      stashNs= new Ns({}, K_STASH, true);
      run(action, 2);
      constNs= savedConst;
      stashNs= savedOuter;
      break;
   case A_RAISE:
      value= action[1];
      for (i= 0; i < 3 && value !== i && value !== levels[i]; i++);
      if (i > 2) fail(INVALID, E_VALUE);
      item= av(action, 2, "s");
      // Opera 9 rejects this literal unless the (?:^|...) alternative comes first.
      if (/(?:^|[^\ud800-\udbff])[\udc00-\udfff]|[\x00-\x1f\x7f-\x9f\ufdd0-\ufdef\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|[\ud83f\ud87f\ud8bf\ud8ff\ud93f\ud97f\ud9bf\ud9ff\uda3f\uda7f\udabf\udaff\udb3f\udb7f\udbbf\udbff][\udffe\udfff]/.test(item))
         fault(E_VALUE);
      temp= {level: levels[i], message: item};
      if (length > 3) temp.data= copy(val(action[3]), 1);
      logs.push(temp);
      if (i > 1) fail(NO_MATCH, item);
      break;
   case A_AT:
      path= pathOf(action[1], X_NODE);
      if (path.i != X_NODE) fail(INVALID, E_CONTEXT);
      savedPath= nodePath;
      value= readPath(path);
      if (value === undefined) fail(RUNTIME, E_PATH);
      nodePath= walkCell;
      nodeVal= value;
      run(action, 2);
      nodePath= savedPath;
      sync();
      break;
   case A_MATCH:
      value= tryMatch(action[1], 1);
      if (!value) fail(NO_MATCH, "MATCH failed");
      savedOuter= capNs;
      capNs= new Ns(value, K_CAP);
      run(action, 2);
      capNs= savedOuter;
      break;
   case A_IF:
      for (i= 1; i + 1 < length; i+= 2) {
         value= tryMatch(action[i], 1);
         if (value) {
            savedOuter= capNs;
            capNs= new Ns(value, K_CAP);
            act(action[i + 1]);
            capNs= savedOuter;
            break;
         }
      }
      if (i + 1 == length) act(action[i]);
      break;
   case A_COPY:
      for (i= 1; i < length; i+= 2) {
         value= val(action[i]);
         temp= refMeta;
         store(pathOf(action[i + 1], X_NODE), value, temp);
         sync();
      }
      break;
   case A_WHILE:
      while (av(action, 1, "b")) {
         use(1);
         run(action, 2);
      }
      break;
   case A_CALL:
      item= fetch(pathOf(action[1], X_CONST));
      // a value which is not a macro is a bad operand; a macro of another kind is misplaced
      if (!(item instanceof Macro) || item.k != X_ACT) fail(item instanceof Macro? INVALID : RUNTIME, E_TYPE);
      savedOuter= stashNs;
      stashNs= new Ns(shallow(savedOuter.v), K_STASH, savedOuter.o === true? true : {a: savedOuter.o.a, c: shallow(savedOuter.o.c)});
      temp= {};
      for (i= 2; i < length; i+= 2) {
         key= ("" + action[i]);
         value= copy(val(action[i + 1]));
         put(stashNs, [key], value, true);
         temp["$" + key]= 1;
      }
      act(item.b);
      // deep changes below properties that were not overridden survive the call
      keyList= keys(savedOuter.v);
      for (i= 0; i < sizeOf(keyList); i++) {
         key= keyList[i];
         if (!temp["$" + key] && owns(stashNs.v, key)) {
            value= ownChild(stashNs.o, key);
            put(savedOuter, [key], get(stashNs.v, key), value === undefined? false : value);
         }
      }
      stashNs= savedOuter;
      break;
   default:
      actMore(action, opcode, length);
   }
   tempNs= savedTemp;
   tempOver= savedOver;
   currentDir= savedDir;
   depth--;
}

/* Ownership node at a path. */
function ownAt(ns, keyList) {
   var own= ns.o, i;
   for (i= 0; i < sizeOf(keyList); i++) own= ownChild(own, !i && ns.k && isNum(keyList[0])? ("" + keyList[0]) : keyList[i]);
   return own;
}

/* The metadata record of an array we own, created on demand. */
function meta(array) {
   if (!array[META]) {
      use(1, 64, 1);
      array[META]= {};
   }
   return array[META];
}

/* MOVE: relocate values without copying.  Array deletions and half-index
 * insertions are queued on the array and applied once at the end.
 */
function move(action) {
   var length= sizeOf(action), i, source, dest, srcPath, dstPath, place, value, own, container, key, item, touched= [], entry, temp, j, queues, rebuilt, ownRecord, oldLength, list;
   // The metadata of an array (the container at the current place), set up to queue work.
   function pending(container) {
      var record= meta(container);
      if (!record.d) {
         record.d= {};
         record.q= [];
         record.on= ownNode(place.n, place.k.slice(0, -1));
         touched.push(container);
      }
      return record;
   }
   for (i= 1; i < length; i++) {
      source= action[i];
      if (source !== null && !(isNum(source) && isFinite(source) && i % 2 == 0)) chk(source, "p");
   }
   try {
      for (i= 1; i < length; i+= 2) {
         source= action[i];
         dest= action[i + 1];
         srcPath= source === null? null : pathOf(source, X_NODE);
         dstPath= dest === null? null : pathOf(dest, X_NODE, 1);
         value= null;
         own= true;
         item= 0;
         if (srcPath) {
            place= target(srcPath);
            if (!sizeOf(place.k) && (place.n.k || srcPath.i != X_NODE)) fail(RUNTIME, E_ROOT);
            value= readPath(srcPath);
            if (value === undefined) fail(RUNTIME, E_PATH);
            if (dstPath) target(dstPath);
            own= ownAt(place.n, place.k);
            if (srcPath.i == X_NODE && !sizeOf(srcPath.k)) put(place.n, place.k, undefined, undefined);
            else {
               container= put(place.n, place.k, 0, 0, 1);
               key= stepKey;
               if (isArr(container)) {
                  if (key < 0) key+= sizeOf(container);
                  pending(container).d[key]= 1;
                  item= getM(container, key);
               }
               else del(container, key);
            }
         }
         if (dstPath) {
            place= target(dstPath);
            key= place.k[sizeOf(place.k) - 1];
            if (isNum(key) && !isInt(key)) {
               container= put(place.n, place.k, 0, 0, 1);
               if (!isArr(container)) fail(RUNTIME, E_PATH);
               if (key < -0.5) key+= sizeOf(container);
               if (key < -0.5 || key > sizeOf(container) - 0.5) fail(RUNTIME, E_PATH);
               use(1, 32, 1);
               pending(container).q.push([key, value, item]);
            }
            else {
               if (!sizeOf(place.k) && place.n.k) fail(RUNTIME, E_ROOT);
               if (special && place.n.k == K_NODE && typeOf(value) > T_STR) {
                  value= copy(value, 1);
                  own= true;
               }
               put(place.n, place.k, value, own);
               if (putArray) {
                  if (putAppended) appendMeta(putArray, item);
                  else if (putRevived) {
                     // a revived slot counts as an insertion when the array is rebuilt
                     temp= putArray[META];
                     (temp.f || (temp.f= {}))[stepKey]= item;
                  }
               }
            }
         }
         sync();
      }
   }
   finally {
      for (i= 0; i < sizeOf(touched); i++) {
         container= touched[i];
         temp= container[META];
         oldLength= sizeOf(container);
         use(oldLength + sizeOf(temp.q), (oldLength + sizeOf(temp.q)) * 8, 1);
         queues= {};
         for (j= 0; j < sizeOf(temp.q); j++) {
            entry= temp.q[j];
            (queues[entry[0]] || (queues[entry[0]]= [])).push(entry);
         }
         // surviving elements in index order, each followed by what was queued after it
         rebuilt= [];
         list= [];
         for (j= -1; j < oldLength; j++) {
            if (j >= 0 && !temp.d[j]) {
               rebuilt.push(container[j]);
               list.push(temp.f && hasOwn.call(temp.f, j)? temp.f[j] : getM(container, j));
            }
            if ((entry= queues[j + 0.5]))
               for (key= 0; key < sizeOf(entry); key++) {
                  rebuilt.push(entry[key][1]);
                  list.push(entry[key][2]);
               }
         }
         delete temp.d;
         delete temp.q;
         delete temp.f;
         ownRecord= temp.on;
         delete temp.on;
         container.length= 0;
         for (j= 0; j < sizeOf(rebuilt); j++) container[j]= rebuilt[j];
         if (ownRecord && ownRecord !== true) {
            ownRecord.a= false;
            ownRecord.c= {};
         }
         setMetas(container, list, temp.o);
         if (container[META] && !hasKeys(container[META])) delete container[META];
      }
   }
   if (nodeVal === undefined) fail(RUNTIME, E_ROOT);
}

function hasKeys(object) {
   var key;
   for (key in object) if (hasOwn.call(object, key)) return 1;
}

/* Make the ownership node of an owned container explicit and return it. */
function ownNode(ns, keyList) {
   explicit(ns, keyList);
   return ownAt(ns, keyList);
}

function actMore(action, opcode, length) {
   if (opcode == A_MOVE) move(action);
   else if (opcode == A_SPLICE) slice(action, 1);
   else atsplit(action);
}



/* ---------------------------------------------------------------------------
 * Public API
 */
function JGraft(graft, config) {
   var key, limits= {};
   if (!(this instanceof JGraft)) return new JGraft(graft, config);
   for (key in defaults) if (hasOwn.call(defaults, key)) limits[key]= defaults[key];
   if (config && config.limits)
      for (key in defaults)
         if (hasOwn.call(config.limits, key) && isNum(config.limits[key]) && !(config.limits[key] < 0))
            limits[key]= config.limits[key];
   this.graft= graft;
   this._limits= limits;
   this.forbidProto= config && typeof config.forbidProto == "boolean"? config.forbidProto : brokenProto;
   this.logs= null;
   this.counts= null;
}

/* Does this engine fail to keep "__proto__" as an ordinary own property? */
var brokenProto= (function() {
   var probe= {}, broken= true;
   try {
      if (defineProperty && getDescriptor) {
         defineProperty(probe, PROTO, {value: 1, writable: true, enumerable: true, configurable: true});
         broken= !(getDescriptor(probe, PROTO) && getDescriptor(probe, PROTO).value === 1 && hasOwn.call(probe, PROTO)
            && typeof JSON != "undefined" && hasOwn.call(JSON.parse('{"__proto__":1}'), PROTO));
      }
   }
   catch (x) {}
   return broken;
})();

JGraft.prototype.apply= function(input, options) {
   var limits= this._limits, root, error, key, out, self= this, failure;
   function counts() {
      return {ops: Math.ceil(ops), mem: mem, new_obj: objects, depth: depthPeak};
   }
   if (ops !== undefined) throw new Error("JGraft.apply is not reentrant");
   ops= mem= objects= depth= depthPeak= 0;
   opsMax= limits.ops; memMax= limits.mem; objectsMax= limits.new_obj; depthMax= limits.depth;
   forbidProto= this.forbidProto;
   dateOut= options && options.outputDate;
   logs= this.logs= [];
   root= nodeNs= new Ns(input, K_NODE);
   nodePath= capBase= tempOver= null;
   nodeVal= input;
   constNs= new Ns({}, K_CONST, true);
   stashNs= new Ns({}, K_STASH, true);
   tempNs= new Ns({}, K_TEMP, true);
   capNs= new Ns({}, K_CAP, true);
   isMode= false;
   rxMode= sink= matcher= special= currentDir= 0;
   try {
      use(1);
      if (!isDir(this.graft) || entry(this.graft, actions).i != A_JGRAFT) fail(INVALID, E_CONTEXT);
      act(this.graft);
      out= finish(root, options && options.clone);
   }
   catch (caught) {
      failure= caught;
      if (!(failure instanceof Failure) && failure && (failure instanceof RangeError || /stack|recursion/i.test(String(failure.message))))
         failure= new Failure(RESOURCE, "depth");
      if (failure instanceof Failure) {
         error= new Error(codeNames[failure.c] + ": " + failure.message);
         error.name= "JGraftError";
         error.code= codeNames[failure.c];
         if (failure.c == RESOURCE) error.resource= failure.message;
         error.logs= logs;
         error.counts= this.counts= counts();
         // the diagnostics below must not fail on the budget that just ran out
         opsMax= memMax= objectsMax= depthMax= 1 / 0;
         error.limits= shallow(limits);
         try {
            error.inputPath= cellKeys(nodePath);
            error.graftPath= locate(this.graft, currentDir, []);
            error.partial= finish(root);
         }
         catch (ignored) {}
      }
      else error= failure;
   }
   if (!error) this.counts= counts();
   ops= undefined;
   if (error) throw error;
   return out;
};

/* Path of the wanted directive within a part of the graft, by identity; undefined if absent. */
function locate(part, wanted, path) {
   var i, prop, result;
   if (part === wanted) return path;
   if (isArr(part)) {
      for (i= 0; i < sizeOf(part); i++) if ((result= locate(part[i], wanted, path.concat(i)))) return result;
   }
   else if (typeOf(part) == T_OBJ)
      for (prop in part) if (hasOwn.call(part, prop) && (result= locate(part[prop], wanted, path.concat(prop)))) return result;
}

/* Prepare the output tree for the caller: remove array metadata from the
 * parts we own, and optionally detach it from the input entirely.
 */
function finish(root, clone) {
   strip(root.v, root.o);
   return clone? copy(root.v, 1) : root.v;
}

function strip(value, own) {
   var type= typeOf(value), i, keyList;
   if (!own || !(type & (T_ARR | T_OBJ))) return;
   if (type == T_ARR) {
      if (value[META]) delete value[META];
      for (i= 0; i < sizeOf(value); i++) strip(value[i], ownChild(own, i));
   }
   else for (keyList= keys(value), i= 0; i < sizeOf(keyList); i++) strip(get(value, keyList[i]), ownChild(own, keyList[i]));
}

global.JGraft= JGraft;

})(typeof window !== "undefined"? window : typeof global !== "undefined"? global : this);
