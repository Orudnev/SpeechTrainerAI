import { AsrEngineId, AsrResultEvent } from "./types";

export type AsrSessionState = "active" | "draining" | "stopped";

export type AsrSession = {
  engineId: AsrEngineId;
  sessionId: string;
  state: AsrSessionState;
  drainTimer: ReturnType<typeof setTimeout> | null;
};

const MAX_RETAINED_SESSIONS = 32;

/** Tracks the single active session and any sessions waiting for terminal callbacks. */
export class AsrSessionRegistry {
  private readonly sessions = new Map<string, AsrSession>();
  private activeSession: AsrSession | null = null;

  register(engineId: AsrEngineId, sessionId: string): AsrSession {
    for (const session of this.sessions.values()) {
      if (session.state === "draining") this.markStopped(session.engineId, session.sessionId);
    }

    const existing = this.sessions.get(sessionId);
    if (existing && existing.state !== "stopped") {
      throw new Error(`ASR sessionId is already registered: ${sessionId}`);
    }
    if (this.activeSession) {
      throw new Error("Cannot register an ASR session while another session is active");
    }

    const session: AsrSession = { engineId, sessionId, state: "active", drainTimer: null };
    this.sessions.set(sessionId, session);
    this.activeSession = session;
    this.pruneStoppedSessions();
    return session;
  }

  getActive(): AsrSession | null {
    return this.activeSession?.state === "active" ? this.activeSession : null;
  }

  get(engineId: AsrEngineId, sessionId: string): AsrSession | null {
    const session = this.sessions.get(sessionId);
    return session?.engineId === engineId ? session : null;
  }

  isActive(engineId: AsrEngineId, sessionId: string): boolean {
    const session = this.get(engineId, sessionId);
    return session !== null && session.state === "active" && this.activeSession === session;
  }

  beginDraining(engineId: AsrEngineId, sessionId: string, timeoutMs: number): boolean {
    const session = this.get(engineId, sessionId);
    if (!session || session.state === "stopped") return false;
    if (session.state === "draining") return true;

    session.state = "draining";
    if (this.activeSession === session) this.activeSession = null;
    session.drainTimer = setTimeout(() => {
      this.markStopped(engineId, sessionId);
    }, Math.max(0, timeoutMs));
    return true;
  }

  markStopped(engineId: AsrEngineId, sessionId: string): boolean {
    const session = this.get(engineId, sessionId);
    if (!session || session.state === "stopped") return false;

    session.state = "stopped";
    if (session.drainTimer !== null) {
      clearTimeout(session.drainTimer);
      session.drainTimer = null;
    }
    if (this.activeSession === session) this.activeSession = null;
    this.pruneStoppedSessions();
    return true;
  }

  accepts(event: AsrResultEvent): boolean {
    const session = this.get(event.engineId, event.sessionId);
    if (!session || session.state === "stopped") return false;
    if (event.isError) return true;
    if (event.type === "partial") return session.state === "active";
    return session.state === "active" || session.state === "draining";
  }

  private pruneStoppedSessions() {
    if (this.sessions.size <= MAX_RETAINED_SESSIONS) return;
    for (const [sessionId, session] of this.sessions) {
      if (this.sessions.size <= MAX_RETAINED_SESSIONS) break;
      if (session.state === "stopped") this.sessions.delete(sessionId);
    }
  }
}
