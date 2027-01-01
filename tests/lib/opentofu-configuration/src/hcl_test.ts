import { expect, test } from "bun:test";
import {
  MAX_HCL_BLOCK_NESTING_DEPTH,
  readHcl,
  readHclExpression,
  readHclJson,
  visitHclBodyExpressions,
  type HclBody,
  type HclExpression,
} from "../../../../lib/opentofu-configuration/src/hcl.ts";

function body(text: string): HclBody {
  const result = readHcl(text);
  if (!result.ok) throw new Error(`refused at line ${result.line}: ${text}`);
  return result.body;
}

const value = (text: string): HclExpression | undefined =>
  body(`x = ${text}\n`).attributes[0]?.expression;

const calls = (text: string): readonly string[] => {
  const names: string[] = [];
  visitHclBodyExpressions(body(text), (expression) => {
    if (expression.kind === "call") names.push(expression.name);
  });
  return names.sort();
};

test("labels are quoted strings or identifiers, with or without space between", () => {
  for (const text of [
    'resource "type" "name" {}',
    "resource type name {}",
    'resource"type""name"{}',
    'resource /* { */ type /* " */ "name" // not here\n{}'.replace(" // not here\n", ""),
    'resource "ty\\u0070e" "\\U0000006eame" {\n}',
    "\uFEFFresource type name {\r\n}\r\n",
  ]) {
    expect(body(text)).toEqual({
      attributes: [],
      blocks: [{ type: "resource", labels: ["type", "name"], body: { attributes: [], blocks: [] } }],
    });
  }
});

test("identifiers follow the Unicode rules and may hold a dash", () => {
  for (const name of ["a-b", "_a", "é", "名前", "x\u00b7y", "e\u0301", "if", "for", "a1-"]) {
    expect(body(`${name} = 1\n`).attributes[0]?.name).toBe(name);
  }
  for (const name of ["-a", "1a", "a b", "a\u00a0", "€", "a.b", "'a'", "a+"]) {
    expect(readHcl(`${name} = 1\n`).ok).toBe(false);
  }
});

test("a one-line block holds at most one argument", () => {
  expect(body("a { b = 1 }\n").blocks[0]?.body.attributes).toHaveLength(1);
  for (const text of [
    "a { b = 1 c = 2 }", "a { b = 1, c = 2 }", "a { b {} }", "a { b = 1\n}", "a {} b {}", "a {} b = 1",
  ]) {
    expect(readHcl(text).ok).toBe(false);
  }
});

test("quoted strings decode escapes and stay on one line", () => {
  expect(value('"a\\n\\t\\"\\\\\\u00e9\\U0001F600$${b}%%{c}$ %"')).toMatchObject({
    kind: "string", value: 'a\n\t"\\é😀${b}%{c}$ %',
  });
  // Text is normalized, as OpenTofu does for every string.
  expect(value('"e\\u0301"')).toMatchObject({ value: "é" });
  for (const text of [
    '"a\nb"', '"a', '"\\x"', '"\\u12"', '"\\ud800"', '"\\U00110000"', "'a'", '"${a"', '"${}"', '"%{ if a }"',
    '"%{ endif }"', '"%{ while a }"',
  ]) {
    expect(readHcl(`x = ${text}\n`).ok).toBe(false);
  }
});

test("quotes, braces and comment openers in strings do not change the structure", () => {
  for (const text of [
    '"/*"', '"${"/*"}"', '"${"${"}"}"}"', '"${"\\""}#"', '"%{ if "}" == "{" }//%{ else }"%{ endif }"'.replace('"%{ endif', "%{ endif"),
    '"${/* } " */ "a" # }\n}"', '"${<<E\n}"\nE\n}"',
  ]) {
    expect(body(`x = ${text}\nafter {}\n`).blocks.map((block) => block.type)).toEqual(["after"]);
  }
});

test("a heredoc ends at the first line that holds only its marker", () => {
  const after = (heredoc: string) =>
    body(`x = ${heredoc}\nafter {}\n`).blocks.map((block) => block.type);
  for (const marker of ["EOT", "E-O-T", "α", "名前", "_", "EOT-"]) {
    for (const text of [
      `<<${marker}\n"\n/*\n}\n${marker}`,
      `<<-${marker}\n  ${marker} }\n  x${marker}\n\t ${marker}`,
      `<<${marker}\r\n{\r\n${marker}`,
      `<<${marker}\n${marker}`,
      `<<${marker}\n\${"${marker}"}\n${marker}`,
    ]) {
      expect(after(text)).toEqual(["after"]);
    }
  }
  for (const text of ["<<EOT\nx\n", "<<EOT\nx\nEOTX\n", "<<E OT\nx\nE OT\n", "<<1\nx\n1\n", "<<EOT x\nEOT\n", '<<"E"\nE\n']) {
    expect(readHcl(`x = ${text}`).ok).toBe(false);
  }
});

test("expressions inside templates and heredocs are read, literal text is not", () => {
  expect(calls([
    'a = "${f(1)} $${g(1)} h(1) ${[for k in i("}") : j()]}"',
    "b = <<-E",
    '  ${provider :: x :: k("E")} $${l()} m()',
    "  E",
    "# n()",
    "/* o() */",
    "",
  ].join("\n"))).toEqual(["f", "i", "j", "provider::x::k"]);
});

