/**
 * signal.js v4 — OpenClaw Hourly Signal Engine
 *
 * Features:
 *  - Hourly signals, 9AM–5PM ET (skips 5PM daily break)
 *  - Position management: HOLD / EXIT / CLOSE_TP / CLOSE_SL
 *  - Auto win/loss tracking with W/R per asset
 *  - Simulated capital: $10,000 each for Gold and ETH separately
 *  - State + history persist in state.json
 */

const fs    = require('fs');
const path  = require('path');
const https = require('https');
const http  = require('http');

// ── CONFIG ────────────────────────────────────────────────────────────────────
const TAVILY_API_KEY   = process.env.TAVILY_API_KEY   || 'YOUR_TAVILY_KEY';
const TELEGRAM_TOKEN   = process.env.TELEGRAM_TOKEN   || 'YOUR_BOT_TOKEN';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || 'YOUR_CHAT_ID';
const OLLAMA_URL       = process.env.OLLAMA_URL        || 'http://127.0.0.1:11434';
const DATA_FILE        = path.join(__dirname, 'public', 'data.json');
const STATE_FILE       = path.join(__dirname, 'state.json');

const SESSION_START    = 9;   // 9AM ET
const SESSION_END      = 17;  // 5PM ET (daily break 5-6PM, skip evening)
const STARTING_CAPITAL = 10000; // $10k per asset
// ──────────────────────────────────────────────────────────────────────────────

// ── SESSION GATE ──────────────────────────────────────────────────────────────
function getNYTime() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
}

function isNYSession() {
  const ny  = getNYTime();
  const h   = ny.getHours();
  const wd  = ny.getDay() >= 1 && ny.getDay() <= 5;
  return wd && h >= SESSION_START && h < SESSION_END;
}

// ── STATE ─────────────────────────────────────────────────────────────────────
function defaultAssetState(asset) {
  return {
    active:    false,
    capital:   STARTING_CAPITAL,
    wins:      0,
    losses:    0,
    totalPnl:  0,
    history:   [],
    position:  null,
  };
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
      // Ensure both assets exist in state
      if (!s.XAUUSD) s.XAUUSD = defaultAssetState('XAUUSD');
      if (!s.ETH)    s.ETH    = defaultAssetState('ETH');
      return s;
    }
  } catch {}
  return {
    XAUUSD: defaultAssetState('XAUUSD'),
    ETH:    defaultAssetState('ETH'),
  };
}

function saveState(s) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), 'utf-8');
}

// ── HTTP ──────────────────────────────────────────────────────────────────────
function get(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    lib.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(d); } });
    }).on('error', reject);
  });
}

function post(url, body) {
  return new Promise((resolve, reject) => {
    const p   = new URL(url);
    const lib = p.protocol === 'https:' ? https : http;
    const pay = JSON.stringify(body);
    const req = lib.request({
      hostname: p.hostname,
      port:     p.port || (p.protocol === 'https:' ? 443 : 80),
      path:     p.pathname + p.search,
      method:   'POST',
      headers:  { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(pay) },
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(d); } });
    });
    req.on('error', reject);
    req.write(pay);
    req.end();
  });
}

