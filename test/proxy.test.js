const assert = require('node:assert/strict');
const http = require('node:http');
const { after, before, test } = require('node:test');
const { fetch } = require('undici');
const { createApp, patchCompletionPayload } = require('../proxy');

let upstreamServer;
let proxyServer;
let upstreamUrl;
let proxyOrigin;
let proxyUrl;
let upstreamRequests = 0;
const upstreamPaths = [];

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address());
    });
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close(error => (error ? reject(error) : resolve()));
  });
}

before(async () => {
  upstreamServer = http.createServer((req, res) => {
    upstreamRequests += 1;
    upstreamPaths.push(req.url);
    let requestBody = '';

    req.setEncoding('utf8');
    req.on('data', chunk => {
      requestBody += chunk;
    });
    req.on('end', () => {
      const payload = requestBody ? JSON.parse(requestBody) : {};

      if (req.url === '/v1/responses') {
        const body = 'event: response.completed\r\ndata: {"type":"response.completed","response":{"id":"resp_1"}}\r\n\r\n';
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
        });
        res.end(body);
        return;
      }

      if (payload.case === 'non-stream') {
        const body = JSON.stringify({ error: { message: 'denied' } });
        res.writeHead(401, {
          'content-length': Buffer.byteLength(body),
          'content-type': 'application/json',
          'x-request-id': 'request-123',
        });
        res.end(body);
        return;
      }

      if (payload.case === 'no-content') {
        res.writeHead(204, { 'x-request-id': 'request-204' });
        res.end();
        return;
      }

      if (payload.case === 'disconnect') {
        req.socket.destroy();
        return;
      }

      const firstEvent = JSON.stringify({
        choices: [
          { delta: { tool_calls: [{ index: 0 }] } },
          { delta: { tool_calls: [{ index: 1, function: { name: 'ready' } }] } },
        ],
      });
      const finalEvent = JSON.stringify({ choices: [{ delta: { content: '你好' } }] });
      const body = `event: message\r\ndata: ${firstEvent}\r\n\r\ndata: ${finalEvent}`;
      const bytes = Buffer.from(body);

      res.writeHead(200, {
        'content-length': bytes.length,
        'content-type': 'text/event-stream; charset=utf-8',
      });
      res.write(bytes.subarray(0, bytes.length - 3));
      setImmediate(() => res.end(bytes.subarray(bytes.length - 3)));
    });
  });

  const upstreamAddress = await listen(upstreamServer);
  upstreamUrl = `http://127.0.0.1:${upstreamAddress.port}/v1/chat/completions`;

  const app = createApp({
    fetch,
    logger: { error() {} },
    targetUrl: upstreamUrl,
    timeoutMs: 1_000,
  });
  proxyServer = http.createServer(app);
  const proxyAddress = await listen(proxyServer);
  proxyOrigin = `http://127.0.0.1:${proxyAddress.port}`;
  proxyUrl = `${proxyOrigin}/v1/chat/completions`;
});

after(async () => {
  await Promise.all([close(proxyServer), close(upstreamServer)]);
});

test('preserves non-stream status, headers, and body', async () => {
  const response = await fetch(proxyUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ case: 'non-stream' }),
  });

  assert.equal(response.status, 401);
  assert.equal(response.headers.get('x-request-id'), 'request-123');
  assert.equal(response.headers.get('content-length'), null);
  assert.deepEqual(await response.json(), { error: { message: 'denied' } });
});

test('removes empty error sentinels but preserves real upstream errors', () => {
  const successfulPayload = { error: null, choices: [] };
  const failedPayload = { error: { message: 'denied' } };

  patchCompletionPayload(successfulPayload);
  patchCompletionPayload(failedPayload);

  assert.equal('error' in successfulPayload, false);
  assert.deepEqual(failedPayload.error, { message: 'denied' });
});

test('accepts completion requests larger than the Express 100kb default', async () => {
  const response = await fetch(proxyUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ case: 'non-stream', prompt: 'x'.repeat(128 * 1024) }),
  });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: { message: 'denied' } });
});

