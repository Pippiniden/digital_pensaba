// ボス化の勝率：ボスレイド・聖杯戦争のボスになるキャラ（コスト RAID.minCost 以上とエネミー専用のボス）ごとに、
// ボスにしたときの自軍の勝率を測る。--fit でキャラごとのボス補正（bossHp＝HPの増えるぶんの割合 %）を目標の勝率に合わせて探す
//
//   node tools/boss-check.js                    ボスレイド ノーマルの最終ステージの設定で、ボス候補全員を測る（1キャラ 600試合）
//   node tools/boss-check.js -d hard -s 1       難易度（easy / normal / hard / lunatic）・ステージ（1〜）
//   node tools/boss-check.js --rogue normal     聖杯戦争のボスの設定（難易度）で測る（自軍は3騎・報酬なし）
//   node tools/boss-check.js --only kou,hime    測るキャラを絞る
//   node tools/boss-check.js --fit              目標の勝率になるボス補正を探す（既定の目標＝今の値で測った勝率の中央値。--target 60 で指定）
//   node tools/boss-check.js --fit --target 42.5 --band 40,45   自軍勝率 40〜45% に入っているボスはそのまま、外れたボスだけ 42.5% に合わせる
//   node tools/boss-check.js --fit --write      見つけた値を js/units.js の bossHp に書き込む（unitsToJS で書き出し直す。100 なら項目を消す）
//   node tools/boss-check.js -n 1000            1回の測定の試合数
// 自動調整で動かすのは bossHp（HPの増えるぶん）だけ。攻撃・NP の補正（bossAtk / bossNp / bossNpStart）はエディタで手入力する（測定には入る）
//
// 自軍：ボス以外の今のキャラ（エネミー専用は除く）から、合計コストがいちばん高い3騎の編成をランダムに。CPU は自軍「つよい（先読みなし）」、ボスはステージの強さ。
// 勝率はコンティニューなしの1戦ごと。人が遊ぶときの手応えとは少しずれるので目安にする。
'use strict';
const fs=require('fs'), vm=require('vm'), path=require('path'), os=require('os'), cp=require('child_process');
const argv=process.argv.slice(2), opt=(...names)=>{ const i=argv.findIndex(a=>names.includes(a)); return i<0?null:argv[i+1]; }, flag=n=>argv.includes(n);
const N=Math.max(20,Number(opt('-n','--games'))||600), ROGUE_D=opt('--rogue'), DIFF=opt('-d','--diff')||'normal', STAGE=Number(opt('-s','--stage'))||0;
const ONLY=(opt('--only')||'').split(',').filter(Boolean), FIT=flag('--fit'), TARGET=opt('--target')!=null?Number(opt('--target'))/100:null, WRITE=flag('--write');
const BAND=opt('--band')?opt('--band').split(',').map(x=>Number(x)/100):null; // [下限, 上限]：この中に入っているボスは調整しない

function load(){
  const store=()=>({getItem(){return null},setItem(){},removeItem(){}});
  const ctx={console,Math,Date,JSON,localStorage:store(),sessionStorage:store(),document:{},setTimeout(){return 0},clearTimeout(){}};
  ctx.window=ctx; vm.createContext(ctx);
  const dir=path.join(__dirname,'..','js');
  let src='';
  for(const f of ['rules','units','masters','common','engine','cpu','sim']) src+=fs.readFileSync(path.join(dir,f+'.js'),'utf8')+'\n;\n';
  vm.runInContext(src+'function render(){}\n',ctx,{filename:'game.js'});
  return ctx;
}
const run=(ctx,code)=>vm.runInContext(code,ctx);

if(flag('--worker')){
  const ctx=load();
  process.on('message',job=>process.send(run(ctx,`(()=>{ const j=${JSON.stringify(job)};
    const r=simBoss(j.t,j.cfg,j.n,j.pool,j.bossHp); return {t:r.t,n:r.n,win:r.win,draw:r.draw,errors:r.errors,errMsg:r.errMsg,turns:r.turns,hp:r.hp,bossHp:r.bossHp,none:r.none,bossLeft:r.bossLeft}; })()`)));
  return;
}

