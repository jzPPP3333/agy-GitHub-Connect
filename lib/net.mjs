/**
 * agy-connect — portable zero-dependency trusted network layer.
 *
 * Ported & enhanced from Moon-shiyue/dsh-github-connect/lib/net.js:
 *  - Zero external npm packages (pure Node.js built-in http/https/tls, no undici install needed).
 *  - Proxy resolution order:
 *      1. Explicit plugin config (`proxy: 'auto' | 'direct' | 'http://host:port'`, `noProxy`)
 *      2. Environment variables (`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY`, case-insensitive)
 *      3. OS system proxy: Windows WinINET registry OR macOS `scutil --proxy`
 *      4. Direct connection (with automatic graceful fallback if a configured local proxy is offline)
 *  - System CA trust store:
 *      - Windows: exports CurrentUser + LocalMachine Root/CA certificates via PowerShell (30-day disk cache)
 *      - macOS / Linux: reads standard system CA bundles (/etc/ssl/cert.pem, /etc/ssl/certs/ca-certificates.crt, etc.)
 *      - Merged on top of Node's built-in `tls.rootCertificates` so TLS-intercepting proxies work out of the box.
 */
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_NO_PROXY = ['127.0.0.1', 'localhost', '::1'];
const CA_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const UNIX_CA_PATHS = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/ca-bundle.pem',
  '/etc/pki/tls/cacert.pem',
  '/etc/ssl/cert.pem',
];

/** Split a NO_PROXY string or array into clean host patterns. */
export function parseNoProxy(raw) {
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => parseNoProxy(item));
  }
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  return raw
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

/**
 * Standard NO_PROXY host matching: `*`, exact host, `host:port`, `.domain` suffix, or subdomain suffix.
 */
export function bypassesProxy(host, noProxy) {
  const h = String(host || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!h) return false;
  for (const entry of noProxy || []) {
    const e = String(entry || '').toLowerCase().trim();
    if (!e || e === '0.0.0.0') continue;
    if (e === '*') return true;
    const bare = e.split(':')[0];
    if (bare === h) return true;
    if (e.startsWith('.')) {
      if (h === e.slice(1) || h.endsWith(e)) return true;
    } else if (h.endsWith('.' + bare)) {
      return true;
    }
  }
  return false;
}

/** Normalize a proxy setting ("127.0.0.1:7890" -> "http://127.0.0.1:7890", "direct" -> undefined). */
export function normalizeProxyUrl(proxy) {
  if (typeof proxy !== 'string') return undefined;
  const value = proxy.trim();
  if (value === '' || value.toLowerCase() === 'direct' || value.toLowerCase() === 'none') {
    return undefined;
  }
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
}

/** Read proxy environment variables (lowercase wins, uppercase fallback, matching curl/undici). */
export function envProxy() {
  const read = (name) => process.env[name.toLowerCase()] ?? process.env[name] ?? undefined;
  return {
    https: read('HTTPS_PROXY'),
    http: read('HTTP_PROXY'),
    all: read('ALL_PROXY'),
    noProxy: parseNoProxy(process.env.no_proxy ?? process.env.NO_PROXY ?? ''),
  };
}

/** Windows system proxy from WinINET Internet Settings registry. */
export async function winSystemProxy() {
  if (process.platform !== 'win32') return undefined;
  try {
    const { stdout } = await execFileAsync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable'],
      { windowsHide: true, timeout: 4000 },
    );
    if (!/0x1\s*$/i.test(String(stdout).trim())) return undefined;
  } catch {
    return undefined;
  }
  try {
    const { stdout } = await execFileAsync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'],
      { windowsHide: true, timeout: 4000 },
    );
    const line = String(stdout)
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .find((entry) => /ProxyServer\s+REG_SZ\s+/i.test(entry));
    if (!line) return undefined;
    const server = line.replace(/^.*REG_SZ\s+/i, '').trim();
    if (!server || server.toLowerCase() === 'none') return undefined;
    for (const part of server.split(';')) {
      const m = /^(?:https|http|all)=([^:]+:\d+)$/i.exec(part.trim());
      if (m) return `http://${m[1]}`;
    }
    if (/^[^:]+:\d+$/.test(server)) return `http://${server}`;
  } catch {
    /* ignore */
  }
  return undefined;
}

/** macOS system proxy from `scutil --proxy`. */
export async function macSystemProxy() {
  if (process.platform !== 'darwin') return undefined;
  try {
    const { stdout } = await execFileAsync('scutil', ['--proxy'], { timeout: 2500 });
    const text = String(stdout);
    const httpsEnable = /HTTPSEnable\s*:\s*1/.test(text);
    const httpsHost = /HTTPSProxy\s*:\s*([^\s]+)/.exec(text)?.[1];
    const httpsPort = /HTTPSPort\s*:\s*(\d+)/.exec(text)?.[1];
    if (httpsEnable && httpsHost && httpsPort) return `http://${httpsHost}:${httpsPort}`;
    const httpEnable = /HTTPEnable\s*:\s*1/.test(text);
    const httpHost = /HTTPProxy\s*:\s*([^\s]+)/.exec(text)?.[1];
    const httpPort = /HTTPPort\s*:\s*(\d+)/.exec(text)?.[1];
    if (httpEnable && httpHost && httpPort) return `http://${httpHost}:${httpPort}`;
  } catch {
    /* ignore */
  }
  return undefined;
}

