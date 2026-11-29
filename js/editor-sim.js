'use strict';
/* =====================================================================
   エディタ：バランス検証（自動対戦）
   - 編集中のデータ（units）で、両者 CPU（つよい）の対戦を js/sim-worker.js に回させる
   - シンプル（1対1）：対象＝選択中のキャラ vs 他キャラ ／ 全キャラ総当たり。範囲＝同コストのみ ／ 全コスト（ハンデ戦 ON/OFF）
   - チーム（3対3）：対象キャラ＋ランダムな味方 vs 同じ合計コスト・同じ人数のランダムな編成（対象は相手側に入らない）。
     全キャラ＝キャラごとに同じ検証をして勝率で並べる
   - 除外：特殊なキャラ（例：NP獲得が特殊なメディア）を相手・総当たりから外す。選択はブラウザに保存
   ===================================================================== */

const SIM = { rule:'team', target:'sel', range:'same', handicap:true, full:false, n:500, run:null, res:null };
const SIM_NS = [100,300,500,1000,3000];
const SIM_EXCL_KEY = 'pencilduel.simExclude';
SIM.exclOpen = false;
SIM.excl = new Set(readJSON(SIM_EXCL_KEY)||[]);
const simExcluded = u=>SIM.excl.has(u.id)||!!u.enemy; // エネミー専用は対戦検証に入れない

const simDlg = ()=>document.querySelector('#simdlg');
const simU = id=>units.find(u=>u.id===id);
const simRate = r=>(r.win+r.draw/2)/Math.max(1,r.n-r.errors);
const simPct = p=>`${Math.round(p*100)}%`;
const simCi = (p,n)=>Math.round(196*Math.sqrt(p*(1-p)/Math.max(1,n)));
// 勝率の評価：同コストなら 50% からのずれ、別コストは参考表示のみ
function simGrade(p,same){
  if(!same) return '';
  const d=Math.abs(p-.5); return d<=.1?'ok':d<=.2?'wrn':'bad';
}

function simPairs(){
  const ok=u=>u&&u.id;
  if(SIM.target==='all'){
    const ps=[];
    for(let i=0;i<units.length;i++) for(let j=i+1;j<units.length;j++){
      const a=units[i], b=units[j];
      if(ok(a)&&ok(b)&&!simExcluded(a)&&!simExcluded(b)&&(SIM.range==='all'||a.cost===b.cost)) ps.push([a.id,b.id]);
    }
    return ps;
  }
  const t=cur(); if(!t) return [];
  return units.filter(u=>u!==t&&u.id!==t.id&&!simExcluded(u)&&(SIM.range==='all'||u.cost===t.cost))
    .sort((a,b)=>a.cost-b.cost||units.indexOf(a)-units.indexOf(b)).map(u=>[t.id,u.id]);
}

// チーム：対象キャラと、味方・相手に使うキャラ（除外したキャラは使わない。選択中の対象だけは除外していても使う）
function simTeamJob(){
  const ok=units.filter(u=>u&&u.id&&!simExcluded(u)).map(u=>u.id);
  if(SIM.target==='all') return {targets:ok, pool:ok};
  const t=cur(); if(!t) return {targets:[], pool:ok};
  return {targets:[t.id], pool:ok.includes(t.id)?ok:[...ok,t.id]};
}
const simJobCount = ()=>SIM.rule==='team'?simTeamJob().targets.length:simPairs().length;

function simOpen(){
  const d=simDlg(); renderSim();
  if(!d.open) d.showModal();
}
function simClose(){ simStop(); simDlg().close(); }
function simStop(){
  if(SIM.run){ SIM.run.ws.forEach(w=>w.terminate()); SIM.run=null; }
}
// 並列数：Worker を最大 SIM_WORKERS 本（測定：6本まではほぼ本数どおり速くなり、それ以上はあまり伸びない）
const SIM_WORKERS = 6, SIM_PART_MIN = 10; // SIM_PART_MIN＝1つの組を分けるときの、1本あたりの最少試合数
// 分けて回した結果を1つにまとめる：数は足す、味方・相手・コスト別の集計（{g,w}）は中身を足す、それ以外（ID・人数など）は最初のまま
function simMerge(a,b){
  if(!a) return b;
  for(const k in b){ const v=b[k];
    if(k==='size'||k==='none') continue;
    if(typeof v==='number') a[k]=(a[k]||0)+v;
    else if(v&&typeof v==='object') a[k]=simMerge(a[k]||{},v);
    else if(a[k]==null) a[k]=v; }
  return a;
}
function simStart(){
  if(hasErrors(units)){ toast('エラーがあるため検証できません。右の「検証」を確認してください',true); return; }
  const team=SIM.rule==='team', job=team?simTeamJob():null, pairs=team?null:simPairs();
  if(team&&!job.targets.length){ toast('検証できるキャラがいません',true); return; }
  if(!team&&!pairs.length){ toast(SIM.range==='same'?'同じコストの相手がいません。範囲を「全コスト」にしてください':'対戦できる組み合わせがありません',true); return; }
  simStop();
  const snap=clone(units), jobs=team?job.targets:pairs;
  // 組（キャラ）ごとの試合を、Worker の本数に足りないときは何本かに分ける（選択中の1キャラだけの検証でも並列に回る）。結果は simMerge でまとめる
  const nW0=Math.max(1,Math.min(SIM_WORKERS,(navigator.hardwareConcurrency||2)-1));
  const parts=Math.max(1,Math.min(Math.ceil(nW0/jobs.length),Math.floor(SIM.n/SIM_PART_MIN)||1));
  const queue=[]; jobs.forEach((x,ji)=>{ for(let p=0;p<parts;p++){ const n=Math.floor(SIM.n/parts)+(p<SIM.n%parts?1:0); if(n>0) queue.push({ji,x,n}); } });
  const left=jobs.map((_,ji)=>queue.filter(t=>t.ji===ji).length), acc=jobs.map(()=>null);
  const run={ws:[], total:jobs.length, done:0, t0:Date.now()};
  SIM.run=run;
  SIM.res={rule:SIM.rule, full:SIM.full, target:SIM.target, sel:cur()&&cur().id, range:SIM.range, handicap:SIM.handicap, n:SIM.n, units:snap, excl:units.filter(simExcluded).map(u=>u.name), pairs:[], done:false};
  const res=SIM.res, fail=msg=>{ if(SIM.run!==run) return; simStop(); renderSim(); toast(msg,true); };
  let qi=0;
  const feed=w=>{ const t=queue[qi++]; if(!t){ w.busy=null; return; } w.busy=t;
    w.postMessage(team?{units:snap, rule:'team', targets:[t.x], pool:job.pool, n:t.n, full:SIM.full}
                      :{units:snap, rule:'simple', pairs:[t.x], n:t.n, handicap:SIM.handicap}); };
  const nW=Math.min(nW0,queue.length);
  for(let i=0;i<nW;i++){
    let w;
    // ?v= でブラウザのキャッシュを避ける（古い sim-worker.js / sim.js が残っていると新しい形式のメッセージを読めない）
    try{ w=new Worker(`js/sim-worker.js?v=${run.t0}`); }
    catch(e){ fail('検証を開始できませんでした（ローカルサーバーで開いてください）'); return; }
    run.ws.push(w);
    w.onmessage=e=>{
      if(SIM.run!==run) return;
      const m=e.data, t=w.busy;
      if(m.t==='pair'){ // 1つの組の分けた分がすべて戻ったら、まとめて結果に入れる（並びは組の順のまま）
        acc[t.ji]=simMerge(acc[t.ji],m.r);
        if(--left[t.ji]===0){ acc[t.ji]._i=t.ji; res.pairs.push(acc[t.ji]); res.pairs.sort((a,b)=>a._i-b._i); run.done++; renderSim(); }
      }
      else if(m.t==='done'){ if(run.done>=run.total){ res.done=true; res.ms=Date.now()-run.t0; simStop(); renderSim(); } else feed(w); }
      else if(m.t==='error') fail(`検証中にエラー：${m.msg}`);
    };
    w.onerror=e=>{ e.preventDefault(); fail(`検証を実行できませんでした：${e.message||'Worker の読み込みに失敗'}（ローカルサーバーで開いてください）`); };
    feed(w);
  }
  renderSim();
}

