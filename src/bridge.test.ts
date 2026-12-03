import { describe, it, expect, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { Server as HttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createBridgeSocket, BridgeSocket, BridgeSocketOptions } from './socket';
import { createMcpServer, kBrowseTimeoutMs, kChatTimeoutMs, kToolCallTimeoutMs } from './server';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

const kToken = 'a'.repeat(64);
const kEntry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const kExtensionOrigin = 'chrome-extension://abcdefghijklmnop';

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

const startSocket = async (options: Partial<BridgeSocketOptions> = {}): Promise<{ socket: BridgeSocket; url: string }> => {
  const socket = createBridgeSocket({ token: kToken, port: 0, ...options });
  expect(await socket.listen()).toBe('listening');
  cleanups.push(() => socket.close());
  return { socket, url: `ws://127.0.0.1:${socket.address()!.port}` };
};

// What the extension does: hello first, then answer requests with `answer`.
const connectExtension = (url: string, { token = kToken, origin = kExtensionOrigin, answer = (req: any): unknown => ({ id: req.id, result: { extensionVersion: '9.9.9', signedIn: true, tools: { browserAgent: true, spreadsheet: true, calendar: false } } }) } = {}) => {
  const ws = new WebSocket(url, { origin });
  const received: any[] = [];
  const closed = new Promise<void>((resolve) => ws.on('close', () => resolve()));
  const ready = new Promise<void>((resolve, reject) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      received.push(msg);
      if (msg.type === 'ready') resolve();
      else if (msg.id) {
        const reply = answer(msg);
        if (reply) ws.send(JSON.stringify(reply));
      }
    });
    ws.on('close', () => reject(new Error('closed')));
    ws.on('error', reject);
  });
  ready.catch(() => {});
  ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', token, version: '9.9.9' })));
  cleanups.push(() => ws.terminate());
  return { ws, ready, closed, received };
};

// A port that was free a moment ago, or one held open until the test ends.
const holdPort = async () => {
  const blocker = createNetServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => blocker.close(resolve)));
  return (blocker.address() as any).port as number;
};
const freePort = async () => {
  const blocker = createNetServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const { port } = blocker.address() as any;
  await new Promise((resolve) => blocker.close(resolve));
  return port as number;
};

// The real entry point over stdio, with its stderr collected. It gets no BROWSEWIZ_BRIDGE_PORT unless `env` sets one.
const startEntry = async (env: Record<string, string> = {}) => {
  const { BROWSEWIZ_BRIDGE_PORT: _, ...inherited } = process.env;
  const transport = new StdioClientTransport({ command: process.execPath, args: [kEntry], env: { ...inherited, BROWSEWIZ_TOKEN: kToken, ...env } as Record<string, string>, stderr: 'pipe' });
  let stderr = '';
  transport.stderr!.on('data', (chunk) => { stderr += String(chunk); });
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(transport);
  cleanups.push(() => client.close());
  const status = async () => JSON.parse(((await client.callTool({ name: 'browsewiz_status', arguments: {} })) as any).content[0].text);
  return { client, status, stderr: () => stderr };
};

const mcpClient = async (socket: BridgeSocket) => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer(socket).connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
  cleanups.push(() => client.close());
  return client;
};

const callStatus = async (socket: BridgeSocket) => {
  const result: any = await (await mcpClient(socket)).callTool({ name: 'browsewiz_status', arguments: {} });
  return { isError: Boolean(result.isError), body: JSON.parse(result.content[0].text) };
};

