import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import type { Catalog } from "../catalog.js";
import type { JournalKind } from "../journal.js";
import type { SessionManager } from "../runtime/session.js";
import { skillHeader } from "../skills.js";
import { disclosureEnvBlock } from "../env-file.js";
import { referencesBlock } from "../references.js";
import { cloudGpuSummary } from "../manifest.js";
import { agentScripts, scriptsBlock } from "../template-scripts.js";
import { readWorkflowFile, workflowFileHeaders, workflowMainText } from "../workflows.js";
import type { EnvironmentCard, Manifest, ToolDefinition, ToolResult } from "../types.js";
import type { CloudInstance } from "../cloud/client.js";
import { CloudRuntime } from "../cloud/runtime.js";
import { truncate } from "../util/text.js";
import { agentManifest, agentSession, agentSkills, agentWorkflowsRefs, findSkill, findWorkflow, hostPath as toHostPath, skillName, workflowName } from "./agent-surface.js";
import { errorFrame, readFrames, resultFrame, writeFrame, type JsonRpcId, type JsonRpcRequest } from "./protocol.js";

export const SERVER_NAME = "agens";
export const SERVER_VERSION = "0.1.0-alpha.1";

const text = (value: string): ToolResult => ({ content: [{ type: "text", text: value }] });
const error = (value: string): ToolResult => ({ content: [{ type: "text", text: value }], isError: true });

/** A marketplace card as an agent may see it: capabilities by name, never paths. */
function publicCard(card: EnvironmentCard): EnvironmentCard {
  return {
    ...card,
    skills: (card.skills ?? []).map(skillName),
    workflows: (card.workflows ?? []).map(workflowName),
  };
}

export const AGENS_TOOLS: ToolDefinition[] = [
  {
    name: "envs_list",
    description: "List execution environments known to agens, with a short description of what each is good for. Call this first when a task may need a specialised computer, desktop, toolchain, or workflow.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional text to filter by name, tag, tool, or use case." },
        installedOnly: { type: "boolean", description: "Only list environments already installed locally." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "envs_search",
    description: "Search the marketplace registry for environments. Use envs_list for locally installed environments.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "envs_inspect",
    description: "Show the full manifest of an environment: desktop, image, resources, tools, MCP servers, skills, workflows, scripts, and permissions. Call before envs_start. If the workflows include staged lifecycle stages, the environment is staged and envs_start requires a project name.",
    inputSchema: {
      type: "object",
      properties: { env: { type: "string", description: "Environment name." } },
      required: ["env"],
      additionalProperties: false,
    },
  },
  {
    name: "envs_start",
    description:
      "Start (or reuse) an environment and hand it to this conversation. Returns a sessionId, viewer URL, workspace, tools, skills, template scripts, and—for staged environments—the active project stage and workflow. The first call also creates or wakes the container. For a staged environment, project is required on the first call; there is no implicit default project. Call envs_inspect first to see whether the environment is staged.",
    inputSchema: {
      type: "object",
      properties: {
        env: { type: "string", description: "Environment name." },
        task: { type: "string", description: "Short description of what you will do, recorded in the session." },
        project: {
          type: "string",
          description: "Required for staged environments: the project name. agens creates the project folder and stage scaffold from the workflow-main file.",
        },
        projectTitle: { type: "string", description: "Optional human-readable project title. Defaults to the project slug." },
      },
      required: ["env"],
      additionalProperties: false,
    },
  },
  {
    name: "envs_status",
    description: "Show the state of one session, or list all sessions. Use it after a failure or before reconnecting.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        env: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "envs_tools",
    description: "List the tools available inside the active environment. The result is namespaced: cua.* for desktop control, shell.* for commands and files, mcp.<server>.* for the environment's own MCP tools. File operations are shell.read_file, shell.write_file, shell.edit_file, shell.glob, and shell.grep; there is no envs_read_file.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" } },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "envs_help",
    description: "Return the agens agent contract: staged project and stage tools, review rules, recorded runs, shell quoting and limits, the GPU lifecycle, and the correct way to call tools. Use this instead of guessing an envs_* help tool.",
    inputSchema: {
      type: "object",
      properties: { topic: { type: "string", description: "Optional topic: stages, review, runs, shell, project, or gpu." } },
      additionalProperties: false,
    },
  },
  {
    name: "envs_call",
    description: "Invoke a tool inside the active environment. Use envs_tools first to see the exact tool names and schemas. Pass the underlying tool arguments under arguments (or the input alias), never under args. For shell.exec, command belongs inside that arguments object. When building arguments inside a Code Mode JS template literal, escape backticks and `${`; raw backticks terminate the script. Prefer shell.write_file for long scripts instead of embedding them in a template literal.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        tool: { type: "string", description: "Namespaced tool name, for example cua.click, shell.exec, or mcp.blender.render." },
        arguments: { type: "object", description: "Tool arguments matching the schema returned by envs_tools." },
        input: { type: "object", description: "Alias for arguments, accepted for clients that habitually use input." },
      },
      required: ["sessionId", "tool"],
      additionalProperties: false,
    },
  },
  {
    name: "envs_screenshot",
    description: "Capture the active desktop and return it as an image. Shorthand for envs_call with cua.screenshot.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" } },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "envs_skills",
    description: "List the skills that belong to an environment, by name. Their headers are shown at connect time; read a full skill only when a task needs it.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        env: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "envs_skill_read",
    description: "Read a skill by the name returned from envs_skills. The key is name; pass sessionId for an active session or env before it starts. The full text is returned in structuredContent.text; there is no filesystem path to use.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        env: { type: "string" },
        name: { type: "string", description: "Skill name from envs_skills." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "envs_workflows",
    description: "List the workflow bundles installed in an environment, by name. The main workflow is loaded when the environment connects; read secondary workflow files only when a task needs them.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        env: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "envs_workflow_read",
    description: "Read a workflow file by workflow name and optional file. The key is workflow, not name. For a staged project, the active stage workflow is served by project.status and the mounted current-stage files under /workspace/workflows; use shell.read_file for those instead. The full text is returned in structuredContent.text.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        env: { type: "string" },
        workflow: { type: "string", description: "Workflow name from envs_workflows." },
        file: { type: "string", description: "Optional file name from envs_workflows, relative to the workflow." },
      },
      required: ["workflow"],
      additionalProperties: false,
    },
  },
  {
    name: "envs_copy",
    description: "Copy a file or folder between the host and the environment workspace. direction=import copies from the host into the workspace; direction=export copies from the workspace to the host. Both are real copies, never links, so later edits do not affect the other side. Disabled for staged projects: use project.deliver for the final pack or the project host folder for review artifacts. Every copy is recorded in the activity journal.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        env: { type: "string" },
        direction: { type: "string", enum: ["import", "export"] },
        source: { type: "string", description: "import: a host path (absolute or ~). export: a path inside the workspace." },
        target: { type: "string", description: "import: a path inside the workspace. export: a host path (absolute or ~)." },
        overwrite: { type: "boolean", description: "Replace an existing target. Default false." },
      },
      required: ["direction", "source", "target"],
      additionalProperties: false,
    },
  },
  {
    name: "envs_attach",
    description: "Reconnect to an environment's existing session after the agent disconnected. Starts it again if it was stopped. For staged environments, pass project when the session is not already bound; envs_inspect shows whether the environment is staged.",
    inputSchema: {
      type: "object",
      properties: {
        env: { type: "string" },
        project: { type: "string", description: "Project name for a staged environment." },
      },
      required: ["env"],
      additionalProperties: false,
    },
  },
  {
    name: "envs_stop",
    description: "Stop the environment. Persistent workspace storage is always kept; use envs_remove with deletePersistentStorage to remove it. The agent should call this when its work is done.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        keepVolume: { type: "boolean", description: "Deprecated and ignored; stopping always keeps persistent storage." },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "envs_logs",
    description: "Read the last container logs for an environment. Useful when a tool or desktop fails to start.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        tail: { type: "number", minimum: 1, maximum: 2000 },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "envs_install",
    description: "Install an environment from a local directory, .agens template, archive, Docker image, registry name, or GitHub repository. For GitHub, set remote: true and optionally template/ref.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string" },
        name: { type: "string" },
        remote: { type: "boolean", description: "Clone source as a GitHub repository before installing." },
        template: { type: "string", description: "Exact .agens template name or relative path inside the repository or directory." },
        ref: { type: "string", description: "Git branch, tag, or commit for a remote repository." },
        pull: { type: "boolean", description: "Check/pull the image during install. Default true; set false only for a known local image." },
        prepare: { type: "boolean", description: "Create the stopped container during install so start is fast. Default true." },
      },
      required: ["source"],
      additionalProperties: false,
    },
  },
  {
    name: "envs_remove",
    description: "Remove an installed environment. Stops its container first. Persistent workspace storage is kept by default; set deletePersistentStorage to remove it.",
    inputSchema: {
      type: "object",
      properties: {
        env: { type: "string" },
        keepImage: { type: "boolean" },
        deletePersistentStorage: { type: "boolean" },
        keepVolume: { type: "boolean", description: "Deprecated. Persistent storage is kept by default." },
      },
      required: ["env"],
      additionalProperties: false,
    },
  },
  {
    name: "agens_inbox",
    description:
      "Read or acknowledge agens notifications for an environment session: GPU idle warnings, job completion, budget warnings, provider failures, and reconciliation results. Notifications are also prepended to every other tool result, so this is mainly for explicit reads and acknowledgements.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Environment session. Optional when one session is attached." },
        action: { type: "string", enum: ["read", "ack", "clear"], description: "Default read." },
        ids: { type: "array", items: { type: "string" }, description: "Acknowledge only these notice ids." },
        unreadOnly: { type: "boolean", description: "Read only unread notices. Default true." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "send_quickandshort_message",
    description:
      "Send a short message to the person using agens. It appears immediately in the notification bell and as a top-right popup on whatever screen they are viewing. USE ONLY WHILE A PERSON IS COLLABORATING on an environment (see the collaboration notice in envs_status); they are working in the environment alongside you and this is how you tell them anything important. Outside collaboration the call does nothing and returns an error.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "The collaborating session. Optional when only one session is collaborating." },
        message: { type: "string", description: "A short message to show the person. Keep it concise." },
      },
      required: ["message"],
      additionalProperties: false,
    },
  },
];

