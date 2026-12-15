/**
 * CrewCoder as an ACP agent.
 *
 * Implements the agent half of the Agent Client Protocol so any ACP client
 * (CrewCode, Buzz, Zed) can drive CrewCoder over JSON-RPC on stdio. The agent
 * loop is already async and event-driven, so this is a translation layer: ACP
 * methods in, `AgentEvent`s out, `session/update` notifications back.
 */
import {
  PROTOCOL_VERSION,
  RequestError,
  type Agent,
  type AgentSideConnection,
  type AuthenticateRequest,
  type CancelNotification,
  type ContentBlock,
  type ClientCapabilities,
  type InitializeRequest,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type PermissionOption
} from "@agentclientprotocol/sdk";
import { FOLLOW_UP_BACKGROUND, runAgentLoop, type AgentLoopResult } from "../core/agent-loop.js";
import { runAgentLoopContinue } from "../core/agent-loop-continue.js";
import { compactDurableSession } from "../core/compact-session.js";
import { createSessionId } from "../core/session-store.js";
import { setSessionExternalDirectories, validateExternalDirectories } from "../core/external-directories.js";
import { loadSession as loadSessionRecord } from "../core/session-loader.js";
import { getText } from "../core/messages.js";
import { readConfig } from "../core/config.js";
import { DEFAULT_AGENT_MODE } from "../core/mode-router.js";
import type { AgentEvent } from "../core/events.js";
import type { ApprovalMode } from "../core/approval.js";
import type { AgentMode } from "../core/types.js";
import { HeuristicModelClient, type ModelClient, type ModelQuestion } from "../core/model-client.js";
import { CLIENT_SYSTEM_PROMPT_MAX_CHARS } from "../core/system-prompt.js";
import type { ApprovalControlDecision } from "../core/stdin-control.js";
import { ProviderModelClient } from "../providers/provider-model-client.js";
import { resolveModel } from "../providers/model-registry.js";
import { listProviders } from "../providers/provider-registry.js";
import { listProviderModelIds } from "../providers/model-resolution.js";
import { createClientTextFileHost, virtualFilesystemFromMeta } from "./client-files.js";
import { cacheAcpImages } from "../core/acp-image-cache.js";
import { translateEvent, withGeneratedImages, type SessionUpdate } from "./event-translator.js";
import { isToolMode, type ToolMode } from "../core/tool-mode.js";
import { toolKind, toolLocations, toolTitle } from "./tool-kind.js";
import { hostedTextTools } from "./hosted-text-tools.js";
import { ARTIFACT_TOOL_NAMES, CREWCODER_ARTIFACTS_META, artifactMethod, createArtifactTools } from "./artifacts.js";
import { clientHostedTools, CREWCODER_CLIENT_TOOLS_META, parseClientToolDefinitions, type ClientToolDefinition } from "./client-hosted-tools.js";
import { CREWCODER_QUESTIONS_META, requestProviderQuestion } from "./provider-questions.js";
import { createToolRegistry } from "../tools/index.js";
import { findProvider } from "../providers/provider-registry.js";
import { buildGlobalInstructions, CREWCODER_INSTRUCTION_POLICY_META, DEFAULT_INSTRUCTION_POLICY, nativelyLoadedGlobalSources, parseInstructionPolicy, type InstructionPolicy } from "../core/global-instructions.js";
import { CREWCODER_PROJECT_INSTRUCTIONS_META, nativelyLoadedInstructionFiles, parseHostProjectInstructions, selectHostProjectInstructions, type HostProjectInstruction } from "../core/host-project-instructions.js";

export type AcpAgentOptions = {
  /** Skips the real provider and uses the built-in heuristic client. Used by tests. */
  heuristic?: boolean;
  approvalMode?: ApprovalMode;
  mode?: AgentMode;
  /** Hard cap on model turns. 0/omitted means unlimited, per CrewCoder's default. */
  maxIterations?: number;
  /** Replaces the provider model client for prompt turns. Used by tests to observe model input. */
  modelClient?: ModelClient;
};

