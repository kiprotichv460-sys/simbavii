'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ActiveSymbol, BuyResponse, ProposalResponse, TicksHistoryResponse } from '@deriv/core';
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
type TerminalMode = 'mwecheche' | 'kingsbviii';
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
  symbol: string;
  direction: Direction;
  barrier: number;
  streak: number;
  baseStake: number;
  multiplier: number;
  takeProfit: number;
  stopLoss: number;
  ignoredDigits: number[];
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

export function MwechecheTerminal({
  symbols,
  activeSymbol,
  onSymbolChange,
  onSymbolLockChange,
  symbolLockedByOtherMode = false,
  isActive = false,
  mode = 'mwecheche',
}: {
  symbols: ActiveSymbol[];
  activeSymbol: ActiveSymbol | null;
  onSymbolChange: (symbol: string) => void;
  onSymbolLockChange: (locked: boolean) => void;
  symbolLockedByOtherMode?: boolean;
  isActive?: boolean;
  mode?: TerminalMode;
}) {
  const { ws, isConnected, auth } = useDerivWSContext();
  const symbol = activeSymbol?.underlying_symbol ?? '1HZ10V';
  const [direction, setDirection] = useState<Direction>('OVER');
  const [barrier, setBarrier] = useState(2);
  const [streak, setStreak] = useState(3);
  const [baseStake, setBaseStake] = useState('1');
  const [multiplier, setMultiplier] = useState('1.3');
  const [takeProfit, setTakeProfit] = useState('10');
  const [stopLoss, setStopLoss] = useState('10');
  const [ignoredDigits, setIgnoredDigits] = useState('');
  const [botEnabled, setBotEnabled] = useState(false);
  const [phase, setPhase] = useState<BotPhase>('main');
  const [recoveryStake, setRecoveryStake] = useState(1);
  const [currentStake, setCurrentStake] = useState(1);
  const [profit, setProfit] = useState(0);
  const [tradeInProgress, setTradeInProgress] = useState(false);
  const [latestDigit, setLatestDigit] = useState<number | null>(null);
  const [latestEpoch, setLatestEpoch] = useState<number | null>(null);
  const [latestReceivedAt, setLatestReceivedAt] = useState<number | null>(null);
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
    takeProfit: Number(takeProfit),
    stopLoss: Number(stopLoss),
    ignoredDigits: [],
  });
  settingsRef.current = {
    symbol,
    direction,
    barrier,
    streak,
    baseStake: Number(baseStake),
    multiplier: Number(multiplier),
    takeProfit: Number(takeProfit),
    stopLoss: Number(stopLoss),
    ignoredDigits: ignoredDigits
      .split(',')
      .map((digit) => digit.trim())
      .filter((digit) => digit !== '')
      .map(Number)
      .filter(
        (digit, index, digits) =>
          Number.isInteger(digit) && digit >= 0 && digit <= 9 && digits.indexOf(digit) === index
      ),
  };

  const phaseRef = useRef<BotPhase>('main');
  const botEnabledRef = useRef(false);
  const tradeInProgressRef = useRef(false);
  const recoveryStakeRef = useRef(1);
  const currentStakeRef = useRef(1);
  const martingaleStepRef = useRef(1);
  const profitRef = useRef(0);
  const streakRef = useRef(0);
  const sequenceTickCountRef = useRef(0);
  const lossConfirmationCountRef = useRef(0);
  const armedRef = useRef(false);
  const tickCountRef = useRef(0);
  const logIdRef = useRef(0);
  const digitWindowRef = useRef<number[]>([]);
  const streamTaskRef = useRef<Promise<void>>(Promise.resolve());
  const pendingTickForgetRef = useRef<Promise<void> | null>(null);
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
    if (isActive) addLog(`Mode switched to ${mode === 'kingsbviii' ? 'kingsbviii' : 'Mwecheche'}.`);
  }, [addLog, isActive, mode]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    botEnabledRef.current = botEnabled;
    if (!botEnabled) {
      streakRef.current = 0;
      armedRef.current = false;
      sequenceTickCountRef.current = 0;
      lossConfirmationCountRef.current = 0;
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
    onSymbolLockChange(botEnabled || tradeInProgress);
    return () => onSymbolLockChange(false);
  }, [botEnabled, onSymbolLockChange, tradeInProgress]);

  useEffect(() => {
    const socket = ws;
    if (!socket || !isConnected) {
      setStreamStatus('reconnecting');
      return;
    }

    let disposed = false;
    let unsubscribe: (() => Promise<void>) | null = null;
    const previousStreamTask = streamTaskRef.current;
    setStreamStatus('connecting');
    setErrorMessage(null);

    const symbolPip = mainSymbolPipSize.get(symbol);
    const pipSize = pipSizeFromPip(symbolPip ?? 0.01);
    tickCountRef.current = 0;
    sequenceTickCountRef.current = 0;
    lossConfirmationCountRef.current = 0;
    digitWindowRef.current = [];
    setTickCount(0);
    setDigits([]);
    setLatestDigit(null);
    setLatestEpoch(null);
    setLatestReceivedAt(null);

    const appendDigit = (digit: number) => {
      digitWindowRef.current = [...digitWindowRef.current, digit].slice(-100);
      setDigits(digitWindowRef.current);
    };

    const executeTrade = async (
      contractType: 'DIGITOVER' | 'DIGITUNDER' | 'DIGITEVEN' | 'DIGITODD',
      stakeAmount: number,
      tradeBarrier: number | undefined,
      entryDigit: number,
      phaseAtEntry: BotPhase,
      triggerStep?: number
    ) => {
      if (tradeInProgressRef.current || !botEnabledRef.current) return;
      if (!auth.wsUrl) {
        setErrorMessage('Log in to your Deriv account before starting the bot.');
        return;
      }
      if (!Number.isFinite(stakeAmount) || stakeAmount <= 0) {
        setErrorMessage('Stake must be greater than zero.');
        return;
      }
      if (
        (contractType === 'DIGITOVER' && tradeBarrier === 9) ||
        (contractType === 'DIGITUNDER' && tradeBarrier === 0)
      ) {
        setErrorMessage(`Barrier ${tradeBarrier} is invalid for ${contractType}.`);
        addLog(`BUY rejected · invalid ${contractType} barrier ${tradeBarrier}.`, 'negative');
        return;
      }

      const amount = Number(Math.max(0.35, stakeAmount).toFixed(2));
      const tradeSettings = settingsRef.current;
      const contractLabel = contractType;
      const martingaleStep = martingaleStepRef.current;
      tradeInProgressRef.current = true;
      setTradeInProgress(true);
      setErrorMessage(null);
      addLog(
        mode === 'kingsbviii'
          ? `BUY ${contractLabel} · ${triggerStep === undefined ? '' : `trigger #${triggerStep} · `}Martingale step #${martingaleStep} · digit ${entryDigit} · stake $${amount.toFixed(2)}.`
          : `BUY ${contractLabel} · digit ${entryDigit} · stake $${amount.toFixed(2)}.`
      );

      let buyAccepted = false;
      try {
        const proposalResponse = await socket.send<ProposalResponse>({
          proposal: 1,
          amount,
          basis: 'stake',
          contract_type: contractType,
          currency: 'USD',
          duration: 1,
          duration_unit: 't',
          underlying_symbol: tradeSettings.symbol,
          ...(tradeBarrier === undefined ? {} : { barrier: String(tradeBarrier) }),
        });
        const proposal = proposalResponse.proposal;
        if (!proposal?.id || !Number.isFinite(proposal.ask_price)) {
          throw new Error('Deriv did not return a valid proposal for the purchase.');
        }

        const response = await socket.send<BuyResponse>({
          buy: proposal.id,
          price: String(proposal.ask_price),
        });
        const contractId = response.buy?.contract_id;
        if (!contractId) throw new Error('Deriv did not return a contract ID for the purchase.');
        buyAccepted = true;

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
            const closesLossCycleAsWin =
              mode === 'kingsbviii' &&
              won &&
              triggerStep !== 4 &&
              lossConfirmationCountRef.current > 0;
            addLog(
              mode === 'kingsbviii'
                ? `${contractLabel} ${won ? 'WIN' : 'LOSS'} · ${triggerStep === undefined ? '' : `trigger #${triggerStep} · `}Martingale step #${martingaleStep} · digit ${entryDigit} · stake $${amount.toFixed(2)} · P/L ${result >= 0 ? '+' : ''}$${result.toFixed(2)}.`
                : `${contractLabel} ${won ? 'WIN' : 'LOSS'} · digit ${entryDigit} · stake $${amount.toFixed(2)} · P/L ${result >= 0 ? '+' : ''}$${result.toFixed(2)}.`,
              won ? 'positive' : 'negative'
            );
            if (closesLossCycleAsWin) {
              const closedProgress = lossConfirmationCountRef.current;
              addLog(
                `WIN · loss cycle closed at ${closedProgress}/4 · winning contract · counter reset to 0/4 · stake reset to $${tradeSettings.baseStake.toFixed(2)}.`,
                'positive'
              );
            }
            tradeInProgressRef.current = false;
            setTradeInProgress(false);

            if (mode === 'kingsbviii') {
              if (won) {
                currentStakeRef.current = tradeSettings.baseStake;
                setCurrentStake(tradeSettings.baseStake);
                martingaleStepRef.current = 1;
                sequenceTickCountRef.current = 0;
                lossConfirmationCountRef.current = 0;
              }
            } else if (phaseAtEntry === 'main') {
              if (!won) {
                sequenceTickCountRef.current = 0;
                phaseRef.current = 'recovery';
                recoveryStakeRef.current = tradeSettings.baseStake;
                setPhase('recovery');
                setRecoveryStake(tradeSettings.baseStake);
                addLog(`Phase 2 · next tick uses DIGITODD/DIGITEVEN · stake $${tradeSettings.baseStake.toFixed(2)}.`);
              }
            } else if (won) {
              sequenceTickCountRef.current = 0;
              phaseRef.current = 'main';
              recoveryStakeRef.current = tradeSettings.baseStake;
              setPhase('main');
              setRecoveryStake(tradeSettings.baseStake);
              addLog(`Recovery WIN · stake reset to $${tradeSettings.baseStake.toFixed(2)} · Phase 1.`, 'positive');
            } else {
              const nextStake = recoveryStakeRef.current * tradeSettings.multiplier;
              recoveryStakeRef.current = nextStake;
              setRecoveryStake(nextStake);
              addLog(`Recovery LOSS · next stake $${nextStake.toFixed(2)}.`);
            }

            const target = tradeSettings.takeProfit;
            const limit = tradeSettings.stopLoss;
            if (target > 0 && nextProfit >= target) {
              botEnabledRef.current = false;
              setBotEnabled(false);
              addLog(`TP reached · P/L $${nextProfit.toFixed(2)} · bot stopped.`, 'positive');
            } else if (limit > 0 && nextProfit <= -limit) {
              botEnabledRef.current = false;
              setBotEnabled(false);
              addLog(`SL reached · P/L $${nextProfit.toFixed(2)} · bot stopped.`, 'negative');
            }

            if (unsubscribeContract) {
              void unsubscribeContract().catch((error: unknown) => {
                addLog(`Contract stream close failed · ${getErrorMessage(error)}.`, 'negative');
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
        sequenceTickCountRef.current = 0;
        lossConfirmationCountRef.current = 0;
        setErrorMessage(message);
        addLog(
          `${buyAccepted ? 'Settlement stream failed' : 'BUY rejected'} · ${message}.`,
          'negative'
        );
      }
    };

    const startStream = async () => {
      try {
        await previousStreamTask;
        const pendingForget = pendingTickForgetRef.current;
        if (pendingForget) {
          await pendingForget;
          if (pendingTickForgetRef.current === pendingForget) pendingTickForgetRef.current = null;
        }
        if (disposed) return;

        const subscription = await socket.subscribe({ ticks: symbol }, (data) => {
          if (disposed || data.msg_type !== 'tick' || settingsRef.current.symbol !== symbol) return;
          const tick = getParsedTick(data);
          if (!tick || tick.symbol !== symbol) return;
          const tickPipSize = tick.pipSize ?? pipSize;
          const digit = getLastDigit(tick.quote, tickPipSize);
          appendDigit(digit);
          setLatestDigit(digit);
          setLatestEpoch(tick.epoch);
          const receivedAt = Date.now();
          setLatestReceivedAt(receivedAt);
          setNow(receivedAt);
          tickCountRef.current += 1;
          setTickCount(tickCountRef.current);
          setStreamStatus('streaming');

          if (!botEnabledRef.current) return;
          if (mode === 'kingsbviii' && tradeInProgressRef.current) return;
          const settings = settingsRef.current;
          const sequenceMode =
            mode === 'kingsbviii' &&
            ((settings.direction === 'OVER' && (settings.barrier === 1 || settings.barrier === 2)) ||
              (settings.direction === 'UNDER' && settings.barrier >= 1 && settings.barrier <= 9));
          const onSequenceTriggerSide =
            settings.direction === 'OVER' ? digit <= settings.barrier : digit >= settings.barrier;

          if (mode === 'kingsbviii' && settings.ignoredDigits.includes(digit)) {
            if (sequenceMode) {
              sequenceTickCountRef.current = 0;
              if (lossConfirmationCountRef.current > 0) {
                addLog(
                  `Loss cycle canceled · ${lossConfirmationCountRef.current}/4 → 0/4 · digit ${digit} ignored.`
                );
              }
              lossConfirmationCountRef.current = 0;
            }
            streakRef.current = 0;
            armedRef.current = false;
            addLog(`Digit ${digit} · ignored by Skip/Ignore filter.`);
            return;
          }

          if (sequenceMode && phaseRef.current === 'main') {
            if (onSequenceTriggerSide) {
              lossConfirmationCountRef.current += 1;
              const side = settings.direction === 'OVER' ? 'Under' : 'Over';
              const confirmationCount = lossConfirmationCountRef.current;
              sequenceTickCountRef.current = confirmationCount;
              if (confirmationCount < 4) {
                addLog(
                  `Loss cycle open · ${confirmationCount}/4 ${side.toLowerCase()}-side digit${confirmationCount === 1 ? '' : 's'} · digit ${digit}.`,
                  'neutral'
                );
              }
              if (confirmationCount === 4) {
                lossConfirmationCountRef.current = 0;
                currentStakeRef.current = Math.max(
                  0.35,
                  Number((currentStakeRef.current * settings.multiplier).toFixed(2))
                );
                setCurrentStake(currentStakeRef.current);
                martingaleStepRef.current += 1;
                sequenceTickCountRef.current = 0;
                addLog(
                  `LOSS · loss cycle closed at 4/4 ${side.toLowerCase()}-side digits · counter reset to 0/4 · next Martingale step #${martingaleStepRef.current} · stake $${currentStakeRef.current.toFixed(2)}.`,
                  'negative'
                );
              }
              const contractType = settings.direction === 'OVER' ? 'DIGITOVER' : 'DIGITUNDER';
              void executeTrade(
                contractType,
                currentStakeRef.current,
                settings.barrier,
                digit,
                'main',
                confirmationCount
              );
            } else {
              const interruptedCount = lossConfirmationCountRef.current;
              sequenceTickCountRef.current = 0;
              if (interruptedCount > 0 || martingaleStepRef.current > 1) {
                currentStakeRef.current = settings.baseStake;
                setCurrentStake(settings.baseStake);
                martingaleStepRef.current = 1;
                addLog(
                  interruptedCount > 0
                    ? `WIN · loss cycle closed at ${interruptedCount}/4 · digit ${digit} returned to the ${settings.direction === 'OVER' ? 'over' : 'under'} side · counter reset to 0/4 · stake reset to $${settings.baseStake.toFixed(2)}.`
                    : `WIN · digit ${digit} returned to the ${settings.direction === 'OVER' ? 'over' : 'under'} side · Martingale reset to step #1 and stake $${settings.baseStake.toFixed(2)}.`,
                  'positive'
                );
              }
              lossConfirmationCountRef.current = 0;
            }
            return;
          }

          if (tradeInProgressRef.current) return;

          if (phaseRef.current === 'recovery') {
            const contractType = digit % 2 === 0 ? 'DIGITEVEN' : 'DIGITODD';
            addLog(`Recovery · digit ${digit} ${digit % 2 === 0 ? 'EVEN' : 'ODD'}.`);
            void executeTrade(
              contractType,
              recoveryStakeRef.current,
              undefined,
              digit,
              'recovery'
            );
            return;
          }

          const onChosenSide =
            settings.direction === 'OVER' ? digit > settings.barrier : digit < settings.barrier;
          if (onChosenSide) {
            if (armedRef.current) {
              addLog(`Digit ${digit} · streak ${settings.streak}/${settings.streak} · confirmation pending.`);
              return;
            }
            streakRef.current += 1;
            addLog(`Digit ${digit} · ${settings.direction} streak ${streakRef.current}/${settings.streak}.`);
            if (streakRef.current >= settings.streak) {
              armedRef.current = true;
              addLog(`Digit ${digit} · streak ${settings.streak}/${settings.streak} · waiting for 1 opposite-side confirmation.`);
            }
            return;
          }

          if (armedRef.current) {
            const contractType = settings.direction === 'OVER' ? 'DIGITOVER' : 'DIGITUNDER';
            addLog(`Digit ${digit} · confirmation ✓ · ${settings.direction} ${settings.streak}/${settings.streak}.`, 'positive');
            streakRef.current = 0;
            armedRef.current = false;
            void executeTrade(
              contractType,
              mode === 'kingsbviii' ? currentStakeRef.current : settings.baseStake,
              settings.barrier,
              digit,
              'main'
            );
          } else if (streakRef.current > 0) {
            addLog(`Digit ${digit} · streak ${streakRef.current}/${settings.streak} → 0 (break).`);
            streakRef.current = 0;
          }
        });
        if (disposed) {
          await subscription.unsubscribe();
          return;
        }
        unsubscribe = subscription.unsubscribe;
        setStreamStatus(tickCountRef.current > 0 ? 'streaming' : 'connected');
        const tickCountAtHistoryRequest = tickCountRef.current;
        void socket.send<TicksHistoryResponse>({
          ticks_history: symbol,
          end: 'latest',
          count: 100,
          style: 'ticks',
        }).then((history) => {
          if (
            disposed ||
            settingsRef.current.symbol !== symbol ||
            tickCountRef.current !== tickCountAtHistoryRequest
          ) return;
          digitWindowRef.current = (history.history?.prices ?? [])
            .map((price) => getLastDigit(price, pipSize))
            .slice(-100);
          setDigits(digitWindowRef.current);
        }).catch((error: unknown) => {
          if (disposed) return;
          const message = getErrorMessage(error);
          setErrorMessage(`Tick history unavailable: ${message}`);
          addLog(`Tick history unavailable · ${message}.`, 'negative');
        });
      } catch (error) {
        if (disposed) return;
        const message = getErrorMessage(error);
        setStreamStatus('reconnecting');
        setErrorMessage(message);
        addLog(`Tick stream failed · ${message}.`, 'negative');
      }
    };

    const streamTask = startStream();
    streamTaskRef.current = streamTask;
    return () => {
      disposed = true;
      if (unsubscribe) {
        pendingTickForgetRef.current = unsubscribe();
      }
      setStreamStatus('reconnecting');
    };
  }, [addLog, auth.wsUrl, isConnected, mainSymbolPipSize, mode, symbol, ws]);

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
          const marketPipSize = mainSymbolPipSize.get(candidate);
          if (marketPipSize === undefined) {
            throw new Error(`Precision metadata is unavailable for ${candidate}.`);
          }
          const history = await ws.send<TicksHistoryResponse>({
            ticks_history: candidate,
            end: 'latest',
            count: 100,
            style: 'ticks',
          });
          const decimals = pipSizeFromPip(marketPipSize);
          const observedDigits = (history.history?.prices ?? []).map((price) =>
            getLastDigit(price, decimals)
          );
          if (observedDigits.length !== 100) {
            throw new Error(`${candidate} returned ${observedDigits.length} of 100 requested ticks.`);
          }

          const digitPercentages = Array.from({ length: 10 }, (_, digit) =>
            (observedDigits.filter((observedDigit) => observedDigit === digit).length / 100) * 100
          );
          const lowDigitPercentages = digitPercentages.slice(0, 3);
          const highDigitPercentages = digitPercentages.slice(7, 10);
          const candidates: Signal[] = [];
          if (lowDigitPercentages.every((percentage) => percentage < 10)) {
            candidates.push({
              symbol: candidate,
              direction: 'OVER',
              rareGroupPercent: Math.max(...lowDigitPercentages),
            });
          }
          if (highDigitPercentages.every((percentage) => percentage < 10)) {
            candidates.push({
              symbol: candidate,
              direction: 'UNDER',
              rareGroupPercent: Math.max(...highDigitPercentages),
            });
          }
          return candidates;
        })
      );
      setSignals(results.flat());
      if (results.every((result) => result.length === 0)) {
        addLog('Signal scan complete · no market has each target digit below 10%.');
      } else {
        addLog(`Signal scan complete · ${results.flat().length} recommendation(s).`, 'positive');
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
      sequenceTickCountRef.current = 0;
      lossConfirmationCountRef.current = 0;
      addLog('Bot stopped.');
      return;
    }
    const parsedStake = Number(baseStake);
    const parsedMultiplier = Number(multiplier);
    if (!auth.wsUrl) {
      setErrorMessage('Log in to your Deriv account before starting the bot.');
      return;
    }
    if (
      !Number.isFinite(parsedStake) ||
      parsedStake < (mode === 'kingsbviii' ? 0.35 : Number.MIN_VALUE)
    ) {
      setErrorMessage(
        mode === 'kingsbviii'
          ? 'Enter a base stake of at least $0.35.'
          : 'Enter a valid base stake greater than zero.'
      );
      return;
    }
    if (!Number.isFinite(parsedMultiplier) || parsedMultiplier <= 0) {
      setErrorMessage('Enter a valid martingale multiplier greater than zero.');
      return;
    }
    if (
      mode === 'kingsbviii' &&
      !/^\s*(?:[0-9]\s*(?:,\s*[0-9]\s*)*)?$/.test(ignoredDigits)
    ) {
      setErrorMessage('Skip/Ignore digits must be single digits from 0 to 9, separated by commas.');
      return;
    }
    if (
      !Number.isInteger(barrier) ||
      (direction === 'OVER' &&
        (mode === 'kingsbviii' ? barrier < 1 || barrier > 2 : barrier < 0 || barrier > 8)) ||
      (direction === 'UNDER' && (barrier < 1 || barrier > 9))
    ) {
      setErrorMessage(
        `Enter a valid ${direction} barrier (${
          direction === 'OVER' ? (mode === 'kingsbviii' ? '1–2' : '0–8') : '1–9'
        }).`
      );
      return;
    }
    if (!Number.isInteger(streak) || streak < 1) {
      setErrorMessage('Enter a whole-number streak count of at least 1.');
      return;
    }
    setErrorMessage(null);
    phaseRef.current = 'main';
    setPhase('main');
    recoveryStakeRef.current = parsedStake;
    setRecoveryStake(parsedStake);
    streakRef.current = 0;
    armedRef.current = false;
    sequenceTickCountRef.current = 0;
    lossConfirmationCountRef.current = 0;
    currentStakeRef.current = parsedStake;
    setCurrentStake(parsedStake);
    martingaleStepRef.current = 1;
    botEnabledRef.current = true;
    setBotEnabled(true);
    addLog(
      mode === 'kingsbviii'
        ? `Bot started on ${symbol}: ${direction} ${barrier} · base stake $${parsedStake.toFixed(2)}.`
        : `Bot started on ${symbol}: ${direction}, barrier ${barrier}, streak ${streak}.`
    );
  };

  const applySignal = (signal: Signal) => {
    if (botEnabled || tradeInProgress) return;
    onSymbolChange(signal.symbol);
    setDirection(signal.direction);
    if (signal.direction === 'OVER' && barrier === 9) setBarrier(8);
    if (signal.direction === 'UNDER' && barrier === 0) setBarrier(1);
    setSignals([]);
    addLog(`Applied ${signal.symbol} ${signal.direction} signal · tick stream switching.`, 'positive');
  };

  const digitCounts = useMemo(
    () => Array.from({ length: 10 }, (_, digit) => digits.filter((value) => value === digit).length),
    [digits]
  );
  const lastTickAge =
    latestReceivedAt === null ? null : Math.max(0, Math.floor((now - latestReceivedAt) / 1000));
  const selectedMarketName =
    symbols.find((item) => item.underlying_symbol === symbol)?.underlying_symbol_name ?? symbol;
  const statusText = !isConnected
    ? 'Reconnecting'
    : streamStatus === 'streaming'
      ? 'Connected · Live'
      : 'Connected';

  return (
    <section className="mx-auto w-full max-w-7xl px-3 py-3 sm:px-4 sm:py-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-primary">Burnitor Trader</p>
          <h2 className="text-xl font-bold text-foreground sm:text-2xl">
            {mode === 'kingsbviii' ? 'kingsbviii Trading Terminal' : 'Mwecheche Trading Terminal'}
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 text-sm">
            <span
              className={`h-2 w-2 rounded-full ${
                isConnected ? 'bg-emerald-400' : 'bg-amber-400 animate-pulse'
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
                  {mode === 'kingsbviii'
                    ? 'Over/Under · Direct Martingale'
                    : phase === 'main'
                      ? 'Phase 1 · Over/Under entry'
                      : 'Phase 2 · Even/Odd recovery'}
                  {tradeInProgress ? ' · Contract settling' : ''}
                </p>
              </div>
              <span className="rounded-full bg-background px-2.5 py-1 text-xs font-medium text-primary">
                {mode === 'kingsbviii' ? 'MARTINGALE' : phase === 'main' ? 'MAIN' : 'RECOVERY'}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1 text-xs text-muted-foreground">
                Volatility market
                <select
                  className="h-10 w-full rounded-md border border-border bg-background px-2 text-sm text-foreground disabled:opacity-60"
                  value={symbol}
                  disabled={botEnabled || tradeInProgress || symbolLockedByOtherMode}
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
              <label className="space-y-1 text-xs text-muted-foreground">
                Main mode
                <select
                  className="h-10 w-full rounded-md border border-border bg-background px-2 text-sm text-foreground disabled:opacity-60"
                  value={direction}
                  disabled={botEnabled || tradeInProgress}
                  onChange={(event) => {
                    const nextDirection = event.target.value as Direction;
                    setDirection(nextDirection);
                    if (
                      nextDirection === 'OVER' &&
                      (mode === 'kingsbviii' ? barrier < 1 || barrier > 2 : barrier === 9)
                    ) {
                      setBarrier(mode === 'kingsbviii' ? 2 : 8);
                    }
                    if (nextDirection === 'UNDER') {
                      if (mode === 'kingsbviii') setBarrier(8);
                      else if (barrier === 0) setBarrier(1);
                    }
                  }}
                >
                  <option value="OVER">OVER</option>
                  <option value="UNDER">UNDER</option>
                </select>
              </label>
              {mode === 'kingsbviii' && (
                <label className="space-y-1 text-xs text-muted-foreground">
                  Skip/Ignore digits (comma-separated)
                  <input
                    className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground"
                    type="text"
                    inputMode="numeric"
                    placeholder="e.g. 1, 4, 7"
                    value={ignoredDigits}
                    disabled={botEnabled || tradeInProgress}
                    onChange={(event) => setIgnoredDigits(event.target.value)}
                  />
                </label>
              )}
              <label className="space-y-1 text-xs text-muted-foreground">
                Barrier ({direction === 'OVER' ? (mode === 'kingsbviii' ? '1–2' : '0–8') : '1–9'})
                <input
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground"
                  type="number"
                  min={direction === 'OVER' ? (mode === 'kingsbviii' ? '1' : '0') : '1'}
                  max={direction === 'OVER' ? (mode === 'kingsbviii' ? '2' : '8') : '9'}
                  step="1"
                  value={barrier}
                  disabled={botEnabled || tradeInProgress}
                  onChange={(event) => {
                    const min = direction === 'OVER' ? (mode === 'kingsbviii' ? 1 : 0) : 1;
                    const max = direction === 'OVER' ? (mode === 'kingsbviii' ? 2 : 8) : 9;
                    setBarrier(Math.max(min, Math.min(max, Math.trunc(Number(event.target.value)))));
                  }}
                />
              </label>
              {mode !== 'kingsbviii' && (
                <label className="space-y-1 text-xs text-muted-foreground">
                  Streak count
                  <input
                    className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground"
                    type="number" min="1" step="1" value={streak}
                    disabled={botEnabled || tradeInProgress}
                    onChange={(event) => setStreak(Math.max(1, Number(event.target.value)))}
                  />
                </label>
              )}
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
              <span className="text-muted-foreground">
                {mode === 'kingsbviii' ? 'Current stake' : 'Next recovery stake'}
              </span>
              <span className="font-semibold tabular-nums text-primary">
                ${(mode === 'kingsbviii' ? currentStake : recoveryStake).toFixed(2)}
              </span>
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
                  Scans each digit's share of the last 100 ticks on every listed volatility index.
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
                        Digits {signal.direction === 'OVER' ? '0–2' : '7–9'} each &lt;10% · max {signal.rareGroupPercent.toFixed(1)}%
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
