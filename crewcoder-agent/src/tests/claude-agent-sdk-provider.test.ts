import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { HookCallback, HookInput } from "@anthropic-ai/claude-agent-sdk";
import type { AgentSideConnection } from "@agentclientprotocol/sdk";
import { requestProviderQuestion } from "../acp/provider-questions.js";
import type { ModelQuestion } from "../core/model-client.js";
import * as claudeExecutable from "../providers/claude-executable.js";

const queryMock = vi.hoisted(() => vi.fn());
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: queryMock,
  tool: (name: string, description: string, inputSchema: unknown, handler: unknown) => ({ name, description, inputSchema, handler }),
  createSdkMcpServer: (options: unknown) => ({ type: "sdk", name: "crewcoder", instance: {}, options })
}));

import { runClaudeAgentSdkProvider } from "../providers/claude-agent-sdk-provider.js";
import type { ProviderDefinition } from "../providers/types.js";

const provider: ProviderDefinition = { id: "claude", title: "Claude SDK", kind: "builtin", runtime: "claude-agent-sdk", command: "sdk", args: [] };

beforeEach(() => queryMock.mockReset());

/** The text of the streamed user turn the provider handed to `query`. */
async function promptText(prompt: AsyncIterable<{ message: { content: unknown } }>): Promise<string> {
  const first = await prompt[Symbol.asyncIterator]().next();
  const content = first.value?.message.content;
  return typeof content === "string" ? content : JSON.stringify(content);
}
afterEach(() => vi.restoreAllMocks());