type AcpSession = {
  sessionId: string;
  cwd: string;
  providerId: string;
  model?: string;
  reasoningEffort?: string;
  approvalMode: ApprovalMode;
  mode: AgentMode;
  externalDirectories: string[];
  virtualFilesystem: boolean;
  /** Set once the first prompt has run, so later turns resume from the store. */
  started: boolean;
  abort?: AbortController;
  cancelled: boolean;
  /** Tool call ids already announced to the client, to avoid duplicate rows. */
  announced: Set<string>;
  /** Instructions queued by session/follow_up while the agent loop is active. */
  followUpSignal: NonNullable<import("../core/agent-loop.js").AgentLoopOptions["followUpSignal"]>;
  providerQuestionSequence: number;
  /**
   * Host-supplied system prompt from `session/set_system_prompt`. Held in
   * memory only: hosts re-send it after `session/new` or `session/load`.
   */
  systemPrompt?: string;
  /** Host-read project files from `session/set_project_instructions`; memory only, re-sent by the host. */
  projectInstructions?: HostProjectInstruction[];
  /** Host policy from `session/set_instruction_policy`; memory only, re-sent by the host. */
  instructionPolicy?: InstructionPolicy;
  hostedTextOnly?: boolean;
  /** Host-executed tools from `session/set_client_tools`; held in memory and re-sent by the host per session. */
  clientTools?: ClientToolDefinition[];
};

/**
 * Model-picker shapes. The 1.x ACP schema dropped its model API, so these are
 * declared locally to match what clients still read off `session/new`.
 */
type AcpModelInfo = { modelId: string; name: string; description?: string };
type AcpModelState = { availableModels: AcpModelInfo[]; currentModelId: string };

/** Advertised on `initialize._meta` so CrewCode can call compact instead of local summary-reset. */
export const CREWCODER_SESSION_COMPACT_META = {
  method: "session/compact",
  preview: true,
  editedSummary: true
} as const;

/** Advertised on `initialize._meta` so hosts can move identity context out of user messages. */
export const CREWCODER_SESSION_SYSTEM_PROMPT_META = {
  method: "session/set_system_prompt",
  maxChars: CLIENT_SYSTEM_PROMPT_MAX_CHARS,
  persisted: false
} as const;

/** Advertised on `initialize._meta`: each queued follow-up is reported once, when the model receives it. */
export const CREWCODER_FOLLOW_UP_DELIVERY_META = {
  version: 1,
  update: "_crewcoder/follow_up_update"
} as const;

const EXT_METHODS = new Set([
  CREWCODER_ARTIFACTS_META.listMethod,
  CREWCODER_ARTIFACTS_META.readMethod,
  CREWCODER_ARTIFACTS_META.writeMethod,
  "session/set_tool_policy",
  "session/set_client_tools",
  "session/set_system_prompt",
  "session/set_project_instructions",
  "session/set_instruction_policy",
  "session/set_model",
  "session/set_reasoning_effort",
  "session/set_approval_mode",
  "session/set_external_directories",
  "session/follow_up",
  "session/compact"
]);

let reservedNames: ReadonlySet<string> | undefined;

/** Every name CrewCoder can expose in any mode, so a host tool never shadows a built-in one. */
function reservedToolNames(): ReadonlySet<string> {
  if (!reservedNames) {
    const modes = ["general", "crewcoder", "plugin", "extension"] as const;
    const profiles = ["standalone", "crewcode"] as const;
    reservedNames = new Set([...ARTIFACT_TOOL_NAMES, ...profiles.flatMap((profile) => modes.flatMap((mode) => createToolRegistry(profile, mode).map((tool) => tool.name)))]);
  }
  return reservedNames;
}

const PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
  { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
  { optionId: "reject_always", name: "Always reject", kind: "reject_always" }
];

export class CrewCoderAcpAgent implements Agent {
  private readonly conn: AgentSideConnection;
  private readonly options: AcpAgentOptions;
  private readonly sessions = new Map<string, AcpSession>();
  private clientCapabilities: ClientCapabilities | undefined;
  private virtualFilesystem = false;
  private clientQuestions = false;
  private nativeMateGovernance = false;
  /** Host-requested tool mode; virtual-filesystem and hosted-text-only custody still force CrewCoder tools. */
  private requestedToolMode: ToolMode | undefined;
  /** Tools the user chose "always allow" for, per session. */
  private readonly alwaysAllow = new Map<string, Set<string>>();
  private readonly alwaysReject = new Map<string, Set<string>>();

  constructor(conn: AgentSideConnection, options: AcpAgentOptions = {}) {
    this.conn = conn;
    this.options = options;
  }

