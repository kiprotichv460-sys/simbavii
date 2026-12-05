export interface M5FireCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  activity: number;
}

export type M5FireBias = 'BUY' | 'SELL' | 'NEUTRAL';
export type M5FireSignal = 'BUY' | 'SELL' | 'NO TRADE / WAIT';
export type M5FireAssetGroup = 'Forex' | 'Gold' | 'Volatility' | null;

export interface M5FireSwing {
  time: number;
  price: number;
  kind: 'high' | 'low';
}

export interface M5FireZone {
  price: number;
  low: number;
  high: number;
  kind: 'support' | 'resistance';
  touches: number;
}

export interface M5FireImbalance {
  time: number;
  low: number;
  high: number;
  direction: 'bullish' | 'bearish';
  status: 'unmitigated' | 'pullback' | 'mitigated';
}

export interface M5FireLiquiditySweep {
  time: number;
  level: number;
  direction: 'BUY' | 'SELL';
}

export interface M5FireIndicators {
  movingAverage: string;
  movingAverageCross: string;
  macd: string;
  parabolicSar: string;
  aligned: boolean;
}

export interface M5FireChecklistItem {
  label: string;
  passed: boolean;
}

export interface M5FireTrendline {
  kind: 'support' | 'resistance';
  startTime: number;
  startPrice: number;
  endTime: number;
  endPrice: number;
}

export interface M5FireAnalysis {
  bias: M5FireBias;
  signal: M5FireSignal;
  confidence: number;
  summary: string;
  reason: string;
  context: string;
  score: number;
  riskReward: number | null;
  nextCandleEstimate: M5FireCandle;
  structure: string;
  swings: M5FireSwing[];
  zones: M5FireZone[];
  trendlines: M5FireTrendline[];
  imbalances: M5FireImbalance[];
  liquiditySweeps: M5FireLiquiditySweep[];
  patterns: string[];
  indicators: M5FireIndicators;
  checklist: M5FireChecklistItem[];
  session: string;
  levels: {
    entry: number;
    stopLoss: number | null;
    takeProfit: number | null;
  };
}

const LUNAR_MONTH_SECONDS = 29.530588853 * 24 * 60 * 60;
const KNOWN_NEW_MOON = Date.UTC(2024, 0, 11, 11, 57, 0) / 1000;

