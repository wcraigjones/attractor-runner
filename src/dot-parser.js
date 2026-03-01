import { toBool } from "./util.js";

function stripCommentsPreservingStrings(source) {
  let out = "";
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function decodeStringLiteral(raw) {
  return raw
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\r/g, "\r")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

function parseBareValue(raw) {
  if (/^-?\d+$/.test(raw)) {
    return Number.parseInt(raw, 10);
  }
  if (/^-?\d+\.\d+$/.test(raw)) {
    return Number.parseFloat(raw);
  }
  if (/^(true|false)$/i.test(raw)) {
    return toBool(raw, false);
  }
  return raw;
}

function tokenize(source) {
  const stripped = stripCommentsPreservingStrings(source);
  const tokens = [];
  let i = 0;

  const isWhitespace = (c) => /\s/.test(c);
  const isPunctuation = (c) => ["{", "}", "[", "]", "=", ",", ";"].includes(c);

  while (i < stripped.length) {
    const ch = stripped[i];

    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }

    if (ch === "-" && stripped[i + 1] === ">") {
      tokens.push({ type: "arrow", value: "->" });
      i += 2;
      continue;
    }

    if (isPunctuation(ch)) {
      tokens.push({ type: ch, value: ch });
      i += 1;
      continue;
    }

    if (ch === '"') {
      i += 1;
      let raw = "";
      let escaped = false;
      while (i < stripped.length) {
        const c = stripped[i];
        if (escaped) {
          raw += `\\${c}`;
          escaped = false;
          i += 1;
          continue;
        }
        if (c === "\\") {
          escaped = true;
          i += 1;
          continue;
        }
        if (c === '"') {
          i += 1;
          break;
        }
        raw += c;
        i += 1;
      }
      tokens.push({ type: "string", value: decodeStringLiteral(raw) });
      continue;
    }

    let value = "";
    while (i < stripped.length) {
      const c = stripped[i];
      if (isWhitespace(c) || isPunctuation(c) || (c === "-" && stripped[i + 1] === ">")) {
        break;
      }
      value += c;
      i += 1;
    }

    if (value.length === 0) {
      throw new Error(`Unexpected character while tokenizing: ${ch}`);
    }

    tokens.push({ type: "word", value });
  }

  return tokens;
}

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.index = 0;
  }

  peek(offset = 0) {
    return this.tokens[this.index + offset];
  }

  consume() {
    const token = this.tokens[this.index];
    this.index += 1;
    return token;
  }

  match(type, value = undefined) {
    const token = this.peek();
    if (!token) return false;
    if (token.type !== type) return false;
    if (value !== undefined && token.value !== value) return false;
    return true;
  }

  expect(type, value = undefined, message = undefined) {
    const token = this.consume();
    if (!token || token.type !== type || (value !== undefined && token.value !== value)) {
      const got = token ? `${token.type}:${token.value}` : "<eof>";
      throw new Error(message ?? `Expected ${value ?? type}, got ${got}`);
    }
    return token;
  }

  expectWord(message = "Expected identifier") {
    const token = this.consume();
    if (!token || (token.type !== "word" && token.type !== "string")) {
      const got = token ? `${token.type}:${token.value}` : "<eof>";
      throw new Error(`${message}, got ${got}`);
    }
    return String(token.value);
  }

  parseValue() {
    const token = this.consume();
    if (!token) {
      throw new Error("Expected value, got <eof>");
    }
    if (token.type === "string") {
      return token.value;
    }
    if (token.type === "word") {
      return parseBareValue(token.value);
    }
    throw new Error(`Expected value token, got ${token.type}:${token.value}`);
  }

  parseAttrBlock() {
    this.expect("[", "[", "Expected '[' for attribute block");
    const attrs = {};

    while (!this.match("]", "]")) {
      const key = this.expectWord("Expected attribute key");
      this.expect("=", "=", `Expected '=' after attribute key '${key}'`);
      const value = this.parseValue();
      attrs[key] = value;

      if (this.match(",", ",")) {
        this.consume();
      }
    }

    this.expect("]", "]");
    return attrs;
  }

  parseAttrBlockOptional() {
    if (this.match("[", "[")) {
      return this.parseAttrBlock();
    }
    return {};
  }

  consumeOptionalSemicolon() {
    while (this.match(";", ";")) {
      this.consume();
    }
  }

  parseStatements(graph, state) {
    while (this.peek() && !this.match("}", "}")) {
      if (this.match(";", ";")) {
        this.consume();
        continue;
      }

      const token = this.peek();
      if (token.type !== "word") {
        throw new Error(`Unexpected token in graph body: ${token.type}:${token.value}`);
      }

      const keyword = String(token.value);

      if (keyword === "graph") {
        this.consume();
        const attrs = this.parseAttrBlockOptional();
        Object.assign(graph.attrs, attrs);
        this.consumeOptionalSemicolon();
        continue;
      }

      if (keyword === "node") {
        this.consume();
        const attrs = this.parseAttrBlock();
        Object.assign(state.nodeDefaults, attrs);
        this.consumeOptionalSemicolon();
        continue;
      }

      if (keyword === "edge") {
        this.consume();
        const attrs = this.parseAttrBlock();
        Object.assign(state.edgeDefaults, attrs);
        this.consumeOptionalSemicolon();
        continue;
      }

      if (keyword === "subgraph") {
        this.consume();
        if (this.peek() && (this.peek().type === "word" || this.peek().type === "string") && !this.match("{", "{")) {
          this.consume();
        }
        this.expect("{", "{", "Expected '{' after subgraph declaration");

        const nestedState = {
          nodeDefaults: { ...state.nodeDefaults },
          edgeDefaults: { ...state.edgeDefaults },
        };
        this.parseStatements(graph, nestedState);
        this.expect("}", "}", "Expected '}' to close subgraph");
        this.consumeOptionalSemicolon();
        continue;
      }

      const firstId = this.expectWord("Expected node identifier");

      if (this.match("=", "=")) {
        this.consume();
        const value = this.parseValue();
        graph.attrs[firstId] = value;
        this.consumeOptionalSemicolon();
        continue;
      }

      if (this.match("arrow", "->")) {
        const ids = [firstId];
        while (this.match("arrow", "->")) {
          this.consume();
          ids.push(this.expectWord("Expected target node ID after '->'"));
        }

        const attrBlock = this.parseAttrBlockOptional();
        for (let i = 0; i < ids.length - 1; i += 1) {
          graph.edges.push({
            from: ids[i],
            to: ids[i + 1],
            attrs: { ...state.edgeDefaults, ...attrBlock },
          });
        }

        this.consumeOptionalSemicolon();
        continue;
      }

      const nodeAttrs = this.parseAttrBlockOptional();
      const existing = graph.nodes.get(firstId);
      if (!existing) {
        graph.nodes.set(firstId, {
          id: firstId,
          attrs: { ...state.nodeDefaults, ...nodeAttrs },
        });
      } else {
        existing.attrs = { ...state.nodeDefaults, ...existing.attrs, ...nodeAttrs };
      }
      this.consumeOptionalSemicolon();
    }
  }
}

