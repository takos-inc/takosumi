/**
 * The one reader for HCL text: native syntax and the JSON variant.
 *
 * It follows the scanner and parser of hashicorp/hcl (`hclsyntax/spec.md`),
 * because OpenTofu reads configuration with that package. The result is the
 * structure of the whole file. Text that does not match the grammar is never
 * skipped: it ends the read and the caller reports the file as unreadable.
 *
 * The text is read once from left to right, without backtracking, so the work
 * grows linearly with the input. Nesting is bounded because the parser
 * recurses for it.
 */

/** Nested `{ }` of blocks and object values that one file may open. */
export const MAX_HCL_BLOCK_NESTING_DEPTH = 256;
/** All recursion of the parser: bodies, brackets, calls and templates. */
const MAX_HCL_NESTING_DEPTH = 384;

export interface HclBody {
  readonly attributes: readonly HclAttribute[];
  readonly blocks: readonly HclBlock[];
}

export interface HclAttribute {
  readonly name: string;
  readonly expression: HclExpression;
}

export interface HclBlock {
  readonly type: string;
  readonly labels: readonly string[];
  readonly body: HclBody;
}

/**
 * A quoted string without `${ }` or `%{ }`. Escapes are decoded, and the text
 * is normalized (NFC) as it is for every string value in OpenTofu.
 */
