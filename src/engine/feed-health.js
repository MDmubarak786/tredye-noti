'use strict';

/**
 * Feed health: how old a stock's last trade is, and when that is worth flagging.
 *
 * Measured from the 1-minute tape (11 and 14 Dec 2026, 218 F&O stocks): a whole minute with no
 * trade is rare (about 0.3% of stock-minutes) and only 3–4 stocks a day ever go 2 minutes without
 * one (SHREECEM's longest gap was 7 minutes). So no trade for more than 2 minutes is unusual
 * enough to flag, without flagging the market's normal pauses.
 */

const QUIET_SEC = 120;
const IST_MS = 5.5 * 3600 * 1000;
const OPEN_MIN = 9 * 60 + 15;

/** 09:15 IST of the IST day containing `ms`, in epoch ms. */
function sessionOpenMs(ms) {
  const d = new Date(ms + IST_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - IST_MS + OPEN_MIN * 60000;
}

/**
 * Seconds since the stock last traded, counted from no earlier than today's 09:15, so the
 * previous day's last trade never reads as a gap at the open. Null while the market is closed or
 * when the time is unknown.
 */
function tradeAgeSec(lastTradeMs, nowMs, marketOpen) {
  if (!marketOpen) return null;
  const lt = Number(lastTradeMs);
  if (!(lt > 0) || !(nowMs > 0)) return null;
  const from = Math.max(lt, sessionOpenMs(nowMs));
  return Math.max(0, Math.round((nowMs - from) / 1000));
}

module.exports = { QUIET_SEC, sessionOpenMs, tradeAgeSec };
