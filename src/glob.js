'use strict';
// Glob matching without regular expressions. `git.globToRe` turns a glob into a
// RegExp whose `.*` and `[^/]*` parts backtrack: `*a*a*a*a*b` against a long
// run of "a" takes polynomial time. Globs in reservations come from agents, so
// they are matched here with a small state machine instead: every character of
// the path is looked at once per glob token, O(path × glob), no backtracking.
//
// Same language as `git.globToRe`: `**/` is any number of folders (also none),
// `**` is anything, `*` stays inside one folder, `?` is one character that is
// not a slash.

function compile(glob) {
  const tokens = [];
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') { tokens.push({ k: 'folders' }); i += 2; } else { tokens.push({ k: 'any' }); i += 1; }
    } else if (c === '*') tokens.push({ k: 'star' });
    else if (c === '?') tokens.push({ k: 'one' });
    else tokens.push({ k: 'lit', c });
  }
  return tokens;
}

// State `2 * p` is "before token p"; `2 * p + 1` is "inside the folders token p,
// after at least one character", which must still reach its closing slash.
function match(glob, file) {
  const tokens = Array.isArray(glob) ? glob : compile(String(glob));
  const n = tokens.length;
  const text = String(file);
  let cur = new Uint8Array(2 * n + 2);
  let next = new Uint8Array(2 * n + 2);
  // Tokens that may match nothing let the state move on without a character.
  const close = (set) => {
    for (let p = 0; p < n; p += 1) {
      if (set[2 * p] && tokens[p].k !== 'lit' && tokens[p].k !== 'one') set[2 * p + 2] = 1;
    }
  };
  cur[0] = 1;
  close(cur);
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    next.fill(0);
    let alive = false;
    for (let p = 0; p < n; p += 1) {
      const before = cur[2 * p];
      const inside = cur[2 * p + 1];
      if (!before && !inside) continue;
      const t = tokens[p];
      if (t.k === 'folders') {
        next[2 * p + 1] = 1;
        if (ch === '/') next[2 * p + 2] = 1;
        alive = true;
      } else if (!before) continue;
      else if (t.k === 'lit') { if (ch === t.c) { next[2 * p + 2] = 1; alive = true; } } else if (t.k === 'one') { if (ch !== '/') { next[2 * p + 2] = 1; alive = true; } } else if (t.k === 'star') { if (ch !== '/') { next[2 * p] = 1; alive = true; } } else { next[2 * p] = 1; alive = true; }
    }
    if (!alive) return false;
    close(next);
    [cur, next] = [next, cur];
  }
  return cur[2 * n] === 1;
}

const isGlob = (s) => /[*?]/.test(String(s));

// The folder every match lives in: the text before the first wildcard, cut
// back to a whole folder. "" when the glob can match at the top.
function prefixOf(glob) {
  const at = glob.search(/[*?]/);
  if (at < 0) return glob;
  const cut = glob.lastIndexOf('/', at);
  return cut < 0 ? '' : glob.slice(0, cut);
}

// The literal text every match ends with (after the last wildcard).
function suffixOf(glob) {
  const at = Math.max(glob.lastIndexOf('*'), glob.lastIndexOf('?'));
  return at < 0 ? glob : glob.slice(at + 1);
}

// A cheap test that must pass before `match` can: every match starts with the
// text before the first wildcard and ends with the text after the last one
// (one slash less when a `**/` may stand for no folder at all).
function couldMatch(glob, file) {
  const at = glob.search(/[*?]/);
  if (at < 0) return glob === file;
  let tail = suffixOf(glob);
  if (tail.startsWith('/') && glob.endsWith(`**${tail}`)) tail = tail.slice(1);
  return file.startsWith(glob.slice(0, at)) && file.endsWith(tail);
}

const within = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

// Can a file or folder `p` and the glob `g` name the same file? Exact for
// files. For a folder it asks whether the glob can match something below it,
// by trying a few files the glob would accept there; a name without a dot is
// treated as a possible folder. Errs on the side of "yes".
function pathMeetsGlob(p, g) {
  if (couldMatch(g, p) && match(g, p)) return true;
  const prefix = prefixOf(g);
  if (prefix && (prefix === p || prefix.startsWith(`${p}/`))) return true;
  if (p.slice(p.lastIndexOf('/') + 1).includes('.')) return false;
  if (prefix && !p.startsWith(`${prefix}/`)) return false;
  const tokens = compile(g);
  const suffix = suffixOf(g);
  const tail = suffix.startsWith('/') ? suffix : `/x${suffix}`;
  return ['', '/x', '/x/x'].some((mid) => couldMatch(g, `${p}${mid}${tail}`) && match(tokens, `${p}${mid}${tail}`));
}

// Two globs can only name the same file when their folders overlap and one
// literal ending is the ending of the other.
function globMeetsGlob(a, b) {
  const pa = prefixOf(a);
  const pb = prefixOf(b);
  if (pa && pb && !within(pa, pb)) return false;
  const sa = suffixOf(a);
  const sb = suffixOf(b);
  return sa.endsWith(sb) || sb.endsWith(sa);
}

// `a` and `b` are each a path or a glob.
function meets(a, b) {
  const ga = isGlob(a);
  const gb = isGlob(b);
  if (ga && gb) return globMeetsGlob(a, b);
  if (ga) return pathMeetsGlob(b, a);
  if (gb) return pathMeetsGlob(a, b);
  return within(a, b);
}

module.exports = { compile, match, couldMatch, isGlob, prefixOf, suffixOf, meets };
