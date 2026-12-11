import { AsrEngineId, AsrResultEvent, SessionRole } from "./types";

export type AsrSessionState = "active" | "draining" | "stopped";

export type AsrSession = {
  readonly engineId: AsrEngineId;
  readonly sessionId: string;
  readonly sessionRole: SessionRole;
  state: AsrSessionState;
  drainTimer: ReturnType<typeof setTimeout> | null;
};

const MAX_RETAINED_SESSIONS = 32;

/** Tracks one active session per role plus independently draining sessions. */
// [CM_TB_01] [EV_TB_01] Принимает event только от известной сессии в допустимом lifecycle state.
export class AsrSessionRegistry {
  private readonly sessions = new Map<string, AsrSession>();
  private readonly activeByRole = new Map<SessionRole, AsrSession>();

  register(engineId: AsrEngineId, sessionId: string, sessionRole: SessionRole = "training"): AsrSession {
    const existing = this.sessions.get(sessionId);
    if (existing && existing.state !== "stopped") {
      throw new Error(`ASR sessionId is already registered: ${sessionId}`);
    }
    if (this.activeByRole.has(sessionRole)) {
      throw new Error(`An active ASR session already exists for role: ${sessionRole}`);
    }

    const session: AsrSession = { engineId, sessionId, sessionRole, state: "active", drainTimer: null };
    this.sessions.set(sessionId, session);
    this.activeByRole.set(sessionRole, session);
    this.pruneStoppedSessions();
    return session;
  }

  getActive(sessionRole: SessionRole = "training"): AsrSession | null {
    const session = this.activeByRole.get(sessionRole);
    return session?.state === "active" ? session : null;
  }

  getActiveSessions(): AsrSession[] {
    return Array.from(this.activeByRole.values()).filter(session => session.state === "active");
  }

  getLiveSessions(): AsrSession[] {
    return Array.from(this.sessions.values()).filter(session => session.state !== "stopped");
  }

  get(engineId: AsrEngineId, sessionId: string, sessionRole?: SessionRole): AsrSession | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.engineId !== engineId) return null;
    if (sessionRole !== undefined && session.sessionRole !== sessionRole) return null;
    return session;
  }

  isActive(engineId: AsrEngineId, sessionId: string, sessionRole?: SessionRole): boolean {
    const session = this.get(engineId, sessionId, sessionRole);
    return session !== null
      && session.state === "active"
      && this.activeByRole.get(session.sessionRole) === session;
  }

  beginDraining(engineId: AsrEngineId, sessionId: string, timeoutMs: number, sessionRole?: SessionRole): boolean {
    const session = this.get(engineId, sessionId, sessionRole);
    if (!session || session.state === "stopped") return false;
    if (session.state === "draining") return true;

    session.state = "draining";
    if (this.activeByRole.get(session.sessionRole) === session) this.activeByRole.delete(session.sessionRole);
    const { sessionRole: role } = session;
    session.drainTimer = setTimeout(() => {
      this.markStopped(engineId, sessionId, role);
    }, Math.max(0, timeoutMs));
    return true;
  }

  markStopped(engineId: AsrEngineId, sessionId: string, sessionRole?: SessionRole): boolean {
    const session = this.get(engineId, sessionId, sessionRole);
    if (!session || session.state === "stopped") return false;

    session.state = "stopped";
    if (session.drainTimer !== null) {
      clearTimeout(session.drainTimer);
      session.drainTimer = null;
    }
    if (this.activeByRole.get(session.sessionRole) === session) this.activeByRole.delete(session.sessionRole);
    this.pruneStoppedSessions();
    return true;
  }

  accepts(event: AsrResultEvent): boolean {
    const session = this.get(event.engineId, event.sessionId, event.sessionRole);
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
