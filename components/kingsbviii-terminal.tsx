'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ActiveSymbol, BuyResponse, ProposalResponse } from '@deriv/core';
import { useDerivWSContext } from '@/components/custom/deriv-ws-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { getLastDigit, pipSizeFromPip } from '@/lib/digit-stats';

const KINGSBVIII_SYMBOLS = [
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
  'JD10',
  'JD25',
  'JD50',
  'JD75',
  'JD100',
] as const;

type KingsbviiiSymbol = (typeof KINGSBVIII_SYMBOLS)[number];
type Direction = 'OVER' | 'UNDER';
type BotStatus = 'STOPPED' | 'SCANNING' | 'TRADING';

interface DigitSample {
  epoch: number;
  quote: number;
  digit: number;
}

interface Setup {
  symbol: KingsbviiiSymbol;
  direction: Direction;
  barrier: 2 | 3 | 6 | 7;
  triggerDigit: number;
  triggerPercent: number;
  setupKey: string;
}

interface RecoveryPlan {
  direction: Direction;
  barrier: 3 | 6;
}

interface MarketSnapshot {
  symbol: KingsbviiiSymbol;
  latestDigit: number | null;
  percentages: number[];
  samples: number;
}

interface TradeLogEntry {
  id: number;
  text: string;
  time: string;
  won: boolean | null;
}

interface TickData {
  symbol?: unknown;
  quote?: unknown;
  epoch?: unknown;
  pip_size?: unknown;
}

const STRATEGIES = [
  { direction: 'OVER', barrier: 2, triggerDigits: [0, 1, 2] },
  { direction: 'OVER', barrier: 3, triggerDigits: [0, 1, 2, 3] },
  { direction: 'UNDER', barrier: 7, triggerDigits: [7, 8, 9] },
  { direction: 'UNDER', barrier: 6, triggerDigits: [6, 7, 8, 9] },
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unexpected trading error.';
}

function isOneSecondSymbol(symbol: KingsbviiiSymbol): boolean {
  return symbol.startsWith('1HZ');
}

function getPercentages(digits: number[]): number[] {
  const counts = Array.from({ length: 10 }, () => 0);
  for (const digit of digits) counts[digit] += 1;
  return counts;
}

