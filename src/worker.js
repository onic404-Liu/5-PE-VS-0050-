// AI 選股實驗 — 每一次選 5 檔 vs 0050（Cloudflare Worker）
// GET /              圖表頁，分頁切換每一次實驗
// GET /api/data?r=2  指定某一次的紀錄（不帶 r 為第一次）
// Cron 每個交易日台北 09:05–13:30 抓證交所報價，每一次各存一份到 KV

const FEE = 0.001425, TAX = 0.003, ETF_TAX = 0.001, MIN_FEE = 1;
const LOT_BUDGET = 10000, ETF_BUDGET = 50000; // 每檔個股 1 萬元、0050 對照帳戶 5 萬元，取整數股

// 進場價＝該次 KV 的第一筆紀錄；股數由進場價推算，不另外存。
const ROUNDS = [
  { id: "1", kv: "snapshots", start: "2026-12-10", end: "2027-01-08",
    holdings: [
      { code: "3231", name: "緯創", mkt: "tse" },
      { code: "3689", name: "湧德", mkt: "otc" },
      { code: "8016", name: "矽創", mkt: "tse" },
      { code: "6279", name: "胡連", mkt: "otc" },
      { code: "6781", name: "AES-KY", mkt: "tse" },
    ] },
  { id: "2", kv: "snapshots-r2", start: "2026-12-28", end: "2027-01-28",
    holdings: [
      { code: "3413", name: "京鼎", mkt: "tse" },
      { code: "6605", name: "帝寶", mkt: "tse" },
      { code: "6670", name: "復盛應用", mkt: "tse" },
      { code: "5288", name: "豐祥-KY", mkt: "tse" },
      { code: "6239", name: "力成", mkt: "tse" },
    ] },
  { id: "3", kv: "snapshots-r3", start: "2026-12-29", end: "2027-01-29",
    holdings: [
      { code: "3551", name: "世禾", mkt: "otc" },
      { code: "2617", name: "台航", mkt: "tse" },
      { code: "5871", name: "中租-KY", mkt: "tse" },
      { code: "1707", name: "葡萄王", mkt: "tse" },
      { code: "8016", name: "矽創", mkt: "tse" },
    ] },
];

function taipeiNow() {
  const s = new Date(Date.now() + 8 * 3600e3).toISOString();
  return { date: s.slice(0, 10), time: s.slice(11, 16) };
}

const first = v => parseFloat((v || "").split("_")[0]);
const valid = n => Number.isFinite(n) && n > 0;
// live：當下成交價，沒有就用委買、委賣。entry：買得到的價格，沒成交就用委賣，不用昨收。
function parseQuote(m) {
  const z = parseFloat(m.z), bid = first(m.b), ask = first(m.a), y = parseFloat(m.y);
  return { live: [z, bid, ask, y].find(valid) ?? null, entry: [z, ask].find(valid) ?? null };
}

async function fetchQuotes(rounds) {
  const chans = new Set(["tse_0050.tw", ...rounds.flatMap(r => r.holdings.map(h => `${h.mkt}_${h.code}.tw`))]);
  const url = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent([...chans].join("|"))}&json=1&delay=0&_=${Date.now()}`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", Referer: "https://mis.twse.com.tw/stock/index.jsp" } });
  if (!res.ok) throw new Error(`TWSE HTTP ${res.status}`);
  const quotes = {}; let d = null;
  for (const m of (await res.json()).msgArray || []) {
    quotes[m.c] = parseQuote(m);
    if (m.d && !d) d = m.d;
  }
  return { date: d ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : null, quotes };
}

async function loadSnapshots(env, round) {
  return (await env.TRACKER.get(round.kv, "json")) || [];
}

const slotOf = time => time.slice(0, 3) + (+time.slice(3) >= 30 ? "30" : "00");

async function record(env, round, now, slot, quotes) {
  const snaps = await loadSnapshots(env, round);
  if (snaps.some(s => s.date === now.date && slotOf(s.time) === slot)) return "exists";
  const kind = snaps.length ? "live" : "entry";
  const px = code => quotes[code]?.[kind] ?? null;
  const prices = Object.fromEntries(round.holdings.map(h => [h.code, px(h.code)])), etf = px("0050");
  if (etf == null || Object.values(prices).includes(null)) return "報價不完整";
  snaps.push({ date: now.date, time: kind === "entry" ? now.time : slot, prices, etf });
  await env.TRACKER.put(round.kv, JSON.stringify(snaps));
  return `saved ${kind} ${slot}`;
}

async function snapshot(env) {
  const now = taipeiNow();
  const active = ROUNDS.filter(r => r.start <= now.date && now.date <= r.end);
  if (!active.length) return "no active round";
  const slot = slotOf(now.time);
  if (now.time < "09:05" || slot > "13:30") return "outside session"; // 09:05 記開盤價（歸在 09:00）
  const q = await fetchQuotes(active);
  if (q.date !== now.date) return "market closed";
  const out = await Promise.all(active.map(async r => `#${r.id} ${await record(env, r, now, slot, q.quotes)}`));
  return out.join(", ");
}

export default {
  async fetch(req, env) {
    const { pathname, searchParams } = new URL(req.url);
    if (pathname === "/api/data") {
      const round = ROUNDS.find(r => r.id === (searchParams.get("r") || "1"));
      if (!round) return new Response("Not found", { status: 404 });
      const snapshots = await loadSnapshots(env, round), entry = snapshots[0];
      const lot = (budget, buy) => ({ buy, shares: Math.floor(budget / buy) });
      return Response.json({
        start: round.start, end: round.end, snapshots,
        holdings: round.holdings.map(h => ({ ...h, ...(entry && lot(LOT_BUDGET, entry.prices[h.code])) })),
        etf: entry ? lot(ETF_BUDGET, entry.etf) : null,
        rules: { FEE, TAX, ETF_TAX, MIN_FEE },
      }, { headers: { "cache-control": "public, max-age=300" } });
    }
    if (pathname === "/api/quote") {
      try { return Response.json(await fetchQuotes(ROUNDS)); }
      catch (e) { return Response.json({ error: String(e.message || e) }, { status: 502 }); }
    }
    if (pathname === "/") return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
    return new Response("Not found", { status: 404 });
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(snapshot(env).then(r => console.log("snapshot:", r), e => console.error("snapshot failed:", e)));
  },
};

