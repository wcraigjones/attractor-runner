import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { parseDot } from "./dot-parser.js";
import { formatDiagnostics, hasValidationErrors, validateGraph } from "./validation.js";
import { runPipeline } from "./runner.js";

function printUsage() {
  const usage = `attractor - DOT pipeline runner

Usage:
  attractor <pipeline.dot> [options]
  attractor --validate <pipeline.dot>
  attractor --resume <logs_dir> <pipeline.dot> [options]

Options:
  --validate              Validate only (no execution)
  --resume <logs_dir>     Resume from logs_dir/checkpoint.json
  --logs <dir>            Logs/artifacts output directory
  --simulate              Simulate LLM/coding-agent nodes
  --auto-approve          Auto-select first option for human gates
  --quiet                 Suppress non-error output
  --provider <provider>   Default LLM provider for nodes without llm_provider
  --model <model>         Default LLM model for nodes without llm_model
  --system-prompt <text>  Override system prompt for model nodes
  --help                  Show this help
`;
  process.stdout.write(`${usage}\n`);
}

function parseArgs(argv) {
  const options = {
    validate: false,
    simulate: false,
    autoApprove: false,
    quiet: false,
    logsRoot: undefined,
    resume: false,
    resumeDir: undefined,
    cliProvider: undefined,
    cliModel: undefined,
    systemPrompt: undefined,
    dotFile: undefined,
  };

  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }

    if (arg === "--validate") {
      options.validate = true;
      continue;
    }

    if (arg === "--simulate") {
      options.simulate = true;
      continue;
    }

    if (arg === "--auto-approve") {
      options.autoApprove = true;
      continue;
    }

    if (arg === "--quiet") {
      options.quiet = true;
      continue;
    }

    if (arg === "--logs") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--logs requires a directory path");
      }
      options.logsRoot = next;
      i += 1;
      continue;
    }

    if (arg === "--resume") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--resume requires a logs directory path");
      }
      options.resume = true;
      options.resumeDir = next;
      i += 1;
      continue;
    }

    if (arg === "--provider") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--provider requires a value");
      }
      options.cliProvider = next;
      i += 1;
      continue;
    }

    if (arg === "--model") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--model requires a value");
      }
      options.cliModel = next;
      i += 1;
      continue;
    }

    if (arg === "--system-prompt") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--system-prompt requires a value");
      }
      options.systemPrompt = next;
      i += 1;
      continue;
    }

    if (arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    }

    positionals.push(arg);
  }

  if (positionals.length > 0) {
    options.dotFile = positionals[positionals.length - 1];
  }

  if (options.help) {
    return options;
  }

  if (!options.dotFile) {
    throw new Error("No DOT file provided");
  }

  if (options.resume && options.resumeDir) {
    options.logsRoot = options.logsRoot || options.resumeDir;
  }

  if (!options.logsRoot) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    options.logsRoot = path.join(process.cwd(), `attractor-run-${timestamp}`);
  }

  return options;
}

function applyCliModelDefaults(graph, cliProvider, cliModel) {
  for (const node of graph.nodes.values()) {
    const shape = String(node.attrs.shape ?? "box");
    const type = String(node.attrs.type ?? "");

    const isModelNode = shape === "box" || shape === "tab" || type === "codergen" || type === "coding_agent";
    if (!isModelNode) continue;

    if (cliModel && node.attrs.llm_model === undefined) {
      node.attrs.llm_model = cliModel;
    }
    if (cliProvider && node.attrs.llm_provider === undefined) {
      node.attrs.llm_provider = cliProvider;
    }
  }
}

function readDotFile(dotFilePath) {
  const absolute = path.resolve(dotFilePath);
  if (!fs.existsSync(absolute)) {
    throw new Error(`DOT file not found: ${absolute}`);
  }
  return fs.readFileSync(absolute, "utf8");
}

export async function main(argv) {
  dotenv.config();

  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n\n`);
    printUsage();
    process.exit(1);
  }

  if (options.help) {
    printUsage();
    return;
  }

  let graph;
  try {
    const dotSource = readDotFile(options.dotFile);
    graph = parseDot(dotSource);
    applyCliModelDefaults(graph, options.cliProvider, options.cliModel);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Parse error: ${message}\n`);
    process.exit(1);
  }

  const validation = validateGraph(graph);
  const formattedDiagnostics = formatDiagnostics(validation.diagnostics);

  if (options.validate) {
    if (formattedDiagnostics.trim()) {
      process.stdout.write(`${formattedDiagnostics}\n`);
    }
    process.stdout.write(`Synopsis: ${validation.synopsis}\n`);

    if (!hasValidationErrors(validation.diagnostics)) {
      process.stdout.write("No issues found.\n");
      return;
    }

    process.exit(1);
  }

  if (hasValidationErrors(validation.diagnostics)) {
    process.stderr.write(`${formattedDiagnostics}\n`);
    process.stderr.write(`Synopsis: ${validation.synopsis}\n`);
    process.exit(1);
  }

  try {
    const result = await runPipeline(graph, {
      logsRoot: options.logsRoot,
      simulate: options.simulate,
      autoApprove: options.autoApprove,
      quiet: options.quiet,
      resume: options.resume,
      cliProvider: options.cliProvider,
      systemPrompt: options.systemPrompt,
      startNodeId: undefined,
    });

    if (!options.quiet) {
      process.stdout.write(`Pipeline completed with status=${result.status}\n`);
      process.stdout.write(`Logs: ${path.resolve(options.logsRoot)}\n`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  }
}
