'use strict';

const electronModule = require('electron');
const inElectron = typeof electronModule === 'object' && electronModule !== null;
const app = inElectron ? electronModule.app : null;
const BrowserWindow = inElectron ? electronModule.BrowserWindow : null;
const dialog = inElectron ? electronModule.dialog : null;
const globalShortcut = inElectron ? electronModule.globalShortcut : null;
const ipcMain = inElectron ? electronModule.ipcMain : null;
const Menu = inElectron ? electronModule.Menu : null;
const nativeImage = inElectron ? electronModule.nativeImage : null;
const shell = inElectron ? electronModule.shell : null;
const Tray = inElectron ? electronModule.Tray : null;
const WebContentsView = inElectron ? electronModule.WebContentsView : null;
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const LAUNCH_PATH = /^\/launch\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/?$/;
const APP_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const APP_TYPES = new Set(['exe', 'folder', 'file', 'task', 'service']);
const RECONNECT_DELAY_MS = 2000;
const TOPBAR_HEIGHT = 36;
const SERVICE_HEALTH_PROBE_MS = 500;
const SERVICE_TIMEOUT_DEFAULT_MS = 15000;
const SERVICE_TIMEOUT_MAX_MS = 60000;
const SERVICE_OUTPUT_MAX_BYTES = 256 * 1024;
const APP_VERSION = require('./package.json').version;
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_FILE_NAME = 'family-os.jsonl';
const LOG_BACKUP_NAME = 'family-os.1.jsonl';
const TRAY_ICON_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAATUlEQVR4nGNgoCXgL8v7D8IUaSbLEHTNJBmCSzNRhqAr/vbxORgTZQguzUQZQkgzQUMoNoBiL1AlEKkSjYQMIUozLkNI0oxuCFmaiQUAq1AGeBgaxtEAAAAASUVORK5CYII=';

let config = null;
let mainWindow = null;
let topbarView = null;
let contentView = null;
let tray = null;
let isQuitting = false;
let reconnectTimer = null;
let homarrReconnectActive = false;
let serviceChromeActive = false;
let serviceChromeTitle = null;
let topbarIpcRegistered = false;
const wakingServices = new Set();

function getConfigPath() {
  if (app.isPackaged) {
    return path.join(app.getPath('userData'), 'config.json');
  }
  return path.join(__dirname, 'config.json');
}

function getLogDir() {
  return path.join(app.getPath('userData'), 'logs');
}

function ensurePackagedConfig() {
  if (!app.isPackaged) return;
  const target = getConfigPath();
  if (fs.existsSync(target)) return;
  const template = path.join(__dirname, 'config.example.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(template, target);
  logEvent('config-initialized', { path: target });
}

function syncIntegrationGuide() {
  if (!app || !app.isPackaged) return;
  try {
    const source = path.join(__dirname, 'TOOL_INTEGRATION_GUIDE.md');
    const target = path.join(app.getPath('userData'), 'TOOL_INTEGRATION_GUIDE.md');
    if (!fs.existsSync(source)) return;
    const sourceTime = fs.statSync(source).mtimeMs;
    const shouldCopy = !fs.existsSync(target) || sourceTime > fs.statSync(target).mtimeMs;
    if (!shouldCopy) return;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    logEvent('guide-synced', { path: target });
  } catch (err) {
    console.error(`[family-os] 无法同步工具接入规范：${err.message}`);
  }
}

function rotateLogIfNeeded(filePath) {
  let size;
  try {
    size = fs.statSync(filePath).size;
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  if (size <= LOG_MAX_BYTES) return;
  const backupPath = path.join(path.dirname(filePath), LOG_BACKUP_NAME);
  fs.rmSync(backupPath, { force: true });
  fs.renameSync(filePath, backupPath);
}

function appendLogLine(line) {
  let filePath;
  try {
    const dir = getLogDir();
    fs.mkdirSync(dir, { recursive: true });
    filePath = path.join(dir, LOG_FILE_NAME);
    try {
      rotateLogIfNeeded(filePath);
    } catch (err) {
      console.error(`[family-os] 日志轮转失败：${err.message}`);
    }
  } catch (err) {
    console.error(`[family-os] 日志写入失败：${err.message}`);
    return;
  }

  fs.appendFile(filePath, `${line}\n`, (err) => {
    if (err) console.error(`[family-os] 日志写入失败：${err.message}`);
  });
}

function logEvent(status, extra) {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    status,
    ...extra,
  });
  console.log(line);
  appendLogLine(line);
}

function logLaunch(appId, status, extra) {
  logEvent(status, { appId, ...extra });
}

