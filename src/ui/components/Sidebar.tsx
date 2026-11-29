import { Activity, HardDrive, Layers, Settings } from "lucide-react";

import agensIcon from "../assets/agens-icon.png";
import { formatBytes } from "../api";
import type { Health } from "../types";

export type NavPage = "environments" | "running" | "storage" | "activity" | "settings";

const items: Array<{ id: NavPage; label: string; icon: typeof Layers }> = [
  { id: "environments", label: "Environments", icon: Layers },
  { id: "storage", label: "Storage", icon: HardDrive },
  { id: "activity", label: "Activity", icon: Activity },
  { id: "settings", label: "Settings", icon: Settings },
];

export function Sidebar({
  active,
  onNavigate,
  environmentCount,
  health,
}: {
  active: NavPage;
  onNavigate: (page: NavPage) => void;
  environmentCount: number;
  health: Health | null;
}) {
  const engineReady = health?.docker.available === true;
  return (
    <aside className="sidebar">
      <div className="brand">
        <img className="brand-mark" src={agensIcon} alt="" draggable={false} />
        <span className="brand-name">agens</span>
      </div>

      <nav className="nav" aria-label="Main navigation">
        {items.map((item) => {
          const Icon = item.icon;
          const selected = active === item.id;
          return (
            <button
              key={item.id}
              className={`nav-item${selected ? " selected" : ""}`}
              onClick={() => onNavigate(item.id)}
              aria-current={selected ? "page" : undefined}
            >
              <Icon size={18} strokeWidth={1.7} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="sidebar-spacer" />

      <div className="engine-card">
        <div className="engine-row">
          <span className={`engine-dot${engineReady ? " online" : ""}`} />
          <span className="engine-label">Engine</span>
          <span className="engine-state">{engineReady ? "Running" : "Offline"}</span>
        </div>
        <div className="engine-meta">
          {environmentCount} env{environmentCount === 1 ? "" : "s"}
          <span className="meta-separator">·</span>
          {formatBytes(health?.diskFreeBytes)} free
        </div>
      </div>
    </aside>
  );
}
