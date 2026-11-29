'use strict';
/* =====================================================================
   バランス検証：対戦を画面なしで回す
   rules → units → common → engine → cpu の後に読み込む（sim-worker.js から importScripts）。
   両陣営とも CPU（つよい）。act() と同じく ACTIONS を cpuDecide() の手で動かす。
   - シンプルルール：simPair(a,b,n,handicap) … 1騎同士
   - チームバトル  ：simTeam(t,n,pool,full) … t ＋ランダムな味方 vs 同じ合計コスト・同じ人数のランダムな編成
     （full=true なら味方の合計コストが上限ちょうどの編成だけ使う。t は相手側には入らない）
   ===================================================================== */

const SIM_TURN_LIMIT = 100;   // これを超えたら引き分け
if(typeof CPU_LOOKAHEAD!=='undefined') CPU_LOOKAHEAD=false; // 既定は先読みなしの「つよい」（先読みありだと1試合が数十倍遅い。これまでの検証結果とも揃う）
const SIM_LEVEL = 'hard';
const SIM_LEVEL_LOOK = 'hard+'; // 「つよい（先読みあり）」。ゲームの「つよい」と同じ強さ。cpu.js の CPU_LOOKAHEAD を試合ごとに切り替える擬似レベル（1試合が数十倍遅い）     // 両陣営の CPU の強さ（cpu.js の CPU_LEVELS。expert は先読みで重いので使わない。変えたら editor-sim.js の説明文も）
const SIM_STEP_LIMIT = 30000; // 念のための無限ループ止め

// picks=[[id..],[id..]] で1試合。結果は陣営0 視点
// mpicks=[マスターID|null, ...]（マスターのあるルールだけ）、level=CPUの強さ（省略時 SIM_LEVEL）
// detail=true なら、解析用にキャラごとの記録（SIM_UCOLS の順の配列）とチェイン回数も返す（units[陣営][並び順]、chains[陣営]=[R,B,G,ブレイブ]）
const SIM_UCOLS=['id','dealt','taken','maxHit','kills','attacks','crits','ults','skills','blocked','ascT','koT','hp'];
// level は陣営ごとの配列 [陣営0, 陣営1] でもよい（先読みなし）。boost＝陣営ごとの常時補正 [b0,b1]（ボス戦。engine.js の G.boost）
function simGame(picks,rule,handicap,mpicks,level,detail,boost){
  newGame({rule, handicap});
  const lvs=Array.isArray(level)?level:null, look=level===SIM_LEVEL_LOOK;
  if(typeof CPU_LOOKAHEAD!=='undefined') CPU_LOOKAHEAD=look; // 'hard+' だけ先読みあり。それ以外は先読みなし
  applyMode({mode:'cpu', level:lvs?lvs[0]:look?'hard':(level||SIM_LEVEL), cpu:[true,true], names:['A','B']});
  if(lvs) G.levels=lvs.slice();
  if(boost) G.boost=boost.map(b=>b?{...b}:null);
  G.picks=picks.map(p=>p.slice()); if(mpicks) G.mpicks=mpicks.slice(); G.phase='init';
  startGame();
  const first=G.cur; let steps=0;
  const ascT={}, koT={}, mark=()=>G.players.forEach(P=>P.party.forEach(u=>{ if(u.asc&&ascT[u.uid]==null) ascT[u.uid]=G.turn; if(u.out&&koT[u.uid]==null) koT[u.uid]=G.turn; })); // 再臨・戦闘不能になったターン（開始時から再臨済みは1）
  if(detail) mark();
  while(G.phase!=='over' && G.turn<=SIM_TURN_LIMIT && steps++<SIM_STEP_LIMIT){
    if(lvs) G.level=lvs[actor()];
    const s=cpuDecide(); if(!s) break;
    ACTIONS[s[0]](s[1]||{});
    FXQ.length=0; FXHIDE.clear(); // 演出は使わないので溜めない
    if(G.log.length>400) G.log.length=0;
    if(detail) mark();
  }
  const asc=[0,1].map(p=>G.players[p].party[0].asc);
  const S=u=>(G.stats&&G.stats[u.uid])||{};
  const extra=detail?{ units:G.players.map(P=>P.party.map(u=>[u.def,S(u).dealt||0,S(u).taken||0,S(u).maxHit||0,S(u).kills||0,S(u).attacks||0,S(u).crits||0,S(u).ults||0,S(u).skills||0,S(u).blocked||0,ascT[u.uid]??null,koT[u.uid]??null,Math.max(0,u.hp)])),
    chains:[0,1].map(p=>{ const c=(G.chains&&G.chains[p])||{}; return [c.R||0,c.B||0,c.G||0,c.brave||0]; }) }:null;
  return { ...extra, winner:G.phase==='over'?G.winner:null, turns:G.turn, first, asc, dealt:G.dealt.slice(),
    out0:G.players[0].party.map(u=>u.out), out1:G.players[1].party.map(u=>u.out) };
}
const simErr = (r,e)=>{ r.errors++; r.errMsg=r.errMsg||String(e&&e.message||e); };

