'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ActiveSymbol } from '@deriv/core';
import { toast } from 'sonner';
import { useDerivWSContext } from '@/components/custom/deriv-ws-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { pipSizeFromPip } from '@/lib/digit-stats';
import {
  alignCandleTime,
  analyzeM5Fire,
  type M5FireAnalysis,
  type M5FireCandle,
} from '@/lib/m5fire-analysis';

const TIMEFRAMES = [
  { label: '5m', seconds: 300 },
  { label: '15m', seconds: 900 },
  { label: '1h', seconds: 3600 },
] as const;

type MarketGroup = 'Forex' | 'Gold' | 'Volatility';

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function symbolName(symbol: ActiveSymbol): string {
  return readString(symbol.underlying_symbol_name) || readString(symbol.underlying_symbol);
}

function marketGroup(symbol: ActiveSymbol | null | undefined): MarketGroup | null {
  if (!symbol || typeof symbol !== 'object') return null;
  const underlyingSymbol = readString(symbol.underlying_symbol);
  if (!underlyingSymbol) return null;
  const code = underlyingSymbol.toUpperCase();
  const name = readString(symbol.underlying_symbol_name).toLowerCase();
  const market = readString(symbol.market).toLowerCase();
  const submarket = readString(symbol.submarket).toLowerCase();
  const symbolType = readString(symbol.underlying_symbol_type).toLowerCase();
  if (code.includes('XAU') || name.includes('gold')) return 'Gold';
  if (
    market === 'forex' ||
    market.includes('forex') ||
    submarket.includes('forex') ||
    symbolType.includes('forex')
  ) return 'Forex';
  if (
    submarket.includes('volatility') ||
    name.includes('volatility') ||
    /^R_\d+$/i.test(underlyingSymbol) ||
    /^1HZ\d+V$/i.test(underlyingSymbol)
  ) return 'Volatility';
  return null;
}

function normalizeCandle(raw: Record<string, unknown>, granularity: number): M5FireCandle | null {
  const rawTime = Number(raw.epoch ?? raw.open_time);
  const open = Number(raw.open);
  const high = Number(raw.high);
  const low = Number(raw.low);
  const close = Number(raw.close);
  if (![rawTime, open, high, low, close].every(Number.isFinite)) return null;
  return {
    time: alignCandleTime(rawTime, granularity),
    open,
    high,
    low,
    close,
    activity: 0,
  };
}

function readLiveCandle(data: Record<string, unknown>, granularity: number): M5FireCandle | null {
  if (typeof data.ohlc !== 'object' || data.ohlc === null) return null;
  const candle = normalizeCandle(data.ohlc as Record<string, unknown>, granularity);
  return candle ? { ...candle, activity: 1 } : null;
}

function mergeLiveCandle(
  candles: M5FireCandle[],
  update: M5FireCandle,
  granularity: number
): M5FireCandle[] {
  const aligned = { ...update, time: alignCandleTime(update.time, granularity) };
  const last = candles[candles.length - 1];
  if (last?.time === aligned.time) {
    const merged = {
      ...aligned,
      open: last.open,
      high: Math.max(last.high, aligned.high),
      low: Math.min(last.low, aligned.low),
      activity: last.activity + 1,
    };
    return [...candles.slice(0, -1), merged];
  }
  if (last && aligned.time < last.time) return candles;
  return [...candles, aligned].slice(-150);
}