function loadConfig() {
  const configPath = getConfigPath();
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    throw new Error(`无法读取配置文件（${configPath}）：${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`配置文件不是合法 JSON（${configPath}）：${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('config.json 根节点必须是对象。');
  }

  let homarr;
  try {
    homarr = new URL(parsed.homarrUrl);
  } catch {
    throw new Error('homarrUrl 不是合法 URL。');
  }
  if (homarr.protocol !== 'http:' && homarr.protocol !== 'https:') {
    throw new Error('homarrUrl 仅允许 http 或 https。');
  }

  if (typeof parsed.virtualHost !== 'string' || !/^[a-z0-9.-]+$/i.test(parsed.virtualHost)) {
    throw new Error('virtualHost 必须是合法主机名。');
  }

  const internalOrigins = parseInternalOrigins(parsed.internalOrigins);
  const routing = parseRouting(parsed.routing);

  if (typeof parsed.toggleShortcut !== 'string' || parsed.toggleShortcut.trim() === '') {
    throw new Error('toggleShortcut 必须是非空字符串。');
  }
  if (typeof parsed.minimizeToTrayOnClose !== 'boolean') {
    throw new Error('minimizeToTrayOnClose 必须是布尔值。');
  }

  if (!parsed.apps || typeof parsed.apps !== 'object' || Array.isArray(parsed.apps)) {
    throw new Error('apps 必须是以 appId 为键的对象。');
  }

  const routingContext = {
    homarrOrigin: homarr.origin,
    internalOrigins,
    routing,
  };

  const apps = {};
  for (const [appId, entry] of Object.entries(parsed.apps)) {
    apps[appId] = parseAppEntry(appId, entry, routingContext);
  }

  return {
    homarrUrl: parsed.homarrUrl,
    homarrOrigin: homarr.origin,
    virtualHost: parsed.virtualHost.toLowerCase(),
    internalOrigins,
    routing,
    toggleShortcut: parsed.toggleShortcut.trim(),
    minimizeToTrayOnClose: parsed.minimizeToTrayOnClose,
    apps,
  };
}

function parseHttpUrl(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(label);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(label);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(label);
  }
  return parsed;
}

function parseAppEntry(appId, entry, routingContext) {
  if (!APP_ID.test(appId)) {
    throw new Error(`非法 appId：${appId}`);
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`应用「${appId}」配置必须是对象。`);
  }
  if (typeof entry.name !== 'string' || entry.name.trim() === '') {
    throw new Error(`应用「${appId}」缺少 name。`);
  }
  if (!APP_TYPES.has(entry.type)) {
    throw new Error(`应用「${appId}」的 type 仅支持 exe、folder、file、task 或 service。`);
  }
  if (typeof entry.path !== 'string' || entry.path.trim() === '' || entry.path.includes('\0')) {
    throw new Error(`应用「${appId}」的 path 无效。`);
  }

  if (entry.type === 'service') {
    return parseServiceEntry(appId, entry, routingContext);
  }

  if (!Array.isArray(entry.args) || entry.args.some((arg) => typeof arg !== 'string')) {
    throw new Error(`应用「${appId}」的 args 必须是字符串数组。`);
  }

  const record = {
    name: entry.name,
    type: entry.type,
    path: entry.path,
    args: entry.args.slice(),
  };
  const supportsCwd = entry.type === 'exe' || entry.type === 'task';
  if (entry.cwd !== undefined) {
    if (!supportsCwd) {
      throw new Error(`应用「${appId}」的类型不支持 cwd。`);
    }
    if (typeof entry.cwd !== 'string' || entry.cwd.trim() === '' || entry.cwd.includes('\0')) {
      throw new Error(`应用「${appId}」的 cwd 无效。`);
    }
    record.cwd = entry.cwd;
  }
  return record;
}

function parseServiceEntry(appId, entry, routingContext) {
  let args = [];
  if (entry.args !== undefined) {
    if (!Array.isArray(entry.args) || entry.args.some((arg) => typeof arg !== 'string')) {
      throw new Error(`应用「${appId}」的 args 必须是字符串数组。`);
    }
    args = entry.args.slice();
  }

  const target = parseHttpUrl(
    entry.targetUrl,
    `应用「${appId}」缺少合法的 targetUrl（仅允许 http 或 https）。`
  );
  if (!isInternalUrl(target, routingContext)) {
    throw new Error(`应用「${appId}」的 targetUrl 不在内部安全边界内：${entry.targetUrl}`);
  }

  const record = {
    name: entry.name,
    type: entry.type,
    path: entry.path,
    args,
    targetUrl: target.href,
    timeoutMs: SERVICE_TIMEOUT_DEFAULT_MS,
  };

  if (entry.cwd !== undefined) {
    if (typeof entry.cwd !== 'string' || entry.cwd.trim() === '' || entry.cwd.includes('\0')) {
      throw new Error(`应用「${appId}」的 cwd 无效。`);
    }
    record.cwd = entry.cwd;
  }

  if (entry.healthUrl !== undefined) {
    const health = parseHttpUrl(
      entry.healthUrl,
      `应用「${appId}」的 healthUrl 必须是合法的 http 或 https URL。`
    );
    record.healthUrl = health.href;
  }

  if (entry.timeoutMs !== undefined) {
    if (
      typeof entry.timeoutMs !== 'number'
      || !Number.isInteger(entry.timeoutMs)
      || entry.timeoutMs <= 0
      || entry.timeoutMs > SERVICE_TIMEOUT_MAX_MS
    ) {
      throw new Error(`应用「${appId}」的 timeoutMs 必须是 1 到 ${SERVICE_TIMEOUT_MAX_MS} 的正整数。`);
    }
    record.timeoutMs = entry.timeoutMs;
  }

  return record;
}

function reloadConfig() {
  let next;
  try {
    next = loadConfig();
  } catch (err) {
    logEvent('config-reload-failed', { message: err.message });
    dialog.showErrorBox('Family OS 配置重载失败', `${err.message}\n\n已保留当前正在使用的配置。`);
    return;
  }

  const previousShortcut = config.toggleShortcut;
  config = next;
  syncToggleShortcut(previousShortcut);
  logEvent('config-reloaded', {
    apps: Object.keys(config.apps),
    internalOrigins: config.internalOrigins,
    routing: config.routing,
    toggleShortcut: config.toggleShortcut,
    minimizeToTrayOnClose: config.minimizeToTrayOnClose,
  });
}

function currentPageOrigin(webContents) {
  const pageUrl = webContents.getURL();
  try {
    return { pageUrl, origin: new URL(pageUrl).origin };
  } catch {
    return { pageUrl, origin: null };
  }
}