function average(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function ema(values: number[], period: number): number {
  if (!values.length) return 0;
  const smoothing = 2 / (period + 1);
  return values.slice(1).reduce(
    (previous, value) => previous + smoothing * (value - previous),
    values[0]
  );
}

function rsi(values: number[], period = 14): number {
  if (values.length < 2) return 50;
  const changes = values.slice(1).map((value, index) => value - values[index]);
  const recent = changes.slice(-period);
  const gains = average(recent.map((change) => Math.max(change, 0)));
  const losses = average(recent.map((change) => Math.max(-change, 0)));
  if (losses === 0) return gains === 0 ? 50 : 100;
  return 100 - 100 / (1 + gains / losses);
}

function atr(candles: M5FireCandle[], period = 14): number {
  const start = Math.max(0, candles.length - period);
  const ranges = candles.slice(start).map((candle, offset) => {
    const previous = candles[start + offset - 1];
    return previous
      ? Math.max(
          candle.high - candle.low,
          Math.abs(candle.high - previous.close),
          Math.abs(candle.low - previous.close)
        )
      : candle.high - candle.low;
  });
  return average(ranges);
}

interface Pivot {
  index: number;
  price: number;
  kind: 'high' | 'low';
}

function findPivots(candles: M5FireCandle[], span = 2): Pivot[] {
  const pivots: Pivot[] = [];
  for (let index = span; index < candles.length - span; index += 1) {
    const candle = candles[index];
    const left = candles.slice(index - span, index);
    const right = candles.slice(index + 1, index + span + 1);
    if (left.every((item) => candle.high >= item.high) && right.every((item) => candle.high > item.high)) {
      pivots.push({ index, price: candle.high, kind: 'high' });
    }
    if (left.every((item) => candle.low <= item.low) && right.every((item) => candle.low < item.low)) {
      pivots.push({ index, price: candle.low, kind: 'low' });
    }
  }
  return pivots;
}

function lunarPhase(epoch: number): string {
  const age = ((epoch - KNOWN_NEW_MOON) % LUNAR_MONTH_SECONDS + LUNAR_MONTH_SECONDS) %
    LUNAR_MONTH_SECONDS;
  const phase = age / LUNAR_MONTH_SECONDS;
  if (phase < 0.035 || phase > 0.965) return 'new moon';
  if (phase < 0.215) return 'waxing crescent';
  if (phase < 0.285) return 'first quarter';
  if (phase < 0.465) return 'waxing gibbous';
  if (phase < 0.535) return 'full moon';
  if (phase < 0.715) return 'waning gibbous';
  if (phase < 0.785) return 'last quarter';
  return 'waning crescent';
}

function candlePattern(candles: M5FireCandle[]): number {
  if (candles.length < 2) return 0;
  const previous = candles[candles.length - 2];
  const current = candles[candles.length - 1];
  const previousBull = previous.close > previous.open;
  const currentBull = current.close > current.open;
  const body = Math.abs(current.close - current.open);
  const lowerWick = Math.min(current.open, current.close) - current.low;
  const upperWick = current.high - Math.max(current.open, current.close);
  if (!previousBull && currentBull && current.open <= previous.close && current.close >= previous.open) return 1;
  if (previousBull && !currentBull && current.open >= previous.close && current.close <= previous.open) return -1;
  if (lowerWick > body * 2 && upperWick < body) return 0.5;
  if (upperWick > body * 2 && lowerWick < body) return -0.5;
  return 0;
}

function fibonacciScore(candles: M5FireCandle[], price: number): number {
  const recent = candles.slice(-60);
  if (recent.length < 5) return 0;
  const high = Math.max(...recent.map((candle) => candle.high));
  const low = Math.min(...recent.map((candle) => candle.low));
  const range = high - low;
  if (range <= 0) return 0;
  const levels = [0.382, 0.5, 0.618].map((ratio) => high - range * ratio);
  const nearest = levels.reduce((best, level) =>
    Math.abs(price - level) < Math.abs(price - best) ? level : best
  );
  const tolerance = range * 0.025;
  if (Math.abs(price - nearest) > tolerance) return 0;
  return price >= nearest ? 0.5 : -0.5;
}

function detectGap(candles: M5FireCandle[]): number {
  for (let index = candles.length - 1; index >= Math.max(2, candles.length - 12); index -= 1) {
    const first = candles[index - 2];
    const third = candles[index];
    if (first.high < third.low) return 1;
    if (first.low > third.high) return -1;
  }
  return 0;
}

function renkoDirection(closes: number[], brickSize: number): number {
  if (closes.length < 2 || brickSize <= 0) return 0;
  let bricks = 0;
  for (let index = 1; index < closes.length; index += 1) {
    const move = closes[index] - closes[index - 1];
    if (Math.abs(move) >= brickSize) bricks = Math.trunc(move / brickSize);
  }
  return Math.sign(bricks);
}

function classifyHarmonic(pivots: Pivot[]): number {
  if (pivots.length < 4) return 0;
  const last = pivots.slice(-4);
  const legs = [
    Math.abs(last[1].price - last[0].price),
    Math.abs(last[2].price - last[1].price),
    Math.abs(last[3].price - last[2].price),
  ];
  if (legs.some((leg) => leg === 0)) return 0;
  const retracement = legs[1] / legs[0];
  const extension = legs[2] / legs[1];
  const harmonicLike = retracement >= 0.35 && retracement <= 0.90 &&
    extension >= 0.85 && extension <= 1.75;
  return harmonicLike ? Math.sign(last[3].price - last[2].price) * -0.5 : 0;
}

function elliottWaveScore(pivots: Pivot[]): number {
  const wave = pivots.slice(-6);
  if (wave.length < 5) return 0;
  const direction = Math.sign(wave[wave.length - 1].price - wave[0].price);
  if (!direction) return 0;
  const advancingLegs = wave.slice(1).filter((pivot, index) =>
    Math.sign(pivot.price - wave[index].price) === direction
  ).length;
  return advancingLegs >= 3 ? direction * 0.4 : 0;
}

function supplyDemandScore(
  candles: M5FireCandle[],
  pivots: Pivot[],
  price: number,
  volatility: number
): number {
  if (volatility <= 0) return 0;
  const candidates = pivots.slice(-8);
  for (const pivot of candidates.reverse()) {
    const candle = candles[pivot.index];
    const body = Math.abs(candle.close - candle.open);
    if (pivot.kind === 'low') {
      const rejection = Math.min(candle.open, candle.close) - candle.low;
      if (rejection >= body && price >= pivot.price && price - pivot.price < volatility * 0.6) {
        return 0.4;
      }
    } else {
      const rejection = candle.high - Math.max(candle.open, candle.close);
      if (rejection >= body && price <= pivot.price && pivot.price - price < volatility * 0.6) {
        return -0.4;
      }
    }
  }
  return 0;
}

function structureDirection(pivots: Pivot[]): { score: number; label: string } {
  const highs = pivots.filter((pivot) => pivot.kind === 'high').slice(-2);
  const lows = pivots.filter((pivot) => pivot.kind === 'low').slice(-2);
  if (highs.length < 2 || lows.length < 2) return { score: 0, label: 'structure forming' };
  const higherHigh = highs[1].price > highs[0].price;
  const higherLow = lows[1].price > lows[0].price;
  const lowerHigh = highs[1].price < highs[0].price;
  const lowerLow = lows[1].price < lows[0].price;
  if (higherHigh && higherLow) return { score: 1, label: 'uptrend (higher highs/lows)' };
  if (lowerHigh && lowerLow) return { score: -1, label: 'downtrend (lower highs/lows)' };
  return { score: 0, label: 'range' };
}

function parabolicSar(candles: M5FireCandle[]): number {
  if (candles.length < 2) return candles.at(-1)?.close ?? 0;
  let rising = candles[1].close >= candles[0].close;
  let sar = rising ? Math.min(candles[0].low, candles[1].low) : Math.max(candles[0].high, candles[1].high);
  let extreme = rising ? Math.max(candles[0].high, candles[1].high) : Math.min(candles[0].low, candles[1].low);
  let acceleration = 0.02;
  for (let index = 2; index < candles.length; index += 1) {
    const current = candles[index];
    sar += acceleration * (extreme - sar);
    if (rising) {
      sar = Math.min(sar, candles[index - 1].low, candles[index - 2].low);
      if (current.low < sar) {
        rising = false;
        sar = extreme;
        extreme = current.low;
        acceleration = 0.02;
      } else if (current.high > extreme) {
        extreme = current.high;
        acceleration = Math.min(0.2, acceleration + 0.02);
      }
    } else {
      sar = Math.max(sar, candles[index - 1].high, candles[index - 2].high);
      if (current.high > sar) {
        rising = true;
        sar = extreme;
        extreme = current.high;
        acceleration = 0.02;
      } else if (current.low < extreme) {
        extreme = current.low;
        acceleration = Math.min(0.2, acceleration + 0.02);
      }
    }
  }
  return sar;
}

function findImbalances(candles: M5FireCandle[]): M5FireImbalance[] {
  const found: M5FireImbalance[] = [];
  const start = Math.max(2, candles.length - 40);
  for (let index = start; index < candles.length; index += 1) {
    const first = candles[index - 2];
    const third = candles[index];
    const bullish = first.high < third.low;
    const bearish = first.low > third.high;
    if (!bullish && !bearish) continue;

    const low = bullish ? first.high : third.high;
    const high = bullish ? third.low : first.low;
    const laterCandles = candles.slice(index + 1);
    const touched = laterCandles.some((candle) => candle.low <= high && candle.high >= low);
    const mitigated = bullish
      ? laterCandles.some((candle) => candle.low <= low)
      : laterCandles.some((candle) => candle.high >= high);
    found.push({
      time: third.time,
      low,
      high,
      direction: bullish ? 'bullish' : 'bearish',
      status: mitigated ? 'mitigated' : touched ? 'pullback' : 'unmitigated',
    });
  }
  return found.slice(-6).reverse();
}

function findLiquiditySweeps(
  candles: M5FireCandle[],
  volatility: number
): M5FireLiquiditySweep[] {
  if (candles.length < 3) return [];
  const current = candles[candles.length - 1];
  const prior = candles.slice(-21, -1);
  const priorHigh = Math.max(...prior.map((candle) => candle.high));
  const priorLow = Math.min(...prior.map((candle) => candle.low));
  const tolerance = Math.max(volatility * 0.02, Number.EPSILON);
  const sweeps: M5FireLiquiditySweep[] = [];
  if (current.high > priorHigh + tolerance && current.close < priorHigh) {
    sweeps.push({ time: current.time, level: priorHigh, direction: 'SELL' });
  }
  if (current.low < priorLow - tolerance && current.close > priorLow) {
    sweeps.push({ time: current.time, level: priorLow, direction: 'BUY' });
  }
  return sweeps;
}

function findPatterns(
  candles: M5FireCandle[],
  pivots: Pivot[],
  volatility: number
): string[] {
  const patterns: string[] = [];
  if (candles.length < 22) return patterns;
  const price = candles.at(-1)!.close;
  const recent = candles.slice(-21, -1);
  const priorHigh = Math.max(...recent.map((candle) => candle.high));
  const priorLow = Math.min(...recent.map((candle) => candle.low));
  if (price > priorHigh) patterns.push('Bullish range breakout');
  if (price < priorLow) patterns.push('Bearish range breakout');

  const retestStart = Math.max(21, candles.length - 6);
  for (let index = retestStart; index < candles.length - 1; index += 1) {
    const before = candles.slice(Math.max(0, index - 20), index);
    if (before.length < 2) continue;
    const resistance = Math.max(...before.map((candle) => candle.high));
    const support = Math.min(...before.map((candle) => candle.low));
    const later = candles.slice(index + 1);
    if (
      candles[index].close > resistance &&
      later.some((candle) => candle.low <= resistance + volatility * 0.1 && candle.close > resistance)
    ) patterns.push('Bullish breakout retest');
    if (
      candles[index].close < support &&
      later.some((candle) => candle.high >= support - volatility * 0.1 && candle.close < support)
    ) patterns.push('Bearish breakout retest');
  }

  const highs = pivots.filter((pivot) => pivot.kind === 'high').slice(-2);
  const lows = pivots.filter((pivot) => pivot.kind === 'low').slice(-2);
  if (highs.length === 2 && Math.abs(highs[0].price - highs[1].price) <= volatility * 0.2) {
    patterns.push('Equal highs / potential double top');
  }
  if (lows.length === 2 && Math.abs(lows[0].price - lows[1].price) <= volatility * 0.2) {
    patterns.push('Equal lows / potential double bottom');
  }
  return [...new Set(patterns)];
}

function buildZones(
  pivots: Pivot[],
  volatility: number,
  price: number
): M5FireZone[] {
  const tolerance = Math.max(volatility * 0.2, Number.EPSILON);
  const zones: M5FireZone[] = [];
  for (const kind of ['low', 'high'] as const) {
    const clusters: Array<{ prices: number[]; latestIndex: number }> = [];
    for (const pivot of pivots.filter((item) => item.kind === kind)) {
      const cluster = clusters.find((item) =>
        Math.abs(average(item.prices) - pivot.price) <= tolerance
      );
      if (cluster) {
        cluster.prices.push(pivot.price);
        cluster.latestIndex = Math.max(cluster.latestIndex, pivot.index);
      } else {
        clusters.push({ prices: [pivot.price], latestIndex: pivot.index });
      }
    }
    const selected = clusters
      .sort((left, right) =>
        right.prices.length - left.prices.length ||
        right.latestIndex - left.latestIndex ||
        Math.abs(average(left.prices) - price) - Math.abs(average(right.prices) - price)
      )
      .slice(0, 3);
    for (const cluster of selected) {
      const level = average(cluster.prices);
      zones.push({
        kind: kind === 'low' ? 'support' : 'resistance',
        price: level,
        low: level - volatility * 0.12,
        high: level + volatility * 0.12,
        touches: cluster.prices.length,
      });
    }
  }
  return zones;
}

function forexSession(epoch: number): { label: string; open: boolean } {
  const date = new Date(epoch * 1000);
  const day = date.getUTCDay();
  const hour = date.getUTCHours();
  const open = (day === 0 && hour >= 21) || (day >= 1 && day <= 4) || (day === 5 && hour < 21);
  const sessions = [
    { name: 'Sydney', active: hour >= 21 || hour < 6 },
    { name: 'Tokyo', active: hour >= 0 && hour < 9 },
    { name: 'London', active: hour >= 7 && hour < 16 },
    { name: 'New York', active: hour >= 12 && hour < 21 },
  ].filter((session) => session.active).map((session) => session.name);
  return {
    label: open ? `${sessions.join(' / ') || 'Forex'} session (UTC)` : 'Forex market closed (UTC)',
    open,
  };
}

function makeTrendline(
  pivots: Pivot[],
  candles: M5FireCandle[],
  kind: M5FireTrendline['kind']
): M5FireTrendline | null {
  if (pivots.length < 2 || candles.length < 2) return null;
  const [first, second] = pivots.slice(-2);
  if (second.index === first.index) return null;
  const slope = (second.price - first.price) / (second.index - first.index);
  const startIndex = Math.max(0, candles.length - 70);
  const endIndex = candles.length - 1;
  return {
    kind,
    startTime: candles[startIndex].time,
    startPrice: first.price + slope * (startIndex - first.index),
    endTime: candles[endIndex].time,
    endPrice: first.price + slope * (endIndex - first.index),
  };
}

export function analyzeM5Fire(
  candles: M5FireCandle[],
  granularity = 300,
  assetGroup: M5FireAssetGroup = null
): M5FireAnalysis | null {
  const valid = candles.filter((candle) =>
    [candle.time, candle.open, candle.high, candle.low, candle.close].every(Number.isFinite)
  );
  if (valid.length < 20) return null;

  const closes = valid.map((candle) => candle.close);
  const price = closes[closes.length - 1];
  const previousClose = closes[closes.length - 2];
  const volatility = atr(valid);
  const pivots = findPivots(valid);
  const structure = structureDirection(pivots);
  let score = 0;
  const notes: string[] = [];

  const fastEma = ema(closes, 9);
  const slowEma = ema(closes.slice(-80), Math.min(21, closes.length));
  const mediumEma = ema(closes, 21);
  const longEma = ema(closes, 50);
  const previousFastEma = ema(closes.slice(0, -1), 9);
  const previousMediumEma = ema(closes.slice(0, -1), 21);
  const movingAverageDirection = closes.length >= 50 &&
    fastEma > mediumEma && mediumEma > longEma && price > longEma
      ? 1
      : closes.length >= 50 && fastEma < mediumEma && mediumEma < longEma && price < longEma
        ? -1
        : 0;
  const movingAverageCross =
    previousFastEma <= previousMediumEma && fastEma > mediumEma
      ? 'bullish crossover'
      : previousFastEma >= previousMediumEma && fastEma < mediumEma
        ? 'bearish crossover'
        : 'no recent crossover';
  const macdLine = ema(closes, 12) - ema(closes, 26);
  const macdSeries = closes.map((_, index) =>
    ema(closes.slice(0, index + 1), 12) - ema(closes.slice(0, index + 1), 26)
  );
  const macdSignal = ema(macdSeries.slice(-35), 9);
  const macdHistogram = macdLine - macdSignal;
  const macdDirection = macdLine > 0 ? 1 : macdLine < 0 ? -1 : 0;
  const macdMomentum = macdHistogram > 0 ? 'momentum rising' : macdHistogram < 0 ? 'momentum slowing' : 'momentum flat';
  const sar = parabolicSar(valid);
  const sarDirection = price > sar ? 1 : price < sar ? -1 : 0;
  const indicators: M5FireIndicators = {
    movingAverage:
      movingAverageDirection > 0 ? 'bullish alignment'
        : movingAverageDirection < 0 ? 'bearish alignment'
          : 'mixed alignment',
    movingAverageCross,
    macd: macdDirection > 0
      ? `bullish; ${macdMomentum}`
      : macdDirection < 0
        ? `bearish; ${macdHistogram > 0 ? 'momentum recovering' : macdMomentum}`
        : 'neutral',
    parabolicSar: sarDirection > 0 ? 'bullish' : sarDirection < 0 ? 'bearish' : 'neutral',
    aligned: movingAverageDirection !== 0 &&
      movingAverageDirection === macdDirection &&
      movingAverageDirection === sarDirection,
  };
  const momentum = price - closes[Math.max(0, closes.length - 6)];
  const rsiValue = rsi(closes);
  const macd = macdLine;
  const candleSignal = candlePattern(valid);
  const heikinAshi = valid.slice(-5).reduce(
    (state, candle, index) => {
      const haClose = (candle.open + candle.high + candle.low + candle.close) / 4;
      const haOpen = index === 0
        ? (candle.open + candle.close) / 2
        : (state.open + state.close) / 2;
      return { open: haOpen, close: haClose };
    },
    { open: 0, close: 0 }
  );

  if (fastEma > slowEma) score += 1;
  else if (fastEma < slowEma) score -= 1;
  if (momentum > 0) score += 0.75;
  else if (momentum < 0) score -= 0.75;
  if (macd > 0) score += 0.75;
  else if (macd < 0) score -= 0.75;
  if (rsiValue < 30) score += 0.75;
  else if (rsiValue > 70) score -= 0.75;
  else if (rsiValue > 55) score += 0.35;
  else if (rsiValue < 45) score -= 0.35;
  score += candleSignal;
  if (heikinAshi.close > heikinAshi.open) score += 0.35;
  else if (heikinAshi.close < heikinAshi.open) score -= 0.35;
  score += fibonacciScore(valid, price);
  score += detectGap(valid);
  score += classifyHarmonic(pivots);
  score += elliottWaveScore(pivots);
  score += structure.score;

  const recent = valid.slice(-21, -1);
  const priorHigh = Math.max(...recent.map((candle) => candle.high));
  const priorLow = Math.min(...recent.map((candle) => candle.low));
  let breakout = 0;
  if (price > priorHigh) breakout = 1.25;
  else if (price < priorLow) breakout = -1.25;
  score += breakout;

  const lastHigh = pivots.filter((pivot) => pivot.kind === 'high').at(-1);
  const lastLow = pivots.filter((pivot) => pivot.kind === 'low').at(-1);
  let reversal = 0;
  if (lastLow && price > lastLow.price && rsiValue < 40 && candleSignal > 0) reversal = 0.75;
  if (lastHigh && price < lastHigh.price && rsiValue > 60 && candleSignal < 0) reversal = -0.75;
  score += reversal;

  const priorStructureScore = structure.score;
  let breakOfStructure = 0;
  if (lastHigh && price > lastHigh.price) breakOfStructure = 0.9;
  else if (lastLow && price < lastLow.price) breakOfStructure = -0.9;
  const changeOfCharacter = priorStructureScore > 0 && breakOfStructure < 0
    ? -0.75
    : priorStructureScore < 0 && breakOfStructure > 0
      ? 0.75
      : 0;
  score += breakOfStructure + changeOfCharacter;

  const support = lastLow?.price;
  const resistance = lastHigh?.price;
  const dynamicSupport = ema(closes.slice(-40), 20);
  const dynamicResistance = ema(closes.slice(-80), Math.min(50, closes.length));
  if (price > dynamicSupport && dynamicSupport > dynamicResistance) score += 0.3;
  else if (price < dynamicSupport && dynamicSupport < dynamicResistance) score -= 0.3;
  if (support !== undefined && Math.abs(price - support) < volatility * 0.35) score += 0.25;
  if (resistance !== undefined && Math.abs(price - resistance) < volatility * 0.35) score -= 0.25;
  score += supplyDemandScore(valid, pivots, price, volatility);

  const trendline = pivots.filter((pivot) => pivot.kind === (structure.score >= 0 ? 'low' : 'high')).slice(-2);
  let trendlineDirection = 0;
  if (trendline.length === 2) {
    const slope = (trendline[1].price - trendline[0].price) /
      Math.max(1, trendline[1].index - trendline[0].index);
    const lineAtPrice = trendline[1].price + slope * (valid.length - 1 - trendline[1].index);
    trendlineDirection = price >= lineAtPrice ? 0.25 : -0.25;
    score += trendlineDirection;
  }

  const renko = renkoDirection(closes.slice(-30), volatility * 0.6);
  score += renko * 0.35;
  const activitySamples = valid.slice(-20).map((candle) => candle.activity).filter((value) => value > 0);
  const averageActivity = average(activitySamples);
  const activitySurge = averageActivity > 0 &&
    (valid[valid.length - 1].activity > averageActivity * 1.5);
  if (activitySurge && Math.sign(price - previousClose) !== 0) {
    score += Math.sign(price - previousClose) * 0.25;
  }

  const range = Math.max(...valid.slice(-30).map((candle) => candle.high)) -
    Math.min(...valid.slice(-30).map((candle) => candle.low));
  const gannSlope = volatility > 0 ? (price - closes[Math.max(0, closes.length - 10)]) / volatility : 0;
  const gannContext = Math.abs(gannSlope) > 2 ? 'steep' : Math.abs(gannSlope) > 0.8 ? 'balanced' : 'shallow';
  const divergence = closes.length >= 15
    ? Math.sign(price - closes[closes.length - 10]) !== Math.sign(rsiValue - rsi(closes.slice(0, -9)))
    : false;
  if (divergence) score -= Math.sign(price - closes[closes.length - 10]) * 0.5;

  const structureText = structure.label;
  if (breakout > 0) notes.push('range breakout');
  else if (breakout < 0) notes.push('range breakdown');
  if (changeOfCharacter !== 0) notes.push('structure shift');
  else if (breakOfStructure !== 0) notes.push('structure break');
  if (reversal !== 0) notes.push('reversal setup');
  if (Math.abs(elliottWaveScore(pivots)) > 0) notes.push('wave structure');
  if (divergence) notes.push('momentum divergence');
  if (activitySurge) notes.push('tick activity rising');
  if (Math.abs(fastEma - slowEma) > volatility * 0.1) notes.push('trend momentum');
  if (!notes.length) notes.push(structureText, rsiValue >= 45 && rsiValue <= 55 ? 'oscillators neutral' : 'oscillators mixed');

  const bias: M5FireBias = score >= 2.2 ? 'BUY' : score <= -2.2 ? 'SELL' : 'NEUTRAL';
  const confidence = Math.round(Math.min(92, 50 + Math.min(Math.abs(score), 8) * 5));
  const summary = `${notes.slice(0, 3).join(' · ')} · RSI ${rsiValue.toFixed(0)}`;
  const context = `Moon: ${lunarPhase(valid[valid.length - 1].time)} · Gann slope: ${gannContext} · tick activity proxy${range > 0 ? '' : ' unavailable'}`;
  const candleRange = volatility || Math.max(Math.abs(price) * 0.000001, Number.EPSILON);
  const riskDistance = candleRange * 1.2;
  const estimatedBody = candleRange * (0.2 + ((confidence - 50) / 42) * 0.45);
  const direction = bias === 'BUY' ? 1 : bias === 'SELL' ? -1 : 0;
  const estimatedClose = price + direction * estimatedBody;
  const wick = candleRange * 0.2;
  const nextCandleEstimate: M5FireCandle = {
    time: alignCandleTime(valid[valid.length - 1].time, granularity) + granularity,
    open: price,
    high: Math.max(price, estimatedClose) + wick,
    low: Math.min(price, estimatedClose) - wick,
    close: estimatedClose,
    activity: 0,
  };
  const swingPivots = pivots.filter((pivot) => pivot.index >= Math.max(0, valid.length - 70));
  const supportPivots = swingPivots.filter((pivot) => pivot.kind === 'low');
  const resistancePivots = swingPivots.filter((pivot) => pivot.kind === 'high');
  const zones = buildZones(swingPivots, candleRange, price);
  const trendlines = [
    makeTrendline(supportPivots, valid, 'support'),
    makeTrendline(resistancePivots, valid, 'resistance'),
  ].filter((line): line is M5FireTrendline => line !== null);
  const imbalances = findImbalances(valid);
  const liquiditySweeps = findLiquiditySweeps(valid, candleRange);
  const patterns = findPatterns(valid, pivots, candleRange);
  const directionalBias = bias === 'NEUTRAL' ? 0 : bias === 'BUY' ? 1 : -1;
  const matchingImbalance = imbalances.some((imbalance) =>
    imbalance.status === 'pullback' &&
    ((directionalBias > 0 && imbalance.direction === 'bullish') ||
      (directionalBias < 0 && imbalance.direction === 'bearish'))
  );
  const matchingSweep = liquiditySweeps.some((sweep) =>
    (sweep.direction === 'BUY' && directionalBias > 0) ||
    (sweep.direction === 'SELL' && directionalBias < 0)
  );
  const matchingPattern = patterns.some((pattern) =>
    (directionalBias > 0 && pattern.startsWith('Bullish')) ||
    (directionalBias < 0 && pattern.startsWith('Bearish'))
  );
  const structureAligned = structure.score === directionalBias && directionalBias !== 0;
  const structureConfluence = directionalBias !== 0 &&
    (structureAligned || matchingImbalance || matchingSweep || matchingPattern);
  const entry = price;
  const lastRelevantSwing = directionalBias > 0 ? support : resistance;
  const fallbackRisk = Math.max(candleRange * 1.2, Math.abs(price) * 0.000001);
  const swingRisk = lastRelevantSwing === undefined
    ? fallbackRisk
    : directionalBias > 0
      ? price - lastRelevantSwing + candleRange * 0.1
      : lastRelevantSwing - price + candleRange * 0.1;
  const stopDistance = swingRisk > 0 && swingRisk <= candleRange * 3
    ? Math.max(swingRisk, fallbackRisk * 0.5)
    : fallbackRisk;
  const riskReward = directionalBias ? 2 : null;
  const session = assetGroup === 'Forex'
    ? forexSession(valid[valid.length - 1].time)
    : { label: assetGroup ? 'Deriv market session' : 'Session not classified', open: true };
  const checklist: M5FireChecklistItem[] = [
    { label: 'Trend indicators aligned (MA, MACD, Parabolic SAR)', passed: indicators.aligned },
    { label: 'Structure or setup confluence present', passed: structureConfluence },
    { label: 'Risk/reward at least 1:2', passed: riskReward !== null && riskReward >= 2 },
    { label: 'Market session open', passed: session.open },
  ];
  const signal: M5FireSignal = directionalBias !== 0 && checklist.every((item) => item.passed)
    ? directionalBias > 0 ? 'BUY' : 'SELL'
    : 'NO TRADE / WAIT';
  const failedChecks = checklist.filter((item) => !item.passed).map((item) => item.label);
  const reason = signal === 'NO TRADE / WAIT'
    ? `${directionalBias ? `${bias} technical bias; ` : ''}${failedChecks.join('; ') || 'No directional setup'}`
    : `${signal} checklist passed: aligned indicators, structure/setup confluence and 1:2 risk/reward.`;
  return {
    bias,
    signal,
    confidence,
    summary,
    reason,
    context,
    score,
    riskReward,
    nextCandleEstimate,
    structure: structure.label,
    swings: swingPivots.map((pivot) => ({
      time: valid[pivot.index].time,
      price: pivot.price,
      kind: pivot.kind,
    })),
    zones,
    trendlines,
    imbalances,
    liquiditySweeps,
    patterns,
    indicators,
    checklist,
    session: session.label,
    levels: {
      entry,
      stopLoss: directionalBias ? price - directionalBias * stopDistance : null,
      takeProfit: directionalBias ? price + directionalBias * stopDistance * 2 : null,
    },
  };
}

export function alignCandleTime(epoch: number, granularity: number): number {
  return Math.floor(epoch / granularity) * granularity;
}
