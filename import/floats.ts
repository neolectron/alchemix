/**
 * `nix-instantiate --parse` prints floats lossily (`1.0` as `1`, six
 * significant digits). Before parsing, every float literal of the original
 * source is wrapped as `(builtins.fromJSON "1.0")`: the same value, which
 * prints faithfully. {@link unmarkFloats} turns it back into the literal.
 */
const FLOAT = /^(?:[0-9]+\.[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const WORD = /[A-Za-z0-9._'+~\/-]/;

export const markFloats = (src: string): string => {
  let out = "";
  let i = 0;
  /** Scans code until an unmatched `}` (inside `${…}`) or the end. */
  const code = (inInterp: boolean) => {
    let depth = 0;
    while (i < src.length) {
      const c = src[i]!;
      if (c === "#") { const e = src.indexOf("\n", i); const end = e < 0 ? src.length : e; out += src.slice(i, end); i = end; continue; }
      if (src.startsWith("/*", i)) { const e = src.indexOf("*/", i + 2) + 2; out += src.slice(i, e); i = e; continue; }
      if (c === '"') { str(); continue; }
      if (src.startsWith("''", i)) { indented(); continue; }
      if (c === "{") depth++;
      if (c === "}") { if (inInterp && depth === 0) return; depth--; }
      if (WORD.test(c)) {
        let j = i;
        while (j < src.length && WORD.test(src[j]!)) j++;
        const w = src.slice(i, j);
        const neg = w.startsWith("-") && FLOAT.test(w.slice(1));
        if (!w.includes("/") && (FLOAT.test(w) || neg)) out += `${neg ? "-" : ""}(builtins.fromJSON "${neg ? w.slice(1) : w}")`;
        else out += w;
        i = j;
        continue;
      }
      out += c;
      i++;
    }
  };
  let hasInterp = false;
  const interp = () => { hasInterp = true; out += "${"; i += 2; code(true); out += "}"; i++; };
  /**
   * A string with `${…}` prints as `a + b + …`, which re-parses as `+`: if
   * the first part is a path, that is path concatenation, not
   * interpolation. Marked, the importer rebuilds the interpolated string.
   */
  const marked = (scan: () => void) => {
    const start = out.length;
    const outer = hasInterp;
    hasInterp = false;
    scan();
    // Not in attribute-name position (`"${x}" = …`, `a."${x}"`, `x ? "${y}"`),
    // where only a string can be and no marker is needed.
    const before = out.slice(0, start).trimEnd().at(-1);
    const after = src.slice(i).match(/^\s*(==|=|\.)/)?.[1];
    const isName = before === "." || before === "?" || after === "=" || after === ".";
    if (hasInterp && !isName) out = `${out.slice(0, start)}(builtins.seq "__alchemixInterp" ${out.slice(start)})`;
    hasInterp = outer;
  };
  const str = () => marked(strBody);
  const indented = () => marked(indentedBody);
  const strBody = () => {
    out += '"'; i++;
    while (i < src.length) {
      if (src[i] === "\\") { out += src.slice(i, i + 2); i += 2; continue; }
      if (src[i] === '"') { out += '"'; i++; return; }
      if (src.startsWith("${", i)) { interp(); continue; }
      out += src[i++];
    }
  };
  const indentedBody = () => {
    out += "''"; i += 2;
    while (i < src.length) {
      if (src.startsWith("'''", i)) { out += "'''"; i += 3; continue; }
      if (src.startsWith("''$", i) || src.startsWith("''\\", i)) { out += src.slice(i, i + 3); i += 3; continue; }
      if (src.startsWith("''", i)) { out += "''"; i += 2; return; }
      if (src.startsWith("${", i)) { interp(); continue; }
      out += src[i++];
    }
  };
  code(false);
  return out;
};

export const unmarkFloats = (s: string) =>
  s
    .replace(/\(\(builtins\)\.fromJSON "([0-9.eE+-]+)"\)/g, "$1")
    .replace(/^\(builtins\)\.fromJSON "([0-9.eE+-]+)"$/, "$1")
    .replace(/\(builtins\.fromJSON "([0-9.eE+-]+)"\)/g, "$1");