function parseLaunchRequest(rawUrl) {
  let target;
  try {
    target = new URL(rawUrl);
  } catch {
    return null;
  }
  if (target.hostname.toLowerCase() !== config.virtualHost) {
    return null;
  }
  const match = target.pathname.match(LAUNCH_PATH);
  if (!match) {
    return null;
  }
  return { appId: match[1] };
}

function launchWhitelistedApp(webContents, appId) {
  const { pageUrl, origin } = currentPageOrigin(webContents);
  if (!origin || origin !== config.homarrOrigin) {
    const reason = `已拒绝启动：当前页面来源「${origin || pageUrl || '未知'}」与配置的 Homarr 来源「${config.homarrOrigin}」不一致。`;
    logLaunch(appId, 'rejected', { reason: 'origin-mismatch', pageUrl });
    dialog.showErrorBox('Family OS 来源校验失败', reason);
    return;
  }

  if (!Object.prototype.hasOwnProperty.call(config.apps, appId)) {
    const reason = `已拒绝启动：appId「${appId}」不在白名单中。`;
    logLaunch(appId, 'rejected', { reason: 'not-in-whitelist' });
    dialog.showErrorBox('Family OS 应用未授权', reason);
    return;
  }

  const entry = config.apps[appId];
  if (entry.type === 'exe' || entry.type === 'task') {
    launchDetachedProcess(appId, entry);
    return;
  }
  if (entry.type === 'folder' || entry.type === 'file') {
    openExistingPath(appId, entry);
    return;
  }
  if (entry.type === 'service') {
    launchEmbeddedService(appId, entry);
    return;
  }

  logLaunch(appId, 'rejected', { reason: 'unsupported-type', type: entry.type });
  dialog.showErrorBox('Family OS 配置错误', `应用「${entry.name}」的类型不受支持。`);
}

function launchDetachedProcess(appId, entry) {
  const options = {
    shell: false,
    detached: true,
    stdio: 'ignore',
  };
  if (entry.cwd) {
    let cwdStat;
    try {
      cwdStat = fs.statSync(entry.cwd);
    } catch (err) {
      logLaunch(appId, 'failed', { type: entry.type, message: err.message });
      dialog.showErrorBox('Family OS 启动失败', `无法启动「${entry.name}」：工作目录不存在（${entry.cwd}）。`);
      return;
    }
    if (!cwdStat.isDirectory()) {
      logLaunch(appId, 'failed', { type: entry.type, message: 'cwd-not-directory' });
      dialog.showErrorBox('Family OS 启动失败', `无法启动「${entry.name}」：工作目录不是文件夹（${entry.cwd}）。`);
      return;
    }
    options.cwd = entry.cwd;
  }

  let child;
  try {
    child = spawn(entry.path, entry.args, options);
  } catch (err) {
    logLaunch(appId, 'failed', { type: entry.type, message: err.message });
    dialog.showErrorBox('Family OS 启动失败', `无法启动「${entry.name}」：${err.message}`);
    return;
  }

  let failed = false;
  child.once('error', (err) => {
    failed = true;
    logLaunch(appId, 'failed', { type: entry.type, message: err.message });
    dialog.showErrorBox('Family OS 启动失败', `无法启动「${entry.name}」：${err.message}`);
  });
  child.unref();
  setImmediate(() => {
    if (!failed) {
      logLaunch(appId, 'started', { type: entry.type, name: entry.name });
    }
  });
}