describe('bridge entry point', () => {
  it('refuses to start without BROWSEWIZ_TOKEN', () => {
    const env = { ...process.env };
    delete env.BROWSEWIZ_TOKEN;
    const run = spawnSync(process.execPath, [kEntry], { env, input: '', encoding: 'utf8' });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('BROWSEWIZ_TOKEN');
    expect(run.stdout).toBe('');
  });

  it('listens on BROWSEWIZ_BRIDGE_PORT and pairs there', async () => {
    const port = await freePort();
    const { client, status } = await startEntry({ BROWSEWIZ_BRIDGE_PORT: String(port) });
    // The harness reads the bridge version from serverInfo.
    expect(client.getServerVersion()).toEqual({ name: 'browsewiz', version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version });
    expect((await status()).steps).toBeDefined();
    const extension = connectExtension(`ws://127.0.0.1:${port}`);
    await extension.ready;
    expect(await status()).toMatchObject({ connected: true, extensionVersion: '9.9.9' });
  });

  it('names BROWSEWIZ_BRIDGE_PORT when that port is taken', async () => {
    const port = await holdPort();
    const { status, stderr } = await startEntry({ BROWSEWIZ_BRIDGE_PORT: String(port) });
    const body = await status();
    expect(body.connected).toBe(false);
    expect(body.error).toContain(`Port ${port} on 127.0.0.1 is in use`);
    expect(stderr()).toContain(`port ${port} is in use`);
    expect(stderr()).not.toContain('47391');
  });

  it.each(['0', '65536', 'abc', '1.5', '-1', '0x50'])('refuses to start with BROWSEWIZ_BRIDGE_PORT=%s', (value) => {
    const run = spawnSync(process.execPath, [kEntry], { env: { ...process.env, BROWSEWIZ_TOKEN: kToken, BROWSEWIZ_BRIDGE_PORT: value }, input: '', encoding: 'utf8' });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('BROWSEWIZ_BRIDGE_PORT must be an integer from 1 to 65535');
    expect(run.stdout).toBe('');
  });
});

describe('bridge socket', () => {
  it('binds to the loopback interface only, and refuses a web page Origin before the upgrade', async () => {
    const { url, socket } = await startSocket();
    expect(socket.address()!.address).toBe('127.0.0.1');
    for (const origin of ['https://evil.test', 'http://localhost:3000', '']) {
      const status = await new Promise<number>((resolve) => {
        const ws = new WebSocket(url, origin ? { origin } : {});
        ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode!); ws.terminate(); });
        ws.on('open', () => resolve(101));
        ws.on('error', () => {});
      });
      expect(status).toBe(403);
    }
    expect(socket.isConnected()).toBe(false);
  });

  it('closes a socket with a wrong token or no hello, sending nothing', async () => {
    const { url, socket } = await startSocket({ helloTimeoutMs: 100 });
    const wrong = connectExtension(url, { token: 'b'.repeat(64) });
    await wrong.closed;
    expect(wrong.received).toEqual([]);

    const silent = new WebSocket(url, { origin: kExtensionOrigin });
    const silentReceived: unknown[] = [];
    silent.on('message', (m) => silentReceived.push(m));
    await new Promise((resolve) => silent.on('close', resolve));
    expect(silentReceived).toEqual([]);
    expect(socket.isConnected()).toBe(false);
  });

  it('accepts the matching token and pings the connection', async () => {
    const { url, socket } = await startSocket({ pingMs: 30 });
    const ext = connectExtension(url);
    await ext.ready;
    expect(socket.isConnected()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ext.received.some((m) => m.type === 'ping')).toBe(true);
  });

  it('a second authenticated connection replaces the first', async () => {
    const { url, socket } = await startSocket();
    const first = connectExtension(url, { answer: (req) => ({ id: req.id, result: { from: 'first' } }) });
    await first.ready;
    const second = connectExtension(url, { answer: (req) => ({ id: req.id, result: { from: 'second' } }) });
    await second.ready;
    await first.closed;
    expect(socket.isConnected()).toBe(true);
    expect(await socket.request('status')).toEqual({ from: 'second' });
  });
});

