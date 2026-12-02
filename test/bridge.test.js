import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'deletedtweetsviewer-mcp.js');
const PKG = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));

function runBin({ args = [], stdin = '', env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (stdin) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

function sendJson(res, status, obj, pretty = false) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj));
}

function parseNdjson(stdout) {
  return stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function withMockServer(handler, fn) {
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      await handler(req, res, rawBody);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
      }
      if (!res.writableEnded) {
        res.end(String(err));
      }
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/mcp`;
  try {
    return await fn(url);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('CLI --version prints package version and exits 0', async () => {
  const { code, stdout, stderr } = await runBin({ args: ['--version'] });
  assert.equal(code, 0);
  assert.equal(stdout.trim(), PKG.version);
  assert.equal(stderr, '');
});

test('CLI --help prints usage, default endpoint, and exits 0', async () => {
  const { code, stdout, stderr } = await runBin({ args: ['--help'] });
  assert.equal(code, 0);
  assert.match(stdout, /deletedtweetsviewer-mcp/);
  assert.match(stdout, /https:\/\/deletedtweetsviewer\.com\/mcp/);
  assert.match(stdout, /DELETEDTWEETSVIEWER_MCP_URL/);
  assert.equal(stderr, '');
});

test('forwards initialize, tools/list, tools/call with required headers and suppresses HTTP 202 notifications', async () => {
  const received = [];

  await withMockServer(
    (req, res, rawBody) => {
      const msg = JSON.parse(rawBody);
      received.push({ method: req.method, headers: req.headers, body: msg });

      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }

      if (msg.method === 'initialize') {
        sendJson(
          res,
          200,
          {
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2025-03-26', serverInfo: { name: 'Deleted Tweets Viewer', version: '1.0.0' } },
          },
          true,
        );
        return;
      }

      if (msg.method === 'tools/list') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'check_tweet_status' }, { name: 'count_archived_tweets' }] },
        });
        return;
      }

      if (msg.method === 'tools/call') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: '{"status":"live"}' }] },
        });
        return;
      }

      res.writeHead(404);
      res.end();
    },
    async (url) => {
      const lines = [
        '',
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
        '   ',
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'check_tweet_status', arguments: { tweet: '1683920951807971329' } },
        }),
      ].join('\n') + '\n';

      const { code, stdout, stderr } = await runBin({
        stdin: lines,
        env: { DELETEDTWEETSVIEWER_MCP_URL: url },
      });

      assert.equal(code, 0);
      assert.equal(stderr, '');
      assert.equal(received.length, 4);

      for (const req of received) {
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['content-type'], 'application/json');
        assert.equal(req.headers['accept'], 'application/json, text/event-stream');
        assert.match(req.headers['user-agent'], new RegExp(`^deletedtweetsviewer-mcp/${PKG.version.replace(/\./g, '\\.')}`));
      }

      const parsed = parseNdjson(stdout);
      assert.equal(parsed.length, 3);
      assert.deepEqual(
        parsed.map((p) => p.id),
        [1, 2, 3],
      );
      assert.equal(parsed[0].result.protocolVersion, '2025-03-26');
      assert.equal(parsed[1].result.tools.length, 2);
      assert.equal(parsed[2].result.content[0].text, '{"status":"live"}');
    },
  );
});

test('handles malformed JSON, HTTP 429/503/502, non-JSON and non-JSON-RPC 200 bodies, and notification failures without polluting stdout', async () => {
  await withMockServer(
    (req, res, rawBody) => {
      const msg = JSON.parse(rawBody);
      if (msg.method === 'trigger/429-seconds') {
        res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '6' });
        res.end('Rate limit exceeded');
        return;
      }
      if (msg.method === 'trigger/429-date') {
        res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': 'Wed, 02 Dec 2026 04:00:00 GMT' });
        res.end('Rate limit exceeded');
        return;
      }
      if (msg.method === 'trigger/503') {
        sendJson(res, 503, { error: 'Budget busy' });
        return;
      }
      if (msg.method === 'trigger/502') {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('Bad Gateway');
        return;
      }
      if (msg.method === 'trigger/non-json') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body>Bad Gateway</body></html>');
        return;
      }
      if (msg.method === 'trigger/non-jsonrpc') {
        sendJson(res, 200, { ok: false, message: 'unexpected proxy payload' });
        return;
      }
      if (msg.method === 'notifications/fail') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Internal Error');
        return;
      }
      if (msg.method === 'ping') {
        sendJson(res, 200, { jsonrpc: '2.0', id: msg.id, result: { ok: true } });
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (url) => {
      const lines = [
        '{not-valid-json',
        JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'trigger/429-seconds' }),
        JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'trigger/429-date' }),
        JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'trigger/503' }),
        JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'trigger/502' }),
        JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'trigger/non-json' }),
        JSON.stringify({ jsonrpc: '2.0', id: 15, method: 'trigger/non-jsonrpc' }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/fail' }),
        JSON.stringify({ jsonrpc: '2.0', id: 16, method: 'ping' }),
      ].join('\n') + '\n';

      const { code, stdout, stderr } = await runBin({
        stdin: lines,
        env: { DELETEDTWEETSVIEWER_MCP_URL: url },
      });

      assert.equal(code, 0);
      assert.ok(stderr.length > 0, 'expected diagnostic output on stderr');

      const parsed = parseNdjson(stdout);
      // 8 responses (notification failure produces zero stdout)
      assert.equal(parsed.length, 8);

      assert.equal(parsed[0].id, null);
      assert.equal(parsed[0].error.code, -32700);

      assert.equal(parsed[1].id, 10);
      assert.match(parsed[1].error.message, /429/);
      assert.match(parsed[1].error.message, /Retry after 6s\./);

      assert.equal(parsed[2].id, 11);
      assert.match(parsed[2].error.message, /Retry after Wed, 02 Dec 2026 04:00:00 GMT\./);

      assert.equal(parsed[3].id, 12);
      assert.match(parsed[3].error.message, /503/);
      assert.match(parsed[3].error.message, /busy|retry/i);

      assert.equal(parsed[4].id, 13);
      assert.match(parsed[4].error.message, /502/);
      assert.match(parsed[4].error.message, /retry/i);

      assert.equal(parsed[5].id, 14);
      assert.equal(parsed[5].error.code, -32603);
      assert.match(parsed[5].error.message, /invalid JSON-RPC/i);

      assert.equal(parsed[6].id, 15);
      assert.equal(parsed[6].error.code, -32603);
      assert.match(parsed[6].error.message, /invalid JSON-RPC/i);

      assert.equal(parsed[7].id, 16);
      assert.deepEqual(parsed[7].result, { ok: true });
    },
  );
});

test('handles request timeout, abrupt upstream disconnect, and unreachable host while continuing to serve', async () => {
  await withMockServer(
    async (req, res, rawBody) => {
      const msg = JSON.parse(rawBody);
      if (msg.method === 'trigger/slow') {
        await new Promise((r) => setTimeout(r, 400));
        if (!res.writableEnded) {
          sendJson(res, 200, { jsonrpc: '2.0', id: msg.id, result: {} });
        }
        return;
      }
      if (msg.method === 'trigger/disconnect') {
        req.socket.destroy();
        return;
      }
      sendJson(res, 200, { jsonrpc: '2.0', id: msg.id, result: { alive: true } });
    },
    async (url) => {
      const lines = [
        JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'trigger/slow' }),
        JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'trigger/disconnect' }),
        JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'ping' }),
      ].join('\n') + '\n';

      const { code, stdout, stderr } = await runBin({
        stdin: lines,
        env: {
          DELETEDTWEETSVIEWER_MCP_URL: url,
          DELETEDTWEETSVIEWER_MCP_TIMEOUT_MS: '120',
        },
      });

      assert.equal(code, 0);
      assert.match(stderr, /timed out|timeout/i);
      const parsed = parseNdjson(stdout);
      assert.equal(parsed.length, 3);
      assert.equal(parsed[0].id, 20);
      assert.match(parsed[0].error.message, /timed out/i);
      assert.equal(parsed[1].id, 21);
      assert.match(parsed[1].error.message, /Failed to reach upstream/i);
      assert.equal(parsed[2].id, 22);
      assert.deepEqual(parsed[2].result, { alive: true });
    },
  );

  // Also verify connection refused on an unused local port
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const { code, stdout, stderr } = await runBin({
    stdin: JSON.stringify({ jsonrpc: '2.0', id: 30, method: 'ping' }) + '\n',
    env: { DELETEDTWEETSVIEWER_MCP_URL: `http://127.0.0.1:${deadPort}/mcp` },
  });

  assert.equal(code, 0);
  assert.ok(stderr.length > 0);
  const parsed = JSON.parse(stdout.trim());
  assert.equal(parsed.id, 30);
  assert.equal(parsed.jsonrpc, '2.0');
  assert.match(parsed.error.message, /Failed to reach upstream/i);
});