function findBestSetup(
  histories: Map<KingsbviiiSymbol, DigitSample[]>,
  symbols: KingsbviiiSymbol[],
  recoveryPlan: RecoveryPlan | null
): Setup | null {
  const candidates: Setup[] = [];

  for (const symbol of symbols) {
    const history = histories.get(symbol);
    if (!history || history.length < 100) continue;
    const counts = getPercentages(history.map(({ digit }) => digit));

    for (const strategy of STRATEGIES) {
      if (
        recoveryPlan &&
        (strategy.direction !== recoveryPlan.direction || strategy.barrier !== recoveryPlan.barrier)
      ) {
        continue;
      }

      const targetDigits: readonly number[] = strategy.triggerDigits;
      const targetCount = targetDigits.reduce((total, digit) => total + counts[digit], 0);
      if (targetDigits.some((digit) => counts[digit] >= 10) || targetCount * 2 === 100) continue;

      const triggerPercent = Math.min(...targetDigits.map((digit) => counts[digit]));
      const rarestDigits = targetDigits.filter((digit) => counts[digit] === triggerPercent);
      if (rarestDigits.length !== 1) continue;
      const triggerDigit = rarestDigits[0];
      const competingDigits = counts.filter(
        (_, digit) => !targetDigits.includes(digit)
      );
      if (competingDigits.includes(triggerPercent)) continue;

      candidates.push({
        symbol,
        direction: strategy.direction,
        barrier: strategy.barrier,
        triggerDigit,
        triggerPercent,
        setupKey: `${symbol}:${strategy.direction}:${strategy.barrier}:${triggerDigit}`,
      });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((left, right) => left.triggerPercent - right.triggerPercent);
  if (candidates.length > 1 && candidates[0].triggerPercent === candidates[1].triggerPercent) {
    return null;
  }
  return candidates[0];
}

function getRecoveryPlan(direction: Direction, barrier: Setup['barrier']): RecoveryPlan {
  if (direction === 'OVER') return { direction: 'OVER', barrier: 3 };
  return { direction: 'UNDER', barrier: 6 };
}

function isConfirmingDigit(direction: Direction, barrier: Setup['barrier'], digit: number): boolean {
  return direction === 'OVER' ? digit > barrier : digit < barrier;
}

function getMarketLabel(symbol: KingsbviiiSymbol, symbols: ActiveSymbol[]): string {
  return symbols.find((item) => item.underlying_symbol === symbol)?.underlying_symbol_name ?? symbol;
}

export function KingsbviiiTerminal({
  symbols,
  onSymbolLockChange,
  symbolLockedByOtherMode = false,
}: {
  symbols: ActiveSymbol[];
  onSymbolLockChange: (locked: boolean) => void;
  symbolLockedByOtherMode?: boolean;
}) {
  const { ws, isConnected, auth } = useDerivWSContext();
  const [selectedMarket, setSelectedMarket] = useState<'ALL' | KingsbviiiSymbol>('ALL');
  const [baseStake, setBaseStake] = useState('1');
  const [martingale, setMartingale] = useState('1.3');
  const [takeProfit, setTakeProfit] = useState('10');
  const [stopLoss, setStopLoss] = useState('10');
  const [profit, setProfit] = useState(0);
  const [currentStake, setCurrentStake] = useState(1);
  const [recoveryPlan, setRecoveryPlan] = useState<RecoveryPlan | null>(null);
  const [botEnabled, setBotEnabled] = useState(false);
  const [isInitializing, setIsInitializing] = useState(false);
  const [status, setStatus] = useState<BotStatus>('STOPPED');
  const [tradeInProgress, setTradeInProgress] = useState(false);
  const [markets, setMarkets] = useState<MarketSnapshot[]>([]);
  const [tradeLog, setTradeLog] = useState<TradeLogEntry[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const botEnabledRef = useRef(false);
  const tradeInProgressRef = useRef(false);
  const readyRef = useRef(false);
  const historiesRef = useRef<Map<KingsbviiiSymbol, DigitSample[]>>(new Map());
  const pendingSamplesRef = useRef<Map<KingsbviiiSymbol, DigitSample[]>>(new Map());
  const readySymbolsRef = useRef<Set<KingsbviiiSymbol>>(new Set());
  const lastTickRef = useRef<Map<KingsbviiiSymbol, Pick<DigitSample, 'epoch' | 'quote'>>>(new Map());
  const subscriptionsRef = useRef<Array<() => Promise<void>>>([]);
  const settlementUnsubscribeRef = useRef<(() => Promise<void>) | null>(null);
  const profitRef = useRef(0);
  const baseStakeRef = useRef(1);
  const currentStakeRef = useRef(1);
  const martingaleRef = useRef(1.3);
  const takeProfitRef = useRef(10);
  const stopLossRef = useRef(10);
  const recoveryPlanRef = useRef<RecoveryPlan | null>(null);
  const sequenceRef = useRef<{ setupKey: string | null; armed: boolean; confirmations: number }>({
    setupKey: null,
    armed: false,
    confirmations: 0,
  });
  const autoRestartLockedRef = useRef(false);
  const logIdRef = useRef(0);

  const supportedMarkets = useMemo(
    () =>
      symbols.filter(
        (item): item is ActiveSymbol & { underlying_symbol: KingsbviiiSymbol } =>
          KINGSBVIII_SYMBOLS.includes(item.underlying_symbol as KingsbviiiSymbol)
      ),
    [symbols]
  );
  const tradableMarkets = useMemo(
    () =>
      supportedMarkets.filter(
        (item) => item.exchange_is_open !== 0 && item.is_trading_suspended !== 1
      ),
    [supportedMarkets]
  );
  const displayedMarkets = useMemo(
    () =>
      selectedMarket === 'ALL'
        ? tradableMarkets.map((item) => item.underlying_symbol)
        : tradableMarkets.some((item) => item.underlying_symbol === selectedMarket)
          ? [selectedMarket]
          : [],
    [selectedMarket, tradableMarkets]
  );

  const addLog = useCallback((text: string, won: boolean | null = null) => {
    setTradeLog((current) =>
      [{ id: ++logIdRef.current, text, time: new Date().toLocaleTimeString(), won }, ...current].slice(
        0,
        30
      )
    );
  }, []);

  const stopTickStreams = useCallback(() => {
    readyRef.current = false;
    readySymbolsRef.current.clear();
    lastTickRef.current.clear();
    const subscriptions = subscriptionsRef.current.splice(0);
    for (const unsubscribe of subscriptions) {
      void unsubscribe().catch((error: unknown) => {
        setErrorMessage(`Tick stream close failed: ${getErrorMessage(error)}`);
      });
    }
  }, []);

  const updateSnapshot = useCallback((symbol: KingsbviiiSymbol, latestDigit?: number) => {
    const history = historiesRef.current.get(symbol) ?? [];
    const counts = getPercentages(history.map(({ digit }) => digit));
    const percentages = counts.map((count) =>
      history.length > 0 ? Math.round((count / history.length) * 1000) / 10 : 0
    );
    setMarkets((current) =>
      current.map((market) =>
        market.symbol === symbol
          ? {
              ...market,
              latestDigit: latestDigit ?? market.latestDigit,
              percentages,
              samples: history.length,
            }
          : market
      )
    );
  }, []);

  const processTick = useCallback(
    (symbol: KingsbviiiSymbol, digit: number) => {
      if (!botEnabledRef.current || !readyRef.current || tradeInProgressRef.current) return;
      const setup = findBestSetup(
        historiesRef.current,
        displayedMarkets,
        recoveryPlanRef.current
      );
      const sequence = sequenceRef.current;
      if (sequence.setupKey !== (setup?.setupKey ?? null)) {
        sequenceRef.current = {
          setupKey: setup?.setupKey ?? null,
          armed: false,
          confirmations: 0,
        };
      }
      if (!setup || setup.symbol !== symbol) return;

      const currentSequence = sequenceRef.current;
      if (!currentSequence.armed) {
        if (digit === setup.triggerDigit) {
          currentSequence.armed = true;
          currentSequence.confirmations = 0;
        }
        return;
      }

      if (isConfirmingDigit(setup.direction, setup.barrier, digit)) {
        currentSequence.confirmations += 1;
        if (currentSequence.confirmations === 2) {
          currentSequence.armed = false;
          currentSequence.confirmations = 0;
          void executeTradeRef.current(setup, digit);
        }
      } else {
        currentSequence.armed = digit === setup.triggerDigit;
        currentSequence.confirmations = 0;
      }
    },
    [displayedMarkets]
  );

  const executeTradeRef = useRef<(setup: Setup, entryDigit: number) => Promise<void>>(
    async () => {}
  );

  const executeTrade = useCallback(
    async (setup: Setup, entryDigit: number) => {
      if (!ws || !auth.activeAccount || tradeInProgressRef.current || !botEnabledRef.current) return;
      tradeInProgressRef.current = true;
      setTradeInProgress(true);
      setStatus('TRADING');
      setErrorMessage(null);

      const stake = currentStakeRef.current;
      const contractType = setup.direction === 'OVER' ? 'DIGITOVER' : 'DIGITUNDER';
      const recovery = recoveryPlanRef.current !== null;
      addLog(
        `BUY ${setup.direction} ${setup.barrier} · ${setup.symbol} · digit ${entryDigit} · $${stake.toFixed(2)}${recovery ? ' · recovery' : ''}.`
      );
      let buyAccepted = false;

      try {
        const proposalResponse = await ws.send<ProposalResponse>({
          proposal: 1,
          amount: stake,
          basis: 'stake',
          contract_type: contractType,
          currency: auth.activeAccount.currency,
          duration: isOneSecondSymbol(setup.symbol) ? 2 : 1,
          duration_unit: 't',
          underlying_symbol: setup.symbol,
          barrier: String(setup.barrier),
        });
        const proposal = proposalResponse.proposal;
        if (!proposal?.id || !Number.isFinite(proposal.ask_price)) {
          throw new Error('Deriv did not return a valid proposal for the purchase.');
        }

        const buyResponse = await ws.send<BuyResponse>({
          buy: proposal.id,
          price: String(proposal.ask_price),
        });
        const contractId = buyResponse.buy?.contract_id;
        if (!contractId) throw new Error('Deriv did not return a contract ID for the purchase.');
        buyAccepted = true;

        let settled = false;
        let unsubscribeContract: (() => Promise<void>) | null = null;
        const subscription = await ws.subscribe(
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

            const profitValue = contract.profit;
            const result =
              typeof profitValue === 'number' ||
              (typeof profitValue === 'string' && profitValue.trim() !== '')
                ? Number(profitValue)
                : Number.NaN;
            if (!Number.isFinite(result)) {
              tradeInProgressRef.current = false;
              setTradeInProgress(false);
              autoRestartLockedRef.current = true;
              botEnabledRef.current = false;
              setBotEnabled(false);
              setStatus('STOPPED');
              stopTickStreams();
              setErrorMessage('Deriv settlement did not include a valid profit/loss amount.');
              addLog(`STOP · ${setup.direction} ${setup.barrier} · settlement P/L unavailable.`);
              return;
            }

            const won = result > 0;
            const nextProfit = profitRef.current + result;
            profitRef.current = nextProfit;
            setProfit(nextProfit);
            addLog(
              `${won ? 'WIN' : 'LOSS'} ${setup.direction} ${setup.barrier} · digit ${entryDigit} · P/L ${result >= 0 ? '+' : ''}$${result.toFixed(2)}.`,
              won
            );

            if (won) {
              recoveryPlanRef.current = null;
              currentStakeRef.current = baseStakeRef.current;
              setRecoveryPlan(null);
              setCurrentStake(baseStakeRef.current);
            } else {
              const nextPlan = getRecoveryPlan(setup.direction, setup.barrier);
              recoveryPlanRef.current = nextPlan;
              const nextStake = Number((stake * martingaleRef.current).toFixed(2));
              currentStakeRef.current = nextStake;
              setRecoveryPlan(nextPlan);
              setCurrentStake(nextStake);
            }

            tradeInProgressRef.current = false;
            setTradeInProgress(false);
            const target = takeProfitRef.current;
            const limit = stopLossRef.current;
            if (target > 0 && nextProfit >= target) {
              autoRestartLockedRef.current = true;
              botEnabledRef.current = false;
              setBotEnabled(false);
              setStatus('STOPPED');
              recoveryPlanRef.current = null;
              currentStakeRef.current = baseStakeRef.current;
              setRecoveryPlan(null);
              setCurrentStake(baseStakeRef.current);
              stopTickStreams();
              addLog(`TP reached · $${nextProfit.toFixed(2)} · auto-trading locked.`, true);
            } else if (limit > 0 && nextProfit <= -limit) {
              autoRestartLockedRef.current = true;
              botEnabledRef.current = false;
              setBotEnabled(false);
              setStatus('STOPPED');
              recoveryPlanRef.current = null;
              currentStakeRef.current = baseStakeRef.current;
              setRecoveryPlan(null);
              setCurrentStake(baseStakeRef.current);
              stopTickStreams();
              addLog(`SL reached · $${nextProfit.toFixed(2)} · auto-trading locked.`);
            } else if (botEnabledRef.current) {
              setStatus('SCANNING');
              sequenceRef.current = { setupKey: null, armed: false, confirmations: 0 };
            }

            if (unsubscribeContract) {
              void unsubscribeContract().catch((error: unknown) => {
                setErrorMessage(`Contract stream close failed: ${getErrorMessage(error)}`);
              });
              settlementUnsubscribeRef.current = null;
            }
          }
        );
        unsubscribeContract = subscription.unsubscribe;
        settlementUnsubscribeRef.current = subscription.unsubscribe;
        if (settled) {
          await subscription.unsubscribe();
          settlementUnsubscribeRef.current = null;
        }
      } catch (error) {
        const message = getErrorMessage(error);
        tradeInProgressRef.current = false;
        setTradeInProgress(false);
        if (!buyAccepted) {
          setStatus(botEnabledRef.current ? 'SCANNING' : 'STOPPED');
          setErrorMessage(message);
          addLog(`BUY rejected · ${setup.direction} ${setup.barrier} · ${message}.`);
        } else {
          botEnabledRef.current = false;
          setBotEnabled(false);
          setStatus('STOPPED');
          stopTickStreams();
          setErrorMessage(`Contract was purchased but settlement monitoring failed: ${message}`);
          addLog(`STOP · purchased contract settlement monitoring failed.`);
        }
      }
    },
    [addLog, auth.activeAccount, stopTickStreams, ws]
  );
  executeTradeRef.current = executeTrade;

  const startScanning = useCallback(async () => {
    if (!ws || !isConnected || !auth.wsUrl || !auth.activeAccount) {
      setErrorMessage('Connect and log in to your Deriv account before starting kingsbviii.');
      return;
    }
    const stake = Number(baseStake);
    const multiplier = Number(martingale);
    const target = Number(takeProfit);
    const limit = Number(stopLoss);
    if (!Number.isFinite(stake) || stake < 0.35) {
      setErrorMessage('Base stake must be at least 0.35.');
      return;
    }
    if (!Number.isFinite(multiplier) || multiplier <= 0) {
      setErrorMessage('Martingale must be greater than zero.');
      return;
    }
    if (!Number.isFinite(target) || target <= 0 || !Number.isFinite(limit) || limit <= 0) {
      setErrorMessage('Take Profit and Stop Loss must both be greater than zero.');
      return;
    }
    if (botEnabledRef.current || tradeInProgressRef.current || isInitializing) return;

    const selectedSymbols = displayedMarkets;
    if (selectedSymbols.length === 0) {
      setErrorMessage('No open, supported markets are available for the selected market.');
      return;
    }

    autoRestartLockedRef.current = false;
    profitRef.current = 0;
    setProfit(0);
    baseStakeRef.current = stake;
    currentStakeRef.current = stake;
    martingaleRef.current = multiplier;
    takeProfitRef.current = target;
    stopLossRef.current = limit;
    recoveryPlanRef.current = null;
    setRecoveryPlan(null);
    setCurrentStake(stake);
    sequenceRef.current = { setupKey: null, armed: false, confirmations: 0 };
    historiesRef.current = new Map(selectedSymbols.map((symbol) => [symbol, []]));
    pendingSamplesRef.current = new Map(selectedSymbols.map((symbol) => [symbol, []]));
    readySymbolsRef.current = new Set();
    setMarkets(
      selectedSymbols.map((symbol) => ({
        symbol,
        latestDigit: null,
        percentages: Array.from({ length: 10 }, () => 0),
        samples: 0,
      }))
    );
    setErrorMessage(null);
    setIsInitializing(true);
    setStatus('SCANNING');
    botEnabledRef.current = true;
    setBotEnabled(true);

    const results = await Promise.allSettled(
      selectedSymbols.map(async (symbol) => {
        const market = supportedMarkets.find((item) => item.underlying_symbol === symbol);
        const pipSize = pipSizeFromPip(market?.pip_size ?? 0.01);
        const subscription = await ws.subscribe({ ticks: symbol }, (data) => {
          if (!botEnabledRef.current || data.msg_type !== 'tick' || !isRecord(data.tick)) return;
          const tick = data.tick as TickData;
          if (
            tick.symbol !== symbol ||
            typeof tick.quote !== 'number' ||
            !Number.isFinite(tick.quote) ||
            typeof tick.epoch !== 'number'
          ) {
            return;
          }
          const tickPipSize =
            typeof tick.pip_size === 'number' ? pipSizeFromPip(tick.pip_size) : pipSize;
          const sample = {
            epoch: tick.epoch,
            quote: tick.quote,
            digit: getLastDigit(tick.quote, tickPipSize),
          };
          if (!readySymbolsRef.current.has(symbol)) {
            const pending = pendingSamplesRef.current.get(symbol) ?? [];
            pending.push(sample);
            pendingSamplesRef.current.set(symbol, pending);
            return;
          }
          const previousTick = lastTickRef.current.get(symbol);
          if (
            previousTick &&
            (sample.epoch < previousTick.epoch ||
              (sample.epoch === previousTick.epoch && sample.quote === previousTick.quote))
          ) {
            return;
          }
          lastTickRef.current.set(symbol, { epoch: sample.epoch, quote: sample.quote });
          const history = historiesRef.current.get(symbol) ?? [];
          history.push(sample);
          if (history.length > 100) history.shift();
          historiesRef.current.set(symbol, history);
          updateSnapshot(symbol, sample.digit);
          processTick(symbol, sample.digit);
        });
        subscriptionsRef.current.push(subscription.unsubscribe);

        let initialDigits: DigitSample[] = [];
        let historyError: string | null = null;
        try {
          const response = await ws.send<{
            history?: { prices?: number[]; times?: number[] };
          }>({
            ticks_history: symbol,
            end: 'latest',
            count: 100,
            style: 'ticks',
          });
          const prices = response.history?.prices;
          const times = response.history?.times;
          if (!Array.isArray(prices) || !Array.isArray(times)) {
            throw new Error(`Deriv returned invalid 100-tick history for ${symbol}.`);
          }
          initialDigits = prices
            .map((quote, index) => ({
              epoch: times[index],
              quote,
              digit: getLastDigit(quote, pipSize),
            }))
            .filter(
              (sample): sample is DigitSample =>
                typeof sample.epoch === 'number' && Number.isFinite(sample.quote)
            )
            .slice(-100);
        } catch (error) {
          historyError = `${symbol}: ${getErrorMessage(error)}`;
        }
        const pending = pendingSamplesRef.current.get(symbol) ?? [];
        const merged = new Map<string, DigitSample>();
        for (const sample of [...initialDigits, ...pending]) {
          merged.set(`${sample.epoch}:${sample.quote}`, sample);
        }
        const sortedSamples = Array.from(merged.values())
          .sort((left, right) => left.epoch - right.epoch)
          .slice(-100);
        historiesRef.current.set(symbol, sortedSamples);
        const lastSample = sortedSamples.at(-1);
        if (lastSample) {
          lastTickRef.current.set(symbol, {
            epoch: lastSample.epoch,
            quote: lastSample.quote,
          });
        }
        pendingSamplesRef.current.set(symbol, []);
        readySymbolsRef.current.add(symbol);
        return { symbol, historyError };
      })
    );

    const initialized = results.filter(
      (result): result is PromiseFulfilledResult<{ symbol: KingsbviiiSymbol; historyError: string | null }> =>
        result.status === 'fulfilled'
    );
    if (initialized.length === 0 || subscriptionsRef.current.length === 0) {
      botEnabledRef.current = false;
      setBotEnabled(false);
      setStatus('STOPPED');
      setIsInitializing(false);
      stopTickStreams();
      const firstFailure = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      );
      setErrorMessage(
        firstFailure
          ? `Could not start any market streams: ${getErrorMessage(firstFailure.reason)}`
          : 'Could not start any market streams.'
      );
      return;
    }

    readyRef.current = true;
    for (const result of initialized) updateSnapshot(result.value.symbol);
    setIsInitializing(false);
    const historyErrors = initialized
      .map((result) => result.value.historyError)
      .filter((message): message is string => message !== null);
    if (historyErrors.length > 0 || initialized.length !== selectedSymbols.length) {
      const subscriptionErrors = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      );
      const failedSubscriptions = subscriptionErrors.length;
      const firstHistoryError = historyErrors[0];
      const firstSubscriptionError =
        failedSubscriptions > 0 ? getErrorMessage(subscriptionErrors[0].reason) : null;
      setErrorMessage(
        `Some markets are warming from live ticks${firstHistoryError ? ` (${firstHistoryError})` : ''}${failedSubscriptions ? `; ${failedSubscriptions} market stream(s) failed (${firstSubscriptionError})` : ''}.`
      );
    }
    addLog(
      `Scanner started · ${initialized.length} market${initialized.length === 1 ? '' : 's'} · 100-tick analysis.`
    );
  }, [
    addLog,
    auth.activeAccount,
    auth.wsUrl,
    baseStake,
    displayedMarkets,
    isConnected,
    isInitializing,
    martingale,
    processTick,
    stopLoss,
    stopTickStreams,
    supportedMarkets,
    takeProfit,
    updateSnapshot,
    ws,
  ]);

  const stopScanning = useCallback(() => {
    if (tradeInProgressRef.current || isInitializing) return;
    botEnabledRef.current = false;
    setBotEnabled(false);
    setStatus('STOPPED');
    sequenceRef.current = { setupKey: null, armed: false, confirmations: 0 };
    stopTickStreams();
    addLog('Scanner stopped by user.');
  }, [addLog, isInitializing, stopTickStreams]);

  useEffect(() => {
    onSymbolLockChange(botEnabled || tradeInProgress);
    return () => onSymbolLockChange(false);
  }, [botEnabled, onSymbolLockChange, tradeInProgress]);

  useEffect(
    () => () => {
      botEnabledRef.current = false;
      readyRef.current = false;
      lastTickRef.current.clear();
      const subscriptions = subscriptionsRef.current.splice(0);
      for (const unsubscribe of subscriptions) {
        void unsubscribe().catch((error: unknown) => {
          console.error(`kingsbviii tick stream close failed: ${getErrorMessage(error)}`);
        });
      }
      const unsubscribe = settlementUnsubscribeRef.current;
      if (unsubscribe) {
        void unsubscribe().catch((error: unknown) => {
          console.error(`kingsbviii contract stream close failed: ${getErrorMessage(error)}`);
        });
      }
    },
    []
  );

  const nextPlanLabel = recoveryPlan
    ? `${recoveryPlan.direction} ${recoveryPlan.barrier}`
    : 'Auto scan';
  const accountCurrency = auth.activeAccount?.currency ?? 'USD';

  return (
    <section className="mx-auto w-full max-w-7xl px-3 py-3 sm:px-4 sm:py-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-primary">Burnitor Trader</p>
          <h2 className="text-xl font-bold text-foreground sm:text-2xl">kingsbviii Trading Terminal</h2>
        </div>
        <span className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 text-sm">
          <span className={`h-2 w-2 rounded-full ${isConnected ? 'bg-emerald-400' : 'animate-pulse bg-amber-400'}`} />
          {!isConnected ? 'Reconnecting' : status}
        </span>
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(360px,0.9fr)]">
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Autonomous live scanner</CardTitle>
              <p className="text-sm text-muted-foreground">
                100-tick digit percentages · unique lowest trigger · two confirming ticks · one open trade at a time
              </p>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-left text-sm">
                  <thead className="border-b text-xs text-muted-foreground">
                    <tr>
                      <th className="py-2">Market</th>
                      <th className="py-2">Last</th>
                      <th className="py-2">Digits 0–9 (%)</th>
                      <th className="py-2">Ticks</th>
                    </tr>
                  </thead>
                  <tbody>
                    {markets.map((market) => (
                      <tr key={market.symbol} className="border-b last:border-0">
                        <td className="py-2 font-medium">
                          {market.symbol}
                          <span className="block text-xs text-muted-foreground">
                            {getMarketLabel(market.symbol, supportedMarkets)}
                          </span>
                        </td>
                        <td className="py-2 tabular-nums">{market.latestDigit ?? '—'}</td>
                        <td className="py-2 tabular-nums">
                          {market.percentages.map((percentage, digit) => (
                            <span key={digit} className="mr-1 whitespace-nowrap text-xs">
                              {digit}:{market.samples ? `${percentage}%` : '—'}
                            </span>
                          ))}
                        </td>
                        <td className="py-2 tabular-nums">{market.samples}</td>
                      </tr>
                    ))}
                    {markets.length === 0 && (
                      <tr>
                        <td colSpan={4} className="py-5 text-center text-muted-foreground">
                          Start the scanner to analyze live markets.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex-row items-center justify-between space-y-0">
              <CardTitle>Trade log</CardTitle>
              <span className={`text-sm font-semibold tabular-nums ${profit >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                Net P/L: {profit >= 0 ? '+' : ''}{profit.toFixed(2)} {accountCurrency}
              </span>
            </CardHeader>
            <CardContent>
              <div className="h-52 space-y-2 overflow-y-auto rounded-lg bg-background p-3" aria-live="polite">
                {tradeLog.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Scanner and trade activity will appear here.</p>
                ) : (
                  tradeLog.map((entry) => (
                    <div key={entry.id} className="flex gap-2 text-sm">
                      <time className="shrink-0 text-xs tabular-nums text-muted-foreground">{entry.time}</time>
                      <span className={entry.won === null ? 'text-foreground' : entry.won ? 'text-emerald-400' : 'text-red-400'}>
                        {entry.text}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </CardContent>
          </Card>
        </div>

        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Scanner &amp; risk controls</CardTitle>
              <p className="text-sm text-muted-foreground">
                {tradeInProgress ? 'Contract settling' : `${status} · Next setup: ${nextPlanLabel}`}
              </p>
            </CardHeader>
            <CardContent className="space-y-4">
              <label className="block space-y-1 text-xs text-muted-foreground">
                Market (choose one or scan all supported indices)
                <select
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground disabled:opacity-60"
                  value={selectedMarket}
                  disabled={botEnabled || tradeInProgress || isInitializing || symbolLockedByOtherMode}
                  onChange={(event) =>
                    setSelectedMarket(event.target.value as 'ALL' | KingsbviiiSymbol)
                  }
                >
                  <option value="ALL">All open supported markets</option>
                  {KINGSBVIII_SYMBOLS.map((symbol) => {
                    const market = supportedMarkets.find((item) => item.underlying_symbol === symbol);
                    const isOpen = tradableMarkets.some((item) => item.underlying_symbol === symbol);
                    return (
                      <option key={symbol} value={symbol} disabled={!isOpen}>
                        {getMarketLabel(symbol, supportedMarkets)} ({symbol}){isOpen ? '' : ' · unavailable'}
                      </option>
                    );
                  })}
                </select>
              </label>

              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1 text-xs text-muted-foreground">
                  Base stake ({accountCurrency})
                  <Input
                    type="number"
                    min="0.35"
                    step="0.01"
                    value={baseStake}
                    disabled={botEnabled || tradeInProgress || isInitializing}
                    onChange={(event) => setBaseStake(event.target.value)}
                  />
                </label>
                <label className="space-y-1 text-xs text-muted-foreground">
                  Martingale multiplier
                  <Input
                    type="number"
                    min="0.01"
                    step="0.01"
                    value={martingale}
                    disabled={botEnabled || tradeInProgress || isInitializing}
                    onChange={(event) => setMartingale(event.target.value)}
                  />
                </label>
                <label className="space-y-1 text-xs text-muted-foreground">
                  Take Profit ({accountCurrency})
                  <Input
                    type="number"
                    min="0.01"
                    step="0.01"
                    value={takeProfit}
                    disabled={botEnabled || tradeInProgress || isInitializing}
                    onChange={(event) => setTakeProfit(event.target.value)}
                  />
                </label>
                <label className="space-y-1 text-xs text-muted-foreground">
                  Stop Loss ({accountCurrency})
                  <Input
                    type="number"
                    min="0.01"
                    step="0.01"
                    value={stopLoss}
                    disabled={botEnabled || tradeInProgress || isInitializing}
                    onChange={(event) => setStopLoss(event.target.value)}
                  />
                </label>
              </div>

              <div className="rounded-lg bg-background px-3 py-2 text-sm">
                Next stake: <span className="font-semibold text-primary">{currentStake.toFixed(2)} {accountCurrency}</span>
                <span className="ml-2 text-muted-foreground">· after loss routes to {nextPlanLabel}</span>
              </div>

              {errorMessage && (
                <p role="alert" className="text-sm text-destructive">{errorMessage}</p>
              )}

              {botEnabled || isInitializing ? (
                <Button
                  type="button"
                  variant="destructive"
                  className="w-full"
                  onClick={stopScanning}
                  disabled={tradeInProgress || isInitializing}
                >
                  {isInitializing ? 'Connecting feeds…' : tradeInProgress ? 'Trade settling…' : 'Stop scanner'}
                </Button>
              ) : (
                <Button
                  type="button"
                  className="w-full"
                  onClick={() => void startScanning()}
                  disabled={!isConnected || !auth.wsUrl || symbolLockedByOtherMode}
                >
                  {autoRestartLockedRef.current ? 'Manually reset & start scanner' : 'Start autonomous scanner'}
                </Button>
              )}
              {!auth.wsUrl && (
                <p className="text-xs text-amber-300">Log in to your Deriv account before starting trades.</p>
              )}
              <p className="text-xs text-muted-foreground">
                Standard and Jump indices use 1 tick; 1-second Volatility indices use 2 ticks. TP/SL halt the scanner until manually restarted.
              </p>
            </CardContent>
          </Card>
        </div>
      </div>
    </section>
  );
}