// ---------- 描画 ----------
function renderSim(){
  const d=simDlg(); if(!d) return;
  if(SIM.rule==='boss'){ renderBoss(d); return; }
  const t=cur(), run=SIM.run, sel=(v,c)=>v===c?'selected':'';
  const nJobs=simJobCount(), team=SIM.rule==='team';
  d.innerHTML=`
    <div class="simhead"><h2>バランス検証 <small class="sub">${team?'チームバトル（3対3）':'シンプルルール（1対1）'}</small></h2><span class="grow"></span>
      <button class="small" data-act="simClose" title="閉じる">✕</button></div>
    <p class="sub small nm">編集中のデータで、両陣営とも CPU（つよい）の対戦を自動で回します。${team
      ?`対象キャラの味方はランダム（合計コスト${RULES.costCap}以内・できるだけ3騎）、相手は対象キャラを含まない「合計コストと人数が同じ」ランダムな編成です。`
      :'1騎同士で戦います。'}先攻はランダム、${SIM_TURN_LIMIT}ターンで決着しなければ引き分け（勝率は0.5勝扱い）。</p>
    <div class="simopts">
      <label>ルール<select data-sim="rule" ${run?'disabled':''}>
        <option value="team" ${sel(SIM.rule,'team')}>チーム（3対3）</option>
        <option value="simple" ${sel(SIM.rule,'simple')}>シンプル（1対1）</option>
        <option value="boss">ボス化（ボスレイド・聖杯戦争）</option></select></label>
      <label>対象<select data-sim="target" ${run?'disabled':''}>
        <option value="sel" ${sel(SIM.target,'sel')}>選択中：${esc(t?t.name:'-')}（C${t?t.cost:'-'}）</option>
        <option value="all" ${sel(SIM.target,'all')}>${team?'全キャラ（1体ずつ）':'全キャラ総当たり'}</option></select></label>
      ${team?`<label class="chk"><input type="checkbox" data-sim="full" ${SIM.full?'checked':''} ${run?'disabled':''}>合計コスト${RULES.costCap}ちょうどの編成だけ使う</label>`:`
      <label>相手の範囲<select data-sim="range" ${run?'disabled':''}>
        <option value="same" ${sel(SIM.range,'same')}>同コストのみ</option>
        <option value="all" ${sel(SIM.range,'all')}>全コスト</option></select></label>
      <label class="chk ${SIM.range==='same'?'dim':''}"><input type="checkbox" data-sim="handicap" ${SIM.handicap?'checked':''} ${run?'disabled':''}>ハンデ戦（${hcapRuleText(RULESETS.simple).replace(/。$/,'')}）</label>`}
      <label>${team?'1キャラあたり':'1組あたり'}<select data-sim="n" ${run?'disabled':''}>${SIM_NS.map(n=>`<option value="${n}" ${sel(SIM.n,n)}>${n}試合</option>`).join('')}</select></label>
      ${run?`<button class="small danger" data-act="simStop">中止</button>`
           :`<button class="primary" data-act="simStart" ${nJobs?'':'disabled'}>実行（${nJobs}${team?'キャラ':'組'} × ${SIM.n}試合）</button>`}
    </div>
    ${simExclHTML(t,run)}
    ${run?`<div class="simprog"><i style="width:${run.done/run.total*100}%"></i><span>${run.done} / ${run.total} ${team?'キャラ':'組'}</span></div>`:''}
    <div class="simres">${SIM.res&&SIM.res.rule!=='boss'?simResultHTML(SIM.res):'<p class="sub small">条件を選んで「実行」を押してください。</p>'}</div>`;
}