const ctx=load();
const info=run(ctx,`(()=>{
  const rogue=${JSON.stringify(ROGUE_D)};
  const C=rogue?ROGUE:RAID, df=C.diffs[rogue||${JSON.stringify(DIFF)}];
  if(!df) return {error:'難易度が見つかりません：'+(rogue||${JSON.stringify(DIFF)})+'（'+Object.keys(C.diffs).join(' / ')+'）'};
  const i=rogue?df.levels.length-1:Math.min(df.levels.length,Math.max(1,${STAGE}||df.levels.length))-1;
  const cfg={...bossCfg({kind:rogue?'rogue':'raid'},df,i), level:df.levels[i]};
  const list=ALL_UNITS.filter(u=>!u.wip);
  return {cfg, label:(rogue?'聖杯戦争 ':'ボスレイド ')+df.name+' ステージ'+(i+1), bosses:bossCands(list).map(d=>({id:d.id,name:d.name,cost:d.cost,hp:d.hp,bossHp:d.bossHp})),
    pool:list.filter(u=>!u.enemy&&!u.spells).map(u=>u.id)};
})()`);
if(info.error){ console.error(info.error); process.exit(1); }
const bosses=info.bosses, shown=b=>!ONLY.length||ONLY.includes(b.id); // 中央値（既定の目標）は --only に関係なく全員で出す
if(!bosses.some(shown)){ console.error('測るキャラがいません'); process.exit(1); }

// 並列：1回の測定（キャラ・ボス補正・試合数）を小分けにして子プロセスに配る
const W=Math.max(1,(os.cpus().length||2)-1), ws=[], idle=[], queue=[];
for(let i=0;i<W;i++){ const w=cp.fork(__filename,['--worker']); ws.push(w); idle.push(w);
  w.on('message',r=>{ const cb=w.cb; w.cb=null; idle.push(w); pump(); cb(r); }); }
function pump(){ while(idle.length&&queue.length){ const w=idle.pop(), [job,cb]=queue.shift(); w.cb=cb; w.send(job); } }
const part=(job)=>new Promise(res=>{ queue.push([job,res]); pump(); });
async function measure(b,bossHp){
  const parts=Math.max(1,Math.min(W,Math.floor(N/50))), rs=await Promise.all(Array.from({length:parts},(_,p)=>part({t:b.id,cfg:info.cfg,pool:info.pool,bossHp,n:Math.floor(N/parts)+(p<N%parts?1:0)})));
  const s={n:0,win:0,draw:0,errors:0,turns:0,bossLeft:0,hp:rs[0].hp,bossHp:rs[0].bossHp,none:rs[0].none,errMsg:rs.map(r=>r.errMsg).find(Boolean)};
  rs.forEach(r=>['n','win','draw','errors','turns','bossLeft'].forEach(k=>s[k]+=r[k]||0));
  s.g=s.n-s.errors; s.p=(s.win+s.draw/2)/Math.max(1,s.g); return s;
}
// 目標の勝率になるボス補正を二分法で探す（ボス補正が大きいほどボスが硬く、自軍の勝率は下がる）。BOSS_HP_MAX まで・5刻み
async function fit(b,target){
  let lo=0, hi=run(ctx,'BOSS_HP_MAX'), best=null;
  const at=async v=>{ const s=await measure(b,v); if(!best||Math.abs(s.p-target)<Math.abs(best.p-target)) best=s; return s; };
  const top=await at(hi); if(top.p>target) return {v:hi, s:top, edge:'max'};
  const low=await at(lo); if(low.p<target) return {v:lo, s:low, edge:'min'};
  while(hi-lo>5){ const m=Math.round((lo+hi)/2/5)*5||5; if(m<=lo||m>=hi) break; const s=await at(m); if(s.p>target) lo=m; else hi=m; }
  return {v:best.bossHp, s:best};
}

