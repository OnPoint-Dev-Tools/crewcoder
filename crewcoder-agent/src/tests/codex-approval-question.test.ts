import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCodexCliProvider } from "../providers/codex-app-server-provider.js";
import type { ModelQuestion } from "../core/model-client.js";
import type { ProviderDefinition } from "../providers/types.js";

const originalPath = process.env.CREWCODER_CODEX_PATH;
afterEach(() => {
  if (originalPath === undefined) delete process.env.CREWCODER_CODEX_PATH;
  else process.env.CREWCODER_CODEX_PATH = originalPath;
});
const provider: ProviderDefinition = {
  id: "codex-cli", title: "Codex CLI", kind: "builtin", runtime: "process", command: "codex", args: []
};

describe("native approval questions", () => {
  it("routes a scoped patch and a command through the NativeMate host with once-only decisions", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "crew-governed-question-"));
    const fakeCodex = path.join(cwd, "fake-codex.cjs");
    process.env.CREWCODER_CODEX_PATH = fakeCodex;
    fs.writeFileSync(fakeCodex, `#!/usr/bin/env node
const assert = require("node:assert/strict");
if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }
assert.ok(process.argv.includes("app-server"));
const readline = require("node:readline");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const context = { threadId:"test", turnId:"turn" };
const decisions = {};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ id: message.id, result: {} });
  else if (message.method === "thread/start") {
    assert.equal(message.params.sandbox, "read-only");
    assert.equal(message.params.approvalPolicy, "untrusted");
    send({ id: message.id, result: { thread: { id: "test" } } });
  } else if (message.method === "turn/start") {
    assert.equal(message.params.sandboxPolicy.type, "readOnly");
    send({ id: message.id, result: {turn:{id: "turn"}} });
    send({ method: "item/started", params: { ...context, item: { id: "patch", type: "fileChange", changes: [{ path: "from.txt", kind: {type: "update", movePath: "to.txt"} }] } } });
    send({ id: 901, method: "item/fileChange/requestApproval", params: { ...context, itemId: "patch" } });
    send({ id: 902, method: "item/fileChange/requestApproval", params: { ...context, itemId: "unknown" } });
    send({ id: 903, method: "item/commandExecution/requestApproval", params: { ...context, cwd: process.cwd(), command: "ls -la" } });
  } else if ([901, 902, 903].includes(message.id)) {
    decisions[message.id] = message.result.decision;
    if (Object.keys(decisions).length === 3) {
      send({ method: "item/agentMessage/delta", params: { delta: JSON.stringify(decisions) } });
      send({ method: "turn/completed", params: { turn: { status: "completed" } } });
    }
  }
});
`, { mode: 0o755 });
    const questions: ModelQuestion[] = [];
    const result = await runCodexCliProvider({
      provider, prompt: "check", cwd, model: "test",
      modelInput: { systemPrompt: "test", messages: [], availableTools: [], toolMode: "native",
        approvalMode: "full-access", nativeGovernance: { writesBlocked: true } },
      stream: { requestQuestion: async question => {
        questions.push(question);
        return question.nativePermission?.kind === "write" ? "accept" : "acceptForSession";
      } }
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({901: "accept", 902: "decline", 903: "decline"});
    expect(questions.every(question => question.options?.map(option => option.value).join(",") === "accept,decline")).toBe(true);
    expect(questions.map(question => question.nativePermission)).toEqual([
      { provider: "codex", tool: "apply_patch", kind: "write", paths: [path.join(cwd, "from.txt"), path.join(cwd, "to.txt")], cwd },
      { provider: "codex", tool: "shell", kind: "shell", paths: [cwd], cwd, command: "ls -la" }
    ]);
  });

  it.each(["accept", "acceptForSession", "decline", undefined])("keeps the reason as title, includes permission detail, and preserves decision %s", async (answer) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "crew-question-"));
    // An executable fake CLI, like codex-cli-provider.test.ts: the provider passes `-c` config
    // overrides before `app-server` (features.default_mode_request_user_input when a host can
    // answer questions), which `node <script>` would read as its own --check flag.
    const fakeCodex = path.join(cwd, "fake-codex.cjs");
    process.env.CREWCODER_CODEX_PATH = fakeCodex;
    fs.writeFileSync(fakeCodex, `#!/usr/bin/env node
if (!process.argv.includes("app-server")) process.exit(2);
const readline = require("node:readline");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ id: message.id, result: {} });
  else if (message.method === "thread/start") send({ id: message.id, result: { thread: { id: "test" } } });
  else if (message.method === "turn/start") {
    send({ id: message.id, result: {} });
    send({ id: 900, method: "item/commandExecution/requestApproval", params: {
      reason: "May I run the focused checks?", command: "powershell.exe -Command " + "source code ".repeat(1000)
    } });
  } else if (message.id === 900) {
    send({ method: "item/agentMessage/delta", params: { delta: message.result.decision } });
    send({ method: "turn/completed", params: { turn: { status: "completed" } } });
  }
});
`, { mode: 0o755 });
    const questions: ModelQuestion[] = [];
    try {
      const result = await runCodexCliProvider({
        provider, prompt: "check", cwd, model: "test",
        modelInput: { systemPrompt: "test", messages: [], availableTools: [] },
        stream: { requestQuestion: async (question) => { questions.push(question); return answer; } }
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(answer ?? "decline");
      expect(questions).toEqual([{
        kind: "permission",
        title: "May I run the focused checks?",
        detail: JSON.stringify({ command: "powershell.exe -Command " + "source code ".repeat(1000) }, null, 2),
        options: [
          { label: "Allow once", value: "accept" },
          { label: "Allow session", value: "acceptForSession" },
          { label: "Decline", value: "decline" }
        ]
      }]);
    } finally {
      // Windows can retain the fixture's cwd briefly after SIGTERM.
      await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    }
  });
});
