'use strict';
/* =====================================================================
   ペンシルエディタ
   - 編集中のデータはブラウザに自動保存（下書き）
   - 「ゲームに反映」で、同じブラウザのゲーム画面がそのデータを使う
   - 「units.js を書き出し」で js/units.js を置き換えれば、標準データとして公開できる
   ===================================================================== */

let units=[], sel=0, rollPost=false, rollIdx=null, rollTimer=null, toastTimer=null;
// マスター（マスタールール用）は別タブで編集する。tab='units'|'masters'
let masters=[], msel=0, tab='units';
try{ if(localStorage.getItem('pencilduel.editorTab')==='masters') tab='masters'; }catch(e){}
const isM = ()=>tab==='masters';
const list = ()=>isM()?masters:units;          // 今のタブの一覧
const selIdx = ()=>isM()?msel:sel;
function setSel(i){ if(isM()) msel=i; else sel=i; }
const cur = ()=>list()[selIdx()];

// ---------- 起動 ----------
function boot(){
  const draft=readJSON(STORE.draft);
  try{ units = draft ? normalizeUnits(draft) : clone(loadUnits().units); }
  catch(e){ units=clone(loadUnits().units); }
  const md=readJSON(STORE.mdraft);
  try{ masters = Array.isArray(md) ? md.map(normalizeMaster) : clone(loadMasters(units).masters); }
  catch(e){ masters=clone(loadMasters(units).masters); }
  snapReset(); checkFile('units'); checkFile('masters');
  renderAll();
}

// ---------- データ操作 ----------
const getPath=(obj,path)=>path.split('.').reduce((o,k)=>o==null?o:o[k],obj);
function setPath(obj,path,val){
  const ks=path.split('.'), last=ks.pop(), o=ks.reduce((o,k)=>o[k],obj);
  if(val===undefined) delete o[last]; else o[last]=val;
}
function conv(el){
  const v=el.value;
  switch(el.dataset.t){
    case 'num': return v===''?0:Number(v);
    case 'optnum': return v===''||!(Number(v)>0)?undefined:Number(v);
    case 'bossadj': { const k=el.dataset.p; return BOSS_ADJ[k]?normBossAdj(k,v)??undefined:undefined; } // ボス補正：既定値・空なら項目を消す
    case 'optnum0': return v===''||!(Number(v)>=0)?undefined:Number(v); // 0 も残す（効果のターン数：0＝ターン無制限）
    case 'optstr': return v===''?undefined:v;
    case 'roll': return effRollVal(v); // 出目で分岐（"1-2" → [1,2]、空なら消す）
    case 'lines': return v.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
    case 'optlines': { const a=v.split(/\r?\n/).map(x=>x.trim()).filter(Boolean); return a.length?a:undefined; } // 専用セリフ（空なら項目ごと消す）
    case 'bool': return el.checked||undefined; // チェックボックス（外したら項目ごと消す）
    case 'tags': return [...new Set(v.split(/[,、，\s]+/).map(x=>x.trim()).filter(Boolean))]; // 属性：読点・カンマ・空白区切り
    default: return v;
  }
}
function uniqueId(base){
  base=(base||'unit').replace(/_\d+$/,'').replace(/[^A-Za-z0-9_-]/g,'')||'unit';
  const ids=new Set([...units,...masters].map(u=>u.id)); // サーヴァントとマスターでIDが重ならないように
  if(!ids.has(base)) return base;
  for(let n=2;;n++) if(!ids.has(`${base}_${n}`)) return `${base}_${n}`;
}
const C=(c,dmg,np=0,star=0)=>({c,dmg,np,star});
function newUnit(){
  return { id:uniqueId('unit'), name:'新しいサーヴァント', cls:CLASSES[0], traits:[], cost:2, hp:100, fit:normFit(), lines:Object.fromEntries(Object.keys(LINE_KEYS).map(k=>[k,[]])),
    faces:[ {acts:1,pre:C('R',20),post:C('R',30)}, {acts:2,pre:C('B',15,20),post:C('B',20,30)}, {acts:1,pre:C('G',10,0,3),post:C('G',15,0,5)},
            {acts:2,pre:C('R',20),post:C('R',30)}, {acts:3,pre:{c:'ASC'},post:C('R',45)}, {acts:1,pre:C('B',15,20),post:C('B',20,30)} ],
    skills:[ {name:'スキル1',eff:[{k:'atk',t:'self',v:10,turns:3}]},
             {name:'スキル2',eff:[{k:'np',t:'self',v:20}]},
             {name:'スキル3',eff:[{k:'star',t:'master',v:5}]} ],
    ult:{name:TERMS.ult,c:'R',eff:[{k:'dmg',t:'target',v:80}]} };
}
// カード構成テンプレを今のコストに合わせて適用（HP・6面。霊基再臨面の再臨後は既存を残す）
let tplKey=CARD_TPL_KEYS[0];
function parseTplCmd(t){
  const m=/^([BAQ])(\d+)(?:\/(\d+))?$/.exec(t), c={B:'R',A:'B',Q:'G'}[m[1]], v=+(m[3]||0);
  return {c,dmg:+m[2],np:c==='B'?v:0,star:c==='G'?v:0};
}
function applyCardTpl(u){
  const cost=u.cost, tpl=CARD_TPL[cost];
  if(!tpl) return `コスト${cost}のテンプレはありません（コスト1〜5）`;
  const rows=tpl[tplKey].split(',');
  u.hp=CARD_TPL_HP[cost];
  rows.forEach((r,i)=>{
    const f=u.faces[i];
    if(r==='ASC'){ f.pre={c:'ASC'}; if(f.post.c==='ASC'||f.post.c==='W') f.post=C('R',u.faces[0].post.dmg||30); }
    else { const [a,b]=r.split('>'); f.pre=parseTplCmd(a); f.post=parseTplCmd(b); }
  });
  return '';
}
function makeCmd(t,old){
  old=old||{};
  const c=makeCmd0(t,old); if(old.line&&old.line.length) c.line=old.line; // 専用セリフは種類を変えても残す
  return c;
}
function makeCmd0(t,old){
  if(t==='ASC') return {c:'ASC'};
  if(t==='W') return {c:'W',label:old.label||'特殊行動',eff:old.eff||[{k:'heal',t:'self',v:20}],dmg:0,np:0,star:0};
  return {c:t,dmg:old.dmg||20,np:0,star:0}; // 属性を変えたらNP・スターは0に戻す
}
function newEff(ctx,path){
  if(ctx==='ult') return {k:'dmg',t:'target',v:80};
  if(ctx==='master') return /^spells\./.test(path||'')?{k:'atk',t:'ally_svt',v:20,turns:1}:{k:'atk',t:'ally_svt',v:20}; // 令呪の継続効果は1ターン、補助の面は既定でそのターンだけ（ターン数なし＝1ターン）
  if(ctx==='special') return {k:'heal',t:'self',v:20};
  if(ctx==='trig') return {k:'np',t:'self',v:10}; // 発動型の中の効果
  return {k:'atk',t:'self',v:10,turns:3};
}
// ---------- 効果の種類を変えたときの自動設定（値・対象・ターン） ----------
// 値の目安（なければ20）。FX_VAL_MASTER＝マスターの補助・令呪で別の値を使うもの
const FX_VAL = { atk:20, cardUp:30, cardDown:30, atkDown:10, atkPct:20, atkPctDown:20, def:10, defDown:10, critPow:30, critMult:200, guts:100, critRoll:1, debuffUp:1, buffUp:1, debuffDown:1, debuffResDown:1, buffDown:1, critDown:1, starDown:2, npGainDown:5, nullUnder:30,
  onAtkStar:3, onAtkNp:10, actsUp:1, actsDown:1, regenHp:20, regenNp:5, regenStar:2, atkVs:50, atkTrait:50, defTrait:50, counter:20, onHitNp:10, hitNpUp:10, onHitStar:3,
  maxHp:100, poison:20, burn:20, drain:20, heal:100, np:20, star:5, starLoss:5, buffExtend:1, skillCharge:1, dmg:200, selfDmg:20, npPow:80, npPowDown:50, multiHit:2,
  debuffRes:1, healUp:30, healDown:30, critPowDown:30, npDef:50, confuse:3 };
const FX_VAL_MASTER = { heal:30, dmg:50, star:5 };
// 1ターンで足りる効果（ほかは3ターン）
const FX_TURN1 = ['evade','invul','pierce','sureHit','stun','petrify','bind','sleep','confuse','sealSkill','sealUlt','charm','fear','ignoreDef','actsDown','taunt'];
// 対象の側：ally＝味方側（既定は自分） / enemy＝敵側 / master＝マスター（スター） / selfOnly＝自分だけ
const FX_SIDE = { star:'master', starLoss:'enemy', strip:'enemy', instantDeath:'enemy', dmg:'enemy', selfDmg:'selfOnly', copyRoll:'selfOnly', copyBuff:'selfOnly', copyDebuff:'enemy' };
// 状態コピーのコピー元の既定（強化は敵から自分へ、弱体は自分から敵へ）
const FROM_DEF = { copyBuff:{skill:'picked',ult:'target',special:'target'}, copyDebuff:{skill:'self',ult:'self',special:'self'} };
const sideOfFx = k=>FX_SIDE[k]||((FX[k]||{}).buff===false?'enemy':'ally');
const T_ALLY = ['self','ally_all','ally_other','master','svt','ally_svt','picked'], T_ENEMY = ['enemy_all','target','enemy_svt','enemy_master','enemy_both','picked'];
const T_DEF = { ally:{skill:'self',ult:'self',special:'self',master:'ally_svt',trig:'self'}, enemy:{skill:'enemy_all',ult:'enemy_all',special:'target',master:'enemy_svt',trig:'target'},
  master:{skill:'master',ult:'master',special:'master',master:'master',trig:'master'}, selfOnly:{skill:'self',ult:'self',special:'self',master:'self',trig:'self'} };
// 種類を変えた効果に、その種類らしい値・対象・ターンを入れる。ctx＝skill/ult/special/master、path＝効果の位置（令呪か補助の面かの判別用）
function autoEff(e,ctx,path){
  const f=FX[e.k]||{}, m=ctx==='master';
  if(f.noTgt){ fixEff(e); return; }
  e.v=f.val?((m&&FX_VAL_MASTER[e.k])||FX_VAL[e.k]||20):0;
  delete e.turns; delete e.times;
  if(f.copy) e.from=(FROM_DEF[e.k]||{})[ctx]||'self';
  if(!f.inst&&!f.perm){
    if(f.timesOnly) e.times=1;
    else if(!(m&&/^faces\./.test(path||''))) e.turns=m?1:(FX_TURN1.includes(e.k)?1:3); // 令呪の継続効果は1ターン（補助の面はそのターンだけなのでターン数なし）
  }
  const side=sideOfFx(e.k), allowed=TGT_BY_CTX[ctx]||[];
  const ok=side==='ally'?T_ALLY:side==='enemy'?T_ENEMY:[T_DEF[side][ctx]];
  if(!(allowed.includes(e.t)&&ok.includes(e.t))){ const d=e.k==='dmg'&&ctx==='ult'?'target':T_DEF[side][ctx]; e.t=allowed.includes(d)?d:allowed[0]; } // 合う対象なら今の選択を残す
  fixEff(e);
}
// 効果の種類を変えたときに、使わない項目を片づける
function fixEff(e){
  const f=FX[e.k]||{};
  if(!f.val) e.v=0;
  else if(!e.v&&!['poison','burn','critMult'].includes(e.k)) e.v=20; // 値を使わない効果から変えたときの仮の値
  if(f.inst){ delete e.turns; delete e.times; }
  else if(f.timesOnly){ delete e.turns; if(e.times==null) e.times=1; }
  else if(!f.perm&&e.turns==null&&e.times==null) e.turns=3;
  if((e.k==='poison'||e.k==='burn')&&!e.v) e.v=RULES.dot;
  if(!f.color) delete e.color;
  if(!(e.k in VS_KINDS)) delete e.vs;
  else if(e.vs&&!vsOk(e.k,e.vs)) delete e.vs; // 種類を変えたら、合わない指定は外す
  if(e.k!=='copyRoll') delete e.noExtra;
  if(!f.copy) delete e.from;
  else if(!(e.from in FROM_TARGETS)) e.from='self';
  if(!f.trait) delete e.trait;
  else if(!e.trait) e.trait=traitTargets()[0]||'';
  if(e.k==='cardConv'&&!e.color) e.color='R';
  if(CARD_DEFS[e.k]){ if(!e.color) e.color='R'; if(e.np==null&&e.star==null) Object.assign(e,CARD_DEFS[e.k][e.color]); } // カード性能アップ・ダウン：色は必須。値は色ごとの既定値
  else { delete e.np; delete e.star; }
  if(e.k==='critMult'&&!(e.v>100)) e.v=200;
  if(e.k==='dmg'||e.k==='copyRoll') delete e.at;
  if(e.k==='star'&&e.t==='self') e.t='master';
  if(!f.maxOk) delete e.max;
  if(f.inst||f.noTgt||!e.sure) delete e.sure;
  if(!f.allOpt) delete e.all;
  if(!f.trig) delete e.eff; // 発動型の中の効果（種類を変えたら、発動型どうしなら残す）
  else if(!Array.isArray(e.eff)||!e.eff.length) e.eff=clone(TRIG_DEF[e.k]||[]);
  if(!f.val||f.noTgt) delete e.scale;
  if(!f.val||f.inst||f.noTgt){ delete e.grow; delete e.growMax; }
  if(e.k!=='desc') delete e.text;
  else if(e.text==null) e.text='';
  if(f.noTgt){ e.t=e.t==='svt'?'svt':'self'; delete e.chance; delete e.at; delete e.cond; } // 対象・確率・タイミングを使わない効果
  if(e.k==='multiHit'&&!(e.v>=2)) e.v=2;
}

// 全サーヴァントの属性（入力候補・特攻/特防の選択肢）
const allTraits = ()=>[...new Set(units.flatMap(u=>u.traits||[]))].sort((a,b)=>a.localeCompare(b,'ja'));
// 属性の選択ボタン：基本の組（どれか1つを付けるもの）＋ほかのキャラが使っている属性（使用数の多い順）
const TRAIT_GROUPS = [['秩序','中立','混沌'],['善','中庸','悪','狂'],['天','地','人','星','獣'],['男性','女性'],['人型']];
const TRAIT_GROUP_NAMES = ['秩序・中立・混沌','善・中庸・悪','天・地・人・星・獣','性別','人型'];
function traitPickHTML(u){
  const t=u.traits||[], basic=TRAIT_GROUPS.flat(), cnt=new Map();
  units.forEach(x=>(x.traits||[]).forEach(k=>cnt.set(k,(cnt.get(k)||0)+1)));
  const chip=(k,n)=>`<button type="button" class="rchip ${t.includes(k)?'on':''}" data-act="traitTog" data-v="${esc(k)}"${n!=null?` title="${n}体が使用"`:''}>${esc(k)}${n!=null?`<small>${n}</small>`:''}</button>`;
  const groups=TRAIT_GROUPS.map((g,i)=>{ const miss=!g.some(k=>t.includes(k));
    return `<span class="trgrp${miss?' miss':''}" title="${esc(TRAIT_GROUP_NAMES[i])}${miss?'：未設定':''}">${g.map(k=>chip(k)).join('')}</span>`; }).join('');
  const others=[...cnt].filter(([k])=>!basic.includes(k)).sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0],'ja'));
  return `<div class="trrow">${groups}</div>${others.length?`<div class="trrow trmore">${others.map(([k,n])=>chip(k,n)).join('')}</div>`:''}`;
}
const traitTargets = ()=>[...allTraits(),...CLASSES,...units.map(u=>u.id)]; // 特攻・特防の候補：属性・クラス・キャラID
const traitDatalist = ()=>`<datalist id="traitlist">${traitTargets().map(t=>`<option value="${esc(t)}"></option>`).join('')}</datalist>`;
// 専用セリフ欄（スキル・鉛筆の面）。空なら通常の「スキル使用」「攻撃」のセリフを使う
const ownLineIn=(p,arr,fallback)=>`<label class="ownline"><span>専用セリフ（任意）</span><textarea data-p="${p}" data-t="optlines" rows="${Math.max(1,(arr||[]).length)}" placeholder="空なら「${esc(fallback)}」のセリフ。1行に1つ">${esc((arr||[]).join(String.fromCharCode(10)))}</textarea></label>`;

