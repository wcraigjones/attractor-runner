import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { Agent } from "@mariozechner/pi-agent-core";
import { Type } from "@mariozechner/pi-ai";
import { resolveModelForNode } from "./model.js";
import { ensureDir, STATUS, truncateText } from "./util.js";

function resolveSafePath(baseDir, maybeRelative) {
  const root = path.resolve(baseDir);
  const resolved = path.resolve(root, String(maybeRelative ?? ""));

  if (resolved === root) {
    return resolved;
  }

  if (!resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Path escapes working directory: ${maybeRelative}`);
  }

  return resolved;
}

function runCommand(command, cwd, timeoutMs = 120_000, env = process.env) {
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
    let done = false;

    const timer = timeoutMs > 0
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
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ exitCode: 1, stdout, stderr: `${stderr}${String(error.message)}\n`, timedOut });
    });

    child.on("close", (code) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

function extractTextFromAssistantMessage(message) {
  if (!message || !Array.isArray(message.content)) {
    return "";
  }

  let text = "";
  for (const block of message.content) {
    if (block.type === "text") {
      text += block.text;
    }
  }
  return text;
}

export async function runCodingAgent({
  node,
  prompt,
  env,
  cliProvider,
  systemPrompt,
  simulate,
  stageDir,
}) {
  if (simulate) {
    return {
      status: STATUS.SUCCESS,
      responseText: "[Simulated] coding agent completed",
      toolOutputText: "",
      notes: "Coding agent simulated",
      contextUpdates: {},
    };
  }

  const model = resolveModelForNode({
    llmModel: node.attrs.llm_model,
    llmProvider: node.attrs.llm_provider,
    cliProvider,
    env,
  });

  if (!model) {
    throw new Error(`No model could be resolved for coding agent node '${node.id}'`);
  }

  const cwd = node.attrs.cwd ? String(node.attrs.cwd) : process.cwd();
  ensureDir(cwd);

  const toolOutputs = [];

  const tools = [
    {
      name: "read",
      label: "Read",
      description: "Read a file from the working directory",
      parameters: Type.Object({
        path: Type.String({ description: "Path to the file relative to cwd" }),
      }),
      execute: async (_toolCallId, params) => {
        const filePath = resolveSafePath(cwd, params.path);
        const content = fs.readFileSync(filePath, "utf8");
        return {
          content: [{ type: "text", text: content }],
          details: { path: params.path, size: content.length },
        };
      },
    },
    {
      name: "write",
      label: "Write",
      description: "Write a full file (create or overwrite)",
      parameters: Type.Object({
        path: Type.String({ description: "Path to the file relative to cwd" }),
        content: Type.String({ description: "File contents" }),
      }),
      execute: async (_toolCallId, params) => {
        const filePath = resolveSafePath(cwd, params.path);
        ensureDir(path.dirname(filePath));
        fs.writeFileSync(filePath, params.content, "utf8");
        return {
          content: [{ type: "text", text: `Wrote ${params.path}` }],
          details: { path: params.path, bytes: Buffer.byteLength(params.content, "utf8") },
        };
      },
    },
    {
      name: "edit",
      label: "Edit",
      description: "Replace old text with new text in an existing file",
      parameters: Type.Object({
        path: Type.String({ description: "Path to the file relative to cwd" }),
        old_string: Type.String({ description: "Text to find" }),
        new_string: Type.String({ description: "Replacement text" }),
      }),
      execute: async (_toolCallId, params) => {
        const filePath = resolveSafePath(cwd, params.path);
        const current = fs.readFileSync(filePath, "utf8");
        if (!current.includes(params.old_string)) {
          throw new Error(`edit failed: old_string not found in ${params.path}`);
        }
        const next = current.replace(params.old_string, params.new_string);
        fs.writeFileSync(filePath, next, "utf8");
        return {
          content: [{ type: "text", text: `Edited ${params.path}` }],
          details: { path: params.path },
        };
      },
    },
    {
      name: "bash",
      label: "Bash",
      description: "Execute a shell command in the working directory",
      parameters: Type.Object({
        command: Type.String({ description: "Shell command to execute" }),
        timeout_ms: Type.Optional(Type.Number({ description: "Timeout in milliseconds" })),
      }),
      execute: async (_toolCallId, params) => {
        const result = await runCommand(params.command, cwd, params.timeout_ms ?? 120_000, {
          ...process.env,
          ...env,
          ATTRACTOR_STAGE_DIR: stageDir,
          ATTRACTOR_NODE_ID: node.id,
        });

        const merged = `${result.stdout}${result.stderr}`;
        if (merged.trim()) {
          toolOutputs.push(merged);
        }

        if (result.timedOut) {
          throw new Error(`bash command timed out after ${params.timeout_ms ?? 120_000}ms`);
        }
        if (result.exitCode !== 0) {
          throw new Error(`bash exited with code ${result.exitCode}: ${truncateText(merged, 2000)}`);
        }

        return {
          content: [{ type: "text", text: merged || "(no output)" }],
          details: { exitCode: result.exitCode, cwd },
        };
      },
    },
  ];

  const agent = new Agent({
    initialState: {
      systemPrompt:
        systemPrompt ||
        "You are a coding agent. Use tools to read, write, edit files and run commands. Complete the task end-to-end and verify results.",
      model,
      thinkingLevel: "medium",
      tools,
    },
  });

  await agent.prompt(prompt);

  if (agent.state.error) {
    throw new Error(agent.state.error);
  }

  const assistantMessages = agent.state.messages.filter((m) => m.role === "assistant");
  const finalAssistant = assistantMessages[assistantMessages.length - 1];
  const responseText = extractTextFromAssistantMessage(finalAssistant);

  return {
    status: STATUS.SUCCESS,
    responseText: responseText || "Coding agent completed successfully.",
    toolOutputText: toolOutputs.join("\n"),
    notes: "Coding agent completed",
    contextUpdates: {
      last_stage: node.id,
      last_response: truncateText(responseText || "", 200),
    },
  };
}
