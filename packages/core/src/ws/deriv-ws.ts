import { getPublicWsUrl } from '../config/urls';

type MessageHandler = (data: Record<string, unknown>) => void;
type ConnectionStateHandler = (connected: boolean) => void;

interface PendingRequest {
  resolve: (data: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

/**
 * A Deriv API `error` payload, surfaced as a rejection.
 *
 * Extends Error so existing handlers that only read `.message` keep working,
 * while adding the machine-readable `code` callers need to branch on. The API
 * `message` is server-localized and interpolates values (e.g. the symbol name),
 * so it is never a safe branch key — use `code`.
 */
export class DerivApiError extends Error {
  /** API error code, e.g. `AlreadySubscribed`. Empty string when the frame carried none. */
  readonly code: string;
  /** `msg_type` of the response the error arrived on, when the frame carried one. */
  readonly msgType: string | undefined;

  constructor(code: string, message: string, msgType?: string) {
    super(message);
    this.name = 'DerivApiError';
    this.code = code;
    this.msgType = msgType;
  }
}

export function isDerivApiError(value: unknown): value is DerivApiError {
  return value instanceof DerivApiError;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Build a DerivApiError from a raw error frame. The message is left empty when
 * the API omits it — callers that render it already supply their own localized
 * fallback, so no English copy is invented here.
 */
function toDerivApiError(data: Record<string, unknown>): DerivApiError {
  const detail = isRecord(data.error) ? data.error : {};
  return new DerivApiError(
    readString(detail, 'code') ?? '',
    readString(detail, 'message') ?? '',
    readString(data, 'msg_type')
  );
}

/**
 * Lightweight WebSocket manager for the Deriv public WS API.
 * Handles connection, reconnection, request/response matching via req_id,
 * and subscription streaming.
 */
export class DerivWS {
  private ws: WebSocket | null = null;
  private reqIdCounter = 0;
  private pendingRequests = new Map<number, PendingRequest>();
  private subscriptionHandlers = new Map<string, MessageHandler>();
  private globalHandlers: MessageHandler[] = [];
  private connectionStateHandlers: ConnectionStateHandler[] = [];
  private reconnectAttempts = 0;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private pingInterval: ReturnType<typeof setInterval> | null = null;
  private pongTimeout: ReturnType<typeof setTimeout> | null = null;
  private url: string;
  private readonly reconnectUrlProvider?: () => Promise<string>;
  private isConnecting = false;
  private shouldReconnect = true;
  private readonly requestTimeoutMs = 15_000;

  constructor(url?: string, reconnectUrlProvider?: () => Promise<string>) {
    this.url = url ?? getPublicWsUrl();
    this.reconnectUrlProvider = reconnectUrlProvider;
  }

  /**
   * Register a listener for connection state changes.
   * Called with `true` on connect and `false` on disconnect.
   * Returns an unsubscribe function.
   */
  onConnectionStateChange(handler: ConnectionStateHandler): () => void {
    this.connectionStateHandlers.push(handler);
    return () => {
      this.connectionStateHandlers = this.connectionStateHandlers.filter((h) => h !== handler);
    };
  }

  private notifyConnectionState(connected: boolean): void {
    for (const handler of this.connectionStateHandlers) {
      handler(connected);
    }
  }

  /**
   * Update the URL used for future reconnections without disrupting the current connection.
   * Call this when an OTP URL is refreshed but the live socket is still healthy.
   */
  updateUrl(url: string): void {
    this.url = url;
  }

  connect(): Promise<void> {
    this.shouldReconnect = true;
    if (this.ws?.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    if (this.isConnecting) {
      return new Promise((resolve) => {
        const check = setInterval(() => {
          if (this.ws?.readyState === WebSocket.OPEN) {
            clearInterval(check);
            resolve();
          }
        }, 100);
      });
    }

    this.isConnecting = true;

    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);

      this.ws.onopen = () => {
        this.isConnecting = false;
        this.reconnectAttempts = 0;
        this.startPing();
        this.notifyConnectionState(true);
        resolve();
      };

      this.ws.onmessage = (event) => {
        const data = JSON.parse(event.data);
        this.handleMessage(data);
      };

      this.ws.onerror = () => {
        this.isConnecting = false;
        reject(new Error('WebSocket connection error'));
      };

      this.ws.onclose = () => {
        this.isConnecting = false;
        this.stopPing();
        this.subscriptionHandlers.clear();
        this.rejectPendingRequests(
          new Error('WebSocket connection closed before the request completed')
        );
        this.notifyConnectionState(false);
        this.attemptReconnect();
      };
    });
  }

  private addPendingRequest(
    reqId: number,
    request: Omit<PendingRequest, 'timeout'>
  ): void {
    const timeout = setTimeout(() => {
      const pending = this.pendingRequests.get(reqId);
      if (!pending) return;
      this.pendingRequests.delete(reqId);
      pending.reject(new Error(`WebSocket request timed out after ${this.requestTimeoutMs} ms`));
    }, this.requestTimeoutMs);
    this.pendingRequests.set(reqId, { ...request, timeout });
  }

  private takePendingRequest(reqId: number): PendingRequest | undefined {
    const pending = this.pendingRequests.get(reqId);
    if (!pending) return undefined;
    clearTimeout(pending.timeout);
    this.pendingRequests.delete(reqId);
    return pending;
  }

  private rejectPendingRequests(error: Error): void {
    const pendingRequests = Array.from(this.pendingRequests.values());
    this.pendingRequests.clear();
    for (const pending of pendingRequests) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
  }

  /**
   * Send a one-shot request and wait for the response matched by req_id.
   */
  send<T = Record<string, unknown>>(payload: Record<string, unknown>): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('WebSocket is not connected'));
        return;
      }

      const reqId = ++this.reqIdCounter;
      const message = { ...payload, req_id: reqId };

      this.addPendingRequest(reqId, {
        resolve: resolve as (data: Record<string, unknown>) => void,
        reject,
      });

      this.ws.send(JSON.stringify(message));
    });
  }

  /**
   * Send a subscription request. The handler is called for every streamed message.
   * Returns a function to unsubscribe, which resolves once the server has
   * acknowledged the `forget` — await it before re-subscribing to the same
   * stream so the two requests cannot collide with `AlreadySubscribed`.
   */
  subscribe(
    payload: Record<string, unknown>,
    handler: MessageHandler
  ): Promise<{ subscriptionId: string | null; unsubscribe: () => Promise<void> }> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('WebSocket is not connected'));
        return;
      }

      const reqId = ++this.reqIdCounter;
      const message = { ...payload, subscribe: 1, req_id: reqId };

      this.addPendingRequest(reqId, {
        resolve: (data) => {
          const subscriptionId = this.extractSubscriptionId(data);
          if (subscriptionId) {
            this.subscriptionHandlers.set(subscriptionId, handler);
          }
          // Also call handler with the initial response
          handler(data);
          resolve({
            subscriptionId,
            unsubscribe: () => {
              if (!subscriptionId) return Promise.resolve();
              this.subscriptionHandlers.delete(subscriptionId);
              // Always resolves: most callers fire this from a React cleanup
              // without awaiting, so a rejection here would surface as an
              // unhandled rejection. Callers await it purely for ordering.
              return this.send({ forget: subscriptionId }).then(
                () => undefined,
                () => undefined
              );
            },
          });
        },
        reject,
      });

      this.ws.send(JSON.stringify(message));
    });
  }

  onMessage(handler: MessageHandler): () => void {
    this.globalHandlers.push(handler);
    return () => {
      this.globalHandlers = this.globalHandlers.filter((h) => h !== handler);
    };
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.stopPing();
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.rejectPendingRequests(new Error('WebSocket disconnected before the request completed'));
    this.subscriptionHandlers.clear();
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private handleMessage(data: Record<string, unknown>): void {
    if (data.msg_type === 'ping' && data.ping === 'pong' && this.pongTimeout) {
      clearTimeout(this.pongTimeout);
      this.pongTimeout = null;
    }

    // Notify global handlers
    for (const handler of this.globalHandlers) {
      handler(data);
    }

    const reqId = data.req_id as number | undefined;

    // Check for error
    if (data.error) {
      const pending = reqId ? this.takePendingRequest(reqId) : undefined;
      pending?.reject(toDerivApiError(data));
      return;
    }

    // Check if this is a subscription stream
    const subId = this.extractSubscriptionId(data);
    if (subId && this.subscriptionHandlers.has(subId)) {
      this.subscriptionHandlers.get(subId)!(data);
    }

    // Resolve pending one-shot request
    const pending = reqId ? this.takePendingRequest(reqId) : undefined;
    pending?.resolve(data);
  }

  private extractSubscriptionId(data: Record<string, unknown>): string | null {
    // Subscription ID can be in tick.id, subscription.id, or proposal.id
    if (data.subscription && typeof data.subscription === 'object') {
      return (data.subscription as Record<string, string>).id ?? null;
    }
    if (data.tick && typeof data.tick === 'object') {
      return (data.tick as Record<string, string>).id ?? null;
    }
    return null;
  }

  private startPing(): void {
    this.pingInterval = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        if (this.pongTimeout) clearTimeout(this.pongTimeout);
        this.pongTimeout = setTimeout(() => {
          this.pongTimeout = null;
          if (this.ws?.readyState === WebSocket.OPEN) this.ws.close();
        }, 10_000);
        this.ws.send(JSON.stringify({ ping: 1 }));
      }
    }, 30000);
  }

  private stopPing(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.pongTimeout) {
      clearTimeout(this.pongTimeout);
      this.pongTimeout = null;
    }
  }

  private attemptReconnect(): void {
    if (!this.shouldReconnect || this.reconnectTimeout) return;

    this.reconnectAttempts++;
    const delay = Math.min(1000 * Math.pow(2, Math.min(this.reconnectAttempts, 5)), 30000);

    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      void this.reconnect();
    }, delay);
  }

  private async reconnect(): Promise<void> {
    if (!this.shouldReconnect) return;
    try {
      if (this.reconnectUrlProvider) {
        this.updateUrl(await this.reconnectUrlProvider());
      }
      if (!this.shouldReconnect) return;
      await this.connect();
    } catch {
      this.attemptReconnect();
    }
  }
}