describe('browsewiz_status', () => {
  it('returns the extension status when connected', async () => {
    const { url, socket } = await startSocket();
    await connectExtension(url).ready;
    expect(await callStatus(socket)).toEqual({
      isError: false,
      body: { connected: true, extensionVersion: '9.9.9', signedIn: true, tools: { browserAgent: true, spreadsheet: true, calendar: false } },
    });
  });

  it('returns connected: false with the steps to connect without an extension', async () => {
    const { socket } = await startSocket();
    const { isError, body } = await callStatus(socket);
    expect(isError).toBe(false);
    expect(body.connected).toBe(false);
    expect(body.steps.join(' ')).toContain('Options → Tools');
  });

  it('times out when the extension does not answer', async () => {
    const { url, socket } = await startSocket({ requestTimeoutMs: 100 });
    await connectExtension(url, { answer: () => undefined }).ready;
    const started = Date.now();
    const { isError, body } = await callStatus(socket);
    expect(isError).toBe(true);
    expect(body.error).toContain("didn't answer");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('reports a listen error other than a taken port, and still answers MCP', async () => {
    const listen = vi.spyOn(HttpServer.prototype, 'listen').mockImplementation(function (this: HttpServer) {
      queueMicrotask(() => this.emit('error', Object.assign(new Error('listen EACCES: permission denied 127.0.0.1:47391'), { code: 'EACCES' })));
      return this;
    });
    cleanups.push(() => listen.mockRestore());
    const socket = createBridgeSocket({ token: kToken, port: 0 });
    cleanups.push(() => socket.close());
    expect(await socket.listen()).toBe('failed');
    const { body } = await callStatus(socket);
    expect(body.connected).toBe(false);
    expect(body.steps).toBeUndefined();
    expect(body.error).toContain('EACCES');
  });
});

describe('BrowseWiz tools over the bridge', () => {
  const sheetTools = [
    { name: 'listSpreadsheets', description: 'List spreadsheets', inputSchema: { type: 'object', properties: {}, required: [] } },
    { name: 'appendRows', description: 'Append rows', inputSchema: { type: 'object', properties: { spreadsheetId: { type: 'string' }, rows: { type: 'array' } }, required: ['spreadsheetId', 'rows'] } },
    { name: 'deleteSpreadsheet', description: 'Delete a spreadsheet', inputSchema: { type: 'object', properties: { spreadsheetId: { type: 'string' } }, required: ['spreadsheetId'] } },
  ];
  // An extension whose tool list is `tools` and whose calls answer with `call`.
  const extensionWith = (url: string, { tools = (): unknown[] => sheetTools, call = (args: any): unknown => ({ text: `ran ${args.name}`, isError: false }) } = {}) =>
    connectExtension(url, {
      answer: (req) => {
        if (req.type === 'listTools') return { id: req.id, result: tools() };
        if (req.type === 'callTool') {
          const result = call(req.args);
          return result === undefined ? undefined : { id: req.id, result };
        }
        return { id: req.id, result: {} };
      },
    });
  const toolNames = async (client: Client) => (await client.listTools()).tools.map((t) => t.name);
  const listChanges = (client: Client) => {
    const seen = { count: 0 };
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { seen.count++; });
    return seen;
  };
  const until = async (check: () => boolean) => {
    const started = Date.now();
    while (!check()) {
      if (Date.now() - started > 2000) throw new Error('timed out waiting');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it('lists the extension tools after browsewiz_status, with their schemas and annotations', async () => {
    const { url, socket } = await startSocket();
    await extensionWith(url).ready;
    const { tools } = await (await mcpClient(socket)).listTools();
    expect(tools.map((t) => t.name)).toEqual(['browsewiz_status', 'listSpreadsheets', 'appendRows', 'deleteSpreadsheet']);
    expect(tools[2]).toMatchObject({ description: 'Append rows', inputSchema: sheetTools[1].inputSchema });
    expect(tools[0].annotations).toEqual({ readOnlyHint: true });
    expect(tools[1].annotations).toEqual({ readOnlyHint: true });
    expect(tools[2].annotations).toBeUndefined();
    expect(tools[3].annotations).toEqual({ destructiveHint: true });
  });

  it('follows the extension list when a switch changes, and sends list_changed', async () => {
    const { url, socket } = await startSocket();
    let tools: unknown[] = sheetTools;
    const ext = extensionWith(url, { tools: () => tools });
    await ext.ready;
    const client = await mcpClient(socket);
    const changes = listChanges(client);
    expect(await toolNames(client)).toHaveLength(4);
    tools = [];
    ext.ws.send(JSON.stringify({ type: 'toolsChanged' }));
    await until(() => changes.count === 1);
    expect(await toolNames(client)).toEqual(['browsewiz_status']);
  });

  it('sends list_changed when the extension connects and disconnects', async () => {
    const { url, socket } = await startSocket();
    const client = await mcpClient(socket);
    const changes = listChanges(client);
    const ext = extensionWith(url);
    await ext.ready;
    await until(() => changes.count === 1);
    expect(await toolNames(client)).toHaveLength(4);
    ext.ws.close();
    await until(() => changes.count === 2);
    expect(await toolNames(client)).toEqual(['browsewiz_status']);
  });

  it('forwards a call and returns its text, and returns a tool error as isError with its own message', async () => {
    const { url, socket } = await startSocket();
    const calls: unknown[] = [];
    await extensionWith(url, {
      call: (args) => {
        calls.push(args);
        return args.arguments.fail ? { text: 'Failed to write to spreadsheet: 404', isError: true } : { text: 'Appended 1 row', isError: false };
      },
    }).ready;
    const client = await mcpClient(socket);
    const result: any = await client.callTool({ name: 'appendRows', arguments: { spreadsheetId: 's1', rows: [['a']] } });
    expect(calls).toEqual([{ name: 'appendRows', arguments: { spreadsheetId: 's1', rows: [['a']] } }]);
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([{ type: 'text', text: 'Appended 1 row' }]);
    const failed: any = await client.callTool({ name: 'appendRows', arguments: { fail: true } });
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toBe('Failed to write to spreadsheet: 404');
  });

  it('lists only browsewiz_status and returns isError with the steps on a call when no extension is connected', async () => {
    const { socket } = await startSocket();
    expect(await toolNames(await mcpClient(socket))).toEqual(['browsewiz_status']);
    const result: any = await (await mcpClient(socket)).callTool({ name: 'appendRows', arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Options → Tools');
  });

  it('times tool calls out on their own timeout, which defaults to 120 s', async () => {
    expect(kToolCallTimeoutMs).toBe(120_000);
    const { url, socket } = await startSocket({ requestTimeoutMs: 5_000 });
    await extensionWith(url, { call: () => undefined }).ready;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createMcpServer(socket, { toolCallTimeoutMs: 100 }).connect(serverTransport);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
    cleanups.push(() => client.close());
    const result: any = await client.callTool({ name: 'appendRows', arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("didn't answer within 0.1 s");
  });

  it('marks browsewiz_list_tabs read-only, and formatCells and formatWorksheet with neither the read-only nor the destructive hint', async () => {
    const { url, socket } = await startSocket();
    const plain = (name: string) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } });
    await extensionWith(url, { tools: () => [plain('browsewiz_list_tabs'), plain('formatCells'), plain('formatWorksheet')] }).ready;
    const { tools } = await (await mcpClient(socket)).listTools();
    expect(tools[1]).toMatchObject({ name: 'browsewiz_list_tabs', annotations: { readOnlyHint: true } });
    expect(tools.slice(2).map((t) => [t.name, t.annotations])).toEqual([['formatCells', undefined], ['formatWorksheet', undefined]]);
  });

  // An MCP client on a server with short timeouts.
  const clientWithTimeouts = async (socket: BridgeSocket, timeouts: Parameters<typeof createMcpServer>[1]) => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createMcpServer(socket, timeouts).connect(serverTransport);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
    cleanups.push(() => client.close());
    return client;
  };

  it('gives browsewiz_browse 10 minutes, and on a timeout tells the extension to cancel it', async () => {
    expect(kBrowseTimeoutMs).toBe(600_000);
    const { url, socket } = await startSocket({ requestTimeoutMs: 5_000 });
    const ext = extensionWith(url, { call: () => undefined });
    await ext.ready;
    const client = await clientWithTimeouts(socket, { toolCallTimeoutMs: 50, browseTimeoutMs: 300 });
    const started = Date.now();
    const result: any = await client.callTool({ name: 'browsewiz_browse', arguments: { task: 't', tabId: 1 } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("didn't answer within 0.3 s");
    const request = ext.received.find((m) => m.type === 'callTool');
    await until(() => ext.received.some((m) => m.type === 'cancel'));
    expect(ext.received.filter((m) => m.type === 'cancel')).toEqual([{ type: 'cancel', id: request.id }]);
  });

  it('forwards a cancellation from Claude Code to the extension at once', async () => {
    const { url, socket } = await startSocket();
    const ext = extensionWith(url, { call: () => undefined });
    await ext.ready;
    const client = await mcpClient(socket);
    const controller = new AbortController();
    const call = client.callTool({ name: 'browsewiz_browse', arguments: { task: 't', tabId: 1 } }, undefined, { signal: controller.signal });
    await until(() => ext.received.some((m) => m.type === 'callTool'));
    controller.abort();
    await expect(call).rejects.toThrow();
    const request = ext.received.find((m) => m.type === 'callTool');
    await until(() => ext.received.some((m) => m.type === 'cancel'));
    expect(ext.received.filter((m) => m.type === 'cancel')).toEqual([{ type: 'cancel', id: request.id }]);
  });

  it('gives browsewiz_chat 20 minutes, and on a timeout tells the extension to cancel it', async () => {
    expect(kChatTimeoutMs).toBe(1_200_000);
    const { url, socket } = await startSocket({ requestTimeoutMs: 5_000 });
    const ext = extensionWith(url, { call: () => undefined });
    await ext.ready;
    const client = await clientWithTimeouts(socket, { toolCallTimeoutMs: 50, browseTimeoutMs: 50, chatTimeoutMs: 300 });
    const result: any = await client.callTool({ name: 'browsewiz_chat', arguments: { prompt: 'p', tabId: 1 } });
    expect(result.content[0].text).toContain("didn't answer within 0.3 s");
    const request = ext.received.find((m) => m.type === 'callTool');
    await until(() => ext.received.some((m) => m.type === 'cancel'));
    expect(ext.received.filter((m) => m.type === 'cancel')).toEqual([{ type: 'cancel', id: request.id }]);
  });

  describe('browsewiz_chat recording', () => {
    const tempDir = () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'browsewiz-record-'));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      return dir;
    };
    const kAnswer = { answer: 'Found it.', outcome: 'answered' };
    // An extension that sends `steps` as recordStep messages of each call, then answers it.
    const recordingExtension = (url: string, steps: { step: Record<string, unknown>; jpeg?: string }[]) => {
      const ext = connectExtension(url, {
        answer: (req) => {
          if (req.type !== 'callTool') return { id: req.id, result: [] };
          for (const s of steps) ext.ws.send(JSON.stringify({ type: 'recordStep', id: req.id, ...s }));
          return { id: req.id, result: { text: JSON.stringify(kAnswer), isError: false } };
        },
      });
      return ext;
    };

    it('writes each step to steps.json and NNN.jpg in recordDir, which never reaches the extension, and adds steps and recordDir to the result', async () => {
      const { url, socket } = await startSocket();
      const jpeg = Buffer.from('jpeg-bytes').toString('base64');
      const ext = recordingExtension(url, [
        { step: { tabId: 1, toolName: 'start', source: 'start', url: 'https://a.example/' }, jpeg },
        { step: { tabId: 1, toolName: 'clickElement', source: 'browser', args: { elementId: 'e1' }, result: 'RESULT: ok', thought: null, screenshotError: 'no' } },
      ]);
      await ext.ready;
      const client = await mcpClient(socket);
      const recordDir = path.join(tempDir(), 'task-1');
      const result: any = await client.callTool({ name: 'browsewiz_chat', arguments: { prompt: 'p', tabId: 1, excludeTools: ['x'], recordDir } });

      expect(ext.received.find((m) => m.type === 'callTool').args).toEqual({ name: 'browsewiz_chat', arguments: { prompt: 'p', tabId: 1, excludeTools: ['x'] }, record: true });
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.content[0].text)).toEqual({ ...kAnswer, steps: 2, recordDir });
      const steps = path.join(recordDir, 'steps');
      expect(readFileSync(path.join(steps, '001.jpg'), 'utf8')).toBe('jpeg-bytes');
      expect(existsSync(path.join(steps, '002.jpg'))).toBe(false);
      expect(JSON.parse(readFileSync(path.join(steps, 'steps.json'), 'utf8'))).toEqual([
        { n: 1, tabId: 1, toolName: 'start', source: 'start', url: 'https://a.example/', screenshot: '001.jpg' },
        { n: 2, tabId: 1, toolName: 'clickElement', source: 'browser', args: { elementId: 'e1' }, result: 'RESULT: ok', thought: null, screenshotError: 'no', screenshot: null },
      ]);

      // Without recordDir, the call goes as it came and nothing is added.
      const plain: any = await client.callTool({ name: 'browsewiz_chat', arguments: { prompt: 'p', tabId: 1 } });
      expect(ext.received.filter((m) => m.type === 'callTool').at(-1).args).toEqual({ name: 'browsewiz_chat', arguments: { prompt: 'p', tabId: 1 } });
      expect(JSON.parse(plain.content[0].text)).toEqual(kAnswer);
    });

    it('has written the steps of a chat that timed out by the time it returns the timeout', async () => {
      const { url, socket } = await startSocket({ requestTimeoutMs: 5_000 });
      const ext = connectExtension(url, {
        answer: (req) => {
          if (req.type !== 'callTool') return { id: req.id, result: [] };
          // Enough steps that writing them outlasts the call's timeout.
          for (let i = 0; i < 200; i++) ext.ws.send(JSON.stringify({ type: 'recordStep', id: req.id, step: { tabId: 1, toolName: 'scroll', source: 'browser' }, jpeg: 'AA==' }));
          return undefined;
        },
      });
      await ext.ready;
      const client = await clientWithTimeouts(socket, { toolCallTimeoutMs: 50, browseTimeoutMs: 50, chatTimeoutMs: 300 });
      const recordDir = path.join(tempDir(), 'task-1');
      const result: any = await client.callTool({ name: 'browsewiz_chat', arguments: { prompt: 'p', tabId: 1, recordDir } });
      expect(result.content[0].text).toContain("didn't answer within 0.3 s");
      expect(JSON.parse(readFileSync(path.join(recordDir, 'steps', 'steps.json'), 'utf8'))).toHaveLength(200);
    });

    it('refuses a relative or unwritable recordDir before the extension hears of the call', async () => {
      const { url, socket } = await startSocket();
      const ext = recordingExtension(url, []);
      await ext.ready;
      const client = await mcpClient(socket);
      const file = path.join(tempDir(), 'a-file');
      writeFileSync(file, '');
      for (const [recordDir, message] of [['relative/dir', 'recordDir must be an absolute folder path.'], [path.join(file, 'sub'), "Can't write to recordDir"], [7, 'recordDir must be']] as const) {
        const result: any = await client.callTool({ name: 'browsewiz_chat', arguments: { prompt: 'p', tabId: 1, recordDir } });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(message);
      }
      expect(ext.received.some((m) => m.type === 'callTool')).toBe(false);
    });
  });

  it('sends no cancel for a call the extension answered', async () => {
    const { url, socket } = await startSocket();
    const ext = extensionWith(url);
    await ext.ready;
    await (await mcpClient(socket)).callTool({ name: 'browsewiz_list_tabs', arguments: {} });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ext.received.some((m) => m.type === 'cancel')).toBe(false);
  });
});
