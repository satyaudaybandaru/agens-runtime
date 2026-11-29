import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, statSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";

import type { Catalog } from "../catalog.js";
import type { DockerInfo } from "../runtime/docker.js";
import type { InputAction, SessionManager } from "../runtime/session.js";
import { openUrl, platformLabel } from "../platform.js";
import { Journal, type JournalQuery } from "../journal.js";
import { agensHome, legacyHome, moveHome, readBootstrap } from "../config.js";
import { listProjectStates, loadProjectState, loopFiles, projectSummary } from "../runtime/projects.js";
import { runSummary } from "../runtime/runs.js";
import { applyUpdate, checkAllUpdates, checkUpdate, startUpdateSweep } from "../updates.js";
import {
  appUpdateStatus,
  checkAppUpdate,
  dismissAppUpdate,
  startAppUpdate,
  type AppUpdateJob,
} from "../app-update.js";
import { randomId } from "../util/ids.js";

export interface ApiServerOptions {
  manager: SessionManager;
  catalog: Catalog;
  host?: string;
  port?: number;
  version?: string;
  /** Set false to skip the background update sweep when the app or API starts. */
  updateSweep?: boolean;
  /**
   * Provided by the desktop app: asks it to show this session in a agens window.
   * The raw noVNC page is never the intended way to look at an environment.
   */
  openViewer?: (sessionId: string) => boolean | Promise<boolean>;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = `${JSON.stringify(body, null, 2)}\n`;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function text(res: ServerResponse, status: number, body: string, type = "text/plain; charset=utf-8"): void {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 2 * 1024 * 1024) throw new Error("Request body exceeds 2 MB");
    chunks.push(buffer);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString("utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Body must be a JSON object");
  return parsed as Record<string, unknown>;
}

function numberParam(value: string | null, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function cors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (origin && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(origin)) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "origin");
    res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type");
  }
}

export type InstallPhase = "running" | "done" | "error";

export interface InstallJobLine {
  at: number;
  message: string;
}

export interface InstallJob {
  id: string;
  source: string;
  request?: {
    source: string;
    name?: string;
    remote?: boolean;
    template?: string;
    ref?: string;
    pull?: boolean;
    prepare?: boolean;
  };
  phase: InstallPhase;
  /** The latest progress line. */
  message: string;
  startedAt: number;
  updatedAt: number;
  lines: InstallJobLine[];
  error?: string;
  environment?: {
    name: string;
    title?: string;
    version: string;
    image: string;
    desktop: boolean;
    skills: number;
    workflows: number;
  };
}