// ---------- 保存と再描画 ----------
function saveDraft(){ writeJSON(STORE.draft,units); writeJSON(STORE.mdraft,masters); stampEdits(); }
// 再描画してもスクロール位置を保つ（フォームを丸ごと作り直すと、高さが一瞬縮んでページの先頭に戻されるため）
function keepScroll(fn){
  const y=window.scrollY, form=document.querySelector('#form'), ul=document.querySelector('.ulist'), lt=ul?ul.scrollTop:0, side=document.querySelector('#side'), st=side?side.scrollTop:0;
  if(form) form.style.minHeight=form.offsetHeight+'px';
  fn();
  const u2=document.querySelector('.ulist'); if(u2) u2.scrollTop=lt; if(side) side.scrollTop=st; // 右側（固定）の中のスクロール位置も保つ
  window.scrollTo(0,y);
  if(form) requestAnimationFrame(()=>{ form.style.minHeight=''; window.scrollTo(0,y); });
}
function light(){ saveDraft(); keepScroll(()=>{ renderList(); renderSide(); renderStatus(); updatePreviews(); updateFormTabs(); }); }
function full(){ saveDraft(); keepScroll(renderAll); }
function renderAll(){ renderList(); renderForm(); renderSide(); renderStatus(); }

// 今のタブの検証結果・反映済みデータ
const issLabel = lv=>lv==='error'?'エラー':lv==='big'?'大警告':lv==='line'?'セリフ':isM()?'小警告':'注意';
// 確認済み（無視する）警告：タブ・キャラID・メッセージで覚える。内容が変わって別の警告になれば、また出る。エラーは無視できない
const ACK_KEY='pencilduel.ackIssues';
let acked=new Set(); try{ const a=JSON.parse(localStorage.getItem(ACK_KEY)||'[]'); if(Array.isArray(a)) acked=new Set(a); }catch(e){}
const saveAck=()=>{ try{ localStorage.setItem(ACK_KEY,JSON.stringify([...acked])); }catch(e){} };
const issAll = ()=>(isM()?validateMasters(masters,units):validateUnits(units)).map(x=>{ const it=list()[x.i]; return {...x,k:`${tab}|${it?it.id:'*'}|${x.msg}`}; });
const isIgn = x=>x.level!=='error'&&acked.has(x.k);
const issuesNow = ()=>issAll().filter(x=>!isIgn(x));
// 右の「検証」欄：i＝今のキャラの番号。無視ボタンと、無視した警告（戻せる）つき
function issBoxHTML(i){
  const all=issAll().filter(x=>x.i===i||x.i===-1), live=all.filter(x=>!isIgn(x)), ign=all.filter(isIgn);
  return (live.length?`<ul class="issues">${live.map(x=>`<li class="${x.level}"${isM()?'':` data-ftab-go="${issueArea(x)}" data-face="${issueFaceNo(x)??''}" title="押すと直す場所を開きます"`}>${issLabel(x.level)}：${esc(x.msg)}${x.level==='error'?'':` <button class="small ack" data-act="ack" data-k="${esc(x.k)}" title="確認済みにして表示しない">無視</button>`}</li>`).join('')}</ul>`:'<p class="ok small nm">問題は見つかりませんでした。</p>')
   +(ign.length?`<details class="ign"><summary>無視した警告（${ign.length}件）</summary><ul class="issues">${ign.map(x=>`<li class="${x.level}">${issLabel(x.level)}：${esc(x.msg)} <button class="small ack" data-act="unack" data-k="${esc(x.k)}">戻す</button></li>`).join('')}</ul></details>`:'');
}
function renderStatus(){
  const applied=isM()?loadMasters(units):loadUnits(), iss=issuesNow();
  const e=iss.filter(x=>x.level==='error').length, w=iss.filter(x=>x.level==='warn').length, bg=iss.filter(x=>x.level==='big').length, ln=iss.filter(x=>x.level==='line').length;
  const d=diffLists(list(),isM()?applied.masters:applied.units), dirty=d.rows.length||d.order;
  const cnt=['chg','add','del'].map(k=>[k,d.rows.filter(r=>r.kind===k).length]).filter(([,n])=>n).map(([k,n])=>`${DIFF_KIND[k]}${n}`).join('・')||'並び順';
  document.querySelector('#status').innerHTML=
    `<b class="sub">${isM()?TERMS.player:TERMS.unit}：</b>`+(dirty
      ?`<span class="dirty">● ゲームに未反映の変更（${cnt}）</span> <button class="small" data-act="diffOpen" title="どこが違うか・どちらが新しいかを表示">内容を見る</button>`
      :`<span class="clean">✓ ゲームと同じ内容（${applied.source==='custom'?'反映済みデータ':'標準データ'}）</span>`)+
    ` <span class="sub">エラー${e}・${isM()?`大警告${bg}・小警告${w}`:`注意${w}`}${ln?`・セリフ${ln}`:''}</span>`;
  document.querySelector('#unapply').hidden = applied.source!=='custom';
  document.querySelector('#exportJS').textContent=`${isM()?'masters.js':'units.js'} を書き出し`;
  document.querySelector('#simbtn').hidden=isM(); // バランス検証はサーヴァントだけ
  const dlg=document.querySelector('#diffdlg'); if(dlg&&dlg.open) renderDiff();
}

// ---------- 未反映の変更：どこが違うか・どちらが新しいか ----------
// 下書きの編集時刻はキャラごとに記録する（saveDraft のたびに中身が変わったIDへ今の時刻）。
// ゲーム側の時刻は「ゲームに反映」した時刻、または js/units.js・js/masters.js のファイル更新日時（サーバーの Last-Modified）
const EDIT_KEY='pencilduel.editorEdits', APPLIED_AT={units:'pencilduel.unitsAt',masters:'pencilduel.mastersAt'};
const DATA_FILE={units:'js/units.js',masters:'js/masters.js'};
const DIFF_KIND={chg:'変更',add:'下書きだけ',del:'ゲームだけ'};
let edits={units:{},masters:{}};
try{ const o=JSON.parse(localStorage.getItem(EDIT_KEY)||'null'); if(o) edits={units:o.units||{},masters:o.masters||{}}; }catch(e){}
const savedSnap={units:new Map(),masters:new Map()};
const snapOf=L=>new Map(L.map(x=>[x.id,JSON.stringify(x)]));
function snapReset(){ savedSnap.units=snapOf(units); savedSnap.masters=snapOf(masters); }
function stampEdits(){
  const now=Date.now(); let ch=false;
  [['units',units],['masters',masters]].forEach(([k,L])=>{
    const prev=savedSnap[k], next=snapOf(L);
    next.forEach((s,id)=>{ if(prev.get(id)!==s){ edits[k][id]=now; ch=true; } });
    prev.forEach((s,id)=>{ if(!next.has(id)){ edits[k][id]=now; ch=true; } });
    savedSnap[k]=next;
  });
  if(ch) try{ localStorage.setItem(EDIT_KEY,JSON.stringify(edits)); }catch(e){}
}
const appliedAt=k=>{ try{ const v=+localStorage.getItem(APPLIED_AT[k]); return v>0?v:null; }catch(e){ return null; } };
function setAppliedAt(k,on){ try{ if(on) localStorage.setItem(APPLIED_AT[k],String(Date.now())); else localStorage.removeItem(APPLIED_AT[k]); }catch(e){} }
// js/units.js・js/masters.js を取り直して、更新日時と「ページを開いた後に書き換わったか」を調べる
const FILE_INFO={}; // k → {at:ms|null, stale:bool, data:配列|null} / 'pending'
function checkFile(k,force){
  if(FILE_INFO[k]&&(!force||FILE_INFO[k]==='pending')) return;
  FILE_INFO[k]='pending';
  fetch(DATA_FILE[k],{cache:'no-store'}).then(async r=>{
    if(!r.ok) throw 0;
    const lm=r.headers.get('Last-Modified'), txt=await r.text();
    let data=null; try{ data=k==='masters'?parseMastersFile(txt):parseUnitsFile(txt); }catch(e){}
    const mem=k==='masters'?(typeof DEFAULT_MASTERS!=='undefined'?DEFAULT_MASTERS:[]).map(normalizeMaster):normalizeUnits(DEFAULT_UNITS);
    FILE_INFO[k]={at:lm?Date.parse(lm):null, data, stale:!!data&&!deepEq(data,mem)};
  }).catch(()=>{ FILE_INFO[k]={at:null,data:null,stale:false}; }).then(()=>renderStatus());
}
const fmtAt=t=>{ if(!t) return '不明'; const d=new Date(t), p=n=>String(n).padStart(2,'0'); return `${d.getFullYear()}/${p(d.getMonth()+1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };

// 比較（キーの順番・undefined の項目は無視）
const isObj=v=>v!==null&&typeof v==='object';
const strArr=v=>Array.isArray(v)&&v.every(x=>typeof x==='string');
function deepEq(a,b){
  if(a===b) return true;
  if(!isObj(a)||!isObj(b)||Array.isArray(a)!==Array.isArray(b)) return false;
  const ka=Object.keys(a).filter(k=>a[k]!==undefined), kb=Object.keys(b).filter(k=>b[k]!==undefined);
  return ka.length===kb.length&&ka.every(k=>deepEq(a[k],b[k]));
}
// 違う項目の一覧 [{p:[キー…], a:ゲーム側, b:下書き側, lines?:true}]。セリフ・属性のような文字列の配列はまとめて1項目
function diffPaths(a,b,p=[],out=[]){
  if(deepEq(a,b)) return out;
  if((strArr(a)||strArr(b))&&(a==null||strArr(a))&&(b==null||strArr(b))){ out.push({p,a:a||[],b:b||[],lines:true}); return out; }
  if(isObj(a)&&isObj(b)&&Array.isArray(a)===Array.isArray(b)){
    [...new Set([...Object.keys(a),...Object.keys(b)])].forEach(k=>diffPaths(a[k],b[k],p.concat(k),out));
    return out;
  }
  out.push({p,a,b}); return out;
}
// draft＝下書き、game＝比較先。rows: [{id, kind:'chg'|'add'|'del', d:下書き, g:比較先, diffs}]、order＝並び順だけ違う
function diffLists(draft,game){
  const gm=new Map(game.map(x=>[x.id,x])), dm=new Map(draft.map(x=>[x.id,x])), rows=[];
  draft.forEach(d=>{ const g=gm.get(d.id);
    if(!g) rows.push({id:d.id,kind:'add',d});
    else if(!deepEq(d,g)) rows.push({id:d.id,kind:'chg',d,g,diffs:diffPaths(g,d)}); });
  game.forEach(g=>{ if(!dm.has(g.id)) rows.push({id:g.id,kind:'del',g}); });
  const order=!rows.length&&draft.map(x=>x.id).join('\n')!==game.map(x=>x.id).join('\n');
  return {rows,order};
}
// 項目名（例：スキル2 › 効果1 › 値）
const SEG={name:'名前',ruby:'ルビ',cls:'クラス',cost:'コスト',hp:'HP',traits:'属性',link:'リンク',memo:'メモ',wip:'制作中',fit:'画像の位置',lines:'セリフ',ult:TERMS.ult,
  pre:'再臨前',post:'再臨後',acts:'行動数',c:'色',dmg:'ダメージ',np:'NP',star:'スター',label:'名前',line:'専用セリフ',pick:'対象の選び方',br:'改行位置',
  k:'種類',t:'対象',v:'値',turns:'ターン',times:'回数',chance:'確率',roll:'出目で分岐',fixed:'相手の効果を受けない',color:'色指定',trait:'特攻・特防の対象',at:'タイミング',max:'最大HP',text:'説明文',cond:'条件',sure:'解除・無効不可',vs:'対象の状態',from:'コピー元',noExtra:'エクストラなし',
  key:'場面',who:'誰',face:'顔',card:'カード',cut:'カットインの立ち絵',x:'横',y:'縦',z:'拡大',master:'マスター'};
// roots＝[下書き側, 比較先側]（スキル名・効果の種類を引くため）。どちらか見つかったほうを使う
function pathLabel(p,m,roots){
  const out=[], at=n=>{ for(const r of roots||[]){ const v=getPath(r,p.slice(0,n).join('.')); if(v) return v; } return null; };
  for(let i=0;i<p.length;i++){
    const s=p[i], n=p[i+1];
    const idx={faces:m?'補助':'鉛筆',skills:'スキル',spells:'令呪',eff:'効果',condLines:'条件つきセリフ'}[s];
    if(idx&&/^\d+$/.test(n)){
      const o=at(i+2); let extra='';
      if(o&&(s==='skills'||s==='spells')&&o.name) extra=`「${o.name}」`;
      else if(o&&s==='eff'&&o.k&&FX[o.k]) extra=`（${FX[o.k].name.replace(/\(x以下\)/,'')}）`;
      out.push(`${idx}${+n+1}${s==='faces'?'面':''}${extra}`); i++; continue; }
    if(p[i-1]==='lines'){ out.push((m?MASTER_LINE_KEYS:LINE_KEYS)[s]||s); continue; }
    if(p[i-1]==='fit'&&s==='np'){ out.push('カットインの顔'); continue; }
    out.push(SEG[s]??s);
  }
  return out.join(' › ')||'全体';
}
function valText(v,p,m){
  const last=p[p.length-1];
  if(v===undefined||v===null) return '（なし）';
  if(p[p.length-2]==='eff'&&isObj(v)){ try{ return effLines([v],undefined,m?mTLabel:undefined)[0]; }catch(e){} }
  if(last==='k'&&FX[v]) return FX[v].name;
  if(last==='t'&&TARGETS[v]) return m?mTLabel(v):TARGETS[v];
  if(last==='c'&&TERMS[v]) return TERMS[v];
  if(last==='c'&&v==='ASC') return TERMS.ascFull;
  if(typeof v==='boolean') return v?'あり':'なし';
  const s=typeof v==='string'?`「${v}」`:JSON.stringify(v);
  return s.length>80?s.slice(0,80)+'…':s;
}
function diffItemHTML(x,m,roots){
  const lab=`<span class="dlab">${esc(pathLabel(x.p,m,roots))}</span>`;
  if(x.lines){
    const rm=x.a.filter(s=>!x.b.includes(s)), ad=x.b.filter(s=>!x.a.includes(s));
    const ls=[...rm.map(s=>`<li class="drm">− ${esc(s)}</li>`),...ad.map(s=>`<li class="dad">＋ ${esc(s)}</li>`)];
    return `<li>${lab}${ls.length?`<ul class="dlines">${ls.join('')}</ul>`:' <span class="sub">並び順の変更</span>'}</li>`;
  }
  const dl=typeof x.a==='number'&&typeof x.b==='number'?(()=>{ const d=Math.round((x.b-x.a)*100)/100; return ` <span class="ddelta ${d>0?'up':'down'}">(${d>0?'+':''}${d})</span>`; })():'';
  return `<li>${lab} <span class="dold">${esc(valText(x.a,x.p,m))}</span> → <span class="dnew">${esc(valText(x.b,x.p,m))}</span>${dl}</li>`;
}
let lastDiff=null;
// 差分を更新履歴の Markdown にする
function diffMarkdown(){
  const {d,m,vsFile,gName,file}=lastDiff, noun=m?TERMS.player:TERMS.unit, dt=new Date(), p=n=>String(n).padStart(2,'0');
  const out=[`# 更新履歴（${noun}）`,'',`${dt.getFullYear()}-${p(dt.getMonth()+1)}-${p(dt.getDate())} 時点。${vsFile?'標準データ':gName}（${file}）と編集中データの差分です。`,''];
  const sec=(title,rows,f)=>{ if(!rows.length) return; out.push(`## ${title}`,''); rows.forEach(r=>out.push(...f(r),'')); };
  sec('変更',d.rows.filter(r=>r.kind==='chg'),r=>[`### ${r.d.name||r.id}（${r.id}）`,...r.diffs.map(x=>{
    const lab=pathLabel(x.p,m,[r.d,r.g]);
    if(x.lines){ const rm=x.a.filter(s=>!x.b.includes(s)), ad=x.b.filter(s=>!x.a.includes(s)); return `- ${lab}：${[...rm.map(s=>`−「${s}」`),...ad.map(s=>`＋「${s}」`)].join(' ')||'並び順の変更'}`; }
    const dl=typeof x.a==='number'&&typeof x.b==='number'?`（${x.b-x.a>0?'+':''}${Math.round((x.b-x.a)*100)/100}）`:'';
    return `- ${lab}：${valText(x.a,x.p,m)} → ${valText(x.b,x.p,m)}${dl}`; })]);
  sec('追加',d.rows.filter(r=>r.kind==='add'),r=>[`- ${r.d.name||r.id}（${r.id}）`]);
  sec('削除',d.rows.filter(r=>r.kind==='del'),r=>[`- ${r.g.name||r.id}（${r.id}）`]);
  if(!d.rows.length) out.push(d.order?'並び順だけが違います。':'違いはありません。','');
  return out.join('\n');
}
let diffVs='game'; // 比較先：game＝ゲームで使っているデータ / file＝js/units.js（反映済みデータを使っているときだけ選べる）
function renderDiff(){
  const dlg=document.querySelector('#diffdlg'), k=isM()?'masters':'units', m=isM(), un=m?TERMS.player:TERMS.unit;
  const applied=m?loadMasters(units):loadUnits(), custom=applied.source==='custom', fi=FILE_INFO[k]&&FILE_INFO[k]!=='pending'?FILE_INFO[k]:null;
  const vsFile=!custom||diffVs==='file';
  const game=vsFile?(m?(typeof DEFAULT_MASTERS!=='undefined'?DEFAULT_MASTERS:[]).map(normalizeMaster):normalizeUnits(DEFAULT_UNITS)):(m?applied.masters:applied.units);
  const d=diffLists(list(),game), file=DATA_FILE[k];
  const gName=vsFile?file:'反映済みデータ', gAt=vsFile?(fi?fi.at:null):appliedAt(k);
  const gAtText=vsFile?(FILE_INFO[k]==='pending'?'確認中…':fi&&fi.at?`ファイル更新 ${fmtAt(fi.at)}`:'ファイル更新日時 不明'):(gAt?`反映 ${fmtAt(gAt)}`:'反映日時 不明（記録前に反映）');
  const ed=edits[k]||{}, lastEd=Math.max(0,...list().map(x=>ed[x.id]||0),...d.rows.map(r=>ed[r.id]||0))||null;
  // キャラごとの新旧
  const newer=r=>{
    const t=ed[r.id];
    if(r.kind==='add'&&r.d.wip&&vsFile) return {c:'nwip',t:'制作中（js書き出しに含めないので、ずっとここに出ます）'};
    if(!t) return {c:'nunk',t:`下書きでの編集記録なし → ${gName}側が変わった可能性`};
    if(!gAt) return {c:'nunk',t:`下書き編集 ${fmtAt(t)}（${gName}の日時が不明）`};
    return t>gAt?{c:'ndraft',t:`下書きのほうが新しい（編集 ${fmtAt(t)}）`}:{c:'ngame',t:`${gName}のほうが新しい（下書き編集 ${fmtAt(t)}）`};
  };
  const nmOf=r=>esc((r.d||r.g).name||r.id);
  const rows=d.rows.map(r=>{
    const n=newer(r), take=r.kind==='add'?'':`<button class="small" data-act="diffTake" data-id="${esc(r.id)}" data-vs="${vsFile?'file':'game'}" title="この${un}を${esc(gName)}の内容で置き換えます">${r.kind==='del'?'下書きに戻す':`${esc(gName)}の内容にする`}</button>`;
    const body=r.kind==='chg'?`<ul class="ditems">${r.diffs.slice(0,40).map(x=>diffItemHTML(x,m,[r.d,r.g])).join('')}${r.diffs.length>40?`<li class="sub">…ほか${r.diffs.length-40}項目</li>`:''}</ul>`
      :`<p class="sub nm">${r.kind==='add'?`${esc(gName)}にはいない${un}です（下書きで追加）`:`下書きにはいない${un}です（下書きで削除）`}</p>`;
    return `<div class="drow"><div class="dhead"><b>${nmOf(r)}</b><span class="sub small">${esc(r.id)}</span><span class="dkind ${r.kind}">${DIFF_KIND[r.kind]}</span><span class="dnewer ${n.c}">${esc(n.t)}</span><span class="grow"></span>${take}</div>${body}</div>`;
  }).join('');
  const cnt=['chg','add','del'].map(k=>[k,d.rows.filter(r=>r.kind===k).length]).filter(([,n])=>n).map(([k,n])=>`${DIFF_KIND[k]}${n}`).join('・');
  lastDiff={d,m,vsFile,gName,file};
  dlg.innerHTML=`<h3>${vsFile?'標準データとの差分':'未反映の変更'}（${m?TERMS.player:TERMS.unit}）</h3>
    ${cnt?`<p class="dsum">${esc(cnt)}　<span class="sub small">${vsFile?`標準データ＝${file}。左の取り消し線が標準、右が編集中の値です`:''}</span></p>`:''}
    ${custom?`<div class="row dvs"><span class="sub">比較先：</span>${[['game','ゲームで使用中（反映済みデータ）'],['file',file]].map(([v,l])=>`<button class="small ${diffVs===v?'on':''}" data-act="diffVs" data-v="${v}">${esc(l)}</button>`).join('')}</div>`:''}
    <table class="dtimes"><tr><th>編集中の下書き</th><td>最終編集 ${fmtAt(lastEd)}</td></tr>
      <tr><th>${esc(gName)}</th><td>${gAtText}${vsFile?'':`<br><span class="sub small">ゲームはこのデータを使っています（${file} は使われていません）</span>`}</td></tr></table>
    ${lastEd&&gAt?`<p class="dverdict ${lastEd>gAt?'ndraft':'ngame'}">${lastEd>gAt?`全体では<b>編集中の下書き</b>のほうが新しい`:`全体では<b>${esc(gName)}</b>のほうが新しい（下書きを最後に編集した後で更新されています）`}</p>`:''}
    ${vsFile&&fi&&fi.stale?`<p class="dstale">⚠ ${file} はこのページを開いた後に書き換わっています。この比較は開いた時点の内容です。<button class="small" data-act="reloadPage">再読み込み</button></p>`:''}
    <p class="sub small nm">日時はキャラごとの「下書きを最後に編集した時刻」と、${vsFile?`${file} のファイル更新日時（ファイル全体で1つ）`:'「ゲームに反映」した時刻'}を比べています。編集記録はこの機能を入れた後の編集からです。</p>
    ${rows||(d.order?`<p>並び順だけが違います。</p>`:`<p class="ok">違いはありません。</p>`)}
    <div class="row dfoot"><span class="grow"></span><button data-act="diffMd" title="この差分を更新履歴として .md で保存">.md で書き出し</button><button data-act="diffClose">閉じる</button></div>`;
}

