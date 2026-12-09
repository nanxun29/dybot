import assert from 'node:assert/strict';
import { aurabotConsoleUrl, aurabotPanelHost } from '../src/aurabot-panel-address.js';

const panelConfig = { snowluma: { httpUrl: 'http://snowluma.lan:3000' } };
assert.equal(aurabotPanelHost(panelConfig), 'snowluma.lan');
assert.equal(aurabotPanelHost({ snowluma: { httpUrl: '', wsUrl: 'ws://[::1]:3001' } }), '::1');
assert.throws(() => aurabotPanelHost({}), /Aurabot 面板未配置有效的 OneBot/);
assert.throws(() => aurabotPanelHost({ snowluma: { httpUrl: 'http://0.0.0.0:3000' } }), /Aurabot 面板未配置有效的 OneBot/);
assert.equal(aurabotConsoleUrl(3100, panelConfig), 'http://snowluma.lan:3100');
console.log('Aurabot 面板地址解析通过');