function CandleChart({
  candles,
  forecast,
  analysis,
  granularity,
}: {
  candles: M5FireCandle[];
  forecast?: M5FireCandle;
  analysis?: M5FireAnalysis | null;
  granularity: number;
}) {
  const chartCandles = candles.slice(-70);
  const displayCandles = forecast ? [...chartCandles, forecast] : chartCandles;
  const highs = displayCandles.map((candle) => candle.high);
  const lows = displayCandles.map((candle) => candle.low);
  const maxPrice = Math.max(...highs);
  const minPrice = Math.min(...lows);
  const range = maxPrice - minPrice || Math.abs(maxPrice) * 0.001 || 1;
  const width = 800;
  const height = 300;
  const padding = 18;
  const plotHeight = height - padding * 2;
  const plotWidth = width - padding * 2;
  const candleStep = plotWidth / displayCandles.length;
  const candleWidth = Math.max(3, candleStep * 0.6);
  const y = (price: number) => padding + ((maxPrice - price) / range) * plotHeight;
  const startTime = chartCandles[0]?.time ?? 0;
  const timeX = (time: number) => {
    const candleIndex = chartCandles.findIndex((candle) => candle.time === time);
    const index = candleIndex >= 0 ? candleIndex : (time - startTime) / granularity;
    return padding + (index + 0.5) * candleStep;
  };

  return (
    <div className="w-full overflow-hidden rounded-lg border border-border bg-black/20">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-[240px] w-full sm:h-[300px]"
        role="img"
        aria-label={forecast ? 'M5FIRE live chart with next candle estimate' : 'M5FIRE live candlestick chart'}
      >
        {[0.25, 0.5, 0.75].map((fraction) => (
          <line
            key={fraction}
            x1={padding}
            x2={width - padding}
            y1={padding + plotHeight * fraction}
            y2={padding + plotHeight * fraction}
            stroke="currentColor"
            className="text-border"
            strokeOpacity="0.5"
            strokeDasharray="3 5"
          />
        ))}
        {analysis?.zones.map((zone) => (
          <g key={`${zone.kind}-${zone.price}`}>
            <rect
              x={padding}
              y={y(zone.high)}
              width={plotWidth}
              height={Math.max(1, y(zone.low) - y(zone.high))}
              fill={zone.kind === 'support' ? '#10b981' : '#f43f5e'}
              fillOpacity="0.08"
            />
            <line
              x1={padding}
              x2={width - padding}
              y1={y(zone.price)}
              y2={y(zone.price)}
              stroke={zone.kind === 'support' ? '#10b981' : '#f43f5e'}
              strokeDasharray="5 4"
              strokeOpacity="0.85"
            />
            <text
              x={width - padding - 4}
              y={y(zone.price) - 4}
              textAnchor="end"
              fill={zone.kind === 'support' ? '#10b981' : '#f43f5e'}
              fontSize="10"
            >
              {zone.kind === 'support' ? 'Support' : 'Resistance'}
              {zone.touches > 1 ? ` · ${zone.touches} touches` : ''}
            </text>
          </g>
        ))}
        {analysis?.imbalances.map((imbalance) => {
          const top = Math.max(padding, y(imbalance.high));
          const bottom = Math.min(padding + plotHeight, y(imbalance.low));
          if (bottom <= top) return null;
          const bullish = imbalance.direction === 'bullish';
          const color = bullish ? '#38bdf8' : '#c084fc';
          return (
            <g key={`fvg-${imbalance.time}`}>
              <rect
                x={padding}
                y={top}
                width={plotWidth}
                height={Math.max(1, bottom - top)}
                fill={color}
                fillOpacity={imbalance.status === 'mitigated' ? 0.035 : 0.12}
              />
              <text x={padding + 4} y={Math.min(bottom - 2, top + 11)} fill={color} fontSize="9">
                {bullish ? 'Bullish FVG' : 'Bearish FVG'} · {imbalance.status}
              </text>
            </g>
          );
        })}
        {analysis?.trendlines.map((trendline) => (
          <line
            key={trendline.kind}
            x1={timeX(trendline.startTime)}
            x2={timeX(trendline.endTime)}
            y1={y(trendline.startPrice)}
            y2={y(trendline.endPrice)}
            stroke={trendline.kind === 'support' ? '#34d399' : '#fb7185'}
            strokeWidth="1.5"
            strokeDasharray="7 4"
            strokeOpacity="0.9"
          />
        ))}
        {displayCandles.map((candle, index) => {
          const isForecast = forecast !== undefined && index === displayCandles.length - 1;
          const x = padding + (index + 0.5) * candleStep;
          const bullish = candle.close >= candle.open;
          const top = y(Math.max(candle.open, candle.close));
          const bodyHeight = Math.max(1.5, Math.abs(y(candle.open) - y(candle.close)));
          const color = bullish ? '#10b981' : '#f43f5e';
          return (
            <g
              key={`${candle.time}-${index}`}
              fill={color}
              stroke={color}
              opacity={isForecast ? 0.75 : 1}
            >
              <line
                x1={x}
                x2={x}
                y1={y(candle.high)}
                y2={y(candle.low)}
                strokeWidth="1.5"
                strokeDasharray={isForecast ? '4 3' : undefined}
              />
              <rect
                x={x - candleWidth / 2}
                y={top}
                width={candleWidth}
                height={bodyHeight}
                rx="1"
                fillOpacity={isForecast ? 0.25 : 1}
                strokeDasharray={isForecast ? '4 3' : undefined}
              />
            </g>
          );
        })}
        {analysis?.swings.map((swing) => (
          <g key={`${swing.kind}-${swing.time}`}>
            <circle
              cx={timeX(swing.time)}
              cy={y(swing.price)}
              r="2.5"
              fill={swing.kind === 'high' ? '#fb7185' : '#34d399'}
            />
            <text
              x={timeX(swing.time)}
              y={y(swing.price) + (swing.kind === 'high' ? -6 : 12)}
              textAnchor="middle"
              fill={swing.kind === 'high' ? '#fb7185' : '#34d399'}
              fontSize="9"
            >
              {swing.kind === 'high' ? 'SH' : 'SL'}
            </text>
          </g>
        ))}
        {analysis?.liquiditySweeps.map((sweep) => {
          const x = timeX(sweep.time);
          const highSweep = sweep.direction === 'SELL';
          const yPosition = y(sweep.level);
          return (
            <g key={`sweep-${sweep.time}-${sweep.direction}`}>
              <path
                d={highSweep
                  ? `M ${x} ${yPosition - 8} l -5 -8 h 10 z`
                  : `M ${x} ${yPosition + 8} l -5 8 h 10 z`}
                fill={highSweep ? '#fb7185' : '#34d399'}
              />
              <text
                x={x}
                y={yPosition + (highSweep ? -19 : 23)}
                textAnchor="middle"
                fill={highSweep ? '#fb7185' : '#34d399'}
                fontSize="9"
              >
                {highSweep ? 'High sweep' : 'Low sweep'}
              </text>
            </g>
          );
        })}
      </svg>
      {forecast && (
        <p className="px-3 pb-2 text-[11px] text-muted-foreground">
          Outlined candle: estimated next candle
        </p>
      )}
    </div>
  );
}

