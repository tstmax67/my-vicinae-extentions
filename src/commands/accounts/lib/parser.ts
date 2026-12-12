import {
  Value, Block, Vault
} from "./types"

interface Frame {
  name: string;
  line: number;
  node: Block;
  items: string[];
  hasKeys: boolean;
  repeated: Set<string>;
  list?: Block[]; // set on provider frames only
}

const hasOwn = Object.prototype.hasOwnProperty;

function fail(line: number, msg: string): never {
  throw new SyntaxError(`Line ${line}: ${msg}`);
}

// Any block can hold fields, nested blocks and plain lines, to any depth.
//   only plain lines          -> array of strings
//   fields and/or blocks      -> object
//   both                      -> object, plain lines under "_items"
//   repeated key or block     -> array of all of them
//   provider                  -> array, one object per "account" block
//   other provider content    -> appended to that array as its own object
export default function parseAccountsData(text: string): Vault {
  const root = newFrame("", 0);
  const stack: Frame[] = [root];
  let top = root;
  const len = text.length;
  let lineNo = 0;
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;

  while (pos < len) {
    let end = text.indexOf("\n", pos);
    if (end === -1) end = len;
    const start = pos;
    const line = text.slice(start, end).trim();
    pos = end + 1;
    lineNo++;

    if (line === "") continue;
    const first = line.charCodeAt(0);
    // "#" or "//" comment
    if (first === 35 || (first === 47 && line.charCodeAt(1) === 47)) continue;

    // "}"
    if (first === 125 && line.length === 1) {
      if (top === root) fail(lineNo, 'unexpected "}"');
      close(stack);
      top = stack[stack.length - 1]!;
      continue;
    }

    // field: value  (a "://" colon belongs to a URL, not a field)
    const colon = line.indexOf(":");
    if (colon > 0 && !line.startsWith("//", colon + 1)) {
      const key = line.slice(0, colon).trimEnd();
      if (!key.includes("{") && !key.includes("}")) {
        if (top === root) fail(lineNo, `field "${key}" is outside of any block`);
        checkName(key, lineNo);
        let value = line.slice(colon + 1).trimStart();

        // multiline value: following lines indented deeper than the key
        if (value === "") {
          const indent = indentOf(text, start, end);
          while (pos < len) {
            let e = text.indexOf("\n", pos);
            if (e === -1) e = len;
            const next = text.slice(pos, e).trim();
            if (next !== "" && (next === "}" || indentOf(text, pos, e) <= indent)) break;
            value += next + "\n";
            pos = e + 1;
            lineNo++;
          }
          value = value.trim();
        }
        add(top, key, value);
        continue;
      }
    }

    // "Name {"  or empty block "Name {}"
    const empty = line.endsWith("{}");
    if (empty || line.endsWith("{")) {
      const name = line.slice(0, empty ? -2 : -1).trimEnd();
      if (name !== "" && !name.includes("{") && !name.includes("}") && !name.includes(":")) {
        checkName(name, lineNo);
        if (top === root && hasOwn.call(root.node, name)) {
          fail(lineNo, `duplicate provider "${name}"`);
        }
        stack.push((top = newFrame(name, lineNo)));
        if (stack.length === 2) top.list = [];
        if (empty) {
          close(stack);
          top = stack[stack.length - 1]!;
        }
        continue;
      }
    }

    // anything else is a plain list line
    if (top === root) fail(lineNo, `"${line}" is outside of any block`);
    top.items.push(line);
  }

  if (top !== root) fail(top.line, `block "${top.name}" is never closed`);

  return root.node as Vault;
}

function newFrame(name: string, line: number): Frame {
  return { name, line, node: {}, items: [], hasKeys: false, repeated: new Set() };
}

function checkName(name: string, line: number): void {
  if (name === "__proto__") fail(line, `reserved name "${name}"`);
}

// Sets frame.node[key]; a repeated key turns into an array.
function add(frame: Frame, key: string, value: Value): void {
  if (frame.list) {
    frame.list.push({ [key]: value });
    return;
  }
  const { node, repeated } = frame;
  frame.hasKeys = true;
  if (!hasOwn.call(node, key)) {
    node[key] = value;
  } else if (repeated.has(key)) {
    (node[key] as Value[]).push(value);
  } else {
    node[key] = [node[key]!, value];
    repeated.add(key);
  }
}

// Finishes the innermost block and attaches it to its parent.
function close(stack: Frame[]): void {
  const frame = stack.pop()!;
  const parent = stack[stack.length - 1]!;
  const isAccount = parent.list !== undefined && frame.name === "account";
  let value: Value = frame.node;
  if (frame.list) {
    if (frame.items.length) frame.list.push({ _items: frame.items });
    value = frame.list;
  } else if (frame.items.length) {
    // accounts are always objects, so list-only ones use "_items" too
    if (frame.hasKeys || isAccount) add(frame, "_items", frame.items);
    else value = frame.items;
  }
  if (isAccount) {
    parent.list!.push(value as Block);
  } else {
    add(parent, frame.name, value);
  }
}

// Number of leading whitespace characters in text[from, to)
function indentOf(text: string, from: number, to: number): number {
  let i = from;
  while (i < to) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 13) break;
    i++;
  }
  return i - from;
}
