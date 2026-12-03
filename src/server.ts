import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { type BridgeTool, type BridgeToolResult } from './protocol';
import type { BridgeSocket } from './socket';
import { createStepWriter, type StepWriter } from './record';

export const kVersion = '0.2.0';
export const kToolCallTimeoutMs = 120_000;
// browsewiz_browse runs the browser agent, which takes longer than any other tool.
export const kBrowseTimeoutMs = 10 * 60_000;
// browsewiz_chat runs a whole chat: its 15-minute limit, plus the time to stop and settle.
export const kChatTimeoutMs = 20 * 60_000;
const kChatToolName = 'browsewiz_chat';

const text = (value: string, isError = false): CallToolResult =>
  ({ content: [{ type: 'text', text: value }], ...(isError ? { isError } : {}) });
const json = (value: unknown, isError = false): CallToolResult => text(JSON.stringify(value, null, 2), isError);
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const kConnectSteps = [
  'In BrowseWiz, open Options → Tools and turn on Claude Code.',
  'Run the command shown there in a terminal, then restart Claude Code.',
];

// BrowseWiz tool names by MCP annotation; the extension sends the tools themselves.
const kReadOnlyTools = new Set(['listSpreadsheets', 'readHeader', 'readSpreadsheet', 'findRows', 'searchGoogleCalendarEvents', 'browsewiz_list_tabs']);
const kDestructiveTools = new Set(['deleteRows', 'deleteWorksheet', 'renameWorksheet', 'deleteSpreadsheet', 'deleteGoogleCalendarEvent']);

const kStatusTool: Tool = {
  name: 'browsewiz_status',
  description: 'Shows whether the BrowseWiz browser extension is connected, its version, whether the user is signed in to BrowseWiz, and which BrowseWiz tools (browser agent, spreadsheet, calendar) are switched on.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true },
};

const toMcpTool = ({ name, description, inputSchema }: BridgeTool): Tool => ({
  name,
  description,
  inputSchema: inputSchema as Tool['inputSchema'],
  ...(kReadOnlyTools.has(name) && { annotations: { readOnlyHint: true } }),
  ...(kDestructiveTools.has(name) && { annotations: { destructiveHint: true } }),
});

const status = async (socket: BridgeSocket): Promise<CallToolResult> => {
  // The port may have been freed by the session that held it.
  const listening = socket.state() === 'listening' ? 'listening' : await socket.listen();
  if (listening === 'in-use') {
    return json({
      connected: false,
      error: `Port ${socket.port()} on 127.0.0.1 is in use by another process or Claude Code session, so the BrowseWiz extension can't reach this one. Close the other session and try again.`,
    });
  }
  if (listening === 'failed') {
    return json({
      connected: false,
      error: `The bridge can't listen on 127.0.0.1:${socket.port()}, so the BrowseWiz extension can't reach it: ${socket.listenError()}`,
    });
  }
  if (!socket.isConnected()) return json({ connected: false, steps: kConnectSteps });
  try {
    const result = await socket.request('status');
    return json({ connected: true, ...(result as object) });
  } catch (error) {
    return json({ connected: socket.isConnected(), error: errorMessage(error) }, true);
  }
};

// The extension's tools while it is connected; none when it isn't, or when it doesn't answer.
const extensionTools = async (socket: BridgeSocket): Promise<Tool[]> => {
  if (!socket.isConnected()) return [];
  try {
    const tools = await socket.request('listTools');
    return Array.isArray(tools) ? (tools as BridgeTool[]).map(toMcpTool) : [];
  } catch {
    return [];
  }
};

// browsewiz_chat's JSON result with the recording's step count and folder; any other text (an argument error) as it is.
const withRecording = (result: string, recording: { steps: number; recordError?: string }, recordDir: string): string => {
  try {
    const parsed = JSON.parse(result);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return JSON.stringify({ ...parsed, ...recording, recordDir });
  } catch { /* not JSON */ }
  return result;
};

export const createMcpServer = (
  socket: BridgeSocket,
  { toolCallTimeoutMs = kToolCallTimeoutMs, browseTimeoutMs = kBrowseTimeoutMs, chatTimeoutMs = kChatTimeoutMs } = {},
): McpServer => {
  const server = new McpServer({ name: 'browsewiz', version: kVersion }, { capabilities: { tools: { listChanged: true } } });
  // The extension's tools come with raw JSON Schemas, so the low-level handlers serve the list.
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [kStatusTool, ...(await extensionTools(socket))] }));
  server.server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    if (params.name === kStatusTool.name) return status(socket);
    if (!socket.isConnected()) return text(`The BrowseWiz extension is not connected. ${kConnectSteps.join(' ')}`, true);
    const timeoutMs = params.name === 'browsewiz_browse' ? browseTimeoutMs : params.name === kChatToolName ? chatTimeoutMs : toolCallTimeoutMs;
    // browsewiz_chat's recordDir stays here: the extension only learns that the call records.
    const { recordDir, ...chatArgs } = params.arguments ?? {};
    const recording = params.name === kChatToolName && recordDir !== undefined;
    let writer: StepWriter | undefined;
    try {
      writer = recording ? await createStepWriter(recordDir) : undefined;
      const args = writer ? { name: params.name, arguments: chatArgs, record: true } : { name: params.name, arguments: params.arguments ?? {} };
      // A timeout or Claude Code's notifications/cancelled sends the extension `cancel`, which stops a browse or chat run.
      const result = await socket.request('callTool', args, timeoutMs, signal, writer?.add) as BridgeToolResult;
      const resultText = String(result?.text ?? '');
      return text(writer ? withRecording(resultText, await writer.finish(), recordDir as string) : resultText, Boolean(result?.isError));
    } catch (error) {
      // A timed-out or cancelled chat's steps are on disk before the caller reads them.
      await writer?.finish();
      return text(errorMessage(error), true);
    }
  });
  socket.onToolsChanged(() => {
    if (server.isConnected()) server.server.sendToolListChanged().catch(() => {});
  });
  return server;
};
