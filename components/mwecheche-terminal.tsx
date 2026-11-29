'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ActiveSymbol, TicksHistoryResponse } from '@deriv/core';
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

type VolatilitySymbol = (typeof VOLATILITY_SYMBOLS)[number];
type Direction = 'OVER' | 'UNDER';
type BotPhase = 'main' | 'recovery';
type StreamStatus = 'reconnecting' | 'connecting' | 'connected' | 'streaming';

interface Signal {
  symbol: VolatilitySymbol;
  direction: Direction;
  rareGroupPercent: number;
}

interface TradeLogEntry {
  id: number;
  text: string;
  time: string;
  tone: 'neutral' | 'positive' | 'negative';
}

interface TradeSettings {
  symbol: VolatilitySymbol;
  direction: Direction;
  barrier: number;
  streak: number;
  baseStake: number;
  multiplier: number;
}

interface DirectBuyResponse {
  buy?: {
    contract_id: number;
    buy_price: number;
    longcode: string;
  };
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

export function MwechecheTerminal({ symbols }: { symbols: ActiveSymbol[] }) {
  const { ws, isConnected, auth } = useDerivWSContext();
  const [symbol, setSymbol] = useState<VolatilitySymbol>('1HZ10V');
  const [direction, setDirection] = useState<Direction>('OVER');
  const [barrier, setBarrier] = useState(2);
  const [streak, setStreak] = useState(3);
  const [baseStake, setBaseStake] = useState('1');
  const [multiplier, setMultiplier] = useState('1.3');
  const [takeProfit, setTakeProfit] = useState('10');
  const [stopLoss, setStopLoss] = useState('10');
  const [botEnabled, setBotEnabled] = useState(false);
  const [phase, setPhase] = useState<BotPhase>('main');
  const [recoveryStake, setRecoveryStake] = useState(1);
  const [profit, setProfit] = useState(0);
  const [tradeInProgress, setTradeInProgress] = useState(false);
  const [latestDigit, setLatestDigit] = useState<number | null>(null);
  const [latestEpoch, setLatestEpoch] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [tickCount, setTickCount] = useState(0);
  const [digits, setDigits] = useState<number[]>([]);
  const [streamStatus, setStreamStatus] = useState<StreamStatus>('reconnecting');
  const [log, setLog] = useState<TradeLogEntry[]>([]);
  const [scanBusy, setScanBusy] = useState(false);
  const [signals, setSignals] = useState<Signal[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const settingsRef = useRef<TradeSettings>({
    symbol,
    direction,
    barrier,
    streak,
    baseStake: Number(baseStake),
    multiplier: Number(multiplier),
  });
  settingsRef.current = {
    symbol,
    direction,
    barrier,
    streak,
    baseStake: Number(baseStake),
    multiplier: Number(multiplier),
  };

  const phaseRef = useRef<BotPhase>('main');
  const botEnabledRef = useRef(false);
  const tradeInProgressRef = useRef(false);
  const recoveryStakeRef = useRef(1);
  const profitRef = useRef(0);
  const streakRef = useRef(0);
  const armedRef = useRef(false);
  const tickCountRef = useRef(0);
  const logIdRef = useRef(0);
  const digitWindowRef = useRef<number[]>([]);
  const mainSymbolPipSize = useMemo(
    () => new Map(symbols.map((item) => [item.underlying_symbol, item.pip_size])),
    [symbols]
  );

  const addLog = useCallback((text: string, tone: TradeLogEntry['tone'] = 'neutral') => {
    const entry = {
      id: ++logIdRef.current,
      text,
      time: new Date().toLocaleTimeString(),
      tone,
    };
    setLog((current) => [entry, ...current].slice(0, 100));
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    botEnabledRef.current = botEnabled;
    if (!botEnabled) {
      streakRef.current = 0;
      armedRef.current = false;
    }
  }, [botEnabled]);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    recoveryStakeRef.current = recoveryStake;
  }, [recoveryStake]);

  useEffect(() => {
    profitRef.current = profit;
  }, [profit]);

