import {timingSafeEqual} from 'node:crypto';
import {createServer} from 'node:http';

const HOST = '127.0.0.1';
const CALLBACK = '/oauth/callback';
const ALLOWED = new Set(['state', 'code', 'error', 'error_description', 'error_uri', 'scope', 'authuser', 'prompt', 'iss']);

function response(res, valid) {
  res.writeHead(valid ? 200 : 400, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
  }).end(valid ? 'Return to Manager for the result on your tablet.' : 'Consent response refused.');
}

function checked(req, port, expected) {
  const host = `${HOST}:${port}`;
  const lengths = req.headersDistinct['content-length'];
  const hosts = req.headersDistinct.host;
  if (req.method !== 'GET' || req.socket.remoteAddress !== HOST || hosts?.length !== 1 || hosts[0] !== host ||
      req.headersDistinct['transfer-encoding'] || lengths && (lengths.length !== 1 || lengths[0] !== '0') ||
      !req.url?.startsWith(CALLBACK + '?') || req.url.length > 8192) return undefined;
  const query = new URL(req.url, `http://${host}`).searchParams;
  const keys = [...query.keys()];
  const state = query.get('state');
  if (!keys.every(key => ALLOWED.has(key)) || new Set(keys).size !== keys.length ||
      query.has('iss') && query.get('iss') !== 'https://accounts.google.com' ||
      query.has('code') === query.has('error') || !/^[a-f0-9]{64}$/.test(state ?? '') ||
      !timingSafeEqual(Buffer.from(state), Buffer.from(expected))) return undefined;
  if (query.has('error')) return null;
  if (query.has('error_description') || query.has('error_uri')) return undefined;
  const code = query.get('code');
  return /^[!-~]{1,4096}$/.test(code ?? '') ? {state, code} : undefined;
}

// Only the original bound success or denial consumes this localhost listener.
export async function tabletDriveCallback(deliver, signal) {
  let url = null, state = null, liveUntil = 0, port, consumed = false;
  const server = createServer({maxHeaderSize: 8192}, (req, res) => {
    const proof = !consumed && state && Date.now() < liveUntil ? checked(req, port, state) : undefined;
    if (proof === undefined) return response(res, false);
    consumed = true;
    url = null;
    state = null;
    server.close();
    let delivered = false;
    const relay = () => {
      if (delivered) return;
      delivered = true;
      void Promise.resolve().then(() => deliver(proof)).catch(() => {});
    };
    res.once('finish', relay);
    res.once('close', relay);
    response(res, true);
  });
  server.requestTimeout = 3000;
  server.headersTimeout = 3000;
  server.maxHeadersCount = 32;
  server.maxRequestsPerSocket = 1;
  server.maxConnections = 4;
  server.setTimeout(3000, socket => socket.destroy());

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({host: HOST, port: 0, exclusive: true, signal}, resolve);
    });
    port = server.address().port;
    if (signal.aborted || port < 1024) throw Error('Consent listener unavailable');
  } catch (error) {
    server.close();
    server.closeAllConnections();
    throw error;
  }
  return {
    port,
    arm(authorizationUrl, expiresAt) {
      if (consumed || state !== null || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
        throw Error('Consent listener unavailable');
      }
      state = new URL(authorizationUrl).searchParams.get('state');
      if (!/^[a-f0-9]{64}$/.test(state ?? '')) throw Error('Consent state refused');
      url = authorizationUrl;
      liveUntil = expiresAt;
    },
    owns(authorizationUrl) { return !consumed && url === authorizationUrl && Date.now() < liveUntil; },
    close() {
      consumed = true;
      state = null;
      url = null;
      server.close();
      server.closeAllConnections();
    },
  };
}