// 「検証から外す」：開閉できる枠の中に、全キャラ → クラス → キャラ の順で並べる。選択中のキャラをワンボタンで外す／戻すこともできる
function simExclHTML(t,run){
  const dis=run?'disabled':'', open=SIM.exclOpen, n=units.filter(simExcluded).length;
  const head=`<button class="xhead" data-act="simExclOpen" aria-expanded="${open}"><span>${open?'▼':'▶'}</span>検証から外す<b>${n?`${n}体`:'なし'}</b></button>`;
  if(!open) return `<div class="simexcl">${head}</div>`;
  const cls=[...new Set(units.map(u=>u.cls))].sort((a,b)=>(CLASSES.indexOf(a)+1||99)-(CLASSES.indexOf(b)+1||99));
  const tOut=t&&simExcluded(t);
  return `<div class="simexcl open">${head}
    <div class="xbody">
      <div class="xrow"><span class="xlab">まとめて</span>
        <button class="small" data-act="simExclAll" ${dis}>全キャラを外す</button>
        <button class="small" data-act="simExclNone" ${dis}>全キャラを戻す</button>
        ${t?`<button class="small ${tOut?'on':''}" data-act="simExclSel" ${dis} title="エディタで選択中のキャラだけを切り替えます">選択中の${esc(t.name)}を${tOut?'戻す':'外す'}</button>
        <button class="small" data-act="simExclOnly" ${dis} title="選択中のキャラ以外をすべて外します">選択中だけにする</button>`:''}</div>
      ${cls.map(c=>{ const us=units.map((u,i)=>[u,i]).filter(([u])=>u.cls===c), k=us.filter(([u])=>simExcluded(u)).length, all=k===us.length;
        return `<div class="xcls"><button class="small xclsbtn ${all?'on':k?'part':''}" data-act="simExclCls" data-c="${esc(c)}" ${dis}
            title="${all?'このクラスを検証に戻す':'このクラスをまとめて外す'}">${clsIconTag(c)}<span>${esc(c)}</span><small class="sub">${k}/${us.length}</small></button>
          <span class="xchips">${us.map(([u,i])=>`<button class="small xchip ${simExcluded(u)?'on':''}" data-act="simExcl" data-i="${i}" aria-pressed="${simExcluded(u)}" ${dis}
            title="${simExcluded(u)?'クリックで検証に戻す':'クリックで相手・総当たりから外す'}">${esc(u.name)}<span class="sub small">C${u.cost}</span></button>`).join('')}</span></div>`; }).join('')}
      ${n&&SIM.target==='sel'&&tOut?'<p class="sub small">選択中のキャラは外していても、対象としては検証します。</p>':''}
    </div></div>`;
}

function simResultHTML(R){
  if(!R.pairs.length) return '<p class="sub small">集計中…</p>';
  const ud=id=>R.units.find(u=>u.id===id)||{name:id,cost:'?'};
  if(R.rule==='team') return simTeamResultHTML(R,ud);
  const cond=`${R.range==='same'?'同コストのみ':`全コスト・ハンデ${R.handicap?'あり':'なし'}`} ／ 1組${R.n}試合${R.excl&&R.excl.length?` ／ 除外：${R.excl.join('・')}`:''}${R.done?`（${(R.ms/1000).toFixed(1)}秒）`:'（実行中）'}`;
  const errs=R.pairs.reduce((s,r)=>s+r.errors,0);
  const errHTML=errs?`<p class="bad small">⚠ ${errs}試合でエラーが起きました：${esc(R.pairs.find(r=>r.errMsg).errMsg)}</p>`:'';
  return (R.target==='all'?simAllHTML(R,ud):simOneHTML(R,ud)).replace('%COND%',esc(cond))+errHTML+
    `<p class="sub small nm">色は同コスト戦の勝率の目安です：<span class="ok">40〜60%</span> ／ <span class="wrn">30〜70%</span> ／ <span class="bad">それより外</span>。±は95%の誤差の幅です。</p>`;
}
function simBar(p){ return `<span class="simbar"><i style="width:${p*100}%"></i></span>`; }

// 選択中のキャラ vs 各相手
function simOneHTML(R,ud){
  const me=ud(R.pairs[0].a);
  const tot=(rs)=>{ const n=rs.reduce((s,r)=>s+r.n-r.errors,0), w=rs.reduce((s,r)=>s+r.win+r.draw/2,0); return n?{p:w/n,n}:null; };
  const same=tot(R.pairs.filter(r=>ud(r.b).cost===me.cost)), all=tot(R.pairs);
  const sum=(x,label,isSame)=>x?`<div class="simsum ${simGrade(x.p,isSame)}"><span class="sub small">${label}</span><b>${simPct(x.p)}</b><span class="sub small">±${simCi(x.p,x.n)}%</span></div>`:'';
  const rows=R.pairs.map(r=>{
    const o=ud(r.b), g=r.n-r.errors, p=simRate(r), isSame=o.cost===me.cost, h=R.handicap&&R.range!=='same'&&Math.abs(o.cost-me.cost)>=RULESETS.simple.handicapAsc;
    const hand=h?(me.cost<o.cost?'自分が再臨':'相手が再臨'):'';
    return `<tr class="${simGrade(p,isSame)}"><td>${esc(o.name)} <span class="sub small">C${o.cost}</span>${hand?` <span class="tag">${hand}</span>`:''}</td>
      <td class="num rate"><b>${simPct(p)}</b> <span class="sub small">±${simCi(p,g)}</span></td><td>${simBar(p)}</td>
      <td class="num">${r.win}-${r.lose}${r.draw?`-${r.draw}`:''}</td>
      <td class="num">${(r.turns/Math.max(1,g)).toFixed(1)}</td>
      <td class="num">${r.firstGames?simPct(r.firstWin/r.firstGames):'-'}</td>
      <td class="num">${Math.round(r.dealtA/Math.max(1,g))} / ${Math.round(r.dealtB/Math.max(1,g))}</td></tr>`;
  }).join('');
  return `<div class="simsums"><div class="simme"><b>${esc(me.name)}</b> <span class="sub small">C${me.cost} ・ HP${me.hp}</span><div class="sub small">%COND%</div></div>
      ${sum(same,'同コスト勝率',true)}${R.range==='all'?sum(all,'全体勝率',false):''}</div>
    <div class="simtbl"><table class="stats sim"><thead><tr><th>相手</th><th>勝率</th><th></th><th>勝-敗${R.pairs.some(r=>r.draw)?'-分':''}</th><th>平均ターン</th>
      <th title="自分が先攻だった試合の勝率">先攻時勝率</th><th title="1試合あたりの与ダメージ / 被ダメージ">与 / 被ダメ</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`;
}

