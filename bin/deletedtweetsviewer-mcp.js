#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const DEFAULT_ENDPOINT = 'https://deletedtweetsviewer.com/mcp';
const DEFAULT_TIMEOUT_MS = 30_000;
const ERR_PARSE = -32700;
const ERR_INTERNAL = -32603;
const ERR_UPSTREAM = -32000;

const { name, version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(
    [
      `${name} v${version}`,
      'Stdio-to-HTTP bridge for the public Deleted Tweets Viewer MCP server.',
      '',
      'Usage:',
      `  npx -y ${name}`,
      '',
      'Options:',
      '  -v, --version  Show version number',
      '  -h, --help     Show help',
      '',
      'Environment:',
      `  DELETEDTWEETSVIEWER_MCP_URL         Upstream MCP endpoint (default: ${DEFAULT_ENDPOINT})`,
      `  DELETEDTWEETSVIEWER_MCP_TIMEOUT_MS  Per-request timeout in ms (default: ${DEFAULT_TIMEOUT_MS})`,
      '',
    ].join('\n'),
  );
  process.exit(0);
}

const endpoint = (process.env.DELETEDTWEETSVIEWER_MCP_URL || '').trim() || DEFAULT_ENDPOINT;
const parsedTimeout = Number.parseInt(process.env.DELETEDTWEETSVIEWER_MCP_TIMEOUT_MS || '', 10);
const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_TIMEOUT_MS;
const userAgent = `${name}/${version}`;

process.stdout.on('error', (err) => {
  if (err?.code === 'EPIPE') process.exit(0);
});

function writeJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function logErr(msg) {
  process.stderr.write(`[${name}] ${msg}\n`);
}

function writeError(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  writeJson({ jsonrpc: '2.0', id, error });
}

function hasRequestId(msg) {
  return (
    msg !== null &&
    typeof msg === 'object' &&
    !Array.isArray(msg) &&
    Object.prototype.hasOwnProperty.call(msg, 'id') &&
    msg.id !== undefined
  );
}

function isJsonRpcMessage(value) {
  if (Array.isArray(value)) {
    return value.length > 0 && value.every((item) => item && typeof item === 'object' && item.jsonrpc === '2.0');
  }
  return value !== null && typeof value === 'object' && value.jsonrpc === '2.0';
}

function formatHttpError(status, retryAfter, bodyText) {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed?.error?.message || (typeof parsed?.error === 'string' ? parsed.error : '');
  } catch {
    detail = bodyText.replace(/\s+/g, ' ').trim().slice(0, 160);
  }
  const suffix = detail ? ` (${detail})` : '';
  if (status === 429) {
    const raw = (retryAfter || '').trim();
    const wait = !raw
      ? 'Wait a few seconds and retry.'
      : /^\d+$/.test(raw)
        ? `Retry after ${raw}s.`
        : `Retry after ${raw}.`;
    return `Upstream rate limited (HTTP 429). ${wait}${suffix}`;
  }
  if (status === 503) {
    return `Upstream service temporarily busy (HTTP 503). Please retry shortly.${suffix}`;
  }
  if (status >= 500) {
    return `Upstream server error (HTTP ${status}). Please retry shortly.${suffix}`;
  }
  return `Upstream HTTP ${status}.${suffix}`;
}

function extractSseJson(text) {
  const events = [];
  let dataLines = [];
  const flush = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (payload && payload !== '[DONE]') {
      events.push(JSON.parse(payload));
    }
  };
  for (const line of text.split(/\r?\n/)) {
    if (line === '') {
      flush();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
    }
  }
  flush();
  return events;
}

async function handleLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch (err) {
    logErr(`Invalid JSON on stdin: ${err.message}`);
    writeError(null, ERR_PARSE, `Parse error: invalid JSON (${err.message})`);
    return;
  }

  const expectsReply = hasRequestId(message);
  const reqId = expectsReply ? message.id : null;

  let res;
  let text;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'User-Agent': userAgent,
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    const msg = isTimeout
      ? `Upstream request timed out after ${timeoutMs}ms. Please retry shortly.`
      : `Failed to reach upstream MCP server: ${err?.cause?.message || err?.message || String(err)}`;
    logErr(msg);
    if (expectsReply) {
      writeError(reqId, ERR_UPSTREAM, msg);
    }
    return;
  }

  if (res.status === 202 || (res.ok && text.trim() === '')) {
    return;
  }

  if (!res.ok) {
    const msg = formatHttpError(res.status, res.headers.get('retry-after'), text);
    logErr(msg);
    if (expectsReply) {
      writeError(reqId, ERR_UPSTREAM, msg, { httpStatus: res.status });
    }
    return;
  }

  try {
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const payloads = contentType.includes('text/event-stream')
      ? extractSseJson(text)
      : [JSON.parse(text)];
    if (payloads.length === 0 || !payloads.every(isJsonRpcMessage)) {
      throw new Error('response is not a valid JSON-RPC 2.0 payload');
    }
    for (const payload of payloads) {
      writeJson(payload);
    }
  } catch (err) {
    const msg = `Upstream returned invalid JSON-RPC payload (HTTP ${res.status}): ${err.message}`;
    logErr(msg);
    if (expectsReply) {
      writeError(reqId, ERR_INTERNAL, msg, { httpStatus: res.status });
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const rawLine of rl) {
  const line = rawLine.trim();
  if (!line) continue;
  await handleLine(line);
}