test("text that is not HCL is refused with its line", () => {
  for (const [text, line] of [
    ["a = 1\nb = \n", 2],
    ["a {\n  b = 1\n", 2],
    ["a = 1\n}\n", 2],
    ["a = [1\n", 1],
    ["a = 1\na = 2\n", 2],
    ["/* a", 1],
    ["a = 1;\n", 1],
    ["a = b ? c\n", 1],
    ["a = { b = 1 c = 2 }\n", 1],
    ["\n\na = b & c\n", 3],
    ["a = 1\u0000\n", 1],
    ['"a" = 1\n', 1],
  ] as const) {
    expect({ text, result: readHcl(text) }).toEqual({
      text, result: { ok: false, reason: "syntax", line: expect.any(Number) as number },
    });
    const result = readHcl(text);
    expect(result.ok || Math.abs(result.line - line) <= 1).toBe(true);
  }
});

test("nesting has a fixed bound for blocks, values and templates", () => {
  const nested = (open: string, close: string, depth: number) =>
    readHcl(`x = ${open.repeat(depth)}1${close.repeat(depth)}\n`);
  for (const [open, close] of [["(", ")"], ["[", "]"], ["f(", ")"], ['"${', '}"'], ["{ a = ", " }"], ["a[", "]"]] as const) {
    expect(nested(open, close, 120).ok).toBe(true);
    expect(nested(open, close, 20_000)).toMatchObject({ ok: false, reason: "nesting" });
  }
  const blocks = (depth: number) => readHcl("a {\n".repeat(depth) + "}\n".repeat(depth));
  expect(blocks(MAX_HCL_BLOCK_NESTING_DEPTH).ok).toBe(true);
  expect(blocks(MAX_HCL_BLOCK_NESTING_DEPTH + 1)).toMatchObject({ ok: false, reason: "nesting" });
});

test("reading stays linear for text that invites rescanning", () => {
  const repeat = (text: string, length: number) => text.repeat(Math.floor(length / text.length));
  const shapes: Readonly<Record<string, (length: number) => string>> = {
    dollars: (length) => `x = "${repeat("$", length)}"\n`,
    markers: (length) => `x = <<E\n${repeat(" E E\n", length)}E\n`,
    "open heredocs": (length) => repeat("x = <<E\n", length),
    spaces: (length) => `x = <<E\n${repeat(" ", length)}\nE\n`,
    comments: (length) => `x = [${repeat("/**/\n", length)}]\n`,
    "open comments": (length) => repeat("/* ", length),
    "open strings": (length) => `x = ${repeat('"${', length)}`,
    numbers: (length) => `x = 1${repeat(".", length)}`,
    operators: (length) => `x = 1${repeat(" + 1", length)}\n`,
    calls: (length) => `x = [${repeat("a::b(), ", length)}]\n`,
    blocks: (length) => repeat("a {}\n", length),
  };
  const milliseconds = (text: string): number => {
    const started = performance.now();
    readHcl(text);
    return performance.now() - started;
  };
  for (const [name, shape] of Object.entries(shapes)) {
    milliseconds(shape(1 << 16));
    // One MiB is the size limit of a file. Quadratic work would take minutes.
    expect({ name, slow: milliseconds(shape(1 << 20)) > 5_000 }).toEqual({ name, slow: false });
  }
});

test("JSON keeps every block of repeated names, lists and wrapped objects", () => {
  const schema = new Map([
    ["resource", { labels: 2, blocks: new Map([["provisioner", { labels: 1 }]]) }],
    ["locals", { labels: 0 }],
  ]);
  const read = (text: string) => {
    const result = readHclJson(text, schema);
    return result.ok
      ? result.body.blocks.map((block) => [block.type, ...block.labels,
        ...block.body.blocks.map((inner) => inner.labels[0])].join("."))
      : result.reason;
  };
  expect(read('{"resource": {"a": {"b": {}}}, "resource": {"c": {"d": {}}}}')).toEqual(["resource.a.b", "resource.c.d"]);
  expect(read('[{"resource": [{"a": [{"b": {}}, {"b2": {}}]}]}, {"locals": {"//": 1}}]'))
    .toEqual(["resource.a.b", "resource.a.b2", "locals"]);
  expect(read('{"\\u0072esource": {"a": {"b": {"provisioner": [{"x": {}}, {"y": [{}, {}]}]}}}}'))
    .toEqual(["resource.a.b.x.y.y"]);
  expect(read('{"//": "text", "resource": {}}')).toEqual([]);
  for (const text of ["", "{", "null", "1", '{"a": 1,}', '{"resource": "a"}', "// x\n{}"]) {
    expect({ text, read: read(text) }).toEqual({ text, read: "syntax" });
  }
});

test("one expression is read only when it is the whole text", () => {
  expect(readHclExpression('module.a["x"].b')).toMatchObject({ kind: "traversal", root: "module" });
  expect(readHclExpression("null.west")).toEqual({ kind: "traversal", root: "null", steps: ["west"] });
  for (const text of ["", "a b", "a = 1", "a }", '"a']) {
    expect(readHclExpression(text)).toBeUndefined();
  }
});
