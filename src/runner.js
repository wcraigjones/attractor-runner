import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  STATUS,
  cloneObject,
  ensureDir,
  expandGoal,
  fileExists,
  getContextValue,
  mergeContextUpdates,
  normalizeLabelForRouting,
  normalizeStatus,
  nowIso,
  parseDurationMs,
  projectContextForFidelity,
  setContextValue,
  sleep,
  toBool,
  toInt,
  truncateText,
  writeJson,
  writeText,
  readJson,
} from "./util.js";
import { evaluateCondition } from "./conditions.js";
import { getNodeType } from "./validation.js";
import { completeText, resolveModelForNode } from "./model.js";
import { runCodingAgent } from "./coding-agent.js";

function findStartNode(graph) {
  let start = undefined;
  for (const node of graph.nodes.values()) {
    if (String(node.attrs.shape ?? "") === "Mdiamond" || node.id === "start" || node.id === "Start") {
      if (start) {
        throw new Error("Multiple start nodes found");
      }
      start = node;
    }
  }
  if (!start) {
    throw new Error("No start node found");
  }
  return start;
}

function isExitNode(node) {
  return String(node.attrs.shape ?? "") === "Msquare";
}

function outgoingEdges(graph, nodeId) {
  return graph.edges.filter((edge) => edge.from === nodeId);
}

function incomingEdges(graph, nodeId) {
  return graph.edges.filter((edge) => edge.to === nodeId);
}

function bestByWeightThenLexical(edges) {
  if (edges.length === 0) return undefined;
  const sorted = [...edges].sort((a, b) => {
    const aw = toInt(a.attrs.weight, 0);
    const bw = toInt(b.attrs.weight, 0);
    if (aw !== bw) return bw - aw;
    return String(a.to).localeCompare(String(b.to));
  });
  return sorted[0];
}

function selectEdge(graph, node, outcome, context) {
  const edges = outgoingEdges(graph, node.id);
  if (edges.length === 0) return undefined;

  const conditionMatched = [];
  for (const edge of edges) {
    const condition = String(edge.attrs.condition ?? "").trim();
    if (!condition) continue;
    if (evaluateCondition(condition, outcome, context)) {
      conditionMatched.push(edge);
    }
  }

  if (conditionMatched.length > 0) {
    return bestByWeightThenLexical(conditionMatched);
  }

  if (outcome.preferred_label) {
    const preferred = normalizeLabelForRouting(outcome.preferred_label);
    for (const edge of edges) {
      const edgeLabel = normalizeLabelForRouting(edge.attrs.label ?? "");
      if (preferred && edgeLabel === preferred) {
        return edge;
      }
    }
  }

  if (Array.isArray(outcome.suggested_next_ids) && outcome.suggested_next_ids.length > 0) {
    for (const suggested of outcome.suggested_next_ids) {
      for (const edge of edges) {
        if (edge.to === suggested) {
          return edge;
        }
      }
    }
  }

  const unconditional = edges.filter((edge) => String(edge.attrs.condition ?? "").trim() === "");
  if (unconditional.length > 0) {
    return bestByWeightThenLexical(unconditional);
  }

  return bestByWeightThenLexical(edges);
}

function getRetryTarget(node, graph) {
  const direct = String(node.attrs.retry_target ?? "").trim();
  if (direct && graph.nodes.has(direct)) return direct;

  const fallback = String(node.attrs.fallback_retry_target ?? "").trim();
  if (fallback && graph.nodes.has(fallback)) return fallback;

  const graphRetry = String(graph.attrs.retry_target ?? "").trim();
  if (graphRetry && graph.nodes.has(graphRetry)) return graphRetry;

  const graphFallback = String(graph.attrs.fallback_retry_target ?? "").trim();
  if (graphFallback && graph.nodes.has(graphFallback)) return graphFallback;

  return undefined;
}