/**
 * Resolve the HTTP(S) proxy URL for a target hostname.
 * @param {string} host
 * @param {{ proxy?: string, noProxy?: string | string[] }} config
 */
export async function resolveProxy(host, config = {}) {
  const mode = typeof config?.proxy === 'string' && config.proxy.trim() !== '' ? config.proxy.trim() : 'auto';
  if (mode.toLowerCase() === 'direct' || mode.toLowerCase() === 'none') return undefined;
  if (mode.toLowerCase() !== 'auto') {
    const noProxy = [...DEFAULT_NO_PROXY, ...parseNoProxy(config?.noProxy)];
    if (bypassesProxy(host, noProxy)) return undefined;
    return normalizeProxyUrl(mode);
  }

  const env = envProxy();
  const noProxy = [...DEFAULT_NO_PROXY, ...parseNoProxy(config?.noProxy), ...env.noProxy];
  if (bypassesProxy(host, noProxy)) return undefined;
  const candidate = env.https ?? env.http ?? env.all ?? (await winSystemProxy()) ?? (await macSystemProxy());
  return normalizeProxyUrl(candidate);
}

// ── System CA trust bundle ─────────────────────────────────────────────────

let caPemMemo = null; // string | undefined | null (uninitialized)

function defaultCaCacheFile(cacheDir = '') {
  const base =
    cacheDir ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'github-connect');
  return path.join(base, '.github-ca-cache.pem');
}

function unixSystemCaPem() {
  if (process.platform === 'win32') return undefined;
  for (const p of UNIX_CA_PATHS) {
    try {
      if (fs.existsSync(p)) {
        const content = fs.readFileSync(p, 'utf8');
        if (content.includes('BEGIN CERTIFICATE')) return content;
      }
    } catch {
      /* try next */
    }
  }
  return undefined;
}

async function winSystemCaPem() {
  const script = `
$sb = New-Object System.Text.StringBuilder
foreach ($loc in 'CurrentUser', 'LocalMachine') {
  foreach ($storeName in 'Root', 'CA') {
    $store = New-Object System.Security.Cryptography.X509Certificates.X509Store($storeName, $loc)
    try {
      $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
      foreach ($cert in $store.Certificates) {
        [void]$sb.AppendLine('-----BEGIN CERTIFICATE-----')
        [void]$sb.AppendLine([Convert]::ToBase64String($cert.RawData, [System.Base64FormattingOptions]::InsertLineBreaks))
        [void]$sb.AppendLine('-----END CERTIFICATE-----')
      }
    } catch { } finally { try { $store.Dispose() } catch { } }
  }
}
$sb.ToString()
`;
  try {
    const { stdout } = await execFileAsync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 18000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
    );
    if (typeof stdout === 'string' && stdout.includes('BEGIN CERTIFICATE')) return stdout;
  } catch {
    /* fallback to Node defaults */
  }
  return undefined;
}

export async function systemCaPem(cacheDir = '') {
  if (caPemMemo !== null) return caPemMemo;
  const cacheFile = defaultCaCacheFile(cacheDir);
  try {
    if (fs.existsSync(cacheFile) && Date.now() - fs.statSync(cacheFile).mtimeMs < CA_CACHE_MAX_AGE_MS) {
      const cached = fs.readFileSync(cacheFile, 'utf8');
      if (cached.includes('BEGIN CERTIFICATE')) {
        caPemMemo = cached;
        return caPemMemo;
      }
    }
  } catch {
    /* ignore */
  }
  const pem = process.platform === 'win32' ? await winSystemCaPem() : unixSystemCaPem();
  if (typeof pem === 'string' && pem.includes('BEGIN CERTIFICATE')) {
    caPemMemo = pem;
    if (process.platform === 'win32') {
      try {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        fs.writeFileSync(cacheFile, pem, 'utf8');
      } catch {
        /* best effort */
      }
    }
    return caPemMemo;
  }
  caPemMemo = undefined;
  return undefined;
}

export async function diagnoseNetwork(config = {}, cacheDir = '') {
  const proxy = await resolveProxy('api.github.com', config);
  const ca = await systemCaPem(cacheDir);
  return {
    platform: process.platform,
    proxyMode: config?.proxy || 'auto',
    resolvedProxy: proxy || null,
    systemCaLoaded: Boolean(ca),
  };
}

let caBundleMemo = null; // cached merged array [...tls.rootCertificates, extraCa]
let caBundleSource = null;

function resolveMergedCa(extraCa) {
  if (!extraCa) return undefined;
  if (caBundleMemo && caBundleSource === extraCa) return caBundleMemo;
  caBundleSource = extraCa;
  caBundleMemo = [...tls.rootCertificates, extraCa];
  return caBundleMemo;
}

/**
 * Perform an HTTPS request to GitHub with automatic HTTP CONNECT proxy & system CA trust.
 * Gracefully falls back to direct connection if a local proxy refuses/fails to connect.
 */