// ── YAHOO FINANCE ─────────────────────────────────────────────────────────────
async function yahooPrice(symbol) {
  const data = await get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1h&range=1d`);
  const meta = data?.chart?.result?.[0]?.meta;
  const px   = meta?.regularMarketPrice ?? meta?.previousClose;
  if (!px) throw new Error(`No price for ${symbol}`);
  return parseFloat(px).toFixed(2);
}

// ── TAVILY ────────────────────────────────────────────────────────────────────
async function fetchNews() {
  try {
    const r = await post('https://api.tavily.com/search', {
      api_key: TAVILY_API_KEY,
      query:   'gold XAU futures market OR ethereum ETH USD price today',
      search_depth: 'basic', max_results: 3, include_answer: true,
    });
    return r.answer || r.results?.[0]?.content || 'No news.';
  } catch { return 'News unavailable.'; }
}

// ── OLLAMA ────────────────────────────────────────────────────────────────────
async function ollamaJSON(prompt, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await post(`${OLLAMA_URL}/api/generate`, {
        model:  'llama3.1:8b',
        stream: false,
        prompt,
        options: { temperature: 0.1 }, // low temp = more consistent JSON output
      });

      const raw = (res.response || '')
        .replace(/```json/gi, '')
        .replace(/```/g, '')
        .replace(/\/\/.*$/gm, '')   // strip JS-style comments
        .replace(/,\s*}/g, '}')     // fix trailing commas
        .replace(/,\s*]/g, ']')
        .trim();

      // Find the first complete JSON object
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) throw new Error(`No JSON object found in response`);

      // Try to fix unquoted keys before parsing
      const cleaned = match[0].replace(/([{,]\s*)(\w+)(\s*:)/g, '$1"$2"$3');
      return JSON.parse(cleaned);

    } catch (err) {
      console.log(`  [Ollama] Attempt ${attempt}/${retries} failed: ${err.message}`);
      if (attempt === retries) throw new Error(`Ollama failed after ${retries} attempts: ${err.message}`);
      await new Promise(r => setTimeout(r, 1000 * attempt)); // wait before retry
    }
  }
}

async function getEntrySignal(asset, fullName, price, news) {
  const isGold = asset === 'XAUUSD';
  return ollamaJSON(
`You are a professional trader. Should we enter a 1-hour trade on ${fullName}?

LIVE DATA:
- Asset: ${fullName} (${asset})
- Price: $${price} USD
- Session: New York, 1-hour timeframe
- Context: ${news}

RULES:
- BUY if clear bullish setup, SELL if clear bearish, WAIT if no edge
- TP: ${isGold ? '0.3-0.8%' : '0.5-1.5%'} from entry as actual price number
- SL: ${isGold ? '0.2-0.5%' : '0.3-0.8%'} from entry as actual price number
- Confidence 0-100: be honest — if unsure, use WAIT not low-confidence BUY
- Do NOT always say BUY. SELL and WAIT are valid signals.
- Reasoning: max 10 words, specific to ${fullName} price action

Return ONLY valid JSON (no markdown):
{"asset":"${asset}","price":"${price}","signal":"BUY or SELL or WAIT","confidence":"number","entry":"${price}","tp":"number","sl":"number","reasoning":"string","type":"entry"}`
  );
}

async function getManageSignal(asset, fullName, currentPrice, pos, news) {
  const dir    = pos.signal === 'BUY' ? 1 : -1;
  const pnlPct = ((currentPrice - pos.entry) / pos.entry * 100 * dir).toFixed(2);
  const tpHit  = pos.signal === 'BUY' ? currentPrice >= pos.tp : currentPrice <= pos.tp;
  const slHit  = pos.signal === 'BUY' ? currentPrice <= pos.sl : currentPrice >= pos.sl;

  // Auto-close on TP/SL
  if (tpHit) return { asset, price: String(currentPrice), signal: 'CLOSE_TP', confidence: '100', entry: String(pos.entry), tp: String(pos.tp), sl: String(pos.sl), pnl: pnlPct, reasoning: 'Take profit target reached', type: 'close', outcome: 'WIN' };
  if (slHit) return { asset, price: String(currentPrice), signal: 'CLOSE_SL', confidence: '100', entry: String(pos.entry), tp: String(pos.tp), sl: String(pos.sl), pnl: pnlPct, reasoning: 'Stop loss hit', type: 'close', outcome: 'LOSS' };

  const result = await ollamaJSON(
`You are managing an open ${pos.signal} trade on ${fullName}.

TRADE STATUS:
- Direction: ${pos.signal}
- Entry: $${pos.entry} | Current: $${currentPrice}
- TP: $${pos.tp} | SL: $${pos.sl}
- P&L so far: ${pnlPct}%
- Hours in trade: 1
- Context: ${news}

DECISION:
- HOLD if trade momentum is still in our favor
- EXIT if momentum gone or risk/reward deteriorated

Reasoning: max 10 words, specific to current price action.

Return ONLY valid JSON:
{"asset":"${asset}","price":"${String(currentPrice)}","signal":"HOLD or EXIT","confidence":"number","entry":"${String(pos.entry)}","tp":"${String(pos.tp)}","sl":"${String(pos.sl)}","reasoning":"string","type":"manage"}`
  );
  result.pnl = pnlPct;

  // Determine outcome for EXIT
  if (result.signal === 'EXIT') {
    result.outcome = parseFloat(pnlPct) >= 0 ? 'WIN' : 'LOSS';
  }
  return result;
}

// ── CAPITAL + HISTORY ─────────────────────────────────────────────────────────
function recordClose(assetState, result) {
  const pnlPct  = parseFloat(result.pnl);
  const pnlUSD  = (assetState.capital * pnlPct / 100);
  assetState.capital  += pnlUSD;
  assetState.totalPnl += pnlUSD;

  const isWin = result.outcome === 'WIN';
  if (isWin) assetState.wins++;
  else       assetState.losses++;

  const total = assetState.wins + assetState.losses;
  const wr    = total > 0 ? ((assetState.wins / total) * 100).toFixed(1) : '0.0';

  assetState.history.unshift({
    timestamp: new Date().toISOString(),
    signal:    assetState.position?.signal || '?',
    entry:     assetState.position?.entry  || 0,
    tp:        assetState.position?.tp     || 0,
    sl:        assetState.position?.sl     || 0,
    closePrice: parseFloat(result.price),
    closeReason: result.signal,
    pnlPct,
    pnlUSD:    parseFloat(pnlUSD.toFixed(2)),
    capital:   parseFloat(assetState.capital.toFixed(2)),
    outcome:   result.outcome,
    wr,
  });

  // Keep last 50 history entries
  if (assetState.history.length > 50) assetState.history = assetState.history.slice(0, 50);

  return { pnlUSD, wr, isWin };
}

// ── PROCESS ASSET ─────────────────────────────────────────────────────────────
async function processAsset(asset, fullName, symbol, price, news, state) {
  const as  = state[asset];
  const pos = as.position;

  if (pos && as.active) {
    console.log(`  [${asset}] Managing ${pos.signal} from $${pos.entry}...`);
    const result = await getManageSignal(asset, fullName, parseFloat(price), pos, news);

    if (['CLOSE_TP', 'CLOSE_SL', 'EXIT'].includes(result.signal)) {
      const { pnlUSD, wr, isWin } = recordClose(as, result);
      as.active   = false;
      as.position = null;
      console.log(`  [${asset}] CLOSED: ${result.signal} | P&L: ${result.pnl}% ($${pnlUSD.toFixed(2)}) | WR: ${wr}%`);
      return { ...result, capital: as.capital.toFixed(2), wr, wins: as.wins, losses: as.losses };
    }

    console.log(`  [${asset}] HOLD | P&L: ${result.pnl}%`);
    return { ...result, capital: as.capital.toFixed(2), wr: as.wins + as.losses > 0 ? ((as.wins/(as.wins+as.losses))*100).toFixed(1) : '0.0', wins: as.wins, losses: as.losses };
  }

  // New entry
  console.log(`  [${asset}] Scanning for entry...`);
  const result = await getEntrySignal(asset, fullName, price, news);

  if (result.signal === 'BUY' || result.signal === 'SELL') {
    as.active   = true;
    as.position = {
      signal:   result.signal,
      entry:    parseFloat(price),
      tp:       parseFloat(result.tp),
      sl:       parseFloat(result.sl),
      openedAt: new Date().toISOString(),
    };
    console.log(`  [${asset}] NEW ${result.signal} @ $${price} | TP: ${result.tp} | SL: ${result.sl} | ${result.confidence}%`);
  } else {
    as.active   = false;
    as.position = null;
    console.log(`  [${asset}] WAIT`);
  }

  const total = as.wins + as.losses;
  return { ...result, capital: as.capital.toFixed(2), wr: total > 0 ? ((as.wins/total)*100).toFixed(1) : '0.0', wins: as.wins, losses: as.losses };
}

// ── TELEGRAM ──────────────────────────────────────────────────────────────────
async function sendTelegram(signal, assetState) {
  const conf   = Math.min(100, Math.max(0, parseInt(signal.confidence) || 0));
  const bar    = '█'.repeat(Math.round(conf/10)) + '░'.repeat(10 - Math.round(conf/10));
  const arrows = { BUY:'🟢 LONG', SELL:'🔴 SHORT', WAIT:'⏸ WAIT', HOLD:'🔵 HOLD', EXIT:'🚪 EXIT', CLOSE_TP:'✅ TP HIT', CLOSE_SL:'❌ SL HIT' };
  const headers= { BUY:'📈 NEW ENTRY', SELL:'📉 NEW ENTRY', WAIT:'👀 NO SETUP', HOLD:'💼 MANAGING', EXIT:'🚪 EXITING', CLOSE_TP:'💰 PROFIT TAKEN', CLOSE_SL:'🛑 STOPPED OUT' };

  const arrow  = arrows[signal.signal]  || signal.signal;
  const header = headers[signal.signal] || 'SIGNAL';
  const total  = (assetState.wins || 0) + (assetState.losses || 0);
  const wr     = total > 0 ? ((assetState.wins / total) * 100).toFixed(1) : '0.0';
  const cap    = parseFloat(assetState.capital).toFixed(2);
  const pnlTotal = (assetState.capital - STARTING_CAPITAL).toFixed(2);
  const pnlSign  = parseFloat(pnlTotal) >= 0 ? '+' : '';

  const pnlLine = signal.pnl !== undefined
    ? `${parseFloat(signal.pnl) >= 0 ? '📈' : '📉'} Trade P&L: \`${parseFloat(signal.pnl) >= 0 ? '+' : ''}${signal.pnl}%\`\n`
    : '';

  const tpSlLine = !['WAIT','HOLD'].includes(signal.signal)
    ? `🎯 TP:  \`$${signal.tp}\`\n🛑 SL:  \`$${signal.sl}\`\n`
    : signal.signal === 'HOLD' ? `🎯 TP:  \`$${signal.tp}\`\n🛑 SL:  \`$${signal.sl}\`\n` : '';

  const confLine = signal.signal !== 'WAIT'
    ? `📊 \`${bar}\` ${conf}%\n` : '';

  const statsLine =
    `━━━━━━━━━━━━━━━━━━\n` +
    `💵 Capital:  \`$${cap}\`\n` +
    `📉 Total P&L: \`${pnlSign}$${pnlTotal}\`\n` +
    `🏆 W/R: \`${assetState.wins}W / ${assetState.losses}L (${wr}%)\``;

  const text =
    `🦞 *${header}: ${signal.asset}*\n` +
    `${arrow}\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `💰 Entry: \`$${signal.entry}\`\n` +
    tpSlLine + pnlLine +
    `━━━━━━━━━━━━━━━━━━\n` +
    confLine +
    `💬 _${signal.reasoning}_\n` +
    statsLine;

  await post(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
    chat_id: TELEGRAM_CHAT_ID, text, parse_mode: 'Markdown',
  });
}