test('forwards multiline text/event-stream responses and survives mid-body stream timeout', async () => {
  await withMockServer(
    (req, res, rawBody) => {
      const msg = JSON.parse(rawBody);
      if (msg.method === 'trigger/sse') {
        const pretty = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { via: 'sse' } }, null, 2);
        const sseBody =
          'event: message\n' +
          pretty
            .split('\n')
            .map((line) => `data: ${line}`)
            .join('\n') +
          '\n\n';
        res.writeHead(200, { 'Content-Type': 'Text/Event-Stream; charset=utf-8' });
        res.end(sseBody);
        return;
      }
      if (msg.method === 'trigger/hang-body') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"jsonrpc":"2.0"');
        setTimeout(() => {
          if (!res.writableEnded) res.destroy();
        }, 400);
        return;
      }
      sendJson(res, 200, { jsonrpc: '2.0', id: msg.id, result: { healthyAfterHang: true } });
    },
    async (url) => {
      const lines = [
        JSON.stringify({ jsonrpc: '2.0', id: 40, method: 'trigger/sse' }),
        JSON.stringify({ jsonrpc: '2.0', id: 41, method: 'trigger/hang-body' }),
        JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'ping' }),
      ].join('\n') + '\n';

      const { code, stdout, stderr } = await runBin({
        stdin: lines,
        env: {
          DELETEDTWEETSVIEWER_MCP_URL: url,
          DELETEDTWEETSVIEWER_MCP_TIMEOUT_MS: '120',
        },
      });

      assert.equal(code, 0);
      assert.ok(stderr.length > 0);
      const parsed = parseNdjson(stdout);
      assert.equal(parsed.length, 3);
      assert.deepEqual(parsed[0].result, { via: 'sse' });
      assert.equal(parsed[1].id, 41);
      assert.ok(parsed[1].error);
      assert.equal(parsed[2].id, 42);
      assert.deepEqual(parsed[2].result, { healthyAfterHang: true });
    },
  );
});

