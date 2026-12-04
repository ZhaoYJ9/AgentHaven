'use strict';
// A small, deterministic outline of a source file: which functions, classes
// and methods it declares and on which lines each one lives. The landing
// forecast (src/landing.js) uses it to say "both branches changed
// Store.claimTask" or "this branch calls a function the other one renamed",
// which a list of file names cannot.
//
// It reads declarations line by line with anchored patterns (linear time, long
// lines are skipped, at most MAX_DECLS per file) and finds where a body ends
// from the indentation, in one more pass over the lines. That is
// a heuristic, not a parser: it is right for code that is formatted the usual
// way and it never guesses for a language it does not know (no symbols, so the
// forecast falls back to the file).
const MAX_LINES = 20000;
const MAX_LINE = 400;
const MAX_DECLS = 2000; // generated files can declare a thing per line; the outline stops here

const JS = [
  ['function', /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/],
  ['class', /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/],
  ['class', /^\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/],
  ['type', /^\s*(?:export\s+)?(?:declare\s+)?(?:type|enum)\s+([A-Za-z_$][\w$]*)/],
  ['function', /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::\s*[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/],
  ['method', /^\s+(?:(?:static|async|get|set|public|private|protected|readonly|override)\s+)*[*#]?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/],
];
const PY = [['function', /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/], ['class', /^\s*class\s+([A-Za-z_]\w*)/]];
const GO = [['function', /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/], ['class', /^type\s+([A-Za-z_]\w*)/]];
const RUST = [
  ['function', /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/],
  ['class', /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|mod)\s+([A-Za-z_]\w*)/],
  ['class', /^\s*impl(?:<[^>]*>)?\s+(?:[\w:<>, ]+\s+for\s+)?([A-Za-z_]\w*)/],
];
const RUBY = [['function', /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/], ['class', /^\s*(?:class|module)\s+([A-Za-z_][\w:]*)/]];
const TYPED = [
  ['class', /^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed|open|data|partial)\s+)*(?:class|interface|struct|enum|trait|object|record)\s+([A-Za-z_]\w*)/],
  ['function', /^\s*(?:(?:public|private|protected|internal|static|final|abstract|override|open|suspend|inline)\s+)*(?:fun|func|function)\s+(?:<[^>]*>\s*)?(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)/],
  ['method', /^\s+(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|async|synchronized|sealed|readonly)\s+)+[\w<>[\],.?]+\s+([A-Za-z_]\w*)\s*\(/],
];
const SCALA = [
  ['class', /^\s*(?:(?:private|protected|final|abstract|sealed|case|implicit|open)\s+)*(?:class|trait|object|enum)\s+([A-Za-z_]\w*)/],
  ['function', /^\s*(?:(?:private|protected)(?:\[\w+\])?\s+|(?:override|final|implicit|inline|transparent)\s+)*def\s+([A-Za-z_]\w*)/],
];
const BY_EXT = {
  js: JS, mjs: JS, cjs: JS, jsx: JS, ts: JS, tsx: JS, mts: JS, cts: JS,
  py: PY, pyi: PY, go: GO, rs: RUST, rb: RUBY,
  java: TYPED, kt: TYPED, kts: TYPED, cs: TYPED, swift: TYPED, php: TYPED, scala: SCALA,
};
const NOT_NAMES = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'else', 'do', 'try', 'new', 'await', 'typeof', 'super', 'constructor', 'with']);
const CONTAINERS = new Set(['class']);

const extOf = (file) => { const m = /\.([A-Za-z0-9]+)$/.exec(String(file)); return m ? m[1].toLowerCase() : ''; };
const known = (file) => Object.hasOwn(BY_EXT, extOf(file));