// 全キャラ総当たり：順位表 + 勝率表
function simAllHTML(R,ud){
  const ids=[...new Set(R.pairs.flatMap(r=>[r.a,r.b]))].sort((a,b)=>ud(a).cost-ud(b).cost||R.units.findIndex(u=>u.id===a)-R.units.findIndex(u=>u.id===b));
  const cell={}, st={};
  ids.forEach(id=>st[id]={w:0,n:0,sw:0,sn:0,turns:0,g:0});
  for(const r of R.pairs){
    const g=r.n-r.errors, w=r.win+r.draw/2, same=ud(r.a).cost===ud(r.b).cost;
    cell[r.a+'|'+r.b]=g?w/g:null; cell[r.b+'|'+r.a]=g?(g-w)/g:null;
    for(const [id,ww] of [[r.a,w],[r.b,g-w]]){ const s=st[id]; s.w+=ww; s.n+=g; s.turns+=r.turns; s.g+=g; if(same){ s.sw+=ww; s.sn+=g; } }
  }
  const rank=[...ids].sort((a,b)=>st[b].w/Math.max(1,st[b].n)-st[a].w/Math.max(1,st[a].n));
  const rows=rank.map((id,i)=>{ const s=st[id], p=s.w/Math.max(1,s.n), sp=s.sn?s.sw/s.sn:null;
    return `<tr class="${sp==null?'':simGrade(sp,true)}"><td class="num">${i+1}</td><td>${esc(ud(id).name)} <span class="sub small">C${ud(id).cost}</span></td>
      <td class="num rate">${sp==null?'<span class="sub">-</span>':`<b>${simPct(sp)}</b> <span class="sub small">±${simCi(sp,s.sn)}</span>`}</td>
      ${R.range==='all'?`<td class="num">${simPct(p)}</td>`:''}<td>${simBar(p)}</td><td class="num">${(s.turns/Math.max(1,s.g)).toFixed(1)}</td></tr>`; }).join('');
  const hd=ids.map(id=>`<th title="${esc(ud(id).name)}"><span class="vert">${esc(ud(id).name)}</span><span class="sub small">C${ud(id).cost}</span></th>`).join('');
  const mx=ids.map(a=>`<tr><th class="rh">${esc(ud(a).name)} <span class="sub small">C${ud(a).cost}</span></th>${ids.map(b=>{
    if(a===b) return '<td class="self">—</td>';
    const p=cell[a+'|'+b]; if(p==null) return '<td class="none"></td>';
    const same=ud(a).cost===ud(b).cost;
    return `<td class="hm ${simGrade(p,same)}" style="--p:${p}" title="${esc(ud(a).name)} vs ${esc(ud(b).name)}：${simPct(p)}">${Math.round(p*100)}</td>`; }).join('')}</tr>`).join('');
  return `<div class="simme"><b>全キャラ総当たり</b><div class="sub small">%COND%</div></div>
    <div class="simtbl"><table class="stats sim"><thead><tr><th>#</th><th>キャラ</th><th>同コスト勝率</th>${R.range==='all'?'<th>全体勝率</th>':''}<th></th><th>平均ターン</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="sub small nm">勝率表：行のキャラから見た勝率（%）。</p>
    <div class="simtbl"><table class="simmx"><thead><tr><th></th>${hd}</tr></thead><tbody>${mx}</tbody></table></div>`;
}

// ---------- チームバトルの結果 ----------
// 相手は同じ合計コスト・同じ人数なので、どのキャラも 50% が基準
function simTeamResultHTML(R,ud){
  const cond=`チーム（3対3）${R.full?`・合計コスト${RULES.costCap}の編成のみ`:''} ／ 1キャラ${R.n}試合${R.excl&&R.excl.length?` ／ 除外：${R.excl.join('・')}`:''}${R.done?`（${(R.ms/1000).toFixed(1)}秒）`:'（実行中）'}`;
  const errs=R.pairs.reduce((s,r)=>s+r.errors,0);
  const none=R.pairs.filter(r=>r.none).map(r=>ud(r.t).name);
  const body=R.target==='all'?simTeamAllHTML(R,ud):simTeamOneHTML(R.pairs[0],ud);
  return `<div class="simme"><div class="sub small">${esc(cond)}</div></div>`+body+
    (none.length?`<p class="bad small">⚠ 同じ合計コスト・人数の相手チームを組めないため検証できません：${esc(none.join('・'))}</p>`:'')+
    (errs?`<p class="bad small">⚠ ${errs}試合でエラーが起きました：${esc(R.pairs.find(r=>r.errMsg).errMsg)}</p>`:'')+
    `<p class="sub small nm">色は勝率の目安です（相手チームは同じ合計コストなので50%が基準）：<span class="ok">40〜60%</span> ／ <span class="wrn">30〜70%</span> ／ <span class="bad">それより外</span>。±は95%の誤差の幅です。</p>`;
}
const simG = r=>r.n-r.errors;
function simTeamOneHTML(r,ud){
  const me=ud(r.t);
  if(r.none) return `<div class="simme"><b>${esc(me.name)}</b> <span class="sub small">C${me.cost}</span></div>`;
  const g=simG(r), p=simRate(r);
  const box=(label,val,cls='',sub='')=>`<div class="simsum ${cls}"><span class="sub small">${label}</span><b>${val}</b>${sub?`<span class="sub small">${sub}</span>`:''}</div>`;
  const tbl=(title,m,label,fmtKey)=>{
    const rows=Object.entries(m).sort((a,b)=>b[1].w/b[1].g-a[1].w/a[1].g);
    return `<div class="simtbl"><table class="stats sim"><thead><tr><th>${title}</th><th>試合</th><th>${label}</th></tr></thead><tbody>${rows.map(([k,x])=>
      `<tr><td>${fmtKey(k)}</td><td class="num">${x.g}</td><td class="num"><b>${simPct(x.w/x.g)}</b> <span class="sub small">±${simCi(x.w/x.g,x.g)}</span></td></tr>`).join('')}</tbody></table></div>`;
  };
  const nameKey=id=>`${esc(ud(id).name)} <span class="sub small">C${ud(id).cost}</span>`;
  return `<div class="simsums"><div class="simme"><b>${esc(me.name)}</b> <span class="sub small">C${me.cost} ・ HP${me.hp} ・ ${r.size}騎編成</span></div>
      ${box('勝率',simPct(p),simGrade(p,true),`±${simCi(p,g)}%`)}
      ${box(`${esc(me.name)}の${TERMS.out}率`,simPct(r.tOut/Math.max(1,g)))}
      ${box('平均ターン',(r.turns/Math.max(1,g)).toFixed(1))}
      ${box('先攻時勝率',r.firstGames?simPct(r.firstWin/r.firstGames):'-')}
      ${box('与 / 被ダメ',`${Math.round(r.dealt/Math.max(1,g))} / ${Math.round(r.taken/Math.max(1,g))}`)}</div>
    <div class="simgrid">
      ${tbl('味方にいたキャラ',r.ally,'勝率',nameKey)}
      ${tbl('相手チームにいたキャラ',r.foe,'勝率',nameKey)}
      ${tbl('チームの合計コスト',r.cost,'勝率',k=>`コスト${esc(k)}`)}
    </div>
    <p class="sub small nm">表の勝率は、そのキャラが味方／相手にいた試合での${esc(me.name)}側の勝率です。</p>`;
}
function simTeamAllHTML(R,ud){
  const rs=R.pairs.filter(r=>!r.none).sort((a,b)=>simRate(b)-simRate(a));
  return `<div class="simtbl"><table class="stats sim"><thead><tr><th>#</th><th>キャラ</th><th>勝率</th><th></th><th>${TERMS.out}率</th><th>平均ターン</th><th title="1試合あたりの与ダメージ / 被ダメージ（チーム全体）">与 / 被ダメ</th></tr></thead><tbody>${rs.map((r,i)=>{
    const g=simG(r), p=simRate(r);
    return `<tr class="${simGrade(p,true)}"><td class="num">${i+1}</td><td>${esc(ud(r.t).name)} <span class="sub small">C${ud(r.t).cost}</span></td>
      <td class="num rate"><b>${simPct(p)}</b> <span class="sub small">±${simCi(p,g)}</span></td><td>${simBar(p)}</td>
      <td class="num">${simPct(r.tOut/Math.max(1,g))}</td><td class="num">${(r.turns/Math.max(1,g)).toFixed(1)}</td>
      <td class="num">${Math.round(r.dealt/Math.max(1,g))} / ${Math.round(r.taken/Math.max(1,g))}</td></tr>`; }).join('')}</tbody></table></div>
    <p class="sub small nm">各キャラを対象にした検証（味方ランダム vs 同じ合計コストの相手）の勝率です。${TERMS.out}率はそのキャラ自身が倒された割合。</p>`;
}

