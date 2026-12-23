import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import buildApp from '../app.js';
import { blockListOf } from '../fetch-html.js';

const articleHtml = `
<html>
  <head>
    <title>Hello World</title>
    <meta name="author" content="Jane Doe">
  </head>
  <body>
    <nav>Menu</nav>
    <article>
      <h1>Hello World</h1>
      <p>This is the main article content, long enough to be picked up as the primary content of the page.</p>
    </article>
    <footer>Footer</footer>
  </body>
</html>`;

const latin1ArticleHtml = articleHtml.replace('Hello World', 'Café Crème');

const hugeBody = 'x'.repeat(6 * 1024 * 1024);

const fakeWebsitePages = {
  '/article': { contentType: 'text/html', body: articleHtml },
  '/empty': { contentType: 'text/html', body: '' },
  '/missing': { status: 404, contentType: 'text/html', body: articleHtml },
  '/document.pdf': { contentType: 'application/pdf', body: '%PDF-1.4' },
  '/huge': { contentType: 'text/html', body: hugeBody },
  '/huge-declared': { contentType: 'text/html', body: hugeBody, contentLength: hugeBody.length },
  '/redirect': { status: 302, location: '/article' },
  '/redirect-to-blocked': { status: 302, location: 'http://127.0.0.2/article' },
  '/redirect-to-file': { status: 302, location: 'file:///etc/passwd' },
  '/redirect-loop': { status: 302, location: '/redirect-loop' },
  '/bots-refused': { botStatus: 403, contentType: 'text/html', body: articleHtml },
  '/everyone-refused': { status: 403, contentType: 'text/html', body: articleHtml },
  '/bots-refused-huge': { botStatus: 403, contentType: 'text/html', body: hugeBody },
  '/bots-refused-pdf': { botStatus: 403, contentType: 'application/pdf', body: '%PDF-1.4' },
  '/bots-refused-then-redirect': { botStatus: 403, status: 302 },
  '/latin1-header': {
    contentType: 'text/html; charset=windows-1252',
    body: Buffer.from(latin1ArticleHtml, 'latin1'),
  },
  '/latin1-meta': {
    contentType: 'text/html',
    body: Buffer.from(latin1ArticleHtml.replace('<head>', '<head><meta charset="windows-1252">'), 'latin1'),
  },
};

const app = buildApp({ blockedNetworks: blockListOf([['127.0.0.2', 32, 'ipv4']]) });
const appBlockingPrivateNetworks = buildApp();
let lastRequestHeaders;

let receivedUserAgents = [];
let redirectTarget;

const fakeWebsite = createServer((request, response) => {
  lastRequestHeaders = request.headers;
  receivedUserAgents.push(request.headers['user-agent']);
  const page = fakeWebsitePages[request.url];
  const isBot = request.headers['user-agent'].includes('defuddle-server');
  const status = (isBot && page.botStatus) || page.status || 200;
  const location = page.location ?? (status === 302 && redirectTarget);
  const headers = {
    ...(page.contentType && { 'content-type': page.contentType }),
    ...(page.contentLength && { 'content-length': page.contentLength }),
    ...(location && { location }),
  };
  response.writeHead(status, headers).end(page.body);
});

// Stands in for an address which only turns out to be private after the first request, as with
// DNS rebinding: loopback is blocked as soon as `isBlocked` says so.
function appBlockingLoopbackWhen(isBlocked) {
  return buildApp({ blockedNetworks: { check: () => isBlocked() } });
}

let tcpConnections = 0;
const tcpServer = createTcpServer((socket) => {
  tcpConnections += 1;
  socket.destroy();
});

let fakeWebsiteUrl;

before(async () => {
  await new Promise((resolve) => fakeWebsite.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
  fakeWebsiteUrl = `http://127.0.0.1:${fakeWebsite.address().port}`;
});

after(async () => {
  await app.close();
  await appBlockingPrivateNetworks.close();
  fakeWebsite.closeAllConnections();
  await new Promise((resolve) => fakeWebsite.close(resolve));
  await new Promise((resolve) => tcpServer.close(resolve));
});

function postParse(body) {
  return app.inject({ method: 'POST', url: '/parse', payload: body });
}

test('health check reports ok', async () => {
  const response = await app.inject('/health');

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { status: 'ok' });
});

test('extracts the article from raw html', async () => {
  const response = await postParse({ html: articleHtml });
  const result = response.json();

  assert.equal(response.statusCode, 200);
  assert.equal(result.title, 'Hello World');
  assert.equal(result.author, 'Jane Doe');
  assert.match(result.content, /main article content/);
  assert.doesNotMatch(result.content, /Menu|Footer/);
  assert.equal(typeof result.wordCount, 'number');
});

