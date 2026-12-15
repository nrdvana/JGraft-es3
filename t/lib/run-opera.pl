#!/usr/bin/env perl
# Opera 9 entrypoint. Opera of that age has no headless mode and no automation
# protocol, so the roles are reversed: this script serves the test as a web
# page, opens it in a real browser on a virtual display, and the page posts
# its TAP stream back (t/lib/browser-client.js).
#
#   perl run-opera.pl [--timeout=MS] [--subtests=PATTERN] tap.js [library.js ...] test.t
#
# Environment:
#   TESTJS_OPERA    browser command (default "opera", found through PATH)
#   TESTJS_DISPLAY  use this X display instead of starting Xvfb
#   TESTJS_SCREEN   Xvfb screen geometry (default 1024x768x24)
#
# Only core Perl modules are used. Nothing here is specific to Opera except
# start_browser(); another browser that takes a URL argument could share it.
use strict;
use warnings;
use Cwd qw(abs_path);
use Fcntl qw(F_GETFD F_SETFD FD_CLOEXEC);
use File::Basename qw(dirname);
use File::Spec;
use File::Temp qw(tempdir);
use IO::Select;
use IO::Socket::INET;
use POSIX qw(WNOHANG _exit);
use Time::HiRes qw(time sleep);

$|= 1;
my $lib= dirname(abs_path(__FILE__));
my ($timeout, $subtests, @scripts)= (10000);
for (@ARGV) {
   if (/\A--timeout=([1-9][0-9]*)\z/) { $timeout= $1 }
   elsif (/\A--subtests=(.*)\z/s) { $subtests= $1 }
   else { push @scripts, $_ }
}
my $start= time;
my $work= tempdir(CLEANUP => 1);
my (%children, $reaper, $finished);

sub diagnostic {
   my ($text)= @_;
   $text =~ s/\s+\z//;
   $text =~ s/^/# /gm;
   print "$text\n";
}

# Every exit goes through here, so no browser or display server is left behind.
sub finish {
   my ($status, $message)= @_;
   diagnostic($message) if defined $message;
   if ($status && -s "$work/log") {
      if (open my $log, '<', "$work/log") {
         local $/;
         diagnostic("Output of the browser and display server:\n" . <$log>);
      }
   }
   stop_children();
   exit $status;
}

sub stop_children {
   my @pids= keys %children;
   kill 'TERM', @pids if @pids;
   my $deadline= time + 0.5;
   while (%children && time < $deadline) {
      for my $pid (keys %children) {
         delete $children{$pid} if waitpid($pid, WNOHANG) != 0;
      }
      sleep 0.01 if %children;
   }
   kill 'KILL', keys %children if %children;
   waitpid($_, 0) for keys %children;
   %children= ();
   # Closing the pipe lets the reaper exit; it has nothing left to do.
   close $reaper if $reaper;
   undef $reaper;
}
$SIG{TERM}= $SIG{INT}= $SIG{HUP}= sub { stop_children(); _exit(2) };

# Children write to a log file, never to our stdout: the TAP stream must stay
# clean, and a pipe inherited by a browser would keep prove waiting for it.
sub spawn {
   my ($name, $env, @command)= @_;
   my $pid= fork;
   defined $pid or finish(1, "Cannot fork for $name: $!");
   if (!$pid) {
      $SIG{$_}= 'DEFAULT' for qw(TERM INT HUP);
      open STDIN, '<', '/dev/null';
      open STDOUT, '>>', "$work/log" or _exit(127);
      open STDERR, '>&', \*STDOUT or _exit(127);
      $ENV{$_}= $env->{$_} for keys %$env;
      no warnings 'exec';
      exec {$command[0]} @command;
      print "Cannot start $name ($command[0]): $!\n";
      _exit(127);
   }
   $children{$pid}= $name;
   syswrite($reaper, "$pid\n") if $reaper;
   return $pid;
}

# A watchdog which outlives us. The test wrapper escalates to SIGKILL after a
# timeout, which no handler can catch; this process is told each PID we start,
# notices our end of the pipe closing, however we died, and removes them.
sub start_reaper {
   pipe(my $read, my $write) or finish(1, "Cannot create pipe: $!");
   my $pid= fork;
   defined $pid or finish(1, "Cannot fork: $!");
   if (!$pid) {
      close $write;
      $SIG{$_}= 'IGNORE' for qw(TERM INT HUP PIPE);
      open STDIN, '<', '/dev/null';
      open STDOUT, '>', '/dev/null';
      open STDERR, '>', '/dev/null';
      my $list= '';
      1 while sysread($read, $list, 4096, length $list);
      my @pids= $list =~ /(\d+)/g;
      if (@pids) {
         kill 'TERM', @pids;
         sleep 0.3;
         kill 'KILL', @pids;
      }
      _exit(0);
   }
   close $read;
   $reaper= $write;
}