// 制作中トグル：ONの間は js の書き出し（units.js / masters.js）に含めない。ゲームへの反映・JSON書き出しには含まれる
const wipIn = d=>`<label class="wipin"><input type="checkbox" data-p="wip" data-t="bool" data-act="structural" ${d.wip?'checked':''}> 制作中（js書き出しに含めない）<small>ONの間は units.js / masters.js の書き出しから外れます。ゲームへの反映とJSON書き出しには含まれます</small></label>`;

// ---------- 一覧 ----------
function tabsHTML(){
  return `<div class="edtabs" role="tablist">${[['units',TERMS.unit],['masters',TERMS.player]].map(([k,l])=>
    `<button role="tab" aria-selected="${tab===k}" class="${tab===k?'on':''}" data-act="tab" data-tab="${k}">${l}</button>`).join('')}</div>`;
}
function renderList(){
  const iss=issuesNow(), L=list();
  // 設定「原作キャラを含まない」がONの間は、原作キャラを一覧に出さない（データ自体は残る。添字は元の並びのまま）
  const hid=u=>noCanon()&&(isM()?CANON_MASTER_IDS:CANON_UNIT_IDS).includes(u.id);
  const vis=L.filter(u=>!hid(u));
  if(L[selIdx()]&&hid(L[selIdx()])){ const f=L.findIndex(u=>!hid(u)); if(f>=0) setSel(f); }
  const si=selIdx();
  document.querySelector('#list').innerHTML=`${tabsHTML()}
    <div class="row"><b>${isM()?TERMS.player:TERMS.unit}一覧</b><span class="sub small">${vis.length}${isM()?'人':'体'}</span></div>
    <div class="ulist">${L.map((u,i)=>{
      if(hid(u)) return '';
      const e=iss.filter(x=>x.i===i&&x.level==='error').length, w=iss.filter(x=>x.i===i&&x.level==='warn').length, bg=iss.filter(x=>x.i===i&&x.level==='big').length, ln=iss.filter(x=>x.i===i&&x.level==='line').length;
      return `<button class="uitem ${i===si?'on':''}" data-act="sel" data-i="${i}">
        ${isM()?'':clsBadge(u.cls,true)}${faceImg(u,'face xs')}<span class="uname">${esc(u.name)||'（名前なし）'}</span>${u.wip?'<span class="wipbadge" title="制作中：js書き出しに含まれません">制作中</span>':''}${u.enemy?`<span class="wipbadge enemybadge" title="エネミー専用：通常の編成には出ません">${esc(ENEMY_KINDS[u.enemy]||'')}</span>`:''}<span class="sub small">C${u.cost}</span>
        ${e?`<span class="dot err" title="エラー${e}件">${e}</span>`:bg?`<span class="dot big" title="大警告${bg}件${w?`・小警告${w}件`:''}">${bg}</span>`:w?`<span class="dot wrn" title="${isM()?'小警告':'注意'}${w}件">${w}</span>`:ln?`<span class="dot lin" title="セリフ${ln}件">${ln}</span>`:''}</button>`;
    }).join('')}</div>
    <div class="row">
      <button class="small" data-act="add">＋ 追加</button>
      <button class="small" data-act="dup" ${cur()?'':'disabled'}>複製</button>
      <button class="small" data-act="move" data-d="-1" ${si>0?'':'disabled'} title="上へ">↑</button>
      <button class="small" data-act="move" data-d="1" ${si<L.length-1?'':'disabled'} title="下へ">↓</button>
      <button class="small danger" data-act="del" ${cur()?'':'disabled'}>削除</button>
    </div>
    <div class="row">
      <button class="small" data-act="exportOne" ${cur()?'':'disabled'} title="選択中の1${isM()?'人':'体'}をJSONで書き出し">1${isM()?'人':'体'}を書き出し</button>
      <button class="small" data-act="importOne" title="書き出した1${isM()?'人':'体'}のJSON（複数入りでも可）を一覧の末尾に追加">1${isM()?'人':'体'}を読み込み</button>
    </div>`;
}