export function M5FireTerminal({ isActive }: { isActive: boolean }) {
  const { ws, isConnected } = useDerivWSContext();
  const [symbols, setSymbols] = useState<ActiveSymbol[]>([]);
  const [selectedSymbol, setSelectedSymbol] = useState('');
  const [timeframe, setTimeframe] = useState<number>(300);
  const [candlesByTimeframe, setCandlesByTimeframe] = useState<Record<number, M5FireCandle[]>>({});
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [calendarAvailable, setCalendarAvailable] = useState(false);
  const [newsHoldMinutes, setNewsHoldMinutes] = useState(30);
  const [newsHoldUntil, setNewsHoldUntil] = useState<number | null>(null);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const notifiedSignalRef = useRef<string | null>(null);

  const groupedSymbols = useMemo(() => {
    const groups: Record<MarketGroup, ActiveSymbol[]> = {
      Forex: [],
      Gold: [],
      Volatility: [],
    };
    for (const symbol of symbols) {
      const group = marketGroup(symbol);
      if (group) groups[group].push(symbol);
    }
    for (const group of Object.values(groups)) {
      group.sort((left, right) => symbolName(left).localeCompare(symbolName(right)));
    }
    return groups;
  }, [symbols]);

  useEffect(() => {
    if (!isActive || !ws || !isConnected) return;
    let disposed = false;
    ws.send<{ active_symbols?: ActiveSymbol[] }>({ active_symbols: 'full' })
      .then((response) => {
        if (disposed) return;
        const available = (response.active_symbols ?? []).filter((symbol) => marketGroup(symbol));
        setSymbols(available);
        const preferred = available.find((symbol) => symbol.underlying_symbol === 'frxEURUSD') ??
          available.find((symbol) => marketGroup(symbol) === 'Forex') ??
          available[0];
        setSelectedSymbol(preferred?.underlying_symbol ?? '');
        if (!preferred) setError('No supported Forex, Gold, or Volatility markets are available.');
      })
      .catch((cause: unknown) => {
        if (!disposed) setError(cause instanceof Error ? cause.message : 'Market list could not be loaded.');
      });
    return () => {
      disposed = true;
    };
  }, [isActive, ws, isConnected]);

  useEffect(() => {
    if (!isActive || !ws || !isConnected || !selectedSymbol) return;
    let disposed = false;
    const unsubscribers: Array<() => Promise<void>> = [];
    const granularities = [...new Set([timeframe, 900])];
    setIsLoading(true);
    setError(null);
    setCandlesByTimeframe({});

    const loadCandles = async (granularity: number) => {
      const history = await ws.send<{
        candles?: Array<Record<string, unknown>>;
      }>({
        ticks_history: selectedSymbol,
        end: 'latest',
        count: 150,
        style: 'candles',
        granularity,
        adjust_start_time: 1,
      });
      if (disposed) return;
      const initial = (history.candles ?? [])
        .map((candle) => normalizeCandle(candle, granularity))
        .filter((candle): candle is M5FireCandle => candle !== null)
        .sort((left, right) => left.time - right.time);
      setCandlesByTimeframe((current) => ({ ...current, [granularity]: initial }));

      const subscription = await ws.subscribe(
        {
          ticks_history: selectedSymbol,
          end: 'latest',
          count: 1,
          style: 'candles',
          granularity,
          adjust_start_time: 1,
        },
        (data) => {
          const update = readLiveCandle(data, granularity);
          if (!update || disposed) return;
          setCandlesByTimeframe((current) => ({
            ...current,
            [granularity]: mergeLiveCandle(current[granularity] ?? [], update, granularity),
          }));
        }
      );
      if (disposed) {
        await subscription.unsubscribe();
        return;
      }
      unsubscribers.push(subscription.unsubscribe);
    };

    Promise.all(granularities.map(loadCandles))
      .then(() => {
        if (!disposed) setIsLoading(false);
      })
      .catch((cause: unknown) => {
        if (!disposed) {
          setIsLoading(false);
          setError(cause instanceof Error ? cause.message : 'Candle history could not be loaded.');
        }
      });

    return () => {
      disposed = true;
      for (const unsubscribe of unsubscribers) void unsubscribe();
    };
  }, [isActive, ws, isConnected, selectedSymbol, timeframe]);

  useEffect(() => {
    if (!isActive || !ws || !isConnected) {
      setCalendarAvailable(false);
      return;
    }
    let disposed = false;
    void ws.send<Record<string, unknown>>({ economic_calendar: 1 })
      .then((response) => {
        if (disposed) return;
        const calendar = response.economic_calendar;
        setCalendarAvailable(Array.isArray(calendar) || (
          typeof calendar === 'object' && calendar !== null
        ));
      })
      .catch(() => {
        // Calendar access is an optional capability probe; candle analysis remains independent.
        if (!disposed) setCalendarAvailable(false);
      });
    return () => {
      disposed = true;
    };
  }, [isActive, ws, isConnected]);

  useEffect(() => {
    const timer = setInterval(() => setClockNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  const newsHoldActive = newsHoldUntil !== null && newsHoldUntil > clockNow;
  const chartCandles = candlesByTimeframe[timeframe] ?? [];
  const selectedMarket = symbols.find((symbol) => symbol.underlying_symbol === selectedSymbol);
  const selectedMarketGroup = marketGroup(selectedMarket);
  const chartAnalysis = analyzeM5Fire(chartCandles, timeframe, selectedMarketGroup);
  const recommendation = newsHoldActive
    ? 'NO TRADE / WAIT'
    : chartAnalysis?.signal ?? 'NO TRADE / WAIT';
  const currentTimeframe = TIMEFRAMES.find((item) => item.seconds === timeframe);
  const pipSize = pipSizeFromPip(selectedMarket?.pip_size ?? 0.01);
  const signalColor =
    recommendation === 'BUY'
      ? 'text-emerald-500'
      : recommendation === 'SELL'
        ? 'text-rose-500'
        : 'text-muted-foreground';
  const nextCandleShape =
    chartAnalysis?.bias === 'BUY'
      ? 'Bullish candle estimate'
      : chartAnalysis?.bias === 'SELL'
        ? 'Bearish candle estimate'
        : 'Indecision candle estimate';

  useEffect(() => {
    if (!isActive) {
      notifiedSignalRef.current = null;
      return;
    }
    if (!chartAnalysis || recommendation !== chartAnalysis.bias || !selectedSymbol) {
      notifiedSignalRef.current = null;
      return;
    }

    const signalKey = `${selectedSymbol}:${timeframe}:${chartAnalysis.bias}:${chartAnalysis.nextCandleEstimate.time}`;
    if (notifiedSignalRef.current === signalKey) return;
    notifiedSignalRef.current = signalKey;
    toast(`${chartAnalysis.bias} signal · ${selectedMarket ? symbolName(selectedMarket) : selectedSymbol} · ${currentTimeframe?.label ?? timeframe}`, {
      description: `${chartAnalysis.confidence}% confidence · ${nextCandleShape.toLowerCase()} (estimate only)`,
      duration: 8000,
    });
  }, [
    chartAnalysis,
    currentTimeframe,
    isActive,
    nextCandleShape,
    recommendation,
    selectedMarket,
    selectedSymbol,
    timeframe,
  ]);

  return (
    <main className="mx-auto w-full max-w-7xl px-3 py-4 sm:px-4">
      <Card>
        <CardHeader className="gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle className="text-xl text-primary">M5FIRE</CardTitle>
            <p className="mt-1 text-sm text-muted-foreground">
              Technical market analysis · advisory only · no automatic trading
            </p>
          </div>
          <label className="flex w-full flex-col gap-1 text-sm sm:max-w-sm">
            <span className="font-medium">Market</span>
            <select
              value={selectedSymbol}
              onChange={(event) => setSelectedSymbol(event.target.value)}
              disabled={!symbols.length}
              className="h-10 w-full rounded-md border border-input bg-background px-3 text-foreground"
              aria-label="Select M5FIRE market"
            >
              {(['Forex', 'Gold', 'Volatility'] as const).map((group) => (
                <optgroup key={group} label={group}>
                  {groupedSymbols[group].map((symbol) => (
                    <option key={symbol.underlying_symbol} value={symbol.underlying_symbol}>
                      {symbolName(symbol)} ({symbol.underlying_symbol})
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex gap-2" aria-label="Chart timeframe">
              {TIMEFRAMES.map(({ label, seconds }) => (
                <Button
                  key={seconds}
                  type="button"
                  size="sm"
                  variant={timeframe === seconds ? 'default' : 'outline'}
                  aria-pressed={timeframe === seconds}
                  onClick={() => setTimeframe(seconds)}
                >
                  {label}
                </Button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              {selectedMarket?.underlying_symbol_name ?? (isConnected ? 'Loading markets…' : 'Connect to Deriv to load markets')}
              {currentTimeframe ? ` · ${currentTimeframe.label} candles` : ''}
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2">
            <div className="text-sm">
              <p className="font-semibold text-amber-700 dark:text-amber-300">
                NEWS UNVERIFIED / MANUAL CHECK
              </p>
              <p className="text-xs text-muted-foreground">
                {calendarAvailable
                  ? 'Deriv calendar data detected; confirm event impact and timing manually.'
                  : 'No Deriv calendar data available; signals do not require a paid news feed.'}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={newsHoldActive}
                  onChange={(event) => setNewsHoldUntil(
                    event.target.checked ? Date.now() + newsHoldMinutes * 60_000 : null
                  )}
                  aria-label="Enable manual news hold"
                />
                Manual news hold
              </label>
              <select
                value={newsHoldMinutes}
                onChange={(event) => {
                  const minutes = Number(event.target.value);
                  setNewsHoldMinutes(minutes);
                  if (newsHoldActive) setNewsHoldUntil(Date.now() + minutes * 60_000);
                }}
                className="h-8 rounded-md border border-input bg-background px-2 text-foreground"
                aria-label="Manual news hold time window"
              >
                <option value={15}>15 min</option>
                <option value={30}>30 min</option>
                <option value={60}>1 hour</option>
                <option value={120}>2 hours</option>
              </select>
              {newsHoldActive && newsHoldUntil && (
                <span className="text-xs text-amber-700 dark:text-amber-300">
                  Held until {new Date(newsHoldUntil).toLocaleTimeString()}
                </span>
              )}
            </div>
          </div>

          {error && (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </p>
          )}

          {chartCandles.length ? (
            <CandleChart
              candles={chartCandles}
              forecast={chartAnalysis?.nextCandleEstimate}
              analysis={chartAnalysis}
              granularity={timeframe}
            />
          ) : (
            <div className="flex h-[240px] items-center justify-center rounded-lg border border-border bg-black/20 text-sm text-muted-foreground sm:h-[300px]">
              {isLoading ? 'Loading aligned candle history…' : 'Waiting for candle data'}
            </div>
          )}

          <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_2fr]">
            <section className="rounded-lg border border-border p-4" aria-live="polite">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {currentTimeframe?.label ?? 'Chart'} recommendation
              </p>
              <div className="mt-1 flex items-baseline gap-2">
                <span className={`text-2xl font-bold ${signalColor}`}>
                  {chartCandles.length < 20 && !chartAnalysis ? 'NO TRADE / WAIT' : recommendation}
                </span>
                <span className="text-sm text-muted-foreground">
                  {chartAnalysis
                    ? `${chartAnalysis.confidence}% confidence`
                    : `Building ${currentTimeframe?.label ?? 'chart'} history`}
                </span>
              </div>
              {chartAnalysis && (
                <>
                  <p className="mt-3 text-sm font-medium">
                    {newsHoldActive ? 'Manual news hold active' : chartAnalysis.reason}
                  </p>
                  <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                    {(
                      [
                        ['Entry reference', chartAnalysis.levels.entry],
                        ['Stop loss', chartAnalysis.levels.stopLoss],
                        ['Take profit (2R)', chartAnalysis.levels.takeProfit],
                        ['Risk / reward', chartAnalysis.riskReward],
                      ] as const
                    ).filter(([, price]) => price !== null)
                      .map(([label, price]) => (
                        <div key={label} className="flex justify-between gap-2">
                          <dt className="text-muted-foreground">{label}</dt>
                          <dd className="font-mono">
                            {label === 'Risk / reward' ? `${price}R` : price?.toFixed(pipSize)}
                          </dd>
                        </div>
                      ))}
                  </dl>
                  <p className="mt-2 text-xs text-muted-foreground">
                    Structure: {chartAnalysis.structure} · Session: {chartAnalysis.session}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Indicators: {chartAnalysis.indicators.movingAverage}, {chartAnalysis.indicators.macd}, SAR {chartAnalysis.indicators.parabolicSar}
                    {chartAnalysis.indicators.movingAverageCross !== 'no recent crossover'
                      ? ` · ${chartAnalysis.indicators.movingAverageCross}`
                      : ''}
                  </p>
                  {chartAnalysis.patterns.length > 0 && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Patterns: {chartAnalysis.patterns.join(' · ')}
                    </p>
                  )}
                  <ul className="mt-2 space-y-1 text-xs" aria-label="Pre-entry checklist">
                    {[
                      ...chartAnalysis.checklist,
                      { label: 'News awareness: unverified; manual check required', passed: !newsHoldActive },
                    ].map((item) => (
                      <li
                        key={item.label}
                        className={item.passed
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-rose-600 dark:text-rose-400'}
                      >
                        {item.passed ? '✓' : '✗'} {item.label}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <p className="mt-3 text-[11px] text-muted-foreground">
                {nextCandleShape} · Analysis is advisory only; verify news independently. No automatic trading.
              </p>
            </section>
            <section className="rounded-lg border border-border p-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {currentTimeframe?.label ?? 'Chart'} technical summary
              </p>
              <p className="mt-1 text-sm">
                {chartAnalysis?.summary ?? 'Analysis appears after sufficient aligned candles load.'}
              </p>
              <p className="mt-2 text-xs text-muted-foreground">
                {chartAnalysis?.context ?? 'Trend, structure, and market-session context are informational until candle history loads.'}
              </p>
            </section>
          </div>
        </CardContent>
      </Card>
    </main>
  );
}
