'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ActiveSymbol, BuyResponse, ProposalResponse, Tick } from '@deriv/core';
import { useDerivWSContext } from '@/components/custom/deriv-ws-provider';
import { getLastDigit, pipSizeFromPip } from '@/lib/digit-stats';

const SYNTHETIC_SYMBOLS = [
  'R_10',
  'R_15',
  'R_25',
  'R_50',
  'R_75',
  'R_100',
  '1HZ10V',
  '1HZ15V',
  '1HZ25V',
  '1HZ50V',
  '1HZ75V',
  '1HZ100V',
] as const;

type StreamStatus = 'reconnecting' | 'connected' | 'streaming';
type LogTone = 'neutral' | 'positive' | 'negative';
type ViewTab = 'analyzer' | 'terminal';

interface TerminalEntry {
  id: number;
  time: string;
  text: string;
  tone: LogTone;
}

interface MatchSignal {
  digit: number;
  count: number;
  time: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unexpected Deriv API error.';
}

function getDigitCounts(digits: number[]): number[] {
  const counts = Array.from({ length: 10 }, () => 0);
  for (const digit of digits) counts[digit] += 1;
  return counts;
}

export function MwechecheTerminal({
  symbols,
  activeSymbol,
  onSymbolChange,
  onSymbolLockChange,
  symbolLockedByOtherMode = false,
  isActive = false,
  currentTick,
}: {
  symbols: ActiveSymbol[];
  activeSymbol: ActiveSymbol | null;
  onSymbolChange: (symbol: string) => void;
  onSymbolLockChange: (locked: boolean) => void;
  symbolLockedByOtherMode?: boolean;
  isActive?: boolean;
  currentTick: Tick | null;
}) {
  const { ws, isConnected, auth } = useDerivWSContext();
  const symbol = activeSymbol?.underlying_symbol ?? '1HZ10V';
  const [digits, setDigits] = useState<number[]>([]);
  const [latestEpoch, setLatestEpoch] = useState<number | null>(null);
  const [tickCount, setTickCount] = useState(0);
  const [streamStatus, setStreamStatus] = useState<StreamStatus>('reconnecting');
  const [activeTab, setActiveTab] = useState<ViewTab>('analyzer');
  const [stake, setStake] = useState('1');
  const [takeProfit, setTakeProfit] = useState('10');
  const [stopLoss, setStopLoss] = useState('10');
  const [autoTrading, setAutoTrading] = useState(false);
  const [tradeInProgress, setTradeInProgress] = useState(false);
  const [sessionProfit, setSessionProfit] = useState(0);
  const [latestSignal, setLatestSignal] = useState<MatchSignal | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [terminal, setTerminal] = useState<TerminalEntry[]>([]);

  const lastProcessedTickRef = useRef<Tick | null>(null);
  const trackedSymbolRef = useRef(symbol);
  const tickCountRef = useRef(0);
  const digitsRef = useRef<number[]>([]);
  const autoTradingRef = useRef(false);
  const tradeInProgressRef = useRef(false);
  const sessionProfitRef = useRef(0);
  const logIdRef = useRef(0);
  const terminalEndRef = useRef<HTMLDivElement>(null);
  const trackedAccountRef = useRef(auth.activeAccountId);

  const digitCounts = useMemo(() => getDigitCounts(digits), [digits]);
  const maxDigitCount = Math.max(...digitCounts);
  const latestDigit = digits.at(-1) ?? null;
  const currency = auth.activeAccount?.currency ?? 'USD';
  const accountType = auth.activeAccount?.account_type;
  const isSupportedSymbol = SYNTHETIC_SYMBOLS.includes(
    symbol as (typeof SYNTHETIC_SYMBOLS)[number]
  );
  const availableSymbols = useMemo(() => {
    const supported = symbols.filter((item) =>
      SYNTHETIC_SYMBOLS.includes(item.underlying_symbol as (typeof SYNTHETIC_SYMBOLS)[number])
    );
    if (supported.length > 0) return supported;
    return SYNTHETIC_SYMBOLS.map((underlying_symbol) => ({
      underlying_symbol,
      underlying_symbol_name: underlying_symbol,
    })) as ActiveSymbol[];
  }, [symbols]);

  const addLog = useCallback((text: string, tone: LogTone = 'neutral') => {
    setTerminal((current) => [
      ...current,
      {
        id: ++logIdRef.current,
        time: new Date().toLocaleTimeString(),
        text,
        tone,
      },
    ].slice(-300));
  }, []);

  useEffect(() => {
    onSymbolLockChange(autoTrading || tradeInProgress);
    return () => onSymbolLockChange(false);
  }, [autoTrading, onSymbolLockChange, tradeInProgress]);

  useEffect(() => {
    if (trackedSymbolRef.current === symbol) return;
    trackedSymbolRef.current = symbol;
    lastProcessedTickRef.current = currentTick;
    tickCountRef.current = 0;
    digitsRef.current = [];
    setDigits([]);
    setTickCount(0);
    setLatestEpoch(null);
    setLatestSignal(null);
    addLog(`Market changed · now analyzing ${symbol}.`);
  }, [addLog, currentTick, symbol]);

  useEffect(() => {
    if (trackedAccountRef.current === auth.activeAccountId) return;
    trackedAccountRef.current = auth.activeAccountId;
    if (autoTradingRef.current) {
      autoTradingRef.current = false;
      setAutoTrading(false);
      addLog('Active account changed · auto-trading stopped.', 'negative');
    }
  }, [addLog, auth.activeAccountId]);

  useEffect(() => {
    if (activeTab === 'terminal') {
      terminalEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [activeTab, terminal]);

  useEffect(() => {
    if (!isActive) {
      lastProcessedTickRef.current = currentTick;
      return;
    }
    if (!isConnected || !ws) {
      setStreamStatus('reconnecting');
      return;
    }
    if (!isSupportedSymbol || !currentTick || currentTick.symbol !== symbol) {
      setStreamStatus('connected');
      return;
    }
    if (currentTick === lastProcessedTickRef.current) return;
    lastProcessedTickRef.current = currentTick;

    const digit = getLastDigit(currentTick.quote, pipSizeFromPip(currentTick.pip_size));
    if (!Number.isInteger(digit) || digit < 0 || digit > 9) {
      addLog(`Invalid tick digit received for ${symbol}.`, 'negative');
      return;
    }

    const nextTickCount = tickCountRef.current + 1;
    const nextDigits = [...digitsRef.current, digit].slice(-100);
    tickCountRef.current = nextTickCount;
    digitsRef.current = nextDigits;
    setTickCount(nextTickCount);
    setDigits(nextDigits);
    setLatestEpoch(currentTick.epoch);
    setStreamStatus('streaming');
    addLog(`TICK ${symbol} · ${new Date(currentTick.epoch * 1000).toLocaleTimeString()} · last digit ${digit}.`);

    const counts = getDigitCounts(nextDigits);
    const highestCount = Math.max(...counts);
    const isHotDigit = nextDigits.length === 100 && counts[digit] === highestCount;
    if (!isHotDigit) return;

    addLog(
      `SIGNAL · DIGITMATCH ${digit} · hot digit printed (${counts[digit]}/100 recent ticks). Entry is for the next tick.`,
      'positive'
    );
    setLatestSignal({
      digit,
      count: counts[digit],
      time: new Date(currentTick.epoch * 1000).toLocaleTimeString(),
    });

    if (!autoTradingRef.current || tradeInProgressRef.current) return;
    if (!auth.wsUrl) {
      setErrorMessage('Log in to your Deriv account before enabling auto-trading.');
      addLog('Auto-trade skipped · account is not authorized.', 'negative');
      return;
    }

    const amount = Number(stake);
    if (!Number.isFinite(amount) || amount < 0.35) {
      setErrorMessage('Stake must be at least 0.35.');
      addLog('Auto-trade skipped · stake must be at least 0.35.', 'negative');
      return;
    }

    tradeInProgressRef.current = true;
    setTradeInProgress(true);
    setErrorMessage(null);
    addLog(`OPEN · DIGITMATCH ${digit} · stake ${amount.toFixed(2)} ${currency}.`);
    let settled = false;
    let unsubscribeContract: (() => Promise<void>) | null = null;
    const finishTrade = () => {
      if (settled) return;
      settled = true;
      tradeInProgressRef.current = false;
      setTradeInProgress(false);
      if (unsubscribeContract) {
        void unsubscribeContract().catch((error: unknown) => {
          addLog(`Contract stream close failed · ${getErrorMessage(error)}.`, 'negative');
        });
      }
    };

    void (async () => {
      try {
        const proposalResponse = await ws.send<ProposalResponse>({
          proposal: 1,
          amount,
          basis: 'stake',
          contract_type: 'DIGITMATCH',
          currency,
          duration: 1,
          duration_unit: 't',
          underlying_symbol: symbol,
          barrier: String(digit),
        });
        const proposal = proposalResponse.proposal;
        if (!proposal?.id || !Number.isFinite(proposal.ask_price)) {
          throw new Error('Deriv did not return a valid DIGITMATCH proposal.');
        }
        if (!autoTradingRef.current) {
          addLog('Entry cancelled · auto-trading was stopped before purchase.');
          finishTrade();
          return;
        }

        const buyResponse = await ws.send<BuyResponse>({
          buy: proposal.id,
          price: String(proposal.ask_price),
        });
        const contractId = buyResponse.buy?.contract_id;
        if (!contractId) throw new Error('Deriv did not return a contract ID.');
        addLog(`OPENED · contract #${contractId}.`, 'positive');

        const subscription = await ws.subscribe(
          { proposal_open_contract: 1, contract_id: contractId },
          (data) => {
            if (settled || !isRecord(data.proposal_open_contract)) return;
            const contract = data.proposal_open_contract;
            const isClosed =
              contract.is_sold === 1 ||
              contract.is_expired === 1 ||
              (typeof contract.status === 'string' && contract.status !== 'open');
            if (!isClosed) return;

            const result = Number(contract.profit ?? 0);
            const tradeProfit = Number.isFinite(result) ? result : 0;
            const nextProfit = sessionProfitRef.current + tradeProfit;
            sessionProfitRef.current = nextProfit;
            setSessionProfit(nextProfit);
            addLog(
              `RESULT · ${tradeProfit > 0 ? 'WIN' : 'LOSS'} · contract #${contractId} · P/L ${tradeProfit >= 0 ? '+' : ''}${tradeProfit.toFixed(2)} ${currency} · session ${nextProfit >= 0 ? '+' : ''}${nextProfit.toFixed(2)} ${currency}.`,
              tradeProfit > 0 ? 'positive' : 'negative'
            );

            const target = Number(takeProfit);
            const limit = Number(stopLoss);
            if (autoTradingRef.current && target > 0 && nextProfit >= target) {
              autoTradingRef.current = false;
              setAutoTrading(false);
              addLog(`TAKE PROFIT reached · auto-trading stopped at +${nextProfit.toFixed(2)} ${currency}.`, 'positive');
            } else if (autoTradingRef.current && limit > 0 && nextProfit <= -limit) {
              autoTradingRef.current = false;
              setAutoTrading(false);
              addLog(`STOP LOSS reached · auto-trading stopped at ${nextProfit.toFixed(2)} ${currency}.`, 'negative');
            }
            finishTrade();
          }
        );
        unsubscribeContract = subscription.unsubscribe;
        if (settled) await subscription.unsubscribe();
      } catch (error) {
        const message = getErrorMessage(error);
        setErrorMessage(message);
        addLog(`TRADE FAILED · ${message}`, 'negative');
        finishTrade();
      }
    })();
  }, [
    addLog,
    auth.wsUrl,
    currency,
    currentTick,
    isActive,
    isConnected,
    isSupportedSymbol,
    stake,
    stopLoss,
    symbol,
    takeProfit,
    ws,
  ]);

  useEffect(() => {
    if (isConnected && ws) {
      addLog('Deriv connection ready · using the active app account.');
    } else {
      addLog('Deriv connection disconnected · waiting to reconnect.', 'negative');
      if (autoTradingRef.current) {
        autoTradingRef.current = false;
        setAutoTrading(false);
      }
    }
  }, [addLog, isConnected, ws]);

  const toggleAutoTrading = () => {
    if (autoTradingRef.current) {
      autoTradingRef.current = false;
      setAutoTrading(false);
      addLog('Auto-trading stopped · no new contracts will be opened.');
      return;
    }
    if (!isConnected || !ws) {
      setErrorMessage('Wait for the Deriv connection before starting auto-trading.');
      return;
    }
    if (!auth.wsUrl) {
      setErrorMessage('Log in to your Deriv account before starting auto-trading.');
      return;
    }
    if (tradeInProgressRef.current) {
      setErrorMessage('Wait for the open contract to settle before starting again.');
      return;
    }
    const amount = Number(stake);
    const target = Number(takeProfit);
    const limit = Number(stopLoss);
    if (!Number.isFinite(amount) || amount < 0.35) {
      setErrorMessage('Stake must be at least 0.35.');
      return;
    }
    if (!Number.isFinite(target) || target <= 0 || !Number.isFinite(limit) || limit <= 0) {
      setErrorMessage('Take Profit and Stop Loss must both be greater than zero.');
      return;
    }
    sessionProfitRef.current = 0;
    setSessionProfit(0);
    setErrorMessage(null);
    autoTradingRef.current = true;
    setAutoTrading(true);
    addLog(
      `Auto-trading started · ${symbol} · ${accountType === 'real' ? 'Real' : 'Demo/active'} account · TP ${target.toFixed(2)} ${currency} · SL ${limit.toFixed(2)} ${currency}.`,
      'positive'
    );
  };

  const statusText = !isConnected
    ? 'Reconnecting'
    : streamStatus === 'streaming'
      ? 'Connected · Live'
      : 'Connected · Waiting for ticks';
  const canSelectSymbol = !autoTrading && !tradeInProgress && !symbolLockedByOtherMode;

  return (
    <section className="mx-auto w-full max-w-7xl px-3 py-3 sm:px-4 sm:py-5">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-primary">Match Predictor</p>
          <h2 className="text-xl font-bold text-foreground sm:text-2xl">Mwecheche · DIGITMATCH</h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 text-sm">
            <span className={`h-2 w-2 rounded-full ${isConnected ? 'bg-emerald-400' : 'animate-pulse bg-amber-400'}`} />
            {statusText}
          </span>
          <span className="rounded-full border border-border bg-card px-3 py-1.5 text-sm text-muted-foreground">
            {symbol}
          </span>
          <span className="rounded-full border border-border bg-card px-3 py-1.5 text-sm text-muted-foreground">
            {accountType === 'real' ? 'Real account' : accountType === 'demo' ? 'Demo account' : 'Not logged in'}
          </span>
        </div>
      </header>

      <div className="mb-4 flex flex-wrap items-end justify-between gap-3 rounded-xl border border-border bg-card p-4">
        <div>
          <h3 className="font-semibold text-foreground">Last-100 hot digit rule</h3>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            Once 100 ticks are collected, signal when the current tick prints a digit tied for most frequent.
            The one-tick DIGITMATCH entry is for the next tick. Frequency is historical data, not a guarantee.
          </p>
        </div>
        <label className="min-w-52 space-y-1 text-xs text-muted-foreground">
          Synthetic Index
          <select
            className="h-10 w-full rounded-md border border-border bg-background px-2 text-sm text-foreground disabled:opacity-60"
            value={symbol}
            disabled={!canSelectSymbol}
            onChange={(event) => onSymbolChange(event.target.value)}
          >
            {availableSymbols.map((item) => (
              <option key={item.underlying_symbol} value={item.underlying_symbol}>
                {item.underlying_symbol_name}
              </option>
            ))}
          </select>
        </label>
      </div>

      {!isSupportedSymbol && (
        <div role="alert" className="mb-4 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
          Select a supported Synthetic Index to analyze ticks and generate signals.
        </div>
      )}
      {errorMessage && (
        <div role="alert" className="mb-4 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-300">
          {errorMessage}
        </div>
      )}

      <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded-xl border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">Ticks received</p>
          <p className="mt-1 font-semibold tabular-nums text-primary">{tickCount.toLocaleString()}</p>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">Last digit</p>
          <p className="mt-1 font-semibold tabular-nums text-foreground">{latestDigit ?? '--'}</p>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">Window coverage</p>
          <p className="mt-1 font-semibold tabular-nums text-foreground">{digits.length}/100 ticks</p>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">Latest tick time</p>
          <p className="mt-1 font-semibold tabular-nums text-foreground">
            {latestEpoch === null ? '--' : new Date(latestEpoch * 1000).toLocaleTimeString()}
          </p>
        </div>
      </div>

      <div className="mb-4 flex gap-2 border-b border-border" role="tablist" aria-label="Mwecheche views">
        {([
          ['analyzer', 'Digit Analyzer'],
          ['terminal', 'Terminal'],
        ] as const).map(([tab, label]) => (
          <button
            key={tab}
            id={`mwecheche-${tab}-tab`}
            type="button"
            role="tab"
            aria-selected={activeTab === tab}
            aria-controls={`mwecheche-${tab}-panel`}
            onClick={() => setActiveTab(tab)}
            className={`border-b-2 px-3 py-2 text-sm font-semibold ${
              activeTab === tab
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {activeTab === 'analyzer' ? (
        <div id="mwecheche-analyzer-panel" role="tabpanel" aria-labelledby="mwecheche-analyzer-tab">
          <section
            aria-live="polite"
            className={`mb-4 rounded-xl border p-4 ${
              latestSignal ? 'border-primary/70 bg-primary/10' : 'border-border bg-card'
            }`}
          >
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Latest signal</p>
            {latestSignal ? (
              <>
                <h3 className="mt-1 text-lg font-bold text-primary">
                  IMMEDIATE ENTRY · DIGITMATCH {latestSignal.digit}
                </h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  Enter for the next tick · hot digit printed {latestSignal.count} times in the last 100 · {latestSignal.time}
                </p>
              </>
            ) : (
              <p className="mt-1 text-sm text-muted-foreground">
                {digits.length < 100
                  ? `Collecting ticks before signals (${digits.length}/100).`
                  : 'No qualifying hot-digit signal on the latest tick.'}
              </p>
            )}
          </section>
          <section className="rounded-xl border border-border bg-card p-4">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-semibold text-foreground">Live digit frequency</h3>
                <p className="text-xs text-muted-foreground">Counts and percentages update with every tick in the rolling window.</p>
              </div>
              <span className="rounded-full bg-background px-3 py-1 text-xs text-muted-foreground">
                {digits.length < 100 ? 'Collecting 100 ticks' : `Hot digit count: ${maxDigitCount}`}
              </span>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {digitCounts.map((count, digit) => {
                const percentage = digits.length === 0 ? 0 : (count / digits.length) * 100;
                const isHot = digits.length === 100 && count === maxDigitCount && count > 0;
                return (
                  <div key={digit} className={`rounded-lg border p-3 ${isHot ? 'border-primary/70 bg-primary/10' : 'border-border bg-background'}`}>
                    <div className="mb-2 flex items-center justify-between">
                      <span className="grid h-8 w-8 place-items-center rounded-full bg-card font-bold text-foreground">{digit}</span>
                      <span className="text-sm font-semibold tabular-nums text-foreground">{count} hits · {percentage.toFixed(1)}%</span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-card">
                      <div
                        className={`h-full rounded-full ${isHot ? 'bg-primary' : 'bg-muted-foreground/50'}`}
                        style={{ width: `${percentage}%` }}
                      />
                    </div>
                    {isHot && <p className="mt-2 text-xs font-semibold text-primary">Current hot digit</p>}
                  </div>
                );
              })}
            </div>
          </section>

          <section className="mt-4 rounded-xl border border-border bg-card p-4">
            <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="font-semibold text-foreground">Auto-trade controls</h3>
                <p className="text-xs text-muted-foreground">
                  Uses the currently selected Demo or Real account from the existing Deriv connection.
                </p>
              </div>
              <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${autoTrading ? 'bg-emerald-500/15 text-emerald-400' : 'bg-background text-muted-foreground'}`}>
                {tradeInProgress ? 'CONTRACT OPEN' : autoTrading ? 'RUNNING' : 'STOPPED'}
              </span>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="space-y-1 text-xs text-muted-foreground">
                Stake ({currency})
                <input
                  type="number"
                  min="0.35"
                  step="0.01"
                  value={stake}
                  disabled={autoTrading}
                  onChange={(event) => setStake(event.target.value)}
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground disabled:opacity-60"
                />
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                Take Profit (TP, {currency})
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={takeProfit}
                  disabled={autoTrading}
                  onChange={(event) => setTakeProfit(event.target.value)}
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground disabled:opacity-60"
                />
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                Stop Loss (SL, {currency})
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={stopLoss}
                  disabled={autoTrading}
                  onChange={(event) => setStopLoss(event.target.value)}
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground disabled:opacity-60"
                />
              </label>
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-background px-3 py-3 text-sm">
              <span className="text-muted-foreground">Session net P/L</span>
              <span className={`font-bold tabular-nums ${sessionProfit >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                {sessionProfit >= 0 ? '+' : ''}{sessionProfit.toFixed(2)} {currency}
              </span>
            </div>
            <button
              type="button"
              onClick={toggleAutoTrading}
              disabled={!isConnected || (!autoTrading && tradeInProgress)}
              className={`mt-4 h-11 w-full rounded-lg font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                autoTrading
                  ? 'border border-red-500/50 bg-red-500/10 text-red-300 hover:bg-red-500/20'
                  : 'bg-primary text-black hover:opacity-90'
              }`}
            >
              {autoTrading ? 'Stop Auto-Trading' : tradeInProgress ? 'Waiting for open contract...' : 'Start Auto-Trading'}
            </button>
            {!auth.wsUrl && (
              <p className="mt-2 text-xs text-amber-300">Log in and select a Demo or Real account to enable auto-trading.</p>
            )}
          </section>
        </div>
      ) : (
        <section
          id="mwecheche-terminal-panel"
          role="tabpanel"
          aria-labelledby="mwecheche-terminal-tab"
          className="rounded-xl border border-border bg-card p-4"
        >
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-semibold text-foreground">Live Terminal</h3>
              <p className="text-xs text-muted-foreground">Connection events, incoming ticks, signals, and trade results.</p>
            </div>
            <button
              type="button"
              onClick={() => setTerminal([])}
              className="rounded-md border border-border px-3 py-1.5 text-sm text-foreground hover:bg-background"
            >
              Clear
            </button>
          </div>
          <div className="h-96 space-y-2 overflow-y-auto rounded-lg bg-background p-3 font-mono" aria-live="polite">
            {terminal.length === 0 ? (
              <p className="text-sm text-muted-foreground">Waiting for connection and tick events...</p>
            ) : (
              terminal.map((entry) => (
                <div key={entry.id} className="flex gap-2 text-xs sm:text-sm">
                  <time className="shrink-0 tabular-nums text-muted-foreground">{entry.time}</time>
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
            <div ref={terminalEndRef} />
          </div>
        </section>
      )}
    </section>
  );
}