export interface HclStringExpression {
  readonly kind: "string";
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

/** A string with template sequences, or a heredoc. */
export interface HclTemplateExpression {
  readonly kind: "template";
  readonly parts: readonly HclExpression[];
  readonly start: number;
  readonly end: number;
}

/** `name` followed by attribute names (strings) and indexes (expressions). */
export interface HclTraversalExpression {
  readonly kind: "traversal";
  readonly root: string;
  readonly steps: readonly (string | HclExpression)[];
}

export interface HclCallExpression {
  readonly kind: "call";
  /** Namespaces are joined with `::`, whatever stood between the parts. */
  readonly name: string;
  readonly args: readonly HclExpression[];
}

export interface HclTupleExpression {
  readonly kind: "tuple";
  readonly items: readonly HclExpression[];
}

export interface HclObjectExpression {
  readonly kind: "object";
  readonly items: readonly {
    readonly key: HclExpression;
    readonly value: HclExpression;
  }[];
}

/**
 * Anything computed: operators, conditions, `for`, parentheses, and indexes
 * of something other than a name. Only the operands matter to a reader.
 */
export interface HclOperationExpression {
  readonly kind: "operation";
  readonly operands: readonly HclExpression[];
}

export type HclExpression =
  | HclStringExpression
  | HclTemplateExpression
  | HclTraversalExpression
  | HclCallExpression
  | HclTupleExpression
  | HclObjectExpression
  | HclOperationExpression
  | { readonly kind: "number" }
  | { readonly kind: "splat" }
  | { readonly kind: "keyword"; readonly value: boolean | null };

export type HclReadResult =
  | { readonly ok: true; readonly body: HclBody }
  | {
      readonly ok: false;
      readonly reason: "syntax" | "nesting";
      readonly line: number;
    };

/** Block types that the JSON variant must know, because it cannot tell. */
export type HclBlockSchema = ReadonlyMap<
  string,
  { readonly labels: number; readonly blocks?: HclBlockSchema }
>;

const NUMBER: HclExpression = { kind: "number" };
const SPLAT: HclExpression = { kind: "splat" };
const KEYWORDS: ReadonlyMap<string, HclExpression> = new Map([
  ["true", { kind: "keyword", value: true }],
  ["false", { kind: "keyword", value: false }],
  ["null", { kind: "keyword", value: null }],
]);

class HclReadError extends Error {
  constructor(
    readonly reason: "syntax" | "nesting",
    readonly offset: number,
  ) {
    super(`HCL ${reason} error at offset ${offset}`);
  }
}

/** Read one `.tf` / `.tofu` file, or any other HCL native syntax file. */
export function readHcl(text: string): HclReadResult {
  return readResult(text, () =>
    new HclParser(text, text.startsWith("\uFEFF") ? 1 : 0).parseFile()
  );
}

/** Read one `.tf.json` / `.tofu.json` file with every repeated property. */
export function readHclJson(
  text: string,
  schema: HclBlockSchema,
): HclReadResult {
  return readResult(text, () => {
    const root = readJson(text);
    if (root === null) throw new HclReadError("syntax", 0);
    return jsonBody(root, schema);
  });
}

/** One expression outside a file, such as a reference in a JSON string. */
export function readHclExpression(text: string): HclExpression | undefined {
  try {
    return new HclParser(text, 0).parseBareExpression();
  } catch (error) {
    if (error instanceof HclReadError) return undefined;
    throw error;
  }
}

function readResult(text: string, read: () => HclBody): HclReadResult {
  try {
    return { ok: true, body: read() };
  } catch (error) {
    if (!(error instanceof HclReadError)) throw error;
    let line = 1;
    for (
      let index = text.indexOf("\n");
      index !== -1 && index < error.offset;
      index = text.indexOf("\n", index + 1)
    ) {
      line += 1;
    }
    return { ok: false, reason: error.reason, line };
  }
}

/** Visit an expression and everything below it. */
export function visitHclExpression(
  root: HclExpression,
  visit: (expression: HclExpression) => void,
): void {
  const pending: HclExpression[] = [root];
  while (pending.length > 0) {
    const expression = pending.pop()!;
    visit(expression);
    switch (expression.kind) {
      case "template":
        for (const part of expression.parts) pending.push(part);
        break;
      case "traversal":
        for (const step of expression.steps) {
          if (typeof step !== "string") pending.push(step);
        }
        break;
      case "call":
        for (const arg of expression.args) pending.push(arg);
        break;
      case "tuple":
        for (const item of expression.items) pending.push(item);
        break;
      case "object":
        for (const item of expression.items) pending.push(item.key, item.value);
        break;
      case "operation":
        for (const operand of expression.operands) pending.push(operand);
        break;
    }
  }
}

/** Visit every expression of a body and of the blocks inside it. */
export function visitHclBodyExpressions(
  body: HclBody,
  visit: (expression: HclExpression) => void,
): void {
  for (const attribute of body.attributes) {
    visitHclExpression(attribute.expression, visit);
  }
  for (const block of body.blocks) visitHclBodyExpressions(block.body, visit);
}

/** The name that an object key stands for when it is not computed. */
export function staticHclObjectKey(key: HclExpression): string | undefined {
  if (key.kind === "string") return key.value;
  return key.kind === "traversal" && key.steps.length > 0
    ? undefined
    : hclReferenceRoot(key);
}

/** First name of a reference. `null` is also the name of a provider. */
export function hclReferenceRoot(
  expression: HclExpression,
): string | undefined {
  if (expression.kind === "keyword") return String(expression.value);
  return expression.kind === "traversal" ? expression.root : undefined;
}

type TokenType =
  | "ident"
  | "number"
  | "quote"
  | "heredoc"
  | "newline"
  | "eof"
  | "{" | "}" | "~}" | "[" | "]" | "(" | ")"
  | "." | "..." | "," | ":" | "::" | "?" | "=" | "=>"
  | "==" | "!=" | "<" | "<=" | ">" | ">=" | "&&" | "||" | "!"
  | "+" | "-" | "*" | "/" | "%";

const BINARY_OPERATORS: ReadonlySet<TokenType> = new Set<TokenType>([
  "||", "&&", "==", "!=", ">", ">=", "<", "<=", "+", "-", "*", "/", "%",
]);

const IDENTIFIER = /[\p{ID_Start}_][\p{ID_Continue}-]*/uy;
const HEREDOC_OPENER = /<<-?([\p{ID_Start}_][\p{ID_Continue}-]*)\r?\n/uy;
const NUMBER_TOKEN = /\d(?:\.*(?:\d|[eE][+-]?\d))*/uy;
const NUMBER_VALUE = /^\d+(?:\.\d*)?(?:[eE][+-]?\d+)?$/u;
const QUOTED_STOP = /["\\$%\r\n]/gu;
const TEMPLATE_STOP = /[$%\r\n]/gu;
const UNICODE_ESCAPE = /u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}/uy;
const SIMPLE_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["n", "\n"], ["r", "\r"], ["t", "\t"], ['"', '"'], ["\\", "\\"],
]);

function matchAt(pattern: RegExp, text: string, offset: number) {
  pattern.lastIndex = offset;
  return pattern.exec(text);
}

