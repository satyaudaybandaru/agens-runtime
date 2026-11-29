import type {
  GpuCreateRequest,
  GpuInstance,
  GpuInstanceStatus,
  GpuOffer,
  GpuOfferQuery,
  GpuProvider,
  GpuSshKey,
} from "../types.js";

interface FakeInstance extends GpuInstance {
  destroyed?: boolean;
}

/**
 * Deterministic provider used by tests and by `provider.name: fake`.
 * It never spends money and never opens a network connection.
 */
export class FakeProvider implements GpuProvider {
  readonly name = "fake";
  private readonly instances = new Map<string, FakeInstance>();
  private counter = 0;
  private readonly connection: { host: string; port: number; user: string };

  constructor(options: { connection?: { host: string; port: number; user: string } } = {}) {
    this.connection = options.connection ?? { host: "127.0.0.1", port: 2222, user: "root" };
  }

  async searchOffers(query: GpuOfferQuery): Promise<GpuOffer[]> {
    const names = query.gpuName?.length ? query.gpuName : ["RTX 4090", "RTX 3090"];
    return names.map((name, index) => ({
      id: `fake-offer-${index + 1}`,
      provider: this.name,
      gpuName: name,
      numGpus: query.numGpus ?? 1,
      vramGb: name.includes("4090") ? 24 : 24,
      hourlyUsd: 0.4 + index * 0.1,
      reliability: 0.99,
      inetDownMbps: 1000,
      diskGb: 200,
      geolocation: "Test",
      cudaMaxGood: 12.4,
    })).filter((offer) => !query.maxHourlyPrice || offer.hourlyUsd <= query.maxHourlyPrice);
  }

  async createInstance(request: GpuCreateRequest): Promise<GpuInstance> {
    this.counter += 1;
    const id = `fake-${this.counter}`;
    const instance: FakeInstance = {
      id,
      provider: this.name,
      status: "running",
      connection: { ...this.connection },
      gpuName: "RTX 4090",
      numGpus: 1,
      vramGb: 24,
      hourlyUsd: 0.4,
      label: request.label,
      image: request.image,
      createdAt: Date.now(),
    };
    this.instances.set(id, instance);
    return instance;
  }

  async getInstance(id: string): Promise<GpuInstance> {
    const instance = this.instances.get(id);
    if (!instance) return { id, provider: this.name, status: "destroyed" };
    return { ...instance };
  }

  async listInstances(label?: string): Promise<GpuInstance[]> {
    return [...this.instances.values()]
      .filter((instance) => !label || (instance.label ?? "").includes(label))
      .map((instance) => ({ ...instance }));
  }

  async destroyInstance(id: string): Promise<void> {
    const instance = this.instances.get(id);
    if (instance) {
      instance.status = "destroyed";
      instance.destroyed = true;
      instance.connection = undefined;
    }
  }

  async registerSshKey(publicKey: string): Promise<GpuSshKey> {
    return { id: "fake-key", fingerprint: publicKey.slice(0, 32) };
  }

  /** Test helper: force a status transition. */
  setStatus(id: string, status: GpuInstanceStatus): void {
    const instance = this.instances.get(id);
    if (instance) instance.status = status;
  }
}
