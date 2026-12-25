import type { ProviderEvent, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import {
  extractReasoningMessageId,
  isScopedMessageId,
  unwrapScopedMessageId,
} from "./message-id-scope.js";
import { nativeTurnId, type NativeTurn, type NativeTurnTracker } from "./native-turn-tracker.js";
import { queueStatusKind } from "../shared/queue-status.js";
import { queueStatusNativeTurnId } from "./queue-status.js";

type TurnEvent = Extract<ProviderEvent, { type: "session.turn" }>;
type TimelineEvent = Extract<ProviderEvent, { type: "timeline.item" }>;

interface VisibleTurn {
  id: string;
  native?: NativeTurn;
  tools: Set<string>;
  messageIds: Set<string>;
  finalMessages: Map<string, number>;
}
interface Session {
  live: boolean;
  sdk?: string;
  visible?: VisibleTurn;
  settled?: VisibleTurn;
  turns: Map<string, VisibleTurn>;
  nativeTurns: Map<string, VisibleTurn>;
  historicalTurns: Set<string>;
  turnFinalMessages: Map<string, Map<string, number>>;
  pending: Map<string, TimelineEvent>;
}

// ACP can keep one prompt pending across several native tasks. The transport's
// completion stays separate from the turns used to group messages in Paseo.
export class NativeTurnTimeline {
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly native: Pick<
      NativeTurnTracker,
      "turnForItem" | "turnForMessage" | "nextTurn" | "current" | "queueTurnIsBeforePrompt"
    > &
      Partial<Pick<NativeTurnTracker, "terminalTurnIds" | "turnsForItem" | "turnsForMessage">>,
  ) {}

  nativeForTurn(sessionId: string, turnId: string): NativeTurn | undefined {
    return this.sessions.get(sessionId)?.turns.get(turnId)?.native;
  }

  // Project explicit history replay in isolation from live turn lifecycle.
  // Completed historical turns are closed immediately and sealed in
  // `historicalTurns` so late/stray replay frames after `session.ready` can
  // never reopen them as running or bind them to a new SDK prompt.
  replayHistory(sessionId: string, items: readonly TimelineEvent[]): ProviderEvent[] {
    const session = this.session(sessionId);
    const events: ProviderEvent[] = [];
    let active: VisibleTurn | undefined;

    const closeActive = () => {
      if (!active?.native) return;
      if (active.native.state !== "started") {
        session.historicalTurns.add(active.native.id);
        session.settled = active;
        events.push(this.terminal(sessionId, active));
        active = undefined;
      }
    };

    for (const event of items) {
      const native = this.native.turnForItem(sessionId, event.item);
      if (
        !native &&
        event.item.type === "user_message" &&
        active?.native &&
        active.native.state !== "started" &&
        active.messageIds.size > 0
      ) {
        closeActive();
      }
      if (native) {
        if (active?.native && active.native.id !== native.id) closeActive();
        if (!session.nativeTurns.has(native.id)) {
          const id = nativeTurnId(native.id);
          const next: VisibleTurn = {
            id,
            native,
            tools: new Set(),
            messageIds: new Set(),
            finalMessages: new Map(),
          };
          session.turns.set(id, next);
          session.nativeTurns.set(native.id, next);
          if (native.state !== "started") session.historicalTurns.add(native.id);
          events.push({ type: "session.turn", sessionId, turnId: id, state: "started" });
          active = next;
        } else {
          const mapped = session.nativeTurns.get(native.id);
          if (mapped && active === undefined && native.state === "started") active = mapped;
        }
      }
      events.push(event);
      if (event.item.type === "assistant_message" && event.item.messageId) {
        active?.messageIds.add(event.item.messageId);
        this.recordFinalMessage(
          session,
          native ?? active?.native,
          active,
          event.item.messageId,
          event.item.text.length,
        );
      }
    }

    if (active?.native) {
      if (active.native.state !== "started") {
        closeActive();
      } else {
        session.visible = active;
      }
    }
    this.recordHistoricalTurns(sessionId, session);
    return events;
  }

  accept(event: ProviderEvent): ProviderEvent[] {
    if (!("sessionId" in event)) return [event];
    if (event.type === "session.closed" || event.type === "session.runtime_failed") {
      this.sessions.delete(event.sessionId);
      return [event];
    }
    const session = this.session(event.sessionId);
    this.resolveVisible(event.sessionId, session);
    if (event.type === "session.turn") {
      if (event.state === "started") {
        session.sdk = event.turnId;
        session.visible = {
          id: event.turnId,
          tools: new Set(),
          messageIds: new Set(),
          finalMessages: new Map(),
        };
        session.turns.set(event.turnId, session.visible);
        return [event];
      }
      const buffered = this.drain(session);
      session.sdk = undefined;
      const visible = session.visible;
      if (
        visible &&
        visible.id !== event.turnId &&
        (visible.native?.state === "started" ||
          (visible.native?.finalMessageId && !this.finalArrived(session, visible.native)))
      )
        return [
          ...buffered,
          ...(event.state === "failed" ? [this.requestError(event), event] : []),
        ];
      if (!visible)
        return event.state === "failed" && session.settled
          ? [...buffered, this.requestError(event), event]
          : buffered;
      session.visible = undefined;
      session.settled = visible;
      return [...buffered, { ...event, turnId: visible.id }];
    }
    if (event.type === "session.ready") {
      const buffered = this.drain(session);
      const visible = session.visible;
      const events: ProviderEvent[] = [...buffered];
      if (!session.sdk && visible?.native && visible.native.state !== "started") {
        session.visible = undefined;
        session.settled = visible;
        session.historicalTurns.add(visible.native.id);
        events.push(this.terminal(event.sessionId, visible));
      }
      session.live = true;
      this.recordHistoricalTurns(event.sessionId, session);
      events.push(event);
      return events;
    }
    if (event.type !== "timeline.item") return [event];
    const queue = event.item.type === "plugin" && event.item.kind === queueStatusKind;
    const queueTurnId = queueStatusNativeTurnId(event.item);
    const native = this.resolveLiveTurn(event.sessionId, session, event.item, queue, queueTurnId);
    // An explicit queue identity must be indexed before it can select a turn.
    // A mapped old turn or pre-live historical turn must never reopen or bind
    // to an unassociated SDK successor.
    if (queueTurnId !== undefined && !native) return [];
    if (native) {
      if (session.live && session.historicalTurns.has(native.id)) return [];
      const mapped = session.nativeTurns.get(native.id);
      if (mapped && mapped !== session.visible) {
        return this.delayedFinalOnly(session, native, event, queue);
      }
      if (this.native.queueTurnIsBeforePrompt(event.sessionId, native)) {
        return this.delayedFinalOnly(session, native, event, queue);
      }
      if (session.live && !mapped && native.state !== "started") {
        const bindsActiveSdkPrompt =
          session.visible !== undefined &&
          session.visible.id === session.sdk &&
          !session.visible.native &&
          native.source !== "scheduled" &&
          native.source !== "notification";
        const autonomous = native.source === "scheduled" || native.source === "notification";
        if (!bindsActiveSdkPrompt && !autonomous) return [];
      }
    }
    if (
      native &&
      session.visible?.native &&
      session.visible.native.id !== native.id &&
      !session.nativeTurns.has(native.id) &&
      (session.visible.tools.size || !this.canFinish(session, session.visible.native))
    ) {
      session.pending.set(event.item.id, event);
      return [];
    }
    const events = [...(native ? this.select(event.sessionId, session, native) : []), event];
    this.observeTool(session.visible, event.item);
    if (event.item.type === "assistant_message" && event.item.messageId) {
      session.visible?.messageIds.add(event.item.messageId);
      this.recordFinalMessage(
        session,
        native ?? session.visible?.native,
        session.visible,
        event.item.messageId,
        event.item.text.length,
      );
    }
    if (!native) return events;
    if (
      session.visible?.native?.id === native.id &&
      session.visible.id !== session.sdk &&
      native.state !== "started" &&
      !session.visible.tools.size
    ) {
      const shouldClose = native.finalMessageId
        ? event.item.type === "assistant_message" &&
          event.item.messageId !== undefined &&
          this.finalArrived(session, native)
        : session.live && !session.sdk;
      if (shouldClose) {
        const visible = session.visible;
        session.visible = undefined;
        session.settled = visible;
        events.push(this.terminal(event.sessionId, visible));
      }
    }
    if (!session.visible?.tools.size && session.pending.size) events.push(...this.drain(session));
    return events;
  }

  observeNative(event: TurnEvent, native: NativeTurn): ProviderEvent[] {
    const session = this.session(event.sessionId);
    this.resolveVisible(event.sessionId, session);
    if (nativeTurnId(native.id) !== event.turnId) return [];
    if (event.state === "started") {
      if (session.live && session.historicalTurns.has(native.id)) return [];
      // A pending SDK prompt may still be forwarding the preceding task's
      // final chunks. Switch on an identified message, preserving wire order.
      if (session.sdk) {
        const previous = session.visible?.native;
        if (
          !previous ||
          this.native.nextTurn(event.sessionId, previous.id)?.id !== native.id ||
          !this.canFinish(session, previous)
        )
          return [];
      }
      return this.select(event.sessionId, session, native);
    }
    if (session.visible?.native?.id !== native.id) return [];
    if (native.finalMessageId && !this.finalArrived(session, native)) return [];
    const visible = session.visible;
    session.visible = undefined;
    session.settled = visible;
    return [this.terminal(event.sessionId, visible)];
  }

  clear(): void {
    this.sessions.clear();
  }

  release(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private delayedFinalOnly(
    session: Session,
    native: NativeTurn,
    event: TimelineEvent,
    queue: boolean,
  ): ProviderEvent[] {
    if (
      !queue &&
      event.item.type === "assistant_message" &&
      event.item.messageId !== undefined &&
      native.finalMessageId !== undefined &&
      unwrapScopedMessageId(event.item.messageId) === native.finalMessageId &&
      !this.finalArrived(session, native)
    ) {
      this.recordFinalMessage(
        session,
        native,
        session.nativeTurns.get(native.id),
        event.item.messageId,
        event.item.text.length,
      );
      return [event];
    }
    return [];
  }

  private recordHistoricalTurns(sessionId: string, session: Session): void {
    for (const [nativeId, turn] of session.nativeTurns) {
      if (turn.native && turn.native.state !== "started") session.historicalTurns.add(nativeId);
    }
    const ids = this.native.terminalTurnIds?.(sessionId);
    if (!ids) return;
    for (const id of ids) session.historicalTurns.add(id);
  }

  private autonomous(sessionId: string, session: Session): NativeTurn | undefined {
    const previous =
      session.visible?.native ?? (!session.visible ? session.settled?.native : undefined);
    if (previous && this.canFinish(session, previous)) {
      const next = this.native.nextTurn(sessionId, previous.id);
      if (next && !(session.live && session.historicalTurns.has(next.id))) return next;
    }
    const native = this.native.current(sessionId);
    if (native?.source !== "scheduled" && native?.source !== "notification") return undefined;
    if (session.live && session.historicalTurns.has(native.id)) return undefined;
    const visible = session.visible;
    if (visible?.native?.id === native.id || (!visible && !session.sdk)) return native;
    // The reader can already contain later tasks while earlier ACP frames are
    // queued. An unidentified queue card cannot move past an unseen final answer.
    return visible?.native && this.finalArrived(session, visible.native) ? native : undefined;
  }

  private select(sessionId: string, session: Session, native: NativeTurn): ProviderEvent[] {
    const visible = session.visible;
    const mapped = session.nativeTurns.get(native.id);
    if (mapped) return [];
    if (visible && !visible.native) {
      if (
        (session.live && session.historicalTurns.has(native.id)) ||
        this.native.queueTurnIsBeforePrompt(sessionId, native)
      )
        return [];
      visible.native = native;
      session.nativeTurns.set(native.id, visible);
      return [];
    }
    if (visible && visible.native?.id === native.id) return [];
    if (session.live && session.historicalTurns.has(native.id)) return [];
    const id = nativeTurnId(native.id);
    const events: ProviderEvent[] = [];
    if (visible) {
      if (visible.tools.size || (visible.native && !this.canFinish(session, visible.native)))
        return [];
      if (!session.live && visible.native && visible.native.state !== "started")
        session.historicalTurns.add(visible.native.id);
      events.push(this.terminal(sessionId, visible));
    }
    const next: VisibleTurn = {
      id,
      native,
      tools: new Set<string>(),
      messageIds: new Set<string>(),
      finalMessages: new Map<string, number>(),
    };
    session.visible = next;
    session.turns.set(id, next);
    session.nativeTurns.set(native.id, next);
    events.push({ type: "session.turn", sessionId, turnId: id, state: "started" });
    return events;
  }

  private terminal(sessionId: string, turn: VisibleTurn): TurnEvent {
    return {
      type: "session.turn",
      sessionId,
      turnId: turn.id,
      state: turn.native!.state,
    };
  }

  private finalArrived(session: Session, native: NativeTurn): boolean {
    if (native.finalMessageId === undefined) return false;
    const rawId = unwrapScopedMessageId(native.finalMessageId);
    const length =
      session.nativeTurns.get(native.id)?.finalMessages.get(rawId) ??
      session.turnFinalMessages.get(native.id)?.get(rawId);
    return length === native.finalTextLength;
  }

  private recordFinalMessage(
    session: Session,
    native: NativeTurn | undefined,
    visible: VisibleTurn | undefined,
    messageId: string,
    length: number,
  ): void {
    const rawId = unwrapScopedMessageId(messageId);
    visible?.finalMessages.set(rawId, length);
    if (!native) return;
    let recorded = session.turnFinalMessages.get(native.id);
    if (!recorded) {
      recorded = new Map();
      session.turnFinalMessages.set(native.id, recorded);
    }
    recorded.set(rawId, length);
    session.nativeTurns.get(native.id)?.finalMessages.set(rawId, length);
  }

  private canFinish(session: Session, native: NativeTurn): boolean {
    return (
      native.state !== "started" && (!native.finalMessageId || this.finalArrived(session, native))
    );
  }

  private isStaleTurn(sessionId: string, session: Session, native: NativeTurn): boolean {
    if (session.live && session.historicalTurns.has(native.id)) return true;
    const mapped = session.nativeTurns.get(native.id);
    if (mapped && mapped !== session.visible) return true;
    return this.native.queueTurnIsBeforePrompt(sessionId, native);
  }

  private pickFreshCandidate(
    sessionId: string,
    session: Session,
    candidates: readonly NativeTurn[],
  ): NativeTurn | undefined {
    if (session.visible?.native) {
      const activeMatch = candidates.find(
        (candidate) => candidate.id === session.visible?.native?.id,
      );
      if (activeMatch) return activeMatch;
    }
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const candidate = candidates[index];
      if (!this.isStaleTurn(sessionId, session, candidate)) return candidate;
    }
    return undefined;
  }

  private resolveLiveTurn(
    sessionId: string,
    session: Session,
    item: ProviderTimelineItem,
    queue: boolean,
    queueTurnId: string | undefined,
  ): NativeTurn | undefined {
    const exact = this.native.turnForItem(sessionId, item);
    if (item.type === "assistant_message" || item.type === "reasoning") {
      const scopedId =
        item.type === "assistant_message" ? item.messageId : extractReasoningMessageId(item.id);
      const scoped = scopedId !== undefined && isScopedMessageId(scopedId);
      if (!exact) {
        const candidate = scoped
          ? this.pickFreshCandidate(
              sessionId,
              session,
              this.native.turnsForItem?.(sessionId, item) ?? [],
            )
          : undefined;
        return candidate ?? this.streamingTurn(sessionId, session);
      }
      if (this.isStaleTurn(sessionId, session, exact)) {
        const candidate = this.pickFreshCandidate(
          sessionId,
          session,
          this.native.turnsForItem?.(sessionId, item) ?? [],
        );
        if (candidate) return candidate;
        if (scoped) return this.streamingTurn(sessionId, session);
      }
      return exact;
    }
    return (
      exact ??
      (queue && queueTurnId === undefined ? this.autonomous(sessionId, session) : undefined)
    );
  }

  private resolveVisible(sessionId: string, session: Session): void {
    const visible = session.visible;
    if (!visible || visible.native) return;
    for (const id of visible.messageIds) {
      const exact = this.native.turnForMessage(sessionId, id);
      const candidates = this.native.turnsForMessage?.(sessionId, id) ?? [];
      const candidate =
        exact && !this.isStaleTurn(sessionId, session, exact)
          ? exact
          : this.pickFreshCandidate(sessionId, session, candidates);
      if (candidate) {
        visible.native = candidate;
        session.nativeTurns.set(candidate.id, visible);
        return;
      }
    }
  }

  private streamingTurn(sessionId: string, session: Session): NativeTurn | undefined {
    const previous =
      session.visible?.native ?? (!session.visible ? session.settled?.native : undefined);
    if (!previous) return undefined;
    if (previous.state !== "started") {
      const next = this.native.nextTurn(sessionId, previous.id);
      if (next && !(session.live && session.historicalTurns.has(next.id))) return next;
    }
    return session.visible?.native;
  }

  private requestError(event: TurnEvent): TimelineEvent {
    return {
      type: "timeline.item",
      sessionId: event.sessionId,
      item: {
        type: "error",
        id: `trae-acp-error:${event.turnId}`,
        message: event.error?.message ?? "TRAE ACP request failed",
      },
    };
  }

  private observeTool(turn: VisibleTurn | undefined, item: ProviderTimelineItem): void {
    if (!turn || item.type !== "tool_call") return;
    if (item.status === "running") turn.tools.add(item.callId);
    else turn.tools.delete(item.callId);
  }

  private drain(session: Session): ProviderEvent[] {
    if (
      !session.pending.size ||
      (session.visible?.native && !this.canFinish(session, session.visible.native))
    )
      return [];
    session.visible?.tools.clear();
    const items = [...session.pending.values()];
    session.pending.clear();
    return items.flatMap((event) => this.accept(event));
  }

  private session(sessionId: string): Session {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        live: false,
        turns: new Map(),
        nativeTurns: new Map(),
        historicalTurns: new Set(),
        turnFinalMessages: new Map(),
        pending: new Map(),
      };
      this.sessions.set(sessionId, session);
    }
    return session;
  }
}