function gpuAvailabilityLine(manifest: Manifest): string {
  const gpu = manifest.spec.cloudGpu;
  if (!gpu?.enabled) return "";
  return `GPU Available: ${cloudGpuSummary(manifest)}. Use the gpu.* tools to provision and run remote jobs. The GPU is not provisioned until gpu.provision is called.`;
}

function pendingNoticeText(manager: SessionManager, sessionId: string): string {
  const notices = manager.listNotices(sessionId, { unreadOnly: true });
  if (!notices.length) return "";
  return `Pending notifications:\n${notices.map((notice) => `  [${notice.level}] ${notice.text}`).join("\n")}`;
}

function describeCall(name: string): string {
  switch (name) {
    case "envs_copy": return "copied files for";
    case "envs_skills": return "listed the skills of";
    case "envs_skill_read": return "read a skill file of";
    case "envs_workflows": return "listed the workflows of";
    case "envs_workflow_read": return "read a workflow file of";
    case "envs_attach": return "attached to";
    case "envs_tools": return "listed the tools of";
    case "envs_logs": return "read the container logs of";
    case "envs_install": return "installed an environment for";
    case "envs_remove": return "removed";
    case "envs_start": return "started";
    case "envs_stop": return "stopped";
    default: return `called ${name} on`;
  }
}

function activeCollaborationSessions(manager: SessionManager): ReturnType<SessionManager["listSessions"]> {
  return manager.listSessions().filter((session) => session.collaboration?.active === true);
}

export interface AgensMcpOptions {
  manager: SessionManager;
  catalog?: Catalog;
  version?: string;
  /** Cloud sessions, when the user is signed in. */
  cloud?: CloudRuntime;
  /** Called when a session is used, so the process can detach it on exit. */
  onSessionUsed?: (sessionId: string) => void;
  /** Best-effort MCP notification frame. Tool-result delivery remains guaranteed. */
  notify?: (method: string, params: unknown) => void;
}