  useEffect(() => {
    const socket = ws;
    if (!socket || !isConnected) {
      setStreamStatus('reconnecting');
      return;
    }

    let disposed = false;
    let unsubscribe: (() => Promise<void>) | null = null;
    setStreamStatus('connecting');
    setErrorMessage(null);

    const pipSize = pipSizeFromPip(mainSymbolPipSize.get(symbol) ?? 0.01);
    const appendDigit = (digit: number) => {
      digitWindowRef.current = [...digitWindowRef.current, digit].slice(-100);
      setDigits(digitWindowRef.current);
    };

    const startStream = async () => {
      try {
        const history = await socket.send<TicksHistoryResponse>({
          ticks_history: symbol,
          end: 'latest',
          count: 100,
          style: 'ticks',
        });
        if (disposed) return;
        const historyDigits = (history.history?.prices ?? []).map((price) =>
          getLastDigit(price, pipSize)
        );
        digitWindowRef.current = historyDigits.slice(-100);
        setDigits(digitWindowRef.current);

        const subscription = await socket.subscribe({ ticks: symbol }, (data) => {
          const tick = getParsedTick(data);
          if (!tick || tick.symbol !== symbol) return;
          const tickPipSize = tick.pipSize
            ? pipSizeFromPip(tick.pipSize)
            : pipSize;
          const digit = getLastDigit(tick.quote, tickPipSize);
          appendDigit(digit);
          setLatestDigit(digit);
          setLatestEpoch(tick.epoch);
          tickCountRef.current += 1;
          setTickCount(tickCountRef.current);
          setStreamStatus('streaming');

          if (!botEnabledRef.current || tradeInProgressRef.current) return;
          const settings = settingsRef.current;
          if (settings.symbol !== tick.symbol) return;

          if (phaseRef.current === 'recovery') {
            const contractType = digit % 2 === 0 ? 'DIGITEVEN' : 'DIGITODD';
            void executeTrade(contractType, recoveryStakeRef.current, undefined);
            return;
          }

          const onChosenSide =
            settings.direction === 'OVER' ? digit > settings.barrier : digit < settings.barrier;
          const onOppositeSide = !onChosenSide;
          if (onChosenSide) {
            streakRef.current += 1;
            if (streakRef.current >= settings.streak) armedRef.current = true;
            return;
          }

          if (armedRef.current) {
            const contractType = settings.direction === 'OVER' ? 'DIGITOVER' : 'DIGITUNDER';
            streakRef.current = 0;
            armedRef.current = false;
            void executeTrade(contractType, settings.baseStake, settings.barrier);
          } else if (onOppositeSide) {
            streakRef.current = 0;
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
        addLog(`Tick stream failed: ${message}`, 'negative');
      }
    };

    const executeTrade = async (
      contractType: 'DIGITOVER' | 'DIGITUNDER' | 'DIGITEVEN' | 'DIGITODD',
      stakeAmount: number,
      tradeBarrier?: number
    ) => {
      if (tradeInProgressRef.current || !botEnabledRef.current) return;
      if (!auth.wsUrl) {
        setErrorMessage('Log in to your Deriv account before starting the bot.');
        setBotEnabled(false);
        return;
      }
      if (!Number.isFinite(stakeAmount) || stakeAmount <= 0) {
        setErrorMessage('Stake must be greater than zero.');
        setBotEnabled(false);
        return;
      }

      tradeInProgressRef.current = true;
      setTradeInProgress(true);
      const contractLabel = contractType.replace('DIGIT', '');
      addLog(`Buying ${contractLabel} on ${settingsRef.current.symbol} for $${stakeAmount.toFixed(2)}.`);

      try {
        const parameters = {
          contract_type: contractType,
          underlying_symbol: settingsRef.current.symbol,
          duration: 1,
          duration_unit: 't',
          basis: 'stake',
          amount: stakeAmount,
          currency: 'USD',
          ...(tradeBarrier === undefined ? {} : { barrier: String(tradeBarrier) }),
        };
        const response = await socket.send<DirectBuyResponse>({
          buy: '1',
          price: stakeAmount,
          parameters,
        });
        const contractId = response.buy?.contract_id;
        if (!contractId) throw new Error('Deriv did not return a contract ID for the purchase.');

        let settled = false;
        let unsubscribeContract: (() => Promise<void>) | null = null;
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
            const won = Number.isFinite(result) && result > 0;
            const nextProfit = profitRef.current + (Number.isFinite(result) ? result : 0);
            profitRef.current = nextProfit;
            setProfit(nextProfit);
            addLog(
              `${contractLabel} ${won ? 'won' : 'lost'}: ${result >= 0 ? '+' : ''}$${result.toFixed(2)}.`,
              won ? 'positive' : 'negative'
            );
            tradeInProgressRef.current = false;
            setTradeInProgress(false);

            if (phaseRef.current === 'main') {
              if (!won) {
                phaseRef.current = 'recovery';
                recoveryStakeRef.current = settingsRef.current.baseStake;
                setPhase('recovery');
                setRecoveryStake(settingsRef.current.baseStake);
                addLog('Main entry lost. Waiting for the next tick to start even/odd recovery.');
              }
            } else if (won) {
              phaseRef.current = 'main';
              recoveryStakeRef.current = settingsRef.current.baseStake;
              setPhase('main');
              setRecoveryStake(settingsRef.current.baseStake);
              addLog('Recovery won. Stake reset to base; returned to main entry.', 'positive');
            } else {
              const nextStake = recoveryStakeRef.current * settingsRef.current.multiplier;
              recoveryStakeRef.current = nextStake;
              setRecoveryStake(nextStake);
              addLog(`Recovery lost. Next recovery stake: $${nextStake.toFixed(2)}.`);
            }

            const target = Number(takeProfit);
            const limit = Number(stopLoss);
            if (target > 0 && nextProfit >= target) {
              botEnabledRef.current = false;
              setBotEnabled(false);
              addLog(`Take profit reached ($${nextProfit.toFixed(2)}). Bot stopped.`, 'positive');
            } else if (limit > 0 && nextProfit <= -limit) {
              botEnabledRef.current = false;
              setBotEnabled(false);
              addLog(`Stop loss reached ($${nextProfit.toFixed(2)}). Bot stopped.`, 'negative');
            }

            if (unsubscribeContract) {
              void unsubscribeContract().catch((error: unknown) => {
                addLog(`Could not close contract stream: ${getErrorMessage(error)}`, 'negative');
              });
            }
          }
        );
        unsubscribeContract = subscription.unsubscribe;
        if (settled) await subscription.unsubscribe();
      } catch (error) {
        const message = getErrorMessage(error);
        tradeInProgressRef.current = false;
        setTradeInProgress(false);
        botEnabledRef.current = false;
        setBotEnabled(false);
        setErrorMessage(message);
        addLog(`Trade failed: ${message}. Bot stopped.`, 'negative');
      }
    };

    void startStream();
    return () => {
      disposed = true;
      if (unsubscribe) {
        void unsubscribe().catch((error: unknown) => {
          console.error('[MwechecheTerminal] Failed to unsubscribe from ticks', error);
        });
      }
      setStreamStatus('reconnecting');
    };
  }, [addLog, auth.wsUrl, isConnected, mainSymbolPipSize, symbol, takeProfit, stopLoss, ws]);

  const scanSignals = async () => {
    if (!ws || !isConnected) {
      setErrorMessage('The Deriv WebSocket is not connected yet.');
      return;
    }
    setScanBusy(true);
    setSignals([]);
    setErrorMessage(null);
    try {
      const results = await Promise.all(
        VOLATILITY_SYMBOLS.map(async (candidate) => {
          const history = await ws.send<TicksHistoryResponse>({
            ticks_history: candidate,
            end: 'latest',
            count: 100,
            style: 'ticks',
          });
          const decimals = pipSizeFromPip(mainSymbolPipSize.get(candidate) ?? 0.01);
          const observedDigits = (history.history?.prices ?? []).map((price) =>
            getLastDigit(price, decimals)
          );
          if (observedDigits.length === 0) return [];

          const lowCount = observedDigits.filter((digit) => digit <= 2).length;
          const highCount = observedDigits.filter((digit) => digit >= 7).length;
          const lowPercent = (lowCount / observedDigits.length) * 100;
          const highPercent = (highCount / observedDigits.length) * 100;
          const candidates: Signal[] = [];
          if (lowPercent < 10) {
            candidates.push({ symbol: candidate, direction: 'OVER', rareGroupPercent: lowPercent });
          }
          if (highPercent < 10) {
            candidates.push({ symbol: candidate, direction: 'UNDER', rareGroupPercent: highPercent });
          }
          return candidates;
        })
      );
      setSignals(results.flat());
      if (results.every((result) => result.length === 0)) {
        addLog('Signal scan complete: no volatility met the under-10% digit-group condition.');
      } else {
        addLog(`Signal scan complete: ${results.flat().length} recommendation(s) found.`, 'positive');
      }
    } catch (error) {
      const message = getErrorMessage(error);
      setErrorMessage(`Signal scan failed: ${message}`);
      addLog(`Signal scan failed: ${message}`, 'negative');
    } finally {
      setScanBusy(false);
    }
  };

  const startOrStopBot = () => {
    if (botEnabled) {
      botEnabledRef.current = false;
      setBotEnabled(false);
      streakRef.current = 0;
      armedRef.current = false;
      addLog('Bot stopped.');
      return;
    }
    const parsedStake = Number(baseStake);
    const parsedMultiplier = Number(multiplier);
    if (!auth.wsUrl) {
      setErrorMessage('Log in to your Deriv account before starting the bot.');
      return;
    }
    if (!Number.isFinite(parsedStake) || parsedStake <= 0) {
      setErrorMessage('Enter a valid base stake greater than zero.');
      return;
    }
    if (!Number.isFinite(parsedMultiplier) || parsedMultiplier <= 0) {
      setErrorMessage('Enter a valid martingale multiplier greater than zero.');
      return;
    }
    setErrorMessage(null);
    phaseRef.current = 'main';
    setPhase('main');
    recoveryStakeRef.current = parsedStake;
    setRecoveryStake(parsedStake);
    streakRef.current = 0;
    armedRef.current = false;
    botEnabledRef.current = true;
    setBotEnabled(true);
    addLog(`Bot started on ${symbol}: ${direction}, barrier ${barrier}, streak ${streak}.`);
  };

  const applySignal = (signal: Signal) => {
    setSymbol(signal.symbol);
    setDirection(signal.direction);
    setSignals([]);
    addLog(`Applied ${signal.direction} recommendation for ${signal.symbol}.`, 'positive');
  };

  const digitCounts = useMemo(
    () => Array.from({ length: 10 }, (_, digit) => digits.filter((value) => value === digit).length),
    [digits]
  );
  const lastTickAge =
    latestEpoch === null ? null : Math.max(0, Math.floor((now - latestEpoch * 1000) / 1000));
  const selectedMarketName =
    symbols.find((item) => item.underlying_symbol === symbol)?.underlying_symbol_name ?? symbol;
  const statusText =
    streamStatus === 'streaming'
      ? 'Streaming'
      : streamStatus === 'connected'
        ? 'Connected'
        : streamStatus === 'connecting'
          ? 'Connecting'
          : 'Reconnecting';

  return (
    <section className="mx-auto w-full max-w-7xl px-3 py-3 sm:px-4 sm:py-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-primary">Burnitor Trader</p>
          <h2 className="text-xl font-bold text-foreground sm:text-2xl">Mwecheche Trading Terminal</h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 text-sm">
            <span
              className={`h-2 w-2 rounded-full ${
                streamStatus === 'streaming' ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'
              }`}
            />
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
          <p className="text-xs text-muted-foreground">Live ticks received</p>
          <p className="mt-1 font-semibold tabular-nums text-primary">{tickCount.toLocaleString()}</p>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">Latest tick</p>
          <p className="mt-1 font-semibold tabular-nums text-foreground">
            {latestEpoch === null ? 'Waiting' : formatClock(latestEpoch)}
          </p>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">Tick age</p>
          <p className="mt-1 font-semibold tabular-nums text-foreground">
            {lastTickAge === null ? '--' : `${lastTickAge}s`}
          </p>
        </div>
      </div>

      {errorMessage && (
        <div role="alert" className="mb-4 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-300">
          {errorMessage}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(360px,0.9fr)]">
        <div className="space-y-4">
          <section className="rounded-xl border border-border bg-card p-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <p className="text-xs uppercase tracking-wider text-muted-foreground">Live last digit</p>
                <p className="mt-1 text-5xl font-black tabular-nums text-primary">
                  {latestDigit ?? '--'}
                </p>
              </div>
              <div className="text-right text-sm text-muted-foreground">
                <p>{symbol}</p>
                <p>{latestEpoch === null ? 'No tick received' : formatClock(latestEpoch)}</p>
              </div>
            </div>
            <div className="mt-4">
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-foreground">Recent digits</h3>
                <span className="text-xs text-muted-foreground">Last {digits.length} ticks</span>
              </div>
              <div className="flex min-h-9 flex-wrap gap-1.5" aria-label="Recent tick digits">
                {digits.slice(-30).map((digit, index) => (
                  <span
                    key={`${index}-${digit}`}
                    className={`grid h-8 w-8 place-items-center rounded-md text-sm font-bold ${
                      digit === latestDigit
                        ? 'bg-primary text-black'
                        : 'bg-background text-foreground'
                    }`}
                  >
                    {digit}
                  </span>
                ))}
                {digits.length === 0 && <span className="text-sm text-muted-foreground">Waiting for history...</span>}
              </div>
            </div>
            <div className="mt-4">
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-foreground">Digit distribution</h3>
                <span className="text-xs text-muted-foreground">Last 100 ticks</span>
              </div>
              <div className="grid grid-cols-5 gap-x-3 gap-y-2 sm:grid-cols-10">
                {digitCounts.map((count, digit) => {
                  const percentage = digits.length ? (count / digits.length) * 100 : 0;
                  return (
                    <div key={digit} className="min-w-0">
                      <div className="mb-1 flex justify-between text-xs">
                        <span className="font-semibold text-foreground">{digit}</span>
                        <span className="text-muted-foreground">{percentage.toFixed(0)}%</span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-background">
                        <div
                          className="h-full rounded-full bg-primary transition-[width]"
                          style={{ width: `${percentage}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>

          <section className="rounded-xl border border-border bg-card p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-semibold text-foreground">Trade log</h3>
                <p className="text-xs text-muted-foreground">Bot activity and contract settlement updates</p>
              </div>
              <div className="text-sm text-muted-foreground">
                Net P/L <span className={profit >= 0 ? 'font-semibold text-emerald-400' : 'font-semibold text-red-400'}>
                  {profit >= 0 ? '+' : ''}${profit.toFixed(2)}
                </span>
              </div>
            </div>
            <div className="h-48 space-y-2 overflow-y-auto rounded-lg bg-background p-3" aria-live="polite">
              {log.length === 0 ? (
                <p className="text-sm text-muted-foreground">Trade activity will appear here.</p>
              ) : (
                log.map((entry) => (
                  <div key={entry.id} className="flex gap-2 text-sm">
                    <time className="shrink-0 text-xs tabular-nums text-muted-foreground">{entry.time}</time>
                    <span
                      className={
                        entry.tone === 'positive'
                          ? 'text-emerald-400'
                          : entry.tone === 'negative'
                            ? 'text-red-400'
                            : 'text-foreground'
                      }
                    >
                      {entry.text}
                    </span>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>

        <div className="space-y-4">
          <section className="rounded-xl border border-border bg-card p-4">
            <div className="mb-4 flex items-center justify-between gap-3">
              <div>
                <h3 className="font-semibold text-foreground">Bot controls</h3>
                <p className="text-xs text-muted-foreground">
                  {phase === 'main' ? 'Phase 1 · Over/Under entry' : 'Phase 2 · Even/Odd recovery'}
                  {tradeInProgress ? ' · Contract settling' : ''}
                </p>
              </div>
              <span className="rounded-full bg-background px-2.5 py-1 text-xs font-medium text-primary">
                {phase === 'main' ? 'MAIN' : 'RECOVERY'}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1 text-xs text-muted-foreground">
                Volatility market
                <select
                  className="h-10 w-full rounded-md border border-border bg-background px-2 text-sm text-foreground disabled:opacity-60"
                  value={symbol}
                  disabled={botEnabled || tradeInProgress}
                  onChange={(event) => setSymbol(event.target.value as VolatilitySymbol)}
                >
                  {VOLATILITY_SYMBOLS.map((item) => (
                    <option key={item} value={item}>{item}</option>
                  ))}
                </select>
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                Main mode
                <select
                  className="h-10 w-full rounded-md border border-border bg-background px-2 text-sm text-foreground disabled:opacity-60"
                  value={direction}
                  disabled={botEnabled || tradeInProgress}
                  onChange={(event) => setDirection(event.target.value as Direction)}
                >
                  <option value="OVER">OVER</option>
                  <option value="UNDER">UNDER</option>
                </select>
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                Barrier (0–9)
                <input
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground"
                  type="number" min="0" max="9" step="1" value={barrier}
                  disabled={botEnabled || tradeInProgress}
                  onChange={(event) => setBarrier(Math.max(0, Math.min(9, Number(event.target.value))))}
                />
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                Streak count
                <input
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground"
                  type="number" min="1" step="1" value={streak}
                  disabled={botEnabled || tradeInProgress}
                  onChange={(event) => setStreak(Math.max(1, Number(event.target.value)))}
                />
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                Base stake ($)
                <input
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground"
                  type="number" min="0.35" step="0.01" value={baseStake}
                  disabled={botEnabled || tradeInProgress}
                  onChange={(event) => setBaseStake(event.target.value)}
                />
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                Martingale multiplier
                <input
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground"
                  type="number" min="0.01" step="0.01" value={multiplier}
                  disabled={botEnabled || tradeInProgress}
                  onChange={(event) => setMultiplier(event.target.value)}
                />
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                Take profit ($)
                <input
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground"
                  type="number" min="0" step="0.01" value={takeProfit}
                  disabled={botEnabled || tradeInProgress}
                  onChange={(event) => setTakeProfit(event.target.value)}
                />
              </label>
              <label className="space-y-1 text-xs text-muted-foreground">
                Stop loss ($)
                <input
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground"
                  type="number" min="0" step="0.01" value={stopLoss}
                  disabled={botEnabled || tradeInProgress}
                  onChange={(event) => setStopLoss(event.target.value)}
                />
              </label>
            </div>

            <div className="mt-3 flex items-center justify-between rounded-lg bg-background px-3 py-2 text-sm">
              <span className="text-muted-foreground">Next recovery stake</span>
              <span className="font-semibold tabular-nums text-primary">${recoveryStake.toFixed(2)}</span>
            </div>
            <button
              type="button"
              onClick={startOrStopBot}
              disabled={!isConnected || (tradeInProgress && !botEnabled)}
              className={`mt-4 h-11 w-full rounded-lg font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                botEnabled
                  ? 'border border-red-500/50 bg-red-500/10 text-red-300 hover:bg-red-500/20'
                  : 'bg-primary text-black hover:bg-amber-400'
              }`}
            >
              {botEnabled ? 'Stop Bot' : tradeInProgress ? 'Trade settling...' : 'Start Bot'}
            </button>
            {!auth.wsUrl && (
              <p className="mt-2 text-xs text-amber-300">Log in to your Deriv account to enable bot trading.</p>
            )}
          </section>

          <section className="rounded-xl border border-border bg-card p-4">
            <div className="mb-3 flex items-start justify-between gap-3">
              <div>
                <h3 className="font-semibold text-foreground">Signal 🚦</h3>
                <p className="text-xs text-muted-foreground">
                  Scans the last 100 ticks on all listed volatility indices.
                </p>
              </div>
              <button
                type="button"
                onClick={scanSignals}
                disabled={!isConnected || scanBusy}
                className="shrink-0 rounded-md bg-primary px-3 py-2 text-sm font-semibold text-black disabled:opacity-50"
              >
                {scanBusy ? 'Scanning...' : 'Signal 🚦'}
              </button>
            </div>
            {signals.length > 0 ? (
              <div className="max-h-44 space-y-2 overflow-y-auto">
                {signals.map((signal, index) => (
                  <div key={`${signal.symbol}-${signal.direction}-${index}`} className="flex items-center justify-between gap-2 rounded-lg bg-background px-3 py-2">
                    <div>
                      <p className="text-sm font-semibold text-foreground">{signal.symbol} · {signal.direction}</p>
                      <p className="text-xs text-muted-foreground">
                        Digits {signal.direction === 'OVER' ? '0–2' : '7–9'}: {signal.rareGroupPercent.toFixed(1)}%
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => applySignal(signal)}
                      disabled={botEnabled || tradeInProgress}
                      className="rounded-md border border-primary/50 px-2.5 py-1.5 text-xs font-semibold text-primary disabled:opacity-50"
                    >
                      Apply
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                {scanBusy ? 'Analyzing volatility indices...' : 'No scan results yet.'}
              </p>
            )}
          </section>
        </div>
      </div>
    </section>
  );
}