sub in_path {
   my ($command)= @_;
   return -x $command if $command =~ m{/};
   return scalar grep { -f "$_/$command" && -x _ } File::Spec->path;
}

# Xvfb picks a free display number itself and writes it to the descriptor
# named by -displayfd once it is ready to accept clients.
sub start_display {
   return $ENV{TESTJS_DISPLAY} if defined $ENV{TESTJS_DISPLAY} && length $ENV{TESTJS_DISPLAY};
   in_path('Xvfb') or finish(1, "Cannot start Xvfb: not installed (or set TESTJS_DISPLAY)");
   pipe(my $read, my $write) or finish(1, "Cannot create pipe: $!");
   fcntl($write, F_SETFD, fcntl($write, F_GETFD, 0) & ~FD_CLOEXEC);
   my $screen= $ENV{TESTJS_SCREEN} || '1024x768x24';
   my $pid= spawn('Xvfb', {}, 'Xvfb', '-displayfd', fileno($write), '-screen', 0, $screen, '-nolisten', 'tcp');
   close $write;
   my $number= '';
   my $select= IO::Select->new($read);
   while ($number !~ /\n/) {
      my $remaining= $start + $timeout / 1000 - time;
      finish(2, "Timeout (${timeout}ms) waiting for Xvfb") if $remaining <= 0;
      next unless $select->can_read($remaining < 0.1? $remaining : 0.1);
      sysread($read, $number, 64, length $number)
         or finish(1, "Xvfb exited without naming a display");
   }
   close $read;
   $number =~ /\A(\d+)/ or finish(1, "Unexpected display number from Xvfb: $number");
   return ":$1";
}

# A new profile for every run: no saved session to restore, no crash dialog
# after the previous run was killed, and no state shared between test files.
# The preferences answer the questions Opera asks a first-time user. Their
# names come from the 9.23 binary; the section each belongs to is not recorded
# there, and a name in the wrong section is ignored, so both are written.
sub start_browser {
   my ($display, $url)= @_;
   my $command= defined $ENV{TESTJS_OPERA} && length $ENV{TESTJS_OPERA}? $ENV{TESTJS_OPERA} : 'opera';
   in_path($command) or finish(1, "Cannot start opera: '$command' is not installed (see TESTJS_OPERA)");
   my $profile= "$work/profile";
   mkdir $profile or finish(1, "Cannot create $profile: $!");
   my $prefs= join '', map { "$_\n" }
      'Accept License=1',
      'Show Startup Dialog=0',
      'Show Default Browser Dialog=0',
      'Show Problem Dialog=0',
      'Show Setupdialog On Start=0',
      'Check For New Opera=0',
      'Show New Opera Dialog=0',
      'Has Shown KDE Shortcut Message=1';
   open my $ini, '>', "$profile/opera6.ini" or finish(1, "Cannot write opera6.ini: $!");
   print {$ini} "Opera Preferences version 2.0\n\n[State]\n$prefs\n[User Prefs]\n$prefs";
   close $ini or finish(1, "Cannot write opera6.ini: $!");
   return spawn('opera', {DISPLAY => $display, HOME => $work, OPERA_PERSONALDIR => $profile},
      $command, '-personaldir', $profile, '-nosession', '-nomail', '-notrayicon', $url);
}

sub html_escape {
   my ($text)= @_;
   $text =~ s/&/&amp;/g; $text =~ s/</&lt;/g; $text =~ s/>/&gt;/g; $text =~ s/"/&quot;/g;
   return $text;
}
sub url_path {
   my ($path)= @_;
   $path =~ s{([^A-Za-z0-9/._~-])}{sprintf '%%%02X', ord $1}ge;
   return $path;
}
sub js_string {
   my ($text)= @_;
   $text =~ s{([^A-Za-z0-9 _.,:/-])}{sprintf '\\u%04x', ord $1}ge;
   return "\"$text\"";
}

# The page pretends to be a file beside the test, which makes that directory
# the base of relative names. A <base> element would not do: Opera 9 ignores
# it when resolving the URL of an XMLHttpRequest.
sub page_path { return dirname($scripts[-1]) . '/.run-opera.html' }