// ---------- ボス化（ボスレイド・聖杯戦争のボスにしたときの勝率。sim.js の simBoss） ----------
// 対象のキャラをボス（補正つき）にして、ボス以外のキャラで組んだ3騎（合計コストがいちばん高い編成からランダム）と戦わせ、自軍の勝率を出す。
// 自動調整：目標の勝率になるボス補正（bossHp＝HPの増えるぶんの割合 %）を二分法で探す。目標は空なら「ボス候補全員の中央値」
SIM.bmode='raid'; SIM.bdiff='normal'; SIM.bstage=null; SIM.btarget=null; SIM.bmed={}; // bmed[条件のキー]＝{p, n}：全員を測ったときの中央値
const bossDf = ()=>((SIM.bmode==='rogue'?ROGUE:RAID).diffs[SIM.bdiff])||RAID.diffs.normal;
const bossStageI = ()=>{ const df=bossDf(), last=df.levels.length-1; return SIM.bmode==='rogue'?last:Math.min(last,SIM.bstage==null?last:SIM.bstage); };
// ステージの設定（engine.js の bossCfg と同じ）＋ボス側の CPU の強さ
function bossCfgNow(){
  const df=bossDf(), i=bossStageI();
  return {...(SIM.bmode==='rogue'?df.boss:{hp:df.hp[i],atk:df.atk[i],np:df.np,acts:df.acts}), level:df.levels[i]};
}
const bossKey = ()=>`${SIM.bmode}:${SIM.bdiff}:${bossStageI()}`;
const bossLabel = ()=>`${SIM.bmode==='rogue'?'聖杯戦争':'ボスレイド'} ${bossDf().name}${SIM.bmode==='rogue'?' 最終ステージ':` ステージ${bossStageI()+1}`}`;
const bossList = ()=>bossCands(units.filter(u=>!u.wip));
const bossPool = ()=>units.filter(u=>u&&u.id&&!u.wip&&!simExcluded(u)&&!u.spells).map(u=>u.id);
const bossIsCand = u=>!!u&&bossList().some(d=>d.id===u.id);

// 測定をまとめて回す：jobs＝[{t, bossHp?}]。1件ずつを Worker の本数に分けて回し、まとめて返す（Promise。中止されたら null）
function bossRun(jobs,n,snap,onOne){
  return new Promise(resolve=>{
    const run=SIM.run, nW=Math.max(1,Math.min(SIM_WORKERS,(navigator.hardwareConcurrency||2)-1));
    const parts=Math.max(1,Math.min(Math.ceil(nW/jobs.length),Math.floor(n/SIM_PART_MIN)||1));
    const queue=[]; jobs.forEach((x,ji)=>{ for(let p=0;p<parts;p++){ const k=Math.floor(n/parts)+(p<n%parts?1:0); if(k>0) queue.push({ji,x,n:k}); } });
    const left=jobs.map((_,ji)=>queue.filter(q=>q.ji===ji).length), acc=jobs.map(()=>null), cfg=bossCfgNow(), pool=bossPool();
    let qi=0, done=0;
    const feed=w=>{ const q=queue[qi++]; w.busy=q||null; if(q) w.postMessage({units:snap, rule:'boss', targets:[q.x.t], pool, n:q.n, cfg, bossHp:q.x.bossHp}); };
    const fail=msg=>{ if(SIM.run!==run) return; simStop(); renderSim(); toast(msg,true); resolve(null); };
    while(run.ws.length<Math.min(nW,queue.length)){
      let w; try{ w=new Worker(`js/sim-worker.js?v=${run.t0}`); }catch(e){ fail('検証を開始できませんでした（ローカルサーバーで開いてください）'); return; }
      run.ws.push(w);
      w.onerror=e=>{ e.preventDefault(); fail(`検証を実行できませんでした：${e.message||'Worker の読み込みに失敗'}（ローカルサーバーで開いてください）`); };
    }
    run.ws.forEach(w=>{
      w.onmessage=e=>{
        if(SIM.run!==run) return resolve(null);
        const m=e.data, q=w.busy;
        if(m.t==='pair'){ const r=acc[q.ji]=simMerge(acc[q.ji],m.r); r.hp=m.r.hp; r.bossHp=m.r.bossHp; r.atk=m.r.atk; r.np=m.r.np;
          if(--left[q.ji]===0){ done++; if(onOne) onOne(r,q.ji); } }
        else if(m.t==='done'){ feed(w); if(done===jobs.length&&run.ws.every(x=>!x.busy)) resolve(acc); } // 全 Worker が手を空けてから返す（次の測定に同じ Worker を使うため）
        else if(m.t==='error') fail(`検証中にエラー：${m.msg}`);
      };
      feed(w);
    });
  });
}
const bossRate = r=>(r.win+r.draw/2)/Math.max(1,r.n-r.errors);
const bossMedian = rs=>{ const ps=rs.filter(r=>!r.none).map(bossRate).sort((a,b)=>a-b); return ps.length?ps[Math.floor(ps.length/2)]:null; };

