'use strict';
// A small, deterministic outline of a source file: which functions, classes
// and methods it declares and on which lines each one lives. The landing
// forecast (src/landing.js) uses it to say "both branches changed
// Store.claimTask" or "this branch calls a function the other one renamed",
// which a list of file names cannot.
//
// It reads declarations line by line with anchored patterns (linear time, long
// lines are skipped) and finds where a body ends from the indentation. That is
// a heuristic, not a parser: it is right for code that is formatted the usual
// way and it never guesses for a language it does not know (no symbols, so the
// forecast falls back to the file).
const MAX_LINES = 20000;
const MAX_LINE = 400;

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
const BY_EXT = {
  js: JS, mjs: JS, cjs: JS, jsx: JS, ts: JS, tsx: JS, mts: JS, cts: JS,
  py: PY, pyi: PY, go: GO, rs: RUST, rb: RUBY,
  java: TYPED, kt: TYPED, kts: TYPED, cs: TYPED, swift: TYPED, php: TYPED, scala: TYPED,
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
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > MAX_LINE || blank(line)) continue;
    for (const [kind, re] of rules) {
      const m = re.exec(line);
      if (!m || NOT_NAMES.has(m[1])) continue;
      decls.push({ name: m[1], kind, start: i + 1, end: i + 1, indent: indentOf(line) });
      break;
    }
  }
  for (const d of decls) {
    let last = d.start;
    for (let j = d.start; j < lines.length; j++) {
      const line = lines[j];
      if (blank(line)) continue;
      if (indentOf(line) <= d.indent) {
        if (!startsWithCloser(line)) break;
        last = j + 1;
        if (!endsWithOpener(line)) break; // `) {` and `) -> int:` continue a signature; `}` ends the body
        continue;
      }
      last = j + 1;
    }
    d.end = last;
  }
  for (const d of decls) {
    let parent = null;
    for (const p of decls) {
      if (p === d || !CONTAINERS.has(p.kind) || p.start >= d.start || p.end < d.start) continue;
      if (!parent || p.start > parent.start) parent = p;
    }
    d.qualified = parent ? `${parent.name}.${d.name}` : d.name;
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
// of them had their own declaration line changed (their signature).
function touched(decls, ranges) {
  const names = new Set();
  const signatures = new Set();
  for (const [from, to] of ranges) {
    const first = at(decls, from);
    if (first) names.add(first.qualified);
    for (const d of decls) {
      if (d.start > to || d.end < from) continue;
      if (d.start >= from) { names.add(d.qualified); signatures.add(d.qualified); }
    }
  }
  return { names: [...names], signatures: [...signatures] };
}

// Every identifier in a piece of text, for "does this branch use that name".
function identifiers(text) {
  const out = new Set();
  const re = /[A-Za-z_$][\w$]*/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.add(m[0]);
  return out;
}

module.exports = { scan, at, touched, identifiers, known, extOf };