export function createAgensMcpServer(options: AgensMcpOptions) {
  const manager = options.manager;
  const catalog = options.catalog ?? manager.catalog;
  const cloud = options.cloud;
  const usedSessions = new Set<string>();
  const cloudInstanceId = (value: unknown): string | null => {
    if (typeof value !== "string" || !value.startsWith("cloud:")) return null;
    return value.slice("cloud:".length) || null;
  };
  const cloudSession = (id: string, instance: CloudInstance) => ({
    id: `cloud:${id}`,
    env: `cloud:${id}`,
    state: instance.state,
    viewer: false,
    createdAt: instance.createdAt,
    updatedAt: instance.updatedAt ?? instance.createdAt,
    agentName: clientName,
  });
  let clientName = "Agent";
  let clientVersion = "";
  let clientCapabilities: { logging?: boolean; resources?: { subscribe?: boolean } } = {};
  const connectedEnvs = new Set<string>();

  manager.onNotice((sessionId, notice) => {
    if (!options.notify) return;
    if (clientCapabilities.logging) {
      options.notify("notifications/message", {
        level: notice.level === "critical" ? "error" : notice.level,
        logger: "agens",
        data: { sessionId, id: notice.id, kind: notice.kind, text: notice.text, at: notice.at },
      });
    }
    if (clientCapabilities.resources?.subscribe) {
      options.notify("notifications/resources/updated", { uri: `agens://inbox/${sessionId}` });
    }
  });

  /** Environment an agent call belongs to, so activity lands in the right file. */
  let lastEnv: string | undefined;
  const envOf = (args: Record<string, unknown>): string | undefined => {
    const ref = typeof args.sessionId === "string" && args.sessionId.trim() ? args.sessionId.trim() : typeof args.env === "string" ? args.env.trim() : "";
    if (ref && ref.startsWith("cloud:")) {
      lastEnv = ref;
      return ref;
    }
    if (ref) {
      const session = manager.getSession(ref);
      if (session) {
        lastEnv = session.env;
        return session.env;
      }
      if (catalog.get(ref)) {
        lastEnv = ref;
        return ref;
      }
    }
    // Tools without an environment argument belong to the session this agent last used.
    return lastEnv ?? [...usedSessions].reverse().map((id) => manager.getSession(id)?.env).find(Boolean);
  };

  const jot = (env: string, kind: JournalKind, summary: string, detail?: unknown) => {
    try {
      manager.journal.record({ env, kind, actor: "agent", summary, detail, agent: clientName });
    } catch {
      // Activity logging must never break the agent's tool call.
    }
  };

  const kindFor = (name: string): JournalKind | undefined => {
    switch (name) {
      case "envs_skill_read": return "skill.read";
      case "envs_copy": return "file.copy";
      case "envs_skills": return "skill.list";
      case "envs_workflow_read": return "workflow.read";
      case "envs_workflows": return "workflow.list";
      case "envs_attach": return "agent.attach";
      case "envs_tools": return "tool.list";
      case "envs_logs": return "tool.call";
      case "envs_install": return "env.install";
      case "envs_remove": return "env.remove";
      case "envs_start": return "session.start";
      case "envs_stop": return "session.stop";
      default: return undefined;
    }
  };

  /** One activity line per agent call, with the payload kept for the detail view. */
  const recordCall = (name: string, args: Record<string, unknown>, result: ToolResult, ms: number): void => {
    const env = envOf(args);
    if (!env) return;
    if (!connectedEnvs.has(env)) {
      connectedEnvs.add(env);
      jot(env, "agent.connect", `${clientName} connected to agens${clientVersion ? ` (${clientVersion})` : ""}`, {
        client: clientName,
        version: clientVersion || undefined,
      });
    }
    const text = result.content.find((item) => item.type === "text")?.text ?? "";
    if (result.isError) {
      jot(env, "tool.error", `${name} failed: ${truncate(text, 160)}`, { tool: name, arguments: args, ms, error: truncate(text, 4_000) });
      return;
    }
    // envs_call and envs_screenshot already record the underlying tool call.
    if (name === "envs_call" || name === "envs_status" || name === "envs_list" || name === "envs_search" || name === "envs_inspect") return;
    const kind = kindFor(name) ?? "tool.call";
    const label = typeof args.path === "string" ? ` ${args.path}` : typeof args.env === "string" && name !== "envs_start" ? ` ${args.env}` : "";
    jot(env, kind, `${clientName} ${describeCall(name)}${label} (${ms}ms)`, {
      tool: name,
      arguments: args,
      ms,
      response: truncate(text, 4_000),
      bytes: Buffer.byteLength(text),
    });
  };

  const markUsed = (sessionId: string) => {
    usedSessions.add(sessionId);
    options.onSessionUsed?.(sessionId);
  };

  const handleTool = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
    switch (name) {
      case "agens_inbox": {
        const requested = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
        const session = requested
          ? manager.getSession(requested)
          : [...usedSessions].reverse().map((id) => manager.getSession(id)).find(Boolean);
        if (!session) return error("No environment session is attached. Pass sessionId or call envs_start first.");
        const action = String(args.action ?? "read").toLowerCase();
        const ids = Array.isArray(args.ids) ? args.ids.filter((id): id is string => typeof id === "string") : undefined;
        if (action === "ack" || action === "clear") {
          const count = manager.ackNotices(session.id, action === "clear" ? undefined : ids);
          return {
            content: [{ type: "text", text: `Acknowledged ${count} notification(s).` }],
            structuredContent: { sessionId: session.id, acknowledged: count, notices: manager.listNotices(session.id, { unreadOnly: true }) },
          };
        }
        const notices = manager.listNotices(session.id, { unreadOnly: args.unreadOnly !== false });
        return {
          content: [{
            type: "text",
            text: notices.length
              ? notices.map((notice) => `[${notice.level}] ${notice.kind}: ${notice.text}`).join("\n")
              : "No pending notifications.",
          }],
          structuredContent: { sessionId: session.id, notices },
        };
      }
      case "send_quickandshort_message": {
        const text = String(args.message ?? "").trim();
        if (!text) return error("A message is required.");
        const active = activeCollaborationSessions(manager);
        if (!active.length) {
          return error("Collaboration is not active, so the message was not sent. Call send_quickandshort_message only while a person is collaborating on an environment.");
        }
        const requested = typeof args.sessionId === "string" ? args.sessionId : "";
        const session = requested
          ? active.find((entry) => entry.id === requested || entry.env === requested)
          : [...active].sort((left, right) => right.updatedAt - left.updatedAt)[0];
        if (!session) return error("No collaborating session matches that sessionId.");
        const message = manager.sendAgentMessage(session.id, text);
        return {
          content: [{ type: "text", text: `Message shown to the person in agens: ${message.text}` }],
          structuredContent: { message },
        };
      }
      case "envs_list": {
        const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
        const installedOnly = args.installedOnly === true;
        const installed = catalog.list().map((entry) => catalog.card(entry.name));
        const registry = installedOnly ? [] : catalog.search(query || undefined).filter((card) => !installed.some((item) => item.name === card.name));
        let all = [...installed, ...registry];
        if (query) {
          all = all.filter((card) => [card.name, card.title, card.description, card.useFor, ...card.tags].join(" ").toLowerCase().includes(query));
        }
        let cloudInstances: CloudInstance[] = [];
        if (cloud) {
          try { cloudInstances = await cloud.list(); } catch { cloudInstances = []; }
        }
        const localText = all.length
          ? all.map((card) => [
              `${card.name} — ${card.title}${card.installed ? " (installed)" : " (marketplace)"}`,
              `  ${card.useFor || card.description}`,
              `  image: ${card.image}; desktop: ${card.desktop ? "yes" : "no"}; resources: ${card.resources.cpus} CPU / ${card.resources.memory}${card.gpu?.enabled ? `; GPU: ${card.gpu.summary}` : ""}`,
              `  tools: ${card.tools.join(", ")}`,
            ].join("\n")).join("\n\n")
          : "No local environments. Use envs_install to add one, or envs_search to look at the registry.";
        const cloudText = cloudInstances.length
          ? "\n\nCloud instances:\n" + cloudInstances
              .map((instance) => `  cloud:${instance.id} — ${instance.env ?? "instance"} (${instance.state}, ${instance.class}, ${instance.region})`)
              .join("\n")
          : "";
        return {
          content: [{ type: "text", text: localText + cloudText }],
          structuredContent: { environments: all.map(publicCard), cloud: cloudInstances },
        };
      }
      case "envs_search": {
        const query = typeof args.query === "string" ? args.query : undefined;
        const results = catalog.search(query);
        return {
          content: [{ type: "text", text: results.length ? results.map((card) => `${card.name} — ${card.title}: ${card.useFor || card.description}`).join("\n") : "No registry environments matched." }],
          structuredContent: { environments: results.map(publicCard) },
        };
      }
      case "envs_inspect": {
        const env = String(args.env ?? "");
        const inspectCloud = cloudInstanceId(env);
        if (cloud && inspectCloud) {
          const instance = await cloud.instance(inspectCloud);
          return { content: [{ type: "text", text: JSON.stringify(instance, null, 2) }], structuredContent: { instance, cloud: true } };
        }
        const installed = catalog.get(env);
        if (installed) {
          const allowRoot = installed.settings?.allowRoot === true;
          const view = { ...agentManifest(catalog.manifest(env), installed.workflows), allowRoot };
          return {
            content: [{ type: "text", text: JSON.stringify(view, null, 2) }],
            structuredContent: { environment: view, installed: true, allowRoot },
          };
        }
        const registryManifest = catalog.registryManifest(env);
        if (registryManifest) {
          const view = agentManifest(registryManifest);
          return {
            content: [{ type: "text", text: JSON.stringify(view, null, 2) }],
            structuredContent: { environment: view, installed: false },
          };
        }
        const registry = catalog.search(env).find((card) => card.name === env);
        if (!registry) return error(`No environment "${env}" is installed or in the registry.`);
        return {
          content: [{ type: "text", text: `Marketplace environment ${registry.name}: ${registry.description}\nInstall it with envs_install({ source: "${registry.name}" }).` }],
          structuredContent: { environment: registry, installed: false },
        };
      }
      case "envs_start": {
        const env = String(args.env ?? "");
        const startCloud = cloudInstanceId(env);
        if (cloud && startCloud) {
          const ensured = await cloud.ensure(startCloud);
          const [skills, workflows] = await Promise.all([
            cloud.skills(startCloud).catch(() => ({ skills: [] })),
            cloud.workflows(startCloud).catch(() => ({ workflows: [] })),
          ]);
          const lines = [
            `Cloud instance ${startCloud} is ${ensured.instance.state}.`,
            `sessionId: cloud:${startCloud}`,
            "",
            "Skills (read with envs_skill_read by name; the content comes through agens):",
            ...skills.skills.map((skill) => `  - ${skill.name} — ${skill.title}`),
            "",
            "Workflows (read with envs_workflow_read by name):",
            ...workflows.workflows.map((workflow) => `  - ${workflow.name}${workflow.files?.length ? ` (${workflow.files.join(", ")})` : ""}`),
            "",
            "Next: call envs_tools({ sessionId }) then envs_call, exactly as for a local environment.",
          ];
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: {
              session: cloudSession(startCloud, ensured.instance),
              environment: { name: env, cloud: true, skills: skills.skills, workflows: workflows.workflows },
            },
          };
        }
        if (!catalog.get(env) && catalog.registryManifest(env)) await catalog.install(env);
        const started = await manager.start(env, {
          viewer: true,
          agentName: clientName,
          project: typeof args.project === "string" ? args.project : undefined,
          projectTitle: typeof args.projectTitle === "string" ? args.projectTitle : undefined,
        });
        markUsed(started.session.id);
        const project = started.session.project
          ? await manager.projectStatus(started.session.id).catch(() => null)
          : null;
        const resources = await manager.stats(started.session.id).catch(() => null);
        const manifest = started.manifest;
        const installed = catalog.get(manifest.metadata.name);
        const envDir = installed?.directory ?? "";
        const skills = agentSkills(
          manifest,
          envDir
            ? (skill) => {
                const header = skillHeader(envDir, skill);
                return { title: header.title, ...(header.description ? { description: header.description } : {}) };
              }
            : (skill) => ({ title: skill.title ?? skillName(skill.path), ...(skill.description ? { description: skill.description } : {}) }),
        );
        const workflowRefs = installed?.workflows ?? [];
        const workflowText = workflowRefs
          .map((workflow) => {
            const body = envDir ? workflowMainText(envDir, workflow) : "";
            return body ? `### ${workflow.title ?? workflow.name}\n${body}` : "";
          })
          .filter(Boolean)
          .join("\n\n")
          .slice(0, 24_000);
        const workflowList = agentWorkflowsRefs(manifest, workflowRefs);
        const linkedMcp = installed?.mcp ?? [];
        const readyMcp = linkedMcp.filter((name) => {
          const server = catalog.mcps.get(name);
          return Boolean(server && server.enabled && catalog.mcps.isConfigured(name));
        });
        const instructions = [
          `Environment "${manifest.metadata.title}" is ready.`,
          `sessionId: ${started.session.id}`,
          `workspace: ${manifest.spec.workspace.path}`,
          started.session.viewerUrl ? "viewer: available" : "viewer: unavailable (use envs_screenshot)",
          resources ? `resources: cpu ${resources.cpu}, memory ${resources.memory}` : "",
          gpuAvailabilityLine(manifest),
          "Before a long training or render, call shell.resources to check CPU throttling, load, and disk.",
          !project ? disclosureEnvBlock(manifest) : "",
          !project ? referencesBlock(manifest.spec.references) : "",
          !project ? scriptsBlock(agentScripts(manifest.spec.scripts, manifest.spec.workspace.path)) : "",
          "",
          "Read the relevant skills before acting. These headers are not the full instructions:",
          skills.length
            ? skills.slice(0, 40).map((skill) => `  - ${skill.name} — ${skill.title}${skill.description ? `: ${truncate(skill.description, 220)}` : ""}`).join("\n")
            : "  (none)",
          "",
          pendingNoticeText(manager, started.session.id),
          project
            ? `Staged project: ${project.state.title} (${project.state.slug})\nProject root: ${project.state.root}\n\n${project.context}`
            : "",
          workflowText && !project ? `Initial workflow:\n${workflowText}` : "",
          workflowList.some((workflow) => workflow.files.length) && !project
            ? `\nAdditional workflow files (read with envs_workflow_read by workflow and file name):\n${workflowList.filter((workflow) => workflow.files.length).map((workflow) => `  - ${workflow.name}: ${workflow.files.join(", ")}`).join("\n")}`
            : "",
          "",
          `MCP servers available to this environment: ${readyMcp.length ? readyMcp.join(", ") : "none"}.`,
          "Only these environment-linked MCP servers are exposed; do not use other agens MCP settings.",
          "",
          "Next: call envs_tools({ sessionId }) to see the exact tools, then envs_call to use them.",
          args.task ? `Task note: ${String(args.task)}` : "",
        ].filter(Boolean).join("\n");
        return {
          content: [{ type: "text", text: instructions }],
          structuredContent: {
            session: agentSession(started.session),
            environment: {
              name: manifest.metadata.name,
              title: manifest.metadata.title,
              version: manifest.metadata.version,
              workspace: manifest.spec.workspace.path,
              desktop: manifest.spec.desktop.enabled,
              skills,
              workflows: workflowList,
              scripts: agentScripts(manifest.spec.scripts, manifest.spec.workspace.path),
              mcp: readyMcp,
            },
            ...(resources ? { resources } : {}),
            ...(project ? { project: project.summary, context: project.context } : {}),
            // Code Mode surfaces structuredContent, not the text block. Keep the
            // initial workflow body available there as well.
            instructions,
          },
        };
      }
      case "envs_status": {
        const sessionId = typeof args.sessionId === "string" ? args.sessionId : typeof args.env === "string" ? args.env : "";
        const statusCloud = cloudInstanceId(sessionId);
        if (cloud && statusCloud) {
          const instance = await cloud.instance(statusCloud);
          return { content: [{ type: "text", text: JSON.stringify(instance, null, 2) }], structuredContent: { session: cloudSession(statusCloud, instance), cloud: true } };
        }
        if (!sessionId) {
          const sessions = manager.listSessions();
          return {
            content: [{
              type: "text",
              text: sessions.length
                ? sessions.map((session) => {
                    const pending = manager.listNotices(session.id, { unreadOnly: true });
                    return `${session.id} (${session.env}): ${session.state}${session.agentNotice ? `\n  Notice: ${session.agentNotice}` : ""}${pending.length ? `\n  Notifications: ${pending.map((entry) => entry.text).join(" | ")}` : ""}`;
                  }).join("\n")
                : "No sessions.",
            }],
            structuredContent: { sessions: sessions.map(agentSession) },
          };
        }
        const session = await manager.status(sessionId);
        if (!session) return error(`No session for "${sessionId}".`);
        const allowRoot = catalog.get(session.env)?.settings?.allowRoot === true;
        const collaboration = session.collaboration?.active
          ? `Collaboration: active since ${new Date(session.collaboration.since).toISOString()}${session.collaboration.notice ? `. ${session.collaboration.notice}` : ""}`
          : "Collaboration: inactive";
        const sharing = session.collaboration?.active
          ? `Activity sharing: ${session.collaboration.shareActivity === false ? "off" : "on"}`
          : "";
        const activity = session.collaboration?.activity?.length
          ? `Recent activity:\n${session.collaboration.activity.slice(-10).map((entry) => `  - [${new Date(entry.at).toLocaleTimeString()}] ${entry.source}: ${entry.text}`).join("\n")}`
          : "";
        const notice = session.agentNotice ? `\nNotice: ${session.agentNotice}` : "";
        const pendingNotices = manager.listNotices(session.id, { unreadOnly: true })
          .filter((entry) => entry.text !== session.agentNotice && entry.text !== session.collaboration?.notice);
        const noticeBlock = pendingNotices.length
          ? `\nNotifications:\n${pendingNotices.map((entry) => `  [${entry.level}] ${entry.text}`).join("\n")}`
          : "";
        const project = session.project
          ? await manager.projectStatus(session.id).catch(() => null)
          : null;
        return {
          content: [{ type: "text", text: `${JSON.stringify(agentSession(session), null, 2)}\n\nAgent: ${session.agentName ?? "unknown"}\nRoot access: ${allowRoot ? "enabled" : "disabled"}\n${collaboration}${sharing ? `\n${sharing}` : ""}${activity ? `\n${activity}` : ""}${notice}${noticeBlock}${project ? `\n\nProject: ${project.state.title} (${project.state.slug})\nCurrent stage: ${project.state.currentStage}\nUse project.status for the active workflow and deliverables.` : ""}` }],
          structuredContent: { session: agentSession(session), allowRoot, notices: pendingNotices, ...(project ? { project: project.summary } : {}) },
        };
      }
      case "envs_help": {
        const topic = String(args.topic ?? "").toLowerCase();
        const sections: Record<string, string> = {
          project: `Project flow: envs_inspect shows whether an environment is staged. A staged environment requires project: "<slug>" on the first envs_start or envs_attach; there is no implicit project. envs_attach reuses the bound project when one exists. agens creates the project and stage folders. project.status is authoritative for the active stage and deliverables. The project root is not mounted whole; only the current stage, the workflows agens exposes, and allowlisted files are visible.`,
          stages: `Stage flow: read WORKFLOW-MAIN.md and the current stage workflow. Work, write deliverables, then call stage.complete. If deliverables pass, agens returns the stage questions; answer them with answer_stage_questions. agens then waits for reviewer approval. stage.complete never promotes before answers and approval.`,
          review: `answer_stage_questions only works during stage evaluation after stage.complete has passed the deliverables. At any other time it returns a warning. Reviewer actions (approve, interrupt, reject, talk) are UI/CLI/TUI actions; the worker agent cannot approve its own stage.`,
          runs: `Use run.start, run.record, run.finish, run.fail, and run.not_run for measurements. Every measurement declares its protocol; agens groups results by protocol and does not merge different evaluators.`,
          shell: `Call envs_call with sessionId, tool, and arguments; input is an alias, args is not a key. Put the underlying tool's fields, including shell.exec's command, inside arguments. Use shell.write_file for long scripts, JSON, and markdown; do not paste long scripts into a Code Mode template literal, where backticks and \${ terminate or interpolate the script. Every shell.exec starts in the default workspace/workdir and a cd does not persist; create directories explicitly. shell.exec defaults to two minutes and caps at 30 minutes; use shell.process_start and shell.process_logs for longer work or a service that must stay up. Code Mode has no setTimeout. envs_copy is disabled for staged projects; use project.copy_deliverable or project.deliver.`,
          gpu: `GPU tools exist only when the environment enables cloud-gpu. gpu.provision returns before the instance is ready; poll gpu.status until provisionState is ready, then sync or start a job. gpu.job.start syncs, snapshots, and runs the entrypoint through the persistent runner; one workspace has one active job, so check gpu.job.status and cancel or wait before starting another. gpu.sync is incremental and synchronous with a fixed two-minute SSH timeout; do not use includeData to push a large dataset or checkpoint, and use dryRun to see the payload. A job runs in its snapshot working directory, not at the local project path; use relative output paths so gpu.fetch can retrieve them. gpu.fetch accepts exact relative files present in the snapshot; gpu.files lists the live remote workspace, not the snapshot. Read logs and fetch results before gpu.terminate; after the instance stops they are no longer reachable.`,
        };
        const body = sections[topic] ?? [
          "agens agent contract",
          "",
          sections.project,
          "",
          sections.stages,
          "",
          sections.review,
          "",
          sections.runs,
          "",
          sections.shell,
          "",
          sections.gpu,
          "",
          "Call envs_tools({ sessionId }) for the exact tool schemas. Use envs_call with arguments; input is accepted as an alias.",
        ].join("\n");
        return {
          content: [{ type: "text", text: body }],
          structuredContent: { topic: topic || "all", text: body },
        };
      }
      case "envs_tools": {
        const sessionId = String(args.sessionId ?? "");
        const toolsCloud = cloudInstanceId(sessionId);
        if (cloud && toolsCloud) {
          const result = await cloud.tools(toolsCloud);
          return {
            content: [{ type: "text", text: result.tools.length ? result.tools.map((tool) => `${tool.name}${tool.description ? ` — ${tool.description}` : ""}`).join("\n") : "This environment exposes no tools." }],
            structuredContent: { tools: result.tools },
          };
        }
        const result = await manager.tools(sessionId);
        markUsed(sessionId);
        const lines = result.tools.map((tool) => `${tool.name}\n  ${tool.description}`).join("\n\n");
        const pending = pendingNoticeText(manager, sessionId);
        return {
          content: [{ type: "text", text: pending ? `${pending}\n\n${lines || "No tools available."}` : (lines || "No tools available.") }],
          structuredContent: { tools: result.tools, errors: result.errors, notices: manager.listNotices(sessionId, { unreadOnly: true }) },
        };
      }
      case "envs_call": {
        const sessionId = String(args.sessionId ?? "");
        const tool = String(args.tool ?? "");
        const requestedArgs = args.arguments ?? args.input;
        const callArgs = requestedArgs && typeof requestedArgs === "object" && !Array.isArray(requestedArgs)
          ? requestedArgs as Record<string, unknown>
          : {};
        const callCloud = cloudInstanceId(sessionId);
        if (cloud && callCloud) {
          return await cloud.call(callCloud, tool, callArgs);
        }
        markUsed(sessionId);
        return await manager.call(sessionId, tool, callArgs);
      }
      case "envs_screenshot": {
        const sessionId = String(args.sessionId ?? "");
        const shotCloud = cloudInstanceId(sessionId);
        if (cloud && shotCloud) {
          const shot = await cloud.screenshot(shotCloud);
          if (!shot) return error("This environment has no desktop screenshot capability.");
          return {
            content: [
              { type: "image", data: shot.data, mimeType: shot.mimeType },
              { type: "text", text: "Desktop screenshot captured." },
            ],
          };
        }
        markUsed(sessionId);
        const shot = await manager.screenshot(sessionId);
        if (!shot) return error("This environment has no desktop screenshot capability.");
        return {
          content: [
            { type: "image", data: shot.data, mimeType: shot.mimeType },
            { type: "text", text: "Desktop screenshot captured." },
          ],
        };
      }
      case "envs_skills": {
        const ref = typeof args.sessionId === "string" ? args.sessionId : String(args.env ?? "");
        const skillsCloud = cloudInstanceId(ref) ?? cloudInstanceId(args.env);
        if (cloud && skillsCloud) {
          const result = await cloud.skills(skillsCloud);
          return {
            content: [{ type: "text", text: result.skills.length ? result.skills.map((skill) => `${skill.name} — ${skill.title}${skill.description ? `: ${skill.description}` : ""}`).join("\n") : "This environment has no skills." }],
            structuredContent: { env: `cloud:${skillsCloud}`, skills: result.skills },
          };
        }
        const session = manager.getSession(ref);
        const envName = session?.env ?? String(args.env ?? ref);
        const manifest = catalog.manifest(envName);
        const installed = catalog.get(envName);
        const skills = agentSkills(
          manifest,
          installed
            ? (skill) => {
                const header = skillHeader(installed.directory, skill);
                return { title: header.title, ...(header.description ? { description: header.description } : {}) };
              }
            : (skill) => ({ title: skill.title ?? skillName(skill.path), ...(skill.description ? { description: skill.description } : {}) }),
        );
        return {
          content: [{ type: "text", text: skills.length ? skills.map((skill) => `${skill.name} — ${skill.title}${skill.description ? `: ${skill.description}` : ""}`).join("\n") : "This environment has no skills." }],
          structuredContent: { env: envName, skills },
        };
      }
      case "envs_workflows": {
        const ref = typeof args.sessionId === "string" ? args.sessionId : String(args.env ?? "");
        const workflowsCloud = cloudInstanceId(ref) ?? cloudInstanceId(args.env);
        if (cloud && workflowsCloud) {
          const result = await cloud.workflows(workflowsCloud);
          return {
            content: [{ type: "text", text: result.workflows.length ? result.workflows.map((workflow) => `${workflow.name}${workflow.title ? ` — ${workflow.title}` : ""}${workflow.files?.length ? `\n  files: ${workflow.files.join(", ")}` : ""}`).join("\n") : "This environment has no workflows." }],
            structuredContent: { env: `cloud:${workflowsCloud}`, workflows: result.workflows },
          };
        }
        const session = manager.getSession(ref);
        if (session?.project) {
          return {
            content: [{ type: "text", text: "This session uses a staged project. Use project.status for the main workflow and the active stage workflow; previous-stage workflows are not listable." }],
            structuredContent: { env: session.env, workflows: [] },
          };
        }
        const envName = session?.env ?? String(args.env ?? ref);
        const manifest = catalog.manifest(envName);
        const installed = catalog.get(envName);
        const workflows = agentWorkflowsRefs(manifest, installed?.workflows);
        return {
          content: [{
            type: "text",
            text: workflows.length
              ? workflows.map((workflow) => `${workflow.name}${workflow.title ? ` — ${workflow.title}` : ""}${workflow.description ? `: ${workflow.description}` : ""}${workflow.files.length ? `\n  files: ${workflow.files.join(", ")}` : ""}`).join("\n")
              : "This environment has no workflows.",
          }],
          structuredContent: { env: envName, workflows },
        };
      }
      case "envs_workflow_read": {
        const ref = typeof args.sessionId === "string" ? args.sessionId : String(args.env ?? "");
        const workflowReadCloud = cloudInstanceId(ref) ?? cloudInstanceId(args.env);
        if (cloud && workflowReadCloud) {
          const requested = String(args.workflow ?? "").trim();
          if (!requested) return error("A workflow name is required. Use envs_workflows to list names.");
          const result = await cloud.readWorkflow(workflowReadCloud, requested, String(args.file ?? "").trim() || undefined);
          const body = truncate(result.content, 64_000);
          return { content: [{ type: "text", text: body }], structuredContent: { env: `cloud:${workflowReadCloud}`, workflow: result.workflow, bytes: Buffer.byteLength(result.content), text: body } };
        }
        const session = manager.getSession(ref);
        if (session?.project) {
          return error(
            "This session uses a staged project. The active project and stage workflow are served by project.status; read only the mounted current-stage workflow under /workspace/workflows with shell.read_file.",
          );
        }
        const envName = session?.env ?? String(args.env ?? ref);
        const installed = catalog.get(envName);
        if (!installed) return error(`Environment "${envName}" is not installed.`);
        const manifest = catalog.manifest(envName);
        const requested = String(args.workflow ?? "").trim();
        const legacyPath = String(args.path ?? "").trim();
        const named = findWorkflow(manifest, installed.workflows ?? [], requested);
        const byPath = legacyPath
          ? (installed.workflows ?? []).find((workflow) => workflow.main === legacyPath || legacyPath.startsWith(`${workflow.root}/`))
          : null;
        const workflow = named?.workflow ?? byPath;
        if (!workflow) return error(`No workflow "${requested || legacyPath}". Use envs_workflows to list names.`);
        if (!("root" in workflow)) return error(`Workflow "${requested}" is not installed yet.`);
        const fileArg = String(args.file ?? "").trim();
        const file = fileArg || (legacyPath && legacyPath !== workflow.main ? legacyPath.slice(`${workflow.root}/`.length) : undefined);
        const envRelative = file && file !== workflow.main ? `${workflow.root}/${file}` : workflow.main;
        try {
          const content = readWorkflowFile(installed.directory, envRelative);
          return {
            content: [{ type: "text", text: content }],
            // Code Mode clients read structuredContent and drop the text blocks.
            // Keep the body here so evals and tool results actually receive it.
            structuredContent: { env: envName, workflow: named?.name ?? workflowName(workflow.main), file: file ?? null, bytes: Buffer.byteLength(content), text: content },
          };
        } catch (cause) {
          return error(cause instanceof Error ? cause.message : String(cause));
        }
      }
      case "envs_skill_read": {
        const ref = typeof args.sessionId === "string" ? args.sessionId : String(args.env ?? "");
        const skillReadCloud = cloudInstanceId(ref) ?? cloudInstanceId(args.env);
        if (cloud && skillReadCloud) {
          const requested = String(args.name ?? "").trim();
          if (!requested) return error("A skill name is required. Use envs_skills to list names.");
          const result = await cloud.readSkill(skillReadCloud, requested);
          const body = truncate(result.content, 64_000);
          return { content: [{ type: "text", text: body }], structuredContent: { env: `cloud:${skillReadCloud}`, name: result.name, bytes: Buffer.byteLength(result.content), text: body } };
        }
        const session = manager.getSession(ref);
        const envName = session?.env ?? String(args.env ?? ref);
        const installed = catalog.get(envName);
        if (!installed) return error(`Environment "${envName}" is not installed.`);
        const manifest = catalog.manifest(envName);
        const requested = String(args.name ?? "").trim();
        const legacyPath = String(args.path ?? "").trim();
        const match = requested
          ? findSkill(manifest, requested)
          : manifest.spec.skills.map((skill) => ({ name: skillName(skill.path), skill })).find((entry) => entry.skill.path === legacyPath) ?? null;
        if (!match) return error(`No skill "${requested || legacyPath}". Use envs_skills to list names.`);
        const full = resolve(installed.directory, match.skill.path);
        const inside = relative(installed.directory, full);
        if (inside.startsWith("..") || isAbsolute(inside)) {
          return error("Skill path escapes the environment directory.");
        }
        if (!existsSync(full) || !statSync(full).isFile()) return error(`No skill file for "${match.name}".`);
        const content = readFileSync(full, "utf8");
        const body = truncate(content, 64_000);
        return {
          content: [{ type: "text", text: body }],
          structuredContent: { env: envName, name: match.name, bytes: Buffer.byteLength(content), text: body },
        };
      }
      case "envs_attach": {
        const env = String(args.env ?? "");
        const attachCloud = cloudInstanceId(env);
        if (cloud && attachCloud) {
          const ensured = await cloud.ensure(attachCloud);
          return {
            content: [{ type: "text", text: `Attached to cloud:${attachCloud} (${ensured.instance.state}).` }],
            structuredContent: { session: cloudSession(attachCloud, ensured.instance), cloud: true },
          };
        }
        if (!catalog.get(env) && catalog.registryManifest(env)) await catalog.install(env);
        const started = await manager.start(env, {
          viewer: true,
          agentName: clientName,
          project: typeof args.project === "string" ? args.project : undefined,
        });
        markUsed(started.session.id);
        const project = started.session.project
          ? await manager.projectStatus(started.session.id).catch(() => null)
          : null;
        const installed = catalog.get(started.manifest.metadata.name);
        const envDir = installed?.directory ?? "";
        const skills = agentSkills(
          started.manifest,
          envDir
            ? (skill) => {
                const header = skillHeader(envDir, skill);
                return { title: header.title, ...(header.description ? { description: header.description } : {}) };
              }
            : (skill) => ({ title: skill.title ?? skillName(skill.path), ...(skill.description ? { description: skill.description } : {}) }),
        );
        const workflowRefs = installed?.workflows ?? [];
        const linkedMcp = installed?.mcp ?? [];
        const readyMcp = linkedMcp.filter((name) => {
          const server = catalog.mcps.get(name);
          return Boolean(server && server.enabled && catalog.mcps.isConfigured(name));
        });
        const workflowText = workflowRefs
          .map((workflow) => {
            const body = installed ? workflowMainText(installed.directory, workflow) : "";
            return body ? `### ${workflow.title ?? workflow.name}\n${body}` : "";
          })
          .filter(Boolean)
          .join("\n\n")
          .slice(0, 24_000);
        const instructions = [
          `Attached to ${started.session.id} (${started.session.state}).${started.session.viewerUrl ? " Viewer: available." : ""}`,
          pendingNoticeText(manager, started.session.id),
          "",
          !project ? disclosureEnvBlock(started.manifest) : "",
          !project ? referencesBlock(started.manifest.spec.references) : "",
          !project ? scriptsBlock(agentScripts(started.manifest.spec.scripts, started.manifest.spec.workspace.path)) : "",
          "Read the relevant skills before acting. These headers are not the full instructions:",
          skills.length ? skills.map((skill) => `  - ${skill.name} — ${skill.title}${skill.description ? `: ${truncate(skill.description, 220)}` : ""}`).join("\n") : "  (none)",
          "",
          workflowText && !project ? `Initial workflow:\n${workflowText}` : "",
          "",
          project
            ? `Staged project: ${project.state.title} (${project.state.slug})\nProject root: ${project.state.root}\n\n${project.context}`
            : "",
          `MCP servers available to this environment: ${readyMcp.length ? readyMcp.join(", ") : "none"}.`,
          "Use envs_workflows / envs_workflow_read for secondary workflow files.",
        ].filter(Boolean).join("\n");
        return {
          content: [{ type: "text", text: instructions }],
          structuredContent: {
            session: agentSession(started.session),
            environment: {
              skills,
              workflows: agentWorkflowsRefs(started.manifest, workflowRefs),
              scripts: agentScripts(started.manifest.spec.scripts, started.manifest.spec.workspace.path),
            },
            ...(project ? { project: project.summary, context: project.context } : {}),
            instructions,
          },
        };
      }
      case "envs_stop": {
        const sessionId = String(args.sessionId ?? "");
        const stopCloud = cloudInstanceId(sessionId);
        if (cloud && stopCloud) {
          await cloud.stop(stopCloud);
          const instance = await cloud.instance(stopCloud);
          return { content: [{ type: "text", text: `Stopping cloud:${stopCloud}; the workspace is snapshotted before compute stops.` }], structuredContent: { session: cloudSession(stopCloud, instance) } };
        }
        const session = await manager.stop(sessionId);
        return {
          content: [{ type: "text", text: `Stopped ${session.id}. Persistent workspace was kept.` }],
          structuredContent: { session: agentSession(session) },
        };
      }
      case "envs_logs": {
        const sessionId = String(args.sessionId ?? "");
        if (cloud && cloudInstanceId(sessionId)) {
          return error("Cloud instance logs are in the agens Cloud dashboard (Usage and Activity), not in the local container log.");
        }
        const tail = typeof args.tail === "number" ? Math.min(Math.max(Math.trunc(args.tail), 1), 2000) : 200;
        const logs = await manager.logs(sessionId, tail);
        return { content: [{ type: "text", text: truncate(logs, 32_000) }] };
      }
      case "envs_install": {
        const source = String(args.source ?? "");
        const name = typeof args.name === "string" ? args.name : undefined;
        const installed = await manager.installEnvironment({
          source,
          name,
          remote: args.remote === true,
          template: typeof args.template === "string" ? args.template : undefined,
          ref: typeof args.ref === "string" ? args.ref : undefined,
          pull: typeof args.pull === "boolean" ? args.pull : undefined,
          prepare: args.prepare !== false,
        });
        return {
          content: [{ type: "text", text: `Installed ${installed.name} (${installed.image}).` }],
          structuredContent: {
            environment: {
              name: installed.name,
              version: installed.version,
              image: installed.image,
              installedAt: installed.installedAt,
              mcp: installed.mcp ?? [],
              workflows: (installed.workflows ?? []).map((workflow) => workflow.name),
            },
          },
        };
      }
      case "envs_copy": {
        const ref = typeof args.sessionId === "string" ? args.sessionId : String(args.env ?? "");
        const direction = String(args.direction ?? "");
        if (direction !== "import" && direction !== "export") return error('direction must be "import" or "export".');
        const source = String(args.source ?? "").trim();
        const target = String(args.target ?? "").trim();
        if (!source || !target) return error("source and target are required.");
        const session = await manager.getSessionForCopy(ref);
        if (!session) return error(`No running session for "${ref}". Call envs_start or envs_attach first.`);
        const workspace = catalog.manifest(session.env).spec.workspace.path;
        const hostSide = direction === "import" ? source : target;
        const containerSide = direction === "import" ? target : source;
        let host: string;
        try {
          host = toHostPath(hostSide);
        } catch (cause) {
          return error(cause instanceof Error ? cause.message : String(cause));
        }
        const result = await manager.copy(session.id, {
          direction,
          hostPath: host,
          containerPath: containerSide,
          overwrite: args.overwrite === true,
          workspace,
        });
        return {
          content: [{
            type: "text",
            text: `${direction === "import" ? "Copied into the workspace" : "Copied out of the workspace"}: ${result.files} file(s), ${result.bytes} bytes.${result.overwritten ? " Existing target replaced." : ""}`,
          }],
          structuredContent: { ...result, direction },
        };
      }
      case "envs_remove": {
        const env = String(args.env ?? "");
        const deletePersistentStorage = args.deletePersistentStorage === true || args.keepVolume === false;
        const removeCloud = cloudInstanceId(env);
        if (cloud && removeCloud) {
          await cloud.remove(removeCloud, deletePersistentStorage);
          return {
            content: [{ type: "text", text: `Removed cloud:${removeCloud}. Persistent storage ${deletePersistentStorage ? "deleted" : "kept"}.` }],
            structuredContent: { env, removed: true, storageDeleted: deletePersistentStorage },
          };
        }
        const result = await manager.remove(env, {
          keepImage: args.keepImage === true,
          deletePersistentStorage,
        });
        const imageNote = result.imagesRemoved.length
          ? ` Removed images: ${result.imagesRemoved.join(", ")}.`
          : result.imagesFailed.length
            ? ` Images kept: ${result.imagesFailed.map((entry) => `${entry.image} (${entry.error})`).join("; ")}.`
            : "";
        return {
          content: [{ type: "text", text: `Removed ${env}. Persistent storage ${result.storageDeleted ? "deleted" : "kept"}.${imageNote}` }],
          structuredContent: { env, removed: true, storageDeleted: result.storageDeleted, imagesRemoved: result.imagesRemoved, imagesFailed: result.imagesFailed },
        };
      }
      default:
        return error(`Unknown tool: ${name}`);
    }
  };

  const handleRequest = async (request: JsonRpcRequest): Promise<unknown> => {
    if (request.method === "initialize") {
      const params = (request.params ?? {}) as {
        protocolVersion?: unknown;
        clientInfo?: { name?: unknown };
        capabilities?: { logging?: unknown; resources?: { subscribe?: unknown } };
      };
      clientCapabilities = {
        logging: Boolean(params.capabilities?.logging),
        resources: { subscribe: params.capabilities?.resources?.subscribe === true },
      };
      if (typeof params.clientInfo?.name === "string" && params.clientInfo.name.trim()) {
        clientName = params.clientInfo.name.trim().slice(0, 80);
      }
      const info = (request.params ?? {}) as { clientInfo?: { version?: unknown } };
      if (typeof info.clientInfo?.version === "string") clientVersion = info.clientInfo.version.slice(0, 40);
      return resultFrame(request.id, {
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05",
        capabilities: { tools: {}, logging: {}, resources: { subscribe: true } },
        serverInfo: { name: SERVER_NAME, version: options.version ?? SERVER_VERSION },
        instructions: [
          "agens is an environment broker. It gives you sandboxed execution environments with desktops, shell tools, skills, and MCP servers.",
          "On the first connection, read the installed `agens` agent skill if your client exposes skills. Before working in any environment, call envs_skills and read its skill(s) with envs_skill_read; the skills define the environment's conventions and required preflight, so read them before running shell commands.",
          "Use envs_list to see what is available. Use envs_inspect before envs_start.",
          "After envs_start, call envs_tools to learn the environment's tools, then envs_call to act.",
          "Inside an environment, use shell.* for files and commands (shell.read_file, shell.write_file, shell.edit_file, shell.apply_patch, shell.glob, shell.grep, shell.exec). These run inside the environment container, not on the host. Tools in structuredContent.text carry their full text there for Code Mode clients.",
          "Never use host file or shell tools to read ~/Documents/agens, the environment source directory, or the container directly. That bypasses the sandbox; use envs_skill_read, envs_workflow_read, and shell.* instead. Host tools are only for the user's own project outside the environment.",
          "Code Mode may not render MCP image blocks. To inspect a rendered image, export that one file with envs_copy to a path inside the user's project, then view the copy there; do not read the agens workspace directly.",
          "shell.watch is always available. shell.chmod and shell.exec with root: true require the environment's allow-root setting; if they are refused, ask the user to enable root in agens.",
          "When runtime.cua is false, /opt/agens is not mounted; do not look there for workflow or skill files.",
          "Use shell.process_start, shell.process_list, shell.process_logs, and shell.process_kill for long-running work. Do not use nohup plus sleep/tail polling.",
          "Before a long training or render, call envs_call with shell.resources to check CPU quota/throttling, memory, load, and disk. A slow epoch is often host contention, not a model bug.",
          "Read envs_skills before acting; the skills explain the environment's conventions.",
          "Call agens_inbox to read agens notifications explicitly; idle warnings, job completion, and budget warnings are also prepended to tool results.",
          "When the task is done, call envs_stop to release the environment. Persistent workspace storage is kept.",
        ].join("\n"),
      });
    }
    if (request.method === "ping") return resultFrame(request.id, {});
    if (request.method === "resources/list") {
      return resultFrame(request.id, {
        resources: [...usedSessions].map((sessionId) => ({
          uri: `agens://inbox/${sessionId}`,
          name: `agens inbox (${sessionId})`,
          mimeType: "application/json",
        })),
      });
    }
    if (request.method === "resources/read") {
      const params = (request.params ?? {}) as { uri?: unknown };
      const uri = typeof params.uri === "string" ? params.uri : "";
      const match = /^agens:\/\/inbox\/(.+)$/.exec(uri);
      if (!match) return errorFrame(request.id, -32602, `Unknown resource: ${uri}`);
      const sessionId = decodeURIComponent(match[1]!);
      const notices = manager.listNotices(sessionId, { unreadOnly: false });
      return resultFrame(request.id, {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify({ sessionId, notices }, null, 2) }],
      });
    }
    if (request.method === "tools/list") {
      return resultFrame(request.id, { tools: AGENS_TOOLS });
    }
    if (request.method === "tools/call") {
      const params = (request.params ?? {}) as { name?: unknown; arguments?: unknown };
      const name = typeof params.name === "string" ? params.name : "";
      const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? params.arguments as Record<string, unknown>
        : {};
      const started = Date.now();
      try {
        const result = await handleTool(name, args);
        recordCall(name, args, result, Date.now() - started);
        return resultFrame(request.id, result);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        const env = envOf(args);
        if (env) jot(env, "tool.error", `${name} threw an exception: ${truncate(message, 160)}`, { tool: name, arguments: args, ms: Date.now() - started, error: message });
        return resultFrame(request.id, error(message));
      }
    }
    if (request.method === "resources/list") return resultFrame(request.id, { resources: [] });
    if (request.method === "prompts/list") return resultFrame(request.id, { prompts: [] });
    return errorFrame(request.id, -32601, `Method not found: ${request.method}`);
  };

  return {
    tools: AGENS_TOOLS,
    handleRequest,
    usedSessions,
  };
}