function finalizeGraph(graph) {
  for (const node of graph.nodes.values()) {
    if (!Object.prototype.hasOwnProperty.call(node.attrs, "shape")) {
      node.attrs.shape = "box";
    }
    if (!Object.prototype.hasOwnProperty.call(node.attrs, "label")) {
      node.attrs.label = node.id;
    }
  }

  return graph;
}

export function parseDot(source) {
  const tokens = tokenize(source);
  const parser = new Parser(tokens);

  const digraph = parser.expect("word", undefined, "Expected graph declaration");
  if (String(digraph.value).toLowerCase() !== "digraph") {
    throw new Error("Only 'digraph' is supported");
  }

  const graphName = parser.expectWord("Expected graph name");
  parser.expect("{", "{", "Expected '{' after graph name");

  const graph = {
    name: graphName,
    attrs: {},
    nodes: new Map(),
    edges: [],
  };

  const state = {
    nodeDefaults: {},
    edgeDefaults: {},
  };

  parser.parseStatements(graph, state);
  parser.expect("}", "}", "Expected '}' to close digraph");

  if (parser.peek()) {
    throw new Error(`Unexpected token after graph end: ${parser.peek().type}:${parser.peek().value}`);
  }

  return finalizeGraph(graph);
}

export function graphToSerializable(graph) {
  return {
    name: graph.name,
    attrs: { ...graph.attrs },
    nodes: Array.from(graph.nodes.values()).map((node) => ({
      id: node.id,
      attrs: { ...node.attrs },
    })),
    edges: graph.edges.map((edge) => ({
      from: edge.from,
      to: edge.to,
      attrs: { ...edge.attrs },
    })),
  };
}
