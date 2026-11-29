import type { ToolDefinition, ToolResult } from "../types.js";
import { CloudClient, CloudError, type CloudInstance, type Placement } from "./client.js";

export const CLOUD_PREFIX = "cloud:";

export function cloudRef(instanceId: string): string {
  return `${CLOUD_PREFIX}${instanceId}`;
}

export function cloudId(ref: string): string | null {
  return ref.startsWith(CLOUD_PREFIX) ? ref.slice(CLOUD_PREFIX.length) : null;
}

/**
 * Cloud sessions as the MCP server sees them. The agent still talks to agens;
 * agens translates the same tool names to the runner and keeps the account token
 * out of the agent's reach.
 */
export class CloudRuntime {
  private readonly placements = new Map<string, Placement>();
  private cache: { at: number; instances: CloudInstance[] } | null = null;

  constructor(readonly client: CloudClient) {}

  static async create(): Promise<CloudRuntime | undefined> {
    try {
      return new CloudRuntime(CloudClient.fromStore());
    } catch {
      return undefined;
    }
  }

  async list(): Promise<CloudInstance[]> {
    if (this.cache && Date.now() - this.cache.at < 3_000) return this.cache.instances;
    const { items } = await this.client.listInstances();
    this.cache = { at: Date.now(), instances: items };
    return items;
  }

  async instance(id: string): Promise<CloudInstance> {
    return this.client.getInstance(id);
  }

  async placement(id: string): Promise<Placement> {
    const cached = this.placements.get(id);
    if (cached && Date.parse(cached.tokenExpiresAt) > Date.now() + 60_000) return cached;
    const placement = await this.client.placementFor(id);
    this.placements.set(id, placement);
    return placement;
  }

  /** A cloud session is usable when running; a frozen one resumes on demand. */
  async ensure(id: string): Promise<{ instance: CloudInstance; placement: Placement; resumed: boolean }> {
    const instance = await this.instance(id);
    if (instance.state === "running") {
      return { instance, placement: await this.placement(id), resumed: false };
    }
    if (instance.state === "frozen") {
      const result = await this.client.resume(id);
      this.placements.set(id, result.placement);
      return { instance: result.instance, placement: result.placement, resumed: true };
    }
    throw new CloudError(`Instance ${id} is ${instance.state}.`, "instance_not_ready", 409);
  }

  async tools(id: string): Promise<{ tools: ToolDefinition[]; errors: Record<string, string> }> {
    const placement = await this.placement(id);
    const result = await this.client.runnerTools(placement, id);
    return { tools: result.tools, errors: {} };
  }

  async call(id: string, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    const placement = await this.placement(id);
    try {
      return await this.client.runnerCall(placement, id, tool, args);
    } catch (error) {
      if (error instanceof CloudError && error.code === "invalid_token") {
        this.placements.delete(id);
        return this.client.runnerCall(await this.placement(id), id, tool, args);
      }
      throw error;
    }
  }

  async screenshot(id: string): Promise<{ mimeType: string; data: string } | null> {
    const placement = await this.placement(id);
    try {
      return await this.client.runnerScreenshot(placement, id);
    } catch (error) {
      if (error instanceof CloudError && (error.code === "no_desktop" || error.code === "instance_frozen")) return null;
      throw error;
    }
  }

  async skills(id: string): Promise<{ skills: Array<{ name: string; title: string; description?: string }> }> {
    const placement = await this.placement(id);
    return this.client.runnerContent(placement, id, "/skills");
  }

  async readSkill(id: string, name: string): Promise<{ name: string; content: string }> {
    const placement = await this.placement(id);
    return this.client.runnerContent(placement, id, `/skills/${encodeURIComponent(name)}`);
  }

  async workflows(id: string): Promise<{ workflows: Array<{ name: string; title?: string; description?: string; main?: string; files?: string[] }> }> {
    const placement = await this.placement(id);
    return this.client.runnerContent(placement, id, "/workflows");
  }

  async readWorkflow(id: string, workflow: string, file?: string): Promise<{ workflow: string; content: string }> {
    const placement = await this.placement(id);
    const suffix = `/workflows/${encodeURIComponent(workflow)}${file ? `?file=${encodeURIComponent(file)}` : ""}`;
    return this.client.runnerContent(placement, id, suffix);
  }

  async stop(id: string): Promise<void> {
    await this.client.terminate(id);
    this.placements.delete(id);
  }

  async remove(id: string, purge: boolean): Promise<void> {
    await this.client.deleteInstance(id, purge);
    this.placements.delete(id);
    this.cache = null;
  }
}
