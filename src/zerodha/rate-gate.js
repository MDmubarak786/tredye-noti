'use strict';

/**
 * One gate for every request this app sends to the Kite MCP server.
 *
 * Kite Connect limits each user per second and per kind of request: quotes 1/s, historical
 * candles 3/s, everything else 10/s. A burst inside one second trips the limit (HTTP 429) even
 * when the average is under it. The app has several loops that call Kite on their own timers
 * (quote poll, 1-minute tape backfill, chart candles, futures OI history). Each one was paced, but
 * together they sent ~5-6 historical requests a second and kept running into 429s.
 *
 * So every call takes a slot from its kind's lane here first. Slots in a lane are spaced at least
 * `gapsMs[kind]` apart, whichever loop asks; lanes do not wait on each other, so a backfill never
 * holds up prices. A 429 pauses only its own lane: for Retry-After when Kite sends one, else
 * 5 s, 15 s, 30 s, 60 s, then 2 min while 429s keep coming. The first success resets the steps.
 */

// Under Kite's 1/s, 3/s and 10/s, with room for clock skew between this machine and Kite's
const DEFAULT_GAPS_MS = Object.freeze({ quote: 1100, historical: 400, other: 120 });
const BACKOFF_STEPS_MS = Object.freeze([5000, 15000, 30000, 60000, 120000]);

/** Which Kite limit a tool call counts against: 'quote', 'historical' or 'other'. */
function classifyToolCall(candidates, args) {
  const mode = args && typeof args === 'object' ? String(args.mode || '').toLowerCase() : '';
  if (mode) {
    if (mode === 'historical') return 'historical';
    if (mode === 'quote' || mode === 'ltp' || mode === 'ohlc') return 'quote';
    return 'other';
  }
  const names = []
    .concat(candidates || [])
    .join(' ')
    .toLowerCase();
  if (names.includes('historical')) return 'historical';
  if (/quote|ltp|ohlc/.test(names)) return 'quote';
  return 'other';
}

class RateGate {
  constructor({ gapsMs = {}, now = () => Date.now(), sleep } = {}) {
    this.gapsMs = { ...DEFAULT_GAPS_MS, ...gapsMs };
    this.now = now;
    this.sleep = sleep || (ms => new Promise(r => setTimeout(r, ms)));
    this.lanes = new Map();
  }

  _lane(kind) {
    const k = this.gapsMs[kind] !== undefined ? kind : 'other';
    let lane = this.lanes.get(k);
    if (!lane) {
      lane = { gap: this.gapsMs[k], nextAt: 0, blockedUntil: 0, strikes: 0 };
      this.lanes.set(k, lane);
    }
    return lane;
  }

  /** When this kind's 429 pause ends (0 when it is not paused). */
  blockedUntil(kind) {
    const until = this._lane(kind).blockedUntil;
    return until > this.now() ? until : 0;
  }

  /** The latest pause over all kinds (0 when none is paused). */
  latestBlock() {
    let until = 0;
    for (const kind of this.lanes.keys()) until = Math.max(until, this.blockedUntil(kind));
    return until;
  }

  /**
   * Waits for this kind's next free slot. Returns false, without taking a slot, when the kind is
   * paused after a 429 (now, or by the time its slot comes), so the caller can give up instead of
   * queueing behind the pause.
   */
  async acquire(kind) {
    const lane = this._lane(kind);
    const t = this.now();
    if (lane.blockedUntil > t) return false;
    const start = Math.max(t, lane.nextAt);
    lane.nextAt = start + lane.gap;
    if (start > t) await this.sleep(start - t);
    return !(lane.blockedUntil > this.now());
  }

  /** A 429 for this kind: pause its lane (Retry-After, else the next backoff step). */
  rateLimited(kind, retryAfterSec) {
    const lane = this._lane(kind);
    lane.strikes += 1;
    const retryMs = Number(retryAfterSec) > 0 ? Number(retryAfterSec) * 1000 : 0;
    const stepMs = BACKOFF_STEPS_MS[Math.min(lane.strikes, BACKOFF_STEPS_MS.length) - 1];
    const until = this.now() + (retryMs || stepMs);
    lane.blockedUntil = Math.max(lane.blockedUntil, until);
    lane.nextAt = Math.max(lane.nextAt, lane.blockedUntil);
    return lane.blockedUntil;
  }

  succeeded(kind) {
    this._lane(kind).strikes = 0;
  }
}

/** A tool result whose text says Kite refused it for rate (Kite's own 429 inside the MCP reply). */
function isRateLimitText(text) {
  return /too many requests|rate limit|\b429\b/i.test(String(text || ''));
}

module.exports = { RateGate, classifyToolCall, isRateLimitText, DEFAULT_GAPS_MS, BACKOFF_STEPS_MS };