describe("Claude Agent SDK provider", () => {
  it.each(["PostToolUse", "PostToolUseFailure"] as const)("delivers user context through %s without interrupting the query", async (hookEventName) => {
    const controller = new AbortController();
    const delivered: string[] = [];
    const deliverFollowUps = vi.fn(async (deliver: (messages: readonly string[]) => Promise<void> | void) => {
      await deliver(["also test edge cases", "continue working"]);
    });
    queryMock.mockImplementation((request: { options: { hooks: Record<string, Array<{ hooks: HookCallback[] }>>; abortController: AbortController } }) => ({
      async *[Symbol.asyncIterator]() {
        const hook = request.options.hooks[hookEventName][0].hooks[0];
        const response = await hook({ hook_event_name: hookEventName } as HookInput, "tool-1", { signal: controller.signal });
        expect(response).toMatchObject({ hookSpecificOutput: { hookEventName, additionalContext: expect.stringContaining(JSON.stringify({ role: "user", text: "also test edge cases" })) } });
        delivered.push("context delivered");
        expect(request.options.abortController.signal.aborted).toBe(false);
        yield { type: "result", subtype: "success", result: "continued with edge cases" };
      }
    }));
    const result = await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo",
      modelInput: { systemPrompt: "system", messages: [], availableTools: [] },
      stream: { executeTool: vi.fn(), deliverFollowUps }
    });
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(deliverFollowUps).toHaveBeenCalledOnce();
    expect(delivered).toEqual(["context delivered"]);
    expect(result.stdout).toBe("continued with edge cases");
    controller.abort();
    const hook = queryMock.mock.calls[0][0].options.hooks[hookEventName][0].hooks[0] as HookCallback;
    expect(await hook({ hook_event_name: hookEventName } as HookInput, "tool-2", { signal: controller.signal })).toEqual({});
    expect(deliverFollowUps).toHaveBeenCalledOnce();
  });

  it("sends reads, edits and Bash to NativeMate even in CrewCoder Full access", async () => {
    queryMock.mockReturnValue({ async *[Symbol.asyncIterator]() { yield { type: "result", subtype: "success", result: "ok" }; } });
    const extMethod = vi.fn()
      .mockResolvedValueOnce({ cancelled: false, value: "allow" })
      .mockResolvedValueOnce({ cancelled: false, value: "deny", denialReason: "file writes denied by policy" })
      .mockResolvedValueOnce({ cancelled: false, value: "deny" });
    const conn = { signal: new AbortController().signal, extMethod } as unknown as AgentSideConnection;
    const requestQuestion = vi.fn((question: ModelQuestion) => requestProviderQuestion(conn, "session", "permission", question));
    await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo",
      modelInput: { systemPrompt: "system", messages: [], availableTools: [], toolMode: "native",
        approvalMode: "full-access", nativeGovernance: { writesBlocked: true } },
      stream: { executeTool: vi.fn(), requestQuestion }
    });
    const options = queryMock.mock.calls[0][0].options;
    expect(options.permissionPrompts).toBe("host");
    expect(options.settings.permissions.ask).toEqual(expect.arrayContaining(["Read", "Edit", "Bash"]));
    expect(await options.canUseTool("Read", { file_path: "notes.txt" })).toMatchObject({ behavior: "allow" });
    expect(await options.canUseTool("Edit", { file_path: "notes.txt" })).toEqual({ behavior: "deny", message: "file writes denied by policy" });
    expect(await options.canUseTool("Bash", { command: "ls" })).toEqual({ behavior: "deny", message: "Native tool permission declined" });
    expect(requestQuestion.mock.calls.map(([question]) => question.nativePermission)).toEqual([
      { provider: "claude", tool: "Read", kind: "read", cwd: "/repo", paths: [path.resolve("/repo", "notes.txt")] },
      { provider: "claude", tool: "Edit", kind: "write", cwd: "/repo", paths: [path.resolve("/repo", "notes.txt")] },
      { provider: "claude", tool: "Bash", kind: "shell", cwd: "/repo", paths: [], command: "ls" }
    ]);
  });

  it("uses the same installed executable resolver as model discovery", async () => {
    vi.spyOn(claudeExecutable, "resolveClaudeExecutable").mockReturnValue("/installed/claude");
    queryMock.mockReturnValue({ async *[Symbol.asyncIterator]() { yield { type: "result", subtype: "success", result: "ok" }; } });
    await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo", model: "future-claude",
      modelInput: { systemPrompt: "system", messages: [], availableTools: [] },
      stream: { executeTool: vi.fn() }
    });
    expect(queryMock.mock.calls[0][0].options.pathToClaudeCodeExecutable).toBe("/installed/claude");
  });

  it("uses project context, hybrid native tools, and CrewCoder MCP execution", async () => {
    queryMock.mockImplementation((request?: { options?: unknown }) => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "system", subtype: "init", session_id: "claude-session-1", model: "claude-haiku-4-5" };
        yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking" } } };
        yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "checking" } } };
        yield { type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "text" } } };
        yield { type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "done" } } };
        yield { type: "result", subtype: "success", usage: { input_tokens: 8, output_tokens: 2 } };
      },
      options: request?.options,
      async getContextUsage() { return { totalTokens: 42 }; }
    }));
    const executeTool = vi.fn(async (call) => ({ role: "toolResult" as const, toolCallId: call.id, toolName: call.name, content: [{ type: "text" as const, text: "command ok" }], isError: false, timestamp: Date.now() }));
    const sessions: string[] = [];
    const thinking: string[] = [];

    const result = await runClaudeAgentSdkProvider({
      provider,
      prompt: "work",
      cwd: "/repo",
      model: "claude-haiku-4-5",
      modelInput: {
        systemPrompt: "CrewCoder system",
        externalDirectories: ["/shared"],
        messages: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: Date.now() }],
        availableTools: [
          { name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
          { name: "bash", description: "Run", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }
        ],
        session: { sessionId: "crew-session", continuation: false }
      },
      stream: { executeTool, onProviderSessionId: (id) => { sessions.push(id); }, onThinkingDelta: (text) => { thinking.push(text); } }
    });

    const options = queryMock.mock.calls[0][0].options;
    expect(options.settingSources).toEqual(["project"]);
    expect(options.skills).toEqual([]);
    expect(options.tools).toEqual(["Read", "Grep", "Glob", "WebSearch", "WebFetch", "AskUserQuestion"]);
    expect(options.additionalDirectories).toEqual(expect.arrayContaining([path.resolve("/shared")]));
    expect(options.systemPrompt).toMatchObject({ preset: "claude_code", append: "CrewCoder system" });
    expect(options.strictMcpConfig).toBe(true);
    expect(options.settings.autoCompactEnabled).toBe(false);
    const mcpOptions = options.mcpServers.crewcoder.options;
    expect(mcpOptions.tools.map((entry: { name: string }) => entry.name)).toEqual(["bash"]);
    await mcpOptions.tools[0].handler({ command: "pwd" });
    expect(executeTool).toHaveBeenCalledWith(expect.objectContaining({ name: "bash", arguments: { command: "pwd" } }));
    expect(sessions).toEqual(["claude-session-1"]);
    expect(thinking).toEqual(["checking"]);
    expect(result.usage).toMatchObject({ inputTokens: 8, outputTokens: 2, contextTokens: 42 });
    expect(JSON.parse(result.text).content).toEqual([{ type: "text", text: "done" }]);
  });

  it("resumes the persisted Claude-native session and routes questions", async () => {
    queryMock.mockImplementation(() => ({ async *[Symbol.asyncIterator]() { yield { type: "result", subtype: "success", result: "ok" }; } }));
    const requestQuestion = vi.fn(async () => "Safe");
    await runClaudeAgentSdkProvider({
      provider,
      prompt: "continue",
      cwd: "/repo",
      reasoningEffort: "high",
      modelInput: {
        systemPrompt: "system",
        messages: [{ role: "user", content: [{ type: "text", text: "continue" }], timestamp: Date.now() }],
        availableTools: [],
        session: { sessionId: "crew-session", providerSessionId: "claude-native", continuation: true }
      },
      stream: { executeTool: vi.fn(), requestQuestion }
    });
    const options = queryMock.mock.calls[0][0].options;
    expect(options.resume).toBe("claude-native");
    expect(options.thinking).toEqual({ type: "adaptive" });
    expect(options.effort).toBe("high");
    const decision = await options.canUseTool("AskUserQuestion", { questions: [{ question: "Approach?", options: [{ label: "Safe" }] }] });
    expect(decision).toMatchObject({ behavior: "allow", updatedInput: { answers: { "Approach?": "Safe" } } });
  });

  it("collects every Claude question sequentially and preserves existing answers", async () => {
    queryMock.mockImplementation(() => ({ async *[Symbol.asyncIterator]() { yield { type: "result", subtype: "success", result: "ok" }; } }));
    const requestQuestion = vi.fn()
      .mockResolvedValueOnce("safe-id")
      .mockResolvedValueOnce("Explain the trade-offs");
    await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo",
      modelInput: { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: 1 }], availableTools: [] },
      stream: { executeTool: vi.fn(), requestQuestion }
    });
    const decision = await queryMock.mock.calls[0][0].options.canUseTool("AskUserQuestion", {
      questions: [
        { question: "Approach?", options: [{ label: "Safe", value: "safe-id", description: "Prefer safety" }] },
        { question: "Anything else?" }
      ],
      answers: { "Already answered?": "Yes" }
    });

    expect(requestQuestion).toHaveBeenNthCalledWith(1, {
      title: "Approach?",
      allowFreeform: true,
      options: [{ label: "Safe", value: "safe-id", description: "Prefer safety" }],
      placeholder: "reply to Claude…"
    });
    expect(requestQuestion).toHaveBeenNthCalledWith(2, {
      title: "Anything else?",
      allowFreeform: true,
      options: undefined,
      placeholder: "reply to Claude…"
    });
    expect(decision).toEqual({
      behavior: "allow",
      updatedInput: {
        questions: [
          { question: "Approach?", options: [{ label: "Safe", value: "safe-id", description: "Prefer safety" }] },
          { question: "Anything else?" }
        ],
        answers: { "Already answered?": "Yes", "Approach?": "safe-id", "Anything else?": "Explain the trade-offs" }
      }
    });
  });

  it("does not ask Claude questions that already have answers", async () => {
    queryMock.mockImplementation(() => ({ async *[Symbol.asyncIterator]() { yield { type: "result", subtype: "success", result: "ok" }; } }));
    const requestQuestion = vi.fn(async () => "Dark");
    await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo",
      modelInput: { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: 1 }], availableTools: [] },
      stream: { executeTool: vi.fn(), requestQuestion }
    });
    const decision = await queryMock.mock.calls[0][0].options.canUseTool("AskUserQuestion", {
      questions: [{ question: "Approach?" }, { question: "Theme?" }],
      answers: { "Approach?": "Safe" }
    });

    expect(requestQuestion).toHaveBeenCalledOnce();
    expect(requestQuestion).toHaveBeenCalledWith(expect.objectContaining({ title: "Theme?" }));
    expect(decision).toMatchObject({ behavior: "allow", updatedInput: { answers: { "Approach?": "Safe", "Theme?": "Dark" } } });
  });

  it("denies the whole Claude question call when any question is cancelled", async () => {
    queryMock.mockImplementation(() => ({ async *[Symbol.asyncIterator]() { yield { type: "result", subtype: "success", result: "ok" }; } }));
    const requestQuestion = vi.fn().mockResolvedValueOnce("Safe").mockResolvedValueOnce(undefined);
    await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo",
      modelInput: { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: 1 }], availableTools: [] },
      stream: { executeTool: vi.fn(), requestQuestion }
    });
    const decision = await queryMock.mock.calls[0][0].options.canUseTool("AskUserQuestion", {
      questions: [{ question: "Approach?" }, { question: "Theme?" }]
    });

    expect(requestQuestion).toHaveBeenCalledTimes(2);
    expect(decision).toEqual({ behavior: "deny", message: "Question cancelled" });
  });

  it("fails closed for malformed or unavailable Claude questions", async () => {
    queryMock.mockImplementation(() => ({ async *[Symbol.asyncIterator]() { yield { type: "result", subtype: "success", result: "ok" }; } }));
    const requestQuestion = vi.fn(async () => "answer");
    await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo",
      modelInput: { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: 1 }], availableTools: [] },
      stream: { executeTool: vi.fn(), requestQuestion }
    });
    const malformed = await queryMock.mock.calls[0][0].options.canUseTool("AskUserQuestion", { questions: [{ header: "Missing question" }] });
    expect(malformed).toEqual({ behavior: "deny", message: "Interactive question unavailable" });
    expect(requestQuestion).not.toHaveBeenCalled();

    queryMock.mockClear();
    await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo",
      modelInput: { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: 1 }], availableTools: [] },
      stream: { executeTool: vi.fn() }
    });
    const unavailable = await queryMock.mock.calls[0][0].options.canUseTool("AskUserQuestion", { questions: [{ question: "Approach?" }] });
    expect(unavailable).toEqual({ behavior: "deny", message: "Interactive question unavailable" });
  });

  it("forwards completed thinking blocks when partial events are unavailable", async () => {
    queryMock.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "assistant", message: { content: [{ type: "thinking", thinking: "full reasoning" }, { type: "text", text: "answer" }] } };
        yield { type: "result", subtype: "success", result: "answer" };
      }
    }));
    const thinking: string[] = [];
    await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo", reasoningEffort: "medium",
      modelInput: { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: Date.now() }], availableTools: [], session: { sessionId: "crew", continuation: false } },
      stream: { executeTool: vi.fn(), onThinkingDelta: (text) => { thinking.push(text); } }
    });
    expect(thinking).toEqual(["full reasoning"]);
  });

  it("does not duplicate a completed thinking block after partial deltas", async () => {
    queryMock.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking" } } };
        yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "full " } } };
        yield { type: "assistant", message: { content: [{ type: "thinking", thinking: "full reasoning" }] } };
        yield { type: "result", subtype: "success", result: "answer" };
      }
    }));
    const thinking: string[] = [];
    await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo", reasoningEffort: "high",
      modelInput: { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: Date.now() }], availableTools: [], session: { sessionId: "crew", continuation: false } },
      stream: { executeTool: vi.fn(), onThinkingDelta: (text) => { thinking.push(text); } }
    });
    expect(thinking).toEqual(["full ", "reasoning"]);
  });

  it("hands existing CrewCoder history to a new Claude-native session", async () => {
    queryMock.mockImplementation(() => ({ async *[Symbol.asyncIterator]() { yield { type: "result", subtype: "success", result: "continued" }; } }));
    await runClaudeAgentSdkProvider({
      provider, prompt: "latest", cwd: "/repo",
      modelInput: {
        systemPrompt: "system",
        messages: [
          { role: "user", content: [{ type: "text", text: "earlier request" }], timestamp: 1 },
          { role: "assistant", content: [{ type: "text", text: "earlier answer" }], stopReason: "end", timestamp: 2 },
          { role: "user", content: [{ type: "text", text: "latest" }], timestamp: 3 }
        ],
        availableTools: [],
        session: { sessionId: "crew", continuation: true }
      },
      stream: { executeTool: vi.fn() }
    });
    const prompt = await promptText(queryMock.mock.calls[0][0].prompt);
    expect(prompt).toContain(JSON.stringify({ role: "assistant", content: [{ type: "text", text: "earlier answer" }] }));
    expect(prompt).toContain(JSON.stringify({ role: "user", text: "latest" }));
  });

  it("routes file tools through CrewCoder MCP when a virtual file host is active", async () => {
    queryMock.mockImplementation(() => ({ async *[Symbol.asyncIterator]() { yield { type: "result", subtype: "success", result: "ok" }; } }));
    await runClaudeAgentSdkProvider({
      provider, prompt: "read", cwd: "/remote",
      modelInput: {
        systemPrompt: "system",
        messages: [{ role: "user", content: [{ type: "text", text: "read" }], timestamp: Date.now() }],
        useProviderNativeFileTools: false,
        availableTools: [
          { name: "read", description: "Read through host", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
          { name: "grep", description: "Search through host", parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } }
        ],
        session: { sessionId: "crew", continuation: false }
      },
      stream: { executeTool: vi.fn() }
    });
    const options = queryMock.mock.calls[0][0].options;
    expect(options.tools).toEqual(["WebSearch", "WebFetch", "AskUserQuestion"]);
    expect(options.mcpServers.crewcoder.options.tools.map((entry: { name: string }) => entry.name)).toEqual(["read", "grep"]);
  });

  it("preserves actionable SDK result errors", async () => {
    queryMock.mockImplementation(() => ({ async *[Symbol.asyncIterator]() { yield { type: "result", subtype: "error_during_execution", errors: ["authentication expired"] }; } }));
    const result = await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo",
      modelInput: { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: Date.now() }], availableTools: [], session: { sessionId: "crew", continuation: false } },
      stream: { executeTool: vi.fn() }
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("authentication expired");
    expect(JSON.parse(result.text).errorMessage).toBe("authentication expired");
  });

  it("projects native read tool activity without duplicating MCP execution", async () => {
    queryMock.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "read-1", name: "Read", input: {} } } };
        yield { type: "assistant", message: { content: [{ type: "tool_use", id: "read-1", name: "Read", input: { file_path: "README.md" } }] } };
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read-1", content: "contents" }] } };
        yield { type: "result", subtype: "success", result: "done" };
      }
    }));
    const starts: Array<{ name: string; arguments: Record<string, unknown> }> = [];
    const ends: string[] = [];
    await runClaudeAgentSdkProvider({
      provider, prompt: "read", cwd: "/repo",
      modelInput: { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "read" }], timestamp: Date.now() }], availableTools: [], session: { sessionId: "crew", continuation: false } },
      stream: { executeTool: vi.fn(), onProviderToolStart: (call) => { starts.push({ name: call.name, arguments: call.arguments }); }, onProviderToolEnd: (result) => { ends.push(result.toolName); } }
    });
    expect(starts).toEqual([{ name: "Read", arguments: { file_path: "README.md" } }]);
    expect(ends).toEqual(["Read"]);
  });

  it("routes every tool through canUseTool instead of shadowing it with allowedTools", async () => {
    queryMock.mockImplementation(() => ({ async *[Symbol.asyncIterator]() { yield { type: "result", subtype: "success", result: "ok" }; } }));
    const requestQuestion = vi.fn(async () => "deny");
    await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo",
      modelInput: { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: 1 }], availableTools: [], toolMode: "native", approvalMode: "review" },
      stream: { executeTool: vi.fn(), requestQuestion }
    });
    const options = queryMock.mock.calls[0][0].options;
    expect(options.allowedTools).toBeUndefined();
    expect(await options.canUseTool("Read", { file_path: "a" })).toEqual({ behavior: "allow", updatedInput: { file_path: "a" } });
    expect(await options.canUseTool("mcp__crewcoder__edit", { path: "a" })).toEqual({ behavior: "allow", updatedInput: { path: "a" } });
    expect(requestQuestion).not.toHaveBeenCalled();
    // Native mutations still need an explicit answer.
    expect(await options.canUseTool("Bash", { command: "rm x" })).toEqual({ behavior: "deny", message: "Native tool permission declined" });
    expect(requestQuestion).toHaveBeenCalledOnce();
  });

  it("keeps Claude's input open after a result until the CLI reports idle", async () => {
    const closedAt: string[] = [];
    queryMock.mockImplementation((request: { prompt: AsyncIterable<unknown>; options: { env: Record<string, string> } }) => ({
      async *[Symbol.asyncIterator]() {
        expect(request.options.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS).toBe("1");
        const input = request.prompt[Symbol.asyncIterator]();
        expect((await input.next()).done).toBe(false);
        let stage = "running";
        const closed = input.next().then(() => { closedAt.push(stage); });
        yield { type: "system", subtype: "session_state_changed", state: "running" };
        yield { type: "result", subtype: "success", result: "first" };
        // A background task wakes Claude up again: permissions and MCP calls still need stdin.
        await new Promise((resolve) => setTimeout(resolve, 0));
        stage = "after first result";
        yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } };
        yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "tests passed" } } };
        yield { type: "result", subtype: "success" };
        await new Promise((resolve) => setTimeout(resolve, 0));
        stage = "idle";
        yield { type: "system", subtype: "session_state_changed", state: "idle" };
        await closed;
      }
    }));
    const result = await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo",
      modelInput: { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: 1 }], availableTools: [] },
      stream: { executeTool: vi.fn() }
    });
    expect(closedAt).toEqual(["idle"]);
    expect(result.stdout).toBe("first\n\ntests passed");
  });

  it("closes the input at the first result for a CLI that never reports session state", async () => {
    const closedAt: string[] = [];
    queryMock.mockImplementation((request: { prompt: AsyncIterable<unknown> }) => ({
      async *[Symbol.asyncIterator]() {
        const input = request.prompt[Symbol.asyncIterator]();
        await input.next();
        let stage = "before result";
        const closed = input.next().then(() => { closedAt.push(stage); });
        await new Promise((resolve) => setTimeout(resolve, 0));
        stage = "result";
        yield { type: "result", subtype: "success", result: "ok" };
        await closed;
      }
    }));
    await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo",
      modelInput: { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: 1 }], availableTools: [] },
      stream: { executeTool: vi.fn() }
    });
    expect(closedAt).toEqual(["result"]);
  });

  it("closes the input when the run is aborted", async () => {
    const controller = new AbortController();
    let closed = false;
    queryMock.mockImplementation((request: { prompt: AsyncIterable<unknown> }) => ({
      async *[Symbol.asyncIterator]() {
        const input = request.prompt[Symbol.asyncIterator]();
        await input.next();
        const done = input.next().then(() => { closed = true; });
        yield { type: "system", subtype: "session_state_changed", state: "running" };
        controller.abort();
        await done;
      }
    }));
    await runClaudeAgentSdkProvider({
      provider, prompt: "work", cwd: "/repo",
      modelInput: { systemPrompt: "system", messages: [{ role: "user", content: [{ type: "text", text: "work" }], timestamp: 1 }], availableTools: [] },
      stream: { executeTool: vi.fn() }
    }, controller.signal);
    expect(closed).toBe(true);
  });
});