// 実行：what＝'sel'（選択中のキャラ）/ 'all'（ボス候補全員）/ 'fit'（選択中または id のキャラを自動調整）
async function bossStart(what,id){
  if(hasErrors(units)){ toast('エラーがあるため検証できません。右の「検証」を確認してください',true); return; }
  const list=bossList(), t=what==='all'?null:(id?units.find(u=>u.id===id):cur());
  if(what==='all'&&!list.length){ toast('ボスになるキャラがいません',true); return; }
  if(what!=='all'&&!(t&&t.id)){ toast('キャラを選んでください',true); return; }
  simStop();
  const snap=clone(units), run={ws:[], total:1, done:0, t0:Date.now()}, key=bossKey();
  SIM.run=run;
  const res=SIM.res={rule:'boss', key, label:bossLabel(), what, sel:t&&t.id, n:SIM.n, units:snap, rows:[], fit:null, done:false};
  if(what==='all'){
    run.total=list.length; renderSim();
    const rs=await bossRun(list.map(d=>({t:d.id})),SIM.n,snap,r=>{ if(SIM.res!==res) return; res.rows.push(r); run.done++; renderSim(); });
    if(!rs||SIM.res!==res) return;
    SIM.bmed[key]={p:bossMedian(rs), n:rs.filter(r=>!r.none).length};
  }
  else if(what==='sel'){
    renderSim();
    const rs=await bossRun([{t:t.id}],SIM.n,snap); if(!rs||SIM.res!==res) return;
    res.rows=rs;
  }
  else { // 自動調整
    let target=SIM.btarget!=null?SIM.btarget/100:SIM.bmed[key]&&SIM.bmed[key].p;
    if(target==null){ // 目標が空で中央値がまだない：先に全員を測る
      res.fit={id:t.id, steps:[], phase:'med'}; run.total=list.length; renderSim();
      const rs=await bossRun(list.map(d=>({t:d.id})),SIM.n,snap,()=>{ if(SIM.res===res){ run.done++; renderSim(); } });
      if(!rs||SIM.res!==res) return;
      SIM.bmed[key]={p:bossMedian(rs), n:rs.filter(r=>!r.none).length}; target=SIM.bmed[key].p;
    }
    const F=res.fit={id:t.id, steps:[], target, phase:'fit'}; run.total=8; run.done=0; renderSim();
    const at=async v=>{ const rs=await bossRun([{t:t.id,bossHp:v}],SIM.n,snap); if(!rs||SIM.res!==res) return null;
      const r=rs[0]; F.steps.push({v, p:bossRate(r), g:r.n-r.errors, hp:r.hp, errors:r.errors, errMsg:r.errMsg}); run.done++; renderSim(); return bossRate(r); };
    let lo=0, hi=BOSS_HP_MAX;
    const pHi=await at(hi); if(pHi==null) return;
    if(pHi>target) F.edge='max';
    else { const pLo=await at(lo); if(pLo==null) return;
      if(pLo<target) F.edge='min';
      else while(hi-lo>5){ const m=Math.round((lo+hi)/2/5)*5; if(m<=lo||m>=hi) break; const p=await at(m); if(p==null) return; if(p>target) lo=m; else hi=m; } }
    F.best=F.edge==='max'?F.steps[0]:F.edge==='min'?F.steps[1]:F.steps.slice().sort((a,b)=>Math.abs(a.p-target)-Math.abs(b.p-target))[0];
    F.phase='done';
  }
  res.done=true; res.ms=Date.now()-run.t0; simStop(); renderSim();
}
// 自動調整の結果をフォームのボス補正に入れる（100 なら項目を消す）
function bossApply(){
  const F=SIM.res&&SIM.res.fit; if(!F||!F.best) return;
  const u=units.find(x=>x.id===F.id); if(!u){ toast('キャラが見つかりません',true); return; }
  if(F.best.v===100) delete u.bossHp; else u.bossHp=F.best.v;
  full(); renderSim(); toast(`${u.name}のボス補正を${F.best.v}%にしました`);
}

