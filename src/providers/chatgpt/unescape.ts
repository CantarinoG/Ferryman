/** Always-safe to unescape: never meaningful Markdown syntax. */
const SAFE = new Set([..."!\"$%&'(),./:;=?@^{}"]);
/** Only meaningful at the start of a line (lists, headings). */
const LINE_START = new Set([..."-+#"]);

/**
 * chatgpt.com's Markdown escapes punctuation that needs no escaping
 * (`exactly\:`, `` `hi`\. ``), which shows up literally in clients. Remove
 * those escapes outside code spans and fenced code blocks, keeping the ones
 * that change rendering (`\*`, `\_`, `\[`, `` \` ``, `\\`, a leading `\-`, ...).
 */
export function unescapeMarkdown(text: string): string {
  let out = "";
  let fence: string | null = null;
  for (const line of text.split(/(?<=\n)/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      out += line;
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
      continue;
    }
    if (marker) {
      fence = marker;
      out += line;
      continue;
    }
    out += unescapeLine(line);
  }
  return out;
}

function unescapeLine(line: string): string {
  let out = "";
  let i = 0;
  const firstText = line.length - line.trimStart().length;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "`") {
      // Copy an inline code span verbatim (or a lone run of backticks).
      const run = /^`+/.exec(line.slice(i))![0];
      const close = line.indexOf(run, i + run.length);
      const end = close === -1 ? i + run.length : close + run.length;
      out += line.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      const next = line[i + 1]!;
      if (SAFE.has(next) || (LINE_START.has(next) && i !== firstText)) {
        out += next;
        i += 2;
        continue;
      }
      out += ch + next;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}
