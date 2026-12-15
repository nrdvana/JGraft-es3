// Page side of run-opera.pl: collects the TAP stream that tap.js writes to
// console.log and posts it back to the runner, for browsers which cannot be
// driven from outside. Must load before tap.js. The runner's page then calls
//   TestJGraftClient.configure()   after tap.js, to apply the subtest filter
//   TestJGraftClient.start()       after the last script, to await completion
// Written for ES3: this file has to run on the oldest browser being tested.
(function(global) {
"use strict";

var settings= global.TestJGraftRun, pending= [], previous= global.console, failed= false;

// Synchronous, so that output is in order and delivered before the runner
// closes the browser. Returns false when the runner has gone away.
function post(query, body) {
   var request;
   try {
      request= new global.XMLHttpRequest();
      request.open("POST", settings.report + query, false);
      request.setRequestHeader("Content-Type", "text/plain; charset=utf-8");
      request.send(body);
      return request.status === 200;
   } catch (error) {
      return false;
   }
}

function flush() {
   var text;
   if (pending.length) {
      text= pending.join("\n") + "\n";
      pending= [];
      post("", text);
   }
}

function diagnostic(message) {
   pending.push(String(message).replace(/^/gm, "# "));
}

function finish(status) {
   flush();
   post("?done=" + status, "");
}

// tap.js writes each line with console.log when there is no process.stdout.
// Browsers of this age have no console at all, or one without apply.
global.console= {log: function(line) {
   pending.push(String(line));
   if (previous && previous.log)
      try { previous.log(line); } catch (ignored) {}
}};

// Not every old browser calls this (Opera gained it in 11.60); there an
// uncaught error in a test file shows up as a timeout instead.
global.onerror= function(message, file, line) {
   diagnostic(message + (file? "\nat " + file + (line? ":" + line : "") : ""));
   failed= true;
   return false;
};

// Installed before TestJGraft.js, which keeps a reader supplied by its host.
// Opera 9 never sends a second synchronous request for the URL of a large file
// (97KB was fine, 120KB was not), so every read has a URL of its own. The
// runner ignores the query.
var reads= 0;
global.TestJGraft= {readFile: function(filename) {
   var request= new global.XMLHttpRequest();
   request.open("GET", filename + "?read=" + (++reads), false);
   request.send(null);
   if (request.status !== 200)
      throw new Error("Cannot read test data: " + filename + " (HTTP " + request.status + ")");
   return request.responseText;
}};

global.TestJGraftClient= {
   configure: function() {
      if (settings.subtests !== null && typeof global.TAP !== "undefined")
         try {
            global.TAP.root.filterSubtests(settings.subtests);
         } catch (error) {
            diagnostic(error.message || error);
            failed= true;
         }
   },
   start: function() {
      function poll() {
         var root= typeof global.TAP !== "undefined" && global.TAP.root;
         if (failed) finish(1);
         else if (root && root.finished) finish(root.success? 0 : 1);
         else {
            flush();
            global.setTimeout(poll, 50);
         }
      }
      if (typeof global.TAP === "undefined") {
         diagnostic("tap.js did not load");
         failed= true;
      }
      poll();
   }
};

})(this);