function renderBoss(d){
  const t=cur(), run=SIM.run, dis=run?'disabled':'', R=SIM.res&&SIM.res.rule==='boss'?SIM.res:null, med=SIM.bmed[bossKey()], cfg=bossCfgNow();
  const kinds=[...Object.entries(RAID.diffs).map(([k,v])=>[`raid:${k}`,`ボスレイド ${v.name}`]),...Object.entries(ROGUE.diffs).map(([k,v])=>[`rogue:${k}`,`聖杯戦争 ${v.name}（最終ステージ）`])];
  const df=bossDf(), isCand=bossIsCand(t), lvName=typeof CPU_LEVELS!=='undefined'&&CPU_LEVELS[cfg.level]?CPU_LEVELS[cfg.level].name:({easy:'よわい',normal:'ふつう',hard:'つよい',expert:'超つよい'}[cfg.level]||cfg.level);
  d.innerHTML=`
    <div class="simhead"><h2>バランス検証 <small class="sub">ボス化（ボスレイド・聖杯戦争）</small></h2><span class="grow"></span>
      <button class="small" data-act="simClose" title="閉じる">✕</button></div>
    <p class="sub small nm">キャラをボス（HP倍率・攻撃+などの補正つき、最初から${TERMS.ascFull}済み・即死無効・HP半分で怒り）にして、ボス以外のキャラで組んだ3騎（合計コストがいちばん高い編成からランダム）と戦わせます。
      勝率は<b>自軍（挑む側）</b>から見た値です（高いほどボスが弱い）。自軍は CPU（つよい）。人が遊ぶときの手応えとは少しずれるので目安にしてください。</p>
    <div class="simopts">
      <label>ルール<select data-sim="rule" ${dis}>
        <option value="team">チーム（3対3）</option><option value="simple">シンプル（1対1）</option><option value="boss" selected>ボス化（ボスレイド・聖杯戦争）</option></select></label>
      <label>モード・難易度<select data-sim="bkind" ${dis}>${kinds.map(([k,n])=>`<option value="${k}" ${k===`${SIM.bmode}:${SIM.bdiff}`?'selected':''}>${esc(n)}</option>`).join('')}</select></label>
      ${SIM.bmode==='raid'?`<label>ステージ<select data-sim="bstage" ${dis}>${df.levels.map((_,i)=>`<option value="${i}" ${i===bossStageI()?'selected':''}>${i+1}</option>`).join('')}</select></label>`:''}
      <label>1回の測定<select data-sim="n" ${dis}>${SIM_NS.filter(n=>n<=1000).map(n=>`<option value="${n}" ${SIM.n===n?'selected':''}>${n}試合</option>`).join('')}</select></label>
      ${run?`<button class="small danger" data-act="simStop">中止</button>`:`
      <button class="primary" data-act="bossStart" data-w="sel" ${t?'':'disabled'}>選択中：${esc(t?t.name:'-')}を測る</button>
      <button data-act="bossStart" data-w="all">ボス候補全員（${bossList().length}騎）を測る</button>`}
    </div>
    <p class="sub small nm">この設定のボス：HP倍率${cfg.hp}（増えるぶん×ボス補正）・攻撃ダメージ+${cfg.atk||0}・獲得${TERMS.gauge}+${cfg.np||0}%${cfg.acts?`・最大行動回数+${cfg.acts}`:''} ／ ボスの CPU：${esc(lvName)}${cfg.level==='expert'?'（先読みは重いので「つよい」で代わりに測ります）':''}${med?` ／ <b>ボス候補全員の中央値 ${simPct(med.p)}</b>（${med.n}騎）`:''}</p>
    ${t&&!isCand?`<p class="wrn small">⚠ ${esc(t.name)}（コスト${t.cost}）は今のデータではボスに選ばれません（コスト${RAID.minCost}以上か、エネミー専用のボスが候補）。測ることはできます。</p>`:''}
    <div class="simopts">
      <label>自動調整の目標（自軍の勝率 %）<input type="number" min="1" max="99" step="1" data-sim="btarget" value="${SIM.btarget??''}" placeholder="${med?`空＝中央値 ${Math.round(med.p*100)}`:'空＝候補全員の中央値'}" ${dis}></label>
      <button data-act="bossStart" data-w="fit" ${t&&!run?'':'disabled'} title="ボス補正（HPの増えるぶんの割合）を変えながら測り、目標の勝率に近い値を探します（8回ほど測ります）">選択中：${esc(t?t.name:'-')}のボス補正を自動調整</button>
    </div>
    ${t?`<div class="simopts bossadj"><span class="sub small">${esc(t.name)}のボス補正（手入力。HPの増えるぶんは自動調整でも変わります。変えたら「測る」で確かめてください）</span>${bossAdjInputs(t)}</div>`:''}
    ${run?`<div class="simprog"><i style="width:${Math.min(1,run.done/Math.max(1,run.total))*100}%"></i><span>${R&&R.fit&&R.fit.phase==='fit'?`自動調整 ${run.done}回目`:R&&R.fit?`中央値を測定中 ${run.done} / ${run.total}`:`${run.done} / ${run.total}`}</span></div>`:''}
    <div class="simres">${R?bossResultHTML(R):'<p class="sub small">条件を選んで「測る」か「自動調整」を押してください。</p>'}</div>`;
}
function bossResultHTML(R){
  const ud=id=>R.units.find(u=>u.id===id)||{name:id,cost:'?',hp:0};
  const cond=`${esc(R.label)} ／ 1回${R.n}試合${R.done?`（${(R.ms/1000).toFixed(1)}秒）`:'（実行中）'}`;
  const all=[...R.rows,...(R.fit?R.fit.steps:[])], errs=all.reduce((s,r)=>s+(r.errors||0),0), errMsg=(all.find(r=>r.errMsg)||{}).errMsg;
  const errHTML=errs?`<p class="bad small">⚠ ${errs}試合でエラーが起きました：${esc(errMsg)}</p>`:'';
  const med=SIM.bmed[R.key];
  // 自軍の勝率の色：中央値（なければ 50%）からのずれ
  const base=med?med.p:.5, grade=p=>{ const x=Math.abs(p-base); return x<=.1?'ok':x<=.2?'wrn':'bad'; };
  let html=`<div class="simme"><div class="sub small">${cond}</div></div>`;
  if(R.fit){
    const F=R.fit, u=ud(F.id), cur0=u.bossHp??100;
    html+=`<div class="simme"><b>${esc(u.name)}のボス補正の自動調整</b> <span class="sub small">今 ${cur0}% ／ 目標の自軍勝率 ${F.target!=null?simPct(F.target):'（中央値を測定中）'}${SIM.btarget==null&&F.target!=null?'＝ボス候補の中央値':''}</span></div>`;
    if(F.steps.length) html+=`<div class="simtbl"><table class="stats sim"><thead><tr><th>試した値</th><th>ボスHP</th><th>自軍勝率</th><th></th></tr></thead><tbody>${F.steps.map(s=>
      `<tr class="${F.best===s?'ok':''}"><td class="num">${s.v}%</td><td class="num">${s.hp}</td><td class="num rate"><b>${simPct(s.p)}</b> <span class="sub small">±${simCi(s.p,s.g)}</span></td><td>${simBar(s.p)}</td></tr>`).join('')}</tbody></table></div>`;
    if(F.phase==='done'&&F.best){
      html+=`<div class="simsums"><div class="simsum ok"><span class="sub small">おすすめのボス補正</span><b>${F.best.v}%</b><span class="sub small">自軍勝率 ${simPct(F.best.p)}</span></div>
        <div class="simme">${F.edge==='max'?`<p class="wrn small">上限の${BOSS_HP_MAX}%でもまだ目標より弱いボスです（HP以外の強化が必要かもしれません）。</p>`
          :F.edge==='min'?`<p class="wrn small">HPを増やさない（0%）でもまだ目標より強いボスです。HPだけでは下げきれないので、キャラ自体かボスの設定の見直しが必要です。</p>`:''}
          <button class="primary" data-act="bossApply">${esc(u.name)}のボス補正を${F.best.v}%にする</button>
          <p class="sub small">1回${R.n}試合なので ±${simCi(F.best.p,F.best.g)}% ほどの誤差があります。ボス補正はほかの難易度・ステージにも同じ割合で掛かります。</p></div></div>`;
    }
    return html+errHTML;
  }
  if(!R.rows.length) return html+'<p class="sub small">集計中…</p>';
  if(R.what==='sel'){
    const r=R.rows[0], u=ud(r.t), g=r.n-r.errors, p=bossRate(r);
    if(r.none) return html+`<p class="bad small">⚠ ボス以外のキャラで3騎の編成を組めないため測れません。</p>`;
    const box=(label,val,cls='',sub='')=>`<div class="simsum ${cls}"><span class="sub small">${label}</span><b>${val}</b>${sub?`<span class="sub small">${sub}</span>`:''}</div>`;
    return html+`<div class="simsums"><div class="simme"><b>${esc(u.name)}</b> <span class="sub small">C${u.cost} ・ 元のHP${u.hp} → ボスのHP ${r.hp} ・ 攻撃ダメージ${r.atk<0?r.atk:`+${r.atk}`} ・ 獲得${TERMS.gauge}${r.np<0?r.np:`+${r.np}`}%${r.adj?` （ボス補正：${esc(r.adj)}）`:''}</span></div>
      ${box('自軍の勝率',simPct(p),grade(p),`±${simCi(p,g)}%`)}
      ${med?box('候補全員の中央値',simPct(med.p)):''}
      ${box('平均ターン',(r.turns/Math.max(1,g)).toFixed(1))}
      ${box('負けたときのボス残りHP',g-r.win?simPct(r.bossLeft/Math.max(1,g-r.win)):'-')}</div>
      ${med?'':'<p class="sub small nm">「ボス候補全員を測る」と、ほかのボスと比べられます（中央値）。</p>'}`+errHTML;
  }
  const rs=R.rows.filter(r=>!r.none).slice().sort((a,b)=>bossRate(a)-bossRate(b)), none=R.rows.filter(r=>r.none).map(r=>ud(r.t).name);
  return html+`<div class="simtbl"><table class="stats sim"><thead><tr><th>#</th><th>ボス</th><th>ボス補正</th><th>ボスHP</th><th>攻撃+</th><th>自軍勝率</th><th></th><th>平均ターン</th><th></th></tr></thead><tbody>${rs.map((r,i)=>{
      const g=r.n-r.errors, p=bossRate(r), u=ud(r.t);
      return `<tr class="${R.done?grade(p):''}"><td class="num">${i+1}</td><td>${esc(u.name)} <span class="sub small">C${u.cost}</span></td><td class="small">${esc(r.adj||'-')}</td><td class="num">${r.hp}</td><td class="num">${r.atk}</td>
        <td class="num rate"><b>${simPct(p)}</b> <span class="sub small">±${simCi(p,g)}</span></td><td>${simBar(p)}</td><td class="num">${(r.turns/Math.max(1,g)).toFixed(1)}</td>
        <td><button class="small" data-act="bossStart" data-w="fit" data-id="${esc(r.t)}" ${SIM.run?'disabled':''}>自動調整</button></td></tr>`; }).join('')}</tbody></table></div>
    <p class="sub small nm">上ほどボスとして強い（自軍が勝ちにくい）。${med?`色は中央値 ${simPct(med.p)} からのずれ：<span class="ok">±10%</span> ／ <span class="wrn">±20%</span> ／ <span class="bad">それより外</span>。`:''}</p>`+
    (none.length?`<p class="bad small">⚠ 3騎の編成を組めないため測れません：${esc(none.join('・'))}</p>`:'')+errHTML;
}

