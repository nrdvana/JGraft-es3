use strict;
use warnings;
use Test::More;
use Cwd qw(abs_path);
use File::Basename qw(dirname);
use File::Spec;
use File::Temp qw(tempdir);
use IPC::Open3;
use Symbol qw(gensym);
use Time::HiRes qw(sleep);

# run-opera.pl serves a test as a page and waits for the page to report back.
# Opera 9 and Xvfb exist only in the development image, so the machinery is
# exercised here with PhantomJS standing in as "a browser given a URL".
# What this cannot check is Opera itself: its options, first-run preferences,
# and whether tap.js and es3-shim.js behave there. See IMPLEMENTATION.md.
plan skip_all => 'PhantomJS is required as the stand-in browser' unless grep {
   -x File::Spec->catfile($_, 'phantomjs')
} File::Spec->path;

my $lib= abs_path(dirname(__FILE__) . '/lib');
my $dir= tempdir(CLEANUP => 1);

sub write_file {
   my ($name, $content, $mode)= @_;
   open my $fh, '>', "$dir/$name" or die "Cannot write $name: $!";
   print {$fh} $content;
   close $fh or die "Cannot close $name: $!";
   chmod $mode, "$dir/$name" or die "Cannot chmod $name: $!" if $mode;
   return "$dir/$name";
}

write_file('open.js', <<'JS');
var page= require('webpage').create();
page.open(require('system').args[1], function() {});
JS
# Takes Opera's arguments (the URL is last), records them, and stays running
# until killed, as a real browser would.
my $browser= write_file('browser', <<"SH", 0755);
#!/bin/sh
echo "\$\$" > '$dir/browser.pid'
echo "\$@" > '$dir/browser.args'
echo "\$DISPLAY \$OPERA_PERSONALDIR" > '$dir/browser.env'
cp "\$2/opera6.ini" '$dir/browser.ini'
for last; do :; done
exec phantomjs '$dir/open.js' "\$last"
SH
write_file('helper with space.js', "var browserHelper= 42;\n");
write_file('data.json', '{"answer":42}');

sub run_fixture {
   my ($name, $source, $options, %env)= @_;
   my $file= write_file("$name.t", "//; use lib '$lib'; use TestJGraft" . ($options || '') . ";\n$source");
   local $ENV{TESTJS}= 'opera';
   local $ENV{TESTJS_OPERA}= $browser;
   local $ENV{TESTJS_DISPLAY}= ':stand-in';
   local $ENV{TESTJS_TIMEOUT}= 5000;
   delete local $ENV{TESTJS_SUBTESTS};
   local @ENV{keys %env}= values %env;
   unlink "$dir/browser.pid";
   my $err= gensym;
   my $pid= open3(undef, my $out, $err, $^X, $file);
   local $/;
   my $text= (<$out> || '') . (<$err> || '');
   waitpid($pid, 0);
   return ($?, $text, $file);
}

# The browser must be gone once the runner has returned, however it ended.
sub browser_stopped {
   open my $fh, '<', "$dir/browser.pid" or return 0;
   chomp(my $pid= <$fh>);
   for (1 .. 100) {
      return 1 unless kill 0, $pid;
      sleep 0.02;
   }
   return 0;
}
sub slurp {
   open my $fh, '<', "$dir/$_[0]" or return '';
   local $/;
   return <$fh>;
}

