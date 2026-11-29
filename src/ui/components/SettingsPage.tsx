import { useEffect, useState } from "react";
import { FolderCog, Settings2, Wrench } from "lucide-react";

import { api, type StorageSettings } from "../api";
import type { AppUpdateController } from "../hooks";
import { AppUpdateCard } from "./AppUpdateNotice";
import { McpSettings } from "./McpSettings";
import type { Notify } from "./Toast";

export function SettingsPage({ onToast, appUpdate }: { onToast: Notify; appUpdate: AppUpdateController }) {
  return (
    <section className="list-page settings-page">
      <header className="page-heading">
        <div>
          <h1>Settings</h1>
          <p>MCP connections, updates, storage, runtime, and templates.</p>
        </div>
      </header>
      <AppUpdateCard controller={appUpdate} />
      <McpSettings onToast={onToast} />
      <DataLocationCard onToast={onToast} />
      <div className="settings-grid settings-lower">
        <div className="settings-card">
          <Settings2 size={18} />
          <div><strong>Runtime</strong><span>agens CLI and Docker runtime are managed automatically.</span></div>
        </div>
        <div className="settings-card">
          <Wrench size={18} />
          <div><strong>Templates</strong><span>Install local or GitHub templates from Add Environment.</span></div>
        </div>
      </div>
    </section>
  );
}

/**
 * Shows where agens keeps environments and their persistent workspaces, and
 * moves that whole directory when the person asks. A running API cannot move
 * files it is serving, so the change is recorded and takes effect on restart.
 */
function DataLocationCard({ onToast }: { onToast: Notify }) {
  const [storage, setStorage] = useState<StorageSettings | null>(null);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = () => {
    api.settings().then(setStorage).catch(() => setStorage(null));
  };

  useEffect(refresh, []);

  const change = async () => {
    const path = target.trim();
    if (!path || busy) return;
    setBusy(true);
    try {
      const result = await api.setHome(path, true);
      onToast(`${result.moved ? "Moved" : "Recorded"} the data directory at ${result.to}. Restart agens to use it.`, "success");
      setTarget("");
      refresh();
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings-grid">
      <div className="settings-card settings-card-wide">
        <FolderCog size={18} />
        <div>
          <strong>Data location</strong>
          <span>
            {storage
              ? storage.overriddenByEnv
                ? `${storage.home} (fixed by AGENS_HOME)`
                : `${storage.home} — environments and persistent workspaces`
              : "Loading…"}
          </span>
          {storage && !storage.overriddenByEnv ? (
            <div className="settings-inline-form">
              <label className="field">
                <span>Move the whole data directory to</span>
                <input
                  value={target}
                  onChange={(event) => setTarget(event.target.value)}
                  placeholder="~/Documents/agens"
                  spellCheck={false}
                  disabled={busy}
                />
              </label>
              <button className="btn btn-secondary" onClick={change} disabled={busy || !target.trim()}>
                {busy ? "Moving…" : "Move"}
              </button>
            </div>
          ) : null}
          {storage?.legacyHome ? (
            <span className="settings-warning">An old ~/.agens folder is still present but unused; safe to delete once you have checked it.</span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
