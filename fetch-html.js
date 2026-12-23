import { lookup as dnsLookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { Agent, buildConnector, errors, fetch } from 'undici';
import sniffHtmlEncoding from 'html-encoding-sniffer';
import { Impit } from 'impit';
import { Server as ProxyServer } from 'proxy-chain';

export const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const USER_AGENT = 'Mozilla/5.0 (compatible; defuddle-server/1.0)';
const HTML_CONTENT_TYPES = ['text/html', 'application/xhtml+xml'];

export function blockListOf(networks) {
  const blockList = new BlockList();
  networks.forEach(([address, prefix, type]) => blockList.addSubnet(address, prefix, type));
  return blockList;
}

export const privateNetworks = blockListOf([
  ['0.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
  ['::', 128, 'ipv6'],
  ['::1', 128, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6'],
]);

export const noNetworks = new BlockList();

export class UpstreamError extends Error {
  statusCode = 502;
}

export class BlockedAddressError extends Error {
  statusCode = 403;
}

function guardAddresses(blockedNetworks) {
  function assertAllowed(address) {
    const family = isIP(address) === 6 ? 'ipv6' : 'ipv4';

    if (blockedNetworks.check(address, family)) {
      throw new BlockedAddressError(`Fetching from ${address} is not allowed`);
    }
  }

  // Connecting to an IP address skips `lookup`, so it has to be checked separately.
  function assertAllowedHost(hostname) {
    const host = hostname.replace(/^\[|\]$/g, '');

    if (isIP(host)) assertAllowed(host);
  }

  function lookupPreferringIpv4(hostname, options, callback) {
    dnsLookup(hostname, { ...options, family: 4, all: true }, (ipv4Error, ipv4Addresses) => {
      if (!ipv4Error) return callback(null, ipv4Addresses);
      dnsLookup(hostname, { ...options, family: 6, all: true }, callback);
    });
  }

  function lookup(hostname, options, callback) {
    lookupPreferringIpv4(hostname, options, (error, addresses) => {
      try {
        if (error) throw error;
        addresses.forEach(({ address }) => assertAllowed(address));
      } catch (lookupError) {
        return callback(lookupError);
      }

      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  }

  return { assertAllowedHost, lookup };
}

function connectToAllowedAddressesOnly({ assertAllowedHost, lookup }) {
  const connect = buildConnector({ lookup });

  return (options, callback) => {
    try {
      assertAllowedHost(options.hostname);
    } catch (blocked) {
      return callback(blocked);
    }

    connect(options, callback);
  };
}

function assertIsHtml(response) {
  const contentType = response.headers.get('content-type') ?? '';

  if (!HTML_CONTENT_TYPES.some((type) => contentType.includes(type))) {
    throw new UpstreamError(`Expected an HTML page but got "${contentType}"`);
  }
}

function decodeHtml(bytes, contentType) {
  const encoding = sniffHtmlEncoding(bytes, {
    transportLayerEncodingLabel: contentType.match(/charset=([^;]+)/i)?.[1],
    defaultEncoding: 'UTF-8',
  });

  return new TextDecoder(encoding).decode(bytes);
}

function pageTooLarge() {
  return new UpstreamError(`Page is larger than ${MAX_PAGE_BYTES} bytes`);
}

async function readUpToPageLimit(stream) {
  const chunks = [];
  let size = 0;

  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_PAGE_BYTES) throw pageTooLarge();
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

function explain(error, url) {
  const cause = error.cause ?? error;

  if (error instanceof UpstreamError || cause instanceof BlockedAddressError) return cause;
  if (cause instanceof errors.ResponseExceededMaxSizeError) return pageTooLarge();

  return new UpstreamError(`Fetching ${url} failed: ${cause.message}`);
}

// Some sites refuse Node's TLS and HTTP/2 handshake, whatever the headers say. impit imitates a
// browser's, but has no DNS hook, so it connects through a local proxy which checks every address.
function createBrowserClient({ assertAllowedHost, lookup }) {
  let started;

  async function start() {
    const proxy = new ProxyServer({
      host: '127.0.0.1',
      port: 0,
      prepareRequestFunction: ({ hostname }) => {
        assertAllowedHost(hostname);
        return { dnsLookup: lookup };
      },
    });
    await proxy.listen();

    const impit = new Impit({
      browser: 'firefox',
      proxyUrl: `http://127.0.0.1:${proxy.port}`,
      timeout: FETCH_TIMEOUT_MS,
    });

    return { proxy, impit };
  }

  async function fetchAsBrowser(url, language) {
    started ??= start();
    const { impit } = await started;

    return impit.fetch(url, { headers: { ...(language && { 'Accept-Language': language }) } });
  }

  async function close() {
    if (!started) return;

    const { proxy } = await started;
    await proxy.close(true);
  }

  return { fetch: fetchAsBrowser, close };
}

export function createHtmlFetcher({ blockedNetworks = privateNetworks } = {}) {
  const guard = guardAddresses(blockedNetworks);
  const dispatcher = new Agent({
    connect: connectToAllowedAddressesOnly(guard),
    maxResponseSize: MAX_PAGE_BYTES,
  });
  const browser = createBrowserClient(guard);

  async function retryAsBrowser(url, language, log) {
    try {
      const response = await browser.fetch(url, language);

      if (!response.ok) throw new UpstreamError(`status ${response.status}`);

      assertIsHtml(response);
      const bytes = await readUpToPageLimit(response.body);
      log?.info({ url }, 'Fetched as a browser after a 403');

      return decodeHtml(bytes, response.headers.get('content-type'));
    } catch (error) {
      log?.warn({ url, reason: error.message }, 'Retry as a browser after a 403 failed');
      throw new UpstreamError(`Fetching ${url} failed with status 403, retry as a browser failed: ${error.message}`);
    }
  }

  async function fetchHtml(url, language, log) {
    const headers = {
      'User-Agent': USER_AGENT,
      Accept: HTML_CONTENT_TYPES.join(','),
      ...(language && { 'Accept-Language': language }),
    };

    try {
      const response = await fetch(url, { headers, dispatcher, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

      if (response.status === 403) {
        await response.body?.cancel();
        return await retryAsBrowser(url, language, log);
      }

      if (!response.ok) {
        throw new UpstreamError(`Fetching ${url} failed with status ${response.status}`);
      }

      assertIsHtml(response);
      const bytes = new Uint8Array(await response.arrayBuffer());

      return decodeHtml(bytes, response.headers.get('content-type'));
    } catch (error) {
      throw explain(error, url);
    }
  }

  async function close() {
    await Promise.all([
      dispatcher.close(),
      browser.close(),
    ]);
  }

  return { fetchHtml, close };
}
