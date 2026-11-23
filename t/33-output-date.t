//; use lib do { (my $x= __FILE__) =~ s{[^/]+\z}{lib}; $x }; use TestJGraft -load => '../src/JGraft.js';

// The outputDate option of apply(): how JGraft dates are exported when they
// are written into the data.  Also unix_seconds cases the spec fixtures
// leave open (decimal fractions, host Dates).
TAP(function(t) {
   var graft= new JGraft(['JGRAFT', {v: 1},
      ['COPY', ['CASTDATE', '2024-01-02T03:04:05.25+02:00'], 'stamp',
               ['CASTDATE', '2024-01-02 03:04:05'], 'floating',
               ['CASTDATE', '2024-01-02'], 'day',
               ['CASTDATE', '2016-12-31T23:59:60Z'], 'leap',
               ['CASTDATE', ['NODE', 'host']], 'recast'],
      ['COPY', ['CASTDATE', '2024-06-01T00:00:00Z'], ['STASH', 's']],
      ['COPY', ['STASH', 's'], 'later', ['STASH', 's', 'tz_offset'], 'offset']]);
   var host= new Date(Date.UTC(2020, 1, 29, 12, 0, 0)), out, seen= [];
   function isDate(value) { return Object.prototype.toString.call(value) == '[object Date]'; }
   function input() { return {host: host, keep: 1}; }

   out= graft.apply(input());
   t.is(out.stamp, '2024-01-02T03:04:05.25+02:00', 'default: a timestamp is exported as a string');
   t.is(out.floating, '2024-01-02 03:04:05', 'default: a datetime is exported as a string');
   t.is(out.day, '2024-01-02', 'default: a date is exported as a string');
   t.ok(isDate(out.host) && out.host.getTime() == host.getTime(), 'default: an input Date stays a Date');
   t.is(out.recast, '2020-02-29T12:00:00Z', 'default: a cast input Date is exported as a string');

   out= graft.apply(input(), {outputDate: true});
   t.ok(isDate(out.stamp), 'true: a timestamp is exported as a Date');
   t.is(out.stamp.getTime(), Date.UTC(2024, 0, 2, 1, 4, 5, 250), 'true: the Date is the same instant');
   t.is(out.floating, '2024-01-02 03:04:05', 'true: a datetime is still a string');
   t.is(out.day, '2024-01-02', 'true: a date is still a string');
   t.is(out.leap.getTime(), Date.UTC(2017, 0, 1, 0, 0, 0), 'true: a leap second runs into the next minute');
   t.ok(isDate(out.recast) && out.recast.getTime() == host.getTime(), 'true: a cast input Date comes back as a Date');
   t.ok(isDate(out.later) && out.later.getTime() == Date.UTC(2024, 5, 1), 'true: a date kept in the stash is exported when written');
   t.is(out.offset, 0, 'true: fields of a stashed date are still available');
   t.ok(out.host === host, 'true: an untouched input Date is shared, not converted');

   out= graft.apply(input(), {outputDate: function(d) {
      seen.push(d);
      return d.type == 'date'? [d.year, d.month, d.day] : d.type + '|' + d.string;
   }});
   t.is(seen.length, 6, 'function: called once for each exported date');
   t.is(out.stamp, 'timestamp|2024-01-02T03:04:05.25+02:00', 'function: its result is stored for a timestamp');
   t.is(out.floating, 'datetime|2024-01-02 03:04:05', 'function: and for a datetime');
   t.is(JSON.stringify(out.day), '[2024,1,2]', 'function: and may be any value');
   t.is(JSON.stringify(seen[0]),
      '{"type":"timestamp","string":"2024-01-02T03:04:05.25+02:00","year":2024,"month":1,"day":2,"hour":3,"minute":4,"second":5.25,"tz_offset":120,"unix_seconds":1704157445.25}',
      'function: receives the kind, the string and the fields');
   t.is(JSON.stringify(seen[2]), '{"type":"date","string":"2024-01-02","year":2024,"month":1,"day":2}', 'function: a date has three fields');
   t.ok(isDate(out.host), 'function: not called for an input Date');

   try { graft.apply(input(), {outputDate: function() {}}); t.ok(false, 'function returning undefined fails'); }
   catch (e) { t.is(e.code, 'RUNTIME_ERROR', 'function returning undefined fails'); }
   out= graft.apply(input());
   t.is(out.stamp, '2024-01-02T03:04:05.25+02:00', 'the option does not persist to the next application');

   // unix_seconds: a decimal fraction must not pick up binary residue.
   function cast(value) {
      return new JGraft(['JGRAFT', {v: 1}, ['COPY', ['LOCAL', [[['CASTSTR', ['TEMP', 'd']], ['TEMP', 'd', 'second'], ['TEMP', 'd', 'unix_seconds']]],
         'd', ['CASTDATE']], ['NODE']]]).apply(value);
   }
   t.is(JSON.stringify(cast({unix_seconds: 1700000005.1})), '["2023-11-14T22:13:25.1Z",25.1,1700000005.1]', 'a decimal fraction of a ten-digit count is clean');
   t.is(JSON.stringify(cast({unix_seconds: 1700000039.9999998})), '["2023-11-14T22:14:00Z",0,1700000040]', 'rounding to 15 digits carries into the next minute');
   t.is(JSON.stringify(cast({unix_seconds: -0.7})), '["1969-12-31T23:59:59.3Z",59.3,-0.7]', 'a negative decimal fraction is clean');
   t.is(JSON.stringify(cast({unix_seconds: 5.123456789, tz_offset: 60})), '["1970-01-01T01:00:05.123456789+01:00",5.123456789,5.123456789]', 'nanoseconds survive near the epoch');
   t.is(JSON.stringify(cast(new Date(1700000005123))), '["2023-11-14T22:13:25.123Z",25.123,1700000005.123]', 'a host Date keeps its milliseconds');
   try { cast(new Date(NaN)); t.ok(false, 'an invalid host Date fails'); }
   catch (e) { t.is(e.code, 'RUNTIME_ERROR', 'an invalid host Date fails'); }
   t.done_testing();
});