// ---------- マスターの編集（マスタールール・マスターチーム用） ----------
// 新しいマスターはコスト4（星4）のひな形。警告が出ない状態から始める
function newMaster(){
  const t=masterTpl(4), sp=n=>{ const x=SPELL_TPL.find(y=>y.name===n); return {name:x.name,eff:clone(x.eff).map(normEff)}; };
  return { id:uniqueId('master'), name:'新しいマスター', cls:TERMS.player, cost:4, hp:t.hp, master:true, fit:normFit(), lines:Object.fromEntries(Object.keys(MASTER_LINE_KEYS).map(k=>[k,[]])),
    faces:t.faces, spells:[sp('霊子譲渡'),sp('応急手当'),sp('瞬間強化')] };
}
// 令呪テンプレの選択肢：名前＋効果（対象つき）のかんたんな紹介
const spellTplLabel = t=>`${t.name}｜${effsText(t.eff,null,mTLabel)}`;
const mFaceText = f=>f.eff.length?effsText(f.eff,null,mTLabel):'無（何も起きない）';
function renderMasterForm(el){
  const m=cur();
  if(!m){ el.innerHTML=`<section class="sec"><p>${TERMS.player}がいません。「＋ 追加」から作成してください。</p></section>`; return; }
  const ma=RULESETS.master.masterAtk;
  el.innerHTML=`
  <section class="sec"><h2>基本情報</h2>
    <p class="sub small nm">マスタールール（${TERMS.unit}1騎＋${TERMS.player}）とマスターチーム（${TERMS.unit}3騎＋${TERMS.player}）で使う${TERMS.player}です。</p>
    ${wipIn(m)}
    <div class="fields">
      <label>名前<input data-p="name" value="${esc(m.name)}"></label>
      <label>ID<input data-p="id" value="${esc(m.id)}"><small>半角英数字・_・-（${TERMS.unit}と重ならないこと）</small></label>
      <label>コスト<input type="number" min="0" data-p="cost" data-t="num" value="${m.cost}"><small data-mprev="atk">攻撃：相手${TERMS.player}へ${m.cost*ma.master}・相手${TERMS.unit}へ${m.cost*ma.svt}（マスタールール）</small></label>
      <label>HP<input type="number" min="1" step="5" data-p="hp" data-t="num" value="${m.hp}"><small>0になると自軍${TERMS.unit}がこの値のダメージを受ける</small></label>
      <label class="wide">キャラクター設定のリンク（任意）<input type="url" data-p="link" data-t="optstr" value="${esc(m.link||'')}" placeholder="https://…"></label>
      ${memoIn(m)}
    </div>
    <div class="row tplrow"><button class="small" data-act="applyMTpl">このコストのテンプレを適用</button>
      <small class="sub">HPと補助の6面を、コスト${m.cost}の標準値（HP＝コスト×100・4番は強め・ほかはコストと同じ数の面）に置き換えます（令呪・セリフは変えません）</small></div>
  </section>
  <section class="sec"><h2>画像</h2>
    <p class="sub small nm"><code>${IMG_DIR}</code> にIDと同じ名前の ${IMG_EXT} を置くと自動で使われます（なければ仮画像）。</p>
    <div class="imged"><div class="imgfield isface"><span class="imgprev" data-imgprev="face">${faceImg(m,'face lg')}</span>
      <span class="imglab">${IMG_KEYS.face}</span><code data-imgpath="face">${esc(IMG_DIR+m.id)}.${IMG_EXT}</code></div></div>
    <div class="fited"><div class="fitgrp"><b>${IMG_KEYS.face}</b>
      ${[['x','左右'],['y','上下'],['z','拡大']].map(([a,lab])=>`<label class="fitrow"><span>${lab}</span>
        <input type="range" min="${FIT_RANGE[a][0]}" max="${FIT_RANGE[a][1]}" step="1" data-p="fit.face.${a}" data-t="num" value="${m.fit.face[a]}">
        <output data-fitout="face.${a}">${m.fit.face[a]}%</output></label>`).join('')}
      <button class="small" data-act="fitReset" data-k="face">リセット</button></div>
    <div class="fitgrp"><b>${IMG_KEYS.tile}</b>${tileFitHint(m)}
      ${[['x','左右'],['y','上下'],['z','拡大']].map(([a,lab])=>`<label class="fitrow"><span>${lab}</span>
        <input type="range" min="${FIT_RANGE[a][0]}" max="${FIT_RANGE[a][1]}" step="1" data-p="fit.tile.${a}" data-t="num" value="${m.fit.tile[a]}">
        <output data-fitout="tile.${a}">${m.fit.tile[a]}%</output></label>`).join('')}
      <button class="small" data-act="fitReset" data-k="tile">リセット</button></div></div>
  </section>
  <section class="sec"><h2>補助（${TERMS.player}の鉛筆の6面）</h2>
    <p class="sub small nm">${TERMS.player}フェイズの「補助」で振り、出た面の効果を<b>そのターンだけ</b>適用します（効果ごとの「ターン」で2ターン以上にもできます）。効果のない面は「無」（何も起きない）。「敵${TERMS.player}」へのダメージは、相手が令呪1画で防げます。</p>
    <div class="mfaceed">${m.faces.map((f,i)=>`<div class="mfacerow">
      <span class="die">${i+1}</span>
      <div class="mfbody"><input data-p="faces.${i}.label" value="${esc(f.label)}" placeholder="面の名前（効果がなければ「無」）">
        ${effList(`faces.${i}.eff`,f.eff,'master')}
        <div class="preview mprev" data-prev="mface" data-i="${i}">${esc(mFaceText(f))}</div>
        ${ownLineIn(`faces.${i}.line`,f.line,MASTER_LINE_KEYS.support)}</div>
    </div>`).join('')}</div>
  </section>
  <section class="sec"><h2>セリフ</h2>
    <p class="sub small nm">1行に1つずつ書きます。複数あるときは、その場面でランダムに1つを${TERMS.player}の帯から吹き出しで表示します。補助の面・令呪ごとの専用セリフは、各項目の欄で設定できます（空ならここのセリフ）。</p>
    <div class="lineed">${Object.entries(MASTER_LINE_KEYS).map(([k,lab])=>`<label class="linefield">
      <span class="linelab">${lab}<span class="sub small" data-linecount="${k}">${m.lines[k].length}件</span></span>
      <textarea data-p="lines.${k}" data-t="lines" rows="${Math.max(2,m.lines[k].length)}" placeholder="${esc(lab)}のセリフ">${esc(m.lines[k].join(String.fromCharCode(10)))}</textarea></label>`).join('')}</div>
  </section>
  ${condLinesSecHTML(m)}
  <section class="sec"><h2>令呪</h2>
    <p class="sub small nm">マスタールールは1試合1回・3つから1つ。マスターチームは3画で、同じ効果は1回まで（使うと行動回数-1）。マスターチームでは「自軍${TERMS.unit}」の効果は選んだ1騎にかかります。</p>
    ${m.spells.map((s,i)=>`<div class="subcard">
      <div class="row"><b>令呪${i+1}</b></div>
      <div class="fields"><label>名前<input data-p="spells.${i}.name" value="${esc(s.name)}"></label>
        <label>ルビ（任意）<input data-p="spells.${i}.ruby" value="${esc(s.ruby||'')}" placeholder="よみがな"></label>
        <label>汎用令呪から入力<select data-spl="${i}"><option value="">（選ぶと名前と効果を置き換えます）</option>${SPELL_TPL.map((t,k)=>opt(k,spellTplLabel(t),'')).join('')}</select></label></div>
      ${effList(`spells.${i}.eff`,s.eff,'master')}
      <div class="preview mprev" data-prev="spell" data-i="${i}">${esc(effsText(s.eff,null,mTLabel))}</div>
      ${ownLineIn(`spells.${i}.line`,s.line,MASTER_LINE_KEYS.spell)}
    </div>`).join('')}
  </section>
  <section class="sec"><h2>令呪カットイン</h2>
    <p class="sub small nm">令呪を使ったときに出るカットインです。名前は使った令呪の名前（下のプレビューは令呪1）。画像の位置を調整できます。</p>
    <div class="subcard ctedit">
      <div class="row"><b>カットイン</b><span class="grow"></span><button class="small" data-act="mctReplay">▶ 再生</button></div>
      <div class="ctprev" data-mctprev></div>
      ${cutinFitHTML(m)}
    </div>
  </section>
  ${traitDatalist()}`;
  mctUpdate(true);
}
function renderMasterSide(el){
  const m=cur(); if(!m){ el.innerHTML=''; return; }
  el.innerHTML=`
    <div class="sidecard">
      <div class="row"><b>補助の鉛筆プレビュー</b><span class="grow"></span><button class="primary small" data-act="roll">転がす</button></div>
      <div class="pencil" aria-label="${TERMS.player}の鉛筆の6面"><div class="peraser"></div><div class="pferrule"></div>
        <div class="pbody">${m.faces.map((f,i)=>`<div class="pface ${rollIdx===i?'hit':''}"><span class="dieb">${i+1}</span><span class="mflabel ${f.eff.length?'':'sub'}">${esc(f.eff.length?f.label||'（名前なし）':'無')}</span></div>`).join('')}</div>
        <div class="ptip"><i></i></div></div>
      <div id="rollres" class="rollres">${rollResultHTML(m)}</div>
    </div>
    <div class="sidecard"><b>検証</b>
      ${issBoxHTML(msel)}
    </div>
    <div class="sidecard"><b>数値の目安</b>
      <table class="stats">
        <tr><td>HP ／ コスト</td><td>${m.hp} ／ ${m.cost}</td></tr>
        <tr><td>補助で効果が出る確率</td><td>${Math.round(m.faces.filter(f=>f.eff.length).length/6*100)}%</td></tr>
        <tr><td>全${TERMS.player}の平均 HP ／ コスト</td><td>${Math.round(masters.reduce((s,x)=>s+x.hp,0)/masters.length)} ／ ${(masters.reduce((s,x)=>s+x.cost,0)/masters.length).toFixed(1)}</td></tr>
      </table>
    </div>`;
}

// ---------- 編集フォーム ----------
const opt=(v,label,c)=>`<option value="${esc(v)}" ${String(v)===String(c??'')?'selected':''}>${esc(label)}</option>`;
// ref：基準値（unitRefText の種類）を入力欄の下に小さく出す
// ボス補正の入力欄（基本情報とバランス検証の「ボス化」で共用。data-p で今のキャラに入る。空・既定値なら項目を消す）
const bossAdjInputs = u=>Object.entries(BOSS_ADJ).map(([k,c])=>`<label class="mini"><span>${esc(c.name)}${c.unit?`（${c.unit}）`:''}</span><input type="number" min="${c.min}" max="${c.max}" step="${c.step}" data-p="${k}" data-t="bossadj" value="${u[k]??''}" placeholder="${c.def}"></label>`).join('');
const numIn=(p,v,label,ref)=>`<label class="mini${ref?' hasref':''}"><span>${label}</span><input type="number" data-p="${p}" data-t="num" value="${v}">${ref?`<small class="uref" data-uref="${ref}" data-rp="${p}"></small>`:''}</label>`;
const memoIn=d=>`<label class="wide">メモ（ゲーム中では使いません）<textarea data-p="memo" data-t="optstr" rows="${Math.max(2,String(d.memo||'').split(String.fromCharCode(10)).length)}" placeholder="調整の意図や、あとで直したいところなど">${esc(d.memo||'')}</textarea></label>`;
const optNum=(p,v,label)=>`<label class="mini"><span>${label}</span><input type="number" min="0" data-p="${p}" data-t="optnum" value="${v??''}" placeholder="-"></label>`;
// マスターの補助の面のターン数：空＝1ターン（次の自分のターン開始まで・既定）。2以上は自分のターン開始をその回数迎えるまで
const faceTurns=(p,v)=>`<label class="mini" title="既定は1ターン（次の自分のターン開始まで。相手の手番にも効きます）。2ターン以上なら、自分のターン開始をその回数迎えるまで続きます。0はターンでは消えません（回数を使い切るまで）"><span>ターン</span><select data-p="${p}" data-t="optnum0">${opt('','1（既定）',v>1||v===0?v:'')}${opt(0,'0（ターン無制限）',v===0?0:'')}${[2,3,4,5].map(n=>opt(n,`${n}`,v)).join('')}${v>5?opt(v,`${v}`,v):''}</select></label>`;

