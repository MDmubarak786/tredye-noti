'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { RateGate, classifyToolCall, isRateLimitText, BACKOFF_STEPS_MS } = require('../src/zerodha/rate-gate');
const { ZerodhaMcpClient } = require('../src/zerodha/mcp-client');
const { unwrapMcpToolResult } = require('../src/zerodha/mcp-transport');

/**
 * A gate on a fake clock: sleep() moves the clock to the end of the wait instead of waiting, and
 * logs when each slot starts (the gate sleeps from now() to the slot, so now + ms is the slot).
 */
function fakeClockGate(gapsMs) {
  const clock = { t: 1_000_000, slots: [] };
  const gate = new RateGate({
    gapsMs,
    now: () => clock.t,
    sleep: async ms => {
      const slot = clock.t + ms;
      clock.slots.push(slot);
      clock.t = Math.max(clock.t, slot);
    },
  });
  return { gate, clock };
}

test('classifyToolCall maps Kite MCP calls to the limit they count against', () => {
  assert.equal(classifyToolCall(['market'], { mode: 'historical' }), 'historical');
  assert.equal(classifyToolCall(['market'], { mode: 'quote', instruments: [] }), 'quote');
  assert.equal(classifyToolCall(['market'], { mode: 'ltp' }), 'quote');
  assert.equal(classifyToolCall(['market'], { mode: 'search' }), 'other');
  assert.equal(classifyToolCall(['get_historical_data', 'historical_data'], () => ({})), 'historical');
  assert.equal(classifyToolCall(['get_quotes', 'get_quote'], () => ({})), 'quote');
  assert.equal(classifyToolCall(['get_profile'], {}), 'other');
  assert.equal(classifyToolCall(['session'], { mode: 'profile' }), 'other');
});

test('RateGate spaces one kind of request, whichever loop asks, without holding up other kinds', async () => {
  const { gate, clock } = fakeClockGate({ quote: 1100, historical: 400, other: 120 });
  const start = clock.t;
  // three loops asking at once, as the tape backfill, chart candles and futures OI do
  await Promise.all(
    [0, 1, 2].map(async () => {
      for (let i = 0; i < 4; i++) assert.equal(await gate.acquire('historical'), true);
    })
  );
  // the first request goes at once, the other 11 wait for their slots
  const hist = [start, ...clock.slots].map(t => t - start).sort((a, b) => a - b);
  assert.equal(hist.length, 12);
  for (let i = 1; i < hist.length; i++) assert.ok(hist[i] - hist[i - 1] >= 400, `gap ${i}: ${hist}`);
  // never more than 3 historical requests in any one second (Kite's limit)
  for (const t of hist) assert.ok(hist.filter(u => u >= t && u < t + 1000).length <= 3);

  // the quote lane has its own slots: no wait behind the 12 queued historical requests
  const before = clock.t;
  assert.equal(await gate.acquire('quote'), true);
  assert.equal(clock.t, before);
});

test('RateGate backs off on 429: Retry-After first, else growing steps, reset by a success', async () => {
  const { gate, clock } = fakeClockGate();
  const t0 = clock.t;

  assert.equal(gate.rateLimited('historical'), t0 + BACKOFF_STEPS_MS[0]);
  assert.equal(gate.blockedUntil('historical'), t0 + BACKOFF_STEPS_MS[0]);
  assert.equal(gate.blockedUntil('quote'), 0, 'a historical 429 does not pause quotes');
  assert.equal(gate.latestBlock(), t0 + BACKOFF_STEPS_MS[0]);
  assert.equal(await gate.acquire('historical'), false, 'a paused kind refuses instead of queueing');
  assert.equal(await gate.acquire('quote'), true);

  assert.equal(gate.rateLimited('historical'), t0 + BACKOFF_STEPS_MS[1]);
  for (let i = 0; i < 10; i++) gate.rateLimited('historical');
  assert.equal(gate.blockedUntil('historical'), t0 + BACKOFF_STEPS_MS.at(-1), 'capped at the last step');

  clock.t = t0 + BACKOFF_STEPS_MS.at(-1) + 1;
  assert.equal(gate.blockedUntil('historical'), 0);
  assert.equal(await gate.acquire('historical'), true);
  gate.succeeded('historical');
  const t1 = clock.t;
  assert.equal(gate.rateLimited('historical'), t1 + BACKOFF_STEPS_MS[0], 'steps restart after a success');

  assert.equal(gate.rateLimited('quote', 7), t1 + 7000, 'Retry-After wins over the steps');
});