const HTML = /* html */ `<!DOCTYPE html>
<html lang="zh-Hant"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI 選股 vs 0050</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;color:#23262b;font:15px/1.5 -apple-system,"PingFang TC","Noto Sans TC",sans-serif;background:#f7f3ea;overflow-x:hidden}
.bg{position:fixed;inset:0;z-index:-1;overflow:hidden;background:radial-gradient(120% 80% at 50% 0%,#fbf8f1 0%,#f3eee2 70%)}
.bg i{position:absolute;border-radius:50%;filter:blur(50px);opacity:.55;animation:float 18s ease-in-out infinite alternate}
.bg i:nth-child(1){width:46vmax;height:46vmax;left:-12vmax;top:-10vmax;background:#9fe3cf;animation-duration:22s}
.bg i:nth-child(2){width:38vmax;height:38vmax;right:-10vmax;top:18vh;background:#c9c2f2;animation-duration:26s}
.bg i:nth-child(3){width:34vmax;height:34vmax;left:20vw;bottom:-14vmax;background:#f6c9b8;animation-duration:30s}
@keyframes float{to{transform:translate(8vmax,6vmax) scale(1.15)}}
main{max-width:720px;margin:0 auto;padding:22px 14px 36px}
.glass{position:relative;border-radius:26px;background:linear-gradient(135deg,rgba(255,255,255,.6),rgba(255,255,255,.32));
  -webkit-backdrop-filter:blur(22px) saturate(180%);backdrop-filter:blur(22px) saturate(180%);
  box-shadow:inset 0 1px 0 rgba(255,255,255,.9),inset 0 -1px 0 rgba(120,100,60,.06),0 10px 30px rgba(90,75,40,.10);
  border:1px solid rgba(120,100,60,.12);overflow:hidden}
.glass::before{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;
  background:radial-gradient(120% 60% at 20% -10%,rgba(255,255,255,.6),transparent 45%),radial-gradient(80% 40% at 100% 110%,rgba(255,255,255,.3),transparent 60%)}
.head{padding:18px 20px;margin-bottom:12px}
h1{font-size:20px;margin:0 0 2px;letter-spacing:.01em}.sub{color:#6b6f76;font-size:13px}
.score{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:12px}
.score .glass{padding:12px 14px;border-radius:22px;display:flex;flex-direction:column;min-width:0}
.score span{font-size:12px;color:#6b6f76;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.score b{font-size:clamp(17px,5.2vw,28px);font-variant-numeric:tabular-nums;line-height:1.2;white-space:nowrap}
.score b,.score small{text-shadow:none}
.score small{font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}
.up{color:#c8403a}.down{color:#3d6291}
.chartbox{padding:10px 12px 12px}
svg{width:100%;height:auto;display:block}
.legend{display:flex;gap:16px;flex-wrap:wrap;font-size:13px;color:#5d6168;margin:4px 6px 0}.legend i{display:inline-block;width:14px;height:3px;border-radius:2px;margin-right:6px;vertical-align:middle}
.note{font-size:12px;color:#7a7d83;margin:14px 6px 0}
.glass{--mx:50%;--my:50%;transition:transform .5s cubic-bezier(.2,1.6,.4,1),box-shadow .4s}
.glass:hover{transform:translateY(-2px) scale(1.012);box-shadow:inset 0 1px 0 rgba(255,255,255,.95),0 16px 40px rgba(90,75,40,.16)}
.glass::after{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;opacity:0;transition:opacity .35s;
  background:radial-gradient(180px circle at var(--mx) var(--my),rgba(255,255,255,.8),rgba(120,210,190,.22) 45%,transparent 70%)}
.glass:hover::after{opacity:1}
.glass>*{position:relative;z-index:1}
#water{position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:5;opacity:.8}
@media (prefers-reduced-motion:reduce){.bg i{animation:none}.glass,.glass:hover{transition:none;transform:none}}

.tab{position:fixed;left:0;top:50%;z-index:20;transform:translate(-14px,-50%);padding:18px 10px 18px 22px;height:min(400px,80vh);display:flex;align-items:center;justify-content:center;border:1px solid rgba(120,100,60,.14);border-left:0;border-radius:0 18px 18px 0;
  background:linear-gradient(135deg,rgba(255,255,255,.62),rgba(255,255,255,.3));-webkit-backdrop-filter:blur(16px) saturate(170%);backdrop-filter:blur(16px) saturate(170%);
  box-shadow:inset 0 1px 0 rgba(255,255,255,.9),0 8px 24px rgba(90,75,40,.12);color:#2c4a43;font:600 13px/1.25 inherit;writing-mode:vertical-rl;letter-spacing:.12em;cursor:pointer;
  transition:transform .45s cubic-bezier(.2,1.5,.4,1),background .3s}
.tab:hover,.tab:focus-visible{transform:translate(-4px,-50%);background:linear-gradient(135deg,rgba(255,255,255,.8),rgba(215,240,232,.5))}
.tab:focus-visible{outline:2px solid #2563b8;outline-offset:2px}
.scrim{position:fixed;inset:0;z-index:30;background:rgba(60,50,30,.18);opacity:0;pointer-events:none;transition:opacity .4s}
.drawer{position:fixed;left:0;top:0;bottom:0;z-index:31;width:max(300px,75vw);max-width:100vw;overflow-y:auto;overscroll-behavior:contain;
  transform:translateX(-102%);transition:transform .6s cubic-bezier(.22,1.15,.36,1);
  background:linear-gradient(135deg,rgba(255,253,248,.9),rgba(247,243,234,.82));-webkit-backdrop-filter:blur(24px) saturate(170%);backdrop-filter:blur(24px) saturate(170%);
  border-right:1px solid rgba(120,100,60,.14);box-shadow:20px 0 60px rgba(90,75,40,.18);color:#23262b;padding:22px clamp(16px,3vw,36px) 40px}
body.open .drawer{transform:none}body.open .scrim{opacity:1;pointer-events:auto}body.open{overflow:hidden}
.drawer h2{font-size:21px;margin:0 0 4px}.drawer h3{font-size:16px;margin:22px 0 8px}.drawer p{margin:6px 0}
.dclose{position:sticky;top:0;float:right;width:40px;height:40px;border-radius:50%;border:1px solid rgba(120,100,60,.18);background:rgba(255,255,255,.75);font-size:20px;cursor:pointer;color:#23262b}
.who{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px}
.who div,.stk{background:rgba(255,255,255,.62);border:1px solid rgba(120,100,60,.1);border-radius:18px;padding:12px 14px;box-shadow:inset 0 1px 0 #fff}
.who b{display:block}.who small,.muted{color:#6b6f76;font-size:13px}
.flow{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}.flow span{background:rgba(37,99,184,.08);color:#2b4f86;border-radius:99px;padding:3px 10px;font-size:13px}
.stk{margin:12px 0}.stk h4{margin:0 0 2px;font-size:17px}.stk ul{margin:6px 0 0;padding-left:18px}.stk li{margin:3px 0}
.votes{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 2px}.votes span{font-size:12.5px;border-radius:10px;padding:4px 9px;background:rgba(107,92,255,.08)}
.warn{color:#a1452e}
@media (prefers-reduced-motion:reduce){.drawer,.tab,.scrim{transition:none}}
/* v2 沉穩版：小圓角、實色背景、玻璃只留輕度 */
body{background:#f3f5f8}
.bg{background:#f3f5f8}
.bg i{display:none}
.glass{border-radius:8px;background:rgba(255,255,255,.58);-webkit-backdrop-filter:blur(10px) saturate(130%);backdrop-filter:blur(10px) saturate(130%);
  box-shadow:0 1px 2px rgba(60,50,30,.06);border:1px solid rgba(60,50,30,.15)}
.glass::before{display:none}
.glass:hover{transform:none;box-shadow:0 2px 6px rgba(60,50,30,.10)}
.glass::after{background:radial-gradient(160px circle at var(--mx) var(--my),rgba(255,255,255,.55),transparent 70%)}
.score .glass{border-radius:8px}
.score b{font-size:clamp(19px,5.8vw,31px);font-weight:650;letter-spacing:-.01em}
h1{font-weight:700}
.legend i{border-radius:0}
.tab{border-radius:0 8px 8px 0;background:rgba(255,255,255,.6);box-shadow:0 1px 2px rgba(60,50,30,.08);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);color:#3a3d42;border-color:rgba(60,50,30,.18)}
.tab:hover,.tab:focus-visible{background:rgba(255,255,255,.85)}
.drawer{background:rgba(250,247,240,.94);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);box-shadow:8px 0 24px rgba(60,50,30,.12);border-right:1px solid rgba(60,50,30,.16)}
.dclose{border-radius:8px;background:#fff}
.who div,.stk{border-radius:8px;background:rgba(255,255,255,.7);box-shadow:none;border:1px solid rgba(60,50,30,.12)}
.flow span{border-radius:4px;background:rgba(35,38,43,.06);color:#3a3d42}
.votes span{border-radius:4px;background:rgba(35,38,43,.06)}

/* 配色切換 */
:root{--c1:#2563b8;--c2:#8a8f98;--bg:#f3f5f8}
body,.bg{background:var(--bg);transition:background .4s}
.tab:focus-visible{outline-color:var(--c1)}
.legend i.k1{background:var(--c1)}.legend i.k2{background:var(--c2)}
.ct{font-size:14px;font-weight:600;color:#3a3d42;margin:4px 6px 4px}
.sep{margin-top:12px;padding-top:12px;border-top:1px solid rgba(60,50,30,.12)}

/* 手機版：頁籤移到底部，不再蓋住卡片與圖表 */
@media (max-width:820px){
  .score{grid-template-columns:1fr;gap:8px}
  .score .glass{flex-direction:row;align-items:baseline;flex-wrap:wrap;column-gap:10px;padding:10px 16px}
  .score span{flex:1 1 auto;font-size:14px;overflow:visible}
  .score b{font-size:26px}
  .score small{font-size:14px;min-width:56px;text-align:right}
  main{padding-bottom:84px}
  .tab{top:auto;bottom:calc(14px + env(safe-area-inset-bottom));left:50%;height:auto;writing-mode:horizontal-tb;letter-spacing:.04em;
    padding:10px 20px;border:1px solid rgba(60,50,30,.18);border-radius:8px;transform:translateX(-50%);box-shadow:0 4px 14px rgba(60,50,30,.16);background:rgba(255,255,255,.92)}
  .tab:hover,.tab:focus-visible{transform:translateX(-50%)}
}

/* 數字卡：單位「元」縮小，避免被卡片邊框切掉 */
.u{font-style:normal;font-weight:500;font-size:.5em;margin-left:3px;opacity:.75}
.score b{font-size:clamp(17px,5.4vw,28px)}
@media (max-width:820px){.score b{font-size:26px}}

/* 第一次／第二次分頁 */
.rounds{display:flex;gap:8px;margin-bottom:12px}
.rounds button{flex:1;min-height:48px;padding:6px 10px;border:1px solid rgba(60,50,30,.18);border-radius:8px;background:rgba(255,255,255,.58);color:#5d6168;font:600 15px/1.3 inherit;font-family:inherit;cursor:pointer}
.rounds small{display:block;font-weight:400;font-size:12px}
.rounds [aria-selected=true]{background:var(--c1);border-color:var(--c1);color:#fff}
.rounds button:focus-visible{outline:2px solid var(--c1);outline-offset:2px}
.picks{padding:14px 18px}.picks ul{margin:6px 0 0;padding-left:20px}.picks li{margin:4px 0}
[hidden]{display:none!important}
</style></head><body><div class="bg"><i></i><i></i><i></i></div><button class="tab" id="tab" aria-controls="drawer" aria-expanded="false">AI選股討論過程</button>
<div class="scrim" id="scrim"></div>
<aside class="drawer" id="drawer" aria-label="AI選股討論過程" aria-hidden="true">
<button class="dclose" id="dclose" aria-label="關閉">×</button>
<h2>AI選股討論過程</h2>
<section data-round="1">
<p class="muted">2026/12/10 上午由 Claude 扮演三位分析師進行，資料基準為 12/09 收盤。主持人 Max 負責核對數字與收斂。</p>
<div class="flow"><span>88 檔候選</span><span>三人各自獨立選 10 檔</span><span>第二輪交叉質詢</span><span>第三輪最終立場與預測</span><span>Max 收斂</span></div>
<p><b>題目：</b>使用者從 App 篩出 88 檔（預估本益比低於 15、營收創 12 個月新高）。要找的是「本益比低於自己過去的歷史區間，而且獲利成長或至少持穩」的股票。</p>
<p><b>入選標準：</b>本益比低於自己 2021–25 年的歷史區間，獲利成長或持穩，且最好不只一位選它。本益比一律用 12/09 收盤價除以近四季 EPS。這 5 檔是三位都選的。</p>

<h3>三位分析師</h3>
<div class="who">
<div><b>🏛 Victor｜價值派</b><small>看目前本益比是否低於過去 3–5 年區間，特別防範「景氣高峰時本益比看起來低」的價值陷阱。</small></div>
<div><b>🚀 Ivy｜成長派</b><small>看營收與毛利率是否在加速，以及接下來有什麼里程碑可以驗證。</small></div>
<div><b>🐆 Leo｜籌碼總經派</b><small>看三大法人與大戶動向，把關鍵支撐價換算成本益比。信念：買點要有人接手的證據，不是只有便宜。</small></div>
</div>

<h3>五檔的討論結果</h3>
<div class="stk"><h4>① 緯創（3231）｜AI 伺服器代工</h4>
<ul><li>本益比 9.9 倍，過去平均 15.7 倍；Q3 EPS 5.74 元，年增 143%，AI 伺服器占營收 83%</li>
<li>便宜的原因：毛利率只有 5.9%，市場仍把它當筆電組裝廠，也擔心 AI 資本支出見頂</li>
<li>看好的原因：營收來自實際出貨，高雄新廠預計 2027 年 Q1 量產</li>
<li>攻防：Victor 質疑 12/09 外資單日賣超 6,441 張；Leo 回應前 9 天法人合計買超，訂出剔除條件——外資連 3 天賣超累計超過 15,000 張，或連 2 天收盤跌破 145 元</li></ul>
<div class="votes"><span>Victor 第 10</span><span>Ivy 第 1｜Q4 毛利率跌破 5.5% 就改變主意</span><span>Leo 第 1｜支撐 145 元（約 9 倍）</span></div></div>

<div class="stk"><h4>② AES-KY（6781）｜AI 伺服器備援電池（BBU）</h4>
<ul><li>本益比 14.4 倍，過去平均約 43 倍，5 年最低 18.2 倍；近四季 EPS 45.44 元，Q3 營收年增 26.8%</li>
<li>便宜的原因：Q3 EPS 比 Q2 略低，市場擔心成長停滯、競爭者變多</li>
<li>看好的原因：估值已跌破自己歷史最低，2027 年有新客戶加入</li>
<li>攻防：Victor 原本算 15.5 倍，改用 Ivy 查到的 Q3 EPS 12.50 元後修正為 14.4 倍，比他原先認為的更便宜</li></ul>
<div class="votes"><span>Victor 第 6</span><span>Ivy 第 2｜Q4 單季 EPS 低於 12 元就降級</span><span>Leo 第 3｜支撐 590 元（約 13 倍）</span></div></div>

<div class="stk"><h4>③ 矽創（8016）｜顯示驅動 IC 設計</h4>
<ul><li>本益比 10.9 倍，2023–25 年在 13–20 倍；前三季 EPS 19 元，年增 85%；前 10 月營收年增 26.6%</li>
<li>便宜的原因：市場擔心今年就是獲利高點，外資在減碼</li>
<li>看好的原因：投信持續買超，殖利率約 4.7%</li></ul>
<div class="votes"><span>Victor 第 7</span><span>Ivy 第 6｜11 月營收年增不能低於 10%</span><span>Leo 第 2｜支撐 234 元（約 10 倍）</span></div></div>

<div class="stk"><h4>④ 湧德（3689）｜網通與光通訊連接器</h4>
<ul><li>本益比約 9.8–10 倍，過去平均 14.2 倍；前三季 EPS 7.37 元，年增 33%</li>
<li>便宜的原因：小型股，市場評價一向偏低</li>
<li>看好的原因：800G／1.6T 光通訊產品已在出貨，外資小幅買超</li>
<li>攻防：Ivy 補查到公司表示 2026 年光通訊營收占比可望達雙位數，但這是展望，實際占比還沒確認</li></ul>
<div class="votes"><span>Victor 第 2</span><span>Ivy 第 5｜要確認光通訊占比達雙位數</span><span>Leo 第 4｜支撐 83 元（約 9 倍）</span></div></div>

<div class="stk"><h4>⑤ 胡連（6279）｜車用端子連接器</h4>
<ul><li>本益比 8.5 倍，低於 5 年最低的 10.3 倍；前三季 EPS 年增 5.5%，但 Q3 單季年減 4%</li>
<li>便宜的原因：車市疲弱、中國削價競爭</li>
<li>看好的原因：本益比跌破歷史最低，殖利率 5.3%</li>
<li>攻防：Victor 承認 Q3 年減而調降排名；Ivy 查到 Q1 營收年減 8.7%，認為成長面不支持，只因估值低才保留</li>
<li class="warn">三人都認為這檔成長最弱，入選主要是因為夠便宜</li></ul>
<div class="votes"><span>Victor 第 3</span><span>Ivy 第 9｜Q4 營收年增不到 10% 就剔除</span><span>Leo 第 7｜支撐 91 元；Q4 EPS 再衰退就剔除</span></div></div>

<h3>可驗證的預測</h3>
<ul><li>緯創 2026 Q4 EPS：Ivy 5.5–7.0 元、Leo 5.2–6.6 元（2027 年 3 月財報公布後驗證）</li>
<li>緯創 2027/3/10 收盤價：Ivy 145–200 元、Leo 145–185 元</li>
<li>信心：Victor 60%、Ivy 60%、Leo 55%</li></ul>
<p class="muted">模擬辯論紀錄，不構成投資建議。</p>
</section>
<section data-round="2" hidden>
<p class="muted">2026/12/27 由三個各自獨立的 Claude agent 進行，資料基準為 12/24 收盤。主持人 Max 負責核對數字與計分。</p>
<div class="flow"><span>20 檔候選</span><span>剔除 2 檔興櫃</span><span>各自獨立選 7 檔</span><span>交叉質詢</span><span>最終 5 檔計分</span></div>
<p><b>題目：</b>使用者從 App 篩出 20 檔（預估本益比低於 15、營收創 12 個月新高、外資連 3 日買超），從中挑 5 檔。</p>
<p><b>入選標準：</b>三人各排出最終五檔，第 1 名 5 分到第 5 名 1 分，加總取前五。以下本益比是 12/24 收盤價除以近四季 EPS，歷史區間為 2022 年至今。</p>
<h3>三位分析師</h3>
<div class="who">
<div><b>🏛 Victor｜價值派</b><small>首選帝寶。要求價格有現金流或資產支撐，防範景氣高峰時看起來便宜的股票。</small></div>
<div><b>🚀 Ivy｜成長派</b><small>首選力成。看營收與毛利率是否加速，以及成長是否已經出貨。</small></div>
<div><b>🐆 Leo｜籌碼總經派</b><small>首選京鼎。看有沒有人接手，並把支撐價換算成本益比。</small></div>
</div>
<h3>五檔的討論結果</h3>
<div class="stk"><h4>① 京鼎（3413）｜半導體設備製造服務</h4>
<ul><li>本益比 11.7 倍，歷史中位 12.3 倍；11 月營收年增 44.5%，Q3 EPS 6.49 元</li>
<li>看好的原因：外資連 10 個交易日買超，合計 1,175 張，股價守在 20 日均價上</li>
<li>攻防：Leo 自己承認上檔約 5%、失效約 4.6%，風險報酬大約一比一</li></ul>
<div class="votes"><span>13 分</span><span>Victor 第 2</span><span>Ivy 第 2</span><span>Leo 第 1｜收盤跌破 230 元算看錯</span></div></div>
<div class="stk"><h4>② 帝寶（6605）｜車燈</h4>
<ul><li>本益比 7.9 倍，低於歷史 25 分位的 8.8 倍；股價淨值比 1.07；11 月營收年增 19%</li>
<li>看好的原因：近四季自由現金流約 17 億元，在候選裡相對便宜</li>
<li>攻防：Victor 自己承認現價沒有達到兩成安全邊際；Leo 指出外資買盤最後兩天只剩 11、6 張</li></ul>
<div class="votes"><span>8 分</span><span>Victor 第 1｜12 月營收低於 17.5 億元就降級</span><span>Ivy 未選</span><span>Leo 第 3</span></div></div>
<div class="stk"><h4>③ 復盛應用（6670）｜高爾夫球桿頭</h4>
<ul><li>本益比 11.3 倍，略高於歷史中位 10.7 倍；殖利率 5.5%；11 月營收年增 20.5%</li>
<li>看好的原因：近 10 日外資買超 942 張、投信買超 272 張，Q4 是旺季</li>
<li class="warn">單季 EPS 從 7.9 元連三季降到 4.69 元。淡旺季只能解釋一部分，要等 Q4 驗證</li></ul>
<div class="votes"><span>7 分</span><span>Victor 第 4｜Q4 毛利率低於 24% 就剔除</span><span>Ivy 第 5</span><span>Leo 第 2</span></div></div>
<div class="stk"><h4>④ 豐祥-KY（5288）｜汽機車零件</h4>
<ul><li>本益比 11.7 倍，歷史中位 12.4 倍；11 月營收年增 66.3%，Q3 毛利率升到 26.7%</li>
<li>看好的原因：外資、投信都偏買</li>
<li class="warn">股價已高出 20 日均價 11%，三人都選，但都排在末段</li></ul>
<div class="votes"><span>5 分</span><span>Victor 第 5</span><span>Ivy 第 4</span><span>Leo 第 4</span></div></div>
<div class="stk"><h4>⑤ 力成（6239）｜半導體封裝測試</h4>
<ul><li>近四季本益比 16.3 倍，高於歷史中位 13.6 倍；用 Q3 年化約 13.3 倍</li>
<li>看好的原因：毛利率連兩季上升到 24%，11 月營收年增 28.8%</li>
<li class="warn">分歧最大的一檔：只有 Ivy 選，而且排第 1。投信連 7 個交易日賣超，股價在 20 日均價下</li></ul>
<div class="votes"><span>5 分</span><span>Victor 未選｜安全邊際不夠</span><span>Ivy 第 1｜12 月營收低於 85 億元算看錯</span><span>Leo 未選｜站回 200.4 元才算支撐</span></div></div>
<h3>沒選上的</h3>
<ul><li>南亞：Ivy 原本排第 1。獲利主要靠缺貨漲價，投信 10 日賣超約 14.9 萬張，她最後自己撤回</li>
<li>立隆電：扣掉業外後本益比從 12.7 倍變成約 14.9 倍</li>
<li>中聯資源、世禾：各 3 分，一個月內缺少催化劑</li>
<li>中台、崴寶：興櫃股，證交所即時報價抓不到，開辯前剔除</li></ul>
<h3>可驗證的預測</h3>
<ul><li>五檔報酬減 0050（2027/1/28）：Victor −4 到 +5、Ivy −4 到 +4、Leo −2 到 +4 個百分點</li>
<li>2027/1/28 收盤價：京鼎 225–262 元（Leo）、帝寶 128–145 元（Victor）、力成 175–212 元（Ivy）</li>
<li>2026 Q4 EPS：京鼎 5.0–6.8 元、帝寶 3.5–5.0 元、力成 3.4–4.0 元（2027/3/31 前驗證）</li>
<li>信心：55–65%。三人都沒有把握一定贏 0050</li></ul>
<p class="muted">模擬辯論紀錄，不構成投資建議。</p>
</section>
<section data-round="3" hidden>
<p class="muted">2026/12/28 由三個各自獨立的 Claude agent 進行。股價為 12/28 收盤，財報、營收、法人與本益比截至 12/24。主持人 Max 負責核對數字與計分。</p>
<div class="flow"><span>29 檔候選</span><span>各自獨立選 7 檔</span><span>交叉質詢</span><span>最終 5 檔計分</span><span>同分由 Leo 投決定票</span></div>
<p><b>題目：</b>使用者從 App 篩出 29 檔（毛利率高於 30%、預估本益比低於 15、營收創 12 個月新高），從中挑 5 檔。</p>
<p><b>入選標準：</b>三人各排出最終五檔，第 1 名 5 分到第 5 名 1 分，加總取前五。以下本益比是 12/24 收盤價除以近四季 EPS，歷史區間為 2022 年至今。</p>
<h3>三位分析師</h3>
<div class="who">
<div><b>🏛 Victor｜價值派</b><small>首選中租-KY。要求價格有獲利或資產支撐，拒絕重複買第一次實驗的股票。</small></div>
<div><b>🚀 Ivy｜成長派</b><small>首選世禾。看營收與毛利率是否加速，以及成長是否已經出貨。</small></div>
<div><b>🐆 Leo｜籌碼總經派</b><small>首選世禾。看有沒有人接手，並把支撐價換算成本益比。</small></div>
</div>
<h3>五檔的討論結果</h3>
<div class="stk"><h4>① 世禾（3551）｜半導體與光電設備零件洗淨、再生</h4>
<ul><li>本益比 14 倍，歷史中位 17.5 倍；Q3 EPS 3.52 元、年增約 70%，毛利率升到 42.1%</li>
<li>看好的原因：外資連 7 個交易日買超，合計 233 張</li>
<li class="warn">新廠 1 月起放量，但 1 月營收 2 月才公布，驗收前無法驗證；存貨年增超過 80%</li></ul>
<div class="votes"><span>12 分</span><span>Victor 第 4</span><span>Ivy 第 1</span><span>Leo 第 1｜收盤跌破 148 元算看錯</span></div></div>
<div class="stk"><h4>② 台航（2617）｜中小型散裝航運</h4>
<ul><li>本益比 8.2 倍，歷史中位 8.8 倍；股價淨值比 0.65；11 月營收年增 31.6%</li>
<li>看好的原因：外資近 10 日買超 482 張，股價站上 20 日均價，也能分散半導體風險</li>
<li>攻防：12/24 外資轉賣 92 張，買盤能不能延續還不確定</li></ul>
<div class="votes"><span>6 分</span><span>Victor 未選</span><span>Ivy 第 4｜跌破 27 元算看錯</span><span>Leo 第 2｜收盤跌破 27.7 元算看錯</span></div></div>
<div class="stk"><h4>③ 中租-KY（5871）｜租賃與分期金融</h4>
<ul><li>本益比 8.1 倍，低於歷史 25 分位的 10.1 倍；股價淨值比 0.93；殖利率 6.4%</li>
<li>看好的原因：11 月營收年增回到 8.4%，投信持續買超</li>
<li class="warn">只有 Victor 選。外資連 8 個交易日賣超，近 20 日股價跌 6.8%，Leo 第一輪直接淘汰它</li></ul>
<div class="votes"><span>5 分</span><span>Victor 第 1｜跌破 88 元，或 12 月營收轉年減算看錯</span><span>Ivy 未選</span><span>Leo 未選</span></div></div>
<div class="stk"><h4>④ 葡萄王（1707）｜保健食品與直銷</h4>
<ul><li>本益比 10.9 倍，接近歷史最低的 10 倍；殖利率 7.7%，淨現金</li>
<li>看好的原因：外資連 7 個交易日買超約 170 張，股價站上 20 日均價</li>
<li class="warn">近 4 個月營收都年減，近四季 EPS 有 42% 來自去年 Q4。今年 Q4 若大減，就沒有看起來那麼便宜</li></ul>
<div class="votes"><span>4 分</span><span>Victor 第 5｜跌破 74 元算看錯</span><span>Ivy 未選｜第一輪就淘汰</span><span>Leo 第 3｜跌破 76.4 元算看錯</span></div></div>
<div class="stk"><h4>⑤ 矽創（8016）｜顯示驅動 IC</h4>
<ul><li>本益比 11 倍，歷史中位 13.7 倍；11 月營收年增 24.9%，Q3 毛利率 34.6%</li>
<li>看好的原因：股價站在 20 日均價上，投信近期轉買</li>
<li class="warn">跟凱撒衛同為 4 分，靠 Leo 的決定票入選。第一次實驗也持有，兩次結果會有部分重疊</li></ul>
<div class="votes"><span>4 分＋決定票</span><span>Victor 未選｜沒有安全邊際</span><span>Ivy 第 2</span><span>Leo 決定票｜跌破 240 元算看錯</span></div></div>
<h3>沒選上的</h3>
<ul><li>凱撒衛：4 分，決定票落敗，股價在均價下、成交量薄</li>
<li>八方雲集、望隼：各 3 分，都只有一個人選</li>
<li>AES-KY：2 分，第一次實驗已持有，只有 Leo 想再買</li>
<li>嘉實、愛派司：各 1 分</li>
<li>胡連：第一輪有兩人選，營收年增降到 3.3%、毛利率下滑，最後三人都放棄</li></ul>
<h3>可驗證的預測</h3>
<ul><li>各自的五檔報酬減 0050（2027/1/29）：Victor −3 到 +4、Ivy −3 到 +5、Leo −1 到 +4 個百分點</li>
<li>2027/1/29 收盤價：世禾 148–174 元（Ivy）、150–170 元（Leo）；台航 27.5–31 元（Leo）；中租-KY 90–101 元（Victor）</li>
<li>世禾 12 月營收 3.0–3.45 億元（Leo，2027/1/10 驗證）</li>
<li>2026 Q4 EPS：世禾 3.2–3.8 元、中租-KY 2.4–3.0 元（2027/3/31 前驗證）</li>
<li>信心：52–55%。三人都沒有把握一定贏 0050</li></ul>
<p class="muted">模擬辯論紀錄，不構成投資建議。</p>
</section>
</aside>
<main>
<div class="rounds" role="tablist" aria-label="選擇哪一次實驗">
<button role="tab" data-r="1" aria-selected="true">第一次<small>12/10–1/8</small></button>
<button role="tab" data-r="2" aria-selected="false">第二次<small>12/28–1/28</small></button>
<button role="tab" data-r="3" aria-selected="false">第三次<small>12/29–1/29</small></button>
</div>
<div class="glass head"><h1>Claude 選的 5 檔 vs 0050</h1><div class="sub" id="status">載入中…</div></div>
<div class="score">
  <div class="glass"><span>AI 五檔帳戶</span><b id="p">—</b><small id="pp"></small></div>
  <div class="glass"><span>0050 帳戶</span><b id="e">—</b><small id="ep"></small></div>
  <div class="glass"><span>AI 對比 0050 績效</span><b id="a">—</b></div>
</div>
<div class="glass picks" id="picks" hidden></div>
<div class="glass chartbox" id="charts"><div class="ct">帳戶損益（元）</div><div id="chart"></div>
<div class="ct sep">報酬率比較（%，扣手續費與稅後）</div><div id="pct"></div>
<div class="legend"><span><i class="k1"></i>AI 五檔帳戶</span><span><i class="k2"></i>0050 帳戶</span></div></div>
<div class="note" id="note"></div>
</main><script>
const money=n=>n==null?"—":(n>=0?"+":"−")+Math.abs(Math.round(n)).toLocaleString("zh-TW")+'<i class="u">元</i>';
const pct=n=>n==null?"":(n>=0?"+":"")+(n*100).toFixed(2)+"%";
const cls=n=>n>0?"up":n<0?"down":"";
const fee=(a,R)=>Math.max(R.MIN_FEE,Math.floor(a*R.FEE));
function acct(lots,R){let c=0,n=0;for(const[l,price,tax]of lots){const a=l.buy*l.shares,m=price*l.shares;c+=a+fee(a,R);n+=m-fee(m,R)-Math.floor(m*tax);}return{cost:c,pnl:n-c};}
const XPAD=38,XW=700,XL=64;
const XS=(i,N)=>XL+XPAD+(XW-XL-10-2*XPAD)*i/Math.max(N-1,1);
function drawPct(pts,C1,C2){
  let ix=pts.map((p,i)=>i);if(ix.length>12){const m={};pts.forEach((p,i)=>{m[p.d]=i;});ix=Object.values(m);}
  const q=ix.map(i=>pts[i]),N=pts.length;
  const W=XW,H=230,L=XL,T=22,B=30,v=[];
  q.forEach(p=>{if(p.p!=null)v.push(p.p/p.pc*100);if(p.e!=null)v.push(p.e/p.ec*100);});
  let lo=Math.min(0,...v),hi=Math.max(0,...v);
  const st=[0.1,0.2,0.25,0.5,1,2,5,10].find(s=>s>=(hi-lo)/4)||20;
  lo=Math.floor(lo/st-0.35)*st;hi=Math.ceil(hi/st+0.35)*st;if(lo>-st)lo=-st;if(hi<st)hi=st;
  const y=t=>T+(H-T-B)*(hi-t)/(hi-lo),gw=N>1?(W-L-10-2*XPAD)/(N-1):120,bw=Math.min(34,gw*0.3);
  const f=t=>Math.abs(t)<0.005?"0.00%":(t>=0?"+":"\u2212")+Math.abs(t).toFixed(2)+"%";
  let g="";for(let t=Math.ceil(lo/st)*st;t<=hi+1e-9;t+=st){g+='<line x1="'+L+'" x2="'+W+'" y1="'+y(t)+'" y2="'+y(t)+'" stroke="'+(Math.abs(t)<1e-9?"rgba(60,50,30,.35)":"rgba(60,50,30,.10)")+'"'+(Math.abs(t)<1e-9?' stroke-dasharray="4 4"':'')+'/><text x="'+(L-8)+'" y="'+(y(t)+4)+'" fill="#7a7d83" font-size="12" text-anchor="end">'+(Math.abs(t)<1e-9?0:t).toFixed(st<1?2:0)+'%</text>';}
  const one=new Set(q.map(p=>p.d)).size===1,every=Math.ceil(q.length/14);
  q.forEach((p,k)=>{const cx=XS(ix[k],N);
    [[p.p==null?null:p.p/p.pc*100,C1,-bw-2],[p.e==null?null:p.e/p.ec*100,C2,2]].forEach(([val,c,dx])=>{if(val==null)return;
      const y0=y(0),y1=y(val),top=Math.min(y0,y1),h=Math.max(1,Math.abs(y1-y0));
      g+='<rect x="'+(cx+dx)+'" y="'+top+'" width="'+bw+'" height="'+h+'" fill="'+c+'"/>';
      if(gw>=56)g+='<text x="'+(cx+dx+bw/2)+'" y="'+(val>=0?top-4:top+h+12)+'" fill="#3a3d42" font-size="11" text-anchor="middle">'+f(val)+'</text>';});
    if(k%every===0)g+='<text x="'+cx+'" y="'+(H-8)+'" fill="#7a7d83" font-size="12" text-anchor="middle">'+(one?p.t:p.d.slice(5).replace("-","/")+(p.t&&q.length<=7?" "+p.t:""))+'</text>';});
  document.getElementById("pct").innerHTML='<svg viewBox="0 0 '+W+' '+H+'">'+g+'</svg>';
}
function draw(pts){
  window._pts=pts;const cs=getComputedStyle(document.documentElement),C1=cs.getPropertyValue("--c1").trim()||"#2563b8",C2=cs.getPropertyValue("--c2").trim()||"#8a8f98";
  const W=XW,H=300,L=XL,B=26;
  const v=pts.flatMap(p=>[p.p,p.e]).filter(x=>x!=null);let lo=Math.min(0,...v),hi=Math.max(0,...v);
  const n=Math.max(pts.length-1,1),x=i=>XS(i,pts.length),y=t=>10+(H-B-10)*(hi-t)/(hi-lo);
  const line=(k,c,w)=>{const d=pts.map((p,i)=>p[k]==null?null:[x(i),y(p[k])]).filter(Boolean);
    return '<path d="'+d.map((q,i)=>(i?"L":"M")+q[0].toFixed(1)+","+q[1].toFixed(1)).join("")+'" fill="none" stroke="'+c+'" stroke-width="'+w+'" stroke-linejoin="round"/>'+
      (d.length?'<circle cx="'+d[d.length-1][0]+'" cy="'+d[d.length-1][1]+'" r="4" fill="'+c+'"/>':"");};
  const step=[50,100,200,250,500,1000,2000,2500,5000,10000].find(v=>v>=(hi-lo)/5)||20000;
  lo=Math.floor(lo/step)*step;hi=Math.ceil(hi/step)*step;
  let g="";for(let t=lo;t<=hi+1e-9;t+=step){g+='<line x1="'+L+'" x2="'+W+'" y1="'+y(t)+'" y2="'+y(t)+'" stroke="'+(t===0?"rgba(60,50,30,.35)":"rgba(60,50,30,.10)")+'"'+(t===0?' stroke-dasharray="4 4"':'')+'/><text x="'+(L-8)+'" y="'+(y(t)+4)+'" fill="#7a7d83" font-size="12" text-anchor="end">'+t.toLocaleString("zh-TW")+'</text>';}
  const m=pts.length-1,lab=[...new Set([0,Math.round(m/2),m])].map(i=>'<text x="'+x(i)+'" y="'+(H-6)+'" fill="#7a7d83" font-size="12" text-anchor="middle">'+pts[i].d.slice(5).replace("-","/")+(pts[i].t?" "+pts[i].t:"")+'</text>').join("");
  document.getElementById("chart").innerHTML='<svg viewBox="0 0 '+W+' '+H+'">'+g+lab+line("e",C2,2)+line("p",C1,3.5)+'</svg>';drawPct(pts,C1,C2);
}
const $=id=>document.getElementById(id),md=d=>+d.slice(5,7)+"/"+ +d.slice(8,10),num=n=>Math.round(n).toLocaleString("zh-TW");
const put=(id,v,f)=>{$(id).innerHTML=f(v);$(id).className=cls(v);};
function show({holdings:H,etf,snapshots:S,rules:R,start,end}){
  const waiting=!S.length;
  $("picks").hidden=!waiting;$("charts").hidden=waiting;
  if(waiting){
    for(const id of["p","e","a"])put(id,null,money);for(const id of["pp","ep"])put(id,null,pct);
    $("status").textContent="尚未進場｜"+md(start)+" 開盤後以當時報價買進";
    $("picks").innerHTML="<b>這次選的 5 檔</b><ul>"+H.map(h=>"<li>"+h.name+"（"+h.code+"）</li>").join("")+"</ul>";
    $("note").textContent="每檔約 1 萬元零股，0050 用 5 萬元同時買進當對照，"+md(end)+" 驗收。模擬實驗，不構成投資建議。";
    return;
  }
  const pts=S.map(s=>{const a=acct(H.map(h=>[h,s.prices[h.code]??h.buy,R.TAX]),R),e=acct([[etf,s.etf,R.ETF_TAX]],R);
    return{d:s.date,t:s.time,p:a.pnl,pc:a.cost,e:e.pnl,ec:e.cost};});
  const L=pts[pts.length-1],F=S[0];
  $("status").textContent="最後更新 "+L.d+" "+L.t+"｜共 "+S.length+" 筆紀錄｜每 30 分鐘更新一次紀錄";
  put("p",L.p,money);put("pp",L.p/L.pc,pct);put("e",L.e,money);put("ep",L.e/L.ec,pct);put("a",L.p-L.e,money);
  $("note").textContent="AI 五檔："+H.map(h=>h.name+" "+h.buy+" 元×"+h.shares+" 股").join("、")+"，各約 1 萬元零股，於 "+F.date.replaceAll("-","/")+" "+F.time+" 進場，總成本 "+num(L.pc)+" 元。0050 帳戶：同一時間用 5 萬元以 "+etf.buy+" 元買 "+etf.shares+" 股，總成本 "+num(L.ec)+" 元。損益＝現在全部賣出、扣掉買賣手續費 0.1425% 與證交稅（個股 0.3%、0050 0.1%）後實拿的錢 − 總成本。每個交易日 09:05 記開盤、之後 09:30–13:30 每 30 分鐘記錄一次，至 "+end.replaceAll("-","/")+" 驗收。模擬實驗，不構成投資建議。";
  draw(pts);
}
let current;
function select(r){
  current=r;
  document.querySelectorAll(".rounds button").forEach(b=>b.setAttribute("aria-selected",b.dataset.r===r));
  document.querySelectorAll(".drawer section").forEach(x=>{x.hidden=x.dataset.round!==r;});
  history.replaceState(null,"",r==="1"?"/":"/#"+r);
  fetch("/api/data?r="+r).then(x=>x.json()).then(d=>{if(current===r)show(d);})
    .catch(e=>{if(current===r)$("status").textContent="載入失敗："+e.message;});
}
document.querySelectorAll(".rounds button").forEach(b=>b.addEventListener("click",()=>select(b.dataset.r)));
select([...document.querySelectorAll(".rounds button")].find(b=>"#"+b.dataset.r===location.hash)?.dataset.r||"1");
</script><canvas id="water" aria-hidden="true"></canvas>
<script>
{const reduce=matchMedia("(prefers-reduced-motion: reduce)").matches;
const cv=document.getElementById("water"),cx=cv.getContext("2d"),off=document.createElement("canvas"),ox=off.getContext("2d");
const S=3;let W=0,H=0,gw=0,gh=0,a=null,b=null,img=null,run=false,quiet=0;
const cards=[...document.querySelectorAll(".glass")];
function size(){W=innerWidth;H=innerHeight;cv.width=W;cv.height=H;gw=Math.ceil(W/S)+2;gh=Math.ceil(H/S)+2;
  a=new Float32Array(gw*gh);b=new Float32Array(gw*gh);off.width=gw;off.height=gh;img=ox.createImageData(gw,gh);}
size();addEventListener("resize",size);
function drop(px,py,r,f){const gx=Math.round(px/S)+1,gy=Math.round(py/S)+1;
  for(let y=-r;y<=r;y++)for(let x=-r;x<=r;x++){const d=Math.hypot(x,y);if(d>r)continue;const i=(gy+y)*gw+gx+x;if(i>0&&i<a.length)a[i]+=f*(Math.cos(d/r*Math.PI)+1)/2;}
  if(!run){run=true;quiet=0;requestAnimationFrame(tick);}}
function step(){let e=0;for(let y=1;y<gh-1;y++){const o=y*gw;for(let x=1;x<gw-1;x++){const i=o+x;
  let v=(a[i-1]+a[i+1]+a[i-gw]+a[i+gw])*0.5-b[i];v*=0.978;b[i]=v;e+=v<0?-v:v;}}const t=a;a=b;b=t;return e;}
function render(){const d=img.data;for(let y=1;y<gh-1;y++){const o=y*gw;for(let x=1;x<gw-1;x++){const i=o+x,p=i*4;
  const nx=a[i-1]-a[i+1],ny=a[i-gw]-a[i+gw],s=nx*0.55+ny*0.85,h=a[i];
  if(s>0){const k=Math.min(1,s*0.11);d[p]=255;d[p+1]=255;d[p+2]=255;d[p+3]=k*k*210+k*30;}
  else{const k=Math.min(1,-s*0.09);d[p]=60;d[p+1]=95;d[p+2]=140;d[p+3]=k*k*45;}
  if(h>6&&d[p+3]<25){d[p]=225;d[p+1]=234;d[p+2]=248;d[p+3]=Math.min(30,h*1.5);}}}
  ox.putImageData(img,0,0);cx.clearRect(0,0,W,H);cx.save();cx.beginPath();
  for(const c of cards){const r=c.getBoundingClientRect();if(r.bottom<0||r.top>H)continue;cx.roundRect(r.left,r.top,r.width,r.height,parseFloat(getComputedStyle(c).borderRadius)||22);}
  cx.clip();cx.imageSmoothingEnabled=true;cx.filter="blur(3px)";cx.drawImage(off,-S,-S,gw*S,gh*S);cx.filter="none";cx.restore();}
function tick(){const e=step();render();if(e<gw*gh*0.002){if(++quiet>20){run=false;a.fill(0);b.fill(0);cx.clearRect(0,0,W,H);return;}}else quiet=0;requestAnimationFrame(tick);}
for(const g of cards){let lx=-1,ly=-1;
  g.addEventListener("pointermove",ev=>{const r=g.getBoundingClientRect();g.style.setProperty("--mx",ev.clientX-r.left+"px");g.style.setProperty("--my",ev.clientY-r.top+"px");
    if(reduce)return;const dist=lx<0?0:Math.hypot(ev.clientX-lx,ev.clientY-ly);lx=ev.clientX;ly=ev.clientY;
    if(dist>3)drop(ev.clientX,ev.clientY,7,Math.min(12,2.5+dist*0.35));});
  g.addEventListener("pointerleave",()=>{lx=-1;});
  g.addEventListener("pointerdown",ev=>{if(!reduce)drop(ev.clientX,ev.clientY,11,40);});}
}
</script><script>
{const body=document.body,tab=document.getElementById("tab"),dr=document.getElementById("drawer");
const set=o=>{body.classList.toggle("open",o);tab.setAttribute("aria-expanded",o);dr.setAttribute("aria-hidden",!o);if(o)document.getElementById("dclose").focus();else tab.focus();};
tab.addEventListener("click",()=>set(true));document.getElementById("dclose").addEventListener("click",()=>set(false));
document.getElementById("scrim").addEventListener("click",()=>set(false));
addEventListener("keydown",e=>{if(e.key==="Escape"&&body.classList.contains("open"))set(false);});}
</script></body></html>`;
