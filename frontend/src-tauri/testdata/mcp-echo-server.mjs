#!/usr/bin/env node
// Minimal MCP stdio server used by the Rust host tests.
// Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout — just enough of
// the protocol to verify initialize → tools/list → tools/call in the app.
// Keep stdout pure JSON: it is the transport.

import readline from 'node:readline';

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo text back verbatim',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to echo' } },
      required: ['text'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'add',
    description: 'Add two integers',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'integer' }, b: { type: 'integer' } },
      required: ['a', 'b'],
    },
    annotations: { readOnlyHint: true },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
}

function error(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function callTool(name, args) {
  if (name === 'echo') {
    return {
      content: [{ type: 'text', text: `echo: ${String(args?.text ?? '')}` }],
    };
  }
  if (name === 'add') {
    const sum = Number(args?.a ?? 0) + Number(args?.b ?? 0);
    return { content: [{ type: 'text', text: String(sum) }] };
  }
  return {
    content: [{ type: 'text', text: `unknown tool: ${name}` }],
    isError: true,
  };
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return; // not ours
  }
  const { id, method, params } = message;
  // Notifications (no id) never get a response.
  if (id === undefined || id === null) return;

  switch (method) {
    case 'initialize':
      result(id, {
        // Echo the client's preferred version so older/newer SDKs negotiate
        // without this fixture needing to track the spec.
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'echo-fixture', version: '1.0.0' },
      });
      break;
    case 'ping':
      result(id, {});
      break;
    case 'tools/list':
      result(id, { tools: TOOLS });
      break;
    case 'tools/call':
      result(id, callTool(params?.name, params?.arguments ?? {}));
      break;
    default:
      error(id, -32601, `method not found: ${method}`);
  }
});