// 選択画面のタイルの見た目（3:4）と説明。左右・上下は「中央に持ってきたい点」、拡大すると動かせる
function tileFitHint(u){ return `<span class="imgprev tprevw" data-imgprev="tile"><span class="tprev">${unitImg(u,'tile','',u.name)}</span></span><small class="sub">選ぶ画面の枠の見え方。拡大すると、左右・上下で見せたい場所を中央へ寄せられます（初期値はキャラクター画像と同じ）</small>`; }
function renderForm(){
  const u=cur(), el=document.querySelector('#form');
  if(isM()) return renderMasterForm(el);
  if(!u){ el.innerHTML=`<section class="sec"><p>${TERMS.unit}がありません。「＋ 追加」から作成してください。</p></section>`; return; }
  el.innerHTML=`
  <section class="sec"><h2>基本情報</h2>
    ${wipIn(u)}
    <div class="fields">
      <label>名前<input data-p="name" value="${esc(u.name)}"></label>
      <label>ID<input data-p="id" value="${esc(u.id)}"><small>半角英数字・_・-（データの識別用）</small></label>
      <label>クラス<span class="clsin"><span data-clsprev>${clsIconTag(u.cls)}</span><input data-p="cls" list="classlist" value="${esc(u.cls)}"></span>
        <small>一覧から選ぶか、オリジナルのクラス名を入力（相性はなし）</small>
        <datalist id="classlist">${CLASSES.map(c=>`<option value="${esc(c)}">${CLASSES_BASIC.includes(c)?'基本':'エクストラ'}</option>`).join('')}</datalist></label>
      <label>コスト<input type="number" min="0" ${u.enemy?'':`max="${RULES.costCap}"`} data-p="cost" data-t="num" value="${u.cost}"></label>
      <label>HP<input type="number" min="1" step="5" data-p="hp" data-t="num" value="${u.hp}"><small class="uref" data-uref="hp"></small></label>
      <label>エネミー専用<select data-p="enemy" data-t="optstr" data-act="structural">${opt('','なし（通常のキャラ）',u.enemy||'')}${Object.entries(ENEMY_KINDS).map(([k,v])=>opt(k,v,u.enemy||'')).join('')}</select>
        <small>雑魚・ボスは通常の編成・図鑑に出ず、シナリオの相手などでだけ使います。ボスはボスレイド・聖杯戦争のボスにも登場します（コスト上限なし）</small></label>
      <div class="wide bossadj"><span class="lab">ボス補正（ボスレイド・聖杯戦争のボスになったときだけ）</span>${bossAdjInputs(u)}
        <small>空なら既定（HP100%・ほかは0）。HPは難易度で増えるぶんへの割合、攻撃・${TERMS.gauge}は難易度の値に足します。「バランス検証」→ルール「ボス化」で勝率を測れます（自動調整はHPだけ）</small></div>
      <label class="wide">属性（複数可）<input data-p="traits" data-t="tags" value="${esc((u.traits||[]).join('、'))}" placeholder="例：竜、騎乗、王、人型">
        <small>下のボタンで付け外しできます。一覧に無い属性は読点・カンマ・空白で区切って入力。特攻・特防の判定に使います</small></label>
      <div class="wide trpick" data-trpick>${traitPickHTML(u)}</div>
      <label class="wide">キャラクター設定のリンク（任意）<input type="url" data-p="link" data-t="optstr" value="${esc(u.link||'')}" placeholder="https://…">
        <small>http(s) のURL。ゲームのキャラクター詳細に「キャラクター設定」リンクが出ます（別タブで開く）</small></label>
      ${memoIn(u)}
    </div>
    <div class="row tplrow"><label>カード構成テンプレ
      <select id="tplsel">${CARD_TPL_KEYS.map(k=>opt(k,k,tplKey)).join('')}</select></label>
      <button class="small" data-act="applyTpl">このコストのテンプレを適用</button>
      <small class="sub">HPと6面を、コストとカード構成に合わせた標準値に置き換えます（${TERMS.asc}面の${TERMS.asc}後・スキル・セリフは変えません）</small></div>
  </section>
  <section class="sec"><h2>画像</h2>
    <p class="sub small nm">画像は専用フォルダ <code>${IMG_DIR}</code> に、キャラクターのIDと同じ名前の ${IMG_EXT} を置くと自動で使われます（エディタでの指定は不要）。
      カード用画像がなければキャラクター画像をカードにも使います。コマンドカードは「共通の背景」＋「カード用キャラ画像」＋「共通の枠と種別名」の重ね合わせです（共通素材は rules.js の CARD_LAYERS）。</p>
    <div class="imged">
      <div class="imgfield isface"><span class="imgprev" data-imgprev="face">${faceImg(u,'face lg')}</span>
        <span class="imglab">${IMG_KEYS.face}</span>
        <code data-imgpath="face">${esc(IMG_DIR+u.id)}.${IMG_EXT}</code><small class="sub">なければ仮画像</small></div>
      <div class="imgfield iscards"><span class="imgprev" data-imgprev="cards">${cardPreviewHTML(u)}</span>
        <span class="imglab">${IMG_KEYS.card}（任意）</span>
        <code data-imgpath="card">${esc(IMG_DIR+u.id)}${IMG_CARD_SUFFIX}.${IMG_EXT}</code><small class="sub">なければキャラクター画像を使う。背景を透過すると共通背景が見えて映えます</small></div>
    </div>
    <p class="sub small nm">画像がはみ出る・見切れるときは、表示位置と拡大で調整できます（ゲーム画面・カット・カードに反映）。</p>
    <div class="fited">${['face','card','tile'].map(k=>`<div class="fitgrp"><b>${IMG_KEYS[k]}</b>${k==='tile'?tileFitHint(u):''}
      ${[['x','左右'],['y','上下'],['z','拡大']].map(([a,lab])=>`<label class="fitrow"><span>${lab}</span>
        <input type="range" min="${FIT_RANGE[a][0]}" max="${FIT_RANGE[a][1]}" step="1" data-p="fit.${k}.${a}" data-t="num" value="${u.fit[k][a]}">
        <output data-fitout="${k}.${a}">${u.fit[k][a]}%</output></label>`).join('')}
      <button class="small" data-act="fitReset" data-k="${k}">リセット</button></div>`).join('')}</div>
  </section>
  <section class="sec"><h2>セリフ</h2>
    <p class="sub small nm">1行に1つずつ書きます。複数あるときは、その場面でランダムに1つを吹き出しで表示します。</p>
    <div class="lineed">${Object.entries(LINE_KEYS).map(([k,lab])=>`<label class="linefield">
      <span class="linelab">${lab}${LINE_MIN[k]?`<small>（${LINE_MIN[k]}種類以上）</small>`:''}<span class="sub small" data-linecount="${k}">${u.lines[k].length}件</span></span>
      <textarea data-p="lines.${k}" data-t="lines" rows="${Math.max(2,LINE_MIN[k]||0,u.lines[k].length)}" placeholder="${esc(lab)}のセリフ">${esc(u.lines[k].join(String.fromCharCode(10)))}</textarea></label>`).join('')}</div>
  </section>
  ${condLinesSecHTML(u)}
  <section class="sec"><h2>鉛筆の6面</h2>
    <p class="sub small nm">行動回数は行動回数決定フェイズで、コマンドは行動決定フェイズで使います。${RULES.actsTable?'行動回数は全サーヴァント共通の値です。':''}${TERMS.ascFull}面は${TERMS.asc}前に1つ置くのが基本です（霊基再臨しないサーヴァントは置かなくてもかまいません）。</p>
    <div class="faceed">
      <div class="facerow head"><span>出目</span><span>行動回数</span><span>${TERMS.asc}前のコマンド</span><span>${TERMS.asc}後のコマンド</span></div>
      ${u.faces.map((f,i)=>`<div class="facerow">
        <span class="die">${i+1}</span>
        ${RULES.actsTable
          ? `<span class="mini acts" title="行動回数は全サーヴァント共通（rules.js の RULES.actsTable）"><span class="only-narrow">行動回数</span>${RULES.actsTable[i]}回</span>`
          : `<label class="mini acts"><span class="only-narrow">行動回数</span><select data-p="faces.${i}.acts" data-t="num">${[1,2,3].map(n=>opt(n,`${n}回`,f.acts)).join('')}</select></label>`}
        ${cmdEd(`faces.${i}.pre`,f.pre,true)}
        ${cmdEd(`faces.${i}.post`,f.post,false)}
      </div>`).join('')}
    </div>
    <div class="refsum" data-uref="sum"></div>
  </section>
  <section class="sec"><h2>スキル</h2>${u.skills.map(skillEd).join('')}</section>
  ${traitDatalist()}
  <section class="sec"><h2>${TERMS.ult}</h2>
    <div class="subcard">
      <div class="fields">
        <label>名前<input data-p="ult.name" value="${esc(u.ult.name)}"></label>
        <label>ルビ（任意）<input data-p="ult.ruby" value="${esc(u.ult.ruby||'')}" placeholder="よみがな"></label>
        <label>コマンドの色<select data-p="ult.c">${['R','B','G'].map(c=>opt(c,TERMS[c],u.ult.c)).join('')}</select></label>
        <label>対象の選び方<select data-p="ult.pick" data-t="optstr" data-act="structural">${Object.entries(PICKS).map(([k,v])=>opt(k,v,u.ult.pick||'')).join('')}</select></label>
      </div>
      ${effList('ult.eff',u.ult.eff,'ult','ult')}
      <small class="uref" data-uref="ult"></small>
      <div class="preview" data-prev="ult">${esc(effsText(u.ult.eff,u.ult.pick))}</div>
    </div>
    ${cutinEdHTML(u)}
  </section>`;
  formTabsInit(el);
  ctUpdate(true);
  refUpdate();
}
// ---------- フォームのタブ（サーヴァントのみ）：各セクションを見出しでタブに振り分け、開いているタブだけ見せる ----------
// セクションは全部作って hidden で隠す（カットインのプレビューなど、作り直しを前提にしていない部品をそのまま使うため）
const FTABS=[['basic','基本・画像'],['faces','鉛筆の面'],['skills',`スキル・${TERMS.ult}`],['lines','セリフ']];
const FTAB_OF={'基本情報':'basic','画像':'basic','鉛筆の6面':'faces','スキル':'skills',[TERMS.ult]:'skills','セリフ':'lines','条件つきセリフ':'lines'};
let formTab='basic';
function formTabsHTML(){
  const its=issAll().filter(x=>x.i===sel&&!isIgn(x));
  return FTABS.map(([k,n])=>{ const e=its.filter(x=>x.level==='error'&&issueArea(x)===k).length, w=its.filter(x=>x.level!=='error'&&issueArea(x)===k).length;
    const badge=e?`<span class="ebadge err" title="エラー">${e}</span>`:w?`<span class="ebadge warn" title="注意・セリフ">${w}</span>`:'';
    return `<span role="tab" tabindex="0" aria-selected="${k===formTab}" class="etab${k===formTab?' on':''}" data-ftab-go="${k}">${esc(n)}${badge}</span>`; }).join('');
}
function formTabsInit(el){
  el.querySelectorAll(':scope>section.sec').forEach(s=>{ const h=s.querySelector('h2'); s.dataset.ftab=FTAB_OF[h?h.textContent.trim():'']||'basic'; s.hidden=s.dataset.ftab!==formTab; });
  el.insertAdjacentHTML('afterbegin',`<nav class="etabs ftabs" role="tablist" id="ftabs">${formTabsHTML()}</nav>`);
}
function formTabGo(k,face){
  if(isM()||!FTABS.some(([t])=>t===k)) return;
  formTab=k;
  document.querySelectorAll('#form>section.sec').forEach(s=>s.hidden=s.dataset.ftab!==k);
  const nav=document.querySelector('#ftabs'); if(nav) nav.innerHTML=formTabsHTML();
  if(k==='skills') ctUpdate(true); // 隠れていた宝具のカットインを測り直す
  if(face!=null){ const r=document.querySelectorAll('#form .facerow:not(.head)')[face]; if(r){ r.scrollIntoView({block:'center'}); r.classList.add('flash'); setTimeout(()=>r.classList.remove('flash'),1200); return; } }
  // フォームの先頭が画面より上に隠れているときだけ、先頭まで戻す（ページ全体を動かしすぎない）
  const f=document.querySelector('#form'), top=f?f.getBoundingClientRect().top:0; if(top<0) window.scrollTo(0,window.scrollY+top-80);
}
const updateFormTabs=()=>{ const nav=document.querySelector('#ftabs'); if(nav&&!isM()) nav.innerHTML=formTabsHTML(); };
// タブ・検証の指摘を押したら、そのタブへ（Enter / Space でも）
document.addEventListener('click',e=>{ const t=e.target.closest('[data-ftab-go]'); if(t&&!e.target.closest('button')) formTabGo(t.dataset.ftabGo,t.dataset.face===undefined||t.dataset.face===''?null:+t.dataset.face); });
document.addEventListener('keydown',e=>{ const t=e.target; if((e.key==='Enter'||e.key===' ')&&t.dataset&&t.dataset.ftabGo){ e.preventDefault(); t.click(); } });
// ---------- 基準値（js/unit-ref.js の UNIT_REF）：入力欄の近くに小さく出す参考値。警告はしない ----------
const refRange = r=>r[0]==null?`～${r[1]}`:r[1]==null?`${r[0]}～`:`${r[0]}～${r[1]}`;
const refNp = (u,post)=>{ const n=u.faces.filter(f=>(post?f.post:f.pre).c==='B').length, ks=Object.keys(UNIT_REF.np).map(Number); return n?UNIT_REF.np[Math.min(n,Math.max(...ks))]:null; }; // Arts の枚数に合う行
// kind：hp / dmg（再臨前のコマンドのダメージ）/ np（Arts の獲得NP）/ asc（霊基再臨面の再臨後＝4番の面）。path＝コマンドの場所（faces.<面>.pre など）
function unitRefText(u,kind,path){
  const R=UNIT_REF, c=u.cost, post=/\.post$/.test(path||''), cmd=path?getPath(u,path):null;
  if(kind==='hp') return R.hp[c]?`基準 ${refRange(R.hp[c])}`:'';
  if(kind==='dmg'){ const r=cmd&&R.dmg[cmd.c]&&R.dmg[cmd.c][c]; return r?`基準 ${refRange(r)}`:''; }
  if(kind==='np'){ const r=refNp(u,post); return r?`基準 ${refRange(post?r.post:r.pre)}`:''; }
  if(kind==='ult'){ const a=R.ult&&R.ult.all[c], o=R.ult&&R.ult.one[c]; return a||o?`基準（追加効果のない威力${TERMS.ult}） ${[a&&`${TARGETS.enemy_all} ${a}`,o&&`敵単体 ${o}`].filter(Boolean).join('／')}`:''; }
  if(kind==='asc'){ const d=R.ascFace.dmg[c]; return d?'基準 '+Object.entries(R.ascFace.kinds).map(([k,v])=>`${d[k]}+${v.name}`).join('／'):''; }
  return '';
}
// 6面の下に出す合計：通常合計攻撃力・再臨後合計攻撃力（霊基再臨面を除く5面）・NP合計・スター合計
function unitRefSumHTML(u){
  const R=UNIT_REF, c=u.cost, fs=u.faces.filter(f=>f.pre.c!=='ASC'), sum=(a,k)=>a.reduce((s,x)=>s+(x[k]||0),0);
  const pre=sum(fs.map(f=>f.pre),'dmg'), post=sum(fs.map(f=>f.post),'dmg'), all=p=>u.faces.map(f=>f[p]);
  const nPre=refNp(u,false), nPost=refNp(u,true), plus=c>=R.star.plusCost?R.star.plus:[0,0], star=v=>plus[1]?`${v+plus[0]}～${v+plus[1]}`:v;
  const item=(label,val,ref,tip)=>`<span class="refitem"${tip?` title="${esc(tip)}"`:''}>${label} <b>${val}</b>${ref?`<small class="uref">基準 ${esc(String(ref))}</small>`:''}</span>`;
  const noAsc=`${TERMS.ascFull}面を除いた面のダメージの合計`;
  return [
    item('通常合計攻撃力',pre,R.total[c]&&refRange(R.total[c]),noAsc),
    item(`${TERMS.asc}後合計攻撃力`,post,R.postAdd[c]!=null&&`${pre+R.postAdd[c]}（通常+${R.postAdd[c]}）`,noAsc),
    item(`${TERMS.gauge}合計`,`${sum(all('pre'),'np')}%`,nPre&&`最大${nPre.preMax}%`),
    item(`${TERMS.asc}後${TERMS.gauge}合計`,`${sum(all('post'),'np')}%`,nPost&&`最大${nPost.postMax}%`),
    item(`${TERMS.star}合計`,sum(all('pre'),'star'),R.hp[c]&&`${star(R.star.pre)}前後`),
    item(`${TERMS.asc}後${TERMS.star}合計`,sum(all('post'),'star'),R.hp[c]&&`${star(R.star.post)}前後`),
  ].join('');
}
function refUpdate(){
  const u=cur(); if(!u||isM()||typeof UNIT_REF==='undefined') return;
  document.querySelectorAll('[data-uref]').forEach(el=>{
    const k=el.dataset.uref;
    if(k==='sum'){ el.innerHTML=unitRefSumHTML(u); return; }
    el.textContent=unitRefText(u,k,(el.dataset.rp||'').replace(/\.(dmg|np)$/,''));
    if(k==='asc') el.title=Object.values(UNIT_REF.ascFace.kinds).map(v=>`${v.name}：${v.ex}`).join(String.fromCharCode(10));
  });
}
// ---------- 宝具カットイン（改行位置・顔アップ位置・プレビュー・注意） ----------
// 中身は ctUpdate が入れる（名前やルビの入力中もフォーカスを保ったまま更新するため）
const cutinEdHTML=u=>`<div class="subcard ctedit">
      <div class="row"><b>カットイン</b><span class="grow"></span><button class="small" data-act="ctReplay">▶ 再生</button></div>
      <div class="ctbr" data-ctbr></div>
      <div class="ctwarn" data-ctwarn></div>
      <div class="ctprev" data-ctprev></div>
      ${cutinFitHTML(u)}
    </div>`;
// カットインの画像位置スライダー（サーヴァントの宝具・マスターの令呪で共用）
const cutinFitHTML=u=>`<div class="fitgrp"><b>帯の顔アップ（立ち絵のどこを大きく見せるか）</b>
        ${[['x','左右'],['y','上下'],['z','拡大']].map(([a,lab])=>`<label class="fitrow"><span>${lab}</span>
          <input type="range" min="${fitRange('np',a)[0]}" max="${fitRange('np',a)[1]}" step="1" data-p="fit.np.${a}" data-t="num" value="${u.fit.np[a]}">
          <output data-fitout="np.${a}">${u.fit.np[a]}%</output></label>`).join('')}
        <button class="small" data-act="fitReset" data-k="np">リセット</button></div>
      <div class="fitgrp"><b>右側の立ち絵（頭が切れるときに下げる・小さくする）</b>
        ${[['x','左右','右へ'],['y','上下','下へ'],['z','大きさ','']].map(([a,lab])=>`<label class="fitrow"><span>${lab}</span>
          <input type="range" min="${fitRange('cut',a)[0]}" max="${fitRange('cut',a)[1]}" step="1" data-p="fit.cut.${a}" data-t="num" value="${u.fit.cut[a]}">
          <output data-fitout="cut.${a}">${u.fit.cut[a]}%</output></label>`).join('')}
        <button class="small" data-act="fitReset" data-k="cut">リセット</button></div>`;
