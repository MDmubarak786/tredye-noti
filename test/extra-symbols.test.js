'use strict';

// The extraSymbols rule: NSE cash-market stocks with no futures (e.g. INDRAMEDCO) tracked next to
// the F&O list, for Upstox and Zerodha alike.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TredyeFlowService, MAX_EXTRA_SYMBOLS, cleanExtraSymbols } = require('../src/service/flow-service');
const { createSampleDataset } = require('../data/sample-fixture');

const notSignedIn = () => Object.assign(new Error('Not signed in to Tredye (HTTP 401).'), { status: 401 });

// no network: Tredye answers with `tredye()`; the broker (Upstox) lists futures for `futures`, has
// NSE equities for those plus `cashOnly`, and quotes every stock at 100 (VWAP 101, 200,000 shares)
function makeService(t, { tredye, futures = ['RELIANCE', 'TCS'], cashOnly = ['INDRAMEDCO'], extraSymbols = [] } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-extra-'));
  const svc = new TredyeFlowService({
    dryRun: true,
    dbPath: path.join(tmp, 'flow.db'),
    envPath: path.join(tmp, 'none.env'),
    marketProvider: 'upstox',
    upstox: { tokenFile: path.join(tmp, 'up-token.json'), instrumentsFile: path.join(tmp, 'up-instr.json') },
  });
  t.after(() => {
    svc.store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  svc.config = { ...svc.config, extraSymbols, watchlist: [], sectors: [], ignoreSymbols: [] };
  svc.client.hasCredentials = () => true;
  svc.client.fetchOrderFlow = async () => tredye();
  svc.client.fetchOrderFlowShard = async () => null;
  const seeded = [];
  svc.seedLivePaths = async syms => {
    seeded.push(...syms);
  };
  svc.seedFuturesOi = async () => {};
  const up = svc.upstox;
  const quoted = [];
  up.isConnected = () => true;
  up.ensureInstruments = async () => {};
  up.futuresBySymbol = new Map(futures.map(s => [s, []]));
  up.instrumentBySymbol = new Map(
    [...futures, ...cashOnly].map(s => [s, { sym: s, key: `NSE_EQ|${s}`, name: `${s} LTD`, exchangeToken: '1' }])
  );
  up.getInstrumentKey = sym => up.instrumentBySymbol.get(sym)?.key || null;
  up.fetchQuotes = async syms => {
    quoted.push(syms);
    return Object.fromEntries(syms.map(s => [s, { ltp: 100, prev: 99, vwap: 101, volume: 200000 }]));
  };
  up.fetchOneDayCandlesBatch = async () => new Map();
  return { svc, seeded, quoted };
}

test('a cash-only stock in extraSymbols joins the broker F&O list: named, priced, taped, no OI', async t => {
  const { svc, seeded, quoted } = makeService(t, {
    tredye: async () => {
      throw notSignedIn();
    },
    extraSymbols: ['INDRAMEDCO', 'RELIANCE', 'NOSUCHCO'],
  });
  await svc.runPollCycle();

  assert.deepStrictEqual([...svc.state.stocksBySymbol.keys()], ['RELIANCE', 'TCS', 'INDRAMEDCO']);
  const ind = svc.state.stocksBySymbol.get('INDRAMEDCO');
  assert.strictEqual(ind.name, 'INDRAMEDCO LTD', "the broker's instrument name");
  assert.strictEqual(ind.sector, 'Other');
  assert.strictEqual(ind.extra, true);
  assert.strictEqual(ind.listSrc, 'BROKER');
  assert.strictEqual(ind.ltp, 100, 'priced by the broker quote');
  assert.strictEqual(ind.tv, 2, 'turnover from volume × VWAP, like a broker-listed stock');
  assert.ok(quoted[0].includes('INDRAMEDCO'));
  assert.ok(seeded.includes('INDRAMEDCO'), '1-minute tape backfill includes it');

  // no futures: OI stays empty and the build-up is inferred, as for IREDA / IEX
  assert.strictEqual(ind.doi ?? null, null);
  assert.strictEqual(ind.oi_src ?? null, null);
  const card = svc.state.allRanked.find(c => c.symbol === 'INDRAMEDCO');
  assert.ok(card, 'ranked with the rest');
  assert.strictEqual(card.oiSrc, null);

  const st = svc.getPublicState();
  assert.deepStrictEqual(st.extraUniverse, { listed: ['INDRAMEDCO'], missing: ['NOSUCHCO'], already: ['RELIANCE'], max: 30 });
  assert.match(st.universeNote, /^All 2 F&O stocks from Upstox: .* Plus 1 cash-market stock without futures \(Settings → Extra stocks\): no OI, build-up inferred\.$/);
  assert.strictEqual(svc.state.orderflowMeta.totalStocks, 3);

  // the next poll keeps its object (live ticks carry over) and does not repeat the note
  ind.ltt = 1797300000000;
  await svc.runPollCycle();
  assert.strictEqual(svc.state.stocksBySymbol.get('INDRAMEDCO'), ind);
  assert.strictEqual(ind.ltt, 1797300000000);
  assert.strictEqual(svc.getPublicState().universeNote.match(/Plus \d+ cash-market/g).length, 1);
});

test('extras follow a live Tredye list too, and leave it when taken out of the rule, even on a kept list', async t => {
  const sample = createSampleDataset();
  let fail = false;
  const { svc } = makeService(t, {
    tredye: async () => {
      if (fail) throw new Error('HTTP 502 fetching orderflow.json');
      return { ...sample.orderflow, asof: Math.floor(Date.now() / 1000) };
    },
    extraSymbols: ['INDRAMEDCO'],
  });
  await svc.runPollCycle();
  assert.strictEqual(svc.state.universeSource, 'TREDYE');
  assert.strictEqual(svc.state.stocksBySymbol.size, sample.orderflow.stocks.length + 1);
  assert.ok(svc.state.stocksBySymbol.get('INDRAMEDCO').extra);
  assert.match(svc.state.universeNote, /^Plus 1 cash-market stock/);

  // Tredye fails: the current list is kept, but a stock removed from the rule still goes
  fail = true;
  svc.updateConfig({ extraSymbols: [] });
  await svc.runPollCycle();
  assert.strictEqual(svc.state.universeSource, 'TREDYE');
  assert.strictEqual(svc.state.stocksBySymbol.has('INDRAMEDCO'), false);
  assert.strictEqual(svc.state.stocksBySymbol.size, sample.orderflow.stocks.length);
  assert.strictEqual(svc.state.universeNote, null);
  assert.deepStrictEqual(svc.getPublicState().extraUniverse.listed, []);
});

test('no extras on the demo sample, nor without a connected broker to price them', async t => {
  const { svc } = makeService(t, {
    tredye: async () => {
      throw notSignedIn();
    },
    extraSymbols: ['INDRAMEDCO'],
  });
  await svc.runPollCycle({ forceDemo: true });
  assert.strictEqual(svc.state.stocksBySymbol.has('INDRAMEDCO'), false);

  svc.upstox.isConnected = () => false;
  await svc.runPollCycle();
  assert.strictEqual(svc.state.universeSource, 'SAMPLE');
  assert.strictEqual(svc.state.stocksBySymbol.has('INDRAMEDCO'), false);
});

test('a changed extras list re-subscribes the live feed; an unchanged one does not', async t => {
  const { svc } = makeService(t, {
    tredye: async () => {
      throw notSignedIn();
    },
  });
  const subs = [];
  svc.dryRun = false;
  svc.saveLivePaths = () => {};
  svc.ensureUpstoxWebSocket = async syms => {
    subs.push(syms);
    svc.upstox.wsConnected = true;
  };
  await svc.runPollCycle();
  assert.strictEqual(subs.length, 1, 'first poll opens the feed');
  await svc.runPollCycle();
  assert.strictEqual(subs.length, 1, 'feed already open with the same stocks');
  svc.updateConfig({ extraSymbols: ['INDRAMEDCO'] });
  await svc.runPollCycle();
  assert.strictEqual(subs.length, 2);
  assert.ok(subs[1].includes('INDRAMEDCO'));
});

test('saving extraSymbols: cleaned, de-duplicated, capped at 30; watchlist untouched', async t => {
  const { svc } = makeService(t, { tredye: async () => null });
  const cfg = svc.updateConfig({ extraSymbols: [' indramedco', 'INDRAMEDCO', 'M&M', 'bajaj-auto', ''], watchlist: ['tcs'] });
  assert.deepStrictEqual(cfg.extraSymbols, ['INDRAMEDCO', 'M&M', 'BAJAJ-AUTO']);
  assert.deepStrictEqual(cfg.watchlist, ['TCS']);
  assert.strictEqual(MAX_EXTRA_SYMBOLS, 30);

  const tooMany = Array.from({ length: 31 }, (_, i) => `STOCK${i}`);
  assert.throws(() => svc.updateConfig({ extraSymbols: tooMany }), e => e.status === 400 && /at most 30 stocks \(31 given\)/.test(e.message));
  assert.throws(() => cleanExtraSymbols(['GOOD', 'not a symbol']), e => e.status === 400 && /NOT A SYMBOL/.test(e.message));
  assert.deepStrictEqual(svc.config.extraSymbols, ['INDRAMEDCO', 'M&M', 'BAJAJ-AUTO'], 'a refused save changes nothing');

  // a hand-edited config.json over the cap is cut to 30 when listing
  svc.config.extraSymbols = Array.from({ length: 40 }, (_, i) => `CASH${i}`);
  const broker = {
    instrumentBySymbol: new Map(svc.config.extraSymbols.map(s => [s, { sym: s, name: s }])),
    getInstrumentKey: s => `NSE:${s}`,
  };
  assert.strictEqual(svc.extraUniverse(broker, []).length, 30);
});

test('Zerodha: a cash-only NSE equity from the Kite instrument list is listed with its name', async t => {
  const { svc } = makeService(t, { tredye: async () => null, extraSymbols: ['INDRAMEDCO', 'NOSUCHCO'] });
  const z = svc.zerodhaMcp;
  z.instrumentBySymbol.clear();
  z.futuresBySymbol.clear();
  // a full NSE list (over 100 equities), INDRAMEDCO among them with no NFO future
  const rows = Array.from({ length: 120 }, (_, i) => ({ exchange: 'NSE', instrument_type: 'EQ', tradingsymbol: `FILL${i}`, instrument_token: 1000 + i, name: `FILL ${i}` }));
  rows.push({ exchange: 'NSE', instrument_type: 'EQ', tradingsymbol: 'INDRAMEDCO', instrument_token: 4242, name: 'INDRAPRASTHA MEDICAL CORP.' });
  z._ingestInstrumentRecords(rows);
  assert.strictEqual(z.activeFutures('INDRAMEDCO').length, 0);

  const out = svc.extraUniverse(z, []);
  assert.deepStrictEqual(out.map(s => [s.symbol, s.name, s.sector]), [['INDRAMEDCO', 'INDRAPRASTHA MEDICAL CORP.', 'Other']]);
  // Zerodha's key lookup always answers NSE:<sym>, so a full list is what rules NOSUCHCO out
  assert.strictEqual(z.getInstrumentKey('NOSUCHCO'), 'NSE:NOSUCHCO');
  assert.deepStrictEqual(svc.state.extraUniverse.missing, ['NOSUCHCO']);

  // MCP-only lookups (a partial list): the broker's key and quote decide instead
  z.instrumentBySymbol.clear();
  const partial = svc.extraUniverse(z, []);
  assert.deepStrictEqual(partial.map(s => [s.symbol, s.name]), [['INDRAMEDCO', 'INDRAMEDCO'], ['NOSUCHCO', 'NOSUCHCO']]);
});