  async initialize(params: InitializeRequest): Promise<InitializeResponse> {
    // Retained for the lifetime of the connection: file tools consult it on
    // every read/write to decide between the client filesystem and local disk.
    this.clientCapabilities = params.clientCapabilities;
    this.virtualFilesystem = virtualFilesystemFromMeta(params._meta);
    const requestedToolMode = params._meta?.["crewcoder/toolMode"];
    this.requestedToolMode = isToolMode(requestedToolMode) ? requestedToolMode : undefined;
    const questions = params._meta?.["crewcoder/questions"];
    this.clientQuestions = Boolean(questions && typeof questions === "object" && "version" in questions && questions.version === 1);
    const governance = params._meta?.["nativemate/governance"];
    this.nativeMateGovernance = this.clientQuestions && Boolean(governance && typeof governance === "object" && "version" in governance && governance.version === 1);
    return {
      protocolVersion: Math.min(params.protocolVersion ?? PROTOCOL_VERSION, PROTOCOL_VERSION),
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: true,
          audio: false,
          embeddedContext: false
        }
      },
      authMethods: [],
      _meta: {
        "crewcoder/sessionCompact": CREWCODER_SESSION_COMPACT_META,
        "crewcoder/sessionSystemPrompt": CREWCODER_SESSION_SYSTEM_PROMPT_META,
        "crewcoder/projectInstructions": CREWCODER_PROJECT_INSTRUCTIONS_META,
        "crewcoder/instructionPolicy": CREWCODER_INSTRUCTION_POLICY_META,
        "crewcoder/sessionToolPolicy": { method: "session/set_tool_policy", version: 1, policies: ["hosted-text-only"] },
        "crewcoder/clientTools": CREWCODER_CLIENT_TOOLS_META,
        "crewcoder/artifacts": CREWCODER_ARTIFACTS_META,
        "crewcoder/questions": CREWCODER_QUESTIONS_META,
        "crewcoder/followUpDelivery": CREWCODER_FOLLOW_UP_DELIVERY_META,
        ...(this.nativeMateGovernance ? { "crewcoder/nativePermissions": { version: 1 } } : {}),
        "crewcoder/toolMode": { version: 1, modes: ["crewcoder", "native"] }
      }
    };
  }

  async authenticate(_params: AuthenticateRequest): Promise<void> {
    // Provider credentials are managed out of band by `crewcoder auth`, so
    // there is nothing to negotiate over ACP.
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    const sessionId = createSessionId();
    const session = this.createSession(sessionId, params.cwd, [], this.virtualFilesystem);
    // `models` is not in the 1.x ACP schema (the model API was removed), but
    // clients still read it off `session/new` to populate their model picker.
    // Emitting it is additive: clients that ignore it are unaffected.
    return { sessionId, models: await this.modelState(session) } as NewSessionResponse;
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    const record = await loadSessionRecord(params.sessionId).catch(() => undefined);
    if (!record) throw RequestError.resourceNotFound(params.sessionId);

    const session = this.createSession(
      record.id,
      params.cwd,
      record.externalDirectories,
      this.virtualFilesystem
    );
    // A loaded session already has a transcript, so the next prompt must
    // continue it rather than starting a fresh run.
    session.started = true;

    // ACP requires the agent to stream the restored conversation back as
    // notifications so the client can rebuild its transcript.
    for (const message of record.messages) {
      const text = getText(message).trim();
      if (!text) continue;
      if (message.role === "user") {
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text } }
        });
      } else if (message.role === "assistant") {
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }
        });
      }
    }

    return { models: await this.modelState(session) } as LoadSessionResponse;
  }

  /**
   * Session configuration extensions arrive here rather than as typed ACP 1.x
   * methods. They let a long-lived client update the active session without
   * respawning CrewCoder.
   */
  async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!EXT_METHODS.has(method)) throw RequestError.methodNotFound(method);
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const session = this.session(sessionId);

    if (method.startsWith("session/artifacts/")) {
      return artifactMethod(this.conn, session.sessionId, method, params, session.hostedTextOnly === true);
    }

    if (method === "session/set_tool_policy") {
      if (session.abort) throw RequestError.invalidParams({ reason: "Cannot change tool policy during a prompt" });
      if (params.policy !== "hosted-text-only" || params.version !== 1) throw RequestError.invalidParams({ reason: "Unsupported tool policy" });
      hostedTextTools(createClientTextFileHost(this.conn, session.sessionId, this.clientCapabilities));
      session.hostedTextOnly = true;
      return { policy: "hosted-text-only", version: 1, applied: true };
    }

    if (method === "session/set_client_tools") {
      if (session.abort) throw RequestError.invalidParams({ reason: "Cannot change client tools during a prompt" });
      if (params.version !== CREWCODER_CLIENT_TOOLS_META.version) throw RequestError.invalidParams({ reason: "Unsupported client tools version" });
      try {
        session.clientTools = parseClientToolDefinitions(params.tools, reservedToolNames());
      } catch (error) {
        throw RequestError.invalidParams({ reason: error instanceof Error ? error.message : String(error) });
      }
      return { applied: true, version: CREWCODER_CLIENT_TOOLS_META.version, count: session.clientTools.length };
    }

    if (method === "session/compact") {
      return this.compactSession(session, params);
    }

    if (method === "session/set_system_prompt") {
      return this.setSystemPrompt(session, params);
    }

    if (method === "session/set_project_instructions") {
      try {
        session.projectInstructions = parseHostProjectInstructions(params.instructions);
      } catch (error) {
        throw RequestError.invalidParams({ reason: error instanceof Error ? error.message : String(error) });
      }
      return { applied: true, count: session.projectInstructions.length, appliesTo: "next_prompt" };
    }

    if (method === "session/set_instruction_policy") {
      try {
        session.instructionPolicy = parseInstructionPolicy(params);
      } catch (error) {
        throw RequestError.invalidParams({ reason: error instanceof Error ? error.message : String(error) });
      }
      return { applied: true, version: CREWCODER_INSTRUCTION_POLICY_META.version, ...session.instructionPolicy, appliesTo: "next_prompt" };
    }

    if (method === "session/follow_up") {
      const message = typeof params.message === "string" ? params.message.trim() : "";
      if (!message) throw RequestError.invalidParams({ reason: "message is required" });
      if (!session.abort) throw RequestError.invalidParams({ reason: "session is not running" });
      const active = session.abort;
      const blocks = Array.isArray(params.images) ? params.images : [];
      const images = await promptImagePaths(session, blocks);
      if (session.abort !== active || active.signal.aborted) throw RequestError.invalidParams({ reason: "session is no longer running" });
      session.followUpSignal.messages.push(images.length ? { text: message, images } : message);
      return { queued: true };
    }

    if (method === "session/set_reasoning_effort") {
      const effort = typeof params.effort === "string" ? params.effort.trim().toLowerCase() : "";
      if (!new Set(["none", "off", "low", "medium", "high", "xhigh", "max"]).has(effort)) {
        throw RequestError.invalidParams({ reason: "effort must be one of: off, low, medium, high, xhigh, max" });
      }
      session.reasoningEffort = effort === "off" ? "none" : effort;
      return {};
    }

    if (method === "session/set_approval_mode") {
      const approvalMode = typeof params.approvalMode === "string" ? params.approvalMode.trim() : "";
      if (approvalMode !== "never" && approvalMode !== "review" && approvalMode !== "always" && approvalMode !== "full-access" && approvalMode !== "sandboxed") {
        throw RequestError.invalidParams({ reason: "approvalMode must be one of: never, review, always, full-access, sandboxed" });
      }
      session.approvalMode = approvalMode;
      return { approvalMode };
    }

    if (method === "session/set_external_directories") {
      if (!Array.isArray(params.directories) || !params.directories.every((directory) => typeof directory === "string")) {
        throw RequestError.invalidParams({ reason: "directories must be an array of paths" });
      }
      try {
        session.externalDirectories = session.started
          ? (await setSessionExternalDirectories(session.sessionId, params.directories)).externalDirectories ?? []
          : await validateExternalDirectories(session.cwd, params.directories);
      } catch (error) {
        throw RequestError.invalidParams({ reason: error instanceof Error ? error.message : String(error) });
      }
      return { externalDirectories: session.externalDirectories };
    }

    const modelId = typeof params.modelId === "string" ? params.modelId.trim() : "";
    if (!modelId) throw RequestError.invalidParams({ reason: "modelId is required" });

    // Model ids are `provider:model`. Model names contain colons of their own
    // (`qwen-2.5:free`), so split on the first one only.
    const separator = modelId.indexOf(":");
    if (separator > 0) {
      session.providerId = modelId.slice(0, separator);
      session.model = modelId.slice(separator + 1);
    } else {
      session.model = modelId;
    }
    return {};
  }

  private setSystemPrompt(session: AcpSession, params: Record<string, unknown>): Record<string, unknown> {
    if (typeof params.systemPrompt !== "string") {
      throw RequestError.invalidParams({ reason: "systemPrompt must be a string (empty clears it)" });
    }
    if (params.systemPrompt.length > CLIENT_SYSTEM_PROMPT_MAX_CHARS) {
      throw RequestError.invalidParams({ reason: `systemPrompt exceeds ${CLIENT_SYSTEM_PROMPT_MAX_CHARS} characters` });
    }
    // A running turn already built its system field. The new value applies from
    // the next prompt, which keeps one turn under one consistent instruction set.
    const systemPrompt = params.systemPrompt.trim();
    session.systemPrompt = systemPrompt || undefined;
    return { applied: true, length: systemPrompt.length, appliesTo: "next_prompt" };
  }

  private async compactSession(session: AcpSession, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (session.abort) {
      throw RequestError.invalidParams({ reason: "Cannot compact while a prompt is running. Wait for the current turn to finish." });
    }
    if (!session.started) {
      throw RequestError.invalidParams({ reason: "session has no durable transcript yet" });
    }
    await this.enforceHostedProvider(session);
    const preview = params.preview === true;
    const summary = typeof params.summary === "string" ? params.summary : undefined;
    const emit = async (event: AgentEvent): Promise<void> => {
      const update = translateEvent(event);
      if (update) await this.conn.sessionUpdate({ sessionId: session.sessionId, update: update as unknown as SessionUpdate });
    };
    try {
      const result = await compactDurableSession({
        sessionId: session.sessionId,
        modelClient: session.hostedTextOnly ? { complete: (input, signal, stream) => this.modelClientFor(session).complete({ ...input, availableTools: [], useProviderNativeFileTools: false }, signal, stream) } : this.modelClientFor(session),
        cwd: session.cwd,
        preview,
        editedSummary: summary,
        emit,
        automatic: false,
        hostedToolsOnly: session.hostedTextOnly
      });
      return {
        compacted: result.compacted,
        preview: result.preview,
        edited: result.edited,
        compactionId: result.compactionId,
        source: result.source,
        fallbackReason: result.fallbackReason,
        originalMessageCount: result.originalMessageCount,
        retainedMessageCount: result.retainedMessageCount,
        summary: result.summary
      };
    } catch (error) {
      throw RequestError.internalError({ message: error instanceof Error ? error.message : String(error) });
    }
  }

  private modelClientFor(session: AcpSession): ProviderModelClient | HeuristicModelClient {
    return this.options.heuristic
      ? new HeuristicModelClient()
      : new ProviderModelClient(session.providerId, session.cwd, session.model, undefined, session.reasoningEffort);
  }

  async cancel(params: CancelNotification): Promise<void> {
    const session = this.sessions.get(params.sessionId);
    if (!session) return;
    session.cancelled = true;
    session.abort?.abort();
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const session = this.session(params.sessionId);
    const text = promptText(params.prompt);
    if (!text && !params.prompt.some(block => block.type === "image")) throw RequestError.invalidParams({ reason: "Prompt contained no text or images" });
    const prompt = text || "See attached images.";

    if (session.abort) throw RequestError.invalidParams({ reason: "Session already has an active prompt" });
    await this.enforceHostedProvider(session);
    const abort = new AbortController();
    session.abort = abort;
    session.cancelled = false;
    session.announced.clear();

    const approvalSignal = { decisions: [] as ApprovalControlDecision[] };
    // True between a tool-free turn end and the next turn: the model had already finished a reply.
    let replyFinished = false;
    const emit = async (event: AgentEvent): Promise<void> => {
      if (event.type === "turn_start") replyFinished = false;
      else if (event.type === "turn_end") replyFinished = event.toolResults.length === 0;
      else if (event.type === "message_start" && event.message.role === "user" && event.message.background?.includes(FOLLOW_UP_BACKGROUND)) {
        const update = { sessionUpdate: CREWCODER_FOLLOW_UP_DELIVERY_META.update, status: "delivered", afterReply: replyFinished };
        await this.conn.sessionUpdate({ sessionId: session.sessionId, update: update as unknown as SessionUpdate });
        return;
      }
      if (event.type === "approval_required") {
        approvalSignal.decisions.push(await this.resolveApproval(session, event));
        return;
      }
      if (event.type === "tool_execution_start") session.announced.add(event.toolCallId);
      const update = await withGeneratedImages(translateEvent(event), event);
      // ACP v1 has no standard compaction lifecycle update. CrewCoder's additive
      // namespaced kind is intentionally passed through for capable clients;
      // clients that only know the standard union ignore the unknown kind.
      if (update) await this.conn.sessionUpdate({ sessionId: session.sessionId, update: update as unknown as SessionUpdate });
    };

    const contextWindow = (await resolveModel(session.providerId, session.model))?.metadata?.contextWindow;
    // Decided per turn because the provider can change between turns; a backend that reads the file itself must not see it twice.
    const policy = session.instructionPolicy ?? DEFAULT_INSTRUCTION_POLICY;
    const activeProvider = session.projectInstructions?.length || policy.globalInstructions || session.clientTools?.length
      ? (await listProviders({ discoverModels: false })).find(provider => provider.id === session.providerId)
      : undefined;
    const governance = params._meta?.["nativemate/governance"];
    const nativeGovernance = this.nativeMateGovernance && !session.hostedTextOnly && !this.options.heuristic
      && session.mode === "general" && session.approvalMode !== "sandboxed"
      && session.clientTools?.some(tool => tool.name === "crew_api_read")
      && governance && typeof governance === "object" && "writesBlocked" in governance && typeof governance.writesBlocked === "boolean"
      ? { writesBlocked: governance.writesBlocked }
      : undefined;
    // Governed provider processes rely on the host prompt for project instructions.
    const loadsNativeInstructions = !nativeGovernance
      || (activeProvider?.runtime !== "claude-agent-sdk" && activeProvider?.runtime !== "openai-codex-responses");
    const projectInstructions = session.projectInstructions?.length
      ? selectHostProjectInstructions(session.projectInstructions, loadsNativeInstructions ? nativelyLoadedInstructionFiles(activeProvider, session.cwd) : new Set())
      : undefined;
    const globalInstructions = policy.globalInstructions ? buildGlobalInstructions(nativelyLoadedGlobalSources(loadsNativeInstructions ? activeProvider : undefined)) : undefined;
    const loopOptions = {
      providerId: session.providerId,
      model: session.model,
      contextWindow,
      approvalMode: session.approvalMode,
      maxIterations: this.options.maxIterations,
      modelClient: this.options.modelClient ?? (this.options.heuristic
        ? undefined
        : new ProviderModelClient(session.providerId, session.cwd, session.model, undefined, session.reasoningEffort)),
      clientSystemPrompt: [session.systemPrompt, globalInstructions, projectInstructions].filter(Boolean).join("\n\n") || undefined,
      workerIdentity: policy.workerIdentity,
      approvalSignal,
      followUpSignal: session.followUpSignal,
      signal: abort.signal,
      textFiles: createClientTextFileHost(this.conn, session.sessionId, this.clientCapabilities),
      virtualFilesystem: session.hostedTextOnly || session.virtualFilesystem,
      ...(nativeGovernance ? { toolMode: "native" as const, nativeGovernance }
        : this.requestedToolMode && !session.hostedTextOnly ? { toolMode: this.requestedToolMode } : {}),
      additionalTools: [
        ...(session.hostedTextOnly ? [] : createArtifactTools(this.conn, session.sessionId)),
        ...clientHostedTools(this.conn, session.sessionId, session.clientTools ?? [], !session.hostedTextOnly
          && (activeProvider?.runtime === "claude-agent-sdk" || activeProvider?.runtime === "openai-codex-responses"))
      ],
      ...(session.hostedTextOnly ? {
        tools: hostedTextTools(createClientTextFileHost(this.conn, session.sessionId, this.clientCapabilities)),
        hostedToolsOnly: true,
        integrationProfile: "standalone" as const,
        verify: false
      } : {}),
      requestQuestion: (question: ModelQuestion) => this.resolveProviderQuestion(session, question),
      emit
    };

    let result: AgentLoopResult;
    try {
      const images = await promptImagePaths(session, params.prompt);
      result = session.started
        ? await runAgentLoopContinue({ sessionId: session.sessionId, prompt, images, mode: session.hostedTextOnly ? "general" : session.mode, cwd: session.cwd, externalDirectories: session.externalDirectories }, loopOptions)
        : await runAgentLoop(
            { prompt, images, requestedMode: session.hostedTextOnly ? "general" : session.mode, cwd: session.cwd, externalDirectories: session.externalDirectories },
            { ...loopOptions, sessionId: session.sessionId }
          );
    } catch (error) {
      if (session.cancelled) return { stopReason: "cancelled" };
      if (error instanceof RequestError) throw error;
      throw RequestError.internalError({ message: (error as Error).message });
    } finally {
      session.abort = undefined;
    }

    session.started = true;

    if (session.cancelled) return { stopReason: "cancelled" };
    // A provider failure is a failed turn, not a quiet `end_turn`. Surfacing it
    // as a JSON-RPC error is the only way the client renders it as an error.
    if (result.providerError) throw RequestError.internalError({ message: result.providerError });
    if (result.stallError) throw RequestError.internalError({ message: result.stallError });

    // Usage is reported twice on purpose. `_meta` is the spec-correct home and
    // carries the full summary (contextWindow, lastInputTokens, per-model
    // breakdown); the top-level `usage` mirror is what ACP clients written
    // against hermes already read, and its `inputTokens`/`outputTokens` names
    // line up with theirs.
    return {
      stopReason: stopReasonFor(result),
      usage: result.usage,
      _meta: { "crewcoder/usage": result.usage }
    } as PromptResponse;
  }

  private async enforceHostedProvider(session: AcpSession): Promise<void> {
    if (!session.hostedTextOnly || this.options.heuristic || this.options.modelClient) return;
    const provider = await findProvider(session.providerId);
    // External agent processes and project SDK hooks are outside this host's tool boundary.
    if (!provider || !["anthropic-messages", "openai-chat-completions", "openai-responses", "openai-codex-responses", "websocket"].includes(provider.runtime)) {
      throw RequestError.invalidParams({ reason: "Supervisor tool policy is unavailable for this provider. Select a CrewCoder tool-routed provider." });
    }
  }

  private async resolveApproval(
    session: AcpSession,
    event: Extract<AgentEvent, { type: "approval_required" }>
  ): Promise<ApprovalControlDecision> {
    if (this.alwaysReject.get(session.sessionId)?.has(event.toolName)) {
      return { approvalId: event.approvalId, approved: false, reason: "Always reject was selected for this tool." };
    }
    if (this.alwaysAllow.get(session.sessionId)?.has(event.toolName)) {
      return { approvalId: event.approvalId, approved: true, reason: "Always allow was selected for this tool." };
    }

    // CrewCoder emits `approval_required` before `tool_execution_start`, so the
    // client has not seen this tool call yet. Announce it first or the
    // permission prompt refers to a row that does not exist.
    if (!session.announced.has(event.toolCallId)) {
      session.announced.add(event.toolCallId);
      await this.conn.sessionUpdate({
        sessionId: session.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: event.toolCallId,
          title: toolTitle(event.toolName, event.args),
          kind: toolKind(event.toolName),
          status: "pending",
          rawInput: event.args,
          locations: toolLocations(event.args)
        }
      });
    }

    const response = await this.conn.requestPermission({
      sessionId: session.sessionId,
      options: PERMISSION_OPTIONS,
      toolCall: {
        toolCallId: event.toolCallId,
        title: toolTitle(event.toolName, event.args),
        kind: toolKind(event.toolName),
        status: "pending",
        rawInput: event.args
      }
    });

    if (response.outcome.outcome === "cancelled") {
      return { approvalId: event.approvalId, approved: false, reason: "Permission request cancelled." };
    }

    const optionId = response.outcome.optionId;
    // Match on prefix, not exact id: clients are known to answer with shortened
    // ids (CrewCode replies "reject") rather than echoing ours verbatim.
    const approved = optionId.startsWith("allow");
    if (optionId === "allow_always") this.remember(this.alwaysAllow, session.sessionId, event.toolName);
    if (optionId === "reject_always") this.remember(this.alwaysReject, session.sessionId, event.toolName);

    return { approvalId: event.approvalId, approved, reason: approved ? undefined : event.reason };
  }

  private async resolveProviderQuestion(session: AcpSession, question: ModelQuestion): Promise<string | undefined> {
    if (question.nativePermission && !this.nativeMateGovernance) return undefined;
    if (this.clientQuestions) {
      const requestId = `provider_question_${session.sessionId}_${(++session.providerQuestionSequence).toString(36)}`;
      return requestProviderQuestion(this.conn, session.sessionId, requestId, question, session.abort?.signal);
    }
    if (!question.options?.length) return undefined;
    const choices = providerPermissionChoices(question.options);
    const toolCallId = `provider_question_${session.sessionId}_${(++session.providerQuestionSequence).toString(36)}`;
    const rawInput = { title: question.title, options: question.options };
    await this.conn.sessionUpdate({
      sessionId: session.sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: question.title,
        kind: "other",
        status: "pending",
        rawInput
      }
    });

    const response = await this.conn.requestPermission({
      sessionId: session.sessionId,
      options: choices.map((choice) => choice.permission),
      toolCall: { toolCallId, title: question.title, kind: "other", status: "pending", rawInput }
    });
    const selectedId = response.outcome.outcome === "selected" ? response.outcome.optionId : undefined;
    const selected = choices.find((choice) => choice.permission.optionId === selectedId);
    await this.conn.sessionUpdate({
      sessionId: session.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: selected ? "completed" : "failed",
        rawOutput: selected ? { answer: selected.value } : { cancelled: true }
      }
    });
    return selected?.value;
  }

  private remember(store: Map<string, Set<string>>, sessionId: string, toolName: string): void {
    const existing = store.get(sessionId) ?? new Set<string>();
    existing.add(toolName);
    store.set(sessionId, existing);
  }

  private session(sessionId: string): AcpSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw RequestError.invalidParams({ reason: `Unknown session: ${sessionId}` });
    return session;
  }

  private createSession(
    sessionId: string,
    cwd: string,
    externalDirectories: string[] = [],
    virtualFilesystem = false
  ): AcpSession {
    const config = readConfig();
    const session: AcpSession = {
      sessionId,
      cwd,
      providerId: process.env.CREWCODER_PROVIDER ?? config.defaultProvider,
      model: process.env.CREWCODER_MODEL ?? config.defaultModel,
      approvalMode: this.options.approvalMode ?? "review",
      mode: this.options.mode ?? config.defaultMode ?? DEFAULT_AGENT_MODE,
      externalDirectories,
      virtualFilesystem,
      started: false,
      cancelled: false,
      announced: new Set(),
      followUpSignal: { messages: [] },
      providerQuestionSequence: 0
    };
    this.sessions.set(sessionId, session);
    return session;
  }

  /**
   * Built-in provider models as ACP `provider:model` choice ids. Clients group
   * the picker by the prefix, which is why CrewCoder presents as one provider
   * whose model list spans every configured backend.
   */
  private async modelState(session: AcpSession): Promise<AcpModelState | undefined> {
    const availableModels: AcpModelInfo[] = [];
    for (const provider of await listProviders()) {
      for (const name of listProviderModelIds(provider)) {
        availableModels.push({ modelId: `${provider.id}:${name}`, name: `${provider.id} / ${name}` });
      }
    }
    if (!availableModels.length) return undefined;
    const current = `${session.providerId}:${session.model ?? ""}`;
    return {
      availableModels,
      currentModelId: availableModels.some((entry) => entry.modelId === current) ? current : availableModels[0].modelId
    };
  }
}