function indentOf(line) {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ' ') n += 1; else if (line[i] === '\t') n += 4; else break;
  }
  return n;
}
const blank = (line) => line.trim() === '';
const startsWithCloser = (line) => /^\s*(?:[)\]}]|end\b)/.test(line);
const endsWithOpener = (line) => /(?:[{([:,]|=>)\s*$/.test(line);

// Declarations of a file, in order: { name, qualified, kind, start, end } with 1-based lines.
function scan(text, file) {
  const rules = BY_EXT[extOf(file)];
  if (!rules || typeof text !== 'string') return [];
  const lines = text.split('\n', MAX_LINES);
  const decls = [];
  for (let i = 0; i < lines.length && decls.length < MAX_DECLS; i++) {
    const line = lines[i];
    if (line.length > MAX_LINE || blank(line)) continue;
    for (const [kind, re] of rules) {
      const m = re.exec(line);
      if (!m || NOT_NAMES.has(m[1])) continue;
      decls.push({ name: m[1], kind, start: i + 1, end: i + 1, indent: indentOf(line) });
      break;
    }
  }
  // Where each body ends, in one pass: at the first later line at the declaration's
  // indentation or less, unless that line closes and reopens (`) {` and `) -> int:`
  // continue a signature). A closing line (`}`, `end`) is part of the body.
  const open = []; // declarations whose end is not found yet, by indentation (deepest last)
  let next = 0;
  let lastText = -1; // the last line that is not blank
  for (let j = 0; j < lines.length; j++) {
    const line = lines[j];
    if (!blank(line)) {
      const indent = indentOf(line);
      if (open.length && open[open.length - 1].indent >= indent) {
        const closer = startsWithCloser(line);
        if (!closer || !endsWithOpener(line)) {
          while (open.length && open[open.length - 1].indent >= indent) open.pop().end = closer ? j + 1 : lastText + 1;
        }
      }
      lastText = j;
    }
    if (next < decls.length && decls[next].start === j + 1) {
      const d = decls[next++];
      let at = open.length;
      while (at > 0 && open[at - 1].indent > d.indent) at -= 1; // only after a line that continued a signature
      open.splice(at, 0, d);
    }
  }
  for (const d of open) d.end = lastText + 1;
  // The class each declaration is in: the innermost one still open where it starts.
  const containers = [];
  for (const d of decls) {
    while (containers.length && (containers[containers.length - 1].end < d.start || containers[containers.length - 1].start >= d.start)) containers.pop();
    const parent = containers[containers.length - 1];
    d.qualified = parent ? `${parent.name}.${d.name}` : d.name;
    if (CONTAINERS.has(d.kind)) containers.push(d);
  }
  return decls.map(({ indent, ...d }) => d);
}

// The innermost declaration that contains a line.
function at(decls, line) {
  let best = null;
  for (const d of decls) if (d.start <= line && line <= d.end && (!best || d.start >= best.start)) best = d;
  return best;
}

// Which declarations a list of [first, last] line ranges falls into, and which
// of them had their own declaration line changed (their signature). Linear in
// the declarations and the ranges (plus sorting): declarations come in line order.
function touched(decls, ranges) {
  const names = new Set();
  const signatures = new Set();
  // The innermost declaration around each range's first line, sweeping the ranges in line order.
  const inner = new Array(ranges.length).fill(null);
  const stack = [];
  let k = 0;
  for (const i of ranges.map((_, n) => n).sort((a, b) => ranges[a][0] - ranges[b][0])) {
    const line = ranges[i][0];
    while (k < decls.length && decls[k].start <= line) stack.push(decls[k++]);
    while (stack.length && stack[stack.length - 1].end < line) stack.pop(); // ended before this line, and so before every later one
    inner[i] = stack[stack.length - 1] || null;
  }
  ranges.forEach(([from, to], i) => {
    if (inner[i]) names.add(inner[i].qualified);
    // Declarations that start inside the range: their own line changed.
    let lo = 0;
    let hi = decls.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (decls[mid].start < from) lo = mid + 1; else hi = mid; }
    for (let d = lo; d < decls.length && decls[d].start <= to; d++) { names.add(decls[d].qualified); signatures.add(decls[d].qualified); }
  });
  return { names: [...names], signatures: [...signatures] };
}

// Every identifier in a piece of text, for "does this branch use that name".
function identifiers(text) {
  const out = new Set();
  const re = /[A-Za-z_$][\w$]*/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.add(m[0]);
  return out;
}

module.exports = { scan, at, touched, identifiers, known, extOf, MAX_DECLS };