function openExistingPath(appId, entry) {
  if (!fs.existsSync(entry.path)) {
    const message = `路径不存在：${entry.path}`;
    logLaunch(appId, 'failed', { type: entry.type, message });
    dialog.showErrorBox('Family OS 打开失败', `无法打开「${entry.name}」：${message}`);
    return;
  }

  Promise.resolve(shell.openPath(entry.path)).then((errorMessage) => {
    if (errorMessage) {
      logLaunch(appId, 'failed', { type: entry.type, message: errorMessage });
      dialog.showErrorBox('Family OS 打开失败', `无法打开「${entry.name}」：${errorMessage}`);
      return;
    }
    logLaunch(appId, 'started', { type: entry.type, name: entry.name });
  }).catch((err) => {
    logLaunch(appId, 'failed', { type: entry.type, message: err.message });
    dialog.showErrorBox('Family OS 打开失败', `无法打开「${entry.name}」：${err.message}`);
  });
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function appendBoundedOutput(current, chunk) {
  const next = `${current}${chunk.toString('utf8')}`;
  if (next.length <= SERVICE_OUTPUT_MAX_BYTES) return next;
  return next.slice(next.length - SERVICE_OUTPUT_MAX_BYTES);
}

function serviceStatusPageUrl(name, message, isError) {
  const safeName = escapeHtml(name);
  const safeMessage = escapeHtml(message);
  const tone = isError ? '#f2b8b5' : '#e4e5e7';
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${safeName}</title><style>html,body{margin:0;height:100%;background:#1a1b1e;color:${tone};font-family:"Segoe UI",sans-serif;user-select:none;overflow:hidden;}main{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;border-top:1px solid #2c2e33;}p{margin:0;font-size:16px;text-align:center;line-height:1.6;}span{display:block;margin-top:8px;color:#9aa0a6;font-size:13px;}</style></head><body data-familyos="service-status"><main><p>${safeMessage}<span>可随时点击顶部「返回看板」</span></p></main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function showServiceChrome(name, message, isError) {
  serviceChromeActive = true;
  serviceChromeTitle = name;
  homarrReconnectActive = false;
  clearReconnectTimer();
  layoutViews();
  pushTopbarState();
  const contents = contentContents();
  if (!contents) return;
  contents.loadURL(serviceStatusPageUrl(name, message, isError)).catch((err) => {
    console.error(`[family-os] 无法显示服务状态页：${err.message}`);
  });
}

async function probeServiceHealth(healthUrl) {
  if (typeof fetch !== 'function') return false;
  try {
    const res = await fetch(healthUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(SERVICE_HEALTH_PROBE_MS),
    });
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
}

function lastNonEmptyLine(text) {
  const lines = String(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : '';
}

function evaluateServiceContract(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return { ok: true };
  const lastLine = lastNonEmptyLine(trimmed);
  if (!lastLine) return { ok: true };
  try {
    const parsed = JSON.parse(lastLine);
    if (parsed && typeof parsed === 'object' && parsed.ready === false) {
      return {
        ok: false,
        reason: 'not-ready',
        message: typeof parsed.message === 'string' && parsed.message.trim()
          ? parsed.message
          : '服务未就绪',
      };
    }
  } catch {
    return { ok: true };
  }
  return { ok: true };
}

function spawnServiceLauncher(entry) {
  return new Promise((resolve) => {
    const options = {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    };
    if (entry.cwd) {
      let cwdStat;
      try {
        cwdStat = fs.statSync(entry.cwd);
      } catch (err) {
        resolve({ ok: false, reason: 'cwd-missing', message: `工作目录不存在（${entry.cwd}）：${err.message}` });
        return;
      }
      if (!cwdStat.isDirectory()) {
        resolve({ ok: false, reason: 'cwd-not-directory', message: `工作目录不是文件夹（${entry.cwd}）。` });
        return;
      }
      options.cwd = entry.cwd;
    }

    let child;
    try {
      child = spawn(entry.path, entry.args, options);
    } catch (err) {
      resolve({ ok: false, reason: 'spawn-failed', message: err.message });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish({ ok: false, reason: 'timeout', message: `唤醒超时（${entry.timeoutMs}ms）` });
    }, entry.timeoutMs);

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdout = appendBoundedOutput(stdout, chunk);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderr = appendBoundedOutput(stderr, chunk);
      });
    }
    child.once('error', (err) => {
      finish({ ok: false, reason: 'spawn-error', message: err.message });
    });
    child.once('exit', (code) => {
      if (code !== 0) {
        const detail = stderr.trim() || stdout.trim();
        finish({
          ok: false,
          reason: 'exit-code',
          message: detail ? `启动器退出码 ${code}：${detail}` : `启动器退出码 ${code}`,
        });
        return;
      }
      const contract = evaluateServiceContract(stdout);
      if (!contract.ok) {
        finish(contract);
        return;
      }
      finish({ ok: true });
    });
  });
}

async function launchEmbeddedService(appId, entry) {
  if (wakingServices.has(appId)) {
    logLaunch(appId, 'service-wake-busy', { name: entry.name });
    return;
  }

  wakingServices.add(appId);
  const startedAt = Date.now();
  try {
    showServiceChrome(entry.name, `正在唤醒 ${entry.name}...`, false);

    if (entry.healthUrl) {
      const hot = await probeServiceHealth(entry.healthUrl);
      if (hot) {
        loadContentUrl(entry.targetUrl);
        logLaunch(appId, 'service-hot-open', {
          name: entry.name,
          targetUrl: entry.targetUrl,
          elapsedMs: Date.now() - startedAt,
        });
        return;
      }
    }

    if (!fs.existsSync(entry.path)) {
      const message = `启动器不存在：${entry.path}`;
      showServiceChrome(entry.name, `无法唤醒 ${entry.name}：${message}`, true);
      logLaunch(appId, 'service-wake-failed', {
        reason: 'launcher-missing',
        path: entry.path,
        elapsedMs: Date.now() - startedAt,
      });
      return;
    }

    const result = await spawnServiceLauncher(entry);
    if (result.ok) {
      loadContentUrl(entry.targetUrl);
      logLaunch(appId, 'service-cold-open', {
        name: entry.name,
        targetUrl: entry.targetUrl,
        elapsedMs: Date.now() - startedAt,
      });
      return;
    }

    showServiceChrome(entry.name, `无法唤醒 ${entry.name}：${result.message}`, true);
    logLaunch(appId, 'service-wake-failed', {
      reason: result.reason,
      message: result.message,
      elapsedMs: Date.now() - startedAt,
    });
  } catch (err) {
    showServiceChrome(entry.name, `无法唤醒 ${entry.name}：${err.message}`, true);
    logLaunch(appId, 'service-wake-failed', {
      reason: 'exception',
      message: err.message,
      elapsedMs: Date.now() - startedAt,
    });
  } finally {
    wakingServices.delete(appId);
  }
}

function handleTargetUrl(webContents, rawUrl, source) {
  const launch = parseLaunchRequest(rawUrl);
  if (!launch) {
    return false;
  }
  logLaunch(launch.appId, 'intercepted', { source, url: rawUrl });
  launchWhitelistedApp(webContents, launch.appId);
  return true;
}

function openExternalHttp(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    logEvent('external-protocol-blocked', { url, reason: 'invalid-url' });
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    logEvent('external-protocol-blocked', { url, protocol: parsed.protocol });
    return;
  }

  Promise.resolve(shell.openExternal(url)).catch((err) => {
    logEvent('open-external-failed', { url, message: err.message });
  });
}