test('accepts empty html', async () => {
  const response = await postParse({ html: '' });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().wordCount, 0);
});

test('extracts content from an html fragment', async () => {
  const response = await postParse({ html: '<p>Just a fragment without html or body tags</p>' });

  assert.equal(response.statusCode, 200);
  assert.match(response.json().content, /Just a fragment/);
});

test('extracts title and content from html without an html tag', async () => {
  const response = await postParse({ html: '<title>No Html Tag</title><p>Text right after the title</p>' });
  const result = response.json();

  assert.equal(response.statusCode, 200);
  assert.equal(result.title, 'No Html Tag');
  assert.match(result.content, /Text right after the title/);
});

test('extracts content from a fetched page with an empty body', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/empty` });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().wordCount, 0);
});

test('passes options through to defuddle', async () => {
  const response = await postParse({ html: articleHtml, options: { markdown: true } });

  assert.equal(response.statusCode, 200);
  assert.doesNotMatch(response.json().content, /<p>/);
});

test('fetches and extracts the article from a url', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/article` });
  const result = response.json();

  assert.equal(response.statusCode, 200);
  assert.equal(result.title, 'Hello World');
  assert.equal(result.domain, '127.0.0.1');
});

test('identifies itself and asks for html when fetching', async () => {
  await postParse({ url: `${fakeWebsiteUrl}/article`, options: { language: 'de' } });

  assert.match(lastRequestHeaders['user-agent'], /defuddle-server/);
  assert.match(lastRequestHeaders.accept, /text\/html/);
  assert.equal(lastRequestHeaders['accept-language'], 'de');
});

test('decodes pages using the charset from the content-type header', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/latin1-header` });

  assert.equal(response.json().title, 'Café Crème');
});

test('decodes pages using the charset from a meta tag', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/latin1-meta` });

  assert.equal(response.json().title, 'Café Crème');
});

test('responds with 502 when the website returns an error', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/missing` });

  assert.equal(response.statusCode, 502);
});

test('retries as a browser when the website refuses with 403', async () => {
  receivedUserAgents = [];

  const response = await postParse({ url: `${fakeWebsiteUrl}/bots-refused`, options: { language: 'de' } });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().title, 'Hello World');
  assert.equal(receivedUserAgents.length, 2);
  assert.match(receivedUserAgents[1], /Firefox/);
  assert.equal(lastRequestHeaders['accept-language'], 'de');
});

test('does not retry other error statuses', async () => {
  receivedUserAgents = [];

  await postParse({ url: `${fakeWebsiteUrl}/missing` });

  assert.equal(receivedUserAgents.length, 1);
});

test('responds with 502 when the website refuses the browser retry too', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/everyone-refused` });

  assert.equal(response.statusCode, 502);
  assert.match(response.json().message, /failed with status 403, retry as a browser failed: status 403/);
});

test('applies the page size limit to the browser retry', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/bots-refused-huge` });

  assert.equal(response.statusCode, 502);
  assert.match(response.json().message, /larger than/);
});

test('accepts only html from the browser retry', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/bots-refused-pdf` });

  assert.equal(response.statusCode, 502);
  assert.match(response.json().message, /application\/pdf/);
});

for (const host of ['127.0.0.1', 'localhost']) {
  test(`the browser retry does not connect to ${host} once it is blocked`, async () => {
    receivedUserAgents = [];
    const rebindingApp = appBlockingLoopbackWhen(() => receivedUserAgents.length > 0);
    const url = `${fakeWebsiteUrl.replace('127.0.0.1', host)}/bots-refused`;

    const response = await rebindingApp.inject({ method: 'POST', url: '/parse', payload: { url } });
    await rebindingApp.close();

    assert.equal(response.statusCode, 502);
    assert.equal(receivedUserAgents.length, 1);
  });
}

test('the browser retry does not follow a redirect to a blocked address', async () => {
  receivedUserAgents = [];
  tcpConnections = 0;
  redirectTarget = `https://localhost:${tcpServer.address().port}/article`;
  const rebindingApp = appBlockingLoopbackWhen(() => receivedUserAgents.length > 1);
  const url = `${fakeWebsiteUrl}/bots-refused-then-redirect`;

  const response = await rebindingApp.inject({ method: 'POST', url: '/parse', payload: { url } });
  await rebindingApp.close();

  assert.equal(response.statusCode, 502);
  assert.equal(receivedUserAgents.length, 2);
  assert.equal(tcpConnections, 0);
});

