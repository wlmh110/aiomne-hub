/**
 * Sandboxed preload script.
 *
 * This file intentionally contains NO `import`/`export` statements: the
 * renderer is sandboxed (`sandbox: true`, `contextIsolation: true`,
 * `nodeIntegration: false`), and Electron runs sandboxed preload scripts as
 * plain CommonJS, ignoring the package's `"type": "module"`. Emitting this as a
 * script keeps `tsc` output loadable by that CommonJS loader while `require`
 * stays the only way to reach the `electron` bridge module.
 *
 * The renderer only ever sees the narrow `window.aiomne` object created
 * below. It never gets ipcRenderer, require, process or any Node API.
 */

interface IpcRendererEvent {
  readonly senderId: number;
}

interface IpcRendererLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (event: IpcRendererEvent, payload: unknown) => void): void;
  removeListener(channel: string, listener: (event: IpcRendererEvent, payload: unknown) => void): void;
}

interface ContextBridgeLike {
  exposeInMainWorld(apiKey: string, api: Record<string, unknown>): void;
}

interface ElectronBridge {
  contextBridge: ContextBridgeLike;
  ipcRenderer: IpcRendererLike;
}

// Sandboxed preload scripts get a limited `require` that only resolves
// built-in renderer modules such as `electron`.
const electron = require('electron') as ElectronBridge;

const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => electron.ipcRenderer.invoke(channel, ...args);

// The two isolated JS worlds share the same DOM. Signal a change without
// exposing Electron events or accepting arbitrary IPC channels in the page.
declare const window: { dispatchEvent(event: Event): void };
electron.ipcRenderer.on('aiomne:languageChanged', () => window.dispatchEvent(new Event('languagechange')));

const bridge: Record<string, unknown> = {
  desktopUpdate: (): Promise<unknown> => invoke('aiomne:desktopUpdate'),
  getLanguage: (): Promise<unknown> => invoke('aiomne:getLanguage'),
  setLanguage: (preference: string): Promise<unknown> => invoke('aiomne:setLanguage', preference),
  /** Full state snapshot: phase, paused, autostart, status, versions. */
  getState: (): Promise<unknown> => invoke('aiomne:getState'),
  /** GET /status of the local agent control API. */
  getStatus: (): Promise<unknown> => invoke('aiomne:getStatus'),
  /** Change the local update preference or check once. */
  updateClient: (request: { enabled: boolean } | { check: true }): Promise<unknown> => invoke('aiomne:updateClient', request),
  manageDevices: (request: Record<string, unknown>): Promise<unknown> => invoke('aiomne:manageDevices', request),
  /** GET /config (token masked). */
  getConfig: (): Promise<unknown> => invoke('aiomne:getConfig'),
  /** POST /config (token only sent when non-empty; e2e cleared with ''). */
  saveConfig: (cfg: Record<string, unknown>): Promise<unknown> => invoke('aiomne:saveConfig', cfg),
  /** POST /mode (plan | edit | bypass). */
  setMode: (mode: string): Promise<unknown> => invoke('aiomne:setMode', mode),
  /** GET /metrics, polled by the renderer every 2s while the page is visible. */
  getMetrics: (): Promise<unknown> => invoke('aiomne:getMetrics'),
  /** Last 100 local log/IPC events (the local API has no log buffer endpoint). */
  getLogs: (): Promise<unknown> => invoke('aiomne:getLogs'),
  /** Pause/resume local reporting (client-side monitoring pause). */
  setPause: (paused: boolean): Promise<unknown> => invoke('aiomne:setPause', Boolean(paused)),
  /** Relaunch the desktop app (agent restart has no endpoint in the current contract). */
  restart: (): Promise<unknown> => invoke('aiomne:restart'),
  /** Toggle login-item autostart via app.setLoginItemSettings. */
  setAutostart: (on: boolean): Promise<unknown> => invoke('aiomne:setAutostart', Boolean(on)),
  getAutostart: (): Promise<unknown> => invoke('aiomne:getAutostart'),
  /** Copy text (e.g. the E2E secret) to the OS clipboard from the main process. */
  copyText: (text: string): Promise<unknown> => invoke('aiomne:copyText', text),
  copyConnectionCode: (): Promise<unknown> => invoke('aiomne:copyConnectionCode'),
  /** Subscribe to main-process state pushes; returns an unsubscribe function. */
  onState: (cb: (state: unknown) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, payload: unknown): void => {
      try {
        cb(payload);
      } catch {
        // A broken renderer callback must never take down IPC delivery.
      }
    };
    electron.ipcRenderer.on('aiomne:state', listener);
    return (): void => {
      try {
        electron.ipcRenderer.removeListener('aiomne:state', listener);
      } catch {
        // Window may already be gone.
      }
    };
  },
};

electron.contextBridge.exposeInMainWorld('aiomne', bridge);
