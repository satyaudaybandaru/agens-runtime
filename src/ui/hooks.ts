import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { api } from "./api";
import type { AppUpdateJob, AppUpdateStatus, ContainerStats, EnvironmentCard, Health, SessionRecord } from "./types";

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/** Avoid polling, screenshot streaming, and disk work while a window is hidden. */
export function usePageVisible(): boolean {
  return useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState === "visible",
    () => true,
  );
}

export function useEnvironments(enabled = true, lightweight = false) {
  const [environments, setEnvironments] = useState<EnvironmentCard[]>([]);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [health, setHealth] = useState<Health | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const visible = usePageVisible();

  const refresh = useCallback(async () => {
    try {
      if (lightweight) {
        // Viewer/terminal windows only need sessions for the notification bell.
        const sessionResult = await api.sessions();
        if (!alive.current) return;
        setSessions(sessionResult.sessions);
        setError(null);
        return;
      }
      const [envResult, sessionResult, healthResult] = await Promise.all([
        api.envs(),
        api.sessions(),
        api.health(),
      ]);
      if (!alive.current) return;
      setEnvironments(envResult.environments);
      setSessions(sessionResult.sessions);
      setHealth(healthResult);
      setError(null);
    } catch (cause) {
      if (!alive.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [lightweight]);

  useEffect(() => {
    if (!enabled || !visible) return;
    alive.current = true;
    void refresh();
    // The list is a summary; the detail and viewer keep their own faster cadence.
    const timer = window.setInterval(() => void refresh(), lightweight ? 5_000 : 3_000);
    return () => {
      alive.current = false;
      window.clearInterval(timer);
    };
  }, [refresh, enabled, visible, lightweight]);

  const byEnv = useMemo(() => {
    const map = new Map<string, SessionRecord>();
    for (const session of sessions) map.set(session.env, session);
    return map;
  }, [sessions]);

  return { environments, sessions, byEnv, health, loading, error, refresh };
}

export function useSession(id: string | null, enabled = true) {
  const [session, setSession] = useState<SessionRecord | null>(null);
  const [loading, setLoading] = useState(Boolean(id));
  const [error, setError] = useState<string | null>(null);
  const visible = usePageVisible();

  const refresh = useCallback(async () => {
    if (!id) return;
    try {
      const result = await api.session(id);
      setSession(result.session);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    if (!id || !enabled || !visible) return;
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2_000);
    return () => window.clearInterval(timer);
  }, [id, enabled, refresh, visible]);

  return { session, setSession, loading, error, refresh };
}

export function useStats(id: string | null, enabled: boolean) {
  const [stats, setStats] = useState<ContainerStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const visible = usePageVisible();

  useEffect(() => {
    if (!id || !enabled) {
      setStats(null);
      return;
    }
    if (!visible) return;
    let alive = true;
    const load = async () => {
      try {
        const result = await api.stats(id);
        if (alive) {
          setStats(result.stats);
          setError(null);
        }
      } catch (cause) {
        if (alive) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    // Container stats spawn a docker CLI process; they are decoration, not control.
    const timer = window.setInterval(() => void load(), 10_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [id, enabled, visible]);

  return { stats, error };
}

export type FrameStatus = "connecting" | "live" | "reconnecting" | "unavailable";

export function useLiveFrame(id: string | null, enabled: boolean) {
  const [src, setSrc] = useState<string | null>(null);
  const [status, setStatus] = useState<FrameStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [at, setAt] = useState<number | null>(null);
  const [generation, setGeneration] = useState(0);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const visible = usePageVisible();

  useEffect(() => {
    if (!id || !enabled) {
      setStatus("unavailable");
      setSrc(null);
      setAt(null);
      return;
    }
    if (!visible) {
      // A hidden viewer does not need to retain the last multi-megabyte frame.
      setSrc(null);
      setAt(null);
      return;
    }
    setStatus("connecting");
    setError(null);
    const source = new EventSource(api.framesUrl(id));

    source.onopen = () => setStatus("live");
    source.onmessage = (event) => {
      try {
        const payload = JSON.parse(event.data) as { mimeType?: string; data?: string; at?: number };
        if (typeof payload.data === "string" && typeof payload.mimeType === "string") {
          setSrc(`data:${payload.mimeType};base64,${payload.data}`);
          setAt(payload.at ?? Date.now());
          setStatus("live");
          setError(null);
        }
      } catch {
        // A malformed frame is skipped; the next one replaces it.
      }
    };
    source.addEventListener("unavailable", (event) => {
      setStatus("unavailable");
      try {
        const payload = JSON.parse((event as MessageEvent).data) as { error?: string };
        if (payload.error) setError(payload.error);
      } catch {
        // ignored
      }
    });
    source.onerror = () => {
      setStatus("reconnecting");
    };

    return () => source.close();
  }, [id, enabled, generation, visible]);

  const retry = useCallback(() => setGeneration((value) => value + 1), []);

  return { src, status, error, at, retry, dimensions, setDimensions };
}

export function useNow(intervalMs = 1_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export interface AppUpdateController {
  status: AppUpdateStatus | null;
  job: AppUpdateJob | null;
  checking: boolean;
  busy: boolean;
  error: string | null;
  bannerOpen: boolean;
  available: boolean;
  check: (options?: { force?: boolean; fake?: "available" | "current" }) => Promise<AppUpdateStatus | null>;
  apply: () => Promise<void>;
  dismiss: () => Promise<void>;
  reveal: () => void;
  restart: () => Promise<boolean>;
  canRestart: boolean;
}

/**
 * Checks for an agens application update when the UI launches, then on demand.
 * An update job keeps running on the server while this hook polls it, so the
 * banner can show pull/install progress without holding an HTTP request open.
 */
export function useAppUpdate(): AppUpdateController {
  const [status, setStatus] = useState<AppUpdateStatus | null>(null);
  const [job, setJob] = useState<AppUpdateJob | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bannerOpen, setBannerOpen] = useState(false);
  const alive = useRef(true);
  const statusRef = useRef<AppUpdateStatus | null>(null);

  const rememberStatus = useCallback((next: AppUpdateStatus | null) => {
    statusRef.current = next;
    setStatus(next);
    if (next?.activeJob) setJob(next.activeJob);
  }, []);

  const check = useCallback(async (options: { force?: boolean; fake?: "available" | "current" } = {}) => {
    setChecking(true);
    try {
      const next = await api.checkAppUpdate({ force: options.force ?? true, ...(options.fake ? { fake: options.fake } : {}) });
      if (!alive.current) return next;
      rememberStatus(next);
      setError(null);
      return next;
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    } finally {
      if (alive.current) setChecking(false);
    }
  }, [rememberStatus]);

  useEffect(() => {
    alive.current = true;
    void (async () => {
      try {
        const initial = await api.appUpdate();
        if (alive.current) rememberStatus(initial);
      } catch {
        // The initial cached status is decoration; the network check below is authoritative.
      }
      await check({ force: true });
    })();
    return () => {
      alive.current = false;
    };
  }, [check, rememberStatus]);

  useEffect(() => {
    if (!job || job.phase === "done" || job.phase === "error") return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void api.appUpdateJob(job.id)
        .then(async ({ job: next }) => {
          if (cancelled || !alive.current) return;
          setJob(next);
          if (next.phase === "done" || next.phase === "error") {
            try {
              const refreshed = await api.appUpdate();
              if (alive.current) rememberStatus(refreshed);
            } catch {
              // Keep the final job state even if the status refresh fails.
            }
          }
        })
        .catch((cause) => {
          if (!cancelled && alive.current) setError(cause instanceof Error ? cause.message : String(cause));
        });
    }, 1_200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [job?.id, job?.phase, rememberStatus]);

  const apply = useCallback(async () => {
    setError(null);
    setBannerOpen(true);
    try {
      const { job: started } = await api.applyAppUpdate();
      if (alive.current) setJob(started);
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  const dismiss = useCallback(async () => {
    const current = statusRef.current;
    const finished = Boolean(job && (job.phase === "done" || job.phase === "error"));
    setBannerOpen(false);
    if (current?.check?.available) {
      try {
        const next = await api.dismissAppUpdate(current.check.remoteCommit);
        if (alive.current) rememberStatus(next);
      } catch {
        // Hiding the banner locally still works if persistence fails.
      }
    }
    if (finished) setJob(null);
  }, [job, rememberStatus]);

  const reveal = useCallback(() => setBannerOpen(true), []);

  const restart = useCallback(async () => {
    if (!window.agens?.relaunch) return false;
    await window.agens.relaunch();
    return true;
  }, []);

  const available = Boolean(status?.check?.available);
  return {
    status,
    job,
    checking,
    busy: Boolean(job && (job.phase === "preparing" || job.phase === "pulling" || job.phase === "installing")),
    error,
    bannerOpen,
    available,
    check,
    apply,
    dismiss,
    reveal,
    restart,
    canRestart: Boolean(window.agens?.relaunch),
  };
}