# Files are addressed by absolute path below a prefix which only this page
# knows, so the test's own relative names (TestJGraft.readFile, -load) resolve
# as they do in the other engines without exposing the filesystem to anything
# else on the machine that finds the port.
sub page {
   my ($prefix)= @_;
   my $test= $scripts[-1];
   my $html= "<!DOCTYPE html>\n<html>\n<head>\n<meta http-equiv=\"Content-Type\" content=\"text/html; charset=utf-8\">\n"
      . '<title>' . html_escape($test) . "</title>\n"
      . "</head>\n<body>\n"
      . '<script type="text/javascript">var TestJGraftRun= {report: ' . js_string("$prefix/report")
      . ', subtests: ' . (defined $subtests? js_string($subtests) : 'null') . "};</script>\n";
   my @sources= ("$lib/es3-shim.js", "$lib/browser-client.js", @scripts);
   for my $i (0 .. $#sources) {
      $html .= '<script type="text/javascript" src="' . html_escape($prefix . url_path($sources[$i])) . "\"></script>\n";
      # tap.js is always the first script given to an entrypoint
      $html .= "<script type=\"text/javascript\">TestJGraftClient.configure();</script>\n" if $i == 2;
   }
   return $html . "<script type=\"text/javascript\">TestJGraftClient.start();</script>\n</body>\n</html>\n";
}

sub respond {
   my ($client, $status, $type, $body)= @_;
   print {$client} "HTTP/1.0 $status\r\nContent-Type: $type\r\nContent-Length: " . length($body)
      . "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", $body;
}

# One request per connection. Returns nothing until the request is complete,
# then 1, or a reference to the exit status once the page reports it.
sub serve {
   my ($client, $prefix, $request)= @_;
   my ($head, $body)= $request =~ /\A(.*?)\r?\n\r?\n(.*)\z/s or return;
   return if length($body) < ($head =~ /^Content-Length:\s*(\d+)/mi? $1 : 0);
   my ($method, $target)= $head =~ m{\A(GET|POST) (\S+)} or return respond($client, '400 Bad Request', 'text/plain', '');
   my ($path, $query)= split /\?/, $target, 2;
   $path =~ s/%([0-9A-Fa-f]{2})/chr hex $1/ge;
   index($path, "$prefix/") == 0 or return respond($client, '404 Not Found', 'text/plain', 'Not found');
   $path= substr($path, length $prefix);
   if ($method eq 'POST' && $path eq '/report') {
      print $body;
      respond($client, '200 OK', 'text/plain', 'ok');
      return defined $query && $query =~ /\Adone=(\d+)\z/? [$1] : 1;
   }
   return respond($client, '200 OK', 'text/html; charset=utf-8', page($prefix)) if $path eq page_path();
   my $file;
   return respond($client, '404 Not Found', 'text/plain', 'Not found')
      if $path =~ m{/\.\.?(?:/|\z)} || !-f $path || !open $file, '<:raw', $path;
   local $/;
   respond($client, '200 OK', $path =~ /\.(?:js|t)\z/? 'application/javascript; charset=utf-8'
      : $path =~ /\.css\z/? 'text/css' : $path =~ /\.html?\z/? 'text/html; charset=utf-8'
      : $path =~ /\.json\z/? 'application/json' : 'text/plain; charset=utf-8', scalar <$file>);
   return 1;
}

@scripts or finish(1, "Usage: perl run-opera.pl [--timeout=MS] [--subtests=PATTERN] tap.js [library.js ...] test.t");
for (@scripts) {
   my $path= abs_path($_);
   defined $path && -f $path or finish(1, "Cannot load script: $_");
   $_= $path;
}

open my $random, '<:raw', '/dev/urandom' or finish(1, "Cannot open /dev/urandom: $!");
read($random, my $bytes, 16) == 16 or finish(1, "Cannot read /dev/urandom");
close $random;
my $prefix= '/' . unpack('H*', $bytes);
my $server= IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => 0, Listen => 16, ReuseAddr => 1)
   or finish(1, "Cannot listen on 127.0.0.1: $!");

start_reaper();
my $display= start_display();
my $browser= start_browser($display, 'http://127.0.0.1:' . $server->sockport . $prefix . url_path(page_path()));

# Browsers open several connections at once and may leave one idle, so every
# connection is read as data arrives and none can hold up the others.
my $sockets= IO::Select->new($server);
my %requests;
while (1) {
   for my $socket ($sockets->can_read(0.05)) {
      if ($socket == $server) {
         my $client= $server->accept or next;
         $sockets->add($client);
         $requests{$client}= '';
         next;
      }
      my $got= sysread($socket, $requests{$socket}, 65536, length $requests{$socket});
      my $result= $got? serve($socket, $prefix, $requests{$socket}) : 1;
      next unless $result;
      $sockets->remove($socket);
      delete $requests{$socket};
      close $socket;
      finish($result->[0]? 1 : 0) if ref $result;
   }
   for my $pid (keys %children) {
      next unless waitpid($pid, WNOHANG) == $pid;
      my $name= delete $children{$pid};
      finish(1, "$name exited before the test finished (status " . ($? >> 8) . ($? & 127? ', signal ' . ($? & 127) : '') . ')');
   }
   finish(2, "Timeout (${timeout}ms) waiting for TAP.root.done_testing()")
      if time - $start >= $timeout / 1000;
}
