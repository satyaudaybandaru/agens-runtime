import type { ReactNode } from "react";
import { ArrowUpCircle, Minus, Square, X } from "lucide-react";

import toolkitMark from "../assets/toolkit-mark.webp";
import { productVersion } from "../version";

export function TitleBar({
  updateAvailable = false,
  onOpenUpdate,
  updateHint,
  notifications,
}: {
  updateAvailable?: boolean;
  onOpenUpdate?: () => void;
  updateHint?: string;
  notifications?: ReactNode;
}) {
  const bridge = window.agens;
  return (
    <header className="titlebar" onDoubleClick={() => void bridge?.window("maximize")}>
      <div className="titlebar-drag">
        <img className="titlebar-logo" src={toolkitMark} alt="" draggable={false} />
        <span className="titlebar-mark">agens</span>
        <span className="titlebar-separator">/</span>
        <span className="titlebar-context">Runtime Environments</span>
        <span className="titlebar-version">v{productVersion}</span>
      </div>
      <div className="titlebar-right">
        {notifications}
        {updateAvailable ? (
          <button
            type="button"
            className="update-pill"
            onClick={onOpenUpdate}
            title={updateHint ?? "An agens update is available"}
          >
            <ArrowUpCircle size={13} />
            Update
          </button>
        ) : null}
        {bridge ? (
          <div className="window-controls">
            <button className="window-control" aria-label="Minimize" onClick={() => void bridge.window("minimize")}>
              <Minus size={14} />
            </button>
            <button className="window-control" aria-label="Maximize" onClick={() => void bridge.window("maximize")}>
              <Square size={12} />
            </button>
            <button className="window-control window-control-close" aria-label="Close" onClick={() => void bridge.window("close")}>
              <X size={14} />
            </button>
          </div>
        ) : null}
      </div>
    </header>
  );
}
