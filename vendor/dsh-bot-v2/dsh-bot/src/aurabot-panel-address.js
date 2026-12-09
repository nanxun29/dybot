import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function aurabotPanelHost(config) {
  for (const value of [config?.snowluma?.httpUrl, config?.snowluma?.wsUrl]) {
    try {
      const url = new URL(value);
      if (['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && url.hostname && url.hostname !== '0.0.0.0') {
        return url.hostname.replace(/^\[|\]$/g, '');
      }
    } catch {}
  }
  throw new Error('Aurabot 面板未配置有效的 OneBot HTTP/WS 地址（snowluma.httpUrl / snowluma.wsUrl）');
}

export function readAurabotPanelConfig() {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const file = path.join(process.env.AURABOT_DATA_DIR || path.join(dshHome, 'plugins-data', 'aurabot'), 'config.json');
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export function readAurabotPanelHost() {
  return aurabotPanelHost(readAurabotPanelConfig());
}

export function aurabotConsoleUrl(port, config = readAurabotPanelConfig()) {
  const host = aurabotPanelHost(config);
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
}
