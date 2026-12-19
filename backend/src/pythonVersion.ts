import { satisfies } from './nodeVersion';

export interface PyPick { version: string | null; why: string }
const minorOf = (v: string) => parseInt(v.split('.')[1], 10);

/** Normalises PEP 440 specifiers (">=3.10,<3.13", "~=3.10", "==3.11.*") into the range syntax understood by satisfies(). */
export function pep440ToRange(spec: string): string {
  return spec.split(',').map((p) => p.trim()).filter(Boolean).map((p) => {
    const m = /^(~=|==|>=|<=|>|<|!=)\s*(\d+(?:\.\d+)*)(\.\*)?$/.exec(p);
    if (!m) return '';
    const [, op, v, star] = m;
    if (op === '!=') return '';
    if (op === '~=') { const a = v.split('.'); return `>=${v} <${parseInt(a[0], 10) + (a.length <= 2 ? 1 : 0)}${a.length > 2 ? `.${parseInt(a[1], 10) + 1}` : ''}`; }
    if (op === '==') return star ? `${v}.x` : v;
    return `${op}${v}`;
  }).filter(Boolean).join(' ');
}

/**
 * spec is either an exact/partial version ("3.11", "3.11.4", from runtime.txt / .python-version) or a PEP 440 range (requires-python).
 * Exact versions select their minor line; ranges select the default if it satisfies, else the lowest supported minor that does.
 */
export function pickPythonVersion(spec: string | undefined, supported: string[], fallback: string): PyPick {
  const list = [...supported].sort((a, b) => minorOf(a) - minorOf(b));
  if (!spec || !spec.trim()) return { version: fallback, why: `no Python version declared, using default Python ${fallback}` };
  const t = spec.trim();
  const exact = /^(?:python-)?(\d+)\.(\d+)(?:\.\d+)?$/.exec(t);
  if (exact) {
    const v = `${exact[1]}.${exact[2]}`;
    return list.includes(v) ? { version: v, why: `project declares Python ${t} → Python ${v}` } : { version: null, why: `project declares Python ${t} but this server only offers Python ${list.join(', ')}` };
  }
  const range = pep440ToRange(t);
  if (!range) return { version: fallback, why: `could not interpret Python requirement "${t}", using default Python ${fallback}` };
  const ok = list.filter((v) => satisfies([3, minorOf(v), 999], range));
  if (!ok.length) return { version: null, why: `project requires Python "${t}" but this server only offers Python ${list.join(', ')}` };
  const v = ok.includes(fallback) ? fallback : ok[0];
  return { version: v, why: `project requires Python "${t}" → Python ${v}` };
}
