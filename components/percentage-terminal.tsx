'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ActiveSymbol } from '@deriv/core';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useDerivWSContext } from '@/components/custom/deriv-ws-provider';

const TIMEFRAMES = [
  { label: '1m', seconds: 60 },
  { label: '5m', seconds: 300 },
  { label: '15m', seconds: 900 },
  { label: '30m', seconds: 1800 },
  { label: '1h', seconds: 3600 },
] as const;

const TRADE_DURATIONS = [1, 2, 5, 10, 15, 30] as const;

interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

interface ProposalResponse {
  proposal?: {
    id?: string;
    ask_price?: number;
  };
}

interface BuyResponse {
  buy?: {
    contract_id?: number;
    buy_price?: number;
  };
}

interface TradeSettings {
  symbol: string;
  direction: 'CALL' | 'PUT';
  stake: number;
  duration: number;
  currency: string;
}

interface ActiveContract {
  contractId: number;
  symbol: string;
  direction: 'CALL' | 'PUT';
  buyPrice: number;
}

interface PendingEntry {
  timer: ReturnType<typeof setTimeout>;
}

type ExecuteTrade = (settings: TradeSettings) => Promise<void>;

function normalizeCandle(value: unknown, granularity: number): Candle | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const time = Number(raw.epoch ?? raw.open_time);
  const open = Number(raw.open);
  const high = Number(raw.high);
  const low = Number(raw.low);
  const close = Number(raw.close);
  if (![time, open, high, low, close].every(Number.isFinite)) return null;
  return {
    time: Math.floor(time / granularity) * granularity,
    open,
    high,
    low,
    close,
  };
}

function mergeCandle(candles: Candle[], update: Candle): Candle[] {
  const last = candles.at(-1);
  if (last?.time === update.time) {
    return [
      ...candles.slice(0, -1),
      {
        ...update,
        open: last.open,
        high: Math.max(last.high, update.high),
        low: Math.min(last.low, update.low),
      },
    ];
  }
  if (last && update.time < last.time) return candles;
  return [...candles, update].slice(-150);
}

function readName(symbol: ActiveSymbol): string {
  return symbol.underlying_symbol_name || symbol.underlying_symbol;
}

function formatPrice(value: number, precision: number): string {
  return Number.isFinite(value)
    ? value.toLocaleString(undefined, { minimumFractionDigits: precision, maximumFractionDigits: precision })
    : '—';
}

function pricePrecision(pipSize: number | undefined): number {
  if (!pipSize || !Number.isFinite(pipSize)) return 2;
  const pipText = pipSize.toString();
  return Math.max(
    0,
    Math.min(8, pipText.includes('.') ? pipText.split('.')[1].length : 0)
  );
}

function CandleChart({ candles, precision }: { candles: Candle[]; precision: number }) {
  const visible = candles.slice(-70);
  if (visible.length === 0) {
    return (
      <div className="flex h-[280px] items-center justify-center rounded-lg border border-border bg-black/20 text-sm text-muted-foreground">
        Waiting for candle data…
      </div>
    );
  }

  const width = 900;
  const height = 300;
  const padding = 22;
  const maxPrice = Math.max(...visible.map((candle) => candle.high));
  const minPrice = Math.min(...visible.map((candle) => candle.low));
  const range = maxPrice - minPrice || Math.abs(maxPrice) * 0.001 || 1;
  const plotHeight = height - padding * 2;
  const plotWidth = width - padding * 2;
  const step = plotWidth / visible.length;
  const bodyWidth = Math.max(2, step * 0.58);
  const y = (price: number) => padding + ((maxPrice - price) / range) * plotHeight;

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-black/20">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-[240px] w-full sm:h-[300px]"
        role="img"
        aria-label="Live candlestick chart"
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
            strokeOpacity="0.65"
            strokeDasharray="3 5"
          />
        ))}
        {visible.map((candle, index) => {
          const x = padding + (index + 0.5) * step;
          const bullish = candle.close >= candle.open;
          const color = bullish ? '#10b981' : '#f43f5e';
          const top = y(Math.max(candle.open, candle.close));
          const bodyHeight = Math.max(1.5, Math.abs(y(candle.open) - y(candle.close)));
          return (
            <g key={`${candle.time}-${index}`} fill={color} stroke={color}>
              <line x1={x} x2={x} y1={y(candle.high)} y2={y(candle.low)} strokeWidth="1.5" />
              <rect x={x - bodyWidth / 2} y={top} width={bodyWidth} height={bodyHeight} rx="1" />
            </g>
          );
        })}
        <text x={width - padding} y={padding + 10} textAnchor="end" fill="currentColor" fontSize="11" className="text-muted-foreground">
          {formatPrice(maxPrice, precision)}
        </text>
        <text x={width - padding} y={height - padding} textAnchor="end" fill="currentColor" fontSize="11" className="text-muted-foreground">
          {formatPrice(minPrice, precision)}
        </text>
      </svg>
    </div>
  );
}

