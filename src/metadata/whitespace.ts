export const clrWhitespace = '\\u0009-\\u000d\\u0085\\u0020\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
export const clrWhitespaceCharacters = '\u0009\u000a\u000b\u000c\u000d\u0085\u0020\u00a0\u1680'
  + '\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a'
  + '\u2028\u2029\u202f\u205f\u3000';
export const ecmaWhitespaceCharacters = '\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680'
  + '\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a'
  + '\u2028\u2029\u202f\u205f\u3000\ufeff';
const leading = new RegExp(`^[${clrWhitespace}]+`, 'u');
const whitespace = new Set(clrWhitespaceCharacters);
export const clrTrimStart = (value: string) => value.replace(leading, '');
export function clrTrimEnd(value: string) {
  let end = value.length;
  while (end && whitespace.has(value[end - 1])) end--;
  return value.slice(0, end);
}
export const clrTrim = (value: string) => clrTrimEnd(clrTrimStart(value));

export function trimCharacters(value: string, characters: string) {
  let start = 0, end = value.length;
  while (start < end && characters.includes(value[start])) start++;
  while (end > start && characters.includes(value[end - 1])) end--;
  return value.slice(start, end);
}

export function trimEndCharacter(value: string, character: string) {
  let end = value.length;
  while (end > 0 && value[end - 1] === character) end--;
  return value.slice(0, end);
}
