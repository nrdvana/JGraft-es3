//; use lib do { (my $x= __FILE__) =~ s{[^/]+\z}{lib}; $x }; use TestJGraft -load => 'lib/es3-shim.js';

// PhantomJS and Node have the native features, so the shim installs nothing and
// its implementations are compared with the natives. In Opera 9 there are no
// natives, so there this only shows that the shim itself runs.
TAP(function(t) {
   var shim= TestJGraftShim;
   t.subtest('isArray', function(t) {
      t.is(shim.isArray([]), true, 'array');
      t.is(shim.isArray({length: 0}), false, 'array-like object');
      t.is(shim.isArray('a'), false, 'string');
      t.is(shim.isArray(null), false, 'null');
   });
   t.subtest('keys', function(t) {
      function Parent() { this.own= 1; }
      Parent.prototype.inherited= 2;
      t.is(shim.keys({b: 1, a: 2}).sort().join(), 'a,b', 'own properties');
      t.is(shim.keys(new Parent()).join(), 'own', 'inherited properties are left out');
      t.is(shim.keys(['x', 'y']).join(), '0,1', 'array indexes');
      var threw= false;
      try { shim.keys(null); } catch (error) { threw= error instanceof TypeError; }
      t.ok(threw, 'null is a TypeError');
   });
   t.subtest('array methods', function(t) {
      var methods= shim.arrayMethods, list= ['a', 'b', 'a'], seen= [];
      function tag(item, i, array) { return item + i + (array === list); }
      methods.forEach.call(list, function(item, i, array) { seen.push(tag(item, i, array)); });
      t.is(seen.join(), 'a0true,b1true,a2true', 'forEach passes item, index and array');
      t.is(methods.map.call(list, tag).join(), 'a0true,b1true,a2true', 'map');
      t.is(methods.filter.call(list, function(item, i) { return item === 'a' && i; }).join(), 'a', 'filter');
      t.is(methods.indexOf.call(list, 'b'), 1, 'indexOf');
      t.is(methods.indexOf.call(list, 'c'), -1, 'indexOf without a match');
   });
   t.subtest('stringify', function(t) {
      var values= [null, true, false, 0, -1.5, 1e21, 'plain', '', 'quote " slash \\ tab \t newline \n',
         [], {}, [1, [2, [3]]], {a: {b: [null, 'x']}, 'key "q"': 1}, [undefined, function() {}],
         {skipped: undefined, kept: 1}, NaN, 1 / 0, new Date(0), 'control \u0001'], i;
      for (i= 0; i < values.length; i++)
         t.is(shim.stringify(values[i]), JSON.stringify(values[i]), 'same text as native: ' + JSON.stringify(values[i]));
      t.is(shim.stringify(undefined), undefined, 'undefined has no JSON form');
      // Non-ASCII is escaped where the native writes it raw; both are the same JSON.
      var text= 'caf' + String.fromCharCode(0xe9, 0x2028, 0xd83d, 0xde00, 0xffff);
      t.ok(/^"caf(\\u[0-9a-f]{4}){5}"$/.test(shim.stringify(text)), 'non-ASCII is escaped');
      t.is(JSON.parse(shim.stringify(text)), text, 'and parses back to the same string');
   });
   t.subtest('parse', function(t) {
      var texts= ['null', ' [1, 2.5e3, -0.1, "a\\n\\u00e9", true, false, null] ', '{"a": {"b": []}, "c": "]"}',
         '"' + String.fromCharCode(0x2028) + '"', '{"": 0, "\\u0000": 1}', '"\\"\\\\\\/\\b\\f\\n\\r\\t"', '[]', '-0.5E-2'],
         bad= ['', '{a: 1}', '[1,]x', '[1,]', '{"a":1,}', '[1 2]', '01', '1.', '+1', 'truex', '"\\x41"', '"\\u12"', '"\t"', '"a\nb"', 'alert(1)', '[function(){}]',
         '"unterminated', '1; 2', '[new Date()]', "'single'"], i, threw;
      for (i= 0; i < texts.length; i++)
         t.ok(TAP.deep_compare(shim.parse(texts[i]), JSON.parse(texts[i])), 'same value as native: ' + JSON.stringify(texts[i]));
      // asked for by name, because an engine may also lose the property when listing
      t.is(shim.parse('{"": 0, "\\u0000": 1}')['\u0000'], 1, 'a property named by a control character');
      for (i= 0; i < bad.length; i++) {
         threw= false;
         try { shim.parse(bad[i]); } catch (error) { threw= true; }
         t.ok(threw, 'rejects ' + JSON.stringify(bad[i]));
      }
   });
   t.done_testing();
});