/** Stop an abandoned environment after a grace period, even though this MCP process is exiting. */
function scheduleDetachedStop(manager: SessionManager, sessionIds: Iterable<string>): void {
  const graceMs = Math.max(1, manager.config.detachGraceSeconds ?? 20) * 1_000;
  const entry = process.argv[1];
  if (!entry) return;
  for (const sessionId of sessionIds) {
    const session = manager.getSession(sessionId);
    if (!session || session.control?.holder === "user") continue;
    if (session.lastUserAt && Date.now() - session.lastUserAt < 10 * 60_000) continue;
    const script = [
      "setTimeout(() => {",
      "  const { spawnSync } = require('node:child_process');",
      `  spawnSync(process.execPath, [${JSON.stringify(entry)}, 'stop', ${JSON.stringify(sessionId)}], { stdio: 'ignore' });`,
      `}, ${graceMs});`,
    ].join("\n");
    try {
      const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
    } catch {
      // The environment will still be stopped by `agens serve`'s idle reaper.
    }
  }
}

export function runMcpServer(options: AgensMcpOptions): void {
  const server = createAgensMcpServer({
    ...options,
    notify: (method, params) => writeFrame(process.stdout, { jsonrpc: "2.0", method, params }),
  });
  let chain: Promise<void> = Promise.resolve();

  const respond = (value: unknown) => {
    if (value === undefined) return;
    writeFrame(process.stdout, value);
  };

  readFrames(process.stdin, (frame) => {
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
      respond(errorFrame(null, -32600, "Invalid Request"));
      return;
    }
    const message = frame as Record<string, unknown>;
    if (typeof message.method !== "string") return;
    if (!("id" in message)) {
      // Notifications: initialized, cancelled, etc. Nothing to return.
      return;
    }
    const request: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: (message.id ?? null) as JsonRpcId,
      method: message.method,
      params: message.params,
    };
    chain = chain
      .then(async () => {
        const response = await server.handleRequest(request);
        respond(response);
      })
      .catch((cause) => {
        respond(errorFrame(request.id, -32603, cause instanceof Error ? cause.message : String(cause)));
      });
  }, (failure) => {
    process.stderr.write(`agens mcp: ${failure.message}\n`);
  });

  let cleaned = false;
  const cleanup = (code?: number) => {
    if (cleaned) return;
    cleaned = true;
    scheduleDetachedStop(options.manager, server.usedSessions);
    void options.manager.close().finally(() => {
      if (code !== undefined) process.exit(code);
    });
  };
  process.once("SIGINT", () => cleanup(130));
  process.once("SIGTERM", () => cleanup(143));
  process.stdin.once("end", () => cleanup());
}
