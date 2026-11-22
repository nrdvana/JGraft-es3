//; use lib do { (my $x= __FILE__) =~ s{[^/]+\z}{lib}; $x }; use TestJGraft -load => '../src/JGraft.js';

TAP(function(t) {
   TestJGraft.runConformanceTests(t, '../jgraft-spec/conformance/08-conditionals-and-errors.json');
   t.done_testing();
});