// 改行位置の選択: 「自動」「1行」、文字と文字の間をクリックするとそこで改行
function ctBrHTML(ult){
  const a=[...ult.name], br=ult.br;
  return `<span class="ctbr-lab">改行位置</span>
    <button class="small ${br==null?'on':''}" data-act="ctBr" data-br="">自動</button>
    <button class="small ${br===0?'on':''}" data-act="ctBr" data-br="0">1行</button>
    <span class="ctbr-chars">${a.map((c,i)=>`<span>${esc(c)}</span>`+(i<a.length-1?`<button type="button" class="ctgap${br===i+1?' on':''}" data-act="ctBr" data-br="${i+1}" title="ここで改行"></button>`:'')).join('')}</span>`;
}
// プレビューを作り直す（内容が変わったときだけ。force = 再生し直す）
function ctUpdate(force){
  const u=cur(), box=document.querySelector('[data-ctprev]'); if(!u||isM()||!box) return;
  const key=JSON.stringify([u.id,u.ult.name,u.ult.ruby,u.ult.br,u.ult.c]);
  const brEl=document.querySelector('[data-ctbr]'), bk=JSON.stringify([u.ult.name,u.ult.br]);
  if(brEl.dataset.key!==bk){ brEl.dataset.key=bk; brEl.innerHTML=ctBrHTML(u.ult); }
  const old=box.querySelector('.ct');
  if(!force&&old&&box.dataset.key===key){ // 顔アップの位置だけ: 作り直さず値だけ差し替える
    ['x','y','z'].forEach(a=>{ old.style.setProperty('--g'+a,u.fit.np[a]+'%'); old.style.setProperty('--c'+a,u.fit.cut[a]); }); return; }
  box.dataset.key=key;
  box.innerHTML=cutinStageHTML(u,u.ult,{hold:true});
  // 「再生」以外（入力中など）は最後のコマへ飛ばす（1文字打つたびに演出が始まらないように）
  if(!force) box.querySelector('.ct').getAnimations({subtree:true}).forEach(a=>{ try{ a.finish(); }catch(e){} });
  ctMeasure();
  if(document.fonts&&document.fonts.status!=='loaded') document.fonts.ready.then(ctMeasure);
}
function ctMeasure(){
  const u=cur(), st=document.querySelector('[data-ctprev] .ct'), w=document.querySelector('[data-ctwarn]'); if(!u||!st||!w) return;
  const r=cutinLayout(st,u.ult), iss=cutinIssues(r,u.ult);
  w.innerHTML=iss.length?iss.map(s=>`<div class="iss warn">⚠ ${esc(s)}</div>`).join(''):'<div class="ok">✓ カットインに収まっています</div>';
}
// マスターの令呪カットイン：プレビュー（令呪1の名前・金色）。顔アップ位置の変更は作り直さず値だけ差し替える
function mctUpdate(force){
  const m=cur(), box=document.querySelector('[data-mctprev]'); if(!m||!isM()||!box) return;
  const sp=m.spells[0]||{name:''}, ult={name:sp.name,ruby:sp.ruby,c:'Y'}, key=JSON.stringify([m.id,sp.name,sp.ruby]), old=box.querySelector('.ct');
  if(!force&&old&&box.dataset.key===key){
    ['x','y','z'].forEach(a=>{ old.style.setProperty('--g'+a,m.fit.np[a]+'%'); old.style.setProperty('--c'+a,m.fit.cut[a]); }); return; }
  box.dataset.key=key;
  box.innerHTML=cutinStageHTML(m,ult,{hold:true,top:'令呪発動'});
  if(!force) box.querySelector('.ct').getAnimations({subtree:true}).forEach(a=>{ try{ a.finish(); }catch(e){} });
  cutinLayoutWhenReady(box.querySelector('.ct'),ult);
}
// プレビューの幅が変わったら測り直す
if(typeof ResizeObserver!=='undefined') new ResizeObserver(()=>ctMeasure()).observe(document.querySelector('#form'));
function cmdEd(path,c,isPre){
  const types=CMD_TYPES.filter(t=>t!=='ASC'||isPre||c.c==='ASC');
  const label=t=>t==='ASC'?`${TERMS.ascFull}面`:t==='W'?`${TERMS.W}（白）`:TERMS[t];
  const select=`<select class="ctype" data-act="cmdType" data-path="${path}" aria-label="コマンドの種類">${types.map(t=>opt(t,label(t),c.c)).join('')}</select>`;
  let body='';
  // 基準値：再臨前のコマンドはダメージの幅、Arts は獲得NPの幅、霊基再臨面の再臨後（4番の面）は効果の強さごとのダメージ
  const ascPost=!isPre&&(getPath(cur(),path.replace(/post$/,'pre'))||{}).c==='ASC', ascRef=ascPost?`<small class="uref" data-uref="asc" data-rp="${path}"></small>`:'';
  if(['R','B','G'].includes(c.c)) body=`<div class="cmdnums">${numIn(path+'.dmg',c.dmg,'ダメージ',isPre?'dmg':'')}${numIn(path+'.np',c.np,TERMS.gauge,c.c==='B'&&!ascPost?'np':'')}${numIn(path+'.star',c.star,'★')}</div>${ascRef}${effList(path+'.eff',c.eff||[],'special','cmd')}`;
  else if(c.c==='W') body=`<input data-p="${path}.label" value="${esc(c.label)}" placeholder="特殊行動の名前">
    <div class="cmdnums">${numIn(path+'.dmg',c.dmg||0,'ダメージ')}${numIn(path+'.np',c.np,TERMS.gauge)}${numIn(path+'.star',c.star,'★')}</div>${ascRef}
    <p class="sub small nm">ダメージを入れると無属性の攻撃になります（チェインには数えません）。</p>${effList(path+'.eff',c.eff,'special','W')}`;
  else if(c.c==='ASC') body=`<span class="sub small">出たら${TERMS.ascFull}する（1行動として数える）</span>`;
  // 面の専用セリフ（攻撃のときの吹き出し。効果だけの特殊行動・霊基再臨面は、書いたときだけ出す）
  body+=ownLineIn(path+'.line',c.line,LINE_KEYS.attack);
  return `<div class="cmded c-${esc(c.c)}">${select}${body}</div>`;
}
function skillEd(s,i){
  const p=`skills.${i}`;
  return `<div class="subcard">
    <div class="row"><b>スキル${i+1}</b>${i===2?`<span class="sub small">${TERMS.ascFull}後に使えるスキル</span>`:''}</div>
    <div class="fields">
      <label>名前<input data-p="${p}.name" value="${esc(s.name)}"></label>
      <label>ランク（任意）<input data-p="${p}.rank" value="${esc(s.rank||'')}" placeholder="A+ など"></label>
      <label>対象の選び方<select data-p="${p}.pick" data-t="optstr" data-act="structural">${Object.entries(PICKS).map(([k,v])=>opt(k,v,s.pick||'')).join('')}</select></label>
    </div>
    ${effList(p+'.eff',s.eff,'skill')}
    ${ownLineIn(p+'.line',s.line,LINE_KEYS.skill)}
    <div class="preview" data-prev="skill" data-i="${i}">${esc(effsText(s.eff,s.pick))}</div>
  </div>`;
}
// atKind：攻撃に付いた効果のタイミングの既定（'W'＝特殊行動 / 'cmd'＝通常コマンド / 'ult'＝宝具）。スキルでは渡さない
function effList(path,effs,ctx,atKind){
  return `<div class="effs">${effs.map((e,j)=>effRow(path,j,e,ctx,effs.length,atKind)).join('')}
    <button class="small add" data-act="effAdd" data-path="${path}" data-ctx="${ctx}">＋ 効果</button></div>`;
}
// 攻撃前／攻撃後の選択（ダメージ効果と「他のサーヴァントをロール」には不要）
function effAtSel(p,e,atKind){
  if(!atKind||e.k==='dmg'||e.k==='copyRoll') return '';
  const def=EFF_AT_DEFAULT[atKind], defLabel=def==='order'?'並び順':EFF_AT[def];
  return `<label class="mini" title="攻撃（ダメージ）の前に適用するか、後に適用するか"><span>タイミング</span><select data-p="${p}.at" data-t="optstr">${opt('',`既定（${defLabel}）`,e.at||'')}${Object.entries(EFF_AT).map(([k,v])=>opt(k,v,e.at)).join('')}</select></label>`;
}
// 条件（cond）の入力：種類 → 値 →「でないとき」。使う瞬間に見る効果（攻撃・防御補正）は「相手」、それ以外は「対象」を見る
function condIn(p,e,f,lab){
  const c=e.cond, s=lab||(f.condUse?'相手':'対象');
  const kind=`<label class="mini" title="条件を満たす${s}にだけ効果が働きます"><span>条件（${s}）</span><select data-act="condKind" data-ep="${p}">${opt('','なし',c?c.k:'')}${Object.entries(COND_KINDS).map(([k,v])=>opt(k,v,c&&c.k)).join('')}</select></label>`;
  if(!c) return kind;
  const fxs=Object.keys(FX).filter(k=>!FX[k].inst&&!FX[k].noTgt&&FX[k].buff!=null);
  const val={
    trait:`<input class="traitin" list="traitlist" data-p="${p}.cond.v" data-t="optstr" value="${esc(c.v||'')}" placeholder="属性名">`,
    cls:`<select data-p="${p}.cond.v">${[...new Set([...CLASSES,c.v].filter(Boolean))].map(k=>opt(k,k,c.v)).join('')}</select>`,
    fx:`<select data-p="${p}.cond.v">${opt('*debuff','いずれかの弱体',c.v)}${opt('*buff','いずれかの強化',c.v)}${fxs.map(k=>opt(k,FX[k].name,c.v)).join('')}</select>`,
    id:`<select data-p="${p}.cond.v">${[...new Set([...units.map(x=>x.id),...masters.map(x=>x.id),c.v].filter(Boolean))].map(k=>{ const x=[...units,...masters].find(y=>y.id===k); return opt(k,x?`${x.name}（${k}）`:k,c.v); }).join('')}</select>`,
    hpBelow:`<input type="number" min="1" max="100" data-p="${p}.cond.v" data-t="num" value="${c.v}"><span class="sub">%</span>`,
    hpAbove:`<input type="number" min="1" max="100" data-p="${p}.cond.v" data-t="num" value="${c.v}"><span class="sub">%</span>`,
  }[c.k]||'';
  const self=f.condUse?`<label class="mini chk" title="攻撃・防御の相手ではなく、この効果が付く本人（例：自分が女性のとき）を条件にします"><input type="checkbox" data-p="${p}.cond.self" data-t="bool" ${c.self?'checked':''}><span>付与先を見る</span></label>`:'';
  return kind+(val?`<label class="mini">${val}</label>`:'')+`<label class="mini chk"><input type="checkbox" data-p="${p}.cond.not" data-t="bool" ${c.not?'checked':''}><span>でないとき</span></label>`+self;
}
// 効果1つの行：共通部品 effRowHTML（eff-ui.js）を使う。種類は「効果を選ぶ画面」（EffPick）で選ぶ
// エディタだけの細かい設定（条件・種類の指定・解除不可・すべての獲得・タイミング・エクストラなし）は「詳しく」の中に出す
let effMoreOpen=new Set(); // 「詳しく」を開いている効果のパス（キャラを切り替えたら閉じる）
function effRow(path,j,e,ctx,n,atKind){
  const p=`${path}.${j}`, f=FX[e.k]||{};
  const more=[
    e.k==='copyRoll'&&ctx==='ult'?`<label class="mini chk" title="ちょうど3回ロールしたあとに行う、宝具の持ち主のエクストラアタック（ブレイブチェイン）をしません"><input type="checkbox" data-p="${p}.noExtra" data-t="bool" ${e.noExtra?'checked':''}><span>エクストラなし</span></label>`:'',
    e.k in VS_KINDS?(()=>{ const bf=VS_KINDS[e.k]; return `<label class="mini"><span>${bf?'強化':'弱体'}の種類</span><select data-p="${p}.vs" data-t="optstr">${opt('',e.k==='atkVs'?'どれでも':'すべて',e.vs||'')}${Object.keys(FX).filter(k=>FX[k].buff===bf).map(k=>opt(k,FX[k].name,e.vs)).join('')}</select></label>`; })():'',
    f.noTgt?'':condIn(p,e,f),
    f.inst||f.noTgt?'':`<label class="mini chk" title="強化無効・弱体無効で付与を防がれず、強化解除・弱体解除でも消えません。ターンや回数が尽きれば切れます"><input type="checkbox" data-p="${p}.sure" data-t="bool" ${e.sure?'checked':''}><span>解除・無効不可</span></label>`,
    f.allOpt?`<label class="mini chk" title="チェックなし：攻撃で得るNP（コマンド・攻撃時NP・チェイン）だけ減らします。チェックあり：スキル・ターン開始時・被ダメージ時のNP獲得も減らします"><input type="checkbox" data-p="${p}.all" data-t="bool" ${e.all?'checked':''}><span>スキル・毎ターンなども含む</span></label>`:'',
    f.noTgt?'':effAtSel(p,e,atKind),
    scaleIn(p,e,f),
    f.val&&!f.inst&&!f.noTgt?`<label class="mini" title="付けた側のターンが始まるたびに値がこれだけ増えます（効果が切れるターンには増えません）"><span>毎ターン上昇</span><input type="number" min="0" class="n2" data-p="${p}.grow" data-t="optnum" value="${e.grow??''}" placeholder="-"></label>${e.grow?`<label class="mini"><span>上限</span><input type="number" min="0" class="n3" data-p="${p}.growMax" data-t="optnum" value="${e.growMax??''}" placeholder="なし"></label>`:''}`:'',
  ].join('');
  const ops=`<button class="small" data-act="effMove" data-path="${path}" data-i="${j}" data-d="-1" ${j?'':'disabled'} title="上へ">↑</button><button class="small" data-act="effMove" data-path="${path}" data-i="${j}" data-d="1" ${j<n-1?'':'disabled'} title="下へ">↓</button>`;
  const mface=ctx==='master'&&/^faces\./.test(path);
  return `<div class="eff" data-ep="${p}">${effRowHTML(e,{ ctx, path:p, more:effMoreOpen.has(p), moreHTML:more, ops, traitList:'traitlist',
    attr:(pp,t)=>`data-p="${pp}" data-t="${t}"`,
    btn:act=>`data-act="${act}" data-path="${path}" data-i="${j}" data-ctx="${ctx}"`,
    turnsHTML:mface?faceTurns(p+'.turns',e.turns):null,
    after:(f.trig?trigBox(p,e):'')+(mface?`<div class="effref ${refOver(e,path)?'over':''}">${esc(refText(e,path))}</div>`:'') })}</div>`;
}
// 発動型の中の効果（効果の並びをそのまま入れ子で編集する）
const trigBox=(p,e)=>`<div class="etrig"><div class="sub small">${esc(TRIG_WHEN[e.k]||'')}に発動する効果${TRIG_OTHER[e.k]?`（対象の「その場面の相手」＝${esc(TRIG_OTHER[e.k])}）`:''}</div>${effList(p+'.eff',e.eff||[],'trig')}</div>`;
// 参照して値が増える（scale）の入力：何を数えるか → 属性・状態 → 1あたり → 上限
function scaleIn(p,e,f){
  if(!f.val||f.noTgt) return '';
  const c=e.scale, b=c&&SCALE_BY[c.by];
  const kind=`<label class="mini" title="使う（付ける・発動する）ときに数を数え、値に「数×1あたり」を足します"><span>値を増やす</span><select data-act="scaleKind" data-ep="${p}">${opt('','しない',c?c.by:'')}${Object.entries(SCALE_BY).map(([k,v])=>opt(k,`${v.name}の数`,c&&c.by)).join('')}</select></label>`;
  if(!c||!b) return kind;
  const fxs=Object.keys(FX).filter(k=>!FX[k].inst&&!FX[k].noTgt&&FX[k].buff!=null);
  const val=b.need==='trait'?`<label class="mini"><input class="traitin" list="traitlist" data-p="${p}.scale.v" data-t="optstr" value="${esc(c.v||'')}" placeholder="属性・クラス・ID"></label>`
    :b.need==='fx'?`<label class="mini"><select data-p="${p}.scale.v">${opt('*debuff','いずれかの弱体',c.v)}${opt('*buff','いずれかの強化',c.v)}${fxs.map(k=>opt(k,FX[k].name,c.v)).join('')}</select></label>`:'';
  return kind+val+`<label class="mini"><span>1${b.unit}につき</span><input type="number" class="n3" data-p="${p}.scale.per" data-t="num" value="${c.per??0}"></label><label class="mini"><span>上限</span><input type="number" class="n3" data-p="${p}.scale.max" data-t="optnum" value="${c.max??''}" placeholder="なし"></label>`;
}
// 補助の効果に出す、マスターシートの目安（小さく）。path は faces.<面>.eff.<番号>
const refFace = path=>+path.split('.')[1];
const refText = (e,path)=>{ const m=cur(); return m?masterRefText(e,refFace(path),m.cost):''; };
const refOver = (e,path)=>{ const m=cur(), r=m&&masterRef(e,refFace(path),m.cost); return !!(r&&e.v>r.ref)||!!(m&&(masterSlot(e)||{}).c==='forbid'); };
// 3種のカードを並べたプレビュー（画像欄用）
const cardPreviewHTML=u=>`<span class="ccrow">${['R','B','G'].map(k=>cmdCardHTML(u,{c:k})).join('')}</span>`;
// 入力中は再描画せず、説明文だけ更新する（入力欄のフォーカスを保つため）
function updatePreviews(){
  const u=cur(); if(!u) return;
  document.querySelectorAll('.eff[data-ep]').forEach(el=>{ const e=getPath(u,el.dataset.ep); const pv=el.querySelector('.etxt-game'); if(e&&pv) pv.textContent=effRowText(e,/\.eff\.\d+\.eff\./.test(el.dataset.ep)?'trig':isM()?'master':'skill'); }); // 効果の行の「ゲームでの表示」（説明文の行にはない）
  if(isM()){
    document.querySelectorAll('.eff[data-ep^="faces."]').forEach(el=>{ const e=getPath(u,el.dataset.ep), r=el.querySelector('.effref'); if(e&&r){ r.textContent=refText(e,el.dataset.ep); r.classList.toggle('over',refOver(e,el.dataset.ep)); } });
    document.querySelectorAll('[data-prev="mface"]').forEach(el=>el.textContent=mFaceText(u.faces[+el.dataset.i]));
    document.querySelectorAll('[data-prev="spell"]').forEach(el=>el.textContent=effsText(u.spells[+el.dataset.i].eff,null,mTLabel));
    document.querySelectorAll('[data-fitout]').forEach(el=>{ const [k,a]=el.dataset.fitout.split('.'); el.textContent=`${u.fit[k][a]}%`; });
    mctUpdate();
    document.querySelectorAll('[data-linecount]').forEach(el=>el.textContent=`${u.lines[el.dataset.linecount].length}件`);
    const ma=RULESETS.master.masterAtk, at=document.querySelector('[data-mprev="atk"]'); if(at) at.textContent=`攻撃：相手${TERMS.player}へ${u.cost*ma.master}・相手${TERMS.unit}へ${u.cost*ma.svt}（マスタールール）`;
    document.querySelectorAll('[data-imgprev]').forEach(el=>{ const key=`${u.id}|${JSON.stringify(u.fit)}`; if(el.dataset.key===key) return; el.dataset.key=key; el.innerHTML=el.dataset.imgprev==='tile'?`<span class="tprev">${unitImg(u,'tile','',u.name)}</span>`:faceImg(u,'face lg');
      const f=document.querySelector('[data-imgpath="face"]'); if(f) f.textContent=`${IMG_DIR+u.id}.${IMG_EXT}`; });
    return;
  }
  document.querySelectorAll('[data-prev="skill"]').forEach(el=>{ const s=u.skills[+el.dataset.i]; el.textContent=effsText(s.eff,s.pick); });
  document.querySelectorAll('[data-prev="ult"]').forEach(el=>el.textContent=effsText(u.ult.eff,u.ult.pick));
  if(u.ult.br>0&&u.ult.br>=[...u.ult.name].length) delete u.ult.br; // 名前を短くして改行位置が無効になったら自動に戻す
  ctUpdate();
  refUpdate();
  document.querySelectorAll('[data-fitout]').forEach(el=>{ const [k,a]=el.dataset.fitout.split('.'); el.textContent=`${u.fit[k][a]}%`; });
  document.querySelectorAll('[data-linecount]').forEach(el=>el.textContent=`${u.lines[el.dataset.linecount].length}件`);
  document.querySelectorAll('[data-clsprev] img').forEach(im=>{ const src=classIcon(u.cls); if(im.getAttribute('src')!==src){ im.onerror=()=>{ im.onerror=null; im.src=CLASS_ICON_EXTRA; }; im.src=src; } });
  // 画像のパスが変わったときだけプレビューを作り直す（同じパスなら読み込み直さない）
  document.querySelectorAll('[data-imgprev]').forEach(el=>{
    const key=`${u.id}|${u.cls}|${JSON.stringify(u.fit)}`; if(el.dataset.key===key) return; el.dataset.key=key;
    el.innerHTML = el.dataset.imgprev==='face' ? faceImg(u,'face lg') : el.dataset.imgprev==='tile' ? `<span class="tprev">${unitImg(u,'tile','',u.name)}</span>` : cardPreviewHTML(u);
    const f=document.querySelector('[data-imgpath="face"]'), c=document.querySelector('[data-imgpath="card"]');
    if(f) f.textContent=`${IMG_DIR+u.id}.${IMG_EXT}`; if(c) c.textContent=`${IMG_DIR+u.id}${IMG_CARD_SUFFIX}.${IMG_EXT}`;
  });
}