// シンプルルール：n試合を集計（a 視点）
function simPair(a,b,n,handicap){
  const r={a,b,n,win:0,lose:0,draw:0,turns:0,firstWin:0,firstGames:0,ascA:0,ascB:0,dealtA:0,dealtB:0,errors:0};
  for(let i=0;i<n;i++){
    let g;
    try{ g=simGame([[a],[b]],'simple',handicap); }catch(e){ simErr(r,e); continue; }
    if(g.winner===0) r.win++;
    else if(g.winner===1) r.lose++;
    else r.draw++;
    if(g.first===0){ r.firstGames++; if(g.winner===0) r.firstWin++; }
    r.turns+=g.turns; r.ascA+=g.asc[0]; r.ascB+=g.asc[1]; r.dealtA+=g.dealt[0]; r.dealtB+=g.dealt[1];
  }
  return r;
}

// ---------- チームバトル ----------
// pool のユニットから、合計コストが上限以内の1〜3騎の組み合わせをすべて列挙
function simCombos(pool){
  const ds=pool.map(D).filter(Boolean), max=RULESETS.team.partyMax, out=[];
  const rec=(start,cur,cost)=>{
    if(cur.length) out.push({ids:cur.map(d=>d.id),cost});
    if(cur.length>=max) return;
    for(let i=start;i<ds.length;i++){ const c=cost+ds[i].cost; if(c<=RULES.costCap) rec(i+1,[...cur,ds[i]],c); }
  };
  rec(0,[],0);
  return out;
}
// t の味方編成と相手編成の候補。味方はできるだけ多い人数（通常3騎）、相手は t を含まず「合計コストが同じ・同じ人数」
function simTeamPlan(t,pool,full){
  const all=simCombos(pool), mine=all.filter(c=>c.ids.includes(t)), foes=all.filter(c=>!c.ids.includes(t));
  const key=c=>`${c.ids.length}|${c.cost}`, byKey={};
  foes.forEach(c=>(byKey[key(c)]=byKey[key(c)]||[]).push(c));
  let ok=mine.filter(c=>byKey[key(c)]);
  if(full&&ok.some(c=>c.cost===RULES.costCap)) ok=ok.filter(c=>c.cost===RULES.costCap);
  // 3騎（partyMax）の編成だけ。人数が足りない編成（5コスト2騎など）は使わない
  return { allies:ok.filter(c=>c.ids.length===RULESETS.team.partyMax), byKey, key };
}
const simPick = a=>a[Math.floor(Math.random()*a.length)];
const simByHp = ids=>ids.slice().sort((a,b)=>D(b).hp-D(a).hp); // CPU の編成と同じく HP が高い順

function simTeam(t,n,pool,full){
  const r={t,n,win:0,lose:0,draw:0,turns:0,firstWin:0,firstGames:0,tOut:0,dealt:0,taken:0,errors:0,size:0,
    ally:{}, foe:{}, cost:{}, none:false};
  const plan=simTeamPlan(t,pool,full);
  if(!plan.allies.length){ r.none=true; return r; }
  r.size=plan.allies[0].ids.length;
  const add=(m,k,w)=>{ const x=m[k]||(m[k]={g:0,w:0}); x.g++; x.w+=w; };
  for(let i=0;i<n;i++){
    const me=simPick(plan.allies), op=simPick(plan.byKey[plan.key(me)]);
    const mine=simByHp(me.ids);
    let g;
    try{ g=simGame([mine,simByHp(op.ids)],'team',false); }catch(e){ simErr(r,e); continue; }
    const w=g.winner===0?1:g.winner===1?0:.5;
    if(g.winner===0) r.win++; else if(g.winner===1) r.lose++; else r.draw++;
    if(g.first===0){ r.firstGames++; r.firstWin+=w; }
    r.turns+=g.turns; r.dealt+=g.dealt[0]; r.taken+=g.dealt[1];
    if(g.out0[mine.indexOf(t)]) r.tOut++;
    me.ids.filter(id=>id!==t).forEach(id=>add(r.ally,id,w));
    new Set(op.ids).forEach(id=>add(r.foe,id,w));
    add(r.cost,me.cost,w);
  }
  return r;
}

