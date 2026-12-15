//; use lib do { (my $x= __FILE__) =~ s{[^/]+\z}{lib}; $x }; use TestJGraft -load => '../src/JGraft.js';

// Differential test of the array matcher.  Random sequence patterns over short
// arrays are matched by the library and by a brute-force oracle that enumerates
// every complete match and applies the resolution rules of the specification
// literally (position, length, then earliest start, in pre-order).  The captures
// must agree.
TAP(function(t) {
   // the oracle uses ES5 array methods, which Opera 9 does not have
   if (!Array.prototype.forEach) TestJGraftShim.installArrayMethods();
   var seed;
   function rnd(n) { seed= seed * 16807 % 2147483647; return Math.floor(seed / 2147483647 * n); }
   function pick(a){return a[rnd(a.length)]}
   var gid,nm;
   function gen(d,inNear){var r=rnd(d>0?16:5),k,a,i,cfg;
     if(r<3)return pick(['a','b']);
     if(r==3)return ['REP'];
     if(r==4)return pick([['START'],['END'],['REP',rnd(3)],['REP',rnd(2),pick([-1,0,1,2,3])]]);
     if(r<7){a=['SEQ'];for(i=rnd(3);i--;)a.push(gen(d-1,inNear));return a}
     if(r<11){k=rnd(inNear?4:7);cfg=k==0?{}:k==1?'g'+(nm++):k==2?{name:'g'+(nm++),long:false}:k==3?rnd(2)==1:k==4?{near:rnd(7)-2}:k==5?{name:'g'+(nm++),near:rnd(6)-1}:{name:'g'+(nm++),near:rnd(5),long:false};
        a=['GROUP',cfg];for(i=rnd(3)+ (rnd(4)?1:0);i--;)a.push(gen(d-1,inNear||k>3));return a}
     if(r==11){a=['ANY'];for(i=rnd(2)+1;i--;)a.push(gen(d-1,inNear));return a}
     if(r==12){a=['ALL'];for(i=rnd(2)+1;i--;)a.push(gen(d-1,inNear));return a}
     if(r==13){k=rnd(3);a=['REP',k,pick([-1,0,k,k+1,k+2]),gen(d-1,inNear)];return a}
     if(r==14){a=[pick(['CAN','CANT'])];for(i=rnd(2)+1;i--;)a.push(gen(d-1,inNear));return a}
     if(inNear)return 'a';
     a=['NEAR',rnd(6)-1];for(i=rnd(2)+1;i--;)a.push(gen(d-1,true));return a}
   // ---- oracle
   var arr,n,groups;
   function isDir(x){return Array.isArray(x)}
   function cfgOf(e){var c=e[0]=='GROUP'?e[1]:e[0]=='NEAR'?{near:e[1]}:null,r={};
     if(c===null)return r;if(typeof c=='boolean')return{long:c};if(typeof c=='string')c={name:c};
     for(var k in c)r[k]=c[k];if(r.name!==undefined&&r.long===undefined)r.long=true;return r}
   function ends(e,p){var r={},i,j,cur,nxt,k,K,mn,mx,body,acc,x,s;
     function seq(list,from,p){var c={},t;c[p]=1;for(var i=from;i<list.length;i++){t={};for(var q in c)ends(list[i],+q).forEach(function(z){t[z]=1});c=t}return Object.keys(c).map(Number)}
     if(!isDir(e))return p<n&&arr[p]===e?[p+1]:[];
     switch(e[0]){
     case 'START':return p==0?[p]:[];case 'END':return p==n?[p]:[];
     case 'SEQ':return seq(e,1,p);case 'GROUP':return seq(e,2,p);
     case 'NEAR':x=[];for(i=p;i<=n;i++)seq(e,2,i).forEach(function(z){if(x.indexOf(z)<0)x.push(z)});return x;
     case 'ANY':for(i=1;i<e.length;i++)ends(e[i],p).forEach(function(z){r[z]=1});return Object.keys(r).map(Number);
     case 'ALL':x=ends(e[1],p);for(i=2;i<e.length;i++){s=ends(e[i],p);x=x.filter(function(z){return s.indexOf(z)>=0})}return x;
     case 'CAN':return seq(e,1,p).length?[p]:[];case 'CANT':return seq(e,1,p).length?[]:[p];
     case 'REP':mn=e.length>1?e[1]:0;mx=e.length>2?e[2]:e.length>1?mn:-1;if(mx==0)mx=mn;body=e.length>3?e[3]:null;
        K=mx<0?mn+n+2:mx;cur={};cur[p]=1;acc={};
        for(k=0;;k++){if(k>=mn)for(x in cur)acc[x]=1;if(k>=K)break;nxt={};for(x in cur)(body===null?(+x<n?[+x+1]:[]):ends(body,+x)).forEach(function(z){nxt[z]=1});cur=nxt;if(!Object.keys(cur).length)break}
        return Object.keys(acc).map(Number)}
     throw new Error('op '+e[0])}
   function all(e,p){var res=[],c,id;
     function seq(list,from,p){var cur=[{e:p,as:{}}],i,nxt;for(i=from;i<list.length;i++){nxt=[];cur.forEach(function(m){all(list[i],m.e).forEach(function(z){var as={},k;for(k in m.as)as[k]=m.as[k];for(k in z.as)as[k]=z.as[k];nxt.push({e:z.e,as:as})})});cur=dedupe(nxt)}return cur}
     if(!isDir(e))return ends(e,p).map(function(z){return{e:z,as:{}}});
     switch(e[0]){
     case 'SEQ':return seq(e,1,p);
     case 'GROUP':case 'NEAR':
        id=e.__id;
        if(e[0]=='NEAR'){for(var i=p;i<=n;i++)seq(e,2,i).forEach(function(m){var as={},k;for(k in m.as)as[k]=m.as[k];as[id]=[i,m.e];res.push({e:m.e,as:as})});return dedupe(res)}
        return seq(e,2,p).map(function(m){if(id!==undefined)m.as[id]=[p,m.e];return m});
     case 'ALL':var cur=all(e[1],p);for(var j=2;j<e.length;j++){var o=all(e[j],p),nx=[];cur.forEach(function(m){o.forEach(function(z){if(z.e==m.e){var as={},k;for(k in m.as)as[k]=m.as[k];for(k in z.as)as[k]=z.as[k];nx.push({e:m.e,as:as})}})});cur=dedupe(nx)}return cur;
     default:return ends(e,p).map(function(z){return{e:z,as:{}}})}}
   function dedupe(l){var s={},r=[];l.forEach(function(m){var k=m.e+JSON.stringify(Object.keys(m.as).sort().map(function(x){return[x,m.as[x]]}));if(!s[k]){s[k]=1;r.push(m)}});if(r.length>20000)throw{big:1};return r}
   function number(e,tr){ // assign ids to tracked keyed groups in preorder
     var i,c;if(!isDir(e))return;
     if(e[0]=='GROUP'||e[0]=='NEAR'){c=cfgOf(e);if(tr&&(c.near!==undefined||c.long!==undefined)){if(Object.defineProperty)Object.defineProperty(e,'__id',{value:groups.length,enumerable:false,configurable:true});else e.__id=groups.length;groups.push({c:c})}}
     var sub=tr&&(e[0]=='SEQ'||e[0]=='GROUP'||e[0]=='NEAR'||e[0]=='ALL');
     for(i=1;i<e.length;i++)if(!(i==1&&(e[0]=='GROUP'||e[0]=='NEAR'))&&!(e[0]=='REP'&&i<3))number(e[i],sub)}
   function oracle(pat,a,is){arr=a;n=a.length;groups=[];var root=['SEQ'].concat(pat);number(root,true);
     var ms=all(root,0).filter(function(m){return !is||m.e==n});if(!ms.length)return false;
     function vec(m){var v=[],i,g,s;
       for(i=0;i<groups.length;i++){g=groups[i];if(g.c.near!==undefined){s=m.as[i];v.push(Math.abs(s[0]-(g.c.near<0?g.c.near+n:g.c.near)))}}
       for(i=0;i<groups.length;i++){g=groups[i];if(g.c.long!==undefined){s=m.as[i];v.push(g.c.long?-(s[1]-s[0]):s[1]-s[0])}}
       for(i=0;i<groups.length;i++)v.push(m.as[i][0]);return v}
     function cmp(a,b){for(var i=0;i<a.length;i++)if(a[i]!=b[i])return a[i]-b[i];return 0}
     var best=null,bv,caps=null,amb=false;
     ms.forEach(function(m){var v=vec(m);if(!best||cmp(v,bv)<0){best=m;bv=v}});
     ms.forEach(function(m){if(cmp(vec(m),bv)==0){var c={};groups.forEach(function(g,i){if(g.c.name!==undefined)c[g.c.name]={path:[],ofs:m.as[i][0],len:m.as[i][1]-m.as[i][0],lim:m.as[i][1]}});var j=JSON.stringify(c);if(caps===null)caps=j;else if(caps!==j)amb=true}});
     if(amb)throw new Error('oracle ambiguous');return JSON.parse(caps)}
   function canon(x){if(Array.isArray(x))return x.map(canon);if(x&&typeof x=='object'){var r={};Object.keys(x).sort().forEach(function(k){r[k]=canon(x[k])});return r}return x}
      function fuzz(start, count) {
      var i, j, pat, a, is, want, got, bad= [], matched= 0;
      seed= start;
      for (i= 0; i < count; i++) {
         nm= 0; pat= []; for (j= rnd(4) + 1; j--;) pat.push(gen(3, false));
         a= []; for (j= rnd(7); j--;) a.push(pick(['a', 'a', 'b'])); is= rnd(3) == 0;
         try { want= oracle(pat, a, is); } catch (e) { if (e.big) continue; throw e; }
         try { got= new JGraft(['JGRAFT', {v: 1}, ['COPY', ['CAPTURE', [is? 'IS' : 'HAS', [pat]]], ['NODE']]]).apply(a); }
         catch (e2) { got= 'ERR ' + (e2.code || e2); }
         if (want) matched++;
         if (JSON.stringify(canon(got)) !== JSON.stringify(canon(want)))
            bad.push('is=' + is + ' array ' + JSON.stringify(a) + ' pattern ' + JSON.stringify(pat) + ' want ' + JSON.stringify(want) + ' got ' + JSON.stringify(got));
      }
      t.ok(!bad.length, 'seed ' + start + ': ' + count + ' patterns, ' + matched + ' matching, agree with the oracle');
      for (j= 0; j < bad.length && j < 3; j++) t.note(bad[j]);
   }
   fuzz(11, 700);
   fuzz(22, 700);
   t.done_testing();
});