const pct=p=>`${(p*100).toFixed(1)}%`, ci=(p,n)=>`±${(196*Math.sqrt(p*(1-p)/Math.max(1,n))).toFixed(1)}`;
const pad=(s,n)=>{ s=String(s); const w=[...s].reduce((a,c)=>a+(c.charCodeAt(0)>255?2:1),0); return s+' '.repeat(Math.max(0,n-w)); };
(async()=>{
  const t0=Date.now();
  console.log(`# ボス化の勝率（${info.label}：HP倍率${info.cfg.hp}・攻撃+${info.cfg.atk||0}・NP+${info.cfg.np||0}%・行動+${info.cfg.acts||0}・ボスの強さ ${info.cfg.level}${info.cfg.level==='expert'?'→hard で代用（先読みは重いため）':''}）  1回 ${N}試合`);
  console.log('自軍の勝率（高いほどボスが弱い）。ボス補正＝HPの増えるぶんの割合（%）\n');
  const cur=[];
  for(const b of bosses){ const s=await measure(b); cur.push({b,s}); if(s.none) continue;
    console.error(`  ${b.name} ${pct(s.p)}`); }
  const ok=cur.filter(x=>!x.s.none).sort((a,b)=>a.s.p-b.s.p);
  const med=ok.length?ok[Math.floor(ok.length/2)].s.p:.5, target=TARGET??med;
  console.log(`${pad('キャラ',22)} C  元HP ボス補正 ボスHP   自軍勝率         平均T  負けたときのボス残りHP`);
  for(const {b,s} of ok.filter(x=>shown(x.b))) console.log(`${pad(b.name,22)} ${b.cost} ${String(b.hp).padStart(5)} ${String(s.bossHp).padStart(6)}% ${String(s.hp).padStart(6)}   ${pad(pct(s.p)+' '+ci(s.p,s.g),15)} ${(s.turns/Math.max(1,s.g)).toFixed(1).padStart(5)}  ${s.g-s.win-s.draw?pct(s.bossLeft/Math.max(1,s.g-s.win)):'-'}`);
  cur.filter(x=>x.s.none&&shown(x.b)).forEach(({b})=>console.log(`${b.name}：自軍の3騎の編成を組めないため測れません`));
  const errs=cur.reduce((a,x)=>a+x.s.errors,0); if(errs) console.log(`\n⚠ ${errs}試合でエラー：${cur.map(x=>x.s.errMsg).find(Boolean)}`);
  console.log(`\n中央値 ${pct(med)}`);
  if(FIT){
    console.log(`\n## ボス補正の調整（目標の自軍勝率 ${pct(target)}${TARGET==null?'＝中央値':''}）\n`);
    const found={};
    if(BAND) console.log(`（${pct(BAND[0])}〜${pct(BAND[1])} に入っているボスは調整しない）\n`);
    for(const {b,s} of ok.filter(x=>shown(x.b))){
      if(BAND&&s.p>=BAND[0]&&s.p<=BAND[1]){ console.log(`${pad(b.name,22)} ${String(s.bossHp).padStart(4)}%   自軍勝率 ${pct(s.p)}（範囲内）`); continue; }
      const f=await fit(b,target); found[b.id]=f.v;
      console.log(`${pad(b.name,22)} ${String(s.bossHp).padStart(4)}% → ${String(f.v).padStart(4)}%   自軍勝率 ${pct(s.p)} → ${pct(f.s.p)}${f.edge==='max'?'（上限でもまだ弱い）':f.edge==='min'?'（HPを増やさなくてもまだ強い：HP以外の調整が必要）':''}`);
    }
    if(WRITE){
      const n=run(ctx,`(()=>{ const f=${JSON.stringify(found)}; const us=normalizeUnits(DEFAULT_UNITS); let n=0;
        us.forEach(u=>{ if(u.id in f){ if(f[u.id]===100) delete u.bossHp; else u.bossHp=f[u.id]; n++; } }); globalThis.__OUT=unitsToJS(us); return n; })()`);
      fs.writeFileSync(path.join(__dirname,'..','js','units.js'),run(ctx,'__OUT'));
      console.log(`\njs/units.js に ${n}騎ぶんの bossHp を書き込みました。`);
    } else console.log('\nunits.js の各キャラに "bossHp":値 を書く（100なら書かない）か、エディタの「ボス補正」に入れてください（--write で自動で書き込み）。');
  }
  console.log(`\n（${((Date.now()-t0)/1000).toFixed(0)}秒）`);
  ws.forEach(w=>w.kill());
})();