// ---------- 右側：プレビュー・検証・数値 ----------
function faceStats(u,post){
  const cs=u.faces.map(f=>post?f.post:f.pre), avg=a=>a.reduce((s,x)=>s+x,0)/a.length;
  return { dmg:avg(cs.map(c=>c.dmg||0)), np:avg(cs.map(c=>c.np||0)), star:avg(cs.map(c=>c.star||0)),
    asc:cs.filter(c=>c.c==='ASC').length/6, acts:avg(u.faces.map((f,i)=>faceActs(u,i))), hp:u.hp, cost:u.cost,
    mix:CMD_TYPES.map(t=>[t,cs.filter(c=>c.c===t).length]).filter(x=>x[1]) };
}
function renderSide(){
  const u=cur(), el=document.querySelector('#side');
  if(isM()) return renderMasterSide(el);
  if(!u){ el.innerHTML=''; return; }
  const a=faceStats(u,false), b=faceStats(u,true), all=units.map(x=>faceStats(x,false));
  const av=k=>all.reduce((s,x)=>s+x[k],0)/all.length, r=n=>Math.round(n*10)/10, pct=n=>`${Math.round(n*100)}%`;
  const mix=m=>m.map(([t,n])=>`${t==='ASC'?TERMS.asc:TERMS[t]}${n}`).join(' ');
  el.innerHTML=`
    <div class="sidecard">
      <div class="row"><b>鉛筆プレビュー</b><span class="grow"></span>
        <label class="mini"><input type="checkbox" id="rollPost" ${rollPost?'checked':''}>${TERMS.asc}後</label>
        <button class="primary small" data-act="roll">転がす</button></div>
      ${pencilHTML(u)}
      <div id="rollres" class="rollres">${rollResultHTML(u)}</div>
    </div>
    <div class="sidecard"><b>検証</b>
      ${issBoxHTML(sel)}
    </div>
    <div class="sidecard"><b>数値の目安</b>
      <table class="stats">
        <tr><th></th><th>${TERMS.asc}前</th><th>${TERMS.asc}後</th><th>全体平均</th></tr>
        <tr><td>ダメージ／ロール</td><td>${r(a.dmg)}</td><td>${r(b.dmg)}</td><td>${r(av('dmg'))}</td></tr>
        <tr><td>${TERMS.gauge}／ロール</td><td>${r(a.np)}%</td><td>${r(b.np)}%</td><td>${r(av('np'))}%</td></tr>
        <tr><td>${TERMS.star}／ロール</td><td>${r(a.star)}</td><td>${r(b.star)}</td><td>${r(av('star'))}</td></tr>
        <tr><td>${TERMS.ascFull}する確率</td><td>${pct(a.asc)}</td><td>-</td><td>${pct(av('asc'))}</td></tr>
        <tr><td>平均行動回数</td><td colspan="2">${r(a.acts)}</td><td>${r(av('acts'))}</td></tr>
        <tr><td>HP ／ コスト</td><td colspan="2">${u.hp} ／ ${u.cost}</td><td>${r(av('hp'))} ／ ${r(av('cost'))}</td></tr>
        <tr><td>面の内訳</td><td>${mix(a.mix)}</td><td>${mix(b.mix)}</td><td></td></tr>
      </table>
      <p class="sub small nm">1回ロールしたときの平均値です。全体平均は${units.length}体の${TERMS.asc}前の値です。</p>
    </div>
    <div class="sidecard"><b>カードの見え方</b>
      <div class="card prev"><div class="uhead">${faceImg(u)}<div class="uinfo"><div class="top">${clsBadge(u.cls)}<b>${esc(u.name)}</b>${traitsHTML(u)}<span class="cost">コスト${u.cost} ・ HP${u.hp}</span></div>
        <div class="ccrow">${['R','B','G'].map(k=>cmdCardHTML(u,{c:k},{small:true})).join('')}</div></div></div>${skillListHTML(u)}</div>
    </div>`;
}
function pencilHTML(u){
  return `<div class="pencil" aria-label="鉛筆の6面">
    <div class="peraser"></div><div class="pferrule"></div>
    <div class="pbody">${u.faces.map((f,i)=>{ const n=faceActs(u,i); return `<div class="pface ${rollIdx===i?'hit':''}">
      <span class="dieb">${i+1}</span><span class="pips" title="行動回数${n}">${'●'.repeat(n)}${'○'.repeat(Math.max(0,3-n))}</span>${cmdChip(rollPost?f.post:f.pre)}</div>`; }).join('')}</div>
    <div class="ptip"><i></i></div></div>`;
}
function rollResultHTML(u){
  if(rollIdx==null) return '<span class="sub small">「転がす」で1回ロールを試せます。</span>';
  if(rollTimer) return '<span class="sub small">ころころ…</span>';
  if(isM()){ const f=u.faces[rollIdx]; return `出目<b>${rollIdx+1}</b> ・ ${f.eff.length?`<b>${esc(f.label)}</b><div class="sub small">${esc(effsText(f.eff,null,mTLabel))}</div>`:'無（何も起きない）'}`; }
  const f=u.faces[rollIdx], c=rollPost?f.post:f.pre;
  return `出目<b>${rollIdx+1}</b> ・ 行動回数<b>${faceActs(u,rollIdx)}</b> ・ ${cmdChip(c)}${c.eff&&c.eff.length?`<div class="sub small">${esc(effsText(c.eff))}</div>`:''}`;
}
function doRoll(){
  clearInterval(rollTimer);
  const final=Math.floor(Math.random()*6); let n=0;
  rollTimer=setInterval(()=>{
    n++; rollIdx = n<9 ? Math.floor(Math.random()*6) : final;
    if(n>=9){ clearInterval(rollTimer); rollTimer=null; }
    document.querySelectorAll('.pface').forEach((el,i)=>el.classList.toggle('hit',i===rollIdx));
    const r=document.querySelector('#rollres'); if(r) r.innerHTML=rollResultHTML(cur());
  },60);
}

// ---------- お知らせ ----------
function toast(msg,err){
  const t=document.querySelector('#toast');
  t.textContent=msg; t.className='show'+(err?' err':'');
  clearTimeout(toastTimer); toastTimer=setTimeout(()=>t.className='',3500);
}

