'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getAuthInfo,
  getWebSocketOTP,
  isDerivApiError,
  refreshAccessToken,
  useDerivWS,
} from '@deriv/core';
import type { ActiveSymbol, BuyResponse, ProposalResponse } from '@deriv/core';
import { toast } from 'sonner';
import { useDerivWSContext } from '@/components/custom/deriv-ws-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { formatPercent } from '@/lib/locale-format';
import { useAppTranslations } from '@/components/custom/i18n-provider';
import { getLastDigit, pipSizeFromPip } from '@/lib/digit-stats';
import { cn } from '@/lib/utils';

const TICK_WINDOW = 1000;
const OVER_2_MAX_TRIGGER_PERCENT = 10.4;
const OVER_3_MAX_TRIGGER_PERCENT = 10;
const UNDER_6_MAX_TRIGGER_PERCENT = 10;
const UNDER_7_MAX_TRIGGER_PERCENT = 10.4;
const REQUIRED_CONFIRMATIONS = 2;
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
  triggerDigits: readonly number[];
  confirmationDigits: readonly number[];
  triggerPercent: number;
  maxTriggerPercent: number;
  setupKey: string;
}

interface SetupSequence {
  armed: boolean;
  confirmations: number;
  ticksWaiting: number;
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

const PRIMARY_STRATEGIES = [
  {
    direction: 'OVER',
    barrier: 2,
    triggerDigits: [7, 8, 9],
    confirmationDigits: [3, 4, 5, 6],
    maxTriggerPercent: OVER_2_MAX_TRIGGER_PERCENT,
  },
  {
    direction: 'UNDER',
    barrier: 7,
    triggerDigits: [0, 1, 2],
    confirmationDigits: [3, 4, 5, 6],
    maxTriggerPercent: UNDER_7_MAX_TRIGGER_PERCENT,
  },
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unexpected trading error.';
}

function isKingsbviiiSymbol(value: string): value is KingsbviiiSymbol {
  return KINGSBVIII_SYMBOLS.includes(value as KingsbviiiSymbol);
}

function isOneSecondSymbol(symbol: KingsbviiiSymbol): boolean {
  return symbol.startsWith('1HZ');
}

function getTradeDuration(symbol: KingsbviiiSymbol): number {
  return isOneSecondSymbol(symbol) ? 2 : 1;
}

function getDigitCounts(digits: number[]): number[] {
  const counts = Array.from({ length: 10 }, () => 0);
  for (const digit of digits) counts[digit] += 1;
  return counts;
}

function evaluateSetups(
  histories: Map<KingsbviiiSymbol, DigitSample[]>,
  symbols: KingsbviiiSymbol[],
  blockedUntil: Map<string, number>,
  marketTickCounts: Map<KingsbviiiSymbol, number>
): Setup | null {
  const candidates: Setup[] = [];

  for (const symbol of symbols) {
    const history = histories.get(symbol) ?? [];
    for (const strategy of PRIMARY_STRATEGIES) {
      if (history.length < TICK_WINDOW + 1) continue;

      const currentCounts = getDigitCounts(
        history.slice(-TICK_WINDOW).map(({ digit }) => digit)
      );
      for (const triggerDigit of strategy.triggerDigits) {
        const triggerPercent = (currentCounts[triggerDigit] / TICK_WINDOW) * 100;
        if (triggerPercent > strategy.maxTriggerPercent) continue;

        const setupKey = `${symbol}:${strategy.direction}:${strategy.barrier}:${triggerDigit}`;
        if ((blockedUntil.get(setupKey) ?? -1) >= (marketTickCounts.get(symbol) ?? 0)) {
          continue;
        }

        candidates.push({
          symbol,
          direction: strategy.direction,
          barrier: strategy.barrier,
          triggerDigits: [triggerDigit],
          confirmationDigits: strategy.confirmationDigits,
          triggerPercent,
          maxTriggerPercent: strategy.maxTriggerPercent,
          setupKey,
        });
      }
    }
  }

  if (candidates.length > 0) {
    candidates.sort((left, right) => left.triggerPercent - right.triggerPercent);
    return candidates[0];
  }
  return null;
}

function getRecoverySetup(setup: Setup, losingDigit: number): Setup {
  if (setup.direction === 'OVER' && setup.barrier === 2) {
    return {
      ...setup,
      direction: 'UNDER',
      barrier: 6,
      triggerDigits: [losingDigit],
      confirmationDigits: [3, 4, 5, 6],
      triggerPercent: 0,
      maxTriggerPercent: UNDER_6_MAX_TRIGGER_PERCENT,
      setupKey: `${setup.symbol}:UNDER:6:${losingDigit}:recovery`,
    };
  }

  if (setup.direction === 'UNDER' && setup.barrier === 7) {
    return {
      ...setup,
      direction: 'OVER',
      barrier: 3,
      triggerDigits: [losingDigit],
      confirmationDigits: [3, 4, 5, 6],
      triggerPercent: 0,
      maxTriggerPercent: OVER_3_MAX_TRIGGER_PERCENT,
      setupKey: `${setup.symbol}:OVER:3:${losingDigit}:recovery`,
    };
  }

  return setup;
}

function getDigitPercentages(history: DigitSample[]): number[] {
  if (history.length < TICK_WINDOW) return Array.from({ length: 10 }, () => 0);
  return getDigitCounts(history.slice(-TICK_WINDOW).map(({ digit }) => digit)).map(
    (count) => (count / TICK_WINDOW) * 100
  );
}

function isConfirmingDigit(setup: Setup, digit: number): boolean {
  return setup.confirmationDigits.includes(digit);
}

function isEntryTriggerDigit(setup: Setup, digit: number): boolean {
  return setup.triggerDigits.includes(digit);
}

function isSetupThresholdMet(setup: Setup, history: DigitSample[]): boolean {
  if (history.length < TICK_WINDOW) return false;
  const counts = getDigitCounts(history.slice(-TICK_WINDOW).map(({ digit }) => digit));
  const triggerPercent =
    (setup.triggerDigits.reduce((sum, digit) => sum + counts[digit], 0) /
      TICK_WINDOW) *
    100;
  return triggerPercent <= setup.maxTriggerPercent;
}

function getSettlementDigit(contract: Record<string, unknown>, pipSize: number): number | null {
  for (const value of [
    contract.exit_tick_display_value,
    contract.exit_tick,
    contract.current_spot_display_value,
    contract.current_spot,
  ]) {
    if (typeof value !== 'number' && typeof value !== 'string') continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    const quote = Number(value);
    if (Number.isFinite(quote)) return getLastDigit(quote, pipSize);
  }
  return null;
}

function getMarketLabel(symbol: KingsbviiiSymbol, symbols: ActiveSymbol[]): string {
  return symbols.find((item) => item.underlying_symbol === symbol)?.underlying_symbol_name ?? symbol;
}

export function KingsbviiiTerminal({
  symbols,
  activeSymbol,
  onSymbolChange,
  onSymbolLockChange,
  symbolLockedByOtherMode = false,
  mirrorEnabled,
  onMirrorChange,
}: {
  symbols: ActiveSymbol[];
  activeSymbol: ActiveSymbol | null;
  onSymbolChange: (symbol: string) => void;
  onSymbolLockChange: (locked: boolean) => void;
  symbolLockedByOtherMode?: boolean;
  mirrorEnabled: boolean;
  onMirrorChange: (enabled: boolean) => void;
}) {
  const { ws, isConnected, auth } = useDerivWSContext();
  const { locale } = useAppTranslations();
  const realAccountId =
    auth.accounts.find((account) => account.account_type === 'real')?.account_id ?? null;
  const realAccountCurrency =
    auth.accounts.find((account) => account.account_type === 'real')?.currency ?? null;
  const [realWsUrl, setRealWsUrl] = useState<string | undefined>();
  const refreshRealWsUrl = useCallback(async () => {
    if (!realAccountId) throw new Error('No Real account is available for mirroring.');
    let authInfo = getAuthInfo();
    if (!authInfo) throw new Error('Log in again before enabling Real mirroring.');
    if (authInfo.expires_at && Date.now() / 1000 >= authInfo.expires_at) {
      authInfo = await refreshAccessToken(
        authInfo.refresh_token,
        process.env.NEXT_PUBLIC_DERIV_APP_ID ?? ''
      );
    }
    return getWebSocketOTP(
      realAccountId,
      authInfo,
      process.env.NEXT_PUBLIC_DERIV_APP_ID ?? ''
    );
  }, [realAccountId]);
  const {
    ws: realWs,
    isConnected: isRealConnected,
    error: realConnectionError,
  } = useDerivWS({
    enabled: !!realWsUrl,
    url: realWsUrl,
    accountId: realAccountId ?? undefined,
    refreshUrl: refreshRealWsUrl,
  });
  const activeMarketSymbol = activeSymbol?.underlying_symbol ?? '';
  const percentageMarket = isKingsbviiiSymbol(activeMarketSymbol) ? activeMarketSymbol : null;
  const [baseStake, setBaseStake] = useState('1');
  const [takeProfit, setTakeProfit] = useState('10');
  const [stopLoss, setStopLoss] = useState('10');
  const [profit, setProfit] = useState(0);
  const [mirrorProfit, setMirrorProfit] = useState(0);
  const [botEnabled, setBotEnabled] = useState(false);
  const [isInitializing, setIsInitializing] = useState(false);
  const [status, setStatus] = useState<BotStatus>('STOPPED');
  const [tradeInProgress, setTradeInProgress] = useState(false);
  const [tradeLog, setTradeLog] = useState<TradeLogEntry[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [realContractsInFlight, setRealContractsInFlight] = useState(0);

  const botEnabledRef = useRef(false);
  const mirrorEnabledRef = useRef(
    mirrorEnabled && auth.activeAccount?.account_type === 'demo'
  );
  const realReadyRef = useRef(false);
  const realWasConnectedRef = useRef(false);
  const scanGenerationRef = useRef(0);
  const stopBotRef = useRef<(message: string, lockRestart?: boolean) => void>(() => {});
  const tradeInProgressRef = useRef(false);
  const pendingAccountSettlementsRef = useRef(0);
  const readyRef = useRef(false);
  const historiesRef = useRef<Map<KingsbviiiSymbol, DigitSample[]>>(new Map());
  const pendingSamplesRef = useRef<Map<KingsbviiiSymbol, DigitSample[]>>(new Map());
  const readySymbolsRef = useRef<Set<KingsbviiiSymbol>>(new Set());
  const lastTickRef = useRef<Map<KingsbviiiSymbol, { epoch: number; quote: number }>>(new Map());
  const subscriptionsRef = useRef<Array<() => Promise<void>>>([]);
  const sharedTickUnsubscribeRef = useRef<(() => void) | null>(null);
  const settlementUnsubscribeRef = useRef<(() => Promise<void>) | null>(null);
  const mirrorSettlementUnsubscribeRef = useRef<(() => Promise<void>) | null>(null);
  const profitRef = useRef(0);
  const mirrorProfitRef = useRef(0);
  const completedRunsRef = useRef(0);
  const baseStakeRef = useRef(1);
  const takeProfitRef = useRef(10);
  const stopLossRef = useRef(10);
  const pendingRunRef = useRef<{
    setup: Setup;
    entryDigit: number;
    duration: number;
  } | null>(null);
  const sequencesRef = useRef<Map<string, SetupSequence>>(new Map());
  const blockedUntilRef = useRef<Map<string, number>>(new Map());
  const marketTickCountsRef = useRef<Map<KingsbviiiSymbol, number>>(new Map());
  const autoRestartLockedRef = useRef(false);
  const logIdRef = useRef(0);
  mirrorEnabledRef.current =
    mirrorEnabled && auth.activeAccount?.account_type === 'demo';
  realReadyRef.current = !!realWs && isRealConnected && !!realAccountCurrency;

  useEffect(() => {
    if (!mirrorEnabled) {
      if (!auth.wsUrl) setRealWsUrl(undefined);
      return;
    }
    if (auth.activeAccount?.account_type !== 'demo') {
      const message = 'Switch to a Demo account before enabling Demo-to-Real mirroring.';
      setErrorMessage(message);
      toast.error(message);
      if (botEnabledRef.current) {
        stopBotRef.current('STOP · Demo source account is no longer active.', true);
      }
      onMirrorChange(false);
      return;
    }
    if (!realAccountId) {
      const message = 'No Real account is available for mirroring.';
      setErrorMessage(message);
      toast.error(message);
      if (botEnabledRef.current) {
        stopBotRef.current('STOP · Real account is unavailable for mirroring.', true);
      }
      onMirrorChange(false);
      return;
    }
    if (realWsUrl) return;

    let cancelled = false;
    setErrorMessage(null);
    refreshRealWsUrl()
      .then((url) => {
        if (!cancelled) setRealWsUrl(url);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        const message = getErrorMessage(cause);
        setErrorMessage(`Real account connection failed: ${message}`);
        toast.error('Real account connection failed', { description: message });
        if (botEnabledRef.current) {
          stopBotRef.current(
            'STOP · Real account connection failed; no further trades will be placed.',
            true
          );
        }
        onMirrorChange(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    auth.activeAccount?.account_type,
    mirrorEnabled,
    onMirrorChange,
    realAccountId,
    realWsUrl,
    refreshRealWsUrl,
    auth.wsUrl,
  ]);

  useEffect(() => {
    if ((!mirrorEnabled && realContractsInFlight === 0) || !realConnectionError) return;
    setErrorMessage(`Real account connection failed: ${realConnectionError}`);
    toast.error('Real account connection failed', { description: realConnectionError });
    if (botEnabledRef.current) {
      stopBotRef.current(
        'STOP · Real account connection failed; no further trades will be placed.',
        true
      );
    }
    if (mirrorEnabled) onMirrorChange(false);
  }, [mirrorEnabled, onMirrorChange, realConnectionError, realContractsInFlight]);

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
  const scannerMarkets = useMemo(
    () => tradableMarkets.map((item) => item.underlying_symbol),
    [tradableMarkets]
  );
  const [marketDataVersion, setMarketDataVersion] = useState(0);
  const displayedSetup = useMemo(
    () =>
      evaluateSetups(
        historiesRef.current,
        scannerMarkets,
        blockedUntilRef.current,
        marketTickCountsRef.current
      ),
    [marketDataVersion, scannerMarkets]
  );
  const percentageHistory = percentageMarket
    ? historiesRef.current.get(percentageMarket) ?? []
    : [];
  const percentageValues = getDigitPercentages(percentageHistory);
  const percentageReady = percentageHistory.length >= TICK_WINDOW;
  const latestMarketDigit = percentageHistory.at(-1)?.digit ?? null;
  const displayedSequence = displayedSetup
    ? sequencesRef.current.get(displayedSetup.setupKey)
    : undefined;
  const accountCurrency = auth.activeAccount?.currency ?? 'USD';

  const addLog = useCallback((text: string, won: boolean | null = null) => {
    setTradeLog((current) =>
      [
        { id: ++logIdRef.current, text, time: new Date().toLocaleTimeString(), won },
        ...current,
      ].slice(0, 30)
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
    sharedTickUnsubscribeRef.current?.();
    sharedTickUnsubscribeRef.current = null;
  }, []);

  const stopBot = useCallback(
    (message: string, lockRestart = false) => {
      botEnabledRef.current = false;
      setBotEnabled(false);
      setStatus('STOPPED');
      autoRestartLockedRef.current = lockRestart;
      sequencesRef.current.clear();
      stopTickStreams();
      if (message) addLog(message);
    },
    [addLog, stopTickStreams]
  );
  stopBotRef.current = stopBot;

  useEffect(() => {
    if (!mirrorEnabled && realContractsInFlight === 0) {
      realWasConnectedRef.current = false;
      return;
    }
    if (isRealConnected) {
      realWasConnectedRef.current = true;
      return;
    }
    if (!realWasConnectedRef.current) return;

    realWasConnectedRef.current = false;
    setErrorMessage('Real account connection was lost while mirroring.');
    stopBot('STOP · Real account connection lost; no further trades will be placed.', true);
    if (mirrorEnabled) onMirrorChange(false);
  }, [isRealConnected, mirrorEnabled, onMirrorChange, realContractsInFlight, stopBot]);

  const processTick = useCallback(
    (symbol: KingsbviiiSymbol, digit: number) => {
      if (
        !botEnabledRef.current ||
        !readyRef.current ||
        tradeInProgressRef.current ||
        (mirrorEnabledRef.current && !realReadyRef.current)
      ) return;
      marketTickCountsRef.current.set(
        symbol,
        (marketTickCountsRef.current.get(symbol) ?? 0) + 1
      );
      const setup = evaluateSetups(
        historiesRef.current,
        [symbol],
        blockedUntilRef.current,
        marketTickCountsRef.current
      );
      if (!setup) return;

      const setupHistory = historiesRef.current.get(symbol) ?? [];
      if (!isSetupThresholdMet(setup, setupHistory)) {
        sequencesRef.current.delete(setup.setupKey);
        return;
      }

      const sequence = sequencesRef.current.get(setup.setupKey) ?? {
        armed: false,
        confirmations: 0,
        ticksWaiting: 0,
      };
      if (!sequence.armed) {
        if (isEntryTriggerDigit(setup, digit)) {
          sequence.armed = true;
          sequence.confirmations = 0;
          sequence.ticksWaiting = 0;
        } else {
          sequence.ticksWaiting += 1;
          if (sequence.ticksWaiting >= 8) {
            blockedUntilRef.current.set(
              setup.setupKey,
              (marketTickCountsRef.current.get(symbol) ?? 0) + 8
            );
            sequencesRef.current.delete(setup.setupKey);
            const nextSetup = evaluateSetups(
              historiesRef.current,
              [symbol],
              blockedUntilRef.current,
              marketTickCountsRef.current
            );
            if (nextSetup && isEntryTriggerDigit(nextSetup, digit)) {
              sequencesRef.current.set(nextSetup.setupKey, {
                armed: true,
                confirmations: 0,
                ticksWaiting: 0,
              });
            }
            return;
          }
        }
        sequencesRef.current.set(setup.setupKey, sequence);
        return;
      }

      if (isConfirmingDigit(setup, digit)) {
        sequence.confirmations += 1;
        if (sequence.confirmations === REQUIRED_CONFIRMATIONS) {
          sequencesRef.current.delete(setup.setupKey);
          void executeTradeRef.current(setup, digit);
          return;
        }
      } else {
        sequence.confirmations = 0;
      }
      sequencesRef.current.set(setup.setupKey, sequence);
    },
    []
  );

  const executeTradeRef = useRef<
    (setup: Setup, entryDigit: number, duration?: number) => Promise<void>
  >(async () => {});

  const executeTrade = useCallback(
    async (setup: Setup, entryDigit: number, tradeDuration?: number) => {
      if (
        !ws ||
        !auth.activeAccount ||
        tradeInProgressRef.current ||
        !botEnabledRef.current
      ) return;
      const mirrorTrade =
        mirrorEnabledRef.current && auth.activeAccount.account_type === 'demo';
      if (
        mirrorTrade &&
        (!realWs || !isRealConnected || !realAccountCurrency)
      ) return;
      tradeInProgressRef.current = true;
      setTradeInProgress(true);
      setStatus('TRADING');
      setErrorMessage(null);

      const stake = baseStakeRef.current;
      const duration = tradeDuration ?? getTradeDuration(setup.symbol);
      const contractType = setup.direction === 'OVER' ? 'DIGITOVER' : 'DIGITUNDER';
      const primaryAccountLabel =
        auth.activeAccount.account_type === 'real' ? 'Real' : 'Demo';
      const marketPipSize = pipSizeFromPip(
        supportedMarkets.find((market) => market.underlying_symbol === setup.symbol)?.pip_size ?? 0.01
      );
      addLog(
        `BUY ${setup.direction} ${setup.barrier} · ${entryDigit} · ${setup.symbol} · ${duration} ticks · $${stake.toFixed(2)}.`
      );
      let buyAccepted = false;
      let demoMonitorStarted = false;
      let mirrorBuyAccepted = false;

      const placeOrder = async (
        targetWs: NonNullable<typeof ws>,
        currency: string,
        isMirror: boolean
      ) => {
        if (isMirror && (!mirrorEnabledRef.current || !botEnabledRef.current)) {
          throw new Error('Mirroring or the scanner was stopped before the Real order.');
        }
        const proposalResponse = await targetWs.send<ProposalResponse>({
          proposal: 1,
          amount: stake,
          basis: 'stake',
          contract_type: contractType,
          currency,
          duration,
          duration_unit: 't',
          underlying_symbol: setup.symbol,
          barrier: String(setup.barrier),
        });
        const proposal = proposalResponse.proposal;
        if (!proposal?.id || !Number.isFinite(proposal.ask_price)) {
          throw new Error('Deriv did not return a valid proposal for the purchase.');
        }
        if (isMirror && (!mirrorEnabledRef.current || !botEnabledRef.current)) {
          throw new Error('Mirroring or the scanner was stopped before the Real order.');
        }
        const buyResponse = await targetWs.send<BuyResponse>({
          buy: proposal.id,
          price: String(proposal.ask_price),
        });
        const contractId = buyResponse.buy?.contract_id;
        if (!contractId) throw new Error('Deriv did not return a contract ID for the purchase.');
        return contractId;
      };

      try {
        const contractId = await placeOrder(ws, auth.activeAccount.currency, false);
        buyAccepted = true;

        let realContractId: number | null = null;
        let mirrorOrderError: string | null = null;
        if (mirrorTrade && mirrorEnabledRef.current && botEnabledRef.current) {
          if (!realWs || !realAccountCurrency || !isRealConnected) {
            mirrorOrderError = 'Real account connection is not ready for the mirrored order.';
          } else {
            try {
              realContractId = await placeOrder(realWs, realAccountCurrency, true);
              mirrorBuyAccepted = true;
              setRealContractsInFlight((count) => count + 1);
            } catch (cause) {
              mirrorOrderError = getErrorMessage(cause);
            }
          }
        }
        pendingAccountSettlementsRef.current = realContractId ? 2 : 1;
        const finishAccountSettlement = () => {
          pendingAccountSettlementsRef.current = Math.max(
            0,
            pendingAccountSettlementsRef.current - 1
          );
          if (pendingAccountSettlementsRef.current === 0) {
            tradeInProgressRef.current = false;
            setTradeInProgress(false);
            const pendingRun = pendingRunRef.current;
            pendingRunRef.current = null;
            if (pendingRun && botEnabledRef.current) {
              void executeTradeRef.current(
                pendingRun.setup,
                pendingRun.entryDigit,
                pendingRun.duration
              );
            }
          }
        };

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
              finishAccountSettlement();
              setErrorMessage('Deriv settlement did not include a valid profit/loss amount.');
              stopBot(`STOP · digit ${entryDigit} · settlement P/L unavailable.`);
              return;
            }

            const won = result > 0;
            const settlementDigit = getSettlementDigit(contract, marketPipSize);
            completedRunsRef.current += 1;
            const nextProfit = profitRef.current + result;
            profitRef.current = nextProfit;
            setProfit(nextProfit);
            addLog(
              `${won ? 'WIN' : 'LOSS'} · ${setup.direction} ${setup.barrier} · exit digit ${settlementDigit ?? 'unavailable'} · ${result >= 0 ? '+' : ''}$${result.toFixed(2)} · trade ${completedRunsRef.current} (${primaryAccountLabel}).`,
              won
            );

            const target = takeProfitRef.current;
            const limit = stopLossRef.current;
            if (target > 0 && nextProfit >= target) {
              stopBot(`TP · ${primaryAccountLabel} +$${nextProfit.toFixed(2)} · stopped.`, true);
            } else if (limit > 0 && nextProfit <= -limit) {
              stopBot(`SL · ${primaryAccountLabel} $${nextProfit.toFixed(2)} · stopped.`, true);
            } else if (botEnabledRef.current) {
              if (won) {
                pendingRunRef.current = null;
              } else {
                const losingDigit = settlementDigit ?? entryDigit;
                const recoverySetup = getRecoverySetup(setup, losingDigit);
                pendingRunRef.current = {
                  setup: recoverySetup,
                  entryDigit: losingDigit,
                  duration: 3,
                };
                addLog(
                  `RECOVERY · ${recoverySetup.direction} ${recoverySetup.barrier} · losing digit ${losingDigit} · immediate entry.`,
                  null
                );
              }
            } else {
              sequencesRef.current.clear();
            }
            finishAccountSettlement();
            if (botEnabledRef.current && !tradeInProgressRef.current) setStatus('SCANNING');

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
        demoMonitorStarted = true;
        if (settled) {
          await subscription.unsubscribe();
          settlementUnsubscribeRef.current = null;
        }

        if (realContractId && realWs) {
          let realSettled = false;
          let unsubscribeRealContract: (() => Promise<void>) | null = null;
          const realSubscription = await realWs.subscribe(
            { proposal_open_contract: 1, contract_id: realContractId },
            (data) => {
              if (realSettled || !isRecord(data.proposal_open_contract)) return;
              const contract = data.proposal_open_contract;
              const closed =
                contract.is_sold === 1 ||
                contract.is_expired === 1 ||
                (typeof contract.status === 'string' && contract.status !== 'open');
              if (!closed) return;
              realSettled = true;

              const profitValue = contract.profit;
              const result =
                typeof profitValue === 'number' ||
                (typeof profitValue === 'string' && profitValue.trim() !== '')
                  ? Number(profitValue)
                  : Number.NaN;
              if (!Number.isFinite(result)) {
                setErrorMessage('Real settlement did not include a valid profit/loss amount.');
                stopBot('STOP · Real settlement P/L unavailable.', true);
              } else {
                const nextProfit = mirrorProfitRef.current + result;
                mirrorProfitRef.current = nextProfit;
                setMirrorProfit(nextProfit);
                addLog(
                  `REAL ${result > 0 ? 'WIN' : 'LOSS'} · ${setup.direction} ${setup.barrier} · ${result >= 0 ? '+' : ''}$${result.toFixed(2)} · total ${nextProfit >= 0 ? '+' : ''}$${nextProfit.toFixed(2)}.`
                );
                if (takeProfitRef.current > 0 && nextProfit >= takeProfitRef.current) {
                  stopBot(`TP · Real +$${nextProfit.toFixed(2)} · locked.`, true);
                } else if (stopLossRef.current > 0 && nextProfit <= -stopLossRef.current) {
                  stopBot(`SL · Real $${nextProfit.toFixed(2)} · locked.`, true);
                }
              }
              finishAccountSettlement();
              setRealContractsInFlight((count) => Math.max(0, count - 1));
              if (botEnabledRef.current && !tradeInProgressRef.current) setStatus('SCANNING');

              if (unsubscribeRealContract) {
                void unsubscribeRealContract().catch((error: unknown) => {
                  setErrorMessage(`Real contract stream close failed: ${getErrorMessage(error)}`);
                });
                mirrorSettlementUnsubscribeRef.current = null;
              }
            }
          );
          unsubscribeRealContract = realSubscription.unsubscribe;
          mirrorSettlementUnsubscribeRef.current = realSubscription.unsubscribe;
          if (realSettled) {
            await realSubscription.unsubscribe();
            mirrorSettlementUnsubscribeRef.current = null;
          }
        }
        if (mirrorOrderError && mirrorEnabledRef.current && botEnabledRef.current) {
          setErrorMessage(`Demo order was placed but the Real mirror failed: ${mirrorOrderError}`);
          stopBot('STOP · Real mirror failed; no further trades will be placed.', true);
        } else if (mirrorOrderError) {
          addLog('Scanner or mirroring stopped before the Real order.');
        }
      } catch (error) {
        const message = getErrorMessage(error);
        if (!buyAccepted && !mirrorBuyAccepted) {
          pendingAccountSettlementsRef.current = 0;
          tradeInProgressRef.current = false;
          setTradeInProgress(false);
        }
        if (mirrorBuyAccepted) {
          setErrorMessage(`Real contract was purchased but settlement monitoring failed: ${message}`);
          stopBot('STOP · Real settlement monitoring failed.', true);
        } else if (
          demoMonitorStarted &&
          mirrorTrade &&
          mirrorEnabledRef.current &&
          botEnabledRef.current
        ) {
          setErrorMessage(`Demo order was placed but the Real mirror failed: ${message}`);
          stopBot('STOP · Real mirror failed; no further trades will be placed.', true);
        } else if (demoMonitorStarted && mirrorTrade) {
          setStatus(botEnabledRef.current ? 'SCANNING' : 'STOPPED');
          addLog(
            botEnabledRef.current
              ? 'Mirroring disabled before the Real order; Demo trade continues.'
              : 'Scanner stopped before the Real order.'
          );
        } else if (!buyAccepted) {
          setErrorMessage(message);
          setStatus(botEnabledRef.current ? 'SCANNING' : 'STOPPED');
          addLog(`BUY rejected · digit ${entryDigit} · ${message}.`);
        } else {
          setErrorMessage(`Contract was purchased but settlement monitoring failed: ${message}`);
          stopBot('STOP · purchased contract settlement monitoring failed.', true);
        }
      }
    },
    [
      addLog,
      auth.activeAccount,
      isRealConnected,
      realAccountCurrency,
      realWs,
      stopBot,
      supportedMarkets,
      ws,
    ]
  );
  executeTradeRef.current = executeTrade;

  const startScanning = useCallback(async () => {
    if (!ws || !isConnected || !auth.wsUrl || !auth.activeAccount) {
      setErrorMessage('Connect and log in to your Deriv account before starting kingsbviii.');
      return;
    }
    if (mirrorEnabledRef.current && (!realAccountId || !realReadyRef.current)) {
      setErrorMessage('Wait for the Real account connection before starting mirrored trading.');
      return;
    }
    const stake = Number(baseStake);
    const target = Number(takeProfit);
    const limit = Number(stopLoss);
    if (!Number.isFinite(stake) || stake < 0.35) {
      setErrorMessage('Base stake must be at least 0.35.');
      return;
    }
    if (!Number.isFinite(target) || target <= 0 || !Number.isFinite(limit) || limit <= 0) {
      setErrorMessage('Take Profit and Stop Loss must both be greater than zero.');
      return;
    }
    if (botEnabledRef.current || tradeInProgressRef.current || isInitializing) return;

    const selectedSymbols = scannerMarkets;
    if (selectedSymbols.length === 0) {
      setErrorMessage('No open supported markets are available to scan.');
      return;
    }

    const scanGeneration = ++scanGenerationRef.current;
    autoRestartLockedRef.current = false;
    profitRef.current = 0;
    mirrorProfitRef.current = 0;
    completedRunsRef.current = 0;
    pendingRunRef.current = null;
    setProfit(0);
    setMirrorProfit(0);
    baseStakeRef.current = stake;
    takeProfitRef.current = target;
    stopLossRef.current = limit;
    sequencesRef.current.clear();
    blockedUntilRef.current.clear();
    marketTickCountsRef.current = new Map(selectedSymbols.map((symbol) => [symbol, 0]));
    readyRef.current = false;
    historiesRef.current = new Map(selectedSymbols.map((symbol) => [symbol, []]));
    pendingSamplesRef.current = new Map(selectedSymbols.map((symbol) => [symbol, []]));
    readySymbolsRef.current = new Set();
    lastTickRef.current.clear();
    setErrorMessage(null);
    setIsInitializing(true);
    setStatus('SCANNING');
    botEnabledRef.current = true;
    setBotEnabled(true);
    readyRef.current = true;

    const sharedStreamSymbols = new Set<KingsbviiiSymbol>();
    const processTickMessage = (symbol: KingsbviiiSymbol, data: Record<string, unknown>) => {
      if (data.msg_type !== 'tick' || !isRecord(data.tick)) return;
      const tick = data.tick as TickData;
      if (
        tick.symbol !== symbol ||
        typeof tick.quote !== 'number' ||
        !Number.isFinite(tick.quote) ||
        typeof tick.epoch !== 'number' ||
        !Number.isFinite(tick.epoch)
      ) {
        return;
      }
      const market = supportedMarkets.find((item) => item.underlying_symbol === symbol);
      const pipSize =
        typeof tick.pip_size === 'number'
          ? pipSizeFromPip(tick.pip_size)
          : pipSizeFromPip(market?.pip_size ?? 0.01);
      const sample = {
        epoch: tick.epoch,
        quote: tick.quote,
        digit: getLastDigit(tick.quote, pipSize),
      };
      if (!readySymbolsRef.current.has(symbol)) {
        const pending = pendingSamplesRef.current.get(symbol) ?? [];
        pending.push(sample);
        if (pending.length > TICK_WINDOW) pending.shift();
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
      if (history.length > TICK_WINDOW + 1) history.shift();
      historiesRef.current.set(symbol, history);
      setMarketDataVersion((version) => version + 1);
      processTick(symbol, sample.digit);
    };
    sharedTickUnsubscribeRef.current = ws.onMessage((data) => {
      if (data.msg_type !== 'tick' || !isRecord(data.tick)) return;
      const symbol = data.tick.symbol;
      if (
        typeof symbol === 'string' &&
        isKingsbviiiSymbol(symbol) &&
        sharedStreamSymbols.has(symbol)
      ) {
        processTickMessage(symbol, data);
      }
    });

    const results = await Promise.allSettled(
      selectedSymbols.map(async (symbol) => {
        const market = supportedMarkets.find((item) => item.underlying_symbol === symbol);
        const pipSize = pipSizeFromPip(market?.pip_size ?? 0.01);
        let unsubscribe: (() => Promise<void>) | null = null;
        try {
          const subscription = await ws.subscribe({ ticks: symbol }, (data) => {
            if (botEnabledRef.current) processTickMessage(symbol, data);
          });
          unsubscribe = subscription.unsubscribe;
        } catch (error) {
          if (!isDerivApiError(error) || error.code !== 'AlreadySubscribed') throw error;
          sharedStreamSymbols.add(symbol);
        }
        if (scanGeneration !== scanGenerationRef.current || !botEnabledRef.current) {
          if (unsubscribe) await unsubscribe();
          return { symbol, historyError: null };
        }
        if (unsubscribe) subscriptionsRef.current.push(unsubscribe);

        let initialSamples: DigitSample[] = [];
        let historyError: string | null = null;
        try {
          const response = await ws.send<{
            history?: { prices?: number[]; times?: number[] };
          }>({
            ticks_history: symbol,
            end: 'latest',
            count: TICK_WINDOW,
            style: 'ticks',
          });
          const prices = response.history?.prices;
          const times = response.history?.times;
          if (!Array.isArray(prices) || !Array.isArray(times)) {
            throw new Error(`Deriv returned invalid tick history for ${symbol}.`);
          }
          initialSamples = prices.flatMap((quote, index) => {
            const epoch = times[index];
            if (
              typeof epoch !== 'number' ||
              !Number.isFinite(epoch) ||
              typeof quote !== 'number' ||
              !Number.isFinite(quote)
            ) {
              return [];
            }
            return [{ epoch, quote, digit: getLastDigit(quote, pipSize) }];
          });
        } catch (error) {
          historyError = `${symbol}: ${getErrorMessage(error)}`;
        }
        const pending = pendingSamplesRef.current.get(symbol) ?? [];
        const merged = new Map<string, DigitSample>();
        for (const sample of [...initialSamples, ...pending]) {
          merged.set(`${sample.epoch}:${sample.quote}`, sample);
        }
        const sortedSamples = Array.from(merged.values())
          .sort((left, right) => left.epoch - right.epoch)
          .slice(-TICK_WINDOW);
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

    if (scanGeneration !== scanGenerationRef.current || !botEnabledRef.current) {
      setIsInitializing(false);
      return;
    }
    const initialized = results.filter(
      (result): result is PromiseFulfilledResult<{
        symbol: KingsbviiiSymbol;
        historyError: string | null;
      }> =>
        result.status === 'fulfilled'
    );
    if (initialized.length === 0) {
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
    setIsInitializing(false);
    setMarketDataVersion((version) => version + 1);
    const historyErrors = initialized
      .map((result) => result.value.historyError)
      .filter((message): message is string => message !== null);
    if (historyErrors.length > 0 || initialized.length !== selectedSymbols.length) {
      const subscriptionErrors = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      );
      const firstSubscriptionError =
        subscriptionErrors.length > 0 ? getErrorMessage(subscriptionErrors[0].reason) : null;
      const firstHistoryError = historyErrors[0];
      setErrorMessage(
        `Some markets are warming from live ticks${firstHistoryError ? ` (${firstHistoryError})` : ''}${subscriptionErrors.length ? `; ${subscriptionErrors.length} market stream(s) failed (${firstSubscriptionError})` : ''}.`
      );
    }
    addLog(`Scanner started · ${initialized.length} market${initialized.length === 1 ? '' : 's'}.`);
  }, [
    addLog,
    auth.activeAccount,
    auth.wsUrl,
    baseStake,
    scannerMarkets,
    isConnected,
    isInitializing,
    processTick,
    realAccountId,
    stopLoss,
    stopTickStreams,
    supportedMarkets,
    takeProfit,
    ws,
  ]);

  const stopScanning = useCallback(() => {
    scanGenerationRef.current += 1;
    botEnabledRef.current = false;
    setBotEnabled(false);
    setIsInitializing(false);
    setStatus('STOPPED');
    sequencesRef.current.clear();
    stopTickStreams();
    addLog('Scanner stopped.');
  }, [addLog, stopTickStreams]);

  useEffect(() => {
    onSymbolLockChange(botEnabled || tradeInProgress);
    return () => onSymbolLockChange(false);
  }, [botEnabled, onSymbolLockChange, tradeInProgress]);

  useEffect(
    () => () => {
      scanGenerationRef.current += 1;
      botEnabledRef.current = false;
      readyRef.current = false;
      lastTickRef.current.clear();
      const subscriptions = subscriptionsRef.current.splice(0);
      for (const unsubscribe of subscriptions) {
        void unsubscribe().catch((error: unknown) => {
          console.error(`kingsbviii tick stream close failed: ${getErrorMessage(error)}`);
        });
      }
      sharedTickUnsubscribeRef.current?.();
      sharedTickUnsubscribeRef.current = null;
      const unsubscribe = settlementUnsubscribeRef.current;
      if (unsubscribe) {
        void unsubscribe().catch((error: unknown) => {
          console.error(`kingsbviii contract stream close failed: ${getErrorMessage(error)}`);
        });
      }
      const unsubscribeMirror = mirrorSettlementUnsubscribeRef.current;
      if (unsubscribeMirror) {
        void unsubscribeMirror().catch((error: unknown) => {
          console.error(`kingsbviii Real contract stream close failed: ${getErrorMessage(error)}`);
        });
      }
    },
    []
  );

  const nextPlanLabel = 'Auto scan';
  const liveScanStatus = isInitializing
    ? 'Connecting to all open supported markets'
    : tradeInProgress
      ? 'Contract settling'
      : !botEnabled
        ? autoRestartLockedRef.current
          ? 'Stop condition reached · restart manually'
          : 'Scanner stopped · start to scan'
        : displayedSetup
          ? displayedSequence?.armed
            ? `${displayedSetup.direction} ${displayedSetup.barrier} · trigger digit hit · confirmations ${displayedSequence.confirmations}/${REQUIRED_CONFIRMATIONS}`
            : `${displayedSetup.direction} ${displayedSetup.barrier} · waiting for trigger digit`
          : scannerMarkets.some(
                  (symbol) => (historiesRef.current.get(symbol)?.length ?? 0) >= TICK_WINDOW
                )
              ? 'Waiting for a percentage-qualified setup'
              : 'Waiting for 1,000 ticks per market';

  return (
    <section className="mx-auto w-full max-w-7xl px-2 py-3 sm:px-4 sm:py-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-primary sm:text-xs">
            Burnitor Trader
          </p>
          <h2 className="text-lg font-bold text-foreground sm:text-2xl">kingsbviii Trading Terminal</h2>
        </div>
        <span className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-2.5 py-1 text-xs sm:text-sm">
          <span
            className={`h-2 w-2 rounded-full ${isConnected ? 'bg-emerald-400' : 'animate-pulse bg-amber-400'}`}
          />
          {!isConnected ? 'Reconnecting' : status}
        </span>
      </div>

      <div className="grid gap-3 lg:grid-cols-[minmax(0,1.1fr)_minmax(320px,0.9fr)]">
        <div className="space-y-3">
          <Card>
            <CardHeader className="space-y-1.5 p-4 pb-2 sm:p-5 sm:pb-3">
              <CardTitle className="text-base sm:text-lg">Last digit prediction</CardTitle>
              <p className="text-xs text-muted-foreground sm:text-sm">
                Rolling 1,000-tick percentages, matching Trading; the bot scans all open supported markets.
              </p>
            </CardHeader>
            <CardContent className="space-y-3 p-4 pt-2 sm:p-5 sm:pt-3">
              <label className="block space-y-1 text-xs text-muted-foreground">
                Trading market and percentage display
                <select
                  className="h-9 w-full rounded-md border border-border bg-background px-2.5 text-sm text-foreground"
                  value={percentageMarket ?? ''}
                  disabled={
                    botEnabled ||
                    tradeInProgress ||
                    isInitializing ||
                    symbolLockedByOtherMode
                  }
                  onChange={(event) => {
                    if (isKingsbviiiSymbol(event.target.value)) {
                      onSymbolChange(event.target.value);
                    }
                  }}
                >
                  {!percentageMarket && (
                    <option value="" disabled>
                      Select a supported market
                    </option>
                  )}
                  {KINGSBVIII_SYMBOLS.map((symbol) => {
                    const isOpen = tradableMarkets.some((item) => item.underlying_symbol === symbol);
                    return (
                      <option key={symbol} value={symbol} disabled={!isOpen}>
                        {getMarketLabel(symbol, supportedMarkets)} ({symbol})
                      </option>
                    );
                  })}
                </select>
              </label>
              <p className="text-[11px] text-muted-foreground">
                Choose which market's percentages to display; scanning covers all open supported markets.
              </p>
              <p
                className="rounded-md border border-border bg-background px-2.5 py-2 text-xs leading-snug text-muted-foreground"
                aria-live="polite"
              >
                {liveScanStatus}
              </p>

              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold">
                    {percentageMarket
                      ? getMarketLabel(percentageMarket, supportedMarkets)
                      : 'No supported market selected'}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {latestMarketDigit === null
                      ? 'Waiting for ticks'
                      : `Latest digit ${latestMarketDigit}`}
                  </p>
                </div>
                <span className="shrink-0 rounded-full bg-muted px-2 py-1 text-[10px] font-medium text-muted-foreground">
                  {percentageReady ? 'LIVE · 1,000 TICKS' : 'WARMING'}
                </span>
              </div>

              <div className="grid grid-cols-5 place-items-center gap-x-1.5 gap-y-2 sm:gap-x-3">
                {percentageValues.map((percentage, digit) => {
                  const maxPercentage = Math.max(...percentageValues);
                  const minPercentage = Math.min(...percentageValues);
                  const isHighest = percentageReady && percentage === maxPercentage;
                  const isLowest = percentageReady && percentage === minPercentage;
                  return (
                    <div key={digit} className="flex flex-col items-center gap-1">
                      <div
                        className={cn(
                          'flex h-11 w-11 items-center justify-center rounded-lg border text-base font-semibold sm:h-14 sm:w-14 sm:text-xl',
                          'bg-muted/50 border-muted-foreground/20'
                        )}
                      >
                        {digit}
                      </div>
                      <span
                        className={cn(
                          'text-xs font-mono',
                          isHighest && 'font-semibold text-green-500',
                          isLowest && 'font-semibold text-red-500',
                          !isHighest && !isLowest && 'text-muted-foreground'
                        )}
                      >
                        {percentageReady ? formatPercent(percentage, 1, locale) : '—'}
                      </span>
                    </div>
                  );
                })}
              </div>

            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex-row items-center justify-between space-y-0 p-4 pb-2 sm:p-5 sm:pb-3">
              <CardTitle className="text-base sm:text-lg">Trade log</CardTitle>
              <span
                className={`text-xs font-semibold tabular-nums sm:text-sm ${profit >= 0 ? 'text-emerald-400' : 'text-red-400'}`}
              >
                {profit >= 0 ? '+' : ''}{profit.toFixed(2)} {accountCurrency}
              </span>
              {mirrorEnabled && (
                <span
                  className={`text-xs font-semibold tabular-nums sm:text-sm ${mirrorProfit >= 0 ? 'text-amber-400' : 'text-red-400'}`}
                  aria-label="Real account profit and loss"
                >
                  Real {mirrorProfit >= 0 ? '+' : ''}{mirrorProfit.toFixed(2)} {realAccountCurrency}
                </span>
              )}
            </CardHeader>
            <CardContent className="p-4 pt-0 sm:p-5 sm:pt-0">
              <div className="h-36 space-y-1.5 overflow-y-auto rounded-lg bg-background p-2.5 sm:h-44" aria-live="polite">
                {tradeLog.length === 0 ? (
                  <p className="text-xs text-muted-foreground">Digit-based trade activity appears here.</p>
                ) : (
                  tradeLog.map((entry) => (
                    <div key={entry.id} className="flex gap-2 text-xs sm:text-sm">
                      <time className="shrink-0 text-[10px] tabular-nums text-muted-foreground sm:text-xs">
                        {entry.time}
                      </time>
                      <span
                        className={
                          entry.won === null
                            ? 'text-foreground'
                            : entry.won
                              ? 'text-emerald-400'
                              : 'text-red-400'
                        }
                      >
                        {entry.text}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </CardContent>
          </Card>
        </div>

        <Card>
          <CardHeader className="space-y-1.5 p-4 pb-2 sm:p-5 sm:pb-3">
            <CardTitle className="text-base sm:text-lg">Scanner &amp; risk controls</CardTitle>
            <p className="text-xs text-muted-foreground sm:text-sm">
              {tradeInProgress
                ? 'Contract settling'
                : `${status} · Next setup: ${nextPlanLabel}`}
            </p>
          </CardHeader>
          <CardContent className="space-y-3 p-4 pt-2 sm:p-5 sm:pt-3">
            <div className="grid grid-cols-2 gap-2.5">
              <label className="space-y-1 text-[11px] text-muted-foreground sm:text-xs">
                Base stake ({accountCurrency})
                <Input
                  className="h-9 px-2.5 text-sm"
                  type="number"
                  min="0.35"
                  step="0.01"
                  value={baseStake}
                  disabled={botEnabled || tradeInProgress || isInitializing}
                  onChange={(event) => setBaseStake(event.target.value)}
                />
              </label>
              <label className="space-y-1 text-[11px] text-muted-foreground sm:text-xs">
                Take Profit ({accountCurrency})
                <Input
                  className="h-9 px-2.5 text-sm"
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={takeProfit}
                  disabled={botEnabled || tradeInProgress || isInitializing}
                  onChange={(event) => setTakeProfit(event.target.value)}
                />
              </label>
              <label className="space-y-1 text-[11px] text-muted-foreground sm:text-xs">
                Stop Loss ({accountCurrency})
                <Input
                  className="h-9 px-2.5 text-sm"
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={stopLoss}
                  disabled={botEnabled || tradeInProgress || isInitializing}
                  onChange={(event) => setStopLoss(event.target.value)}
                />
              </label>
            </div>

            <div className="rounded-lg bg-background px-2.5 py-2 text-xs sm:text-sm">
              Next stake:{' '}
              <span className="font-semibold text-primary">
                {Number(baseStake).toFixed(2)} {accountCurrency}
              </span>
              <span className="ml-1 text-muted-foreground">· flat stake · {nextPlanLabel}</span>
            </div>

            {errorMessage && (
              <p role="alert" className="break-words text-xs text-destructive sm:text-sm">
                {errorMessage}
              </p>
            )}

            {botEnabled || isInitializing ? (
              <Button
                type="button"
                variant="destructive"
                className="h-10 w-full text-sm"
                onClick={stopScanning}
              >
                Stop scanner
              </Button>
            ) : (
              <Button
                type="button"
                className="h-10 w-full text-sm"
                onClick={() => void startScanning()}
                disabled={
                  !isConnected ||
                  !auth.wsUrl ||
                  symbolLockedByOtherMode ||
                  tradeInProgress ||
                  isInitializing
                }
              >
                {autoRestartLockedRef.current
                  ? 'Manually reset & start'
                  : 'Start autonomous scanner'}
              </Button>
            )}
            {!auth.wsUrl && (
              <p className="text-[11px] text-amber-300 sm:text-xs">
                Log in to your Deriv account before starting trades.
              </p>
            )}
            <p className="text-[11px] leading-relaxed text-muted-foreground sm:text-xs">
              1,000-tick primary scan · OVER 2 / UNDER 7 · loss recovery: OVER 2 → UNDER 6, UNDER 7 → OVER 3 ·
              Recovery uses the losing digit immediately · flat base stake · keeps trading until TP or SL.
            </p>
          </CardContent>
        </Card>
      </div>
    </section>
  );
}
