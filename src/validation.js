import { validateConditionSyntax } from "./conditions.js";

export const SEVERITY = {
  ERROR: "ERROR",
  WARNING: "WARNING",
  INFO: "INFO",
};

const SHAPE_TO_TYPE = {
  Mdiamond: "start",
  Msquare: "exit",
  box: "codergen",
  hexagon: "wait.human",
  diamond: "conditional",
  component: "parallel",
  tripleoctagon: "parallel.fan_in",
  parallelogram: "tool",
  house: "stack.manager_loop",
  tab: "coding_agent",
};

export function getNodeType(node) {
  const explicit = String(node.attrs.type ?? "").trim();
  if (explicit) return explicit;
  const shape = String(node.attrs.shape ?? "box");
  return SHAPE_TO_TYPE[shape] ?? "codergen";
}

function outgoingMap(graph) {
  const map = new Map();
  for (const nodeId of graph.nodes.keys()) {
    map.set(nodeId, []);
  }
  for (const edge of graph.edges) {
    if (!map.has(edge.from)) map.set(edge.from, []);
    map.get(edge.from).push(edge);
  }
  return map;
}

function incomingMap(graph) {
  const map = new Map();
  for (const nodeId of graph.nodes.keys()) {
    map.set(nodeId, []);
  }
  for (const edge of graph.edges) {
    if (!map.has(edge.to)) map.set(edge.to, []);
    map.get(edge.to).push(edge);
  }
  return map;
}

function findStartNodes(graph) {
  const starts = [];
  for (const node of graph.nodes.values()) {
    const id = node.id;
    const shape = String(node.attrs.shape ?? "");
    if (shape === "Mdiamond" || id === "start" || id === "Start") {
      starts.push(node);
    }
  }
  return starts;
}

function findExitNodes(graph) {
  const exits = [];
  for (const node of graph.nodes.values()) {
    const idLower = node.id.toLowerCase();
    const shape = String(node.attrs.shape ?? "");
    if (shape === "Msquare" || idLower === "exit" || idLower === "end") {
      exits.push(node);
    }
  }
  return exits;
}

function collectReachable(startId, outgoing) {
  const visited = new Set();
  const queue = [startId];

  while (queue.length > 0) {
    const nodeId = queue.shift();
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    const out = outgoing.get(nodeId) ?? [];
    for (const edge of out) {
      queue.push(edge.to);
    }
  }

  return visited;
}

function collectCanReachExits(exitIds, incoming) {
  const visited = new Set();
  const queue = [...exitIds];

  while (queue.length > 0) {
    const nodeId = queue.shift();
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    const ins = incoming.get(nodeId) ?? [];
    for (const edge of ins) {
      queue.push(edge.from);
    }
  }

  return visited;
}

export function classifySynopsis(graph) {
  let hasTool = false;
  let hasLlm = false;

  for (const node of graph.nodes.values()) {
    const type = getNodeType(node);
    if (type === "tool") {
      hasTool = true;
    }
    if (type === "codergen" || type === "coding_agent") {
      hasLlm = true;
    }
  }

  if (hasTool && hasLlm) return "HYBRID";
  if (hasTool) return "EXECUTION";
  if (hasLlm) return "PLANNING";
  return "UNKNOWN";
}

function diag(rule, severity, message, extra = {}) {
  return { rule, severity, message, ...extra };
}

