/** Tiny semver-range evaluator for package.json "engines.node" (supports >= > <= < = ^ ~ x-ranges, space = AND, || = OR). */
type V = [number, number, number];
const cmp = (a: V, b: V) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const TOKEN = /(>=|<=|>|<|=|\^|~)?\s*v?(\d+|x|\*)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/gi;

function parts(a?: string, b?: string, c?: string): { v: V; given: number } {
  const n = (x?: string) => (x === undefined || x === 'x' || x === 'X' || x === '*' ? null : parseInt(x, 10));
  const p = [n(a), n(b), n(c)]; const given = p.findIndex((x) => x === null);
  return { v: [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0], given: given === -1 ? 3 : given };
}

function comparator(op: string, a?: string, b?: string, c?: string): (v: V) => boolean {
  const { v, given } = parts(a, b, c);
  const upper = (): V => (given <= 1 ? [v[0] + 1, 0, 0] : given === 2 ? [v[0], v[1] + 1, 0] : [v[0], v[1], v[2] + 1]);
  switch (op) {
    case '>=': return (x) => cmp(x, v) >= 0;
    case '>': return given === 3 ? (x) => cmp(x, v) > 0 : (x) => cmp(x, upper()) >= 0;
    case '<=': return given === 3 ? (x) => cmp(x, v) <= 0 : (x) => cmp(x, upper()) < 0;
    case '<': return (x) => cmp(x, v) < 0;
    case '^': return (x) => cmp(x, v) >= 0 && cmp(x, [v[0] + 1, 0, 0]) < 0;
    case '~': return (x) => cmp(x, v) >= 0 && cmp(x, given <= 1 ? [v[0] + 1, 0, 0] : [v[0], v[1] + 1, 0]) < 0;
    default: return given === 3 ? (x) => cmp(x, v) === 0 : (x) => cmp(x, v) >= 0 && cmp(x, upper()) < 0;
  }
}

export function satisfies(version: V, range: string): boolean {
  const sets = range.split('||');
  return sets.some((set) => {
    const preds = [...set.matchAll(TOKEN)].map((m) => comparator(m[1] ?? '', m[2], m[3], m[4]));
    return preds.length > 0 && preds.every((p) => p(version));
  });
}

export interface NodePick { major: number | null; why: string }
/**
 * Picks the lowest supported Node major whose newest release satisfies `range`.
 * No range → the default major. Unparseable range → default major (with explanation).
 */
export function pickNodeMajor(range: string | undefined, supported: number[], fallback: number): NodePick {
  const list = [...supported].sort((a, b) => a - b);
  if (!range || !range.trim()) return { major: fallback, why: `no "engines.node" in package.json, using default Node ${fallback}` };
  if (!/\d/.test(range) || /\s-\s/.test(range)) return { major: fallback, why: `could not interpret engines.node "${range}", using default Node ${fallback}` };
  const ok = list.filter((m) => satisfies([m, 999, 999], range));
  if (!ok.length) return { major: null, why: `package.json requires Node "${range}" but this server only offers Node ${list.join(', ')}` };
  // Prefer the default if it satisfies the range, otherwise the lowest satisfying major.
  const major = ok.includes(fallback) ? fallback : ok[0];
  return { major, why: `package.json requires Node "${range}" → Node ${major}` };
}