export function PercentageTerminal() {
  const { ws, isConnected, auth } = useDerivWSContext();
  const [symbols, setSymbols] = useState<ActiveSymbol[]>([]);
  const [selectedSymbol, setSelectedSymbol] = useState('');
  const [timeframe, setTimeframe] = useState<number>(60);
  const [candles, setCandles] = useState<Candle[]>([]);
  const [marketError, setMarketError] = useState<string | null>(null);
  const [chartError, setChartError] = useState<string | null>(null);
  const [chartLoading, setChartLoading] = useState(false);
  const [stake, setStake] = useState('1');
  const [direction, setDirection] = useState<'CALL' | 'PUT'>('CALL');
  const [duration, setDuration] = useState(1);
  const [entryTiming, setEntryTiming] = useState<'instant' | 'interval-end'>('instant');
  const [targetProfit, setTargetProfit] = useState('0.11');
  const [pendingEntryAt, setPendingEntryAt] = useState<number | null>(null);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const [isBuying, setIsBuying] = useState(false);
  const [activeContract, setActiveContract] = useState<ActiveContract | null>(null);
  const [liveProfit, setLiveProfit] = useState<number | null>(null);
  const [cashOutStatus, setCashOutStatus] = useState('Not active');
  const [entryStatus, setEntryStatus] = useState('Ready');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activity, setActivity] = useState<string[]>([]);
  const [botRunning, setBotRunning] = useState(false);
  const [botStatus, setBotStatus] = useState('Stopped');

  const pendingEntryRef = useRef<PendingEntry | null>(null);
  const buyingRef = useRef(false);
  const activeContractRef = useRef<ActiveContract | null>(null);
  const botRunningRef = useRef(false);
  const latestCandleRef = useRef<Candle | null>(null);
  const executeTradeRef = useRef<ExecuteTrade | null>(null);
  const botSettingsRef = useRef({
    stake,
    duration,
    currency: auth.activeAccount?.currency ?? '',
  });
  const targetProfitRef = useRef(0.11);
  const sellRequestedRef = useRef(new Set<number>());
  const settledContractsRef = useRef(new Set<number>());
  const contractSubscriptionsRef = useRef(new Map<number, () => Promise<void>>());

  const addActivity = useCallback((message: string) => {
    const time = new Date().toLocaleTimeString();
    setActivity((current) => [`${time} · ${message}`, ...current].slice(0, 60));
  }, []);

  const groupedSymbols = useMemo(() => {
    const groups = new Map<string, ActiveSymbol[]>();
    for (const symbol of symbols) {
      const market = symbol.market_display_name || symbol.market || 'Other';
      const submarket = symbol.submarket_display_name || symbol.submarket || 'Other';
      const label = `${market} · ${submarket}`;
      const group = groups.get(label) ?? [];
      group.push(symbol);
      groups.set(label, group);
    }
    return [...groups.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([label, group]) => ({
        label,
        symbols: group.sort((left, right) => readName(left).localeCompare(readName(right))),
      }));
  }, [symbols]);

  const selectedMarket = symbols.find((symbol) => symbol.underlying_symbol === selectedSymbol);
  const precision = pricePrecision(selectedMarket?.pip_size);
  const intervalLabel = TIMEFRAMES.find((item) => item.seconds === timeframe)?.label ?? '1m';
  const remainingSeconds = pendingEntryAt === null
    ? 0
    : Math.max(0, Math.ceil((pendingEntryAt - clockNow) / 1000));

  const parsedTargetProfit = targetProfit.trim() === '' ? Number.NaN : Number(targetProfit);
  botSettingsRef.current = {
    stake,
    duration,
    currency: auth.activeAccount?.currency ?? '',
  };
  if (Number.isFinite(parsedTargetProfit) && parsedTargetProfit >= 0) {
    targetProfitRef.current = parsedTargetProfit;
  }

  useEffect(() => {
    if (!ws || !isConnected) return;
    let disposed = false;
    setMarketError(null);
    ws.send<{ active_symbols?: ActiveSymbol[] }>({ active_symbols: 'full' })
      .then((response) => {
        if (disposed) return;
        const available = response.active_symbols ?? [];
        setSymbols(available);
        setSelectedSymbol((current) =>
          available.some((symbol) => symbol.underlying_symbol === current)
            ? current
            : available[0]?.underlying_symbol ?? ''
        );
        if (available.length === 0) setMarketError('No markets are currently available.');
      })
      .catch((cause: unknown) => {
        if (!disposed) {
          setMarketError(cause instanceof Error ? cause.message : 'Market list could not be loaded.');
        }
      });
    return () => {
      disposed = true;
    };
  }, [ws, isConnected]);

  useEffect(() => {
    if (!ws || !isConnected || !selectedSymbol) {
      setCandles([]);
      return;
    }
    let disposed = false;
    let unsubscribe: (() => Promise<void>) | null = null;
    latestCandleRef.current = null;
    setCandles([]);
    setChartLoading(true);
    setChartError(null);

    void (async () => {
      try {
        const history = await ws.send<{ candles?: unknown[] }>({
          ticks_history: selectedSymbol,
          end: 'latest',
          count: 150,
          style: 'candles',
          granularity: timeframe,
          adjust_start_time: 1,
        });
        if (disposed) return;
        const initial = (history.candles ?? [])
          .map((candle) => normalizeCandle(candle, timeframe))
          .filter((candle): candle is Candle => candle !== null)
          .sort((left, right) => left.time - right.time);
        latestCandleRef.current = initial.at(-1) ?? null;
        setCandles(initial);

        const subscription = await ws.subscribe(
          {
            ticks_history: selectedSymbol,
            end: 'latest',
            count: 1,
            style: 'candles',
            granularity: timeframe,
            adjust_start_time: 1,
          },
          (data) => {
            if (disposed || typeof data.ohlc !== 'object' || data.ohlc === null) return;
            const update = normalizeCandle(data.ohlc, timeframe);
            if (!update) return;

            const previous = latestCandleRef.current;
            if (!previous || update.time === previous.time) {
              if (!previous || update.time >= previous.time) {
                latestCandleRef.current = previous
                  ? mergeCandle([previous], update)[0]
                  : update;
              }
            } else if (update.time > previous.time) {
              latestCandleRef.current = update;
              if (
                botRunningRef.current &&
                update.time - previous.time === timeframe &&
                !buyingRef.current &&
                !activeContractRef.current &&
                !pendingEntryRef.current
              ) {
                if (previous.close === previous.open) {
                  setBotStatus(`Doji skipped · waiting for ${intervalLabel} candle close`);
                  addActivity(`Doji ${intervalLabel} candle skipped · waiting for the next close.`);
                } else {
                  const settings = botSettingsRef.current;
                  const amount = Number(settings.stake);
                  if (!Number.isFinite(amount) || amount <= 0 || !settings.currency) {
                    setBotStatus('Invalid trade settings · waiting for next candle close');
                    setErrorMessage('Bot entry skipped: enter a valid stake and use an active account with a currency.');
                    addActivity('Bot entry skipped · invalid stake or account currency.');
                  } else {
                    const tradeSettings: TradeSettings = {
                      symbol: selectedSymbol,
                      direction: previous.close > previous.open ? 'PUT' : 'CALL',
                      stake: amount,
                      duration: settings.duration,
                      currency: settings.currency,
                    };
                    const directionLabel = tradeSettings.direction === 'CALL' ? 'Rise' : 'Fall';
                    setBotStatus(`Entering ${directionLabel} · ${intervalLabel} candle`);
                    addActivity(
                      `${intervalLabel} candle closed ${previous.close > previous.open ? 'bullish' : 'bearish'} · entering ${directionLabel} on the next candle.`
                    );
                    const executeTrade = executeTradeRef.current;
                    if (executeTrade) void executeTrade(tradeSettings);
                  }
                }
              } else if (
                botRunningRef.current &&
                update.time - previous.time !== timeframe &&
                !buyingRef.current &&
                !activeContractRef.current &&
                !pendingEntryRef.current
              ) {
                setBotStatus(`Candle gap · waiting for ${intervalLabel} candle close`);
              }
            }

            setCandles((current) => mergeCandle(current, update));
          }
        );
        if (disposed) {
          void subscription.unsubscribe();
          return;
        }
        unsubscribe = subscription.unsubscribe;
        setChartLoading(false);
      } catch (cause: unknown) {
        if (!disposed) {
          setChartLoading(false);
          setChartError(cause instanceof Error ? cause.message : 'Candle data could not be loaded.');
        }
      }
    })();

    return () => {
      disposed = true;
      if (unsubscribe) void unsubscribe();
    };
  }, [addActivity, intervalLabel, ws, isConnected, selectedSymbol, timeframe]);

  useEffect(() => {
    if (pendingEntryAt === null) return;
    const timer = setInterval(() => setClockNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [pendingEntryAt]);

  const executeTrade = useCallback(async (settings: TradeSettings) => {
    if (!ws || !isConnected || buyingRef.current || activeContractRef.current) return;
    buyingRef.current = true;
    setIsBuying(true);
    setErrorMessage(null);
    setEntryStatus('Requesting trade proposal');
    addActivity(`Requesting ${settings.direction === 'CALL' ? 'Rise' : 'Fall'} · ${settings.symbol} · ${settings.duration} min.`);

    try {
      const proposalResponse = await ws.send<ProposalResponse>({
        proposal: 1,
        amount: settings.stake,
        basis: 'stake',
        contract_type: settings.direction,
        currency: settings.currency,
        duration: settings.duration,
        duration_unit: 'm',
        underlying_symbol: settings.symbol,
      });
      const proposal = proposalResponse.proposal;
      if (!proposal?.id || !Number.isFinite(proposal.ask_price)) {
        throw new Error('Deriv did not return a valid Rise/Fall proposal.');
      }

      const buyResponse = await ws.send<BuyResponse>({
        buy: proposal.id,
        price: proposal.ask_price,
      });
      const contractId = buyResponse.buy?.contract_id;
      if (!contractId || !Number.isFinite(contractId)) {
        throw new Error('Deriv did not return a valid contract ID.');
      }
      const contract: ActiveContract = {
        contractId,
        symbol: settings.symbol,
        direction: settings.direction,
        buyPrice: Number(buyResponse.buy?.buy_price ?? proposal.ask_price),
      };
      activeContractRef.current = contract;
      setActiveContract(contract);
      setLiveProfit(0);
      setCashOutStatus('Monitoring target');
      setEntryStatus('Contract open');
      if (botRunningRef.current) {
        setBotStatus(`Trade open · waiting for ${intervalLabel} candle close`);
      }
      addActivity(`Contract ${contractId} opened · target profit ${targetProfitRef.current.toFixed(2)} ${settings.currency}.`);

      const subscription = await ws.subscribe(
        { proposal_open_contract: 1, contract_id: contractId },
        (data) => {
          if (data.msg_type !== 'proposal_open_contract' || typeof data.proposal_open_contract !== 'object' || data.proposal_open_contract === null) {
            return;
          }
          const update = data.proposal_open_contract as Record<string, unknown>;
          const updatedId = Number(update.contract_id);
          if (updatedId !== contractId) return;

          const profit = Number(update.profit);
          if (Number.isFinite(profit) && activeContractRef.current?.contractId === contractId) {
            setLiveProfit(profit);
          }

          const closed =
            Number(update.is_sold) === 1 ||
            Number(update.is_expired) === 1 ||
            (typeof update.status === 'string' && update.status !== 'open');
          if (closed) {
            if (settledContractsRef.current.has(contractId)) return;
            settledContractsRef.current.add(contractId);
            const sold = Number(update.is_sold) === 1;
            addActivity(`Contract ${contractId} ${sold ? 'cashed out' : 'closed or expired'} · profit ${Number.isFinite(profit) ? profit.toFixed(2) : 'unavailable'}.`);
            if (activeContractRef.current?.contractId === contractId) {
              activeContractRef.current = null;
              setActiveContract(null);
              setCashOutStatus(sold ? 'Cashed out' : 'Closed at expiry');
              setEntryStatus('Ready');
              if (botRunningRef.current) {
                setBotStatus(`Trade closed · waiting for ${intervalLabel} candle close`);
              }
            }
            const closeSubscription = contractSubscriptionsRef.current.get(contractId);
            contractSubscriptionsRef.current.delete(contractId);
            if (closeSubscription) void closeSubscription();
            return;
          }

          const canSell = Number(update.is_valid_to_sell) === 1;
          if (
            Number.isFinite(profit) &&
            profit >= targetProfitRef.current &&
            canSell &&
            activeContractRef.current?.contractId === contractId &&
            !sellRequestedRef.current.has(contractId)
          ) {
            sellRequestedRef.current.add(contractId);
            setCashOutStatus('Selling at target');
            addActivity(`Target reached · sending sell for contract ${contractId}.`);
            const bidPrice = Number(update.bid_price);
            void ws.send({
              sell: contractId,
              price: Number.isFinite(bidPrice) && bidPrice > 0 ? String(bidPrice) : 0,
            }).then(() => {
              if (activeContractRef.current?.contractId === contractId) {
                setCashOutStatus('Sell sent · awaiting confirmation');
              }
              addActivity(`Sell request accepted for contract ${contractId}.`);
            }).catch((cause: unknown) => {
              const message = cause instanceof Error ? cause.message : 'Sell request failed.';
              if (activeContractRef.current?.contractId === contractId) {
                setCashOutStatus('Sell failed');
                setErrorMessage(message);
              }
              addActivity(`Sell failed for contract ${contractId} · ${message}`);
            });
          }
        }
      );
      if (settledContractsRef.current.has(contractId)) {
        void subscription.unsubscribe();
      } else {
        contractSubscriptionsRef.current.set(contractId, subscription.unsubscribe);
      }
    } catch (cause: unknown) {
      const message = cause instanceof Error ? cause.message : 'Trade execution failed.';
      const openedContract = activeContractRef.current;
      if (openedContract) {
        setErrorMessage(`Contract ${openedContract.contractId} opened, but live monitoring failed: ${message}`);
        setEntryStatus('Contract open · monitoring unavailable');
        setCashOutStatus('Monitoring unavailable');
        if (botRunningRef.current) {
          setBotStatus(`Trade open · monitoring unavailable`);
        }
        addActivity(`Contract ${openedContract.contractId} opened but its live stream failed · ${message}`);
      } else {
        setErrorMessage(message);
        setEntryStatus('Trade failed');
        setCashOutStatus('Not active');
        if (botRunningRef.current) {
          setBotStatus(`Trade failed · waiting for ${intervalLabel} candle close`);
        }
        addActivity(`Trade failed · ${message}`);
      }
    } finally {
      buyingRef.current = false;
      setIsBuying(false);
    }
  }, [addActivity, intervalLabel, isConnected, ws]);

  executeTradeRef.current = executeTrade;

  const startBot = useCallback(() => {
    if (!ws || !isConnected) {
      setErrorMessage('Connect to Deriv before starting the bot.');
      return;
    }
    if (!auth.wsUrl || !auth.activeAccount) {
      setErrorMessage('Log in to your Deriv account before starting the bot.');
      return;
    }
    if (!selectedSymbol) {
      setErrorMessage('Select an available market before starting the bot.');
      return;
    }
    if (pendingEntryRef.current || buyingRef.current || botRunningRef.current) return;

    const amount = Number(stake);
    const target = Number(targetProfit);
    if (!Number.isFinite(amount) || amount <= 0) {
      setErrorMessage('Stake must be greater than zero.');
      return;
    }
    if (!Number.isFinite(target) || target < 0) {
      setErrorMessage('Target profit must be zero or greater.');
      return;
    }
    if (!auth.activeAccount.currency) {
      setErrorMessage('The active Deriv account has no currency available.');
      return;
    }

    botRunningRef.current = true;
    setBotRunning(true);
    setErrorMessage(null);
    setBotStatus(`Waiting for ${intervalLabel} candle close`);
    addActivity(`Bot started · waiting for the active ${intervalLabel} candle to close.`);
  }, [
    addActivity,
    auth.activeAccount,
    auth.wsUrl,
    intervalLabel,
    isConnected,
    selectedSymbol,
    stake,
    targetProfit,
    ws,
  ]);

  const stopBot = useCallback(() => {
    if (!botRunningRef.current) return;
    botRunningRef.current = false;
    setBotRunning(false);
    setBotStatus('Stopped');
    addActivity('Bot stopped · no further automatic entries will be placed.');
  }, [addActivity]);

  const cancelPendingEntry = useCallback(() => {
    if (!pendingEntryRef.current) return;
    clearTimeout(pendingEntryRef.current.timer);
    pendingEntryRef.current = null;
    setPendingEntryAt(null);
    setEntryStatus('Entry cancelled');
    addActivity('Scheduled entry cancelled.');
  }, [addActivity]);

  const startTrade = useCallback(() => {
    if (!ws || !isConnected) {
      setErrorMessage('Connect to Deriv before starting a trade.');
      return;
    }
    if (!auth.wsUrl || !auth.activeAccount) {
      setErrorMessage('Log in to your Deriv account before starting a trade.');
      return;
    }
    if (!selectedSymbol) {
      setErrorMessage('Select an available market before starting a trade.');
      return;
    }
    if (pendingEntryRef.current || buyingRef.current || activeContractRef.current) return;

    const amount = Number(stake);
    const target = Number(targetProfit);
    if (!Number.isFinite(amount) || amount <= 0) {
      setErrorMessage('Stake must be greater than zero.');
      return;
    }
    if (!Number.isFinite(target) || target < 0) {
      setErrorMessage('Target profit must be zero or greater.');
      return;
    }
    if (!auth.activeAccount.currency) {
      setErrorMessage('The active Deriv account has no currency available.');
      return;
    }

    const settings: TradeSettings = {
      symbol: selectedSymbol,
      direction,
      stake: amount,
      duration,
      currency: auth.activeAccount.currency,
    };
    setErrorMessage(null);
    setCashOutStatus('Not active');
    if (entryTiming === 'instant') {
      setEntryStatus('Entering immediately');
      void executeTrade(settings);
      return;
    }

    const intervalSeconds = timeframe;
    const nextBoundary = (Math.floor(Date.now() / 1000 / intervalSeconds) + 1) * intervalSeconds;
    const waitMs = Math.max(0, nextBoundary * 1000 - Date.now());
    const timer = setTimeout(() => {
      if (pendingEntryRef.current?.timer !== timer) return;
      pendingEntryRef.current = null;
      setPendingEntryAt(null);
      setEntryStatus('Selected interval finished · entering');
      addActivity(`Selected ${intervalLabel} interval finished · entering ${settings.symbol}.`);
      void executeTrade(settings);
    }, waitMs);
    pendingEntryRef.current = { timer };
    setPendingEntryAt(nextBoundary * 1000);
    setEntryStatus(`Waiting for ${intervalLabel} interval to finish`);
    addActivity(`Entry scheduled for the end of the current ${intervalLabel} interval.`);
  }, [
    addActivity,
    auth.activeAccount,
    auth.wsUrl,
    direction,
    duration,
    entryTiming,
    executeTrade,
    intervalLabel,
    isConnected,
    selectedSymbol,
    stake,
    targetProfit,
    timeframe,
    ws,
  ]);

  useEffect(() => () => {
    botRunningRef.current = false;
    if (pendingEntryRef.current) clearTimeout(pendingEntryRef.current.timer);
    for (const unsubscribe of contractSubscriptionsRef.current.values()) void unsubscribe();
    contractSubscriptionsRef.current.clear();
  }, []);

  return (
    <main className="mx-auto flex w-full max-w-7xl flex-col gap-4 px-3 py-4 sm:px-4">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-primary sm:text-2xl">Percentage</h2>
        <p className="mt-1 text-sm text-muted-foreground">Live multi-timeframe chart and Rise/Fall trading</p>
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.7fr)_minmax(320px,0.9fr)]">
        <Card>
          <CardHeader className="gap-3 sm:flex-row sm:items-center sm:justify-between">
            <CardTitle className="text-base">
              {selectedMarket ? `${readName(selectedMarket)} · ${selectedSymbol}` : 'Market chart'}
            </CardTitle>
            <label className="sr-only" htmlFor="percentage-market">Market</label>
            <select
              id="percentage-market"
              value={selectedSymbol}
              onChange={(event) => setSelectedSymbol(event.target.value)}
              disabled={!isConnected || symbols.length === 0 || pendingEntryAt !== null}
              className="h-10 min-w-0 rounded-md border border-input bg-background px-3 text-sm text-foreground"
            >
              {groupedSymbols.map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.symbols.map((symbol) => (
                    <option key={symbol.underlying_symbol} value={symbol.underlying_symbol}>
                      {readName(symbol)} ({symbol.underlying_symbol})
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-wrap gap-2" role="group" aria-label="Chart timeframe">
              {TIMEFRAMES.map((item) => (
                <Button
                  key={item.seconds}
                  type="button"
                  size="sm"
                  variant={timeframe === item.seconds ? 'default' : 'outline'}
                  onClick={() => setTimeframe(item.seconds)}
                  disabled={pendingEntryAt !== null}
                  aria-pressed={timeframe === item.seconds}
                >
                  {item.label}
                </Button>
              ))}
            </div>
            {chartLoading && <p className="text-xs text-muted-foreground">Loading live candles…</p>}
            {marketError && <p role="alert" className="text-sm text-destructive">{marketError}</p>}
            {chartError && <p role="alert" className="text-sm text-destructive">{chartError}</p>}
            <CandleChart candles={candles} precision={precision} />
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>{isConnected ? 'Live feed connected' : 'Waiting for Deriv connection'}</span>
              <span>{candles.length ? `${candles.length} candles · ${intervalLabel}` : 'No candle history'}</span>
              {candles.at(-1) && <span>Last close {formatPrice(candles.at(-1)!.close, precision)}</span>}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Trade controls</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1 text-sm">
                <span className="text-muted-foreground">Stake ({auth.activeAccount?.currency ?? 'account currency'})</span>
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={stake}
                  onChange={(event) => setStake(event.target.value)}
                  disabled={pendingEntryAt !== null || isBuying}
                  className="h-10 w-full rounded-md border border-input bg-background px-3 text-foreground"
                />
              </label>
              <label className="space-y-1 text-sm">
                <span className="text-muted-foreground">Duration</span>
                <select
                  value={duration}
                  onChange={(event) => setDuration(Number(event.target.value))}
                  disabled={pendingEntryAt !== null || isBuying}
                  className="h-10 w-full rounded-md border border-input bg-background px-3 text-foreground"
                >
                  {TRADE_DURATIONS.map((minutes) => (
                    <option key={minutes} value={minutes}>{minutes} min</option>
                  ))}
                </select>
              </label>
            </div>

            <div className="space-y-2">
              <span className="text-sm text-muted-foreground">Direction</span>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant={direction === 'CALL' ? 'default' : 'outline'}
                  onClick={() => setDirection('CALL')}
                  disabled={pendingEntryAt !== null || isBuying}
                  aria-pressed={direction === 'CALL'}
                >
                  Rise
                </Button>
                <Button
                  type="button"
                  variant={direction === 'PUT' ? 'destructive' : 'outline'}
                  onClick={() => setDirection('PUT')}
                  disabled={pendingEntryAt !== null || isBuying}
                  aria-pressed={direction === 'PUT'}
                >
                  Fall
                </Button>
              </div>
            </div>

            <div className="space-y-2">
              <span className="text-sm text-muted-foreground">Entry timing</span>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={entryTiming === 'instant' ? 'secondary' : 'outline'}
                  onClick={() => setEntryTiming('instant')}
                  disabled={pendingEntryAt !== null || isBuying}
                  aria-pressed={entryTiming === 'instant'}
                >
                  Instant
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={entryTiming === 'interval-end' ? 'secondary' : 'outline'}
                  onClick={() => setEntryTiming('interval-end')}
                  disabled={pendingEntryAt !== null || isBuying}
                  aria-pressed={entryTiming === 'interval-end'}
                >
                  After {intervalLabel} closes
                </Button>
              </div>
            </div>

            <label className="block space-y-1 text-sm">
              <span className="text-muted-foreground">Target profit / cash-out</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={targetProfit}
                onChange={(event) => setTargetProfit(event.target.value)}
                disabled={pendingEntryAt !== null || isBuying}
                className="h-10 w-full rounded-md border border-input bg-background px-3 text-foreground"
              />
            </label>

            {pendingEntryAt !== null ? (
              <Button type="button" className="w-full" variant="outline" onClick={cancelPendingEntry}>
                Cancel entry · {remainingSeconds}s
              </Button>
            ) : (
              <Button
                type="button"
                className="w-full"
                onClick={startTrade}
                disabled={!isConnected || isBuying || !!activeContract}
              >
                {isBuying ? 'Placing trade…' : activeContract ? `Contract ${activeContract.contractId} open` : 'Start Rise/Fall trade'}
              </Button>
            )}

            <div className="space-y-2 rounded-lg border border-border p-3">
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  onClick={startBot}
                  disabled={!isConnected || botRunning || isBuying || pendingEntryAt !== null}
                >
                  Start Bot
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={stopBot}
                  disabled={!botRunning}
                >
                  Stop Bot
                </Button>
              </div>
              <p className="text-xs text-muted-foreground" aria-live="polite">
                Bot: {botStatus}
              </p>
            </div>

            {errorMessage && <p role="alert" className="text-sm text-destructive">{errorMessage}</p>}
            <div className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-black/10 p-3 text-sm">
              <div>
                <p className="text-xs text-muted-foreground">Entry status</p>
                <p className="mt-1 font-medium">{entryStatus}</p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Cash-out status</p>
                <p className="mt-1 font-medium">{cashOutStatus}</p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Live profit</p>
                <p className={`mt-1 font-semibold tabular-nums ${liveProfit !== null && liveProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {liveProfit === null ? '—' : `${liveProfit.toFixed(2)} ${auth.activeAccount?.currency ?? ''}`}
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Active contract</p>
                <p className="mt-1 font-medium tabular-nums">{activeContract?.contractId ?? '—'}</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Activity</CardTitle>
        </CardHeader>
        <CardContent>
          {activity.length === 0 ? (
            <p className="text-sm text-muted-foreground">Trade and cash-out activity will appear here.</p>
          ) : (
            <ol className="max-h-52 space-y-2 overflow-y-auto text-sm">
              {activity.map((item, index) => (
                <li key={`${index}-${item}`} className="border-b border-border/60 pb-2 last:border-0">
                  {item}
                </li>
              ))}
            </ol>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