export function providerPermissionChoices(options: NonNullable<ModelQuestion["options"]>): Array<{ permission: PermissionOption; value: string }> {
  return options.map((option) => {
    const normalized = option.value.toLowerCase();
    const sessionApproval = normalized === "acceptforsession" || normalized === "session" || normalized === "allow_always";
    const turnApproval = normalized === "accept" || normalized === "turn" || normalized === "allow" || normalized === "allow_once";
    const rejection = normalized === "decline" || normalized === "reject" || normalized === "reject_once";
    const optionId = sessionApproval ? "allow_always" : rejection ? "reject_once" : turnApproval ? "allow_once" : option.value;
    const kind: PermissionOption["kind"] = sessionApproval ? "allow_always" : rejection ? "reject_once" : "allow_once";
    return {
      permission: { optionId, name: option.label, kind },
      value: option.value
    };
  });
}

async function promptImagePaths(session: AcpSession, blocks: readonly unknown[]): Promise<string[]> {
  if (session.hostedTextOnly && blocks.some(block => block !== null && typeof block === "object" && "type" in block && block.type === "image")) {
    throw RequestError.invalidParams({ reason: "Hosted text-only sessions cannot receive images" });
  }
  try {
    return (await cacheAcpImages(session.sessionId, blocks)).map(image => image.path);
  } catch (error) {
    throw RequestError.invalidParams({ reason: error instanceof Error ? error.message : "Invalid image attachment" });
  }
}

function promptText(blocks: ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text") parts.push(block.text);
    else if (block.type === "resource_link") parts.push(block.uri);
    else if (block.type === "resource" && "text" in block.resource) parts.push(block.resource.text);
  }
  return parts.join("\n").trim();
}

function stopReasonFor(result: AgentLoopResult): PromptResponse["stopReason"] {
  if (result.approvalDenied) return "refusal";
  if (result.budgetExceeded) return "max_tokens";
  if (result.iterationCapReached) return "max_turn_requests";
  return "end_turn";
}