// ---------- 指定した2つの編成の対戦（バランス検証ページ balance.html 用） ----------
// A,B = {ids:[サーヴァントID...], m:マスターID|null}。n試合（半分ずつ陣営を入れ替える）。結果は A 視点
// detail=true なら r.games に1試合ごとの記録を入れる：{w:Aの勝ち1/負け0/引分null, f:Aが先攻なら1, t:ターン数, u:[Aのキャラ記録, Bのキャラ記録], c:[Aのチェイン, Bのチェイン]}
function simMatchup(rule,A,B,n,handicap,level,detail){
  const r={n,win:0,lose:0,draw:0,turns:0,firstWin:0,firstGames:0,dealtA:0,dealtB:0,aOut:0,aN:A.ids.length,errors:0};
  for(let i=0;i<n;i++){
    const sw=i%2===1, P=sw?[B,A]:[A,B];
    let g;
    try{ g=simGame(P.map(x=>x.ids),rule,handicap,P.map(x=>x.m||null),level,detail); }catch(e){ simErr(r,e); continue; }
    const me=sw?1:0, w=g.winner===null?null:(g.winner===me?0:1);
    if(detail) (r.games||(r.games=[])).push({w:w===null?null:1-w, f:g.first===me?1:0, t:g.turns, u:[g.units[me],g.units[1-me]], c:[g.chains[me],g.chains[1-me]]});
    if(w===0) r.win++; else if(w===1) r.lose++; else r.draw++;
    if(g.first===me){ r.firstGames++; if(w===0) r.firstWin++; }
    r.turns+=g.turns; r.dealtA+=g.dealt[me]; r.dealtB+=g.dealt[1-me];
    r.aOut+=(sw?g.out1:g.out0).filter(Boolean).length;
  }
  return r;
}

// ---------- ボス戦（ボスレイド・聖杯戦争のボス。エディタの「ボス化テスト」・tools/boss-check.js 用） ----------
// boss＝ボスのID / cfg＝{hp, atk, np, acts, level}（ステージの設定。level＝ボス側の CPU の強さ）/ pool＝自軍に使うID / bossHp＝ボス補正（%）を試す値（省略時はデータの値）
// 自軍は boss を含まない3騎の編成のうち、合計コストがいちばん高いもの（ふつうは上限ちょうど）からランダム。自軍の CPU は SIM_LEVEL。結果は自軍（陣営0）視点
// ボス側の CPU の強さ。expert（ルナティック）は先読みで1試合が数十倍遅いので、つよい（先読みなし）で代わりに測る
const simBossLevel = lv=>!lv||lv==='expert'?SIM_LEVEL:lv;
function simBossPlan(boss,pool){
  const all=simCombos(pool.filter(id=>id!==boss)).filter(c=>c.ids.length===RULESETS.team.partyMax), top=Math.max(0,...all.map(c=>c.cost));
  return all.filter(c=>c.cost===top);
}
function simBoss(boss,cfg,n,pool,bossHp){
  const r={t:boss,n,win:0,lose:0,draw:0,turns:0,errors:0,dealt:0,taken:0,bossLeft:0,ally:{},none:false};
  const plan=simBossPlan(boss,pool), d=D(boss);
  if(!plan.length||!d){ r.none=true; return r; }
  const c=bossHp==null?d:{...d,bossHp}, foe=bossFoe(c,cfg,RULESETS.team.partyMax), lv=simBossLevel(cfg.level);
  r.adj=bossAdjText(c); r.atk=foe.atk; r.np=foe.np; // 攻撃・NP（難易度の値＋キャラの補正）
  r.bossHp=bossHp==null?(d.bossHp==null?100:d.bossHp):bossHp; r.hp=d.hp+foe.hp;
  for(let i=0;i<n;i++){
    const me=simPick(plan);
    let g;
    try{ g=simGame([simByHp(me.ids),[boss]],'team',false,null,[SIM_LEVEL,lv],false,[null,foe]); }catch(e){ simErr(r,e); continue; }
    const w=g.winner===0?1:g.winner===1?0:.5;
    if(g.winner===0) r.win++; else if(g.winner===1) r.lose++; else r.draw++;
    r.turns+=g.turns; r.dealt+=g.dealt[0]; r.taken+=g.dealt[1];
    if(g.winner!==0) r.bossLeft+=Math.max(0,G.players[1].party[0].hp)/Math.max(1,maxHp(G.players[1].party[0]));
    me.ids.forEach(id=>{ const x=r.ally[id]||(r.ally[id]={g:0,w:0}); x.g++; x.w+=w; });
  }
  return r;
}
