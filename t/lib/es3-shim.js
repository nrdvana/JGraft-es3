// The few ES5 features tap.js and the tests need, for engines that predate
// them (Opera 9). Loaded by run-opera.pl before tap.js; each is installed only
// when the engine lacks it. The implementations stay reachable through
// TestJGraftShim so that they can be tested on engines which have the natives.
// The library under test may assume the same polyfills (see AGENTS.md).
(function(global) {
"use strict";

var hasOwn= Object.prototype.hasOwnProperty, objectTag= Object.prototype.toString;
var escapes= {"\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r", "\"": "\\\"", "\\": "\\\\"};

function isArray(value) {
   return objectTag.call(value) === "[object Array]";
}

// Own enumerable property names, in the engine's enumeration order.
function keys(object) {
   var key, list= [];
   if (object === null || (typeof object !== "object" && typeof object !== "function"))
      throw new TypeError("Object.keys called on non-object");
   for (key in object)
      if (hasOwn.call(object, key)) list.push(key);
   return list;
}

// Everything outside printable ASCII is escaped, which is always valid JSON
// and keeps this file free of characters that old parsers treat specially.
var unsafe= new RegExp("[\\\\\"\\x00-\\x1f\\x7f-" + String.fromCharCode(0xffff) + "]", "g");

function escapeChar(c) {
   return escapes[c] || "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4);
}

function quote(string) {
   return "\"" + string.replace(unsafe, escapeChar) + "\"";
}

// JSON.stringify(value) with no replacer or indent, which is all that is used.
function stringify(value) {
   var parts= [], i, list, item;
   if (value && typeof value.toJSON === "function") value= value.toJSON();
   if (value === null) return "null";
   switch (typeof value) {
   case "string": return quote(value);
   case "number": return isFinite(value)? String(value) : "null";
   case "boolean": return String(value);
   case "object":
      switch (objectTag.call(value)) {
      case "[object String]": return quote(String(value));
      case "[object Number]": return stringify(Number(value));
      case "[object Boolean]": return String(value.valueOf());
      case "[object Array]":
         for (i= 0; i < value.length; i++)
            parts.push((item= stringify(value[i])) === undefined? "null" : item);
         return "[" + parts.join(",") + "]";
      }
      for (list= keys(value), i= 0; i < list.length; i++)
         if ((item= stringify(value[list[i]])) !== undefined)
            parts.push(quote(list[i]) + ":" + item);
      return "{" + parts.join(",") + "}";
   }
   // undefined and functions have no JSON form
}

// A real parser rather than a checked eval: Opera 9 can lose a "\0" property
// when it evaluates an object literal, but not when the property is assigned.
// A "__proto__" key is an ordinary assignment, as in old V8.
// The text is split into tokens by one regex, because stepping through it in
// script is far slower there. A character which fits no token becomes a token
// of its own, which the parser then rejects.
var tokens= /"(?:[^"\\\x00-\x1f]+|\\(?:["\\\/bfnrt]|u[0-9a-fA-F]{4}))*"|[-+.\w]+|[^ \n\r\t]/g;
var numberToken= /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+\-]?\d+)?$/;
var unescapes= {b: "\b", f: "\f", n: "\n", r: "\r", t: "\t"};

function unescapeChar(all, c) {
   return c.length > 1? String.fromCharCode(parseInt(c.slice(1), 16)) : unescapes[c] || c;
}

function parse(text) {
   var list= String(text).match(tokens) || [], at= 0, result;
   function bad() {
      throw new SyntaxError("JSON.parse: unexpected " + (at > list.length? "end of text" : list[at - 1]));
   }
   function string(token) {
      if (!token || token.charAt(0) !== "\"" || token.length < 2) bad();
      token= token.slice(1, -1);
      return token.indexOf("\\") < 0? token : token.replace(/\\(u[0-9a-fA-F]{4}|.)/g, unescapeChar);
   }
   function value() {
      var token= list[at++], result, key;
      switch (token) {
      case "true": return true;
      case "false": return false;
      case "null": return null;
      case "[":
         result= [];
         if (list[at] === "]") { at++; return result; }
         do result.push(value());
         while ((token= list[at++]) === ",");
         if (token !== "]") bad();
         return result;
      case "{":
         result= {};
         if (list[at] === "}") { at++; return result; }
         do {
            key= string(list[at++]);
            if (list[at++] !== ":") bad();
            result[key]= value();
         } while ((token= list[at++]) === ",");
         if (token !== "}") bad();
         return result;
      }
      return numberToken.test(token)? Number(token) : string(token);
   }
   result= value();
   if (at < list.length) { at++; bad(); }
   return result;
}

// The array methods that t/32 uses. No holes, thisArg or fromIndex. A test has
// to ask for them with installArrayMethods: they are enumerable here, so any
// for-in loop over an array would list them too.
var arrayMethods= {
   forEach: function(callback) {
      for (var i= 0; i < this.length; i++) callback(this[i], i, this);
   },
   map: function(callback) {
      var i, list= [];
      for (i= 0; i < this.length; i++) list.push(callback(this[i], i, this));
      return list;
   },
   filter: function(callback) {
      var i, list= [], item;
      for (i= 0; i < this.length; i++)
         if (callback(item= this[i], i, this)) list.push(item);
      return list;
   },
   indexOf: function(item) {
      for (var i= 0; i < this.length; i++) if (this[i] === item) return i;
      return -1;
   }
};

function installArrayMethods() {
   for (var name in arrayMethods)
      if (hasOwn.call(arrayMethods, name) && !Array.prototype[name])
         Array.prototype[name]= arrayMethods[name];
}

function toISOString() {
   function pad(number, width) {
      return ("000" + number).slice(-(width || 2));
   }
   return this.getUTCFullYear() + "-" + pad(this.getUTCMonth() + 1) + "-" + pad(this.getUTCDate())
      + "T" + pad(this.getUTCHours()) + ":" + pad(this.getUTCMinutes()) + ":" + pad(this.getUTCSeconds())
      + "." + pad(this.getUTCMilliseconds(), 3) + "Z";
}

global.TestJGraftShim= {isArray: isArray, keys: keys, stringify: stringify, parse: parse,
   arrayMethods: arrayMethods, installArrayMethods: installArrayMethods};

if (!Array.isArray) Array.isArray= isArray;
if (!Object.keys) Object.keys= keys;
if (!Date.prototype.toISOString) Date.prototype.toISOString= toISOString;
if (!Date.prototype.toJSON) Date.prototype.toJSON= function() {
   return isFinite(this.valueOf())? this.toISOString() : null;
};
if (typeof global.JSON === "undefined") global.JSON= {stringify: stringify, parse: parse};

})(this);