function normalizeHostname(value) {
  return String(value).trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function matchHostRule(hostname, rule) {
  const host = normalizeHostname(hostname);
  const normalizedRule = normalizeHostname(rule);
  if (normalizedRule.startsWith('*.')) {
    const suffix = normalizedRule.slice(1);
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === normalizedRule;
}

function parseIpv4(hostname) {
  const host = normalizeHostname(hostname);
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    octets.push(octet);
  }
  return octets;
}

function isLoopbackHost(hostname) {
  const host = normalizeHostname(hostname);
  if (host === 'localhost' || host === '::1') return true;
  const octets = parseIpv4(host);
  return Boolean(octets) && octets[0] === 127;
}

function isPrivateIpv4(hostname) {
  const octets = parseIpv4(hostname);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return a === 192 && b === 168;
}

function hostMatchesList(hostname, rules) {
  if (!Array.isArray(rules)) return false;
  return rules.some((rule) => matchHostRule(hostname, rule));
}

function isInternalUrl(parsedUrl, overrideConfig) {
  const active = overrideConfig || config;
  if (!active || !parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
    return false;
  }
  const routing = active.routing || {};
  if (hostMatchesList(parsedUrl.hostname, routing.externalHosts)) {
    return false;
  }
  if (parsedUrl.origin === active.homarrOrigin) return true;
  if (routing.allowLoopback && isLoopbackHost(parsedUrl.hostname)) return true;
  if (routing.allowPrivateNetwork && isPrivateIpv4(parsedUrl.hostname)) return true;
  if (hostMatchesList(parsedUrl.hostname, routing.internalHosts)) return true;
  return Array.isArray(active.internalOrigins) && active.internalOrigins.includes(parsedUrl.origin);
}

function parseInternalOrigins(entries) {
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) {
    throw new Error('internalOrigins 必须是字符串数组。');
  }
  const internalOrigins = [];
  const seenOrigins = new Set();
  for (const entry of entries) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error('internalOrigins 中的每一项都必须是非空字符串。');
    }
    let originUrl;
    try {
      originUrl = new URL(entry);
    } catch {
      throw new Error(`internalOrigins 包含非法 URL：${entry}`);
    }
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
      throw new Error(`internalOrigins 仅允许 http 或 https：${entry}`);
    }
    if (!seenOrigins.has(originUrl.origin)) {
      seenOrigins.add(originUrl.origin);
      internalOrigins.push(originUrl.origin);
    }
  }
  return internalOrigins;
}

function parseHostRules(rules, label) {
  if (!Array.isArray(rules)) {
    throw new Error(`${label} 必须是字符串数组。`);
  }
  const result = [];
  const seen = new Set();
  for (const entry of rules) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error(`${label} 中的每一项都必须是非空字符串。`);
    }
    const rule = entry.trim().toLowerCase();
    if (/\s/.test(rule) || rule.includes('/') || rule.includes('://')) {
      throw new Error(`${label} 规则无效：${entry}`);
    }
    if (rule.startsWith('*.')) {
      const rest = rule.slice(2);
      if (!/^[a-z0-9.-]+$/.test(rest) || rest.startsWith('.') || rest.endsWith('.') || rest.includes('..')) {
        throw new Error(`${label} 通配规则无效：${entry}`);
      }
    } else if (!/^[a-z0-9.-]+$/.test(rule) || rule.startsWith('.') || rule.endsWith('.') || rule.includes('..')) {
      throw new Error(`${label} 主机名无效：${entry}`);
    }
    if (!seen.has(rule)) {
      seen.add(rule);
      result.push(rule);
    }
  }
  return result;
}

function parseRouting(routing) {
  if (!routing || typeof routing !== 'object' || Array.isArray(routing)) {
    throw new Error('routing 必须是对象。');
  }
  if (typeof routing.allowLoopback !== 'boolean') {
    throw new Error('routing.allowLoopback 必须是布尔值。');
  }
  if (typeof routing.allowPrivateNetwork !== 'boolean') {
    throw new Error('routing.allowPrivateNetwork 必须是布尔值。');
  }
  return {
    allowLoopback: routing.allowLoopback,
    allowPrivateNetwork: routing.allowPrivateNetwork,
    internalHosts: parseHostRules(routing.internalHosts, 'routing.internalHosts'),
    externalHosts: parseHostRules(routing.externalHosts, 'routing.externalHosts'),
  };
}

function contentWebPreferences() {
  return {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  };
}

