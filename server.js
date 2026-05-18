import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import bs58 from 'bs58';
import { Connection, Keypair, PublicKey, VersionedTransaction, SystemProgram, Transaction, LAMPORTS_PER_SOL } from '@solana/web3.js';

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static('public'));

const PORT = Number(process.env.PORT || 8080);
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qFjNZbK5dCw3qH8Fe9qM2q6Gq';
const cfg = {
  pass: process.env.APP_PASSWORD || 'Flowwwww1234',
  dry: process.env.DRY_RUN !== 'false',
  auto: process.env.AUTO_TRADING_ENABLED === 'true',
  autostart: process.env.AUTOSTART === 'true',
  dex: process.env.DEXSCREENER_ENABLED !== 'false',
  meteora: process.env.METEORA_ENABLED !== 'false',
  walletWatch: process.env.WALLET_WATCH_ENABLED !== 'false',
  rpc: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  jup: process.env.JUPITER_API_BASE || 'https://api.jup.ag',
  jupKey: process.env.JUPITER_API_KEY || '',
  telegramToken: process.env.TELEGRAM_BOT_TOKEN || '',
  telegramChat: process.env.TELEGRAM_CHAT_ID || '',
  watchWallets: (process.env.WATCH_WALLETS || '').split(',').map(s => s.trim()).filter(Boolean),
  scanLoop: Number(process.env.SCAN_LOOP_SECONDS || 25),
  watchPoll: Number(process.env.WATCH_POLL_SECONDS || 25),
  rpcBackoffMs: Number(process.env.RPC_WALLET_BACKOFF_MS || 90000),
  maxTradeSol: Number(process.env.MAX_TRADE_SOL || 0.0006),
  reserveSol: Number(process.env.RESERVE_SOL || 0.006),
  maxDailyLoss: Number(process.env.MAX_DAILY_LOSS_USD || 0.75),
  maxOpen: Number(process.env.MAX_OPEN_POSITIONS || 1),
  minScore: Number(process.env.MIN_SCORE_TO_TRADE || 86),
  minLiq: Number(process.env.MIN_LIQUIDITY_USD || 4000),
  minVol5: Number(process.env.MIN_VOLUME_5M_USD || 1000),
  maxMcap: Number(process.env.MAX_MARKETCAP_USD || 5000000),
  maxImpact: Number(process.env.MAX_PRICE_IMPACT_PCT || 12),
  minBS: Number(process.env.MIN_BUY_SELL_RATIO_5M || 1.02),
  freshMax: Number(process.env.FRESH_MAX_AGE_MINUTES || 120),
  terms: (process.env.DISCOVERY_SEARCH_TERMS || 'solana,pump,meteora,raydium,orca').split(',').map(s => s.trim()).filter(Boolean),
  payoutWallet: process.env.PAYOUT_WALLET || ''
};

let wallet = null;
try {
  if (process.env.SERVER_WALLET_SECRET_KEY_BASE58) wallet = Keypair.fromSecretKey(bs58.decode(process.env.SERVER_WALLET_SECRET_KEY_BASE58));
} catch (e) { console.error('SERVER_WALLET_SECRET_KEY_BASE58 error:', e.message); }
const connection = new Connection(cfg.rpc, 'confirmed');

const state = {
  startedAt: new Date().toISOString(), running: false, panic: false,
  loops: { scan: null, watch: null, exits: null },
  alerts: [], events: [], candidates: [], positions: [], trades: [],
  daily: { date: new Date().toISOString().slice(0,10), lossUsd: 0 },
  seenSigs: {}, walletBackoffUntil: {}, cluster: {},
  last: { scan: null, watch: null, dex: null, meteora: null, rpc429: null },
  counters: { scans: 0, walletPolls: 0, rpc429: 0, candidates: 0, dryBuys: 0, realBuys: 0 }
};

function auth(req, res, next) {
  if (!req.path.startsWith('/api')) return next();
  if (req.path === '/api/login') return next();
  const p = req.headers['x-app-password'] || req.query.password || req.body?.password;
  if (p !== cfg.pass) return res.status(401).json({ ok:false, error:'unauthorized', hint:'Wrong APP_PASSWORD header. Default is Flowwwww1234 unless changed in Railway variables.' });
  next();
}
app.use(auth);

