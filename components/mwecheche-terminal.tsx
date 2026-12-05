'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ActiveSymbol, BuyResponse, ProposalResponse } from '@deriv/core';
import { useDerivWSContext } from '@/components/custom/deriv-ws-provider';
import { getLastDigit, pipSizeFromPip } from '@/lib/digit-stats';

const VOLATILITY_SYMBOLS = [
  '1HZ10V',
  '1HZ25V',
  '1HZ50V',
  '1HZ75V',
  '1HZ100V',
  'R_10',
  'R_25',
  'R_50',
  'R_75',
  'R_100',
] as const;

type StreamStatus = 'reconnecting' | 'connecting' | 'connected' | 'streaming';
type LogTone = 'neutral' | 'positive' | 'negative';

interface BotConfig {
  digit: number;
  enabled: boolean;
  stake: string;
  hits: number;
  lastResult: number | null;
}

interface TradeLogEntry {
  id: number;
  text: string;
  time: string;
  tone: LogTone;
}

interface ParsedTick {
  symbol: string;
  quote: number;
  epoch: number;
  pipSize?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getParsedTick(data: Record<string, unknown>): ParsedTick | null {
  if (!isRecord(data.tick)) return null;
  const { symbol, quote, epoch, pip_size: pipSize } = data.tick;
  if (typeof symbol !== 'string' || typeof quote !== 'number' || typeof epoch !== 'number') {
    return null;
  }
  return {
    symbol,
    quote,
    epoch,
    ...(typeof pipSize === 'number' ? { pipSize } : {}),
  };
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unexpected WebSocket error.';
}

function formatClock(epoch: number): string {
  return new Date(epoch * 1000).toLocaleTimeString();
}

function createBots(): BotConfig[] {
  return Array.from({ length: 10 }, (_, digit) => ({
    digit,
    enabled: true,
    stake: '1',
    hits: 0,
    lastResult: null,
  }));
}

export function MwechecheTerminal({
  symbols,
  activeSymbol,
  onSymbolChange,
  onSymbolLockChange,
  symbolLockedByOtherMode = false,
  isActive = false,
}: {
  symbols: ActiveSymbol[];
  activeSymbol: ActiveSymbol | null;
  onSymbolChange: (symbol: string) => void;
  onSymbolLockChange: (locked: boolean) => void;
  symbolLockedByOtherMode?: boolean;
  isActive?: boolean;
}) {
  const { ws, isConnected, auth } = useDerivWSContext();
  const symbol = activeSymbol?.underlying_symbol ?? '1HZ10V';
  const [bots, setBots] = useState<BotConfig[]>(createBots);
  const [masterRunning, setMasterRunning] = useState(false);
  const [takeProfit, setTakeProfit] = useState('10');
  const [stopLoss, setStopLoss] = useState('10');
  const [profit, setProfit] = useState(0);
  const [latestDigit, setLatestDigit] = useState<number | null>(null);
  const [latestEpoch, setLatestEpoch] = useState<number | null>(null);
  const [tickCount, setTickCount] = useState(0);
  const [digits, setDigits] = useState<number[]>([]);
  const [activeTrades, setActiveTrades] = useState(0);
  const [tradeCounts, setTradeCounts] = useState<number[]>(() => Array(10).fill(0));
  const [streamStatus, setStreamStatus] = useState<StreamStatus>('reconnecting');
  const [log, setLog] = useState<TradeLogEntry[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const botsRef = useRef(bots);
  const masterRunningRef = useRef(false);
  const profitRef = useRef(0);
  const limitsRef = useRef({ takeProfit: Number(takeProfit), stopLoss: Number(stopLoss) });
  const activeTradesRef = useRef(0);
  const tickCountRef = useRef(0);
  const logIdRef = useRef(0);

  botsRef.current = bots;
  limitsRef.current = { takeProfit: Number(takeProfit), stopLoss: Number(stopLoss) };

  const pipSizes = useMemo(
    () => new Map(symbols.map((item) => [item.underlying_symbol, item.pip_size])),
    [symbols]
  );
  const addLog = useCallback((text: string, tone: LogTone = 'neutral') => {
    const entry = {
      id: ++logIdRef.current,
      text,
      time: new Date().toLocaleTimeString(),
      tone,
    };
    setLog((current) => [entry, ...current].slice(0, 100));
  }, []);

  const updateBot = useCallback((digit: number, patch: Partial<BotConfig>) => {
    const nextBots = botsRef.current.map((bot) =>
      bot.digit === digit ? { ...bot, ...patch } : bot
    );
    botsRef.current = nextBots;
    setBots(nextBots);
  }, []);

  const updateTradeCount = useCallback((digit: number, change: 1 | -1) => {
    activeTradesRef.current = Math.max(0, activeTradesRef.current + change);
    setActiveTrades(activeTradesRef.current);
    setTradeCounts((current) =>
      current.map((count, index) => (index === digit ? Math.max(0, count + change) : count))
    );
  }, []);

  useEffect(() => {
    onSymbolLockChange(masterRunning || activeTrades > 0);
    return () => onSymbolLockChange(false);
  }, [activeTrades, masterRunning, onSymbolLockChange]);

  useEffect(() => {
    if (!isActive) return;
    const socket = ws;
    if (!socket || !isConnected) {
      setStreamStatus('reconnecting');
      return;
    }

    let disposed = false;
    let unsubscribe: (() => Promise<void>) | null = null;
    const pipSize = pipSizeFromPip(pipSizes.get(symbol) ?? 0.01);
    tickCountRef.current = 0;
    setTickCount(0);
    setLatestDigit(null);
    setLatestEpoch(null);
    setDigits([]);
    setStreamStatus('connecting');
    setErrorMessage(null);

    const startStream = async () => {
      try {
        const subscription = await socket.subscribe({ ticks: symbol }, (data) => {
          if (disposed || data.msg_type !== 'tick') return;
          const tick = getParsedTick(data);
          if (!tick || tick.symbol !== symbol) return;

          const digit = getLastDigit(tick.quote, tick.pipSize ?? pipSize);
          const currentTick = tickCountRef.current + 1;
          tickCountRef.current = currentTick;
          setTickCount(currentTick);
          setLatestDigit(digit);
          setLatestEpoch(tick.epoch);
          setDigits((current) => [...current, digit].slice(-100));
          setStreamStatus('streaming');
          const nextBots = botsRef.current.map((bot) =>
            bot.digit === digit ? { ...bot, hits: bot.hits + 1 } : bot
          );
          botsRef.current = nextBots;
          setBots(nextBots);
          addLog(`Tick ${currentTick} · digit ${digit} hit Bot ${digit}.`);

          const bot = botsRef.current[digit];
          if (masterRunningRef.current && bot.enabled) {
            void executeTrade(digit, Number(bot.stake), currentTick);
          } else if (masterRunningRef.current) {
            addLog(`Bot ${digit} is disabled · no trade opened.`);
          }
        });

        if (disposed) {
          await subscription.unsubscribe();
          return;
        }
        unsubscribe = subscription.unsubscribe;
        setStreamStatus(tickCountRef.current > 0 ? 'streaming' : 'connected');
      } catch (error) {
        if (disposed) return;
        const message = getErrorMessage(error);
        setStreamStatus('reconnecting');
        setErrorMessage(message);
        addLog(`Tick stream failed · ${message}.`, 'negative');
      }
    };

    const executeTrade = async (digit: number, stake: number, tick: number) => {
      const currentBot = botsRef.current[digit];
      if (!masterRunningRef.current || !currentBot.enabled) return;
      if (!auth.wsUrl) {
        setErrorMessage('Log in to your Deriv account before starting the bots.');
        return;
      }
      if (!Number.isFinite(stake) || stake < 0.35) {
        addLog(`Bot ${digit} trade skipped · stake must be at least $0.35.`, 'negative');
        return;
      }

      updateTradeCount(digit, 1);
      setErrorMessage(null);
      addLog(`Bot ${digit} · opening DIGITDIFF for digit ${digit} · tick ${tick} · stake $${stake.toFixed(2)}.`);
      let finished = false;
      let unsubscribeContract: (() => Promise<void>) | null = null;
      const finish = () => {
        if (finished) return;
        finished = true;
        updateTradeCount(digit, -1);
        if (unsubscribeContract) {
          void unsubscribeContract().catch((error: unknown) => {
            addLog(`Bot ${digit} contract stream close failed · ${getErrorMessage(error)}.`, 'negative');
          });
        }
      };

      try {
        const proposalResponse = await socket.send<ProposalResponse>({
          proposal: 1,
          amount: stake,
          basis: 'stake',
          contract_type: 'DIGITDIFF',
          currency: 'USD',
          duration: 1,
          duration_unit: 't',
          underlying_symbol: symbol,
          barrier: String(digit),
        });
        const proposal = proposalResponse.proposal;
        if (!proposal?.id || !Number.isFinite(proposal.ask_price)) {
          throw new Error('Deriv did not return a valid proposal for the purchase.');
        }
        if (!masterRunningRef.current || !botsRef.current[digit].enabled) {
          addLog(`Bot ${digit} entry cancelled · bot was stopped before purchase.`);
          finish();
          return;
        }

        const response = await socket.send<BuyResponse>({
          buy: proposal.id,
          price: String(proposal.ask_price),
        });
        const contractId = response.buy?.contract_id;
        if (!contractId) throw new Error('Deriv did not return a contract ID for the purchase.');
        addLog(`Bot ${digit} · DIGITDIFF contract #${contractId} opened.`, 'positive');

        let settled = false;
        const subscription = await socket.subscribe(
          { proposal_open_contract: 1, contract_id: contractId },
          (data) => {
            if (settled || !isRecord(data.proposal_open_contract)) return;
            const contract = data.proposal_open_contract;
            const closed =
              contract.is_sold === 1 ||
              contract.is_expired === 1 ||
              (typeof contract.status === 'string' && contract.status !== 'open');
            if (!closed) return;

            settled = true;
            const result = Number(contract.profit ?? 0);
            const settledProfit = Number.isFinite(result) ? result : 0;
            const nextProfit = profitRef.current + settledProfit;
            profitRef.current = nextProfit;
            setProfit(nextProfit);
            updateBot(digit, { lastResult: settledProfit });
            addLog(
              `Bot ${digit} ${settledProfit > 0 ? 'WIN' : 'LOSS'} · contract #${contractId} · P/L ${settledProfit >= 0 ? '+' : ''}$${settledProfit.toFixed(2)} · session ${nextProfit >= 0 ? '+' : ''}$${nextProfit.toFixed(2)}.`,
              settledProfit > 0 ? 'positive' : 'negative'
            );

            const { takeProfit: target, stopLoss: limit } = limitsRef.current;
            if (masterRunningRef.current && target > 0 && nextProfit >= target) {
              masterRunningRef.current = false;
              setMasterRunning(false);
              addLog(
                `TAKE PROFIT reached · session P/L $${nextProfit.toFixed(2)} met TP $${target.toFixed(2)}. Master stopped; all bots halted from opening trades.`,
                'positive'
              );
            } else if (masterRunningRef.current && limit > 0 && nextProfit <= -limit) {
              masterRunningRef.current = false;
              setMasterRunning(false);
              addLog(
                `STOP LOSS reached · session P/L $${nextProfit.toFixed(2)} reached SL -$${limit.toFixed(2)}. Master stopped; all bots halted from opening trades.`,
                'negative'
              );
            }
            finish();
          }
        );
        unsubscribeContract = subscription.unsubscribe;
        if (settled) await subscription.unsubscribe();
      } catch (error) {
        const message = getErrorMessage(error);
        setErrorMessage(message);
        addLog(`Bot ${digit} trade failed · ${message}.`, 'negative');
        finish();
      }
    };

    void startStream();
    return () => {
      disposed = true;
      if (unsubscribe) {
        void unsubscribe().catch((error: unknown) => {
          addLog(`Tick stream close failed · ${getErrorMessage(error)}.`, 'negative');
        });
      }
      setStreamStatus('reconnecting');
    };
  }, [
    addLog,
    auth.wsUrl,
    isActive,
    isConnected,
    pipSizes,
    symbol,
    updateBot,
    updateTradeCount,
    ws,
  ]);

  const startOrStop = () => {
    if (masterRunningRef.current) {
      masterRunningRef.current = false;
      setMasterRunning(false);
      addLog('Master stopped · bots will not open new trades.');
      return;
    }
    if (!isConnected || !ws) {
      setErrorMessage('Wait for the Deriv WebSocket connection before starting.');
      return;
    }
    if (!auth.wsUrl) {
      setErrorMessage('Log in to your Deriv account before starting the bots.');
      return;
    }
    if (activeTradesRef.current > 0) {
      setErrorMessage('Wait for open bot contracts to settle before starting a new session.');
      return;
    }
    const enabledBots = botsRef.current.filter((bot) => bot.enabled);
    if (enabledBots.length === 0) {
      setErrorMessage('Enable at least one bot before starting.');
      return;
    }
    if (enabledBots.some((bot) => !Number.isFinite(Number(bot.stake)) || Number(bot.stake) < 0.35)) {
      setErrorMessage('Each enabled bot needs a valid stake of at least $0.35.');
      return;
    }
    const target = Number(takeProfit);
    const limit = Number(stopLoss);
    if (!Number.isFinite(target) || target < 0 || !Number.isFinite(limit) || limit < 0) {
      setErrorMessage('Take Profit and Stop Loss must be zero or greater.');
      return;
    }

    profitRef.current = 0;
    setProfit(0);
    setErrorMessage(null);
    masterRunningRef.current = true;
    setMasterRunning(true);
    addLog(
      `Master started on ${symbol} · ${enabledBots.length} bot${enabledBots.length === 1 ? '' : 's'} enabled · TP $${target.toFixed(2)} · SL $${limit.toFixed(2)}.`,
      'positive'
    );
  };

  const setThreshold = (field: 'takeProfit' | 'stopLoss', value: string) => {
    if (field === 'takeProfit') setTakeProfit(value);
    else setStopLoss(value);
    limitsRef.current = {
      ...limitsRef.current,
      [field]: value === '' ? 0 : Number(value),
    };
  };

  const statusText = !isConnected
    ? 'Reconnecting'
    : streamStatus === 'streaming'
      ? 'Connected · Live'
      : 'Connected';
  const selectedMarketName =
    symbols.find((item) => item.underlying_symbol === symbol)?.underlying_symbol_name ?? symbol;
  const netTone = profit >= 0 ? 'text-emerald-400' : 'text-red-400';

  return (
    <section className="mx-auto w-full max-w-7xl px-3 py-3 sm:px-4 sm:py-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-primary">Burnitor Trader</p>
          <h2 className="text-xl font-bold text-foreground sm:text-2xl">Mwecheche · DIFFERS Bots</h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 text-sm">
            <span className={`h-2 w-2 rounded-full ${isConnected ? 'bg-emerald-400' : 'animate-pulse bg-amber-400'}`} />
            {statusText}
          </span>
          <span className="rounded-full border border-border bg-card px-3 py-1.5 text-sm text-muted-foreground">
            {symbol}
          </span>
        </div>
      </div>

      <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded-xl border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">Active market</p>
          <p className="mt-1 truncate font-semibold text-foreground">{selectedMarketName}</p>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">Ticks received</p>
          <p className="mt-1 font-semibold tabular-nums text-primary">{tickCount.toLocaleString()}</p>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">Latest digit</p>
          <p className="mt-1 font-semibold tabular-nums text-foreground">{latestDigit ?? '--'}</p>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">Open contracts</p>
          <p className="mt-1 font-semibold tabular-nums text-foreground">{activeTrades}</p>
        </div>
      </div>

      {errorMessage && (
        <div role="alert" className="mb-4 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-300">
          {errorMessage}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(320px,0.65fr)]">
        <section className="rounded-xl border border-border bg-card p-4">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-semibold text-foreground">Bot 0–9 per-tick engine</h3>
              <p className="text-xs text-muted-foreground">
                Every tick routes its last digit to the matching bot for a one-tick DIGITDIFF contract.
              </p>
            </div>
            <label className="min-w-52 space-y-1 text-xs text-muted-foreground">
              Market
              <select
                className="h-10 w-full rounded-md border border-border bg-background px-2 text-sm text-foreground disabled:opacity-60"
                value={symbol}
                disabled={masterRunning || activeTrades > 0 || symbolLockedByOtherMode}
                onChange={(event) => onSymbolChange(event.target.value)}
              >
                {symbols.length > 0
                  ? symbols.map((item) => (
                      <option key={item.underlying_symbol} value={item.underlying_symbol}>
                        {item.underlying_symbol_name}
                      </option>
                    ))
                  : VOLATILITY_SYMBOLS.map((item) => (
                      <option key={item} value={item}>{item}</option>
                    ))}
              </select>
            </label>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {bots.map((bot) => {
              const isHit = latestDigit === bot.digit && latestEpoch !== null;
              const status = !bot.enabled
                ? 'Disabled'
                : masterRunning
                  ? tradeCounts[bot.digit] > 0
                    ? `Trading · ${tradeCounts[bot.digit]} open`
                    : 'Live · waiting for hit'
                  : 'Paused';
              return (
                <article
                  key={bot.digit}
                  className={`rounded-lg border p-3 transition-colors ${
                    isHit ? 'border-primary bg-primary/10' : 'border-border bg-background'
                  }`}
                  aria-label={`Bot ${bot.digit}, assigned digit ${bot.digit}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className={`grid h-8 w-8 place-items-center rounded-full text-sm font-bold ${
                        isHit ? 'bg-primary text-black' : 'bg-card text-foreground'
                      }`}>
                        {bot.digit}
                      </span>
                      <div>
                        <h4 className="text-sm font-semibold text-foreground">Bot {bot.digit}</h4>
                        <p className="text-xs text-muted-foreground">Assigned digit {bot.digit}</p>
                      </div>
                    </div>
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={bot.enabled}
                        onChange={(event) => updateBot(bot.digit, { enabled: event.target.checked })}
                        aria-label={`Enable Bot ${bot.digit}`}
                        className="accent-primary"
                      />
                      Enabled
                    </label>
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                    <label className="text-muted-foreground">
                      Stake ($)
                      <input
                        type="number"
                        min="0.35"
                        step="0.01"
                        value={bot.stake}
                        disabled={masterRunning}
                        onChange={(event) => updateBot(bot.digit, { stake: event.target.value })}
                        aria-label={`Bot ${bot.digit} stake`}
                        className="mt-1 h-8 w-full rounded-md border border-border bg-card px-2 text-sm text-foreground disabled:opacity-60"
                      />
                    </label>
                    <div>
                      <span className="text-muted-foreground">Live status</span>
                      <p className={`mt-2 font-semibold ${isHit ? 'text-primary' : 'text-foreground'}`}>
                        {isHit ? 'HIT NOW' : status}
                      </p>
                    </div>
                    <p className="text-muted-foreground">
                      Digit hits <span className="font-semibold tabular-nums text-foreground">{bot.hits}</span>
                    </p>
                    <p className="text-muted-foreground">
                      Last P/L{' '}
                      <span className={`font-semibold tabular-nums ${
                        bot.lastResult === null ? 'text-foreground' : bot.lastResult >= 0 ? 'text-emerald-400' : 'text-red-400'
                      }`}>
                        {bot.lastResult === null
                          ? '--'
                          : `${bot.lastResult >= 0 ? '+' : ''}$${bot.lastResult.toFixed(2)}`}
                      </span>
                    </p>
                  </div>
                </article>
              );
            })}
          </div>
        </section>

        <div className="space-y-4">
          <section className="rounded-xl border border-border bg-card p-4">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h3 className="font-semibold text-foreground">Session controls</h3>
                <p className="text-xs text-muted-foreground">
                  {masterRunning ? 'Master running · enabled bots trade on every matching tick.' : 'Master stopped · no new trades will open.'}
                </p>
              </div>
              <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
                masterRunning ? 'bg-emerald-500/15 text-emerald-400' : 'bg-background text-muted-foreground'
              }`}>
                {masterRunning ? 'RUNNING' : 'STOPPED'}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1 text-xs text-muted-foreground">
                Take Profit (TP, $)
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={takeProfit}
                  disabled={masterRunning}
                  onChange={(event) => setThreshold('takeProfit', event.target.value)}
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground disabled:opacity-60"
                />
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                Stop Loss (SL, $)
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={stopLoss}
                  disabled={masterRunning}
                  onChange={(event) => setThreshold('stopLoss', event.target.value)}
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground disabled:opacity-60"
                />
              </label>
            </div>

            <div className="mt-3 rounded-lg bg-background px-3 py-3">
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">Session net P/L</span>
                <span className={`font-bold tabular-nums ${netTone}`}>
                  {profit >= 0 ? '+' : ''}${profit.toFixed(2)}
                </span>
              </div>
              <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
                <span>TP: {Number(takeProfit || 0).toFixed(2)}</span>
                <span>SL: -{Number(stopLoss || 0).toFixed(2)}</span>
              </div>
            </div>

            <button
              type="button"
              onClick={startOrStop}
              disabled={!isConnected || (activeTrades > 0 && !masterRunning)}
              className={`mt-4 h-11 w-full rounded-lg font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                masterRunning
                  ? 'border border-red-500/50 bg-red-500/10 text-red-300 hover:bg-red-500/20'
                  : 'bg-primary text-black hover:bg-amber-400'
              }`}
            >
              {masterRunning ? 'Stop All Bots' : activeTrades > 0 ? 'Waiting for open trades...' : 'Start All Bots'}
            </button>
            {!auth.wsUrl && (
              <p className="mt-2 text-xs text-amber-300">Log in to your Deriv account to enable bot trading.</p>
            )}
          </section>

          <section className="rounded-xl border border-border bg-card p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div>
                <h3 className="font-semibold text-foreground">Live tick digits</h3>
                <p className="text-xs text-muted-foreground">
                  {latestEpoch === null ? 'Waiting for tick data' : `Latest tick · ${formatClock(latestEpoch)}`}
                </p>
              </div>
              <span className="text-3xl font-black tabular-nums text-primary">{latestDigit ?? '--'}</span>
            </div>
            <div className="flex min-h-8 flex-wrap gap-1.5" aria-label="Recent tick digits">
              {digits.slice(-30).map((digit, index) => (
                <span
                  key={`${index}-${digit}`}
                  className={`grid h-7 w-7 place-items-center rounded-md text-xs font-bold ${
                    digit === latestDigit ? 'bg-primary text-black' : 'bg-background text-foreground'
                  }`}
                >
                  {digit}
                </span>
              ))}
              {digits.length === 0 && <span className="text-sm text-muted-foreground">Waiting for ticks...</span>}
            </div>
          </section>

          <section className="rounded-xl border border-border bg-card p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div>
                <h3 className="font-semibold text-foreground">Bot activity log</h3>
                <p className="text-xs text-muted-foreground">Tick hits, trade results, and TP/SL events</p>
              </div>
              <span className={`text-sm font-semibold tabular-nums ${netTone}`}>
                {profit >= 0 ? '+' : ''}${profit.toFixed(2)}
              </span>
            </div>
            <div className="h-56 space-y-2 overflow-y-auto rounded-lg bg-background p-3" aria-live="polite">
              {log.length === 0 ? (
                <p className="text-sm text-muted-foreground">Bot activity will appear here.</p>
              ) : (
                log.map((entry) => (
                  <div key={entry.id} className="flex gap-2 text-sm">
                    <time className="shrink-0 text-xs tabular-nums text-muted-foreground">{entry.time}</time>
                    <span className={
                      entry.tone === 'positive'
                        ? 'text-emerald-400'
                        : entry.tone === 'negative'
                          ? 'text-red-400'
                          : 'text-foreground'
                    }>
                      {entry.text}
                    </span>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      </div>
    </section>
  );
}