function topbarWebPreferences() {
  return {
    preload: path.join(__dirname, 'topbar-preload.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    partition: 'familyos-topbar',
  };
}

function contentContents() {
  if (!contentView || contentView.webContents.isDestroyed()) return null;
  return contentView.webContents;
}

function parseContentUrl(rawUrl) {
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

function isHomarrOrigin(rawUrl) {
  const parsed = parseContentUrl(rawUrl);
  return Boolean(parsed && config && parsed.origin === config.homarrOrigin);
}

function shouldHideTopbar() {
  if (homarrReconnectActive) return true;
  if (serviceChromeActive) return false;
  const contents = contentContents();
  if (!contents) return true;
  return isHomarrOrigin(contents.getURL());
}

function layoutViews() {
  if (!mainWindow || mainWindow.isDestroyed() || !contentView) return;
  const { width, height } = mainWindow.getContentBounds();
  const hideTopbar = shouldHideTopbar();

  if (topbarView) {
    if (hideTopbar) {
      topbarView.setBounds({ x: 0, y: 0, width, height: 0 });
      if (typeof topbarView.setVisible === 'function') {
        topbarView.setVisible(false);
      }
    } else {
      topbarView.setBounds({ x: 0, y: 0, width, height: TOPBAR_HEIGHT });
      if (typeof topbarView.setVisible === 'function') {
        topbarView.setVisible(true);
      }
    }
  }

  if (hideTopbar) {
    contentView.setBounds({ x: 0, y: 0, width, height });
  } else {
    contentView.setBounds({
      x: 0,
      y: TOPBAR_HEIGHT,
      width,
      height: Math.max(0, height - TOPBAR_HEIGHT),
    });
  }
}

function getContentState() {
  const contents = contentContents();
  if (!contents) {
    return { title: serviceChromeTitle || 'Family OS', host: '', url: '', canGoBack: false };
  }
  const url = contents.getURL();
  const parsed = parseContentUrl(url);
  return {
    title: (serviceChromeActive && serviceChromeTitle) || contents.getTitle() || 'Family OS',
    host: parsed ? parsed.hostname : '',
    url,
    canGoBack: contents.canGoBack(),
  };
}

function pushTopbarState() {
  if (!topbarView || topbarView.webContents.isDestroyed()) return;
  const state = getContentState();
  if (mainWindow && !mainWindow.isDestroyed() && state.title) {
    mainWindow.setTitle(state.title);
  }
  topbarView.webContents.send('topbar:state', state);
}

function syncContentChrome() {
  const contents = contentContents();
  if (contents) {
    const url = contents.getURL();
    if (isHomarrOrigin(url)) {
      serviceChromeActive = false;
      serviceChromeTitle = null;
    } else if (parseContentUrl(url) && (url.startsWith('http:') || url.startsWith('https:'))) {
      serviceChromeTitle = null;
    }
  }
  layoutViews();
  pushTopbarState();
}

function loadContentUrl(url) {
  const contents = contentContents();
  if (!contents) return;
  homarrReconnectActive = false;
  clearReconnectTimer();
  if (isHomarrOrigin(url)) {
    serviceChromeActive = false;
    serviceChromeTitle = null;
  }
  contents.loadURL(url);
}

function goHome() {
  if (!config) return;
  serviceChromeActive = false;
  serviceChromeTitle = null;
  loadContentUrl(config.homarrUrl);
}

function goBack() {
  const contents = contentContents();
  if (!contents || !contents.canGoBack()) return;
  contents.goBack();
}

function goBackOrHome() {
  const contents = contentContents();
  if (!contents) return;
  if (contents.canGoBack()) {
    contents.goBack();
    return;
  }
  goHome();
}

function reloadContent() {
  const contents = contentContents();
  if (!contents) return;
  contents.reload();
}

async function hardReloadContent() {
  const contents = contentContents();
  if (!contents) return;
  const ses = contents.session;
  const pageUrl = contents.getURL();
  const parsed = parseContentUrl(pageUrl);
  const origin = parsed ? parsed.origin : null;
  const protocol = parsed ? parsed.protocol : null;

  try {
    await ses.clearCache();
    if (origin && (protocol === 'http:' || protocol === 'https:')) {
      await ses.clearStorageData({
        origin,
        storages: ['serviceworkers', 'cachestorage'],
      });
    }
  } catch (err) {
    logEvent('hard-reload-cache-failed', { url: pageUrl, origin, message: err.message });
  }

  if (contents.isDestroyed()) return;
  contents.reloadIgnoringCache();
  logEvent('hard-reload', { url: pageUrl, origin });
}

function isTopbarSender(event) {
  return Boolean(
    topbarView
    && !topbarView.webContents.isDestroyed()
    && event
    && event.sender === topbarView.webContents
  );
}

function registerTopbarIpc() {
  if (!ipcMain || topbarIpcRegistered) return;
  topbarIpcRegistered = true;
  ipcMain.handle('topbar:go-home', (event) => {
    if (!isTopbarSender(event)) return false;
    goHome();
    return true;
  });
  ipcMain.handle('topbar:go-back', (event) => {
    if (!isTopbarSender(event)) return false;
    goBack();
    return true;
  });
  ipcMain.handle('topbar:reload', (event) => {
    if (!isTopbarSender(event)) return false;
    reloadContent();
    return true;
  });
  ipcMain.handle('topbar:hard-reload', (event) => {
    if (!isTopbarSender(event)) return false;
    hardReloadContent();
    return true;
  });
}

function attachKeyboardShortcuts(webContents) {
  webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const ctrl = Boolean(input.control);
    const shift = Boolean(input.shift);
    const alt = Boolean(input.alt);
    const code = input.code;
    const key = input.key;

    if (code === 'F5' && ctrl && !alt) {
      event.preventDefault();
      hardReloadContent();
      return;
    }
    if ((code === 'F5' || key === 'F5') && !ctrl && !alt && !shift) {
      event.preventDefault();
      reloadContent();
      return;
    }
    if (ctrl && !alt && code === 'KeyR') {
      event.preventDefault();
      if (shift) hardReloadContent();
      else reloadContent();
      return;
    }
    if (alt && !ctrl && (code === 'Home' || key === 'Home')) {
      event.preventDefault();
      goHome();
      return;
    }
    if (alt && !ctrl && (code === 'ArrowLeft' || key === 'ArrowLeft' || key === 'Left')) {
      event.preventDefault();
      goBackOrHome();
    }
  });
}

function attachContentContextMenu(webContents) {
  webContents.on('context-menu', (_event, params) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const template = [
      { label: '返回看板首页', click: () => goHome() },
      { label: '刷新', click: () => reloadContent() },
      { label: '强制刷新（清缓存）', click: () => hardReloadContent() },
    ];
    const hasSelection = Boolean(params.selectionText && params.selectionText.trim());
    if (hasSelection || params.isEditable) {
      template.push({ type: 'separator' });
      if (hasSelection) {
        template.push({ role: 'copy', label: '复制' });
      }
      if (params.isEditable) {
        template.push({ role: 'paste', label: '粘贴' });
      }
      template.push({ role: 'selectAll', label: '全选' });
    }
    Menu.buildFromTemplate(template).popup({ window: mainWindow });
  });
}

function revealMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (config) createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function toggleMainWindowVisibility() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (config) createMainWindow();
    return;
  }
  if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
    mainWindow.hide();
    return;
  }
  revealMainWindow();
}

function onToggleShortcut() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (config) createMainWindow();
    return;
  }
  if (mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused()) {
    mainWindow.hide();
    return;
  }
  revealMainWindow();
}

function syncToggleShortcut(previousShortcut) {
  const nextShortcut = config.toggleShortcut;
  try {
    if (previousShortcut && previousShortcut !== nextShortcut && globalShortcut.isRegistered(previousShortcut)) {
      globalShortcut.unregister(previousShortcut);
    }
    if (globalShortcut.isRegistered(nextShortcut)) {
      return;
    }
    const registered = globalShortcut.register(nextShortcut, onToggleShortcut);
    if (!registered) {
      throw new Error(`快捷键「${nextShortcut}」注册失败，可能已被其他程序占用。`);
    }
  } catch (err) {
    let restored = null;
    if (previousShortcut && previousShortcut !== nextShortcut) {
      try {
        if (globalShortcut.register(previousShortcut, onToggleShortcut)) {
          restored = previousShortcut;
          config.toggleShortcut = previousShortcut;
        }
      } catch {
        restored = null;
      }
    }
    const line = JSON.stringify({
      time: new Date().toISOString(),
      status: 'shortcut-register-failed',
      shortcut: nextShortcut,
      restored,
      message: err.message,
    });
    console.warn(line);
    appendLogLine(line);
  }
}

function openDirectory(targetPath) {
  Promise.resolve(shell.openPath(targetPath)).then((errorMessage) => {
    if (!errorMessage) return;
    logEvent('open-path-failed', { path: targetPath, message: errorMessage });
    dialog.showErrorBox('Family OS', `无法打开目录：${errorMessage}`);
  }).catch((err) => {
    logEvent('open-path-failed', { path: targetPath, message: err.message });
    dialog.showErrorBox('Family OS', `无法打开目录：${err.message}`);
  });
}

function createTray() {
  const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
  tray = new Tray(icon);
  tray.setToolTip('Family OS');
  tray.setContextMenu(Menu.buildFromTemplate([
    {
      label: `Family OS ${APP_VERSION}`,
      enabled: false,
    },
    {
      label: '显示 / 隐藏主窗口',
      click: () => toggleMainWindowVisibility(),
    },
    {
      label: '返回看板首页',
      click: () => {
        revealMainWindow();
        goHome();
      },
    },
    {
      label: '清除缓存并刷新',
      click: () => {
        revealMainWindow();
        hardReloadContent();
      },
    },
    {
      label: '重新加载配置',
      click: () => reloadConfig(),
    },
    {
      label: '打开配置目录',
      click: () => openDirectory(path.dirname(getConfigPath())),
    },
    {
      label: '打开日志目录',
      click: () => {
        try {
          const logDir = getLogDir();
          fs.mkdirSync(logDir, { recursive: true });
          openDirectory(logDir);
        } catch (err) {
          console.error(`[family-os] 无法准备日志目录：${err.message}`);
          dialog.showErrorBox('Family OS', `无法打开日志目录：${err.message}`);
        }
      },
    },
    {
      label: app.isPackaged ? '开机自启动' : '开机自启动（仅安装版可用）',
      type: 'checkbox',
      enabled: app.isPackaged,
      checked: app.isPackaged ? Boolean(app.getLoginItemSettings().openAtLogin) : false,
      click: (menuItem) => {
        if (!app.isPackaged) return;
        try {
          app.setLoginItemSettings({ openAtLogin: menuItem.checked });
          logEvent('login-item-updated', { openAtLogin: menuItem.checked });
        } catch (err) {
          console.error(`[family-os] 无法更新开机自启动：${err.message}`);
          dialog.showErrorBox('Family OS', `无法更新开机自启动：${err.message}`);
        }
      },
    },
    {
      label: '退出 Family OS',
      click: () => {
        isQuitting = true;
        clearReconnectTimer();
        app.quit();
      },
    },
  ]));
  tray.on('click', () => toggleMainWindowVisibility());
}

function routeWindowOpen(webContents, url) {
  if (handleTargetUrl(webContents, url, 'setWindowOpenHandler')) {
    return { action: 'deny' };
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    openExternalHttp(url);
    return { action: 'deny' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    openExternalHttp(url);
    return { action: 'deny' };
  }

  if (hostMatchesList(parsed.hostname, config.routing.externalHosts)) {
    logEvent('external-host', { url, hostname: normalizeHostname(parsed.hostname) });
    openExternalHttp(url);
    return { action: 'deny' };
  }

  if (isInternalUrl(parsed)) {
    loadContentUrl(url);
    logEvent('internal-navigate', { url, origin: parsed.origin, hostname: normalizeHostname(parsed.hostname) });
    return { action: 'deny' };
  }

  openExternalHttp(url);
  return { action: 'deny' };
}

function wireInterceptor(webContents) {
  webContents.setWindowOpenHandler(({ url }) => routeWindowOpen(webContents, url));

  webContents.on('will-navigate', (event, url) => {
    if (handleTargetUrl(webContents, url, 'will-navigate')) {
      event.preventDefault();
      return;
    }

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      event.preventDefault();
      openExternalHttp(url);
      return;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      event.preventDefault();
      openExternalHttp(url);
      return;
    }

    if (hostMatchesList(parsed.hostname, config.routing.externalHosts)) {
      event.preventDefault();
      logEvent('external-host', { url, hostname: normalizeHostname(parsed.hostname) });
      openExternalHttp(url);
      return;
    }

    if (isInternalUrl(parsed)) {
      return;
    }

    event.preventDefault();
    openExternalHttp(url);
  });
}

