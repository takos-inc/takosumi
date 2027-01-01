/**
 * Random OpenTofu modules for a comparison with the real `tofu`.
 *
 * Each module mixes blocks that matter to a review with text that looks like
 * something else to a reader that only approximates the grammar: comment and
 * quote characters in strings, heredocs, nested templates and labels in every
 * spelling.
 */
export interface GeneratedModule {
  /** File text by path. `m/…` is a child module of the root. */
  readonly files: Readonly<Record<string, string>>;
  readonly hasJson: boolean;
  /** An override file may take away what an ordinary file declared. */
  readonly hasOverride: boolean;
  /** `tofu show` leaves out these provisioners, so they are listed by file. */
  readonly removedProvisioners: Readonly<Record<string, readonly string[]>>;
}

export function generateOpenTofuModule(seed: number): GeneratedModule {
  let state = seed >>> 0;
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const chance = (share: number): boolean => random() < share;
  const pick = <Item>(items: readonly Item[]): Item =>
    items[Math.floor(random() * items.length)]!;
  const times = (most: number, make: () => string): string =>
    Array.from({ length: Math.floor(random() * (most + 1)) }, make).join("");

  const files: Record<string, string> = {};
  const removedProvisioners: Record<string, string[]> = {};
  let path = "";
  let count = 0;
  const unique = (): string =>
    `${pick(["a", "b-c", "_d", "é", "名前", "x\u00b7y"])}${count += 1}`;

  // --- Spelling ---------------------------------------------------------
  const gap = (): string =>
    pick([" ", " ", "  ", "\t", " /* { */ ", "/* \" */", " /* ${ */ "]);
  const quoted = (text: string): string => {
    if (chance(0.8)) return `"${text}"`;
    const at = Math.floor(random() * text.length);
    const code = text.charCodeAt(at).toString(16);
    const escape = pick([`\\u${code.padStart(4, "0")}`, `\\U${code.padStart(8, "0")}`]);
    return `"${text.slice(0, at)}${escape}${text.slice(at + 1)}"`;
  };
  const label = (text: string): string =>
    chance(0.4) ? `${gap()}${text}` : `${pick(["", gap()])}${quoted(text)}`;
  const block = (type: string, labels: readonly string[], body: string): string =>
    `${type}${labels.map(label).join("")}${pick(["", gap()])}{${body}}${
      pick(["\n", "\n", " # }\n", " // {\n", " /* */\n"])}`;
  const lines = (...items: readonly string[]): string =>
    `${pick(["\n", " # {\n"])}${items.map((item) => `  ${item}${item.endsWith("\n") ? "" : "\n"}`).join("")}`;

  // --- Text that is only data -------------------------------------------
  const text = (): string => pick([
    "/*", "*/", "//", "#", "{", "}", '\\"', "\\\\", "$${", "%%{", "$", "%", "<<EOT",
    "\\n", "\\u0022", "\\U0001F600", "é", "'", "`", "x", "$$${1}",
    'resource \\"null_resource\\" \\"fake\\" {}',
  ]);
  const string = (depth = 2): string => {
    const part = (): string => {
      if (depth === 0 || chance(0.6)) return text();
      return pick([
        () => `\${${string(depth - 1)}}`,
        () => `\${ ${value(depth - 1)} }`,
        () => `\${~ ${string(depth - 1)} ~}`,
        () => `%{ if true }${text()}%{ else }${text()}%{ endif }`,
        () => `%{ for k in [${string(depth - 1)}] ~}${text()}\${k}%{ endfor }`,
        () => `\${\n${string(depth - 1)} # "}\n}`,
      ])();
    };
    return `"${times(3, part)}"`;
  };
  const heredoc = (): string => {
    const marker = pick(["EOT", "E-O-T", "α", "名前", "_e", "EOT-", "a"]);
    const line = (): string => pick([
      '"', "/*", "*/", "}", "{", "#", `${marker} }`, `x${marker}`, `"${marker}"`, "",
      'resource "null_resource" "fake" {', "$${", "%%{", "\\", '${"}"}', '${"/*"}',
      "${\n  upper(\"*/\")\n}", "%{ if true }", '<<OTHER',
    ]);
    const body = Array.from({ length: Math.floor(random() * 4) }, line)
      .map((entry) => entry === "%{ if true }" ? "%{ if true }y%{ endif }" : entry)
      .map((entry) => `${pick(["", "  ", "\t"])}${entry}\n`).join("");
    return `<<${pick(["", "-"])}${marker}\n${body}${pick(["", "  ", "\t"])}${marker}\n`;
  };
  const value = (depth = 2): string => {
    if (depth === 0) return pick(["1", "true", "null", "1.5e3", string(0)]);
    return pick([
      () => string(depth),
      () => `[${string(depth - 1)}, ${value(depth - 1)}]`,
      () => `[\n${heredoc()}]`,
      () => `{ a = ${value(depth - 1)}, "b/*" : ${string(depth - 1)} }`,
      () => `{\n  a = ${heredoc()}  (${string(0)}) = 1\n}`,
      () => `[for k, v in {} : ${string(0)} if k != ${string(0)}]`,
      () => `{ for k in [] : k => ${string(0)}... }`,
      () => `true ? ${string(depth - 1)} : ${string(depth - 1)}`,
      () => `length([1, 2][*]) /* " */ + -1`,
      () => `upper(${string(depth - 1)})`,
      () => `core::upper(${string(depth - 1)})`,
    ])();
  };
  const noise = (): string => pick([
    () => `# /* " ${"${"}\n`,
    () => '// resource "null_resource" "fake" {\n',
    () => '/* resource "null_resource" "fake" {\n" } */\n',
    () => "/**/\n",
    () => "\n",
    () => block("locals", [], lines(`${unique()} = ${value()}`, `${unique()} = ${heredoc()}`)),
    () => block("locals", [], ` ${unique()} = ${string()} `),
    () => block("variable", [unique()], lines(
      `type = object({ a = optional(string, ${string(0)}) })`, `default = { a = ${string(0)} }`)),
    () => block("output", [unique()], ` value = ${string()} `),
    () => block("moved", [], lines(`from = null_resource.${unique()}`, `to = null_resource.${unique()}`)),
  ])();

  // --- Blocks that the review must see ----------------------------------
  const command = (): string => ` command = ${string(1)} `;
  const provisioner = (): string =>
    block("provisioner", [pick(["local-exec", "file", "remote-exec"])], command());
  const resourceType = (): string =>
    pick(["null_resource", "random_id", "terraform_data", "time_static", "NULL_thing"]);
  const dataType = (): string => pick(["external", "http", "local_file", "terraform_remote_state"]);
  const body = (): string => pick([
    () => "",
    () => ` input = ${string(1)} `,
    () => lines(`input = ${value()}`, provisioner()),
    () => lines(provisioner(), `a = ${heredoc()}`, provisioner()),
    () => lines(block("lifecycle", [], " ignore_changes = all ")),
    () => lines(block("dynamic", ["x"], lines("for_each = []", block("content", [], "")))),
  ])();
  const important = (child: boolean): string => pick([
    () => block("resource", [resourceType(), unique()], body()),
    () => block("resource", [resourceType(), unique()], body()),
    () => block("data", [dataType(), unique()], ` program = [${string(0)}] `),
    () => block("ephemeral", [pick(["random_password", "tls_private_key"]), unique()], ""),
    () => block("check", [unique()], lines(
      block("data", [dataType(), unique()], ""),
      block("assert", [], lines("condition = length(path.cwd) > 0 || terraform.workspace == local.z", `error_message = "x."`)))),
    () => child ? "" : block("import", [], lines(
      `to = ${pick(["tls_private_key", "random_pet"])}.${unique()}${pick(["", "[0]", '["/*"]'])}`, `id = ${string(0)}`)),
    () => {
      const name = pick(["local-exec", "file"]);
      (removedProvisioners[path] ??= []).push(name);
      return block("removed", [], lines(
        `from = random_id.${unique()}`, block("lifecycle", [], " destroy = true "),
        block("provisioner", [name], lines("when = destroy", command().trim()))));
    },
    () => child ? "" : block("module", [`m${count += 1}`], ` source = ${quoted("./m")} `),
  ])();
  const settings = (child: boolean): string => block("terraform", [], lines(
    `required_version = ${pick(['">= 1.0.0"', '">= 1.0"'])}`,
    block("required_providers", [], lines(
      pick(['acme = { source = "acme/service" }', 'acme = {\n "source" : "ACME/Service", # }\n version = "1.2.3"\n}']),
      pick(['random = "3.7.2"', 'null = { source = "registry.opentofu.org/hashicorp/null" }']))),
    // A root backend would need `tofu init` before anything can be shown.
    child ? block("backend", ["local"], "") : ""));
  const writeFile = (name: string, first = false): void => {
    path = name;
    const child = name.startsWith("m/");
    const use = pick([
      `resource acme_thing ${unique()} {}\n`,
      `output ${unique()} {\n  value = "\${provider::acme::read("/*")}"\n}\n`,
      `output ${unique()} {\n  value = <<-E-T\n    \${ provider :: acme :: read("}") }\n  E-T\n}\n`,
      `provider acme { alias = "x" }\nresource terraform_data ${unique()} { provider = acme.x }\n`,
      `provider null { alias = "x" }\nresource terraform_data ${unique()} { provider = ${pick(["null", "null.x"])} }\n`,
    ]);
    const parts = Array.from({ length: 1 + Math.floor(random() * 4) }, () =>
      `${times(2, noise)}${important(child)}${times(1, noise)}`);
    let result = parts.join("");
    if (first && chance(0.5)) result += settings(child) + use;
    if (chance(0.2)) result = result.trimEnd().replace(/\n?$/u, chance(0.5) ? "" : "\n");
    if (chance(0.1)) result = result.replaceAll("\n", "\r\n");
    files[name] = chance(0.05) ? `\uFEFF${result}` : result;
  };
  const jsonFile = (): string => {
    const name = (): string => JSON.stringify(`j${count += 1}`);
    const thing = `{"input": "\${upper(\\"/*\\")}", "provisioner": ${
      pick(['{"local-exec": {"command": "id"}}', '[{"file": {}}, {"local-exec": [{}, {}]}]'])}}`;
    return pick([
      () => `{"resource": {"null_resource": {${name()}: ${thing}}}, "resource": {"random_id": {${name()}: {}}}}`,
      () => `{"reso\\u0075rce": [{"time_static": [{${name()}: {}}, {${name()}: ${thing}}]}], "//": "x"}`,
      () => `[{"data": {"external": {${name()}: {"program": []}}}}, {"locals": {${name()}: "$\${"}}]`,
      () => `{"import": [{"to": "tls_private_key.x", "id": "1"}], "output": {${name()}: {"value": "a"}}}`,
      () => `{"module": {${name()}: {"source": "./m"}}, "locals": null}`,
      () => `{"locals": {${name()}: ["\${provider::random::f(1)}"]}, "terraform": {"required_providers": {"random": {"source": "hashicorp/random"}}}}`,
    ])();
  };

  writeFile("main.tf", true);
  writeFile("m/main.tf", true);
  if (chance(0.3)) writeFile("other.tofu");
  if (chance(0.2)) {
    // OpenTofu reads only the .tofu file of the two, and no hidden file.
    writeFile("twin.tf");
    writeFile("twin.tofu");
  }
  if (chance(0.1)) writeFile(".hidden.tf");
  const hasOverride = chance(0.15);
  if (hasOverride) {
    files["base.tf"] = `resource "random_id" "base" {\n${provisioner()}}\n`;
    files[pick(["override.tf", "a_override.tofu"])] =
      `resource random_id ${label("base")} {\n${body().trim()}\n}\n`;
  }
  // A module has one required_providers block at most.
  const hasJson = chance(0.25) && !files["main.tf"]!.includes("required_providers");
  if (hasJson) files["more.tf.json"] = jsonFile();
  return { files, hasJson, hasOverride, removedProvisioners };
}