export async function githubRequest(
  urlStr,
  { method = 'GET', headers = {}, body = undefined, timeoutMs = 25000, signal = undefined, maxRedirects = 3 } = {},
  config = {},
) {
  const initialOrigin = new URL(urlStr).origin;
  let currentUrl = urlStr;
  let currentMethod = method;
  let currentBody = body;
  let currentHeaders = { ...headers };

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res = await githubRequestOnce(
      currentUrl,
      { method: currentMethod, headers: currentHeaders, body: currentBody, timeoutMs, signal },
      config,
    );
    if ([301, 302, 303, 307, 308].includes(res.status) && hop < maxRedirects) {
      const loc = res.headers.get('location');
      if (!loc) return res;
      const nextUrl = new URL(loc, currentUrl);
      if (nextUrl.origin !== initialOrigin) {
        delete currentHeaders.Authorization;
        delete currentHeaders.authorization;
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
        delete currentHeaders['Content-Type'];
        delete currentHeaders['content-type'];
        delete currentHeaders['Content-Length'];
        delete currentHeaders['content-length'];
      }
      currentUrl = nextUrl.toString();
      continue;
    }
    return res;
  }
  throw new Error('GitHub 请求重定向次数过多');
}

async function githubRequestOnce(
  urlStr,
  { method = 'GET', headers = {}, body = undefined, timeoutMs = 25000, signal = undefined } = {},
  config = {},
) {
  const target = new URL(urlStr);
  const proxyStr = await resolveProxy(target.hostname, config);
  const extraCa = await systemCaPem(config?.cacheDir || '');
  const ca = resolveMergedCa(extraCa);
  const payload =
    body === undefined || body === null
      ? null
      : typeof body === 'string'
        ? Buffer.from(body, 'utf8')
        : Buffer.from(body);

  const reqHeaders = { ...headers };
  if (payload && reqHeaders['Content-Length'] === undefined && reqHeaders['content-length'] === undefined) {
    reqHeaders['Content-Length'] = String(payload.byteLength);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeReq = null;
    let timer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      try {
        activeReq?.destroy();
      } catch {
        /* ignore */
      }
      finishErr(new Error('请求已取消'));
    };

    if (signal?.aborted) {
      finishErr(new Error('请求已取消'));
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      try {
        activeReq?.destroy();
      } catch {
        /* ignore */
      }
      finishErr(new Error(`连接 GitHub 超时（>${timeoutMs}ms）`));
    }, timeoutMs);

    const sendOverSocket = (socket) => {
      if (settled) {
        try {
          socket?.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      const req = https.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || 443,
          path: target.pathname + target.search,
          method,
          headers: reqHeaders,
          ...(ca ? { ca } : {}),
          servername: target.hostname,
          ...(socket ? { socket, agent: false } : {}),
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            if (settled) return;
            settled = true;
            cleanup();
            const rawText = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode || 0;
            resolve({
              ok: status >= 200 && status < 300,
              status,
              headers: {
                get: (k) => {
                  const v = res.headers[String(k).toLowerCase()];
                  return Array.isArray(v) ? v.join(', ') : (v ?? null);
                },
              },
              text: async () => rawText,
              json: async () => JSON.parse(rawText),
            });
          });
        },
      );
      activeReq = req;
      req.on('error', finishErr);
      if (payload) req.write(payload);
      req.end();
    };

    if (!proxyStr || !/^https?:\/\//i.test(proxyStr)) {
      sendOverSocket(null);
      return;
    }

    let proxyUrl;
    try {
      proxyUrl = new URL(proxyStr);
    } catch {
      sendOverSocket(null);
      return;
    }

    const connectHeaders = { Host: `${target.hostname}:${target.port || 443}` };
    if (proxyUrl.username) {
      const basic = Buffer.from(
        `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password || '')}`,
      ).toString('base64');
      connectHeaders['Proxy-Authorization'] = `Basic ${basic}`;
    }

    const connectReq = http.request({
      host: proxyUrl.hostname,
      port: Number(proxyUrl.port) || 8080,
      method: 'CONNECT',
      path: `${target.hostname}:${target.port || 443}`,
      headers: connectHeaders,
      timeout: Math.min(4000, timeoutMs),
    });
    activeReq = connectReq;

    let tunnelHandedOff = false;
    const fallbackDirect = () => {
      if (settled || tunnelHandedOff) return;
      tunnelHandedOff = true;
      sendOverSocket(null);
    };

    connectReq.on('connect', (res, socket, head) => {
      if (settled) {
        try {
          socket?.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      if (res.statusCode !== 200) {
        try {
          socket?.destroy();
        } catch {
          /* ignore */
        }
        fallbackDirect();
        return;
      }
      tunnelHandedOff = true;
      if (head && head.length > 0) socket.unshift(head);
      sendOverSocket(socket);
    });

    connectReq.on('timeout', () => {
      try {
        connectReq.destroy();
      } catch {
        /* ignore */
      }
      fallbackDirect();
    });

    connectReq.on('error', () => {
      fallbackDirect();
    });

    connectReq.end();
  });
}