// ── MAIN ──────────────────────────────────────────────────────────────────────
async function main() {
  const nyTime = getNYTime();
  console.log(`\n[${new Date().toISOString()}] 🦞 Signal Engine v4`);
  console.log(`  NY Time: ${nyTime.toLocaleString('en-US', { timeZone: 'America/New_York' })}`);

  if (!isNYSession()) {
    console.log('  Outside session (9AM-5PM ET weekdays). Skipping.\n');
    // Reset positions at end of day
    if (nyTime.getHours() >= SESSION_END) {
      const state = loadState();
      // Force-close any open positions at end of day
      for (const asset of ['XAUUSD', 'ETH']) {
        if (state[asset].active && state[asset].position) {
          console.log(`  [${asset}] End of day — force closing position`);
          state[asset].active   = false;
          state[asset].position = null;
        }
      }
      saveState(state);
    }
    process.exit(0);
  }

  console.log('  NY session active\n');

  try {
    const state = loadState();

    // 1. Prices
    console.log('  Fetching prices from Yahoo Finance...');
    const [goldPrice, ethPrice] = await Promise.all([
      yahooPrice('GC=F'),
      yahooPrice('ETH-USD'),
    ]);
    console.log(`  Gold: $${goldPrice}  |  ETH: $${ethPrice}`);

    // 2. News (1 Tavily call)
    console.log('  Fetching news from Tavily...');
    const news = await fetchNews();
    console.log(`  News: ${news.slice(0, 100)}...\n`);

    // 3. Process assets (non-fatal per asset)
    let goldResult, ethResult;

    try {
      goldResult = await processAsset('XAUUSD', 'Gold (XAU/USD)', 'GC=F', goldPrice, news, state);
    } catch (err) {
      console.error(`  [XAUUSD] Failed: ${err.message}`);
      goldResult = { asset: 'XAUUSD', price: goldPrice, signal: 'WAIT', confidence: '0', entry: goldPrice, tp: '0', sl: '0', reasoning: 'Analysis error — skipping', type: 'error' };
    }

    try {
      ethResult = await processAsset('ETH', 'Ethereum (ETH/USD)', 'ETH-USD', ethPrice, news, state);
    } catch (err) {
      console.error(`  [ETH] Failed: ${err.message}`);
      ethResult = { asset: 'ETH', price: ethPrice, signal: 'WAIT', confidence: '0', entry: ethPrice, tp: '0', sl: '0', reasoning: 'Analysis error — skipping', type: 'error' };
    }

    // 4. Save state
    saveState(state);

    // 5. Write data.json for dashboard
    const dashData = [
      {
        ...goldResult,
        price:   goldPrice,
        capital: state.XAUUSD.capital.toFixed(2),
        wins:    state.XAUUSD.wins,
        losses:  state.XAUUSD.losses,
        history: state.XAUUSD.history,
        totalPnl: (state.XAUUSD.capital - STARTING_CAPITAL).toFixed(2),
      },
      {
        ...ethResult,
        price:   ethPrice,
        capital: state.ETH.capital.toFixed(2),
        wins:    state.ETH.wins,
        losses:  state.ETH.losses,
        history: state.ETH.history,
        totalPnl: (state.ETH.capital - STARTING_CAPITAL).toFixed(2),
      },
    ];
    fs.writeFileSync(DATA_FILE, JSON.stringify(dashData, null, 2), 'utf-8');
    console.log('  data.json updated');

    // 6. Telegram (non-fatal)
    try { await sendTelegram({ ...goldResult, price: goldPrice }, state.XAUUSD); } catch (e) { console.error(`  TG Gold failed: ${e.message}`); }
    try { await sendTelegram({ ...ethResult,  price: ethPrice  }, state.ETH);    } catch (e) { console.error(`  TG ETH failed: ${e.message}`); }
    console.log('  Telegram sent\n  Done!\n');

  } catch (err) {
    console.error(`  Error: ${err.message}\n`);
    process.exit(1);
  }
}

main();
