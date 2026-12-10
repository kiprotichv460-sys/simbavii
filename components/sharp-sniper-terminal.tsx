'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ActiveSymbol, BuyResponse, ProposalResponse } from '@deriv/core';
import { useDerivWSContext } from '@/components/custom/deriv-ws-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { getLastDigit, pipSizeFromPip } from '@/lib/digit-stats';

const VOLATILITY_SYMBOLS = [
  'R_10',
  'R_25',
  'R_50',
  'R_75',
  'R_100',
  '1HZ10V',
  '1HZ25V',
  '1HZ50V',
  '1HZ75V',
  '1HZ100V',
] as const;

const ONE_SECOND_VOLATILITY_SYMBOLS = [
  '1HZ10V',
  '1HZ25V',
  '1HZ50V',
  '1HZ75V',
  '1HZ100V',
] as const;
const ONE_SECOND_VOLATILITY_SYMBOL_SET: ReadonlySet<string> = new Set(
  ONE_SECOND_VOLATILITY_SYMBOLS
);

type VolatilitySymbol = (typeof VOLATILITY_SYMBOLS)[number];
type BotStatus = 'STOPPED' | 'SCANNING' | 'TRADING' | 'COOLDOWN';
type DigitPattern = number | readonly number[];

interface TriggerPattern {
  side: 'OVER' | 'UNDER';
  sequence: string;
  digits: readonly DigitPattern[];
}

const DIGITS_1_TO_9 = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
const DIGITS_2_TO_9 = [2, 3, 4, 5, 6, 7, 8, 9] as const;
const DIGITS_3_TO_9 = [3, 4, 5, 6, 7, 8, 9] as const;
const DIGITS_0_TO_9 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
const DIGITS_0_TO_7 = [0, 1, 2, 3, 4, 5, 6, 7] as const;

const COMMON_UNDER_PATTERNS: TriggerPattern[] = [
  { side: 'UNDER', sequence: '8->9->9', digits: [8, 9, 9] },
  { side: 'UNDER', sequence: '8->9->8', digits: [8, 9, 8] },
  { side: 'UNDER', sequence: '9->9->8', digits: [9, 9, 8] },
  { side: 'UNDER', sequence: '8->8->9', digits: [8, 8, 9] },
];

const STANDARD_TRIGGER_PATTERNS: TriggerPattern[] = [
  { side: 'OVER', sequence: '1->0->0->1', digits: [1, 0, 0, 1] },
  { side: 'OVER', sequence: '0->0->1->0', digits: [0, 0, 1, 0] },
  { side: 'OVER', sequence: '0->0->0->0', digits: [0, 0, 0, 0] },
  { side: 'OVER', sequence: '1->1->0->0->1', digits: [1, 1, 0, 0, 1] },
  { side: 'OVER', sequence: '0->1->1->0', digits: [0, 1, 1, 0] },
  { side: 'OVER', sequence: '0->0->[1..9]->0->0', digits: [0, 0, DIGITS_1_TO_9, 0, 0] },
  { side: 'OVER', sequence: '0->1->0->[2..9]->0', digits: [0, 1, 0, DIGITS_2_TO_9, 0] },
  { side: 'OVER', sequence: '0->1->0->[2..9]->1', digits: [0, 1, 0, DIGITS_2_TO_9, 1] },
  ...COMMON_UNDER_PATTERNS,
  { side: 'UNDER', sequence: '8->9', digits: [8, 9, DIGITS_0_TO_9] },
  { side: 'UNDER', sequence: '9->[0..7]->9', digits: [9, DIGITS_0_TO_7, 9] },
];

const ONE_SECOND_TRIGGER_PATTERNS: TriggerPattern[] = [
  {
    side: 'OVER',
    sequence: '0->0->0->0->[1..9]->0',
    digits: [0, 0, 0, 0, DIGITS_1_TO_9, 0],
  },
  { side: 'OVER', sequence: '0->[3..9]->0', digits: [0, DIGITS_3_TO_9, 0] },
  { side: 'OVER', sequence: '1->0->0', digits: [1, 0, 0] },
  { side: 'OVER', sequence: '0->1->0', digits: [0, 1, 0] },
  ...COMMON_UNDER_PATTERNS,
];