function checkGoalGates(graph, nodeOutcomes) {
  for (const node of graph.nodes.values()) {
    if (!toBool(node.attrs.goal_gate, false)) continue;
    const outcome = nodeOutcomes[node.id];
    if (!outcome) {
      return { ok: false, failedNode: node };
    }
    if (![STATUS.SUCCESS, STATUS.PARTIAL_SUCCESS].includes(outcome.status)) {
      return { ok: false, failedNode: node };
    }
  }
  return { ok: true, failedNode: undefined };
}

function extractKeyFromLabel(label) {
  const text = String(label ?? "").trim();
  if (!text) return "";

  let match = text.match(/^\[([^\]]+)\]/);
  if (match) return String(match[1]).trim().charAt(0).toUpperCase();

  match = text.match(/^([A-Za-z0-9])\)\s*/);
  if (match) return match[1].toUpperCase();

  match = text.match(/^([A-Za-z0-9])\s*-\s*/);
  if (match) return match[1].toUpperCase();

  return text.charAt(0).toUpperCase();
}

function statusFilePayload(outcome) {
  return {
    outcome: outcome.status,
    preferred_next_label: outcome.preferred_label ?? "",
    suggested_next_ids: Array.isArray(outcome.suggested_next_ids) ? outcome.suggested_next_ids : [],
    context_updates: outcome.context_updates ?? {},
    notes: outcome.notes ?? "",
    failure_reason: outcome.failure_reason ?? "",
  };
}

function parseStatusFilePayload(payload) {
  return {
    status: normalizeStatus(payload.outcome, STATUS.FAIL),
    preferred_label: payload.preferred_next_label || "",
    suggested_next_ids: Array.isArray(payload.suggested_next_ids) ? payload.suggested_next_ids : [],
    context_updates: payload.context_updates && typeof payload.context_updates === "object" ? payload.context_updates : {},
    notes: payload.notes ? String(payload.notes) : "",
    failure_reason: payload.failure_reason ? String(payload.failure_reason) : "",
  };
}