/** White space as Go's `unicode.IsSpace` defines it. */
function isSpace(code: number): boolean {
  return (code >= 0x09 && code <= 0x0d) || code === 0x20 || code === 0x85 ||
    code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 || code === 0x2029 || code === 0x202f ||
    code === 0x205f || code === 0x3000;
}

class HclParser {
  readonly #text: string;
  /** Everything before this offset is consumed. */
  #offset: number;
  // The next token. It depends on whether new lines count at this place.
  #type: TokenType = "eof";
  #start = 0;
  #end = 0;
  #peeked: "none" | "with_newlines" | "without_newlines" = "none";
  #newlines = true;
  #braces = 0;
  #nesting = 0;

  constructor(text: string, offset: number) {
    this.#text = text;
    this.#offset = offset;
  }

  parseFile(): HclBody {
    return this.#parseBody("eof");
  }

  parseBareExpression(): HclExpression {
    this.#newlines = false;
    const expression = this.#parseExpression();
    if (this.#read() !== "eof") this.#fail();
    return expression;
  }

  parseBareTemplate(): HclExpression {
    return this.#parseTemplate("end_of_text", 0);
  }

  #fail(
    reason: "syntax" | "nesting" = "syntax",
    offset: number = this.#start,
  ): never {
    throw new HclReadError(reason, offset);
  }

  // --- Tokens ---------------------------------------------------------------

  #peek(): TokenType {
    const wanted = this.#newlines ? "with_newlines" : "without_newlines";
    if (this.#peeked === wanted) return this.#type;
    this.#scan(this.#offset);
    while (!this.#newlines && this.#type === "newline") this.#scan(this.#end);
    this.#peeked = wanted;
    return this.#type;
  }

  #read(): TokenType {
    const type = this.#peek();
    this.#offset = this.#end;
    this.#peeked = "none";
    return type;
  }

