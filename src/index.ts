#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { kClaudeCodeBridgePort } from './protocol';
import { createBridgeSocket } from './socket';
import { createMcpServer } from './server';

const token = process.env.BROWSEWIZ_TOKEN?.trim();
if (!token) {
  // stdout carries MCP, so diagnostics go to stderr.
  console.error('browsewiz-mcp: BROWSEWIZ_TOKEN is not set. Copy the command from BrowseWiz Options → Tools → Claude Code.');
  process.exit(1);
}

// Tests run the bridge on a free port; users always get the one the extension connects to.
const portEnv = process.env.BROWSEWIZ_BRIDGE_PORT?.trim();
const port = portEnv ? (/^\d+$/.test(portEnv) ? Number(portEnv) : NaN) : kClaudeCodeBridgePort;
if (!(port >= 1 && port <= 65535)) {
  console.error(`browsewiz-mcp: BROWSEWIZ_BRIDGE_PORT must be an integer from 1 to 65535, not "${portEnv}".`);
  process.exit(1);
}

const socket = createBridgeSocket({ token, port });
const state = await socket.listen();
if (state === 'in-use') console.error(`browsewiz-mcp: port ${port} is in use; browsewiz_status will report it.`);
else if (state === 'failed') console.error(`browsewiz-mcp: can't listen on 127.0.0.1:${port} (${socket.listenError()}); browsewiz_status will report it.`);

const transport = new StdioServerTransport();
await createMcpServer(socket).connect(transport);
process.stdin.on('end', () => { socket.close().finally(() => process.exit(0)); });