test('responds with 502 when the website is not html', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/document.pdf` });

  assert.equal(response.statusCode, 502);
  assert.match(response.json().message, /application\/pdf/);
});

test('responds with 502 when the page is too large', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/huge` });

  assert.equal(response.statusCode, 502);
  assert.match(response.json().message, /larger than/);
});

test('responds with 502 when the page declares a size that is too large', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/huge-declared` });

  assert.equal(response.statusCode, 502);
  assert.match(response.json().message, /larger than/);
});

test('responds with 502 when the website cannot be reached', async () => {
  const response = await postParse({ url: 'http://127.0.0.1:2/article' });

  assert.equal(response.statusCode, 502);
  assert.match(response.json().message, /failed: connect ECONNREFUSED/);
});

test('follows redirects', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/redirect` });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().title, 'Hello World');
});

test('responds with 403 when a redirect leads to a blocked address', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/redirect-to-blocked` });

  assert.equal(response.statusCode, 403);
  assert.match(response.json().message, /127\.0\.0\.2 is not allowed/);
});

test('responds with 502 when a redirect leads to a non-http url', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/redirect-to-file` });

  assert.equal(response.statusCode, 502);
  assert.match(response.json().message, /HTTP\(S\) scheme/);
});

test('responds with 502 when redirects do not end', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/redirect-loop` });

  assert.equal(response.statusCode, 502);
  assert.match(response.json().message, /redirect count exceeded/);
});

for (const host of ['127.0.0.1', 'localhost', '[::1]', '[::ffff:127.0.0.1]', '10.0.0.1', '169.254.169.254', '192.168.1.1']) {
  test(`blocks private network address ${host} by default`, async () => {
    const response = await appBlockingPrivateNetworks.inject({
      method: 'POST',
      url: '/parse',
      payload: { url: `http://${host}/article` },
    });

    assert.equal(response.statusCode, 403);
  });
}

test('accepts html larger than the default request size limit', async () => {
  const largeHtml = articleHtml.replace('</body>', `<!-- ${'x'.repeat(2 * 1024 * 1024)} --></body>`);
  const response = await postParse({ html: largeHtml });

  assert.equal(response.statusCode, 200);
});

test('responds with 400 when the html is larger than the page size limit', async () => {
  const response = await postParse({ html: 'x'.repeat(6 * 1024 * 1024) });

  assert.equal(response.statusCode, 400);
});

test('responds with 400 when neither url nor html is given', async () => {
  const response = await postParse({});

  assert.equal(response.statusCode, 400);
});

test('responds with 400 when the url is invalid', async () => {
  const response = await postParse({ url: 'not a url' });

  assert.equal(response.statusCode, 400);
});

test('responds with 400 when the url is not http or https', async () => {
  const response = await postParse({ url: 'file:///etc/passwd' });

  assert.equal(response.statusCode, 400);
});

test('responds with 400 when the request has unknown fields', async () => {
  const response = await postParse({ html: articleHtml, selector: 'article' });

  assert.equal(response.statusCode, 400);
});

test('responds with 400 when an option is unknown', async () => {
  const response = await postParse({ html: articleHtml, options: { fetch: 'anything' } });

  assert.equal(response.statusCode, 400);
});

test('responds with 400 when an option has the wrong type', async () => {
  const response = await postParse({ html: articleHtml, options: { markdown: 'yes' } });

  assert.equal(response.statusCode, 400);
});

test('accepts every documented option', async () => {
  const options = {
    markdown: false,
    separateMarkdown: true,
    language: 'en',
    contentSelector: 'article',
    includeReplies: 'extractors',
    removeExactSelectors: true,
    removePartialSelectors: true,
    removeImages: false,
    removeSmallImages: true,
    removeHiddenElements: true,
    removeLowScoring: true,
    removeContentPatterns: true,
    standardize: true,
    useAsync: false,
    debug: false,
    profile: true,
  };

  const response = await postParse({ html: articleHtml, options });
  const result = response.json();

  assert.equal(response.statusCode, 200);
  assert.match(result.contentMarkdown, /main article content/);
  assert.ok(Object.values(result.profile).every((duration) => typeof duration === 'number'));
});

test('errors follow the error response model', async () => {
  const response = await postParse({ url: `${fakeWebsiteUrl}/missing` });

  assert.deepEqual(Object.keys(response.json()).sort(), ['error', 'message', 'statusCode']);
});