test('RateGate: a request waiting for its slot gives up if its kind gets paused meanwhile', async () => {
  const { gate, clock } = fakeClockGate({ historical: 400 });
  assert.equal(await gate.acquire('historical'), true);
  const waiting = gate.acquire('historical'); // slot at +400 ms
  gate.rateLimited('historical'); // another loop's call hit 429 at +0
  assert.equal(await waiting, false);
  assert.ok(clock.t >= 1_000_000);
});

test('isRateLimitText and unwrapMcpToolResult: Kite 429 inside an MCP tool error', () => {
  assert.equal(isRateLimitText('Too many requests'), true);
  assert.equal(isRateLimitText('TokenException: rate limit exceeded'), true);
  assert.equal(isRateLimitText('HTTP 429'), true);
  assert.equal(isRateLimitText('Invalid instrument'), false);
  assert.throws(
    () => unwrapMcpToolResult({ isError: true, content: [{ type: 'text', text: 'Too many requests' }] }, 'market'),
    err => err.mcpError === true && /too many/i.test(err.message)
  );
});

function makeClient(transport, rateGaps) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zerodha-rate-'));
  return new ZerodhaMcpClient({
    accessToken: 'test-token',
    transport,
    rateGaps,
    tokenFile: path.join(tmpDir, 'token.json'),
    instrumentsFile: path.join(tmpDir, 'instruments.json'),
  });
}

test('ZerodhaMcpClient: concurrent historical calls are spaced, and a Kite 429 pauses only historical', async () => {
  const calls = [];
  let refuseHistorical = false;
  const transport = {
    sessionId: '',
    async ensureInitialized() {},
    getToolNames: () => ['market'],
    async callTool(_names, args) {
      calls.push({ mode: args.mode, at: Date.now() });
      if (args.mode === 'historical' && refuseHistorical) {
        const err = new Error('Too many requests');
        err.mcpError = true;
        throw err;
      }
      return args.mode === 'quote' ? { data: {} } : [];
    },
  };
  const client = makeClient(transport, { historical: 60, quote: 30, other: 5 });

  // two loops fetching candles at once
  await Promise.all(
    [0, 1].map(async () => {
      for (let i = 0; i < 3; i++) await client._callTool(['market'], { mode: 'historical' });
    })
  );
  const hist = calls.filter(c => c.mode === 'historical').map(c => c.at);
  assert.equal(hist.length, 6);
  for (let i = 1; i < hist.length; i++) assert.ok(hist[i] - hist[i - 1] >= 55, `spacing ${hist}`);

  refuseHistorical = true;
  await assert.rejects(client._callTool(['market'], { mode: 'historical' }), err => err.status === 429);
  assert.ok(client.rateGate.blockedUntil('historical') > Date.now());
  assert.equal(client.getStatus().rateLimitedUntil.quote, null);
  assert.ok(client.getStatus().rateLimitedUntil.historical > Date.now());
  assert.ok(client.rateLimitedUntil > Date.now());

  // while historical is paused, the next one is refused at once without reaching Kite
  const sent = calls.length;
  await assert.rejects(client._callTool(['market'], { mode: 'historical' }), err => err.backoff === true);
  assert.equal(calls.length, sent);

  // prices keep flowing
  const quotes = await client._fetchQuotesMap(['NSE:INFY']);
  assert.deepEqual(quotes, {});
  assert.equal(calls.at(-1).mode, 'quote');
  assert.equal(client.lastError, null);
});

test('ZerodhaMcpClient: quote batches over 400 instruments stay one second apart via the gate', async () => {
  const at = [];
  const transport = {
    sessionId: '',
    async ensureInitialized() {},
    getToolNames: () => ['market'],
    async callTool(_names, args) {
      at.push(Date.now());
      return { data: Object.fromEntries(args.instruments.map(k => [k, {}])) };
    },
  };
  const client = makeClient(transport, { quote: 80 });
  const keys = Array.from({ length: 900 }, (_, i) => `NSE:S${i}`);
  const merged = await client._fetchQuotesMap(keys);
  assert.equal(Object.keys(merged).length, 900);
  assert.equal(at.length, 3);
  assert.ok(at[1] - at[0] >= 75 && at[2] - at[1] >= 75, `quote spacing ${at}`);
});
