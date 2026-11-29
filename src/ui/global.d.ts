export {};

declare global {
  interface Window {
    agens?: {
      apiBase: string;
      platform: string;
      openViewer: (sessionId: string) => Promise<boolean>;
      openTerminal: (sessionId: string) => Promise<boolean>;
      openExternal: (url: string) => Promise<boolean>;
      window: (action: "minimize" | "maximize" | "close") => Promise<boolean>;
      relaunch: () => Promise<boolean>;
      version: () => Promise<string>;
    };
  }
}
