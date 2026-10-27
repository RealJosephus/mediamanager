export function extractCSharpMethod(sourceText: string, signature: string) {
  const start = sourceText.indexOf(signature);
  if (start < 0) throw new Error(`Missing C# method signature: ${signature}`);
  const openBrace = sourceText.indexOf('{', start);
  if (openBrace < 0) throw new Error(`Missing method body brace for: ${signature}`);
  let end = openBrace + 1;
  let depth = 1;
  while (depth > 0 && end < sourceText.length) {
    const ch = sourceText[end];
    const next = sourceText[end + 1];
    if (ch === '/' && next === '/') {
      const nl = sourceText.indexOf('\n', end + 2);
      end = nl < 0 ? sourceText.length : nl + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const close = sourceText.indexOf('*/', end + 2);
      if (close < 0) throw new Error('Unterminated block comment while scanning C# method.');
      end = close + 2;
      continue;
    }
    if (ch === '@' && next === '"') {
      end += 2;
      while (end < sourceText.length) {
        if (sourceText[end] === '"') {
          if (sourceText[end + 1] === '"') { end += 2; continue; }
          end++;
          break;
        }
        end++;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      end++;
      while (end < sourceText.length) {
        if (sourceText[end] === '\\') { end += 2; continue; }
        if (sourceText[end] === quote) { end++; break; }
        end++;
      }
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    end++;
  }
  if (depth !== 0) throw new Error(`Unbalanced braces while extracting C# method: ${signature}`);
  return sourceText.slice(start, end);
}