export function validateGraph(graph) {
  const diagnostics = [];
  const outgoing = outgoingMap(graph);
  const incoming = incomingMap(graph);

  const starts = findStartNodes(graph);
  const exits = findExitNodes(graph);

  if (starts.length !== 1) {
    diagnostics.push(
      diag(
        "start_node",
        SEVERITY.ERROR,
        `Pipeline must have exactly one start node (shape=Mdiamond). Found ${starts.length}.`,
      ),
    );
  }

  if (exits.length !== 1) {
    diagnostics.push(
      diag(
        "terminal_node",
        SEVERITY.ERROR,
        `Pipeline must have exactly one exit node (shape=Msquare). found ${exits.length}.`,
      ),
    );
  }

  for (const edge of graph.edges) {
    if (!graph.nodes.has(edge.from)) {
      diagnostics.push(
        diag(
          "edge_target_exists",
          SEVERITY.ERROR,
          `Edge source '${edge.from}' does not exist.`,
          { edge: [edge.from, edge.to] },
        ),
      );
    }
    if (!graph.nodes.has(edge.to)) {
      diagnostics.push(
        diag(
          "edge_target_exists",
          SEVERITY.ERROR,
          `Edge target '${edge.to}' does not exist.`,
          { edge: [edge.from, edge.to] },
        ),
      );
    }

    const condition = edge.attrs.condition;
    if (condition !== undefined && condition !== null && String(condition).trim() !== "") {
      const check = validateConditionSyntax(String(condition));
      if (!check.ok) {
        diagnostics.push(
          diag(
            "condition_syntax",
            SEVERITY.ERROR,
            `Invalid condition syntax on edge ${edge.from}->${edge.to}: ${check.error}`,
            { edge: [edge.from, edge.to] },
          ),
        );
      }
    }
  }

  const start = starts[0];
  const exit = exits[0];

  if (start) {
    const incomingToStart = incoming.get(start.id) ?? [];
    if (incomingToStart.length > 0) {
      diagnostics.push(
        diag(
          "start_no_incoming",
          SEVERITY.ERROR,
          `Start node '${start.id}' has incoming edges.`,
          { node_id: start.id },
        ),
      );
    }
  }

  if (exit) {
    const outgoingFromExit = outgoing.get(exit.id) ?? [];
    if (outgoingFromExit.length > 0) {
      diagnostics.push(
        diag(
          "exit_no_outgoing",
          SEVERITY.ERROR,
          `Exit node '${exit.id}' has outgoing edges.`,
          { node_id: exit.id },
        ),
      );
    }
  }

  if (start) {
    const reachable = collectReachable(start.id, outgoing);
    for (const nodeId of graph.nodes.keys()) {
      if (!reachable.has(nodeId)) {
        diagnostics.push(
          diag(
            "reachability",
            SEVERITY.ERROR,
            `Node '${nodeId}' is unreachable (orphan).`,
            { node_id: nodeId },
          ),
        );
      }
    }

    for (const nodeId of reachable) {
      const node = graph.nodes.get(nodeId);
      if (!node) continue;
      const shape = String(node.attrs.shape ?? "");
      if (shape === "Msquare") continue;

      const out = outgoing.get(nodeId) ?? [];
      if (out.length === 0) {
        diagnostics.push(
          diag(
            "dead_end",
            SEVERITY.ERROR,
            `Node '${nodeId}' is a deadend (no outgoing edges).`,
            { node_id: nodeId },
          ),
        );
      }
    }

    if (exits.length > 0) {
      const canReachExit = collectCanReachExits(exits.map((n) => n.id), incoming);
      for (const nodeId of reachable) {
        if (!canReachExit.has(nodeId)) {
          diagnostics.push(
            diag(
              "no_path_to_exit",
              SEVERITY.ERROR,
              `Node '${nodeId}' cannot reach an exit terminal.`,
              { node_id: nodeId },
            ),
          );
        }
      }
    }
  }

  const synopsis = classifySynopsis(graph);
  diagnostics.push(diag("synopsis", SEVERITY.INFO, `Synopsis classification: ${synopsis}`));

  return { diagnostics, synopsis };
}

export function formatDiagnostics(diagnostics) {
  return diagnostics
    .map((d) => {
      const location = d.node_id ? ` node=${d.node_id}` : d.edge ? ` edge=${d.edge[0]}->${d.edge[1]}` : "";
      return `${d.severity} [${d.rule}]${location}: ${d.message}`;
    })
    .join("\n");
}

export function hasValidationErrors(diagnostics) {
  return diagnostics.some((d) => d.severity === SEVERITY.ERROR);
}
