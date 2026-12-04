export interface M5FireCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  activity: number;
}

export type M5FireBias = 'BUY' | 'SELL' | 'NEUTRAL';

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
  confidence: number;
  summary: string;
  context: string;
  score: number;
  nextCandleEstimate: M5FireCandle;
  structure: string;
  swings: M5FireSwing[];
  zones: M5FireZone[];
  trendlines: M5FireTrendline[];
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
  if (higherHigh && higherLow) return { score: 1, label: 'higher highs/lows' };
  if (lowerHigh && lowerLow) return { score: -1, label: 'lower highs/lows' };
  return { score: 0, label: 'range structure' };
}

function makeTrendline(
  pivots: Pivot[],
  candles: M5FireCandle[],
  kind: M5FireTrendline['kind']
): M5FireTrendline | null {
  if (pivots.length < 2 || candles.length < 2) return null;
  const [first, second] = pivots.slice(-2);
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
  granularity = 300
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

  const fastEma = ema(closes.slice(-40), 9);
  const slowEma = ema(closes.slice(-80), Math.min(21, closes.length));
  const momentum = price - closes[Math.max(0, closes.length - 6)];
  const rsiValue = rsi(closes);
  const macd = ema(closes.slice(-40), 12) - ema(closes.slice(-40), 26);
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
  const chartLastLow = supportPivots.at(-1);
  const chartLastHigh = resistancePivots.at(-1);
  const zones: M5FireZone[] = [];
  if (chartLastLow) {
    zones.push({
      kind: 'support',
      price: chartLastLow.price,
      low: chartLastLow.price - candleRange * 0.12,
      high: chartLastLow.price + candleRange * 0.12,
    });
  }
  if (chartLastHigh) {
    zones.push({
      kind: 'resistance',
      price: chartLastHigh.price,
      low: chartLastHigh.price - candleRange * 0.12,
      high: chartLastHigh.price + candleRange * 0.12,
    });
  }
  const trendlines = [
    makeTrendline(supportPivots, valid, 'support'),
    makeTrendline(resistancePivots, valid, 'resistance'),
  ].filter((line): line is M5FireTrendline => line !== null);
  return {
    bias,
    confidence,
    summary,
    context,
    score,
    nextCandleEstimate,
    structure: structure.label,
    swings: swingPivots.map((pivot) => ({
      time: valid[pivot.index].time,
      price: pivot.price,
      kind: pivot.kind,
    })),
    zones,
    trendlines,
    levels: {
      entry: price,
      stopLoss: direction ? price - direction * riskDistance : null,
      takeProfit: direction ? price + direction * riskDistance * 2 : null,
    },
  };
}

export function alignCandleTime(epoch: number, granularity: number): number {
  return Math.floor(epoch / granularity) * granularity;
}