function clearReconnectTimer() {
  if (!reconnectTimer) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function reconnectPageUrl() {
  const html = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>Family OS</title><style>html,body{margin:0;height:100%;background:#121417;color:#f4f1e7;font-family:"Segoe UI",sans-serif;}main{height:100%;display:flex;align-items:center;justify-content:center;}p{margin:0;font-size:18px;}</style></head><body><main><p>Family OS 后台服务启动中，正在自动重连...</p></main></body></html>';
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function scheduleHomarrReload() {
  clearReconnectTimer();
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    const contents = contentContents();
    if (isQuitting || !contents) return;
    contents.loadURL(config.homarrUrl);
  }, RECONNECT_DELAY_MS);
}

function attachHomarrReconnect(contents) {
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    if (typeof validatedURL === 'string' && validatedURL.startsWith('data:')) return;

    let failedOrigin = null;
    try {
      failedOrigin = new URL(validatedURL).origin;
    } catch {
      failedOrigin = null;
    }

    if (!failedOrigin || failedOrigin !== config.homarrOrigin) {
      logEvent('content-load-failed', { errorCode, errorDescription, url: validatedURL, origin: failedOrigin });
      return;
    }

    logEvent('homarr-load-failed', { errorCode, errorDescription, url: validatedURL });
    homarrReconnectActive = true;
    layoutViews();
    scheduleHomarrReload();
    contents.loadURL(reconnectPageUrl()).catch((err) => {
      console.error(`[family-os] 无法显示重连页：${err.message}`);
    });
  });
  contents.on('did-finish-load', () => {
    if (!isHomarrOrigin(contents.getURL())) return;
    homarrReconnectActive = false;
    clearReconnectTimer();
  });
}

function lockTopbar(contents) {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => {
    event.preventDefault();
  });
  attachKeyboardShortcuts(contents);
}

function attachContentView(contents) {
  wireInterceptor(contents);
  attachKeyboardShortcuts(contents);
  attachContentContextMenu(contents);
  attachHomarrReconnect(contents);
  contents.on('did-navigate', syncContentChrome);
  contents.on('did-navigate-in-page', syncContentChrome);
  contents.on('page-title-updated', syncContentChrome);
  contents.on('did-fail-load', (_event, _errorCode, _errorDescription, _validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    syncContentChrome();
  });
  contents.on('did-finish-load', syncContentChrome);
}

function createMainWindow() {
  if (!WebContentsView) {
    throw new Error('当前 Electron 版本不支持 WebContentsView，请升级至 Electron 30 或更高版本。');
  }

  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    autoHideMenuBar: true,
    backgroundColor: '#1a1b1e',
    title: 'Family OS',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const nextTopbarView = new WebContentsView({
    webPreferences: topbarWebPreferences(),
  });
  const nextContentView = new WebContentsView({
    webPreferences: contentWebPreferences(),
  });

  mainWindow = win;
  topbarView = nextTopbarView;
  contentView = nextContentView;

  win.contentView.addChildView(nextContentView);
  win.contentView.addChildView(nextTopbarView);

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });

  lockTopbar(nextTopbarView.webContents);
  attachContentView(nextContentView.webContents);

  nextTopbarView.webContents.on('did-finish-load', () => {
    pushTopbarState();
  });

  layoutViews();
  nextTopbarView.webContents.loadFile(path.join(__dirname, 'topbar.html'));
  nextContentView.webContents.loadURL(config.homarrUrl);

  win.on('resize', layoutViews);
  win.on('maximize', layoutViews);
  win.on('unmaximize', layoutViews);
  win.on('close', (event) => {
    if (config && config.minimizeToTrayOnClose && !isQuitting) {
      event.preventDefault();
      win.hide();
      return;
    }
    clearReconnectTimer();
  });
  win.on('closed', () => {
    clearReconnectTimer();
    if (mainWindow === win) {
      mainWindow = null;
      topbarView = null;
      contentView = null;
      homarrReconnectActive = false;
    }
  });

  return win;
}

function focusMainFromSecondInstance() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (config) createMainWindow();
    return;
  }
  if (!mainWindow.isVisible() || mainWindow.isMinimized()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
  }
  mainWindow.focus();
}

if (inElectron) {
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  registerTopbarIpc();

  app.on('second-instance', () => {
    focusMainFromSecondInstance();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    clearReconnectTimer();
  });

  app.whenReady().then(() => {
    try {
      ensurePackagedConfig();
      syncIntegrationGuide();
      config = loadConfig();
    } catch (err) {
      dialog.showErrorBox('Family OS 配置错误', err.message);
      isQuitting = true;
      app.quit();
      return;
    }

    createTray();
    createMainWindow();
    syncToggleShortcut(null);

    app.on('activate', () => {
      revealMainWindow();
    });
  });

  app.on('will-quit', () => {
    clearReconnectTimer();
    globalShortcut.unregisterAll();
    if (tray) {
      tray.destroy();
      tray = null;
    }
  });

  app.on('window-all-closed', () => {
    if (isQuitting) return;
    if (config && config.minimizeToTrayOnClose) return;
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
}

module.exports = {
  matchHostRule,
  isLoopbackHost,
  isPrivateIpv4,
  isInternalUrl,
  parseAppEntry,
};
