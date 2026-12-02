//; use lib do { (my $x= __FILE__) =~ s{[^/]+\z}{lib}; $x }; use TestJGraft -load => '../src/JGraft.js';

// Randomised editing grafts.  Each graft is grown one action at a time, taking
// paths from the current output so that most actions succeed.  Whatever the
// outcome, the input must be unchanged, and a successful result must equal the
// result of the same graft applied with {clone: true} to a private copy.
TAP(function(t) {
   var seed;
   function rnd(n) { seed= seed * 16807 % 2147483647; return Math.floor(seed / 2147483647 * n); }
   function pick(a){return a[rnd(a.length)]}
   function mk(){return {a:{b:[{c:1},{e:2},[5,6]],e:{h:{x:1},c:[1,2]}},h:[1,[2,3],{a:4}],c:{a:{b:{c:{x:[0]}}}},x:'s'}}
   function realPath(v,ns){var p=[ns],d=rnd(5),k;while(d--&&v&&typeof v=='object'){if(Object.prototype.toString.call(v) == "[object Array]"){if(!v.length)break;k=rnd(v.length);if(!rnd(6))k=k-v.length;}else{k=Object.keys(v);if(!k.length)break;k=pick(k)}p.push(k);v=v[k]}return p}
   function destPath(v,ns){var p=realPath(v,ns),r=rnd(6);if(r==0)p.push(pick(['n1','n2']));else if(r==1)p.push(false);else if(r==2)p.push(pick(['n1','n2']),pick(['m',0]));return p}
   function sPath(){var p=['STASH',pick(['s','t'])];if(!rnd(3))p.push(pick(['a','b',0]));return p}
   function tPath(){var p=['TEMP',pick(['s','t'])];if(!rnd(3))p.push(pick(['a','b',0]));return p}
   function src(cur){var r=rnd(6);return r<4?realPath(cur,'NODE'):r<5?sPath():tPath()}
   function dst(cur){var r=rnd(6);return r<4?destPath(cur,'NODE'):r<5?sPath():tPath()}
   function value(cur,d){var r=rnd(9);if(r<1)return rnd(10);if(r<5)return src(cur);if(r==5)return {k:d?value(cur,d-1):1};if(r==6)return [[d?value(cur,d-1):2,src(cur)]];if(r==7)return ['SLICE',{ofs:0,base:['VAL',src(cur)]}];return ['SLICE',{ofs:0},src(cur)]}
   function half(p){if(typeof p[p.length-1]=='number'&&!rnd(2)){p=p.slice();p[p.length-1]+=pick([-0.5,0.5]);}return p}
   function action(cur){var r=rnd(10),i,a;
     if(r<4){a=['COPY'];for(i=rnd(2)+1;i--;)a.push(value(cur,2),dst(cur));return a}
     if(r<8){a=['MOVE'];for(i=rnd(3)+1;i--;)a.push(rnd(9)?src(cur):null,rnd(9)?half(dst(cur)):null);return a}
     // a span of the current node, of a node below it, or of something reached through a stash reference
     r=rnd(6);a=r<1?rnd(2):r<2?[[rnd(2),rnd(2)]]:{ofs:rnd(2),len:rnd(2)};
     if(r>1){if(r>4)a.base=['VAL',sPath()];if(rnd(4))a.path=[realPath(r>4?null:cur,'NODE').slice(1)];}
     return ['SPLICE',a,rnd(3)?value(cur,1):pick(['p','q'])]}
      function fuzz(start, rounds, len) {
      var bad= [], acc= 0, r, j, g, inp, before, out, out2, cand, cur, e1;
      seed= start;
      for (r= 0; r < rounds; r++) {
         g= ['JGRAFT', {v: 1}]; cur= mk();
         for (j= 0; j < len; j++) {
            cand= g.concat([action(cur)]);
            inp= mk(); before= JSON.stringify(inp); out= e1= undefined;
            try { out= new JGraft(cand).apply(inp); } catch (e) { e1= e.code || ('CRASH ' + e); }
            if (JSON.stringify(inp) !== before) bad.push('input mutated: ' + JSON.stringify(cand));
            if (e1 && /CRASH/.test(e1)) bad.push(e1 + ': ' + JSON.stringify(cand));
            if (e1) continue;
            try { out2= new JGraft(cand).apply(mk(), {clone: true}); } catch (e2) { out2= 'ERR ' + e2; }
            if (JSON.stringify(out) !== JSON.stringify(out2)) bad.push('shared and private results differ: ' + JSON.stringify(cand));
            g= cand; cur= out; acc++;
            if (cur === null || typeof cur != 'object') break;
         }
      }
      t.ok(!bad.length, 'seed ' + start + ': ' + acc + ' accepted actions without a violation');
      for (j= 0; j < bad.length && j < 3; j++) t.note(bad[j]);
   }
   fuzz(1, 40, 25);
   fuzz(2, 40, 25);
   fuzz(3, 40, 25);
   t.done_testing();
});