my ($status, $output, $file)= run_fixture('pass', <<'JS', " -load => 'helper with space.js'");
TAP(function(t) {
   t.is(browserHelper, 42, 'dependency loaded');
   t.is(JSON.parse(TestJGraft.readFile('data.json')).answer, 42, 'fixture read relative to the test');
   t.is(typeof document, 'object', 'runs in a page');
   t.is(typeof TestJGraftShim.stringify, 'function', 'shim is loaded');
   t.subtest('group', function(t) { t.pass('nested'); });
   t.done_testing();
});
JS
is($status, 0, 'passing test exits 0') or diag $output;
like($output, qr/^TAP version 13\n/, 'TAP stream starts cleanly');
like($output, qr/^ok 1 - dependency loaded$/m, 'reports results');
like($output, qr/^ok 2 - fixture read relative to the test$/m, 'serves files relative to the test');
like($output, qr/^    ok 1 - nested$/m, 'subtest output keeps its indentation');
like($output, qr/^1\.\.5$/m, 'plan arrives');
ok(browser_stopped(), 'browser is stopped after a pass');
like(slurp('browser.args'), qr{\A-personaldir \S+/profile -nosession -nomail -notrayicon http://127\.0\.0\.1:\d+/[0-9a-f]{32}/\S+/\.run-opera\.html\n\z},
   'browser receives a profile and an unguessable local URL');
like(slurp('browser.env'), qr{\A:stand-in \S+/profile\n\z}, 'browser receives the display and profile directory');
like(slurp('browser.ini'), qr/^\[State\]\nAccept License=1\n/m, 'profile answers the first-run questions');
ok(!-e (split ' ', slurp('browser.args'))[1], 'profile is removed afterwards');

($status, $output)= run_fixture('fail', "TAP(function(t) { t.fail('expected failure'); t.done_testing(); });\n");
isnt($status, 0, 'failing test exits nonzero');
like($output, qr/^not ok 1 - expected failure$/m, 'reports the failure');

($status, $output)= run_fixture('async',
   "TAP(function(t) { setTimeout(function() { t.pass('later'); t.done_testing(); }, 300); });\n");
is($status, 0, 'waits for asynchronous completion');
like($output, qr/^ok 1 - later$/m, 'reports results produced after loading');

($status, $output)= run_fixture('filter', <<'JS', '', TESTJS_SUBTESTS => '^keep$');
TAP(function(t) {
   t.subtest('drop', function() { throw new Error('unselected callback ran'); });
   t.subtest('keep', function(t) { t.pass('selected'); });
   t.done_testing();
});
JS
is($status, 0, 'subtest filter is applied');
like($output, qr/selected/, 'selected subtest runs');
unlike($output, qr/unselected callback ran/, 'other subtests are skipped');

($status, $output)= run_fixture('uncaught', "\nthrow new Error('outside TAP');\n");
isnt($status, 0, 'an uncaught error fails where the browser reports it');
like($output, qr/^# .*outside TAP/m, 'the error is a TAP comment');

($status, $output)= run_fixture('unfinished', "TAP(function(t) { t.pass('partial'); });\n",
   '', TESTJS_TIMEOUT => 1500);
is($status >> 8, 2, 'timeout exit status');
like($output, qr/^ok 1 - partial$/m, 'output before the timeout is kept');
like($output, qr/Timeout \(1500ms\)/, 'reports the timeout');
ok(browser_stopped(), 'browser is stopped after a timeout');

# The page never yields, so nothing is posted and the Perl watchdog has to
# kill the runner; the runner's reaper must still remove the browser.
($status, $output)= run_fixture('hang', "while (true) {}\n", '', TESTJS_TIMEOUT => 1500);
is($status >> 8, 2, 'a synchronous hang is interrupted');
ok(browser_stopped(), 'browser is stopped after the runner was killed');

my $quitter= write_file('quitter', "#!/bin/sh\necho 'browser said goodbye'\nexit 3\n", 0755);
($status, $output)= run_fixture('early exit', "TAP(function(t) { t.done_testing(); });\n",
   '', TESTJS_OPERA => $quitter);
isnt($status, 0, 'a browser which exits early fails the test');
like($output, qr/^# opera exited before the test finished \(status 3\)$/m, 'explains what happened');
like($output, qr/^# browser said goodbye$/m, 'includes the browser output as comments');

($status, $output)= run_fixture('missing', "TAP(function(t) { t.done_testing(); });\n",
   '', TESTJS_OPERA => "$dir/no-such-browser");
isnt($status, 0, 'a missing browser fails');
like($output, qr/^# Cannot start opera: .*is not installed/m, 'explains the missing browser');
unlike($output, qr/^[^#\n]/m, 'failure output is all TAP comments');

done_testing();