function safeErr(e){ return String(e?.message || e).slice(0, 700); }
async function tg(text) {
  if (!cfg.telegramToken || !cfg.telegramChat) return;
  try { await fetch(`https://api.telegram.org/bot${cfg.telegramToken}/sendMessage`, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ chat_id:cfg.telegramChat, text: text.slice(0,3900) }) }); } catch {}
}
function push(a) {
  const x = { t:new Date().toISOString(), ...a };
  state.alerts.unshift(x); state.alerts = state.alerts.slice(0,250);
  tg(`${x.icon || '🤖'} ${x.title || 'Dream Engine'}\n${x.msg || ''}`);
  return x;
}
async function json(url, opt={}) {
  const r = await fetch(url, opt);
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw:text }; }
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}: ${JSON.stringify(body).slice(0,300)}`);
  return body;
}
function ageMin(pair){ return pair?.pairCreatedAt ? Math.max(0,(Date.now()-pair.pairCreatedAt)/60000) : 9999; }
function buySell(pair){ const b=pair?.txns?.m5?.buys || 0, s=pair?.txns?.m5?.sells || 0; return s ? b/s : (b ? 9 : 0); }
function score(pair, source='unknown', extra=0) {
  const liq=pair?.liquidity?.usd || 0, vol=pair?.volume?.m5 || 0, pc5=pair?.priceChange?.m5 || 0, mcap=pair?.fdv || pair?.marketCap || 0, age=ageMin(pair), ratio=buySell(pair);
  let sc=0; if(liq>=cfg.minLiq)sc+=18; if(vol>=cfg.minVol5)sc+=18; if(ratio>=cfg.minBS)sc+=16; if(pc5>0)sc+=14; if(age<=cfg.freshMax)sc+=14; if(mcap>0&&mcap<=cfg.maxMcap)sc+=10; if(['wallet','cluster','meteora'].includes(source))sc+=8; return Math.min(100,Math.round(sc+extra));
}
function norm(pair, source){
  const mint = pair?.baseToken?.address;
  return { id:`${source}:${pair?.pairAddress || mint}`, source, pairAddress:pair?.pairAddress, baseMint:mint, symbol:pair?.baseToken?.symbol || '?', name:pair?.baseToken?.name || '', url:pair?.url, fdv:pair?.fdv || pair?.marketCap || 0, liq:pair?.liquidity?.usd || 0, vol5:pair?.volume?.m5 || 0, pc5:pair?.priceChange?.m5 || 0, ageMin:ageMin(pair), buySell:buySell(pair), score:score(pair,source), raw:pair };
}
function rejectReasons(c){ const r=[]; if(!c.baseMint)r.push('no mint'); if(c.liq<cfg.minLiq)r.push('low liquidity'); if(c.vol5<cfg.minVol5)r.push('low 5m volume'); if(c.buySell<cfg.minBS)r.push('weak buy/sell'); if(c.fdv>cfg.maxMcap)r.push('mcap too high'); if(c.ageMin>cfg.freshMax)r.push('too old'); if(c.score<cfg.minScore)r.push('low score'); return r; }
function dedupe(arr){ const m=new Map(); for(const c of arr){ if(!c.baseMint)continue; const old=m.get(c.baseMint); if(!old || c.score>old.score) m.set(c.baseMint,c); } return [...m.values()]; }

async function dexDiscovery(){
  const out=[]; if(!cfg.dex) return out;
  for (const term of cfg.terms.slice(0,8)) {
    try { const data = await json(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(term)}`); (data.pairs||[]).filter(p=>p.chainId==='solana').slice(0,12).forEach(p=>out.push(norm(p,'dex'))); }
    catch(e){ push({icon:'⚠️', title:'DexScreener error', msg:safeErr(e)}); }
  }
  state.last.dex = new Date().toISOString();
  return dedupe(out);
}
async function meteoraDiscovery(){
  const out=[]; if(!cfg.meteora) return out;
  try {
    const all = await json('https://dlmm-api.meteora.ag/pair/all');
    const arr = Array.isArray(all) ? all : (all?.pairs || []);
    for (const p of arr.slice(-120)) {
      const x=p.tokenXMint||p.tokenX?.mint||p.mint_x||p.tokenXAddress;
      const y=p.tokenYMint||p.tokenY?.mint||p.mint_y||p.tokenYAddress;
      const mint=x===SOL?y:x; if(!mint || mint===SOL) continue;
      out.push({ id:`meteora:${p.address||p.pubkey||mint}`, source:'meteora', pairAddress:p.address||p.pubkey, baseMint:mint, symbol:p.tokenY?.symbol||p.tokenX?.symbol||'METEORA', name:'Meteora DLMM candidate', url:`https://app.meteora.ag/dlmm/${p.address||p.pubkey||''}`, fdv:0, liq:Number(p.liquidityUsd||p.liquidity||0), vol5:0, pc5:0, ageMin:0, buySell:1.2, score:76, raw:p });
    }
    state.last.meteora = new Date().toISOString();
  } catch(e) { push({icon:'⚠️', title:'Meteora error', msg:safeErr(e)}); }
  return out.slice(0,50);
}
async function enrichMint(mint){
  try { const data = await json(`https://api.dexscreener.com/latest/dex/tokens/${mint}`); const pairs=(data.pairs||[]).filter(p=>p.chainId==='solana'); if(!pairs.length) return null; pairs.sort((a,b)=>(b.liquidity?.usd||0)-(a.liquidity?.usd||0)); return norm(pairs[0], 'wallet'); } catch { return null; }
}
async function jupQuote(mint, sol=cfg.maxTradeSol){
  try { const amount = Math.floor(sol * LAMPORTS_PER_SOL); const headers=cfg.jupKey?{'x-api-key':cfg.jupKey}:{ }; const data=await json(`${cfg.jup}/swap/v1/quote?inputMint=${SOL}&outputMint=${mint}&amount=${amount}&slippageBps=450`, { headers }); const impact=Number(data.priceImpactPct || 0)*100; return { ...data, impactPct:impact, ok:!data.error && impact<=cfg.maxImpact }; }
  catch(e){ return { ok:false, error:safeErr(e) }; }
}
async function hotBalance(){ if(!wallet) return null; return (await connection.getBalance(wallet.publicKey))/LAMPORTS_PER_SOL; }
async function maybeExecute(c, reason='candidate'){
  const reasons = rejectReasons(c); c.accepted = reasons.length === 0; c.reasons = reasons;
  if(!c.accepted){ c.decision='REJECTED'; return c; }
  const q = await jupQuote(c.baseMint); c.jupiter = { ok:q.ok, impactPct:q.impactPct, error:q.error };
  if(!q.ok){ c.decision='SKIP_NO_JUPITER'; c.skip=q.error || `impact ${q.impactPct}`; return c; }
  if(state.panic){ c.decision='SKIP_PANIC'; return c; }
  if(state.positions.length >= cfg.maxOpen){ c.decision='SKIP_MAX_POSITIONS'; return c; }
  if(state.daily.lossUsd >= cfg.maxDailyLoss){ c.decision='SKIP_DAILY_LOSS'; return c; }
  if(!cfg.auto){ c.decision='CANDIDATE_AUTO_OFF'; return c; }
  if(cfg.dry){ c.decision='DRY_RUN_WOULD_BUY'; state.counters.dryBuys++; push({icon:'🧪', title:'Dry-run buy candidate', msg:`${c.symbol} score ${c.score}\n${reason}\n${c.url||c.baseMint}`}); return c; }
  if(!wallet){ c.decision='SKIP_NO_HOT_WALLET'; return c; }
  try {
    const bal = await hotBalance();
    if(bal - cfg.maxTradeSol < cfg.reserveSol){ c.decision='SKIP_RESERVE'; c.skip=`balance ${bal}`; return c; }
    const swap = await json(`${cfg.jup}/swap/v1/swap`, { method:'POST', headers:{'content-type':'application/json', ...(cfg.jupKey?{'x-api-key':cfg.jupKey}:{})}, body:JSON.stringify({ quoteResponse:q, userPublicKey:wallet.publicKey.toBase58(), wrapAndUnwrapSol:true }) });
    if(!swap.swapTransaction){ c.decision='SWAP_BUILD_FAILED'; c.skip=swap.error || 'no tx'; return c; }
    const tx = VersionedTransaction.deserialize(Buffer.from(swap.swapTransaction, 'base64')); tx.sign([wallet]);
    const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight:false, maxRetries:2 });
    c.decision='BOUGHT'; c.sig=sig; state.counters.realBuys++;
    state.positions.push({ mint:c.baseMint, symbol:c.symbol, entryTs:Date.now(), entryScore:c.score, source:c.source, sol:cfg.maxTradeSol, sig, url:c.url });
    state.trades.unshift({ t:new Date().toISOString(), side:'BUY', symbol:c.symbol, mint:c.baseMint, sol:cfg.maxTradeSol, sig });
    push({icon:'🔥', title:'REAL BUY SENT', msg:`${c.symbol} ${cfg.maxTradeSol} SOL\nhttps://solscan.io/tx/${sig}`});
  } catch(e){ c.decision='EXEC_ERROR'; c.skip=safeErr(e); push({icon:'⚠️', title:'Execution error', msg:c.skip}); }
  return c;
}
async function scan(){
  state.counters.scans++;
  const raw = [...await dexDiscovery(), ...await meteoraDiscovery()];
  let arr = dedupe(raw).map(c => ({...c, accepted:rejectReasons(c).length===0, reasons:rejectReasons(c)})).sort((a,b)=>b.score-a.score).slice(0,40);
  state.candidates = arr; state.last.scan = new Date().toISOString(); state.counters.candidates = arr.length;
  const top = arr.find(c=>c.accepted) || arr[0]; if(top) await maybeExecute(top, 'independent scan');
  return arr;
}
function tokenDeltas(tx, owner){
  const pre=tx.meta?.preTokenBalances||[], post=tx.meta?.postTokenBalances||[]; const map=new Map();
  for(const b of pre){ if(b.owner !== owner) continue; map.set(b.mint,{mint:b.mint,pre:Number(b.uiTokenAmount?.uiAmount || 0), post:0}); }
  for(const b of post){ if(b.owner !== owner) continue; const o=map.get(b.mint)||{mint:b.mint,pre:0,post:0}; o.post=Number(b.uiTokenAmount?.uiAmount || 0); map.set(b.mint,o); }
  return [...map.values()].map(x=>({...x, delta:x.post-x.pre})).filter(x=>Math.abs(x.delta)>0);
}
function is429(e){ return /429|Too many requests/i.test(String(e?.message || e)); }
async function pollOneWallet(w){
  const now = Date.now(); if(state.walletBackoffUntil[w] && now < state.walletBackoffUntil[w]) return [];
  const evs=[]; const pk = new PublicKey(w);
  let sigs;
  try { sigs = await connection.getSignaturesForAddress(pk, { limit: 3 }); }
  catch(e){ if(is429(e)){ state.counters.rpc429++; state.last.rpc429 = new Date().toISOString(); state.walletBackoffUntil[w] = Date.now() + cfg.rpcBackoffMs; push({icon:'⏳', title:'RPC 429 backoff', msg:`${w}\nBacking off ${Math.round(cfg.rpcBackoffMs/1000)}s. Use a dedicated RPC URL for live copy trading.`}); return []; } throw e; }
  if(!state.seenSigs[w]) { state.seenSigs[w] = new Set(sigs.map(s=>s.signature)); return []; }
  for(const s of sigs.reverse()){
    if(state.seenSigs[w].has(s.signature)) continue; state.seenSigs[w].add(s.signature);
    let tx; try { tx = await connection.getParsedTransaction(s.signature, { maxSupportedTransactionVersion:0 }); }
    catch(e){ if(is429(e)){ state.counters.rpc429++; state.walletBackoffUntil[w]=Date.now()+cfg.rpcBackoffMs; break; } else throw e; }
    if(!tx?.meta) continue;
    const deltas=tokenDeltas(tx,w); const received=deltas.filter(d=>d.delta>0 && d.mint!==SOL && d.mint!==USDC).sort((a,b)=>b.delta-a.delta)[0];
    if(received){
      const e={t:new Date().toISOString(), wallet:w, type:'SWAP_IN', mint:received.mint, signature:s.signature}; state.events.unshift(e); evs.push(e);
      const d=await enrichMint(received.mint);
      if(d){ d.score=Math.min(100,d.score+12); await maybeExecute(d, `smart wallet swap ${w.slice(0,4)}...`); }
      push({icon:'👀', title:'Wallet swap-in detected', msg:`${w}\n${received.mint}\nhttps://solscan.io/tx/${s.signature}`});
    }
  }
  return evs;
}
async function pollWallets(){
  state.counters.walletPolls++; const all=[]; if(!cfg.walletWatch) return all;
  for(const w of cfg.watchWallets){ try{ all.push(...await pollOneWallet(w)); } catch(e){ push({icon:'⚠️', title:'Wallet poll error', msg:`${w}: ${safeErr(e)}`}); } }
  state.events = state.events.slice(0,200); state.last.watch = new Date().toISOString(); return all;
}
async function manualPayout(amountSol){
  if(cfg.dry) return { ok:false, error:'DRY_RUN=true. Set DRY_RUN=false for real payout.' };
  if(!wallet) return { ok:false, error:'No hot wallet loaded. Set SERVER_WALLET_SECRET_KEY_BASE58.' };
  const to = cfg.payoutWallet; if(!to) return { ok:false, error:'No PAYOUT_WALLET set in Railway variables.' };
  const amount = Number(amountSol || 0); if(!amount || amount <= 0) return { ok:false, error:'Invalid amount.' };
  const bal = await hotBalance(); if(bal - amount < cfg.reserveSol) return { ok:false, error:`Reserve protected. Balance ${bal}, reserve ${cfg.reserveSol}` };
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey:wallet.publicKey, toPubkey:new PublicKey(to), lamports:Math.floor(amount*LAMPORTS_PER_SOL) }));
  const sig = await connection.sendTransaction(tx, [wallet], { skipPreflight:false, maxRetries:2 });
  push({icon:'💸', title:'Manual payout sent', msg:`${amount} SOL to ${to}\nhttps://solscan.io/tx/${sig}`});
  return { ok:true, sig };
}
function start(){ if(state.running) return; state.running=true; state.loops.scan=setInterval(()=>scan().catch(e=>push({icon:'⚠️', title:'scan error', msg:safeErr(e)})), cfg.scanLoop*1000); state.loops.watch=setInterval(()=>pollWallets().catch(e=>push({icon:'⚠️', title:'watch error', msg:safeErr(e)})), cfg.watchPoll*1000); push({icon:'🟢', title:'V11 started', msg:`dry=${cfg.dry} auto=${cfg.auto} hotWallet=${!!wallet} rpc=${cfg.rpc}`}); scan().catch(()=>{}); pollWallets().catch(()=>{}); }
function stop(){ if(state.loops.scan)clearInterval(state.loops.scan); if(state.loops.watch)clearInterval(state.loops.watch); state.loops={scan:null,watch:null,exits:null}; state.running=false; push({icon:'🛑', title:'V11 stopped', msg:'loops stopped'}); }
function pub(){ return {...state, loops:{scan:Boolean(state.loops.scan), watch:Boolean(state.loops.watch)}, seenSigs:Object.fromEntries(Object.entries(state.seenSigs).map(([k,v])=>[k, v.size])), walletBackoffUntil:state.walletBackoffUntil}; }
async function statusPayload(){ return { ok:true, cfg:{ dryRun:cfg.dry, autoTrading:cfg.auto, panic:state.panic, maxTradeSol:cfg.maxTradeSol, reserveSol:cfg.reserveSol, maxOpen:cfg.maxOpen, minScore:cfg.minScore, dex:cfg.dex, meteora:cfg.meteora, walletWatch:cfg.walletWatch, watchWallets:cfg.watchWallets.length, rpc:cfg.rpc, payoutWallet:cfg.payoutWallet || null, hotWallet:wallet?.publicKey?.toBase58() || null, hotBalanceSol: await hotBalance().catch(()=>null) }, state:pub() }; }

app.post('/api/login', (req,res)=>{ const p=req.body?.password || req.headers['x-app-password']; res.status(p===cfg.pass?200:401).json({ok:p===cfg.pass}); });
app.get('/api/status', async (req,res)=>res.json(await statusPayload()));
app.post('/api/start',(req,res)=>{start(); res.json({ok:true});});
app.post('/api/stop',(req,res)=>{stop(); res.json({ok:true});});
app.post('/api/panic',(req,res)=>{state.panic=true; stop(); res.json({ok:true});});
app.post('/api/resume',(req,res)=>{state.panic=false; start(); res.json({ok:true});});
app.post('/api/scan', async(req,res)=>res.json({ok:true, candidates:await scan()}));
app.post('/api/poll-wallets', async(req,res)=>res.json({ok:true, events:await pollWallets()}));
app.post('/api/payout', async(req,res)=>res.json(await manualPayout(req.body?.amountSol)));

app.listen(PORT,()=>{ console.log(`Solana Dream Engine V11 Admin Agent running on :${PORT}`); if(cfg.autostart)setTimeout(start,1000); });
