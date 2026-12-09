// The wizard's injectable seams. Every port here is an interface a step's
// pure logic depends on; production implementations live in
// nodePorts.ts/vscodePorts.ts (never imported by a test — same split as
// bridge.ts/vscodeLmModelProvider.ts) and test fakes live in fakePorts.ts.
// No wizard step file imports `node:child_process`, `node:fs` or `vscode`
// directly — everything reaches the outside world through one of these.

import type { ResolvedTool } from './toolResolver.js';
import type { CommandResult } from './types.js';

/** Runs one external command to completion. The only way wizard code may
 * ever touch `gh` or `uvx` — this is the "injectable runner" the milestone
 * brief requires so tests use fakes and no wizard step spawns a process
 * itself. */
export interface CommandRunner {
  run(
    command: string,
    args: string[],
    opts?: { env?: Record<string, string>; cwd?: string },
  ): Promise<CommandResult>;
  /** Where a tool (`gh`, `uv`, `uvx`) really is, looking past a stale PATH. Optional so simple fakes stand. */
  resolve?(name: string): Promise<ResolvedTool>;
}

/** A long-lived JSON-RPC-over-stdio child process (the pinned `uvx`
 * MCP server in production; the mock MCP fixture in tests). Distinct from
 * `CommandRunner` because Jira/Confluence proofs need a persistent
 * connection to call more than one method on, not a single completed
 * process. */
export interface McpConnection {
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
  /** One-way JSON-RPC notification (MCP needs `notifications/initialized`
   * after the `initialize` handshake). Optional so existing fakes stand. */
  notify?(method: string, params?: unknown): void;
  /** The last of the child's stderr (what uvx / the server printed), for an error message. Optional so fakes stand. */
  stderrTail?(): string;
  /** Ends the connection and kills the child process. Safe to call more than once. */
  close(): void;
}

/** Launches a connection to *one pinned* MCP server (the design notes: "Jira
 * and Confluence via pinned `uvx` MCP"). Which command and args that is is
 * the launcher's own concern, fixed at construction — callers only ever
 * supply the per-connection environment (site URLs, the resolved token),
 * never the command itself, so nothing outside mcpClient.ts/fakePorts.ts
 * decides what process gets spawned. */
export interface McpLauncher {
  launch(env?: Record<string, string>): Promise<McpConnection>;
}

/** Minimal filesystem seam: read/write/exists on whole text files, plus a
 * directory make. Every path the wizard touches (mcp.json, the instructions
 * file, settings) goes through this so tests use an in-memory fake. */
export interface FsPort {
  exists(path: string): Promise<boolean>;
  /** A folder's entry names (setup finds `*.sln`, `*.cabal`, `*.tftest.hcl` at a repository's root). Optional: none means not listed. */
  list?(path: string): Promise<string[]>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  mkdirp(path: string): Promise<void>;
}

/** Detects whether the Copilot Chat extension is installed and active.
 * `vscode.extensions.getExtension` in production; a fixed boolean in tests. */
export type CopilotChatDetector = () => Promise<boolean>;

export interface CopilotModelInfo {
  id: string;
  name: string;
  /** Only the live probe knows these (vscode.lm); used to sort the Settings choices. */
  family?: string;
  version?: string;
}

/** The Copilot surface the wizard needs: list what's available, and make
 * one real request (Kink #20 — this is the deliberate consent trigger, done
 * here in the wizard rather than mid-ticket later). */
export interface CopilotPort {
  listModels(): Promise<CopilotModelInfo[]>;
  testRequest(prompt: string): Promise<{ text: string; latencyMs: number }>;
}

/** Supplies the Copilot probe prompt. The prompt text lives in exactly one
 * place — the Rust sidecar (`wizard/probePrompt`, jobs-core/src/wizard_rpc.rs)
 * — so the production implementation is an RPC call and there is no local
 * fallback: if it rejects, the wizard reports the sidecar as unavailable. */
export interface ProbePromptPort {
  getProbePrompt(): Promise<string>;
}

/** Reads the settings that decide where Copilot Chat's user-scope
 * instructions files live. `chat.instructionsFilesLocations` maps a folder
 * path to whether it's enabled, mirroring VS Code's own settings shape. */
export interface InstructionsConfigPort {
  getInstructionsFilesLocations(): Promise<Record<string, boolean> | undefined>;
  /** VS Code's own default (the folder its "Chat: New Instructions File"
   * command writes to when no explicit location is configured). */
  getDefaultPromptsDir(): Promise<string>;
  /** The user's home folder, to expand a leading `~` in a configured folder. Optional so fakes stand. */
  homeDir?(): string;
  /** Best-effort check that Copilot Chat currently lists a directory as an
   * active instructions-files location — the closest thing to "loaded"
   * this milestone can prove without a public loaded-files API. */
  isLocationActive(dir: string): Promise<boolean>;
}

/** Prompts for a secret without the extension ever writing it to disk
 * itself (Kink text: "Token … asked by VS Code's own password prompt ·
 * never stored by the extension"). Production uses
 * `vscode.window.showInputBox({ password: true })`; tests supply a fixed
 * value. */
export interface SecretInputPort {
  getSecret(promptId: string, description: string): Promise<string>;
}

/** The secret prompt plus a durable home for what was entered. Production:
 * `showInputBox({password:true})` and VS Code's SecretStorage. The value never
 * crosses into a webview: the wizard page only learns whether one is saved. */
export interface SecretVaultPort extends SecretInputPort {
  /** True when a value is already stored for `promptId`. */
  has(promptId: string): Promise<boolean>;
  /** Asks for the value with the password box and stores it. False when cancelled. */
  capture(promptId: string, description: string): Promise<boolean>;
  clear(promptId: string): Promise<void>;
}

/** A tiny approval gate: shows the user a diff/summary and returns whether
 * they approved writing it. Production uses a webview message round trip;
 * tests supply a fixed answer. */
export type ApprovalPort = (summary: string) => Promise<boolean>;

/** One finding from the sidecar's health audit (`health/audit`, D6). */
export interface HealthAuditFinding {
  id: string;
  severity: 'ok' | 'warn' | 'fail';
  label: string;
  detail: string;
}

export interface HealthAuditResult {
  ok: boolean;
  summaryLine: string;
  findings: HealthAuditFinding[];
}

/** Runs the health audit. Production asks the sidecar; the audit feeds the
 * Verify step as one more proof (see healthStep.ts). */
export interface HealthAuditPort {
  audit(): Promise<HealthAuditResult>;
}
