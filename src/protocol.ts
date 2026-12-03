// Messages between the @browsewiz/mcp bridge and the extension (docs/features/claude-code-connection.md).

export const kClaudeCodeBridgePort = 47391;

// Extension → bridge, first message on a new socket.
export type BridgeHello = { type: 'hello'; token: string; version: string };
// Bridge → extension: the hello was accepted / keep-alive.
export type BridgeReady = { type: 'ready' };
export type BridgePing = { type: 'ping' };

// Extension → bridge: a Spreadsheet, Calendar or browser agent switch changed, so the tool list did.
export type BridgeToolsChanged = { type: 'toolsChanged' };

// Bridge → extension: the callTool request `id` timed out or Claude Code cancelled it, so stop its run.
export type BridgeCancel = { type: 'cancel'; id: string };

// Extension → bridge: one recorded step of the callTool request `id`, sent while it runs when the request's args have
// `record: true` (browsewiz_chat with a recordDir). `step` is the step without its screenshot; `jpeg` is the screenshot
// as base64, at most kMaxStepJpegChars, so the message stays under the bridge's 1 MiB limit.
export type BridgeRecordStep = { type: 'recordStep'; id: string; step: Record<string, unknown>; jpeg?: string };
export const kMaxStepJpegChars = 900_000;
// The largest WebSocket message the bridge accepts; a larger one closes the connection.
export const kBridgeMaxMessageBytes = 1024 * 1024;

export type BridgeRequestType = 'status' | 'listTools' | 'callTool';
export type BridgeRequest = { id: string; type: BridgeRequestType; args?: Record<string, unknown> };
export type BridgeResponse = { id: string; result?: unknown; error?: string };

// listTools result items; callTool takes {name, arguments, record?} and returns a BridgeToolResult.
export type BridgeTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};
export type BridgeToolResult = { text: string; isError: boolean };

export type ExtensionStatus = {
  extensionVersion: string;
  signedIn: boolean;
  tools: { browserAgent: boolean; spreadsheet: boolean; calendar: boolean };
};