// ---------- 入力 ----------
document.addEventListener('change',e=>{
  const el=e.target, k=el.dataset&&el.dataset.sim; if(!k) return;
  if(el.type==='checkbox') SIM[k]=el.checked;
  else if(k==='n') SIM.n=Number(el.value);
  else if(k==='btarget') SIM.btarget=el.value===''?null:Math.min(99,Math.max(1,Number(el.value)||50));
  else if(k==='bkind'){ const [m,df]=el.value.split(':'); SIM.bmode=m; SIM.bdiff=df; SIM.bstage=null; }
  else if(k==='bstage') SIM.bstage=Number(el.value);
  else SIM[k]=el.value;
  renderSim();
});
document.addEventListener('click',e=>{
  const b=e.target.closest('button[data-act]'); if(!b||b.disabled) return;
  switch(b.dataset.act){
    case 'simOpen': simOpen(); break;
    case 'simClose': simClose(); break;
    case 'simStart': simStart(); break;
    case 'simStop': simStop(); renderSim(); break;
    case 'bossStart': bossStart(b.dataset.w||SIM.target, b.dataset.id); break;
    case 'bossApply': bossApply(); break;
    case 'simExclOpen': SIM.exclOpen=!SIM.exclOpen; renderSim(); break;
    case 'simExcl': case 'simExclAll': case 'simExclNone': case 'simExclSel': case 'simExclOnly': case 'simExclCls': {
      if(SIM.run) break;
      const a=b.dataset.act, ids=units.map(u=>u.id).filter(Boolean), t=cur();
      if(a==='simExcl'){ const u=units[+b.dataset.i]; if(!u) break; SIM.excl.has(u.id)?SIM.excl.delete(u.id):SIM.excl.add(u.id); }
      else if(a==='simExclAll') ids.forEach(id=>SIM.excl.add(id));
      else if(a==='simExclNone') SIM.excl.clear();
      else if(a==='simExclSel'){ if(!t) break; SIM.excl.has(t.id)?SIM.excl.delete(t.id):SIM.excl.add(t.id); }
      else if(a==='simExclOnly'){ if(!t) break; SIM.excl=new Set(ids.filter(id=>id!==t.id)); }
      else { const us=units.filter(u=>u.cls===b.dataset.c&&u.id), all=us.every(simExcluded); us.forEach(u=>all?SIM.excl.delete(u.id):SIM.excl.add(u.id)); }
      writeJSON(SIM_EXCL_KEY,[...SIM.excl]); renderSim(); break;
    }
  }
});
// Esc で閉じたときも Worker を止める
simDlg()&&simDlg().addEventListener('close',()=>{ simStop(); if(SIM.rule==='boss') full(); }); // ボス化の画面で補正を変えたらフォームにも映す