test('transforms fragmented CRLF SSE events and flushes the final event', async () => {
  const response = await fetch(`${proxyOrigin}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ case: 'stream' }),
  });
  const body = await response.text();
  const events = body.trim().split('\n\n');

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), null);
  assert.match(events[0], /^event: message\ndata: /);

  const firstPayload = JSON.parse(events[0].split('\ndata: ')[1]);
  const finalPayload = JSON.parse(events[1].slice('data: '.length));

  assert.equal('error' in firstPayload, false);
  assert.deepEqual(firstPayload.choices[0].delta.tool_calls[0].function, {});
  assert.deepEqual(firstPayload.choices[1].delta.tool_calls[0].function, { name: 'ready' });
  assert.equal('error' in finalPayload, false);
  assert.equal(finalPayload.choices[0].delta.content, '你好');
});

test('proxies both Responses API paths without changing their SSE events', async () => {
  const expected = 'event: response.completed\r\ndata: {"type":"response.completed","response":{"id":"resp_1"}}\r\n\r\n';

  for (const path of ['/responses', '/v1/responses']) {
    const response = await fetch(`${proxyOrigin}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', stream: true }),
    });

    assert.equal(response.status, 200);
    assert.equal(await response.text(), expected);
  }

  assert.deepEqual(upstreamPaths.slice(-2), ['/v1/responses', '/v1/responses']);
});

test('returns an empty 204 response when the upstream has no body', async () => {
  const response = await fetch(proxyUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ case: 'no-content' }),
  });

  assert.equal(response.status, 204);
  assert.equal(response.headers.get('x-request-id'), 'request-204');
  assert.equal(await response.text(), '');
});

test('rejects non-POST methods without contacting the upstream', async () => {
  const requestsBefore = upstreamRequests;
  const response = await fetch(proxyUrl, { method: 'PUT', body: '{}' });

  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'POST');
  assert.equal(upstreamRequests, requestsBefore);
});

test('returns a structured 502 response when the upstream disconnects', async () => {
  const response = await fetch(proxyUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ case: 'disconnect' }),
  });

  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: {
      message: 'Upstream request failed',
      type: 'proxy_error',
    },
  });
});

test('does not apply the response timeout to an SSE stream after headers arrive', async () => {
  const slowUpstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      setTimeout(() => res.end('data: {"choices":[]}\n\n'), 100);
    });
  });
  const slowUpstreamAddress = await listen(slowUpstream);
  const app = createApp({
    fetch,
    logger: { error() {} },
    targetUrl: `http://127.0.0.1:${slowUpstreamAddress.port}/v1/chat/completions`,
    timeoutMs: 30,
  });
  const slowProxy = http.createServer(app);
  const slowProxyAddress = await listen(slowProxy);

  try {
    const response = await fetch(
      `http://127.0.0.1:${slowProxyAddress.port}/v1/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
    );

    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'data: {"choices":[]}\n\n');
  } finally {
    await Promise.all([close(slowProxy), close(slowUpstream)]);
  }
});

test('returns 504 when the upstream does not send response headers in time', async () => {
  const stalledUpstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      setTimeout(() => res.end('{"choices":[]}'), 100);
    });
  });
  const stalledUpstreamAddress = await listen(stalledUpstream);
  const app = createApp({
    fetch,
    logger: { error() {} },
    targetUrl: `http://127.0.0.1:${stalledUpstreamAddress.port}/v1/chat/completions`,
    timeoutMs: 30,
  });
  const timeoutProxy = http.createServer(app);
  const timeoutProxyAddress = await listen(timeoutProxy);

  try {
    const response = await fetch(
      `http://127.0.0.1:${timeoutProxyAddress.port}/v1/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
    );

    assert.equal(response.status, 504);
    assert.deepEqual(await response.json(), {
      error: {
        message: 'Upstream request timed out',
        type: 'proxy_error',
      },
    });
  } finally {
    await Promise.all([close(timeoutProxy), close(stalledUpstream)]);
  }
});