async function listRepoFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listRepoFiles(full)));
    } else if (!entry.name.endsWith('.tgz')) {
      files.push(full);
    }
  }
  return files;
}

test('static contract: package metadata, MIT license, and README links', async () => {
  assert.equal(PKG.name, 'deletedtweetsviewer-mcp');
  assert.equal(PKG.type, 'module');
  assert.equal(PKG.license, 'MIT');
  assert.deepEqual(PKG.dependencies, {});
  assert.equal(PKG.engines?.node, '>=18');
  assert.equal(PKG.mcpName, 'com.deletedtweetsviewer/deletedtweetsviewer');
  assert.equal(PKG.homepage, 'https://deletedtweetsviewer.com/');
  assert.equal(PKG.repository?.url, 'git+https://github.com/try-your-best/deletedtweetsviewer-mcp.git');
  assert.equal(PKG.bugs?.url, 'https://github.com/try-your-best/deletedtweetsviewer-mcp/issues');
  assert.equal(PKG.bin['deletedtweetsviewer-mcp'], './bin/deletedtweetsviewer-mcp.js');

  const requiredKeywords = [
    'mcp',
    'model-context-protocol',
    'twitter',
    'x',
    'wayback',
    'osint',
    'archived-tweets',
    'deleted-tweets',
  ];
  for (const kw of requiredKeywords) {
    assert.ok(PKG.keywords.includes(kw), `missing required keyword: ${kw}`);
  }

  const licenseText = await readFile(path.join(REPO_ROOT, 'LICENSE'), 'utf8');
  assert.match(licenseText, /MIT License/);

  const readmeText = await readFile(path.join(REPO_ROOT, 'README.md'), 'utf8');
  assert.match(readmeText, /https:\/\/deletedtweetsviewer\.com\//);
  assert.match(readmeText, /https:\/\/deletedtweetsviewer\.com\/mcp-guide/);
  assert.match(readmeText, /https:\/\/deletedtweetsviewer\.com\/mcp\b/);
  assert.match(readmeText, /npx -y deletedtweetsviewer-mcp/);
  assert.match(readmeText, /check_tweet_status/);
  assert.match(readmeText, /count_archived_tweets/);
  assert.match(readmeText, /archived tweets/i);
});

test('static contract: repo-wide copy and privacy guardrails', async () => {
  // Construct patterns programmatically so this test file itself stays free of forbidden literals.
  const forbiddenWordRegex = new RegExp(`\\b(?:rec${'over'}(?:y|ed|ing|s)?|res${'tore'}(?:d|s|ing)?)\\b`, 'i');
  const macPathRegex = new RegExp(`/${'Users'}/[A-Za-z0-9._-]+/`);
  const winPathRegex = new RegExp(`[A-Z]:\\\\${'Users'}\\\\`, 'i');
  const coAuthorRegex = new RegExp(`Co-${'Authored'}-By:`, 'i');

  const extraForbidden = (process.env.FORBIDDEN_TERMS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const files = await listRepoFiles(REPO_ROOT);
  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file);
    const content = await readFile(file, 'utf8');
    assert.doesNotMatch(content, forbiddenWordRegex, `Forbidden wording in ${rel}`);
    assert.doesNotMatch(content, macPathRegex, `Local macOS path leaked in ${rel}`);
    assert.doesNotMatch(content, winPathRegex, `Local Windows path leaked in ${rel}`);
    assert.doesNotMatch(content, coAuthorRegex, `Co-author trailer leaked in ${rel}`);
    for (const term of extraForbidden) {
      assert.equal(
        content.toLowerCase().includes(term.toLowerCase()),
        false,
        `Forbidden term detected in ${rel}`,
      );
    }
  }
});