describe("Claude Agent SDK provider resume fallback", () => {
  const history = [
    { role: "user" as const, content: [{ type: "text" as const, text: "first request" }], timestamp: 1 },
    { role: "assistant" as const, content: [{ type: "text" as const, text: "first answer" }], stopReason: "end" as const, timestamp: 2 },
    { role: "user" as const, content: [{ type: "text" as const, text: "next request" }], timestamp: 3 }
  ];
  const run = (stream: Record<string, unknown> = {}) => runClaudeAgentSdkProvider({
    provider,
    prompt: "next request",
    cwd: "/vps/repo",
    model: "claude-haiku-4-5",
    modelInput: { systemPrompt: "sys", messages: history as never, availableTools: [], session: { sessionId: "crew", continuation: true, providerSessionId: "claude-on-the-pc" } },
    stream: { executeTool: vi.fn(), ...stream }
  });
  const answering = (sessionId: string) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "system", subtype: "init", session_id: sessionId };
      yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } };
      yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "continued" } } };
      yield { type: "result", subtype: "success", usage: { input_tokens: 5, output_tokens: 1 } };
    },
    async getContextUsage() { return { totalTokens: 9 }; }
  });

  it("replays the CrewCoder transcript once when the Claude session is missing on this machine", async () => {
    queryMock
      .mockImplementationOnce(() => ({
        async *[Symbol.asyncIterator]() { throw new Error("Claude Code process exited with code 1\nNo conversation found with session ID: claude-on-the-pc"); },
        async getContextUsage() { return { totalTokens: 0 }; }
      }))
      .mockImplementationOnce(() => answering("claude-new"));
    const sessions: string[] = [];
    const result = await run({ onProviderSessionId: (id: string) => { sessions.push(id); } });

    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(queryMock.mock.calls[0][0].options.resume).toBe("claude-on-the-pc");
    expect(queryMock.mock.calls[1][0].options.resume).toBeUndefined();
    expect(await promptText(queryMock.mock.calls[1][0].prompt)).toContain("first answer");
    expect(sessions).toEqual(["claude-new"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("continued");
  });

  it("also recovers when the missing session is reported as a result error", async () => {
    queryMock
      .mockImplementationOnce(() => ({
        async *[Symbol.asyncIterator]() { yield { type: "result", subtype: "error_during_execution", errors: ["No conversation found with session ID: claude-on-the-pc"] }; },
        async getContextUsage() { return { totalTokens: 0 }; }
      }))
      .mockImplementationOnce(() => answering("claude-new"));
    const result = await run();
    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(result.exitCode).toBe(0);
  });

  it("does not retry other failures, so a real error is not hidden or run twice", async () => {
    queryMock.mockImplementationOnce(() => ({
      async *[Symbol.asyncIterator]() { throw new Error("Claude Code process exited with code 1\nrate limited"); },
      async getContextUsage() { return { totalTokens: 0 }; }
    }));
    await expect(run()).rejects.toThrow(/rate limited/);
    expect(queryMock).toHaveBeenCalledTimes(1);
  });
});