interface MarketSnapshot {
  symbol: VolatilitySymbol;
  digit: number | null;
  overPercent: number;
  underPercent: number;
  samples: number;
}

interface TriggerCandidate {
  symbol: VolatilitySymbol;
  side: 'OVER' | 'UNDER';
  sequence: string;
}

interface DigitSample {
  epoch: number;
  quote: number;
  digit: number;
}

interface TradeLogEntry {
  id: number;
  text: string;
  time: string;
  won: boolean;
  kind: 'match' | 'entry' | 'settlement';
}

interface SequenceProgress {
  tracker: number[];
  trigger: Pick<TriggerCandidate, 'side' | 'sequence'> | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function percentage(samples: DigitSample[], direction: 'OVER' | 'UNDER'): number {
  if (samples.length === 0) return 0;
  const wins = samples.filter(({ digit }) => direction === 'OVER' ? digit > 1 : digit < 8).length;
  return (wins / samples.length) * 100;
}

function advanceSequence(
  tracker: number[],
  digit: number,
  isOneSecondVolatility: boolean
): SequenceProgress {
  const sequence = [...tracker, digit];
  const patterns = isOneSecondVolatility
    ? ONE_SECOND_TRIGGER_PATTERNS
    : STANDARD_TRIGGER_PATTERNS;
  const trigger = patterns.reduce<TriggerPattern | null>((matched, pattern) => {
    if (pattern.digits.length > sequence.length) return matched;
    const matchedDigits = sequence.slice(-pattern.digits.length);
    const matches = pattern.digits.every((expected, index) =>
      typeof expected === 'number'
        ? matchedDigits[index] === expected
        : expected.includes(matchedDigits[index])
    );
    return matches && (!matched || pattern.digits.length > matched.digits.length)
      ? pattern
      : matched;
  }, null);

  return trigger
    ? { tracker: [], trigger: { side: trigger.side, sequence: trigger.sequence } }
    : { tracker: sequence.slice(-5), trigger: null };
}

function isOneSecondVolatilitySymbol(symbol: VolatilitySymbol): boolean {
  return ONE_SECOND_VOLATILITY_SYMBOL_SET.has(symbol);
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unexpected trading error.';
}

export function SharpSniperTerminal({
  symbols,
}: {
  symbols: ActiveSymbol[];
}) {
  const { ws, isConnected, auth } = useDerivWSContext();
  const [baseStake, setBaseStake] = useState('1');
  const [takeProfit, setTakeProfit] = useState('10');
  const [stopLoss, setStopLoss] = useState('10');
  const [takeProfitEnabled, setTakeProfitEnabled] = useState(true);
  const [stopLossEnabled, setStopLossEnabled] = useState(true);
  const [cycleProfit, setCycleProfit] = useState(0);
  const [status, setStatus] = useState<BotStatus>('STOPPED');
  const [markets, setMarkets] = useState<MarketSnapshot[]>([]);
  const [tradeLog, setTradeLog] = useState<TradeLogEntry[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activeTrade, setActiveTrade] = useState<string | null>(null);
  const [isInitializing, setIsInitializing] = useState(false);
  const [patternStatus, setPatternStatus] = useState<string | null>(null);

  const botEnabledRef = useRef(false);
  const tradeInProgressRef = useRef(false);
  const setupInProgressRef = useRef(false);
  const readyRef = useRef(false);
  const historiesRef = useRef<Map<VolatilitySymbol, DigitSample[]>>(new Map());
  const pendingLiveSamplesRef = useRef<Map<VolatilitySymbol, DigitSample[]>>(new Map());
  const sequenceTrackersRef = useRef<Map<VolatilitySymbol, number[]>>(new Map());
  const pendingEntryTriggersRef = useRef<Map<VolatilitySymbol, TriggerCandidate>>(new Map());
  const candidateRef = useRef<TriggerCandidate[]>([]);
  const subscriptionsRef = useRef<Array<() => Promise<void>>>([]);
  const settlementUnsubscribeRef = useRef<(() => Promise<void>) | null>(null);
  const selectionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const manualStopRef = useRef(false);
  const cycleActiveRef = useRef(false);
  const cycleProfitRef = useRef(0);
  const autoRestartLockedRef = useRef(false);
  const startScanningRef = useRef<(isAutoRestart?: boolean) => Promise<void>>(async () => {});
  const logIdRef = useRef(0);

  const getMarketPip = useCallback(
    (symbol: VolatilitySymbol) =>
      pipSizeFromPip(
        symbols.find((item) => item.underlying_symbol === symbol)?.pip_size ?? 0.01
      ),
    [symbols]
  );

  const updateMarketSnapshot = useCallback((symbol: VolatilitySymbol, digit?: number) => {
    const history = historiesRef.current.get(symbol) ?? [];
    setMarkets((current) =>
      current.map((market) =>
        market.symbol === symbol
          ? {
              ...market,
              ...(digit === undefined ? {} : { digit }),
              overPercent: percentage(history, 'OVER'),
              underPercent: percentage(history, 'UNDER'),
              samples: history.length,
            }
          : market
      )
    );
  }, []);

  const addLog = useCallback((text: string, won: boolean, kind: TradeLogEntry['kind'] = 'settlement') => {
    setTradeLog((current) => [
      { id: ++logIdRef.current, text, time: new Date().toLocaleTimeString(), won, kind },
      ...current,
    ].slice(0, 20));
  }, []);

  const unsubscribeTicks = useCallback(() => {
    const subscriptions = subscriptionsRef.current.splice(0);
    for (const unsubscribe of subscriptions) {
      void unsubscribe().catch((error: unknown) => {
        setErrorMessage(`Tick stream close failed: ${getErrorMessage(error)}`);
      });
    }
  }, []);

  const stopScanning = useCallback(() => {
    manualStopRef.current = true;
    botEnabledRef.current = false;
    cycleActiveRef.current = false;
    readyRef.current = false;
    setPatternStatus(null);
    candidateRef.current = [];
    sequenceTrackersRef.current.clear();
    pendingEntryTriggersRef.current.clear();
    if (selectionTimerRef.current) {
      clearTimeout(selectionTimerRef.current);
      selectionTimerRef.current = null;
    }
    if (cooldownTimerRef.current) {
      clearTimeout(cooldownTimerRef.current);
      cooldownTimerRef.current = null;
    }
    unsubscribeTicks();
    setStatus('STOPPED');
  }, [unsubscribeTicks]);

  const executeTrade = useCallback(
    async (candidate: TriggerCandidate, score: number, stake: number) => {
      if (!ws || !auth.activeAccount || tradeInProgressRef.current || !botEnabledRef.current) {
        return;
      }

      tradeInProgressRef.current = true;
      readyRef.current = false;
      const contractType = candidate.side === 'OVER' ? 'DIGITOVER' : 'DIGITUNDER';
      const contractLabel = candidate.side === 'OVER' ? 'OVER 1' : 'UNDER 8';
      setActiveTrade(
        `${candidate.symbol} · ${candidate.sequence} · ${contractLabel} · ${score.toFixed(1)}%`
      );
      setStatus('TRADING');
      setErrorMessage(null);

      let buyAccepted = false;
      try {
        const proposalResponse = await ws.send<ProposalResponse>({
          proposal: 1,
          amount: stake,
          basis: 'stake',
          contract_type: contractType,
          currency: auth.activeAccount.currency,
          duration: 1,
          duration_unit: 't',
          underlying_symbol: candidate.symbol,
          barrier: candidate.side === 'OVER' ? '1' : '8',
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
            const profit =
              (typeof profitValue === 'number' ||
                (typeof profitValue === 'string' && profitValue.trim() !== ''))
                ? Number(profitValue)
                : Number.NaN;
            const won = contract.status === 'won' || profit > 0;
            const hasValidProfit = Number.isFinite(profit);
            if (!hasValidProfit) {
              setErrorMessage('Deriv settlement did not include a valid profit/loss amount.');
            }
            const settledProfit = hasValidProfit ? profit : 0;
            const nextCycleProfit = cycleProfitRef.current + settledProfit;
            cycleProfitRef.current = nextCycleProfit;
            setCycleProfit(nextCycleProfit);
            const takeProfitAmount = Number(takeProfit);
            const stopLossAmount = Number(stopLoss);
            const profitTargetReached =
              takeProfitEnabled &&
              Number.isFinite(takeProfitAmount) &&
              takeProfitAmount > 0 &&
              nextCycleProfit >= takeProfitAmount;
            const lossLimitReached =
              stopLossEnabled &&
              Number.isFinite(stopLossAmount) &&
              stopLossAmount > 0 &&
              nextCycleProfit <= -stopLossAmount;
            const limitMessage = !hasValidProfit
              ? 'P/L UNAVAILABLE / STOP 🛑'
              : profitTargetReached
                ? 'TP REACHED / STOP 🛑'
                : lossLimitReached
                  ? 'SL HIT / STOP 🛑'
                  : null;
            autoRestartLockedRef.current = limitMessage !== null;
            botEnabledRef.current = false;
            tradeInProgressRef.current = false;
            readyRef.current = false;
            sequenceTrackersRef.current.clear();
            pendingEntryTriggersRef.current.clear();
            candidateRef.current = [];
            unsubscribeTicks();
            setPatternStatus(null);
            setStatus(limitMessage ? 'STOPPED' : 'COOLDOWN');
            setActiveTrade(null);
            addLog(
              `${won ? 'WIN' : 'LOSS'} · ${candidate.symbol} · ${score.toFixed(1)}% · ${candidate.sequence} · ${contractLabel} · P/L ${hasValidProfit ? `${profit >= 0 ? '+' : ''}${profit.toFixed(2)} ${auth.activeAccount?.currency ?? ''}` : 'unavailable'} · ${limitMessage ?? 'STOP 🛑'} · 1/1`,
              won
            );
            if (limitMessage) {
              cycleActiveRef.current = false;
            } else {
              cooldownTimerRef.current = setTimeout(() => {
                cooldownTimerRef.current = null;
                if (!manualStopRef.current) void startScanningRef.current(true);
              }, 4000);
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
        setErrorMessage(getErrorMessage(error));
        if (!buyAccepted) {
          tradeInProgressRef.current = false;
          setActiveTrade(null);
          if (botEnabledRef.current) {
            setStatus('SCANNING');
            readyRef.current = true;
          }
        } else {
          setErrorMessage(
            `Contract was purchased but settlement monitoring failed: ${getErrorMessage(error)}`
          );
        }
      }
    },
    [
      addLog,
      auth.activeAccount,
      stopLoss,
      stopLossEnabled,
      takeProfit,
      takeProfitEnabled,
      unsubscribeTicks,
      ws,
    ]
  );

  const flushCandidates = useCallback(
    (stake: number) => {
      if (
        !readyRef.current ||
        !botEnabledRef.current ||
        tradeInProgressRef.current ||
        candidateRef.current.length === 0
      ) {
        return;
      }
      const candidates = candidateRef.current.splice(0);
      const scored = candidates.map((candidate, order) => ({
        candidate,
        order,
        score: percentage(
          historiesRef.current.get(candidate.symbol) ?? [],
          candidate.side
        ),
      }));
      scored.sort((left, right) => right.score - left.score || left.order - right.order);
      const selected = scored[0];
      if (selected) {
        sequenceTrackersRef.current.clear();
        pendingEntryTriggersRef.current.clear();
        void executeTrade(selected.candidate, selected.score, stake);
      }
    },
    [executeTrade]
  );

  const startScanning = useCallback(async (isAutoRestart = false) => {
    if (isAutoRestart && autoRestartLockedRef.current) return;
    if (!ws || !isConnected || !auth.wsUrl || !auth.activeAccount) {
      setErrorMessage('Connect and log in to your Deriv account before starting Sharp Sniper.');
      return;
    }
    const stake = Number(baseStake);
    if (!Number.isFinite(stake) || stake < 0.35) {
      setErrorMessage('Base Stake must be at least 0.35.');
      return;
    }
    const takeProfitAmount = Number(takeProfit);
    if (
      takeProfitEnabled &&
      (!Number.isFinite(takeProfitAmount) || takeProfitAmount <= 0)
    ) {
      setErrorMessage('Take Profit must be greater than 0 when enabled.');
      return;
    }
    const stopLossAmount = Number(stopLoss);
    if (stopLossEnabled && (!Number.isFinite(stopLossAmount) || stopLossAmount <= 0)) {
      setErrorMessage('Stop Loss must be greater than 0 when enabled.');
      return;
    }
    if (botEnabledRef.current || tradeInProgressRef.current || setupInProgressRef.current) return;

    const availableMarkets = VOLATILITY_SYMBOLS.filter((symbol) => {
      const market = symbols.find((item) => item.underlying_symbol === symbol);
      return market && market.exchange_is_open !== 0 && market.is_trading_suspended !== 1;
    });
    if (availableMarkets.length === 0) {
      setErrorMessage('No available Volatility indices were found.');
      return;
    }

    if (!isAutoRestart) autoRestartLockedRef.current = false;
    botEnabledRef.current = true;
    if (!cycleActiveRef.current) {
      cycleProfitRef.current = 0;
      setCycleProfit(0);
      cycleActiveRef.current = true;
    }
    manualStopRef.current = false;
    setupInProgressRef.current = true;
    setIsInitializing(true);
    readyRef.current = false;
    historiesRef.current = new Map(availableMarkets.map((symbol) => [symbol, []]));
    pendingLiveSamplesRef.current = new Map(availableMarkets.map((symbol) => [symbol, []]));
    sequenceTrackersRef.current = new Map(availableMarkets.map((symbol) => [symbol, []]));
    pendingEntryTriggersRef.current.clear();
    candidateRef.current = [];
    setMarkets(
      availableMarkets.map((symbol) => ({
        symbol,
        digit: null,
        overPercent: 0,
        underPercent: 0,
        samples: 0,
      }))
    );
    setStatus('SCANNING');
    setErrorMessage(null);
    setActiveTrade(null);
    setPatternStatus(null);

    const historyPromise = Promise.allSettled(
      availableMarkets.map(async (symbol) => {
        const response = await ws.send<{
          history?: { prices?: number[]; times?: number[] };
        }>({
          ticks_history: symbol,
          count: 100,
          end: 'latest',
          style: 'ticks',
        });
        const history = response.history;
        if (!history || !Array.isArray(history.prices) || !Array.isArray(history.times)) {
          throw new Error(`Deriv returned invalid tick history for ${symbol}.`);
        }
        const pipSize = getMarketPip(symbol);
        return {
          symbol,
          ticks: history.prices
            .map((price, index) => ({
              epoch: history.times?.[index],
              price,
            }))
            .filter(
              (tick): tick is { epoch: number; price: number } =>
                typeof tick.epoch === 'number' && Number.isFinite(tick.price)
            )
            .map(({ epoch, price }) => ({
              epoch,
              quote: price,
              digit: getLastDigit(price, pipSize),
            }))
            .slice(-100),
        };
      })
    );

    const subscriptionResults = await Promise.allSettled(
      availableMarkets.map(async (symbol) => {
        const pipSize = getMarketPip(symbol);
        return ws.subscribe({ ticks: symbol }, (data) => {
          if (!botEnabledRef.current || data.msg_type !== 'tick' || !isRecord(data.tick)) return;
          const tick = data.tick;
          if (
            typeof tick.quote !== 'number' ||
            typeof tick.symbol !== 'string' ||
            typeof tick.epoch !== 'number' ||
            tick.symbol !== symbol
          ) {
            return;
          }
          const tickPipSize =
            typeof tick.pip_size === 'number' ? pipSizeFromPip(tick.pip_size) : pipSize;
          const digit = getLastDigit(tick.quote, tickPipSize);
          const history = historiesRef.current.get(symbol) ?? [];
          const sample = { epoch: tick.epoch, quote: tick.quote, digit };
          history.push(sample);
          if (history.length > 100) history.shift();
          historiesRef.current.set(symbol, history);
          updateMarketSnapshot(symbol, digit);

          if (!readyRef.current) {
            const pending = pendingLiveSamplesRef.current.get(symbol) ?? [];
            pending.push(sample);
            pendingLiveSamplesRef.current.set(symbol, pending);
            return;
          }

          if (!tradeInProgressRef.current) {
            const pendingEntry = pendingEntryTriggersRef.current.get(symbol);
            if (pendingEntry) {
              pendingEntryTriggersRef.current.delete(symbol);
              const contractLabel =
                pendingEntry.side === 'OVER' ? 'OVER 1' : 'UNDER 8';
              setPatternStatus(
                `${pendingEntry.symbol} · Next digit received · Entry executed on ${contractLabel}`
              );
              addLog(
                `NEXT DIGIT ENTRY · ${pendingEntry.symbol} · ${pendingEntry.sequence} · ${contractLabel} · Executed on next tick`,
                true,
                'entry'
              );
              candidateRef.current.push(pendingEntry);
              if (!selectionTimerRef.current) {
                selectionTimerRef.current = setTimeout(() => {
                  selectionTimerRef.current = null;
                  flushCandidates(stake);
                }, 75);
              }
              return;
            }

            const progress = advanceSequence(
              sequenceTrackersRef.current.get(symbol) ?? [],
              digit,
              isOneSecondVolatilitySymbol(symbol)
            );
            sequenceTrackersRef.current.set(symbol, progress.tracker);
            if (progress.trigger) {
              const candidate = { symbol, ...progress.trigger };
              const contractLabel =
                candidate.side === 'OVER' ? 'OVER 1' : 'UNDER 8';
              pendingEntryTriggersRef.current.set(symbol, candidate);
              setPatternStatus(
                `${candidate.symbol} · Pattern matched ${candidate.sequence} · Armed for next digit · ${contractLabel}`
              );
              addLog(
                `PATTERN MATCH · ${candidate.symbol} · ${candidate.sequence} · ${contractLabel} · Waiting for next digit`,
                true,
                'match'
              );
            }
          }
        });
      })
    );

    for (const result of subscriptionResults) {
      if (result.status === 'fulfilled') {
        subscriptionsRef.current.push(result.value.unsubscribe);
      }
    }
    if (!botEnabledRef.current) {
      unsubscribeTicks();
      setupInProgressRef.current = false;
      setIsInitializing(false);
      return;
    }
    if (subscriptionsRef.current.length === 0) {
      botEnabledRef.current = false;
      setStatus('STOPPED');
      setErrorMessage('Could not subscribe to any Volatility tick streams.');
      setupInProgressRef.current = false;
      setIsInitializing(false);
      return;
    }

    const historyResults = await historyPromise;
    const historyTickKeys = new Map<VolatilitySymbol, Set<string>>();
    for (const result of historyResults) {
      if (result.status === 'fulfilled') {
        const { symbol, ticks } = result.value;
        const liveTicks = pendingLiveSamplesRef.current.get(symbol) ?? [];
        historyTickKeys.set(
          symbol,
          new Set(ticks.map((tick) => `${tick.epoch}:${tick.quote}`))
        );
        const merged = new Map<string, DigitSample>();
        for (const tick of [...ticks, ...liveTicks]) {
          merged.set(`${tick.epoch}:${tick.quote}`, tick);
        }
        const samples = Array.from(merged.values())
          .sort((left, right) => left.epoch - right.epoch)
          .slice(-100);
        historiesRef.current.set(symbol, samples);
        let tracker: number[] = [];
        for (const tick of [...ticks].sort((left, right) => left.epoch - right.epoch)) {
          tracker = advanceSequence(
            tracker,
            tick.digit,
            isOneSecondVolatilitySymbol(symbol)
          ).tracker;
        }
        sequenceTrackersRef.current.set(symbol, tracker);
        updateMarketSnapshot(symbol);
      }
    }

    for (const symbol of availableMarkets) {
      let tracker = sequenceTrackersRef.current.get(symbol) ?? [];
      let pendingEntry = pendingEntryTriggersRef.current.get(symbol) ?? null;
      const seenPending = new Set<string>();
      const pending = [...(pendingLiveSamplesRef.current.get(symbol) ?? [])].sort(
        (left, right) => left.epoch - right.epoch
      );
      for (const sample of pending) {
        const key = `${sample.epoch}:${sample.quote}`;
        if (historyTickKeys.get(symbol)?.has(key) || seenPending.has(key)) continue;
        seenPending.add(key);
        if (pendingEntry) {
          const contractLabel =
            pendingEntry.side === 'OVER' ? 'OVER 1' : 'UNDER 8';
          setPatternStatus(
            `${pendingEntry.symbol} · Next digit received · Entry executed on ${contractLabel}`
          );
          addLog(
            `NEXT DIGIT ENTRY · ${pendingEntry.symbol} · ${pendingEntry.sequence} · ${contractLabel} · Executed on next tick`,
            true,
            'entry'
          );
          candidateRef.current.push(pendingEntry);
          pendingEntry = null;
          continue;
        }
        const progress = advanceSequence(
          tracker,
          sample.digit,
          isOneSecondVolatilitySymbol(symbol)
        );
        tracker = progress.tracker;
        if (progress.trigger) {
          const candidate = { symbol, ...progress.trigger };
          const contractLabel =
            candidate.side === 'OVER' ? 'OVER 1' : 'UNDER 8';
          pendingEntry = candidate;
          setPatternStatus(
            `${candidate.symbol} · Pattern matched ${candidate.sequence} · Armed for next digit · ${contractLabel}`
          );
          addLog(
            `PATTERN MATCH · ${candidate.symbol} · ${candidate.sequence} · ${contractLabel} · Waiting for next digit`,
            true,
            'match'
          );
        }
      }
      sequenceTrackersRef.current.set(symbol, tracker);
      if (pendingEntry) {
        pendingEntryTriggersRef.current.set(symbol, pendingEntry);
      } else {
        pendingEntryTriggersRef.current.delete(symbol);
      }
    }
    pendingLiveSamplesRef.current.clear();

    if (!botEnabledRef.current) {
      unsubscribeTicks();
      setupInProgressRef.current = false;
      setIsInitializing(false);
      return;
    }
    setupInProgressRef.current = false;
    setIsInitializing(false);
    readyRef.current = true;
    if (candidateRef.current.length > 0) {
      selectionTimerRef.current = setTimeout(() => {
        selectionTimerRef.current = null;
        flushCandidates(stake);
      }, 75);
    }
    if (historyResults.some((result) => result.status === 'rejected')) {
      setErrorMessage('Some markets have no recent history yet; their scores use live ticks until warmed up.');
    }
  }, [
    addLog,
    auth.activeAccount,
    auth.wsUrl,
    baseStake,
    stopLoss,
    stopLossEnabled,
    takeProfit,
    takeProfitEnabled,
    flushCandidates,
    getMarketPip,
    isConnected,
    unsubscribeTicks,
    updateMarketSnapshot,
    ws,
    symbols,
  ]);

  startScanningRef.current = startScanning;

  useEffect(
    () => () => {
      botEnabledRef.current = false;
      if (selectionTimerRef.current) clearTimeout(selectionTimerRef.current);
      if (cooldownTimerRef.current) clearTimeout(cooldownTimerRef.current);
      unsubscribeTicks();
      const unsubscribe = settlementUnsubscribeRef.current;
      if (unsubscribe) void unsubscribe();
    },
    [unsubscribeTicks]
  );

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-4 pb-24">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <CardTitle>Sharp Sniper</CardTitle>
            <span
              className={`rounded-full px-3 py-1 text-xs font-bold ${
                status === 'SCANNING'
                  ? 'bg-primary/15 text-primary'
                  : status === 'TRADING'
                    ? 'bg-amber-500/15 text-amber-600'
                    : 'bg-muted text-muted-foreground'
              }`}
            >
              {status === 'STOPPED' || status === 'COOLDOWN' ? 'STOP 🛑' : status}
            </span>
          </div>
          <p className="text-sm text-muted-foreground">
            One flat-stake trade at a time · Auto-restarts between trades until TP/SL · Standard
            OVER 1: 1001 / 0010 / 0000 / 11001 / 0110 / 00[1–9]00 / 010[2–9][01] · 1-second
            OVER 1: 0000[1–9]0 / 0[3–9]0 / 100 / 010 · Standard UNDER 8: 89 / 9[0–7]9 / 899 /
            898 / 998 / 889 · 1-second UNDER 8: 899 / 898 / 998 / 889
          </p>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="flex flex-wrap items-end gap-3">
            <label className="w-40 space-y-1 text-xs text-muted-foreground">
              Base Stake ({auth.activeAccount?.currency ?? 'USD'})
              <Input
                type="number"
                min="0.35"
                step="0.01"
                value={baseStake}
                onChange={(event) => setBaseStake(event.target.value)}
                disabled={status !== 'STOPPED' || tradeInProgressRef.current}
              />
            </label>
            <label className="w-36 space-y-1 text-xs text-muted-foreground">
              <span className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={takeProfitEnabled}
                  onChange={(event) => setTakeProfitEnabled(event.target.checked)}
                  disabled={status !== 'STOPPED' || tradeInProgressRef.current}
                />
                Take Profit ({auth.activeAccount?.currency ?? 'USD'})
              </span>
              <Input
                type="number"
                min="0.01"
                step="0.01"
                value={takeProfit}
                onChange={(event) => setTakeProfit(event.target.value)}
                disabled={!takeProfitEnabled || status !== 'STOPPED' || tradeInProgressRef.current}
              />
            </label>
            <label className="w-36 space-y-1 text-xs text-muted-foreground">
              <span className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={stopLossEnabled}
                  onChange={(event) => setStopLossEnabled(event.target.checked)}
                  disabled={status !== 'STOPPED' || tradeInProgressRef.current}
                />
                Stop Loss ({auth.activeAccount?.currency ?? 'USD'})
              </span>
              <Input
                type="number"
                min="0.01"
                step="0.01"
                value={stopLoss}
                onChange={(event) => setStopLoss(event.target.value)}
                disabled={!stopLossEnabled || status !== 'STOPPED' || tradeInProgressRef.current}
              />
            </label>
            <span className="pb-2 text-sm font-medium">
              Cycle P/L: {cycleProfit >= 0 ? '+' : ''}
              {cycleProfit.toFixed(2)} {auth.activeAccount?.currency ?? 'USD'}
            </span>
            {status === 'STOPPED' ? (
              <Button
                type="button"
                onClick={() => void startScanning()}
                disabled={!isConnected || !auth.wsUrl}
              >
                Start Sharp Sniper
              </Button>
            ) : (
              <Button
                type="button"
                variant="destructive"
                onClick={stopScanning}
                disabled={status === 'TRADING' || isInitializing}
              >
                {isInitializing
                  ? 'Connecting feeds…'
                  : status === 'COOLDOWN'
                    ? 'Cancel restart'
                    : 'STOP 🛑'}
              </Button>
            )}
            {activeTrade && (
              <span className="pb-2 text-sm font-medium text-foreground">
                Open trade: {activeTrade}
              </span>
            )}
          </div>

          {errorMessage && (
            <p role="alert" className="text-sm text-destructive">
              {errorMessage}
            </p>
          )}

          {patternStatus && (
            <div className="rounded-md border border-primary/30 bg-primary/10 px-3 py-2 text-sm font-medium text-primary">
              {patternStatus}
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-left text-sm">
              <thead className="border-b text-xs text-muted-foreground">
                <tr>
                  <th className="py-2">Volatility market</th>
                  <th className="py-2">Last digit</th>
                  <th className="py-2">OVER 1</th>
                  <th className="py-2">UNDER 8</th>
                  <th className="py-2">Ticks</th>
                </tr>
              </thead>
              <tbody>
                {markets.map((market) => (
                  <tr key={market.symbol} className="border-b last:border-0">
                    <td className="py-2 font-medium">{market.symbol}</td>
                    <td className="py-2">{market.digit ?? '—'}</td>
                    <td className="py-2">{market.overPercent.toFixed(1)}%</td>
                    <td className="py-2">{market.underPercent.toFixed(1)}%</td>
                    <td className="py-2">{market.samples}/100</td>
                  </tr>
                ))}
                {markets.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-5 text-center text-muted-foreground">
                      Start the bot to monitor available Volatility indices.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="space-y-2 border-t pt-4">
            <h3 className="font-semibold">Trade log</h3>
            {tradeLog.length === 0 ? (
              <p className="text-sm text-muted-foreground">No completed Sharp Sniper trades.</p>
            ) : (
              <ul className="max-h-64 space-y-2 overflow-y-auto pr-1">
                {tradeLog.map((entry) => (
                  <li
                    key={entry.id}
                    className={`flex flex-wrap justify-between gap-x-4 text-sm ${
                      entry.kind === 'match'
                        ? 'text-amber-500'
                        : entry.kind === 'entry'
                          ? 'text-primary'
                          : entry.won
                            ? 'text-emerald-600'
                            : 'text-destructive'
                    }`}
                  >
                    <span>{entry.text}</span>
                    <time className="text-muted-foreground">{entry.time}</time>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