  /** Text of the token that was peeked or read last. */
  #tokenText(): string {
    return this.#text.slice(this.#start, this.#end);
  }

  #peekKeyword(keyword: string): boolean {
    return this.#peek() === "ident" && this.#tokenText() === keyword;
  }

  #expect(type: TokenType): void {
    if (this.#read() !== type) this.#fail();
  }

  #readIdentifier(): string {
    this.#expect("ident");
    return this.#tokenText();
  }

  #token(type: TokenType, start: number, end: number): void {
    this.#type = type;
    this.#start = start;
    this.#end = end;
  }

  #scan(from: number): void {
    const text = this.#text;
    let index = from;
    for (;;) {
      const char = text[index];
      if (char === " " || char === "\t") {
        index += 1;
        continue;
      }
      if (char === "#" || (char === "/" && text[index + 1] === "/")) {
        const newline = text.indexOf("\n", index);
        if (newline === -1) return this.#token("eof", text.length, text.length);
        return this.#token("newline", index, newline + 1);
      }
      if (char === "/" && text[index + 1] === "*") {
        const close = text.indexOf("*/", index + 2);
        if (close === -1) this.#fail("syntax", index);
        index = close + 2;
        continue;
      }
      return this.#scanToken(index, char);
    }
  }

  #scanToken(start: number, char: string | undefined): void {
    const text = this.#text;
    const next = text[start + 1];
    switch (char) {
      case undefined:
        return this.#token("eof", start, start);
      case "\n":
        return this.#token("newline", start, start + 1);
      case "\r":
        if (next !== "\n") this.#fail("syntax", start);
        return this.#token("newline", start, start + 2);
      case '"':
        return this.#token("quote", start, start + 1);
      case "{":
      case "}":
      case "[":
      case "]":
      case "(":
      case ")":
      case ",":
      case "?":
      case "+":
      case "-":
      case "*":
      case "/":
      case "%":
        return this.#token(char, start, start + 1);
      case ".":
        return next === "." && text[start + 2] === "."
          ? this.#token("...", start, start + 3)
          : this.#token(".", start, start + 1);
      case ":":
        return next === ":"
          ? this.#token("::", start, start + 2)
          : this.#token(":", start, start + 1);
      case "=":
        if (next === "=") return this.#token("==", start, start + 2);
        if (next === ">") return this.#token("=>", start, start + 2);
        return this.#token("=", start, start + 1);
      case "!":
        return next === "="
          ? this.#token("!=", start, start + 2)
          : this.#token("!", start, start + 1);
      case ">":
        return next === "="
          ? this.#token(">=", start, start + 2)
          : this.#token(">", start, start + 1);
      case "<": {
        if (next === "=") return this.#token("<=", start, start + 2);
        const opener = next === "<"
          ? matchAt(HEREDOC_OPENER, text, start)
          : null;
        return opener
          ? this.#token("heredoc", start, start + opener[0].length)
          : this.#token("<", start, start + 1);
      }
      case "&":
        if (next === "&") return this.#token("&&", start, start + 2);
        break;
      case "|":
        if (next === "|") return this.#token("||", start, start + 2);
        break;
      case "~":
        if (next === "}") return this.#token("~}", start, start + 2);
        break;
      default: {
        const identifier = matchAt(IDENTIFIER, text, start);
        if (identifier) {
          return this.#token("ident", start, start + identifier[0].length);
        }
        const number = matchAt(NUMBER_TOKEN, text, start);
        if (number) {
          return this.#token("number", start, start + number[0].length);
        }
      }
    }
    this.#fail("syntax", start);
  }

  // --- Bodies ---------------------------------------------------------------

  #enter(): void {
    this.#nesting += 1;
    if (this.#nesting > MAX_HCL_NESTING_DEPTH) this.#fail("nesting");
  }

  #enterBrace(): void {
    this.#braces += 1;
    if (this.#braces > MAX_HCL_BLOCK_NESTING_DEPTH) this.#fail("nesting");
  }

  #parseBody(end: "eof" | "}"): HclBody {
    this.#enter();
    const attributes: HclAttribute[] = [];
    const blocks: HclBlock[] = [];
    const names = new Set<string>();
    for (;;) {
      const type = this.#read();
      if (type === end) break;
      if (type === "newline") continue;
      if (type !== "ident") this.#fail();
      const nameStart = this.#start;
      const name = this.#tokenText();
      if (this.#peek() === "=") {
        this.#read();
        if (names.has(name)) this.#fail("syntax", nameStart);
        names.add(name);
        attributes.push({ name, expression: this.#parseExpression() });
      } else {
        blocks.push(this.#parseBlock(name));
      }
      const after = this.#read();
      if (after !== "newline" && after !== "eof") this.#fail();
    }
    this.#nesting -= 1;
    return { attributes, blocks };
  }

  /** The rest of a block: labels, `{`, body and `}`. */
  #parseBlock(type: string): HclBlock {
    const labels: string[] = [];
    for (;;) {
      const next = this.#read();
      if (next === "{") break;
      if (next === "ident") {
        labels.push(this.#tokenText());
      } else if (next === "quote") {
        const label = this.#parseTemplate("quote", this.#start);
        if (label.kind !== "string") this.#fail();
        labels.push(label.value);
      } else {
        this.#fail();
      }
    }
    this.#enterBrace();
    const first = this.#peek();
    let body: HclBody;
    if (first === "newline" || first === "}" || first === "eof") {
      body = this.#parseBody("}");
    } else {
      // A body on the line of its `{` holds exactly one argument.
      const name = this.#readIdentifier();
      this.#expect("=");
      body = {
        attributes: [{ name, expression: this.#parseExpression() }],
        blocks: [],
      };
      this.#expect("}");
    }
    this.#braces -= 1;
    return { type, labels, body };
  }

  // --- Expressions ----------------------------------------------------------

  #parseExpression(): HclExpression {
    this.#enter();
    const condition = this.#parseBinary();
    let result = condition;
    if (this.#peek() === "?") {
      const operands = [condition];
      while (this.#peek() === "?") {
        this.#read();
        operands.push(this.#parseExpression());
        this.#expect(":");
        operands.push(this.#parseBinary());
      }
      result = { kind: "operation", operands };
    }
    this.#nesting -= 1;
    return result;
  }

  /** Operands and operators in order; nothing here depends on precedence. */
  #parseBinary(): HclExpression {
    const first = this.#parseOperand();
    if (!BINARY_OPERATORS.has(this.#peek())) return first;
    const operands = [first];
    while (BINARY_OPERATORS.has(this.#peek())) {
      this.#read();
      operands.push(this.#parseOperand());
    }
    return { kind: "operation", operands };
  }

  #parseOperand(): HclExpression {
    let prefixed = false;
    while (this.#peek() === "-" || this.#peek() === "!") {
      this.#read();
      prefixed = true;
    }
    const operand = this.#parseTraversal(this.#parseTerm());
    return prefixed ? { kind: "operation", operands: [operand] } : operand;
  }

  /** Brackets ignore new lines inside; the outer rule returns after them. */
  #withoutNewlines<T>(parse: () => T): T {
    const outer = this.#newlines;
    this.#newlines = false;
    const result = parse();
    this.#newlines = outer;
    return result;
  }

  #parseTerm(): HclExpression {
    switch (this.#read()) {
      case "ident":
        return this.#parseNamed(this.#tokenText());
      case "number":
        if (!NUMBER_VALUE.test(this.#tokenText())) this.#fail();
        return NUMBER;
      case "quote": {
        const string = this.#parseTemplate("quote", this.#start);
        return string.kind === "string"
          ? { ...string, value: string.value.normalize("NFC") }
          : string;
      }
      case "heredoc":
        return this.#parseHeredoc();
      case "(":
        return this.#withoutNewlines(() => {
          const inner = this.#parseExpression();
          this.#expect(")");
          return { kind: "operation", operands: [inner] };
        });
      case "[":
        return this.#withoutNewlines(() =>
          this.#peekKeyword("for") ? this.#parseFor("]") : this.#parseTuple()
        );
      case "{":
        return this.#parseObject();
      default:
        return this.#fail();
    }
  }

  #parseNamed(name: string): HclExpression {
    const next = this.#peek();
    if (next !== "(" && next !== "::") {
      return KEYWORDS.get(name) ?? { kind: "traversal", root: name, steps: [] };
    }
    let callee = name;
    let open = this.#read();
    while (open === "::") {
      callee += `::${this.#readIdentifier()}`;
      open = this.#read();
    }
    if (open !== "(") this.#fail();
    return this.#withoutNewlines(() => {
      const args: HclExpression[] = [];
      for (;;) {
        if (this.#peek() === ")") break;
        args.push(this.#parseExpression());
        if (this.#peek() === "...") {
          this.#read();
          break;
        }
        if (this.#peek() !== ",") break;
        this.#read();
      }
      this.#expect(")");
      return { kind: "call", name: callee, args };
    });
  }

  #parseTuple(): HclExpression {
    const items: HclExpression[] = [];
    while (this.#peek() !== "]") {
      items.push(this.#parseExpression());
      if (this.#peek() !== ",") break;
      this.#read();
    }
    this.#expect("]");
    return { kind: "tuple", items };
  }

  #parseObject(): HclExpression {
    this.#enterBrace();
    const outer = this.#newlines;
    this.#newlines = false;
    let result: HclExpression;
    if (this.#peekKeyword("for")) {
      result = this.#parseFor("}");
    } else {
      // New lines separate the items of an object, like commas.
      this.#newlines = true;
      const items: { key: HclExpression; value: HclExpression }[] = [];
      for (;;) {
        const next = this.#peek();
        if (next === "newline") {
          this.#read();
          continue;
        }
        if (next === "}") break;
        const key = this.#parseExpression();
        const separator = this.#read();
        if (separator !== "=" && separator !== ":") this.#fail();
        items.push({ key, value: this.#parseExpression() });
        const after = this.#peek();
        if (after !== "," && after !== "newline") break;
        this.#read();
      }
      this.#expect("}");
      result = { kind: "object", items };
    }
    this.#newlines = outer;
    this.#braces -= 1;
    return result;
  }

  #parseForNames(): void {
    this.#readIdentifier();
    if (this.#peek() === ",") {
      this.#read();
      this.#readIdentifier();
    }
    if (this.#readIdentifier() !== "in") this.#fail();
  }

  #parseFor(close: "]" | "}"): HclExpression {
    this.#read();
    this.#parseForNames();
    const operands = [this.#parseExpression()];
    this.#expect(":");
    operands.push(this.#parseExpression());
    if (close === "}") {
      this.#expect("=>");
      operands.push(this.#parseExpression());
      if (this.#peek() === "...") this.#read();
    }
    if (this.#peekKeyword("if")) {
      this.#read();
      operands.push(this.#parseExpression());
    }
    this.#expect(close);
    return { kind: "operation", operands };
  }

  #parseTraversal(source: HclExpression): HclExpression {
    const steps: (string | HclExpression)[] = [];
    for (;;) {
      const next = this.#peek();
      if (next === ".") {
        this.#read();
        if (this.#peek() === "*") {
          // After `.*` only attribute names may follow until an index.
          this.#read();
          steps.push(SPLAT);
          while (this.#peek() === ".") {
            this.#read();
            steps.push(this.#parseAttributeStep());
          }
        } else {
          steps.push(this.#parseAttributeStep());
        }
      } else if (next === "[") {
        this.#read();
        if (this.#peek() === "*") {
          this.#read();
          this.#expect("]");
          steps.push(SPLAT);
        } else {
          steps.push(this.#withoutNewlines(() => {
            const index = this.#parseExpression();
            this.#expect("]");
            return index;
          }));
        }
      } else {
        break;
      }
    }
    if (steps.length === 0) return source;
    // `null.west` is a reference too: in a path the keywords are plain names.
    const root = hclReferenceRoot(source);
    if (root !== undefined) return { kind: "traversal", root, steps };
    return {
      kind: "operation",
      operands: [source, ...steps.filter((step) => typeof step !== "string")],
    };
  }

  #parseAttributeStep(): string | HclExpression {
    const type = this.#read();
    if (type === "ident") return this.#tokenText();
    // `list.0` is an old form of `list[0]`; `list.0.1` has no meaning.
    if (type !== "number" || !/^\d+(?:[eE][+-]?\d+)?$/u.test(this.#tokenText())) {
      this.#fail();
    }
    return NUMBER;
  }

  // --- Templates ------------------------------------------------------------

  /**
   * A quoted string after its opening quote, or a whole text as a template
   * (the form of strings in JSON, where escapes are already decoded).
   */
  #parseTemplate(
    end: "quote" | "end_of_text",
    start: number,
  ): HclStringExpression | HclTemplateExpression {
    const text = this.#text;
    const stop = end === "quote" ? QUOTED_STOP : TEMPLATE_STOP;
    const sequences = new TemplateSequences();
    let value = "";
    let index = this.#offset;
    for (;;) {
      const found = matchAt(stop, text, index);
      const at = found?.index ?? text.length;
      if (at > index) value += text.slice(index, at);
      if (!found) {
        if (end === "quote") this.#fail("syntax", start);
        index = at;
        break;
      }
      const char = found[0];
      if (char === '"') {
        index = at + 1;
        break;
      }
      if (char === "$" || char === "%") {
        if (text[at + 1] === char && text[at + 2] === "{") {
          value += `${char}{`;
          index = at + 3;
        } else if (text[at + 1] === "{") {
          index = this.#parseSequence(at, char, sequences);
        } else {
          value += char;
          index = at + 1;
        }
      } else if (char === "\\") {
        const escape = this.#readEscape(at);
        value += escape.value;
        index = escape.end;
      } else if (end === "quote") {
        this.#fail("syntax", at);
      } else {
        value += char;
        index = at + 1;
      }
    }
    if (!sequences.complete) this.#fail("syntax", start);
    this.#offset = index;
    this.#peeked = "none";
    return sequences.parts
      ? { kind: "template", parts: sequences.parts, start, end: index }
      : { kind: "string", value, start, end: index };
  }

  #readEscape(at: number): { readonly value: string; readonly end: number } {
    const simple = SIMPLE_ESCAPES.get(this.#text[at + 1] ?? "");
    if (simple !== undefined) return { value: simple, end: at + 2 };
    const unicode = matchAt(UNICODE_ESCAPE, this.#text, at + 1);
    if (!unicode) this.#fail("syntax", at);
    const code = Number.parseInt(unicode[0].slice(1), 16);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      this.#fail("syntax", at);
    }
    return {
      value: String.fromCodePoint(code),
      end: at + 1 + unicode[0].length,
    };
  }

  /** The lines after `<<NAME` up to the line that holds only that name. */
  #parseHeredoc(): HclExpression {
    const text = this.#text;
    const start = this.#start;
    const marker = matchAt(HEREDOC_OPENER, text, start)![1]!;
    const sequences = new TemplateSequences();
    let index = this.#offset;
    let lineStart = index;
    let sequenceInLine = false;
    for (;;) {
      const found = matchAt(TEMPLATE_STOP, text, index);
      if (!found) this.#fail("syntax", start);
      const at = found.index;
      const char = found[0];
      if (char === "$" || char === "%") {
        if (text[at + 1] === char && text[at + 2] === "{") {
          index = at + 3;
        } else if (text[at + 1] === "{") {
          index = this.#parseSequence(at, char, sequences);
          sequenceInLine = true;
        } else {
          index = at + 1;
        }
        continue;
      }
      if (char === "\r" && text[at + 1] !== "\n") this.#fail("syntax", at);
      if (!sequenceInLine && this.#lineIs(marker, lineStart, at)) {
        if (!sequences.complete) this.#fail("syntax", start);
        // The new line stays in the input: it ends the argument.
        this.#offset = at;
        this.#peeked = "none";
        return {
          kind: "template",
          parts: sequences.parts ?? [],
          start,
          end: at,
        };
      }
      index = at + (char === "\r" ? 2 : 1);
      lineStart = index;
      sequenceInLine = false;
    }
  }

  #lineIs(marker: string, from: number, to: number): boolean {
    let start = from;
    let end = to;
    while (start < end && isSpace(this.#text.charCodeAt(start))) start += 1;
    while (end > start && isSpace(this.#text.charCodeAt(end - 1))) end -= 1;
    return end - start === marker.length && this.#text.startsWith(marker, start);
  }

  /** `${ … }` or `%{ … }`. Returns the offset after its closing brace. */
  #parseSequence(
    at: number,
    sigil: "$" | "%",
    sequences: TemplateSequences,
  ): number {
    this.#offset = at + (this.#text[at + 2] === "~" ? 3 : 2);
    this.#peeked = "none";
    this.#withoutNewlines(() => {
      if (sigil === "$") {
        sequences.add(this.#parseExpression());
      } else {
        const keyword = this.#readIdentifier();
        if (!sequences.directive(keyword)) this.#fail();
        if (keyword === "for") this.#parseForNames();
        if (keyword === "if" || keyword === "for") {
          sequences.add(this.#parseExpression());
        }
      }
      const close = this.#read();
      if (close !== "}" && close !== "~}") this.#fail();
    });
    return this.#offset;
  }
}

/** Expressions of one template, and its open `%{ if }` / `%{ for }`. */
class TemplateSequences {
  parts: HclExpression[] | undefined;
  readonly #open: ("if" | "else" | "for")[] = [];

  get complete(): boolean {
    return this.#open.length === 0;
  }

  add(expression: HclExpression): void {
    (this.parts ??= []).push(expression);
  }

  directive(keyword: string): boolean {
    this.parts ??= [];
    const open = this.#open.at(-1);
    switch (keyword) {
      case "if":
      case "for":
        this.#open.push(keyword);
        return true;
      case "else":
        if (open !== "if") return false;
        this.#open[this.#open.length - 1] = "else";
        return true;
      case "endif":
        if (open !== "if" && open !== "else") return false;
        this.#open.pop();
        return true;
      case "endfor":
        if (open !== "for") return false;
        this.#open.pop();
        return true;
      default:
        return false;
    }
  }
}

// --- JSON variant -----------------------------------------------------------

type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | JsonObject;

/** OpenTofu uses every property of a repeated name; `JSON.parse` only one. */
class JsonObject {
  constructor(readonly entries: readonly (readonly [string, JsonValue])[]) {}
}

function readJson(text: string): JsonValue {
  try {
    JSON.parse(text);
  } catch {
    throw new HclReadError("syntax", 0);
  }
  // The text is valid JSON from here on, so only its structure is left.
  let index = 0;
  const peek = (): string => {
    while (" \t\r\n".includes(text[index]!)) index += 1;
    return text[index]!;
  };
  const readString = (): string => {
    const start = index;
    index += 1;
    while (text[index] !== '"') index += text[index] === "\\" ? 2 : 1;
    index += 1;
    return JSON.parse(text.slice(start, index)) as string;
  };
  const readValue = (depth: number): JsonValue => {
    if (depth > MAX_HCL_BLOCK_NESTING_DEPTH) {
      throw new HclReadError("nesting", index);
    }
    const first = peek();
    if (first === '"') return readString();
    if (first === "{" || first === "[") {
      const close = first === "{" ? "}" : "]";
      const entries: (readonly [string, JsonValue])[] = [];
      const values: JsonValue[] = [];
      index += 1;
      while (peek() !== close) {
        if (text[index] === ",") index += 1;
        if (first === "[") {
          values.push(readValue(depth + 1));
          continue;
        }
        peek();
        const name = readString();
        peek();
        index += 1;
        entries.push([name, readValue(depth + 1)]);
      }
      index += 1;
      return first === "{" ? new JsonObject(entries) : values;
    }
    const start = index;
    while (index < text.length && !",]} \t\r\n".includes(text[index]!)) {
      index += 1;
    }
    return JSON.parse(text.slice(start, index)) as number | boolean | null;
  };
  return readValue(1);
}

/** The properties of an object, or of every object in an array. */
function jsonProperties(
  value: JsonValue,
): readonly (readonly [string, JsonValue])[] {
  if (value === null) return [];
  if (value instanceof JsonObject) return value.entries;
  if (!Array.isArray(value)) throw new HclReadError("syntax", 0);
  return (value as readonly JsonValue[]).flatMap((item) => {
    if (!(item instanceof JsonObject)) throw new HclReadError("syntax", 0);
    return item.entries;
  });
}

function jsonBody(value: JsonValue, schema: HclBlockSchema): HclBody {
  const attributes: HclAttribute[] = [];
  const blocks: HclBlock[] = [];
  const names = new Set<string>();
  for (const [name, property] of jsonProperties(value)) {
    // `//` is the comment of the JSON variant.
    if (name === "//") continue;
    const block = schema.get(name);
    if (block) {
      jsonBlocks(name, property, block.labels, [], block.blocks, blocks);
      continue;
    }
    if (names.has(name)) throw new HclReadError("syntax", 0);
    names.add(name);
    attributes.push({ name, expression: jsonExpression(property) });
  }
  return { attributes, blocks };
}

function jsonBlocks(
  type: string,
  value: JsonValue,
  labelsLeft: number,
  labels: readonly string[],
  schema: HclBlockSchema = new Map(),
  blocks: HclBlock[],
): void {
  if (labelsLeft > 0) {
    for (const [label, inner] of jsonProperties(value)) {
      jsonBlocks(
        type, inner, labelsLeft - 1, [...labels, label], schema, blocks,
      );
    }
    return;
  }
  if (value === null) return;
  const bodies = Array.isArray(value)
    ? value as readonly JsonValue[]
    : [value];
  for (const body of bodies) {
    blocks.push({ type, labels, body: jsonBody(body, schema) });
  }
}

function jsonExpression(value: JsonValue): HclExpression {
  if (typeof value === "string") return jsonString(value);
  if (typeof value === "number") return NUMBER;
  if (typeof value === "boolean" || value === null) {
    return KEYWORDS.get(String(value))!;
  }
  if (value instanceof JsonObject) {
    return {
      kind: "object",
      items: value.entries.map(([key, item]) => ({
        key: jsonString(key),
        value: jsonExpression(item),
      })),
    };
  }
  return {
    kind: "tuple",
    items: (value as readonly JsonValue[]).map(jsonExpression),
  };
}

/** A JSON string is a template wherever OpenTofu evaluates it. */
function jsonString(value: string): HclExpression {
  if (!value.includes("${") && !value.includes("%{")) {
    return {
      kind: "string",
      value: value.normalize("NFC"),
      start: 0,
      end: 0,
    };
  }
  try {
    const template = new HclParser(value, 0).parseBareTemplate();
    // Some arguments are read without evaluation. Keep the difference between
    // an escaped sequence and plain text visible to them.
    return template.kind === "template"
      ? template
      : { kind: "template", parts: [], start: 0, end: 0 };
  } catch (error) {
    if (!(error instanceof HclReadError)) throw error;
    // Arguments such as descriptions may hold text that is no template. A call
    // with a namespace always contains `::`, so only such text stays unknown.
    if (value.includes("::")) throw new HclReadError(error.reason, 0);
    return { kind: "template", parts: [], start: 0, end: 0 };
  }
}
