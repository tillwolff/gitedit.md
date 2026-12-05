/**
 * Preload (sandboxed, CommonJS). Hands MessagePorts to the main world and exposes the tiny `window.gitedit` bridge
 * (IMPLEMENTATION 3.1: "A minimal preload that only hands over MessagePorts"). No Node APIs reach the page.
 */
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { IPC, PORT_MESSAGE_TYPE, type GitEditBridge, type PortPurpose } from '@gitedit/platform-electron';
import { ARG_DEV, ARG_VERSION } from '../shared/constants';

ipcRenderer.on(IPC.port, (event, data: { purpose: PortPurpose; nonce: string }) => {
  const [port] = event.ports;
  if (!port) return;
  window.postMessage({ type: PORT_MESSAGE_TYPE, purpose: data.purpose, nonce: data.nonce }, window.location.origin, [port]);
});

const platform = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux';
const version = process.argv.find((a) => a.startsWith(ARG_VERSION))?.slice(ARG_VERSION.length) ?? '0.0.0';

const bridge: GitEditBridge = {
  bridgeVersion: 1,
  platform,
  versions: { app: version, electron: process.versions['electron'] ?? '', chrome: process.versions['chrome'] ?? '', node: process.versions.node },
  dev: process.argv.includes(ARG_DEV),
  requestPort(purpose, nonce) {
    ipcRenderer.send(IPC.requestPort, purpose, nonce);
  },
  getPathForFile(file) {
    try {
      return webUtils.getPathForFile(file as File);
    } catch {
      return '';
    }
  },
};

contextBridge.exposeInMainWorld('gitedit', bridge);