export function createApiServer(options: ApiServerOptions) {
  const manager = options.manager;
  const catalog = options.catalog;
  const events = new EventEmitter();
  const version = options.version ?? "0.1.0-alpha.1";

  const emit = (event: string, payload: unknown) => {
    events.emit("event", { event, at: Date.now(), payload });
  };

  const installJobs = new Map<string, InstallJob>();
  const appUpdateJobs = new Map<string, AppUpdateJob>();
  let activeAppUpdateJob: string | null = null;
  const currentAppUpdateJob = (): AppUpdateJob | null => {
    if (!activeAppUpdateJob) return null;
    const job = appUpdateJobs.get(activeAppUpdateJob);
    return job && job.phase !== "done" && job.phase !== "error" ? job : null;
  };
  const listeningPort = (): number => {
    const address = server.address();
    return address && typeof address !== "string" ? address.port : (options.port ?? 7788);
  };
  const activeJobs = () => [...installJobs.values()].filter((job) => Date.now() - job.updatedAt < 30 * 60_000);
  let dockerInfoCache: { at: number; info: DockerInfo } | null = null;

  const sessionId = (path: string): string | null => {
    const match = /^\/api\/sessions\/([^/]+)(?:\/.*)?$/.exec(path);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    cors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const path = url.pathname;

    if (req.method === "GET" && path === "/api/health") {
      const now = Date.now();
      const ttl = dockerInfoCache?.info.available ? 15_000 : 5_000;
      if (!dockerInfoCache || now - dockerInfoCache.at >= ttl) {
        dockerInfoCache = { at: now, info: await manager.docker.info() };
      }
      const docker = dockerInfoCache.info;
      let diskFreeBytes: number | null = null;
      try {
        const stats = statfsSync(manager.paths.home);
        diskFreeBytes = Number(stats.bavail) * Number(stats.bsize);
      } catch {
        // Disk usage is decoration; health still works without it.
      }
      return json(res, 200, {
        ok: true,
        version,
        app: Boolean(options.openViewer),
        platform: platformLabel(),
        home: manager.paths.home,
        docker,
        diskFreeBytes,
        environments: catalog.list().length,
        sessions: manager.listSessions().length,
      });
    }

    if (req.method === "GET" && path === "/api/app-update") {
      return json(res, 200, appUpdateStatus(manager.paths, currentAppUpdateJob()));
    }

    if (req.method === "POST" && path === "/api/app-update/check") {
      const payload = await body(req);
      const force = payload.force === true;
      const fake = typeof payload.fake === "string" ? payload.fake : undefined;
      await checkAppUpdate(manager.paths, { force, ...(fake ? { fake } : {}) });
      return json(res, 200, appUpdateStatus(manager.paths, currentAppUpdateJob()));
    }

    if (req.method === "POST" && path === "/api/app-update/dismiss") {
      const payload = await body(req);
      const commit = typeof payload.commit === "string" ? payload.commit : undefined;
      return json(res, 200, dismissAppUpdate(manager.paths, commit));
    }

    if (req.method === "POST" && path === "/api/app-update/apply") {
      if (currentAppUpdateJob()) {
        return json(res, 409, { error: "An agens update is already running." });
      }
      const payload = await body(req);
      const fake = typeof payload.fake === "string" ? payload.fake : undefined;
      const repoUrl = typeof payload.repo === "string" ? payload.repo : undefined;
      const ref = typeof payload.ref === "string" ? payload.ref : undefined;
      const directory = typeof payload.dir === "string" ? payload.dir : undefined;
      const job = startAppUpdate(manager.paths, {
        ...(fake ? { fake } : {}),
        ...(repoUrl ? { repoUrl } : {}),
        ...(ref ? { ref } : {}),
        ...(directory ? { directory } : {}),
        ...(payload.noInstall === true ? { noInstall: true } : {}),
        port: listeningPort(),
      });
      appUpdateJobs.set(job.id, job);
      activeAppUpdateJob = job.id;
      emit("app-update", job);
      return json(res, 202, { job });
    }

    const appUpdateJobMatch = /^\/api\/app-update\/jobs\/([^/]+)$/.exec(path);
    if (req.method === "GET" && appUpdateJobMatch?.[1]) {
      const job = appUpdateJobs.get(decodeURIComponent(appUpdateJobMatch[1]));
      if (!job) return json(res, 404, { error: "Update job not found" });
      return json(res, 200, { job });
    }

    if (req.method === "GET" && path === "/api/settings") {
      const recorded = readBootstrap();
      return json(res, 200, {
        home: agensHome(),
        recordedHome: recorded?.home ?? null,
        legacyHome: existsSync(legacyHome()) ? legacyHome() : null,
        overriddenByEnv: Boolean(process.env.AGENS_HOME?.trim()),
      });
    }

    if (req.method === "POST" && path === "/api/settings/home") {
      if (process.env.AGENS_HOME?.trim()) {
        return json(res, 409, { error: "AGENS_HOME is set in this process; unset it before changing the location here." });
      }
      const payload = await body(req);
      const target = typeof payload.path === "string" ? payload.path.trim() : "";
      if (!target) return json(res, 400, { error: "path is required" });
      if (manager.listSessions().some((session) => session.state !== "stopped" && session.state !== "error")) {
        return json(res, 409, { error: "Stop the running environments before moving the data directory." });
      }
      try {
        const result = moveHome(target, { move: payload.move !== false });
        emit("settings", result);
        return json(res, 200, { ...result, restartRequired: true });
      } catch (cause) {
        return json(res, 400, { error: cause instanceof Error ? cause.message : String(cause) });
      }
    }

    if (req.method === "GET" && path === "/api/envs") {
      return json(res, 200, {
        environments: catalog.list().map((entry) => ({
          ...catalog.card(entry.name),
          projects: listProjectStates(manager.paths, entry.name).map((state) => ({
            ...projectSummary(state),
            runs: runSummary(manager.paths, state),
          })),
        })),
      });
    }

    if (req.method === "GET" && path === "/api/mcps") {
      return json(res, 200, { mcps: catalog.mcpViews() });
    }

    const mcpSigninMatch = /^\/api\/mcps\/sign-in\/([^/]+)$/.exec(path);
    if (mcpSigninMatch?.[1] && (req.method === "GET" || req.method === "DELETE")) {
      const flowId = decodeURIComponent(mcpSigninMatch[1]);
      if (req.method === "DELETE") {
        manager.mcpOAuth.cancel(flowId);
        return json(res, 200, { cancelled: true });
      }
      const status = manager.mcpOAuth.status(flowId);
      return status ? json(res, 200, { status }) : json(res, 404, { error: "No such sign-in flow" });
    }

    const mcpActionMatch = /^\/api\/mcps\/([^/]+)\/(configure|enabled|test|sign-in)$/.exec(path);
    if (req.method === "POST" && mcpActionMatch?.[1] && mcpActionMatch[2]) {
      const name = decodeURIComponent(mcpActionMatch[1]);
      const action = mcpActionMatch[2];
      if (action === "sign-in") {
        const status = await manager.mcpOAuth.start(name);
        return json(res, 200, { status });
      }
      if (action === "test") {
        const result = await manager.testMcp(name);
        return json(res, 200, result);
      }
      const payload = await body(req);
      if (action === "enabled") {
        catalog.mcps.setEnabled(name, payload.enabled === true);
        return json(res, 200, { mcps: catalog.mcpViews() });
      }
      const values = payload.values && typeof payload.values === "object" && !Array.isArray(payload.values)
        ? Object.fromEntries(Object.entries(payload.values).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
        : {};
      catalog.mcps.setCredentials(name, values);
      return json(res, 200, { mcps: catalog.mcpViews() });
    }

    if (req.method === "GET" && path === "/api/search") {
      return json(res, 200, { environments: catalog.search(url.searchParams.get("query") ?? undefined) });
    }

    if (req.method === "POST" && path === "/api/envs/install") {
      const payload = await body(req);
      const source = String(payload.source ?? "");
      if (!source) return json(res, 400, { error: "source is required" });
      const request = {
        source,
        ...(typeof payload.name === "string" ? { name: payload.name } : {}),
        ...(payload.remote === true ? { remote: true } : {}),
        ...(typeof payload.template === "string" ? { template: payload.template } : {}),
        ...(typeof payload.ref === "string" ? { ref: payload.ref } : {}),
        ...(typeof payload.pull === "boolean" ? { pull: payload.pull } : {}),
        ...(typeof payload.prepare === "boolean" ? { prepare: payload.prepare } : {}),
      };
      const now = Date.now();
      const job: InstallJob = {
        id: randomId("install"),
        source,
        request,
        phase: "running",
        message: "Starting…",
        startedAt: now,
        updatedAt: now,
        lines: [],
      };
      const progress = (message: string) => {
        if (job.phase !== "running") return;
        job.message = message;
        job.updatedAt = Date.now();
        job.lines.push({ at: job.updatedAt, message });
        if (job.lines.length > 200) job.lines.shift();
        emit("install", job);
      };
      installJobs.set(job.id, job);
      void (async () => {
        try {
          const installed = await manager.installEnvironment({
            ...request,
            prepare: request.prepare !== false,
            onProgress: progress,
          });
          const manifest = catalog.manifest(installed.name);
          job.phase = "done";
          job.message = "Installed";
          job.updatedAt = Date.now();
          job.environment = {
            name: installed.name,
            title: manifest.metadata.title,
            version: installed.version,
            image: installed.image,
            desktop: manifest.spec.desktop.enabled,
            skills: manifest.spec.skills.length,
            workflows: (installed.workflows ?? []).length || manifest.spec.workflows.length,
          };
        } catch (cause) {
          job.phase = "error";
          job.error = cause instanceof Error ? cause.message : String(cause);
          job.message = job.error;
          job.updatedAt = Date.now();
        }
        emit("install", job);
      })();
      return json(res, 202, { job });
    }

    if (req.method === "GET" && path === "/api/installs") {
      return json(res, 200, { jobs: activeJobs() });
    }

    const installMatch = /^\/api\/install\/([^/]+)$/.exec(path);
    if (req.method === "GET" && installMatch?.[1]) {
      const job = installJobs.get(decodeURIComponent(installMatch[1]));
      if (!job) return json(res, 404, { error: "No such install job." });
      return json(res, 200, { job });
    }

    const skillMatch = /^\/api\/envs\/([^/]+)\/skill$/.exec(path);
    if (req.method === "GET" && skillMatch?.[1]) {
      const name = decodeURIComponent(skillMatch[1]);
      const skillPath = url.searchParams.get("path") ?? "";
      return json(res, 200, { path: skillPath, content: catalog.readSkill(name, skillPath) });
    }

    const envMatch = /^\/api\/envs\/([^/]+)$/.exec(path);
    if (req.method === "GET" && envMatch?.[1]) {
      const name = decodeURIComponent(envMatch[1]);
      const installed = catalog.get(name);
      if (!installed) return json(res, 404, { error: `Environment "${name}" is not installed` });
      const projectSession = manager.listSessions().find((session) => session.env === name && session.project);
      const project = projectSession ? await manager.projectStatus(projectSession.id).catch(() => null) : null;
      return json(res, 200, {
        installed,
        manifest: catalog.manifest(name),
        projects: listProjectStates(manager.paths, name).map((state) => ({
          ...projectSummary(state),
          runs: runSummary(manager.paths, state),
        })),
        ...(project ? { project: project.summary, projectContext: project.context } : {}),
      });
    }

    const envProjectLoopFilesMatch = /^\/api\/envs\/([^/]+)\/projects\/([^/]+)\/loops\/([^/]+)\/files$/.exec(path);
    if (req.method === "GET" && envProjectLoopFilesMatch?.[1] && envProjectLoopFilesMatch[2] && envProjectLoopFilesMatch[3]) {
      const name = decodeURIComponent(envProjectLoopFilesMatch[1]);
      const slug = decodeURIComponent(envProjectLoopFilesMatch[2]);
      const loopId = decodeURIComponent(envProjectLoopFilesMatch[3]);
      const state = loadProjectState(manager.paths, name, slug);
      if (!state) return json(res, 404, { error: `No staged project "${slug}" in ${name}` });
      const raw = url.searchParams.get("iteration");
      const iteration = raw === null ? undefined : Number(raw);
      if (iteration !== undefined && (!Number.isInteger(iteration) || iteration < 1)) {
        return json(res, 400, { error: "iteration must be a positive integer" });
      }
      const result = loopFiles(state, loopId, iteration);
      return json(res, result.ok ? 200 : 404, result.ok
        ? { loop: result.loop, files: result.files }
        : { error: result.error });
    }

    const envProjectReviewMatch = /^\/api\/envs\/([^/]+)\/projects\/([^/]+)\/review$/.exec(path);
    if (req.method === "POST" && envProjectReviewMatch?.[1] && envProjectReviewMatch[2]) {
      const name = decodeURIComponent(envProjectReviewMatch[1]);
      const slug = decodeURIComponent(envProjectReviewMatch[2]);
      const session = manager.listSessions().find((entry) => entry.env === name && entry.project === slug);
      if (!session) return json(res, 404, { error: `No active session for ${name} / ${slug}` });
      if (session.state === "stopped" || session.state === "error") {
        return json(res, 409, { error: `Session ${session.id} is ${session.state}; start it before reviewing.` });
      }
      const payload = await body(req);
      const requested = String(payload.action ?? "");
      const action = requested === "reject" ? "reject_answers" : requested;
      if (!["approve", "interrupt", "reject_answers", "talk"].includes(action)) {
        return json(res, 400, { error: "action must be approve, interrupt, reject, or talk" });
      }
      const result = await manager.projectAction(session.id, action, {
        ...(typeof payload.stage === "string" ? { stage: payload.stage } : {}),
        ...(typeof payload.message === "string" ? { message: payload.message } : {}),
      });
      return json(res, result.isError ? 400 : 200, result.structuredContent ?? { text: result.content.find((item) => item.type === "text")?.text ?? "" });
    }

    const envProjectOpenMatch = /^\/api\/envs\/([^/]+)\/projects\/([^/]+)\/open$/.exec(path);
    if (req.method === "POST" && envProjectOpenMatch?.[1] && envProjectOpenMatch[2]) {
      const name = decodeURIComponent(envProjectOpenMatch[1]);
      const slug = decodeURIComponent(envProjectOpenMatch[2]);
      const state = loadProjectState(manager.paths, name, slug);
      if (!state) return json(res, 404, { error: `No staged project "${slug}" in ${name}` });
      const currentDeliverables = join(state.root, "stages", state.currentStage, "deliverables");
      const target = state.deliveryPath && existsSync(state.deliveryPath)
        ? state.deliveryPath
        : existsSync(currentDeliverables)
          ? currentDeliverables
          : state.root;
      if (!existsSync(target)) return json(res, 404, { error: `Project folder does not exist: ${target}` });
      const opened = await openUrl(target);
      return opened
        ? json(res, 200, { opened: true, path: target })
        : json(res, 500, { error: `Could not open the file manager for ${target}` });
    }

    const envOpenStorageMatch = /^\/api\/envs\/([^/]+)\/open-storage$/.exec(path);
    if (req.method === "POST" && envOpenStorageMatch?.[1]) {
      const name = decodeURIComponent(envOpenStorageMatch[1]);
      const installed = catalog.get(name);
      if (!installed) return json(res, 404, { error: `Environment "${name}" is not installed` });
      const manifest = catalog.manifest(name);
      const session = manager.getSession(name);
      // A staged project's real files are in its host project folder, not in the
      // environment's Docker volume. Prefer that folder for storage access.
      let target = session?.projectRoot && existsSync(session.projectRoot)
        ? session.projectRoot
        : session?.workspaceHost
          ?? (manifest.spec.workspace.mode === "bind" ? manager.workspaceHostFor(manifest) : null);
      if (!target && manifest.spec.workspace.mode === "volume") {
        // Docker volumes live under the daemon's data root. Open the mountpoint
        // only when this user can actually read it; otherwise explain why there
        // is no host folder instead of opening an unrelated directory.
        const volume = manager.volumeNameFor(manifest);
        const inspected = await manager.docker.run(["volume", "inspect", "--format", "{{.Mountpoint}}", volume], { timeoutMs: 10_000 });
        const mountpoint = inspected.code === 0 ? inspected.stdout.trim() : "";
        if (mountpoint) {
          try {
            if (statSync(mountpoint).isDirectory()) target = mountpoint;
          } catch {
            // The daemon root is commonly root-only; keep target null.
          }
        }
      }
      if (!target) {
        return json(res, 409, {
          error: `Persistent storage for "${name}" is a Docker-managed volume and has no host-accessible folder. The files remain available inside the environment.`,
        });
      }
      try {
        mkdirSync(target, { recursive: true, mode: 0o700 });
      } catch {
        // A bind workspace may be on a read-only or unmounted host path.
      }
      const opened = await openUrl(target);
      return opened
        ? json(res, 200, { opened: true, path: target })
        : json(res, 500, { error: `Could not open the persistent storage folder for "${name}"` });
    }

    const envOpenFolderMatch = /^\/api\/envs\/([^/]+)\/open-folder$/.exec(path);
    if (req.method === "POST" && envOpenFolderMatch?.[1]) {
      const name = decodeURIComponent(envOpenFolderMatch[1]);
      const installed = catalog.get(name);
      if (!installed) return json(res, 404, { error: `Environment "${name}" is not installed` });
      const payload = await body(req);
      const folder = payload.folder;
      if (folder !== "skills" && folder !== "workflows") {
        return json(res, 400, { error: 'folder must be "skills" or "workflows"' });
      }
      const target = join(installed.directory, folder);
      if (!existsSync(target) || !statSync(target).isDirectory()) {
        return json(res, 404, { error: `No ${folder} folder for "${name}"` });
      }
      const opened = await openUrl(target);
      return opened
        ? json(res, 200, { opened: true, path: target })
        : json(res, 500, { error: `Could not open the ${folder} folder` });
    }

    const envProjectDeliverMatch = /^\/api\/envs\/([^/]+)\/project\/deliver$/.exec(path);
    if (req.method === "POST" && envProjectDeliverMatch?.[1]) {
      const name = decodeURIComponent(envProjectDeliverMatch[1]);
      const projectSession = manager.listSessions().find((session) => session.env === name && session.project);
      if (!projectSession) return json(res, 404, { error: `Environment "${name}" has no active staged project` });
      const payload = await body(req);
      const result = await manager.projectAction(projectSession.id, "deliver", {
        ...(typeof payload.destination === "string" ? { destination: payload.destination } : {}),
      });
      return json(res, result.isError ? 400 : 200, result.structuredContent ?? { text: result.content.find((item) => item.type === "text")?.text ?? "" });
    }

    const envFileMatch = /^\/api\/envs\/([^/]+)\/env$/.exec(path);
    if (envFileMatch?.[1]) {
      const name = decodeURIComponent(envFileMatch[1]);
      if (req.method === "GET") {
        try {
          return json(res, 200, catalog.envSummary(name));
        } catch (cause) {
          return json(res, 404, { error: cause instanceof Error ? cause.message : String(cause) });
        }
      }
      if (req.method === "POST") {
        const payload = await body(req);
        const content = typeof payload.content === "string" ? payload.content : "";
        if (!content.trim()) return json(res, 400, { error: "content is required" });
        try {
          const result = catalog.updateEnv(name, content, { replace: payload.replace === true });
          const running = manager.listSessions().some(
            (session) => session.env === name && !["stopped", "error", "stopping"].includes(session.state),
          );
          emit("environment", { env: name, envFile: result });
          return json(res, 200, { result, appliesOnNextStart: running });
        } catch (cause) {
          return json(res, 400, { error: cause instanceof Error ? cause.message : String(cause) });
        }
      }
    }

    const envSettingsMatch = /^\/api\/envs\/([^/]+)\/settings$/.exec(path);
    if (req.method === "POST" && envSettingsMatch?.[1]) {
      const name = decodeURIComponent(envSettingsMatch[1]);
      const payload = await body(req);
      if (typeof payload.allowRoot !== "boolean") {
        return json(res, 400, { error: "allowRoot must be true or false" });
      }
      try {
        const installed = catalog.updateSettings(name, { allowRoot: payload.allowRoot });
        emit("environment", installed);
        const activeProjects = manager.listSessions().filter(
          (session) => session.env === name && session.project && session.state !== "stopped" && session.state !== "error",
        );
        const refreshed = await Promise.allSettled(activeProjects.map((session) => manager.refreshProjectContainer(session.id)));
        return json(res, 200, {
          installed,
          projectContainers: refreshed.map((result) => result.status === "fulfilled" ? result.value : null),
        });
      } catch (cause) {
        return json(res, 404, { error: cause instanceof Error ? cause.message : String(cause) });
      }
    }

    const startMatch = /^\/api\/envs\/([^/]+)\/start$/.exec(path);
    if (req.method === "POST" && startMatch?.[1]) {
      const name = decodeURIComponent(startMatch[1]);
      const payload = await body(req);
      const started = await manager.start(name, {
        viewer: true,
        project: typeof payload.project === "string" ? payload.project : undefined,
        projectTitle: typeof payload.projectTitle === "string" ? payload.projectTitle : undefined,
        projectOptional: payload.projectOptional === true,
      });
      emit("session", started.session);
      return json(res, 200, { session: started.session, manifest: started.manifest });
    }

    const envStopMatch = /^\/api\/envs\/([^/]+)\/stop$/.exec(path);
    if (req.method === "POST" && envStopMatch?.[1]) {
      const name = decodeURIComponent(envStopMatch[1]);
      const session = await manager.stop(name, { notifyAgent: true });
      emit("session", session);
      return json(res, 200, { session });
    }

    const envRemoveMatch = /^\/api\/envs\/([^/]+)\/remove$/.exec(path);
    if (req.method === "POST" && envRemoveMatch?.[1]) {
      const name = decodeURIComponent(envRemoveMatch[1]);
      const payload = await body(req);
      const result = await manager.remove(name, {
        keepImage: payload.keepImage === true,
        deletePersistentStorage: payload.deletePersistentStorage === true,
      });
      return json(res, 200, { env: name, ...result });
    }

    if (req.method === "GET" && path === "/api/logs") {
      const installed = catalog.list().map((entry) => entry.name);
      const recorded = manager.journal.envs();
      const names = [...new Set([...installed, ...recorded.map((entry) => entry.env)])];
      return json(res, 200, {
        environments: names
          .map((name) => ({ ...manager.journal.meta(name), env: name, installed: installed.includes(name) }))
          .sort((left, right) => {
            if (left.env === "global") return 1;
            if (right.env === "global") return -1;
            return (right.lastAt ?? 0) - (left.lastAt ?? 0) || left.env.localeCompare(right.env);
          }),
      });
    }

    const logMatch = /^\/api\/logs\/([^/]+)$/.exec(path);
    if (req.method === "GET" && logMatch?.[1]) {
      const env = decodeURIComponent(logMatch[1]);
      const query: JournalQuery = {};
      if (url.searchParams.has("tail")) query.tail = numberParam(url.searchParams.get("tail"), 500);
      if (url.searchParams.has("head")) query.head = numberParam(url.searchParams.get("head"), 500);
      if (url.searchParams.has("since")) query.since = numberParam(url.searchParams.get("since"), 0);
      if (url.searchParams.has("until")) query.until = numberParam(url.searchParams.get("until"), Number.MAX_SAFE_INTEGER);
      if (url.searchParams.has("contains")) query.contains = url.searchParams.get("contains") ?? "";
      if (url.searchParams.has("kinds")) query.kinds = (url.searchParams.get("kinds") ?? "").split(",").filter(Boolean) as JournalQuery["kinds"];
      if (url.searchParams.has("actors")) query.actors = (url.searchParams.get("actors") ?? "").split(",").filter(Boolean) as JournalQuery["actors"];
      return json(res, 200, { env, events: manager.journal.read({ ...query, env }), meta: manager.journal.meta(env) });
    }

    if (req.method === "DELETE" && logMatch?.[1]) {
      const env = decodeURIComponent(logMatch[1]);
      // Only clear logs that belong to a known environment or an existing journal.
      const known = catalog.list().some((entry) => entry.name === env) || manager.journal.envs().some((entry) => entry.env === env);
      if (!known) return json(res, 404, { error: `No activity log for "${env}"` });
      const result = manager.journal.clear(env);
      return json(res, 200, { env, ...result });
    }

    if (req.method === "POST" && path === "/api/viewer/open") {
      const payload = await body(req);
      const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : "";
      if (!sessionId) return json(res, 400, { error: "sessionId is required" });
      const session = manager.getSession(sessionId);
      if (!session) return json(res, 404, { error: `No session "${sessionId}"` });
      if (!options.openViewer) {
        // Plain `agens serve` has no window to open; point at the agens UI route.
        return json(res, 200, { opened: false, url: `#/viewer/${encodeURIComponent(session.id)}` });
      }
      const opened = await options.openViewer(session.id);
      emit("viewer", { sessionId: session.id, opened });
      return json(res, 200, { opened: Boolean(opened) });
    }

    if (req.method === "GET" && path === "/api/updates") {
      return json(res, 200, { updates: catalog.list().map((entry) => entry.update).filter(Boolean) });
    }

    if (req.method === "POST" && path === "/api/updates/check") {
      const payload = await body(req);
      const checks = await checkAllUpdates(catalog, {
        deep: payload.deep === true,
        force: payload.force === true,
      });
      return json(res, 200, { updates: checks });
    }

    const envUpdateMatch = /^\/api\/envs\/([^/]+)\/(check-update|update)$/.exec(path);
    if (req.method === "POST" && envUpdateMatch?.[1] && envUpdateMatch[2]) {
      const name = decodeURIComponent(envUpdateMatch[1]);
      const action = envUpdateMatch[2];
      const payload = await body(req);
      if (!catalog.get(name)) return json(res, 404, { error: `Environment "${name}" is not installed` });
      if (action === "check-update") {
        const update = await checkUpdate(catalog, name, {
          deep: payload.deep === true,
          force: payload.force === true,
        });
        return json(res, 200, { update });
      }
      const result = await applyUpdate(catalog, manager, name, {
        force: payload.force === true,
        pull: payload.pull === true,
        recreate: payload.recreate === true,
        restart: payload.restart !== false,
      });
      emit("update", result);
      return json(res, 200, { result, environment: catalog.get(name) });
    }

    if (req.method === "GET" && path === "/api/sessions") {
      return json(res, 200, { sessions: manager.listSessions() });
    }

    const id = sessionId(path);
    if (id) {
      if (req.method === "GET" && path === `/api/sessions/${id}`) {
        const session = await manager.status(id);
        return session ? json(res, 200, { session }) : json(res, 404, { error: "No such session" });
      }
      if (req.method === "POST" && path === `/api/sessions/${id}/stop`) {
        const session = await manager.stop(id, { notifyAgent: true });
        emit("session", session);
        return json(res, 200, { session });
      }
      if (req.method === "POST" && path === `/api/sessions/${id}/control`) {
        const payload = await body(req);
        const action = String(payload.action ?? "");
        if (action === "take") {
          const session = manager.takeControl(id, typeof payload.leaseId === "string" ? payload.leaseId : undefined);
          emit("session", session);
          return json(res, 200, { session });
        }
        if (action === "release") {
          const session = manager.releaseControl(id, typeof payload.leaseId === "string" ? payload.leaseId : undefined);
          emit("session", session);
          return json(res, 200, { session });
        }
        return json(res, 400, { error: "action must be take or release" });
      }
      if (req.method === "GET" && path === `/api/sessions/${id}/viewer`) {
        const session = manager.requireSession(id);
        manager.touchUser(id);
        return json(res, 200, { url: session.viewerUrl, session });
      }
      if (req.method === "GET" && path === `/api/sessions/${id}/screenshot`) {
        manager.touchUser(id);
        const shot = await manager.screenshot(id);
        if (!shot) return json(res, 409, { error: "No desktop screenshot capability" });
        return json(res, 200, shot);
      }
      if (req.method === "GET" && path === `/api/sessions/${id}/logs`) {
        const tail = Number(url.searchParams.get("tail") ?? "200");
        const logs = await manager.logs(id, Number.isFinite(tail) ? Math.min(Math.max(tail, 1), 2000) : 200);
        return text(res, 200, logs);
      }
      if (req.method === "GET" && path === `/api/sessions/${id}/stats`) {
        return json(res, 200, { stats: await manager.stats(id) });
      }
      if (req.method === "GET" && path === `/api/sessions/${id}/frames`) {
        const frameSession = manager.getSession(id);
        if (!frameSession) return json(res, 404, { error: "No such session" });
        let frameManifest;
        try {
          frameManifest = catalog.manifest(frameSession.env);
        } catch (cause) {
          return json(res, 404, { error: cause instanceof Error ? cause.message : String(cause) });
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        res.flushHeaders?.();
        let closed = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        req.on("close", () => { closed = true; if (timer) clearTimeout(timer); });
        const tick = async () => {
          if (closed) return;
          let frame: { mimeType: string; data: string } | null = null;
          try {
            frame = await manager.screenshotSession(frameSession, frameManifest);
            if (frame) {
              manager.touchUser(id);
              res.write(`data: ${JSON.stringify({ ...frame, at: Date.now() })}\n\n`);
            } else {
              res.write(`event: unavailable\ndata: {}\n\n`);
            }
          } catch (cause) {
            if (!closed) {
              res.write(`event: unavailable\ndata: ${JSON.stringify({ error: cause instanceof Error ? cause.message : String(cause) })}\n\n`);
            }
          }
          if (!closed) timer = setTimeout(() => void tick(), 700);
        };
        void tick();
        return;
      }
      if (req.method === "POST" && path === `/api/sessions/${id}/collaborate`) {
        const payload = await body(req);
        const leaseId = typeof payload.leaseId === "string" ? payload.leaseId : undefined;
        const session = payload.active === true
          ? manager.startCollaboration(id, leaseId)
          : manager.endCollaboration(id, leaseId);
        emit("session", session);
        return json(res, 200, { session });
      }
      if (req.method === "POST" && path === `/api/sessions/${id}/share-activity`) {
        const payload = await body(req);
        const session = manager.setActivitySharing(id, payload.share === true);
        emit("session", session);
        return json(res, 200, { session });
      }
      if (req.method === "POST" && path === `/api/sessions/${id}/terminal`) {
        const payload = await body(req);
        const cols = typeof payload.cols === "number" ? payload.cols : 120;
        const rows = typeof payload.rows === "number" ? payload.rows : 32;
        const terminal = await manager.terminals.open(id, cols, rows);
        const session = manager.getSession(id);
        if (session) {
          manager.journal.record({
            env: session.env,
            kind: "terminal.open",
            actor: "user",
            summary: `Opened an SSH terminal for ${session.env} (${cols}x${rows})`,
            detail: { terminalId: terminal.id, cols, rows },
            session: session.id,
            agent: session.agentName ?? undefined,
          });
        }
        return json(res, 201, { terminal });
      }
      if (req.method === "POST" && path === `/api/sessions/${id}/input`) {
        const payload = await body(req);
        const result = await manager.input(id, payload as unknown as InputAction);
        return json(res, 200, result);
      }
      if (req.method === "GET" && path === `/api/sessions/${id}/tools`) {
        const tools = await manager.tools(id);
        return json(res, 200, tools);
      }
      if (req.method === "POST" && path === `/api/sessions/${id}/call`) {
        const payload = await body(req);
        const tool = String(payload.tool ?? "");
        const callArgs = payload.arguments && typeof payload.arguments === "object" && !Array.isArray(payload.arguments)
          ? payload.arguments as Record<string, unknown>
          : {};
        const result = await manager.call(id, tool, callArgs);
        return json(res, 200, result);
      }
    }

    const terminalEventsMatch = /^\/api\/terminals\/([^/]+)\/events$/.exec(path);
    if (req.method === "GET" && terminalEventsMatch?.[1]) {
      const terminalId = decodeURIComponent(terminalEventsMatch[1]);
      if (!manager.terminals.info(terminalId)) return json(res, 404, { error: "No such terminal" });
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.flushHeaders?.();
      let attached = true;
      const detach = manager.terminals.attach(terminalId, {
        onData: (chunk) => {
          if (attached) res.write(`data: ${JSON.stringify({ data: chunk.toString("base64") })}\n\n`);
        },
        onClose: () => {
          if (!attached) return;
          attached = false;
          res.write("event: closed\ndata: {}\n\n");
          res.end();
        },
      });
      if (!detach) {
        attached = false;
        res.end();
        return;
      }
      const keepalive = setInterval(() => {
        if (attached) res.write(": keepalive\n\n");
      }, 15_000);
      keepalive.unref?.();
      req.on("close", () => {
        attached = false;
        clearInterval(keepalive);
        detach();
      });
      return;
    }

    const terminalInputMatch = /^\/api\/terminals\/([^/]+)\/input$/.exec(path);
    if (req.method === "POST" && terminalInputMatch?.[1]) {
      const terminalId = decodeURIComponent(terminalInputMatch[1]);
      const payload = await body(req);
      const data = typeof payload.data === "string" ? Buffer.from(payload.data, "base64") : Buffer.alloc(0);
      if (!manager.terminals.input(terminalId, data)) return json(res, 404, { error: "No such terminal" });
      return json(res, 200, { ok: true });
    }

    const terminalResizeMatch = /^\/api\/terminals\/([^/]+)\/resize$/.exec(path);
    if (req.method === "POST" && terminalResizeMatch?.[1]) {
      const terminalId = decodeURIComponent(terminalResizeMatch[1]);
      const payload = await body(req);
      const cols = Number(payload.cols);
      const rows = Number(payload.rows);
      if (!Number.isFinite(cols) || !Number.isFinite(rows)) return json(res, 400, { error: "cols and rows are required" });
      if (!manager.terminals.resize(terminalId, cols, rows)) return json(res, 404, { error: "No such terminal" });
      return json(res, 200, { ok: true });
    }

    const terminalMatch = /^\/api\/terminals\/([^/]+)$/.exec(path);
    if (req.method === "DELETE" && terminalMatch?.[1]) {
      const terminalId = decodeURIComponent(terminalMatch[1]);
      const info = manager.terminals.info(terminalId);
      const session = info ? manager.getSession(info.sessionId) : undefined;
      manager.terminals.close(terminalId);
      if (session) {
        manager.journal.record({
          env: session.env,
          kind: "terminal.close",
          actor: "user",
          summary: `Closed the SSH terminal for ${session.env}`,
          detail: { terminalId },
          session: session.id,
          agent: session.agentName ?? undefined,
        });
      }
      return json(res, 200, { closed: true });
    }

    if (req.method === "GET" && path === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ version, at: Date.now() })}\n\n`);
      const onEvent = (payload: unknown) => {
        res.write(`event: update\ndata: ${JSON.stringify(payload)}\n\n`);
      };
      events.on("event", onEvent);
      const keepalive = setInterval(() => res.write(": keepalive\n\n"), 15_000);
      keepalive.unref?.();
      req.on("close", () => {
        clearInterval(keepalive);
        events.off("event", onEvent);
      });
      return;
    }

    if (req.method === "GET" && path === "/") {
      return text(res, 200, html(version, manager, catalog), "text/html; charset=utf-8");
    }

    return json(res, 404, { error: `No route: ${req.method} ${path}` });
  };

  const server = createServer((req, res) => {
    void handle(req, res).catch((cause) => {
      const status = typeof (cause as { status?: unknown }).status === "number" ? (cause as { status: number }).status : 500;
      json(res, status, { error: cause instanceof Error ? cause.message : String(cause) });
    });
  });
  // Updating an environment can clone a repository and rebuild an image.
  server.requestTimeout = 30 * 60_000;
  let sweep: { cancel: () => void } | null = null;

  return {
    server,
    events,
    async listen(): Promise<{ host: string; port: number }> {
      const host = options.host ?? "127.0.0.1";
      const port = options.port ?? 0;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => resolve());
      });
      if (options.updateSweep !== false) {
        sweep = startUpdateSweep(catalog, {
          log: (line) => {
            process.stderr.write(`${line}\n`);
            emit("update-check", { line });
          },
        });
      }
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Could not determine API server address");
      return { host, port: address.port };
    },
    async close(): Promise<void> {
      sweep?.cancel();
      sweep = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function html(version: string, manager: SessionManager, catalog: Catalog): string {
  const sessions = manager.listSessions();
  const envs = catalog.list();
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>agens</title>
<style>
  :root { color-scheme: dark; font-family: ui-sans-serif, system-ui, sans-serif; }
  body { margin: 0; background: #0b0d10; color: #e7eaf0; }
  main { max-width: 980px; margin: 0 auto; padding: 40px 24px; }
  h1 { font-size: 28px; margin: 0 0 4px; }
  p { color: #98a2b3; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; margin-top: 24px; }
  .card { background: #14181e; border: 1px solid #222932; border-radius: 12px; padding: 16px; }
  .card h3 { margin: 0 0 6px; font-size: 15px; }
  .card small { color: #98a2b3; }
  code { background: #1b2129; padding: 2px 6px; border-radius: 5px; }
  .row { display: flex; justify-content: space-between; gap: 12px; align-items: center; }
</style></head>
<body><main>
  <h1>agens</h1>
  <p>Environment broker · v${version} · ${platformLabel()}</p>
  <p>Agents connect with <code>agens mcp</code>. The desktop app is started with <code>npm run ui</code>; the JSON API is under <code>/api</code>.</p>
  <div class="grid">
    ${envs.length ? envs.map((entry) => {
      const card = catalog.card(entry.name);
      return `<div class="card"><div class="row"><h3>${escapeHtml(card.title)}</h3><small>${card.installed ? "installed" : "marketplace"}</small></div>
      <small>${escapeHtml(card.name)} · ${escapeHtml(card.image)}</small>
      <p>${escapeHtml(card.useFor || card.description)}</p></div>`;
    }).join("") : "<div class='card'><h3>No environments installed</h3><p>Run <code>agens install &lt;path-or-image&gt;</code>.</p></div>"}
  </div>
  <h2 style="margin-top:32px">Sessions</h2>
  <div class="grid">
    ${sessions.length ? sessions.map((session) => `<div class="card"><div class="row"><h3>${escapeHtml(session.env)}</h3><small>${escapeHtml(session.state)}</small></div>
      <small>${escapeHtml(session.id)}</small>
      ${session.viewerUrl ? `<p><a href="${escapeHtml(session.viewerUrl)}" target="_blank" rel="noreferrer">Open live desktop</a></p>` : ""}
    </div>`).join("") : "<div class='card'><h3>No sessions</h3><p>Start one with <code>agens start &lt;env&gt;</code>.</p></div>"}
  </div>
</main></body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}