// ---------- 入力 ----------
document.addEventListener('input',e=>{
  const el=e.target;
  if(el.dataset.act==='cmdType'){
    const old=getPath(cur(),el.dataset.path);
    setPath(cur(),el.dataset.path,makeCmd(el.value,old));
    return full();
  }
  if(el.dataset.act==='scaleKind'){ // 参照して値が増える：何を数えるか
    const e=getPath(cur(),el.dataset.ep); if(!e) return;
    if(!el.value) delete e.scale;
    else { const old=e.scale||{}, need=SCALE_BY[el.value].need;
      e.scale={by:el.value, per:old.per||10, ...(need==='trait'?{v:old.by===el.value?old.v:''}:need==='fx'?{v:old.by===el.value?old.v:'*debuff'}:{}), ...(old.max!=null?{max:old.max}:{})}; }
    return full();
  }
  if(el.dataset.act==='condKind'){ // 条件の種類：なし／属性／状態／HP…
    const e=getPath(cur(),el.dataset.ep); if(!e) return;
    if(!el.value) delete e.cond;
    else { const old=e.cond&&e.cond.k===el.value?e.cond:null;
      e.cond={k:el.value, v:{trait:'',cls:CLASSES[0],fx:'*debuff',hpBelow:50,hpAbove:50,npFull:undefined,id:(units[0]||{}).id}[el.value]};
      if(e.cond.v===undefined) delete e.cond.v;
      if(old) e.cond=old; }
    return full();
  }
  if(!el.dataset.p) return;
  setPath(cur(),el.dataset.p,conv(el));
  if(el.dataset.p==='traits'){ const tp=document.querySelector('[data-trpick]'); if(tp) tp.innerHTML=traitPickHTML(cur()); } // 入力中もボタンの状態を合わせる
  if(el.dataset.act==='cardUpColor'){ const e=getPath(cur(),el.dataset.p.replace(/\.color$/,'')); if(e&&CARD_DEFS[e.k]&&CARD_DEFS[e.k][e.color]) Object.assign(e,CARD_DEFS[e.k][e.color]); return full(); } // 色を変えたら、その色の既定値に
  if(el.dataset.act==='structural') return full();
  // 効果の行の選択・チェック（対象・確率・最大HPなど）は、値の欄や「詳しく」の見出しが変わるので描き直す
  if(el.closest('.erow')&&(el.tagName==='SELECT'||el.type==='checkbox')) return full();
  light();
});
// 一覧CSVの書き出し：サーヴァントとマスターは別ファイル。原作キャラは常に除く。制作中は選べる（既定は除外）
function askCsv(){
  const dlg=document.querySelector('#impdlg');
  const pool=(L,canon)=>L.filter(x=>!canon.includes(x.id));
  const sets=[{k:'u',label:'サーヴァント',un:'体',file:'pencil-servants.csv',L:pool(units,CANON_UNIT_IDS)},
              {k:'m',label:TERMS.player,un:'人',file:'pencil-masters.csv',L:pool(masters,CANON_MASTER_IDS)}];
  const draw=()=>{
    const inc=!!(dlg.querySelector('#csvWip')||{}).checked;
    dlg.innerHTML=`<h3>実装済みキャラの一覧をCSVで書き出し</h3>
      <p class="sub">名前・クラス・コストの3列です。公開用のキャラ一覧に使えます。原作キャラは含みません。</p>
      <label class="csvopt"><input type="checkbox" id="csvWip" ${inc?'checked':''}> 制作中のキャラも含める</label>
      <div class="impbtns">
        ${sets.map(s=>`<button data-csv="${s.k}">${s.label}の一覧を書き出し（${s.L.filter(x=>inc||!x.wip).length}${s.un}）</button>`).join('')}
        <button data-csv="cancel">閉じる</button>
      </div>`;
  };
  draw();
  dlg.onchange=ev=>{ if(ev.target.id==='csvWip') draw(); };
  dlg.onclick=ev=>{
    const b=ev.target.closest('[data-csv]'); if(!b) return;
    if(b.dataset.csv==='cancel'){ dlg.close(); return; }
    const s=sets.find(x=>x.k===b.dataset.csv), inc=dlg.querySelector('#csvWip').checked;
    downloadText(s.file,rosterCSV(s.L,inc),'text/csv');
    toast(`${s.label}${s.L.filter(x=>inc||!x.wip).length}${s.un}の一覧を書き出しました（制作中は${inc?'含む':'除外'}）`);
  };
  dlg.showModal();
}
// JSON読み込みの方法を選ぶ：IDで同じキャラかどうかを判断する
function askImport(inc,fname){
  const L=list(), un=isM()?'人':'体', ids=new Set(L.map(x=>x.id));
  const dup=inc.filter(x=>ids.has(x.id)), fresh=inc.filter(x=>!ids.has(x.id));
  const dlg=document.querySelector('#impdlg'), nm=x=>esc(x.name||x.id);
  dlg.innerHTML=`<h3>${esc(fname)} の読み込み方法</h3>
    <p>${inc.length}${un}を読み込みます。IDが同じ（既存）：<b>${dup.length}</b>${un}／IDが新しい：<b>${fresh.length}</b>${un}</p>
    ${dup.length?`<p class="sub">既存と同じID：${dup.map(nm).join('、')}</p>`:''}
    ${fresh.length?`<p class="sub">新しいID：${fresh.map(nm).join('、')}</p>`:''}
    <div class="impbtns">
      <button data-imp="over">既存を書き換えて、新しいキャラも追加</button>
      <button data-imp="new">いないキャラだけ追加（既存は変えない）</button>
      <button data-imp="all" class="danger">一覧をすべて置き換える</button>
      <button data-imp="cancel">キャンセル</button>
    </div>`;
  dlg.onclick=ev=>{
    const m=ev.target.closest('[data-imp]'); if(!m) return;
    const k=m.dataset.imp; dlg.close(); if(k==='cancel') return;
    if(k==='all'){ if(isM()){ masters=inc; msel=0; } else { units=inc; sel=0; } rollIdx=null; full(); toast(`${fname} から${inc.length}${un}を読み込みました（全置き換え）`); return; }
    const cl=list(); let ow=0, ad=0;
    inc.forEach(x=>{
      const i=cl.findIndex(y=>y.id===x.id);
      if(i>=0){ if(k==='over'){ cl[i]=x; ow++; } }
      else { const all=new Set([...units,...masters].map(y=>y.id)); if(all.has(x.id)) x.id=uniqueId(x.id); cl.push(x); ad++; }
    });
    rollIdx=null; full(); toast(`${fname}：${ow}${un}を書き換え、${ad}${un}を追加しました`);
  };
  dlg.showModal();
}
document.addEventListener('change',e=>{
  const el=e.target;
  if(el.id==='tplsel') tplKey=el.value;
  if(el.dataset&&el.dataset.spl!==undefined&&el.value!==''){ // 汎用令呪テンプレ：名前と効果を置き換える（名前はあとで自由に変えてよい）
    const m=cur(), sp=m&&m.spells[+el.dataset.spl], t=SPELL_TPL[+el.value];
    if(sp&&t){ sp.name=t.name; sp.eff=clone(t.eff).map(normEff); full(); toast(`令呪${+el.dataset.spl+1}を「${t.name}」のテンプレに置き換えました`); }
  }
  if(el.id==='rollPost'){ rollPost=el.checked; renderSide(); }
  if(el.id==='fileOne'&&el.files[0]){ // 単体（または少数）の追加読み込み：今の一覧の末尾に足す。IDが被ったら振り直す
    const f=el.files[0], rd=new FileReader();
    rd.onload=()=>{
      try{
        const t=String(rd.result).trim(); let raw;
        try{ raw=JSON.parse(t); }
        catch(_){ const a=t.indexOf('['), b=t.lastIndexOf(']'); if(a<0||b<a) throw new Error('JSONとして読めません'); raw=JSON.parse(t.slice(a,b+1)); }
        if(!Array.isArray(raw)) raw=[raw];
        if(!raw.length||raw.some(x=>!x||typeof x!=='object')) throw new Error('データが空です');
        if(isM()&&raw.some(x=>!Array.isArray(x.spells))) throw new Error(`${TERMS.player}のデータではありません（spells がありません）`);
        if(!isM()&&raw.some(x=>!x.faces||!x.skills||!x.ult)) throw new Error(`${TERMS.unit}のデータではありません`);
        const add=raw.map(isM()?normalizeMaster:normalizeUnit), L=list(), start=L.length;
        add.forEach(x=>{ const ids=new Set([...units,...masters].map(y=>y.id)); if(!x.id||ids.has(x.id)) x.id=uniqueId(x.id); L.push(x); });
        setSel(start); rollIdx=null; full();
        toast(`${f.name} から${add.length}${isM()?'人':'体'}を追加しました（${add.map(x=>x.name).join('、')}）`);
      }
      catch(err){ toast(`読み込めませんでした：${err.message}`,true); }
      el.value='';
    };
    rd.readAsText(f);
  }
  if(el.id==='file'&&el.files[0]){
    const f=el.files[0], rd=new FileReader();
    rd.onload=()=>{
      try{
        const inc=isM()?parseMastersFile(String(rd.result)):parseUnitsFile(String(rd.result));
        askImport(inc,f.name);
      }
      catch(err){ toast(`読み込めませんでした：${err.message}`,true); }
      el.value='';
    };
    rd.readAsText(f);
  }
});
document.addEventListener('click',e=>{
  const b=e.target.closest('button[data-act]'); if(!b||b.disabled) return;
  const a=b.dataset.act, u=cur();
  switch(a){
    case 'ack': acked.add(b.dataset.k); saveAck(); light(); break;
    case 'unack': acked.delete(b.dataset.k); saveAck(); light(); break;
    case 'tab': if(b.dataset.tab!==tab){ effMoreOpen.clear(); tab=b.dataset.tab==='masters'?'masters':'units'; rollIdx=null; try{ localStorage.setItem('pencilduel.editorTab',tab); }catch(e){} renderAll(); window.scrollTo({top:0}); } break;
    case 'sel': { effMoreOpen.clear(); // 一覧のスクロール位置は保つ（順番にキャラを見ていくときに先頭へ戻らないように）
      const ul=document.querySelector('.ulist'), lt=ul?ul.scrollTop:0;
      const sd=document.querySelector('#side'), ss=sd?sd.scrollTop:0; // 右側（固定）の中の位置は保つ
      setSel(+b.dataset.i); rollIdx=null; renderAll(); window.scrollTo({top:0}); if(sd) sd.scrollTop=ss;
      const u2=document.querySelector('.ulist'); if(u2) u2.scrollTop=lt; break; }
    case 'add': { const L=list(); L.push(isM()?newMaster():newUnit()); setSel(L.length-1); rollIdx=null; full(); break; }
    case 'dup': { const L=list(), i=selIdx(), c=clone(u); c.id=uniqueId(c.id); c.name+='（コピー）'; L.splice(i+1,0,c); setSel(i+1); full(); break; }
    case 'del': if(confirm(`「${u.name||'名前なし'}」を削除しますか？`)){ const L=list(), i=selIdx(); L.splice(i,1); setSel(Math.max(0,Math.min(i,L.length-1))); rollIdx=null; full(); } break;
    case 'move': { const L=list(), i=selIdx(), j=i+Number(b.dataset.d); if(j<0||j>=L.length) break; [L[i],L[j]]=[L[j],L[i]]; setSel(j); full(); break; }
    case 'clAdd': { if(!u.condLines) u.condLines=[]; u.condLines.push(u.master?{key:'start',who:'enemy',cond:{k:'id',v:(units[0]||{}).id||''},lines:[]}:{key:'attack',who:'other',cond:{k:'trait',v:'神性'},lines:[]}); full(); break; }
    case 'clDel': u.condLines.splice(+b.dataset.i,1); full(); break;
    case 'clMove': { const l=u.condLines, i=+b.dataset.i, j=i+Number(b.dataset.d); if(j<0||j>=l.length) break; [l[i],l[j]]=[l[j],l[i]]; full(); break; }
    case 'traitTog': { // 属性ボタン：付け外し。基本の組（秩序・中立・混沌など）は同じ組のほかを外して置き換える
      const k=b.dataset.v, t=u.traits||(u.traits=[]), g=TRAIT_GROUPS.find(x=>x.includes(k));
      if(t.includes(k)) t.splice(t.indexOf(k),1);
      else { if(g&&g.length>1) u.traits=t.filter(x=>!g.includes(x)); u.traits.push(k); }
      full(); break; }
    case 'fitReset': { u.fit[b.dataset.k]={...FIT_DEF[b.dataset.k]}; full(); break; }
    case 'ctBr': { if(b.dataset.br==='') delete u.ult.br; else u.ult.br=+b.dataset.br; light(); break; }
    case 'ctReplay': ctUpdate(true); break;
    case 'mctReplay': mctUpdate(true); break;
    case 'effAdd': { if(!getPath(u,b.dataset.path)) setPath(u,b.dataset.path,[]); getPath(u,b.dataset.path).push(newEff(b.dataset.ctx,b.dataset.path)); full(); break; }
    case 'effDel': getPath(u,b.dataset.path).splice(+b.dataset.i,1); effMoreOpen.clear(); full(); break;
    case 'effMove': { const l=getPath(u,b.dataset.path), i=+b.dataset.i, j=i+Number(b.dataset.d); [l[i],l[j]]=[l[j],l[i]]; effMoreOpen.clear(); full(); break; }
    case 'effMore': { const ep=`${b.dataset.path}.${b.dataset.i}`; if(effMoreOpen.has(ep)) effMoreOpen.delete(ep); else effMoreOpen.add(ep); full(); break; }
    case 'effPick': { // 効果を選ぶ画面（eff-ui.js）を開き、選んだら種類を変えて、その種類らしい値・対象・ターンを入れる
      const ep=`${b.dataset.path}.${b.dataset.i}`, ef=getPath(u,ep), ctx=b.dataset.ctx; if(!ef) break;
      EffPick.open({ ctx, cur:ef.k, onPick:k=>{ if(k===ef.k) return; ef.k=k; autoEff(ef,ctx,ep);
        if(isM()&&/^faces\./.test(ep)) delete ef.turns; // 補助の効果は既定でそのターンだけ（種類を変えたら1ターンに戻す）
        full(); } });
      break; }
    case 'applyTpl': {
      if(!confirm(`コスト${u.cost}・${tplKey} のテンプレで、HPと鉛筆の6面を置き換えますか？`)) break;
      const err=applyCardTpl(u); if(err){ toast(err,true); break; }
      full(); toast(`${tplKey}（コスト${u.cost}）のテンプレを適用しました`); break; }
    case 'applyMTpl': {
      if(!confirm(`コスト${u.cost}のテンプレで、HPと補助の6面を置き換えますか？`)) break;
      const t=masterTpl(u.cost); u.hp=t.hp; u.faces=t.faces.map((f,i)=>({...f,...(u.faces[i]&&u.faces[i].line?{line:u.faces[i].line}:{})}));
      full(); toast(`コスト${u.cost}のテンプレを適用しました`); break; }
    case 'roll': doRoll(); break;
    case 'diffOpen': { if(b.dataset.vs) diffVs=b.dataset.vs==='file'?'file':'game'; checkFile(isM()?'masters':'units',true); renderDiff(); const dl=document.querySelector('#diffdlg'); if(!dl.open) dl.showModal(); break; }
    case 'diffMd': if(lastDiff) downloadText(`update-log-${isM()?'masters':'units'}.md`,diffMarkdown(),'text/markdown'); break;
    case 'diffClose': document.querySelector('#diffdlg').close(); break;
    case 'diffVs': diffVs=b.dataset.v==='file'?'file':'game'; renderDiff(); break;
    case 'reloadPage': location.reload(); break;
    case 'diffTake': { // 比較先の内容で、この1体を置き換える（いなければ比較先と同じ位置に戻す）
      const m=isM(), vf=b.dataset.vs==='file', id=b.dataset.id;
      const src=vf?(m?(typeof DEFAULT_MASTERS!=='undefined'?DEFAULT_MASTERS:[]).map(normalizeMaster):normalizeUnits(DEFAULT_UNITS)):(m?loadMasters(units).masters:loadUnits().units);
      const gi=src.findIndex(x=>x.id===id), g=src[gi]; if(!g) break;
      const L=list(), i=L.findIndex(x=>x.id===id), nm=g.name||id;
      if(!confirm(i>=0?`「${nm}」の下書きを${vf?(m?'js/masters.js':'js/units.js'):'反映済みデータ'}の内容で置き換えますか？ この${m?'人':'体'}の編集内容は消えます。`:`「${nm}」を下書きに戻しますか？`)) break;
      if(i>=0) L[i]=clone(g); else L.splice(Math.min(gi,L.length),0,clone(g));
      rollIdx=null; full(); toast(`「${nm}」を${i>=0?'置き換えました':'下書きに戻しました'}`); break; }
    case 'apply':
      if(isM()){
        if(mastersHaveErrors(masters,units)){ toast('エラーがあるため反映できません。一覧の赤い数字と右の「検証」を確認してください',true); break; }
        if(saveCustomMasters(masters)){ setAppliedAt('masters',true); renderStatus(); toast(`${TERMS.player}をゲームに反映しました。マスタールール・マスターチームで使えます`); }
        else toast('ブラウザに保存できませんでした',true);
        break;
      }
      if(hasErrors(units)){ toast('エラーがあるため反映できません。一覧の赤い数字と右の「検証」を確認してください',true); break; }
      if(saveCustomUnits(units)){ setAppliedAt('units',true); renderStatus(); toast('ゲームに反映しました。ゲーム画面のモード選択から使えます'); }
      else toast('ブラウザに保存できませんでした',true);
      break;
    case 'unapply':
      if(isM()){ if(confirm(`ゲームの${TERMS.player}を標準データ（js/masters.js）に戻しますか？ 編集中のデータはこのまま残ります。`)){ clearCustomMasters(); setAppliedAt('masters',false); renderStatus(); toast(`ゲームの${TERMS.player}は標準データに戻りました`); } break; }
      if(confirm('ゲームを標準データ（js/units.js）に戻しますか？ 編集中のデータはこのまま残ります。')){ clearCustomUnits(); setAppliedAt('units',false); renderStatus(); toast('ゲームは標準データに戻りました'); }
      break;
    case 'exportJS': { const wn=list().filter(x=>x.wip).length, ex=wn?`（制作中の${wn}${isM()?'人':'体'}は除外）`:'';
      if(isM()){ downloadText('masters.js',mastersToJS(masters),'text/javascript'); toast('js/masters.js と置き換えると、標準データとして公開できます'+ex); break; }
      downloadText('units.js',unitsToJS(units),'text/javascript'); toast('js/units.js と置き換えると、標準データとして公開できます'+ex); break; }
    case 'csvOpen': askCsv(); break;
    case 'exportJSON': if(isM()){ downloadText('pencil-masters.json',JSON.stringify(masters,null,2),'application/json'); break; }
      downloadText('pencil-units.json',JSON.stringify(units,null,2),'application/json'); break;
    case 'import': document.querySelector('#file').click(); break;
    case 'exportOne': if(u){ const base=(u.id||'unit').replace(/[^A-Za-z0-9_-]/g,'')||'unit';
      downloadText(`pencil-${isM()?'master':'unit'}-${base}.json`,JSON.stringify(u,null,2),'application/json'); toast(`「${u.name||u.id}」を書き出しました`); } break;
    case 'importOne': document.querySelector('#fileOne').click(); break;
    case 'resetDefault':
      if(isM()){ if(confirm(`編集中の${TERMS.player}を標準データ（js/masters.js）に戻しますか？ 今の編集内容は消えます。`)){ masters=(typeof DEFAULT_MASTERS!=='undefined'?DEFAULT_MASTERS:[]).map(normalizeMaster); msel=0; rollIdx=null; full(); toast('標準データに戻しました'); } break; }
      if(confirm('編集中のデータを標準データ（js/units.js）に戻しますか？ 今の編集内容は消えます。')){ units=normalizeUnits(DEFAULT_UNITS); sel=0; rollIdx=null; full(); toast('標準データに戻しました'); }
      break;
  }
});
// ゲーム側や別タブで反映状態が変わったら表示を更新
window.addEventListener('storage',e=>{ if(e.key===STORE.units||e.key===STORE.masters) renderStatus(); });

boot();
// ヘッダーの高さを CSS の --hdr に入れる（左の一覧・右側・フォームのタブを、ヘッダーの真下に固定するため。ボタンの折り返しで高さが変わる）
(()=>{ const h=document.querySelector('header'); if(!h) return; const set=()=>document.documentElement.style.setProperty('--hdr',h.offsetHeight+'px'); set(); if(window.ResizeObserver) new ResizeObserver(set).observe(h); else addEventListener('resize',set); })();

// 条件つきセリフの「どんなときに出るか」の文（例：戦闘開始：味方に黒咲恵梨佳がいる場合）。
// 場面・条件を変えたら全体を描き直さずにこの行だけ更新する（値の反映は先に走る change の処理に任せる）
// 条件つきセリフの欄（サーヴァント・マスター共通。マスターは場面が MASTER_LINE_KEYS）
function condLinesSecHTML(u){
  const M=!!u.master, keys=M?MASTER_LINE_KEYS:LINE_KEYS;
  return `<section class="sec"><h2>条件つきセリフ</h2>
    <p class="sub small nm">相手や味方・敵の属性・クラス・状態・HP・キャラクターによって、場面ごとに専用のセリフを出します。上にあるものから順に見て、最初に条件を満たしたものを使い、どれも満たさなければ上の通常セリフを使います（${M?'補助の面・令呪':'スキル・鉛筆の面'}の専用セリフがあればそちらが優先）。${M?`「相手・対象」は、攻撃・令呪の対象です（戦闘開始は敵の先頭、勝利は最後に倒した相手、敗北は勝った相手の先頭）。${TERMS.player}のセリフは、同じ場面の${TERMS.unit}のセリフより先に出ます。`:'「相手・対象」は、攻撃の対象・攻撃してきた相手・スキルの対象です（戦闘開始は敵の先頭）。'}</p>
    ${(u.condLines||[]).map((c,i)=>`<div class="subcard condline">
      <div class="row">
        <label class="mini"><span>場面</span><select data-p="condLines.${i}.key" data-act="structural">${Object.entries(keys).map(([k,v])=>opt(k,v,c.key)).join('')}</select></label>
        <label class="mini"><span>条件を見る人</span><select data-p="condLines.${i}.who" data-act="structural">${Object.keys(LINE_WHO).map(k=>opt(k,lineWhoLabel(c.key,k,M),c.who)).join('')}</select></label>
        ${condIn(`condLines.${i}`,c,{},lineWhoLabel(c.key,c.who||'other',M))}
        <span class="effbtns"><button data-act="clMove" data-i="${i}" data-d="-1" title="上へ">↑</button><button data-act="clMove" data-i="${i}" data-d="1" title="下へ">↓</button><button data-act="clDel" data-i="${i}" title="削除">×</button></span>
      </div>
      <p class="sub small nm clprev">${esc(clPrevText(c,M))}</p>
      <textarea data-p="condLines.${i}.lines" data-t="lines" rows="${Math.max(2,(c.lines||[]).length)}" placeholder="この条件のときのセリフ。1行に1つ">${esc((c.lines||[]).join(String.fromCharCode(10)))}</textarea>
    </div>`).join('')}
    <button class="small add" data-act="clAdd">＋ 条件つきセリフ</button>
  </section>`;
}
function clPrevText(c,M){ return `${(M?MASTER_LINE_KEYS:LINE_KEYS)[c.key]||''}：${condLineText(c,v=>([...units,...masters].find(x=>x.id===v)||{}).name||v,M)}`; }
function syncClPrev(e){
  if(!e.target.closest||!e.target.closest('.condline')) return;
  setTimeout(()=>{ const u=cur(); if(!u||!u.condLines) return;
    document.querySelectorAll('.condline .clprev').forEach((el,i)=>{ const c=u.condLines[i]; if(c) el.textContent=clPrevText(c,!!u.master); }); });
}
document.addEventListener('input',syncClPrev);
document.addEventListener('change',syncClPrev);