function runShellCommand(command, options) {
  const { cwd, env, timeoutMs } = options;

  return new Promise((resolve) => {
    const child = spawn("bash", ["-lc", command], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let finished = false;

    const timeout = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          // ignore
        }
        setTimeout(() => {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // ignore
          }
        }, 2_000);
      }, timeoutMs)
      : undefined;

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      if (finished) return;
      finished = true;
      if (timeout) clearTimeout(timeout);
      resolve({ exitCode: 1, stdout, stderr: `${stderr}${error.message}\n`, timedOut });
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      if (timeout) clearTimeout(timeout);
      resolve({ exitCode: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

async function runHook(command, env, cwd) {
  if (!command || !String(command).trim()) return;
  try {
    await runShellCommand(String(command), { cwd, env, timeoutMs: 30_000 });
  } catch {
    // Hook failures are intentionally ignored.
  }
}

function getHookCommand(node, graph, key) {
  const nodeKey = `tool_hooks.${key}`;
  if (node.attrs[nodeKey] !== undefined) {
    return String(node.attrs[nodeKey]);
  }
  if (graph.attrs[nodeKey] !== undefined) {
    return String(graph.attrs[nodeKey]);
  }
  return "";
}

function ensureStageDir(logsRoot, nodeId) {
  const stageDir = path.join(logsRoot, nodeId);
  ensureDir(stageDir);
  return stageDir;
}

function getIncomingFidelity(incomingEdge, node, graph) {
  const edgeFidelity = incomingEdge ? String(incomingEdge.attrs.fidelity ?? "").trim() : "";
  if (edgeFidelity) return edgeFidelity;

  const nodeFidelity = String(node.attrs.fidelity ?? "").trim();
  if (nodeFidelity) return nodeFidelity;

  const graphFidelity = String(graph.attrs.default_fidelity ?? "").trim();
  if (graphFidelity) return graphFidelity;

  return "compact";
}

function buildManifest(graph) {
  return {
    name: graph.name,
    goal: String(graph.attrs.goal ?? ""),
    label: String(graph.attrs.label ?? ""),
    start_time: nowIso(),
  };
}

function failureOutcome(reason) {
  return {
    status: STATUS.FAIL,
    context_updates: {},
    notes: "",
    failure_reason: reason,
  };
}

function successOutcome(notes = "") {
  return {
    status: STATUS.SUCCESS,
    context_updates: {},
    notes,
    failure_reason: "",
  };
}

function isCapacityOrAvailabilityError(message) {
  const m = String(message ?? "").toLowerCase();
  return (
    m.includes("resource_exhausted") ||
    m.includes("quota") ||
    m.includes("rate limit") ||
    m.includes("429") ||
    m.includes("overloaded") ||
    m.includes("503") ||
    m.includes("500") ||
    m.includes("timed out")
  );
}

function conditionFailEdge(graph, node, context) {
  const edges = outgoingEdges(graph, node.id);
  const pseudoOutcome = { status: STATUS.FAIL, preferred_label: "" };

  const failEdges = edges.filter((edge) => {
    const condition = String(edge.attrs.condition ?? "").trim();
    if (!condition) return false;
    return evaluateCondition(condition, pseudoOutcome, context);
  });

  return bestByWeightThenLexical(failEdges);
}

class PipelineRunner {
  constructor(graph, options) {
    this.graph = graph;
    this.options = options;
    this.logsRoot = path.resolve(options.logsRoot);
    this.cliProvider = options.cliProvider;

    this.context = {};
    this.completedNodes = [];
    this.nodeOutcomes = {};
    this.nodeRetries = {};
    this.nodeVisits = {};
    this.currentNodeId = undefined;
    this.incomingEdge = undefined;

    this.restartCount = options.restartCount ?? 0;
  }

  initFreshContext() {
    this.context = {};
    for (const [key, value] of Object.entries(this.graph.attrs)) {
      this.context[`graph.${key}`] = value;
    }
    if (this.graph.attrs.goal !== undefined) {
      this.context["graph.goal"] = this.graph.attrs.goal;
    }
  }

  loadResumeState(checkpoint) {
    this.context = cloneObject(checkpoint.context ?? {});
    this.completedNodes = Array.isArray(checkpoint.completed_nodes) ? [...checkpoint.completed_nodes] : [];
    this.nodeOutcomes = checkpoint.node_outcomes && typeof checkpoint.node_outcomes === "object"
      ? cloneObject(checkpoint.node_outcomes)
      : {};
    this.nodeRetries = checkpoint.node_retries && typeof checkpoint.node_retries === "object"
      ? cloneObject(checkpoint.node_retries)
      : {};
    this.currentNodeId = checkpoint.current_node ? String(checkpoint.current_node) : undefined;
  }

  saveCheckpoint() {
    const payload = {
      timestamp: nowIso(),
      current_node: this.currentNodeId ?? "",
      completed_nodes: this.completedNodes,
      node_retries: this.nodeRetries,
      context: this.context,
      node_outcomes: this.nodeOutcomes,
    };
    writeJson(path.join(this.logsRoot, "checkpoint.json"), payload);
  }

  async writeManifestIfNeeded() {
    const manifestPath = path.join(this.logsRoot, "manifest.json");
    if (fileExists(manifestPath)) {
      return;
    }
    writeJson(manifestPath, buildManifest(this.graph));
  }

  async executeWithRetry(node, projectedContext) {
    const graphDefaultRetries = this.graph.attrs.default_max_retry !== undefined
      ? toInt(this.graph.attrs.default_max_retry, 0)
      : 0;
    const maxRetries = node.attrs.max_retries !== undefined ? toInt(node.attrs.max_retries, 0) : graphDefaultRetries;
    const maxAttempts = Math.max(1, maxRetries + 1);

    let lastOutcome = failureOutcome("max retries exceeded");

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let outcome;
      try {
        outcome = await this.executeNodeOnce(node, projectedContext);
      } catch (error) {
        outcome = failureOutcome(error instanceof Error ? error.message : String(error));
      }

      outcome.status = normalizeStatus(outcome.status, STATUS.FAIL);
      outcome.context_updates = outcome.context_updates ?? {};
      outcome.suggested_next_ids = outcome.suggested_next_ids ?? [];
      outcome.preferred_label = outcome.preferred_label ?? "";

      lastOutcome = outcome;

      if ([STATUS.SUCCESS, STATUS.PARTIAL_SUCCESS].includes(outcome.status)) {
        this.nodeRetries[node.id] = attempt - 1;
        return outcome;
      }

      if ([STATUS.FAIL, STATUS.RETRY].includes(outcome.status) && attempt < maxAttempts) {
        this.nodeRetries[node.id] = attempt;
        const delayMs = Math.min(60_000, Math.floor(200 * 2 ** (attempt - 1)));
        await sleep(delayMs);
        continue;
      }

      if (outcome.status === STATUS.RETRY && toBool(node.attrs.allow_partial, false)) {
        return {
          status: STATUS.PARTIAL_SUCCESS,
          context_updates: {},
          suggested_next_ids: [],
          preferred_label: "",
          notes: "retries exhausted, partial accepted",
          failure_reason: "",
        };
      }

      return outcome;
    }

    return lastOutcome;
  }

  async executeNodeOnce(node, projectedContext) {
    const nodeType = getNodeType(node);
    const stageDir = ensureStageDir(this.logsRoot, node.id);

    writeJson(path.join(stageDir, "context.json"), projectedContext);

    if (nodeType === "start") {
      const outcome = successOutcome("Start node");
      writeJson(path.join(stageDir, "status.json"), statusFilePayload(outcome));
      return outcome;
    }

    if (nodeType === "exit") {
      const outcome = successOutcome("Exit node");
      writeJson(path.join(stageDir, "status.json"), statusFilePayload(outcome));
      return outcome;
    }

    if (nodeType === "codergen") {
      let prompt = String(node.attrs.prompt ?? "").trim();
      if (!prompt) {
        prompt = String(node.attrs.label ?? node.id);
      }
      prompt = expandGoal(prompt, this.graph.attrs.goal ?? "");

      writeText(path.join(stageDir, "prompt.md"), prompt);

      let responseText = "";
      if (this.options.simulate) {
        responseText = `[Simulated] Response for stage: ${node.id}`;
      } else {
        const model = resolveModelForNode({
          llmModel: node.attrs.llm_model,
          llmProvider: node.attrs.llm_provider,
          cliProvider: this.cliProvider,
          env: process.env,
        });

        if (!model) {
          throw new Error(`No model resolved for node '${node.id}'`);
        }

        const timeoutMs = parseDurationMs(node.attrs.timeout, 25_000) ?? 25_000;
        const makeSignal = () => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          return { signal: controller.signal, clear: () => clearTimeout(timer) };
        };

        const tryComplete = async (candidateModel) => {
          const timeout = makeSignal();
          try {
            return await completeText({
              model: candidateModel,
              prompt,
              systemPrompt: this.options.systemPrompt,
              env: process.env,
              signal: timeout.signal,
            });
          } finally {
            timeout.clear();
          }
        };

        let completed;
        try {
          completed = await tryComplete(model);
        } catch (error) {
          const primaryMessage = error instanceof Error ? error.message : String(error);
          if (!isCapacityOrAvailabilityError(primaryMessage)) {
            throw error;
          }

          const fallbackModel = resolveModelForNode({
            llmModel: undefined,
            llmProvider: node.attrs.llm_provider,
            cliProvider: this.cliProvider,
            env: process.env,
          });

          if (!fallbackModel || (fallbackModel.id === model.id && fallbackModel.provider === model.provider)) {
            throw error;
          }

          try {
            completed = await tryComplete(fallbackModel);
          } catch (fallbackError) {
            const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
            throw new Error(`${primaryMessage}\nFallback failed: ${fallbackMessage}`);
          }
        }

        responseText = completed.text;
      }

      writeText(path.join(stageDir, "response.md"), responseText);

      const outcome = {
        status: STATUS.SUCCESS,
        preferred_label: "",
        suggested_next_ids: [],
        context_updates: {
          last_stage: node.id,
          last_response: truncateText(responseText, 200),
        },
        notes: `Stage completed: ${node.id}`,
        failure_reason: "",
      };

      writeJson(path.join(stageDir, "status.json"), statusFilePayload(outcome));
      return outcome;
    }

    if (nodeType === "coding_agent") {
      let prompt = String(node.attrs.prompt ?? "").trim();
      if (!prompt) {
        prompt = String(node.attrs.label ?? node.id);
      }
      prompt = expandGoal(prompt, this.graph.attrs.goal ?? "");
      writeText(path.join(stageDir, "prompt.md"), prompt);

      const result = await runCodingAgent({
        node,
        prompt,
        env: process.env,
        cliProvider: this.cliProvider,
        systemPrompt: this.options.systemPrompt,
        simulate: this.options.simulate,
        stageDir,
      });

      writeText(path.join(stageDir, "response.md"), result.responseText);
      if (result.toolOutputText && result.toolOutputText.trim()) {
        writeText(path.join(stageDir, "tool_output.txt"), result.toolOutputText);
      }

      const outcome = {
        status: normalizeStatus(result.status, STATUS.SUCCESS),
        preferred_label: "",
        suggested_next_ids: [],
        context_updates: result.contextUpdates ?? {},
        notes: result.notes ?? "",
        failure_reason: "",
      };

      writeJson(path.join(stageDir, "status.json"), statusFilePayload(outcome));
      return outcome;
    }

    if (nodeType === "wait.human") {
      const edges = outgoingEdges(this.graph, node.id);
      if (edges.length === 0) {
        return failureOutcome("No outgoing edges for human gate");
      }

      const choices = edges.map((edge) => {
        const label = edge.attrs.label ? String(edge.attrs.label) : edge.to;
        return {
          edge,
          label,
          key: extractKeyFromLabel(label),
        };
      });

      const question = String(node.attrs.prompt ?? node.attrs.label ?? "Select an option:");
      let selected = choices[0];
      let answerText = selected.label;

      if (!this.options.autoApprove) {
        answerText = selected.label;
      }

      writeText(path.join(stageDir, "prompt.md"), question);
      writeText(path.join(stageDir, "response.md"), answerText);

      const outcome = {
        status: STATUS.SUCCESS,
        preferred_label: "",
        suggested_next_ids: [selected.edge.to],
        context_updates: {
          "human.gate.selected": selected.key,
          "human.gate.label": selected.label,
        },
        notes: `Selected ${selected.label}`,
        failure_reason: "",
      };

      writeJson(path.join(stageDir, "status.json"), statusFilePayload(outcome));
      return outcome;
    }

    if (nodeType === "conditional") {
      const outcome = successOutcome(`Conditional node evaluated: ${node.id}`);
      writeJson(path.join(stageDir, "status.json"), statusFilePayload(outcome));
      return outcome;
    }

    if (nodeType === "parallel.fan_in") {
      const outcome = successOutcome(`Fan-in completed: ${node.id}`);
      writeJson(path.join(stageDir, "status.json"), statusFilePayload(outcome));
      return outcome;
    }

    if (nodeType === "stack.manager_loop") {
      const maxCycles = Math.max(1, toInt(node.attrs.max_cycles, 1000));
      const stopKey = String(node.attrs.stop_condition_key ?? "manager.stop");
      const waitMs = Math.max(0, toInt(node.attrs.wait_ms, 1000));

      for (let cycle = 1; cycle <= maxCycles; cycle += 1) {
        const stopRaw = getContextValue(this.context, stopKey);
        const stop = toBool(stopRaw, false) || String(stopRaw ?? "").toLowerCase() === "true";
        if (stop) {
          const outcome = successOutcome("manager stop condition met");
          writeJson(path.join(stageDir, "status.json"), statusFilePayload(outcome));
          return outcome;
        }

        if (waitMs > 0) {
          await sleep(waitMs);
        }
      }

      const failed = failureOutcome(`max_cycles exceeded (${maxCycles})`);
      writeJson(path.join(stageDir, "status.json"), statusFilePayload(failed));
      return failed;
    }

    if (nodeType === "tool") {
      const prompt = expandGoal(String(node.attrs.prompt ?? ""), this.graph.attrs.goal ?? "");
      const promptFile = path.join(stageDir, "prompt.txt");
      writeText(promptFile, prompt);
      const statusPath = path.join(stageDir, "status.json");
      if (fileExists(statusPath)) {
        fs.unlinkSync(statusPath);
      }

      const command = String(node.attrs.tool_command ?? "").trim();
      if (!command) {
        const failed = failureOutcome("No tool_command specified");
        writeJson(statusPath, statusFilePayload(failed));
        return failed;
      }

      const baseEnv = {
        ...process.env,
        ATTRACTOR_STAGE_DIR: stageDir,
        ATTRACTOR_NODE_ID: node.id,
        ATTRACTOR_LOGS_ROOT: this.logsRoot,
        ATTRACTOR_PROMPT_FILE: promptFile,
        TOOL_NAME: "shell",
        NODE_ID: node.id,
      };

      const preHook = getHookCommand(node, this.graph, "pre");
      const postHook = getHookCommand(node, this.graph, "post");

      await runHook(preHook, baseEnv, process.cwd());

      const timeoutMs = parseDurationMs(node.attrs.timeout, 10_000) ?? 10_000;
      const result = await runShellCommand(command, {
        cwd: process.cwd(),
        env: baseEnv,
        timeoutMs,
      });

      const mergedOutput = `${result.stdout}${result.stderr}`;
      writeText(path.join(stageDir, "tool_output.txt"), mergedOutput);

      await runHook(
        postHook,
        {
          ...baseEnv,
          EXIT_CODE: String(result.exitCode),
        },
        process.cwd(),
      );

      if (fileExists(statusPath)) {
        const parsed = parseStatusFilePayload(readJson(statusPath));
        return parsed;
      }

      if (result.timedOut) {
        if (toBool(node.attrs.auto_status, false)) {
          return {
            status: STATUS.SUCCESS,
            preferred_label: "",
            suggested_next_ids: [],
            context_updates: {},
            notes: "auto_status synthesized success after timeout",
            failure_reason: "",
          };
        }

        const failed = failureOutcome(`tool timed out after ${timeoutMs}ms`);
        writeJson(statusPath, statusFilePayload(failed));
        return failed;
      }

      if (result.exitCode !== 0) {
        if (toBool(node.attrs.auto_status, false)) {
          return {
            status: STATUS.SUCCESS,
            preferred_label: "",
            suggested_next_ids: [],
            context_updates: {},
            notes: "auto_status synthesized success",
            failure_reason: "",
          };
        }

        const failed = failureOutcome(`tool exited with code ${result.exitCode}`);
        writeJson(statusPath, statusFilePayload(failed));
        return failed;
      }

      const outcome = {
        status: STATUS.SUCCESS,
        preferred_label: "",
        suggested_next_ids: [],
        context_updates: {
          "tool.output": mergedOutput.trim(),
          last_stage: node.id,
        },
        notes: `Tool completed: ${command}`,
        failure_reason: "",
      };

      writeJson(statusPath, statusFilePayload(outcome));
      return outcome;
    }

    const outcome = successOutcome(`Default handler for type '${nodeType}'`);
    writeJson(path.join(stageDir, "status.json"), statusFilePayload(outcome));
    return outcome;
  }

  async executeParallelNode(node, projectedContext) {
    const stageDir = ensureStageDir(this.logsRoot, node.id);
    const branchEdges = outgoingEdges(this.graph, node.id);
    if (branchEdges.length === 0) {
      const failed = failureOutcome("parallel node has no branches");
      writeJson(path.join(stageDir, "status.json"), statusFilePayload(failed));
      return { outcome: failed, joinNodeId: undefined, branchRecords: [] };
    }

    const branchNodeIds = branchEdges.map((edge) => edge.to);

    let joinNodeId = undefined;
    if (branchNodeIds.length > 0) {
      let common = undefined;
      for (const branchId of branchNodeIds) {
        const targets = new Set(outgoingEdges(this.graph, branchId).map((e) => e.to));
        if (!common) {
          common = targets;
        } else {
          common = new Set([...common].filter((t) => targets.has(t)));
        }
      }
      if (common && common.size > 0) {
        const joinCandidates = [...common];
        joinCandidates.sort();
        joinNodeId = joinCandidates[0];
      }
    }

    const branchRecords = [];
    let failCount = 0;

    for (const branchNodeId of branchNodeIds) {
      const branchNode = this.graph.nodes.get(branchNodeId);
      if (!branchNode) continue;

      const branchContext = cloneObject(projectedContext);
      const branchOutcome = await this.executeWithRetry(branchNode, branchContext);

      const branchStatus = normalizeStatus(branchOutcome.status, STATUS.FAIL);
      if (![STATUS.SUCCESS, STATUS.PARTIAL_SUCCESS].includes(branchStatus)) {
        failCount += 1;
      }

      branchRecords.push({ nodeId: branchNodeId, outcome: { ...branchOutcome, status: branchStatus } });
    }

    const contextUpdates = {
      "parallel.fail_count": failCount,
    };

    for (const record of branchRecords) {
      contextUpdates[`parallel.branch.${record.nodeId}.status`] = record.outcome.status;
    }

    const outcome = {
      status: STATUS.SUCCESS,
      preferred_label: "",
      suggested_next_ids: [],
      context_updates: contextUpdates,
      notes: `Parallel completed with ${failCount} failed branches`,
      failure_reason: "",
    };

    writeJson(path.join(stageDir, "status.json"), statusFilePayload(outcome));
    return { outcome, joinNodeId, branchRecords };
  }

  determineResumeNode() {
    if (!this.currentNodeId) {
      return this.options.startNodeId ?? findStartNode(this.graph).id;
    }

    const currentOutcome = this.nodeOutcomes[this.currentNodeId];
    if (!currentOutcome) {
      return this.currentNodeId;
    }

    if (normalizeStatus(currentOutcome.status, STATUS.FAIL) === STATUS.FAIL) {
      return this.currentNodeId;
    }

    const node = this.graph.nodes.get(this.currentNodeId);
    if (!node) {
      return this.currentNodeId;
    }

    const edge = selectEdge(this.graph, node, currentOutcome, this.context);
    if (edge) {
      this.incomingEdge = edge;
      return edge.to;
    }

    return this.currentNodeId;
  }

  async run(checkpoint) {
    ensureDir(this.logsRoot);
    await this.writeManifestIfNeeded();

    if (checkpoint) {
      this.loadResumeState(checkpoint);
    } else {
      this.initFreshContext();
      this.currentNodeId = this.options.startNodeId ?? findStartNode(this.graph).id;
    }

    let nodeId = checkpoint ? this.determineResumeNode() : this.currentNodeId;

    while (true) {
      const node = this.graph.nodes.get(nodeId);
      if (!node) {
        throw new Error(`Node '${nodeId}' not found`);
      }

      setContextValue(this.context, "current_node", node.id);

      if (isExitNode(node)) {
        const gateCheck = checkGoalGates(this.graph, this.nodeOutcomes);
        if (!gateCheck.ok && gateCheck.failedNode) {
          const retryTarget = getRetryTarget(gateCheck.failedNode, this.graph);
          if (retryTarget) {
            nodeId = retryTarget;
            this.incomingEdge = undefined;
            continue;
          }
          throw new Error(`Goal gate unsatisfied for node '${gateCheck.failedNode.id}'`);
        }

        this.currentNodeId = node.id;
        this.saveCheckpoint();
        return {
          status: STATUS.SUCCESS,
          completedNodes: this.completedNodes,
          nodeOutcomes: this.nodeOutcomes,
          logsRoot: this.logsRoot,
        };
      }

      const maxVisits = toInt(node.attrs.max_visits, 0);
      const visited = toInt(this.nodeVisits[node.id], 0);
      if (maxVisits > 0 && visited >= maxVisits) {
        throw new Error(`Node '${node.id}' exceeded max_visits=${maxVisits}`);
      }
      this.nodeVisits[node.id] = visited + 1;

      const fidelity = getIncomingFidelity(this.incomingEdge, node, this.graph);
      const projectedContext = projectContextForFidelity(this.context, fidelity);

      let outcome;
      let branchRecords = [];
      let jumpToNode = undefined;

      if (getNodeType(node) === "parallel") {
        const parallelResult = await this.executeParallelNode(node, projectedContext);
        outcome = parallelResult.outcome;
        branchRecords = parallelResult.branchRecords;
        jumpToNode = parallelResult.joinNodeId;
      } else {
        outcome = await this.executeWithRetry(node, projectedContext);
      }

      outcome.status = normalizeStatus(outcome.status, STATUS.FAIL);

      this.completedNodes.push(node.id);
      this.nodeOutcomes[node.id] = {
        status: outcome.status,
        notes: outcome.notes ?? "",
        failure_reason: outcome.failure_reason ?? "",
        preferred_label: outcome.preferred_label ?? "",
        suggested_next_ids: outcome.suggested_next_ids ?? [],
      };

      if (branchRecords.length > 0) {
        for (const record of branchRecords) {
          this.completedNodes.push(record.nodeId);
          this.nodeOutcomes[record.nodeId] = {
            status: normalizeStatus(record.outcome.status, STATUS.FAIL),
            notes: record.outcome.notes ?? "",
            failure_reason: record.outcome.failure_reason ?? "",
            preferred_label: record.outcome.preferred_label ?? "",
            suggested_next_ids: record.outcome.suggested_next_ids ?? [],
          };
        }
      }

      mergeContextUpdates(this.context, outcome.context_updates ?? {});
      setContextValue(this.context, "outcome", outcome.status);
      if (outcome.preferred_label) {
        setContextValue(this.context, "preferred_label", outcome.preferred_label);
      }

      this.currentNodeId = node.id;
      this.saveCheckpoint();

      if (outcome.status === STATUS.FAIL) {
        const failEdge = conditionFailEdge(this.graph, node, this.context);
        if (failEdge) {
          if (toBool(failEdge.attrs.loop_restart, false)) {
            return this.restartFromEdge(failEdge);
          }
          this.incomingEdge = failEdge;
          nodeId = failEdge.to;
          continue;
        }

        const retryTarget = getRetryTarget(node, this.graph);
        if (retryTarget) {
          nodeId = retryTarget;
          this.incomingEdge = undefined;
          continue;
        }

        if (toBool(node.attrs.goal_gate, false)) {
          throw new Error(
            `Goal gate unsatisfied for node '${node.id}': ${outcome.failure_reason || "stage failed"}`,
          );
        }

        throw new Error(outcome.failure_reason || `Stage '${node.id}' failed`);
      }

      if (jumpToNode) {
        nodeId = jumpToNode;
        this.incomingEdge = undefined;
        continue;
      }

      const nextEdge = selectEdge(this.graph, node, outcome, this.context);
      if (!nextEdge) {
        return {
          status: outcome.status,
          completedNodes: this.completedNodes,
          nodeOutcomes: this.nodeOutcomes,
          logsRoot: this.logsRoot,
        };
      }

      if (toBool(nextEdge.attrs.loop_restart, false)) {
        return this.restartFromEdge(nextEdge);
      }

      this.incomingEdge = nextEdge;
      nodeId = nextEdge.to;
    }
  }

  async restartFromEdge(edge) {
    this.restartCount += 1;
    const restartDir = path.join(this.logsRoot, `restart-${this.restartCount}`);

    const runner = new PipelineRunner(this.graph, {
      ...this.options,
      logsRoot: restartDir,
      resume: false,
      startNodeId: edge.to,
      restartCount: this.restartCount,
    });

    runner.initFreshContext();
    return runner.run();
  }
}

export async function runPipeline(graph, options) {
  const runner = new PipelineRunner(graph, options);

  let checkpoint;
  if (options.resume) {
    const checkpointPath = path.join(path.resolve(options.logsRoot), "checkpoint.json");
    if (!fileExists(checkpointPath)) {
      throw new Error(`Resume requested but checkpoint not found: ${checkpointPath}`);
    }
    checkpoint = readJson(checkpointPath);
  }

  return runner.run(checkpoint);
}
