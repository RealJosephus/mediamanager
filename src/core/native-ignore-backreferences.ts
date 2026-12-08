// Bound every rule's search and preserve CLR captures and lookarounds.
const DEFAULT_MAX_STEPS = 200_000;
const DEFAULT_MAX_DEPTH = 256;

export class IgnoreRuleLimitError extends RangeError {
  code = 'ignore-rule-limit';
}

interface MatchOptions {
  signal?: AbortSignal;
  throwOnLimit?: boolean;
}

export interface NativeIgnoreMatcher {
  test(value: string, options?: MatchOptions): boolean;
}

type Direction = -1 | 1;
type ReferenceNode =
  | { kind: 'atom'; expression: RegExp; zeroWidth: boolean; reverse?: RegExp }
  | { kind: 'assertion'; child: ReferenceNode; direction: Direction; negative: boolean }
  | { kind: 'capture'; id: number; child: ReferenceNode }
  | { kind: 'reference'; id: number }
  | { kind: 'sequence'; children: ReferenceNode[] }
  | { kind: 'alternative'; branches: ReferenceNode[] }
  | { kind: 'repeat'; child: ReferenceNode; min: number; max: number; lazy: boolean };

interface MatchState {
  position: number;
  captures: (string | undefined)[];
}

interface MatchBudget {
  steps: number;
  maxSteps: number;
  exceeded: boolean;
  signal?: AbortSignal;
}

type MatchResults = Generator<MatchState, void, void>;
interface SequenceFrame {
  offset: number;
  state: MatchState;
  iterator: MatchResults | null;
}

interface RepeatFrame {
  count: number;
  state: MatchState;
  iterator: MatchResults | null;
  phase: 0 | 1 | 2;
}

export function compileNativeBackreferences(source: string,
  { maxSteps = DEFAULT_MAX_STEPS, maxDepth = DEFAULT_MAX_DEPTH } = {}): NativeIgnoreMatcher {
  let index = 0, capture = 0;
  const atomic = (text: string, group = false): ReferenceNode => ({ kind: 'atom', expression: new RegExp(text, 'y'),
    zeroWidth: ['^', '$', '\\b', '\\B'].includes(text),
    reverse: group ? new RegExp(`(?<=(${text}))`, 'y') : undefined });
  const groupEnd = (start: number) => {
    let depth = 0, inClass = false;
    for (let end = start; end < source.length; end++) {
      const char = source[end];
      if (char === '\\') { end++; continue; }
      if (char === '[') inClass = true;
      if (char === ']') inClass = false;
      if (inClass) continue;
      if (char === '(') depth++;
      if (char === ')' && --depth === 0) return end + 1;
    }
    throw new SyntaxError('Unterminated native reference group.');
  };
  const expression = (parseDepth = 0): ReferenceNode => {
    if (parseDepth > maxDepth) throw new IgnoreRuleLimitError('Native reference expression exceeds maximum nesting depth.');
    const branches: ReferenceNode[] = [];
    do {
      const children: ReferenceNode[] = [];
      while (index < source.length && ![')', '|'].includes(source[index])) {
        let node: ReferenceNode;
        const start = index, char = source[index++];
        if (char === '(' && source[index] === '?' && source[index + 1] === ':') {
          index += 2;
          node = expression(parseDepth + 1);
          if (source[index++] !== ')') throw new SyntaxError('Unterminated native non-capturing group.');
        } else if (char === '(' && source[index] === '?') {
          const assertion = /^\?(<?)([=!])/u.exec(source.slice(index, index + 3));
          if (assertion) {
            index += assertion[0].length;
            const child = expression(parseDepth + 1);
            if (source[index++] !== ')') throw new SyntaxError('Unterminated native lookaround.');
            node = { kind: 'assertion', child, direction: assertion[1] ? -1 : 1, negative: assertion[2] === '!' };
          } else {
            index = groupEnd(start);
            const slice = source.slice(start, index);
            if (/[*+{]\s*[^)]*[)*+{]/u.test(slice)) {
              throw new IgnoreRuleLimitError('Unsupported nested quantifier inside native inline group.');
            }
            node = atomic(slice, true);
          }
        } else if (char === '(') {
          const id = ++capture, child = expression(parseDepth + 1);
          if (source[index++] !== ')') throw new SyntaxError('Unterminated native capture.');
          node = { kind: 'capture', id, child };
        } else if (char === '[') {
          while (index < source.length) {
            const next = source[index++];
            if (next === '\\') index++;
            else if (next === ']') break;
          }
          node = atomic(source.slice(start, index));
        } else if (char === '\\') {
          if (/[0-9]/.test(source[index] ?? '')) {
            const first = index; while (/[0-9]/.test(source[index] ?? '')) index++;
            node = { kind: 'reference', id: Number(source.slice(first, index)) };
          } else {
            const escaped = source[index++];
            if (escaped === 'u') index += 4;
            else if (escaped === 'x') index += 2;
            node = atomic(source.slice(start, index));
          }
        } else node = atomic(source.slice(start, index));
        const quantifier = source[index];
        let quantifierBounds: { min: number; max: number } | undefined;
        if (['*', '+', '?'].includes(quantifier)) {
          index++;
          quantifierBounds = { min: quantifier === '+' ? 1 : 0, max: quantifier === '?' ? 1 : Infinity };
        } else if (quantifier === '{') {
          const bounds = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(index));
          if (bounds) {
            index += bounds[0].length;
            const min = Number(bounds[1]);
            quantifierBounds = { min, max: bounds[2] === undefined ? min : bounds[2] === '' ? Infinity : Number(bounds[2]) };
          }
        }
        if (quantifierBounds !== undefined) {
          const lazy = source[index] === '?'; if (lazy) index++;
          node = { kind: 'repeat', child: node, ...quantifierBounds, lazy };
        }
        children.push(node);
      }
      branches.push({ kind: 'sequence', children });
      if (source[index] !== '|') break;
      index++;
    } while (true);
    return branches.length === 1 ? branches[0] : { kind: 'alternative', branches };
  };
  const tree = expression(0);
  if (index !== source.length) throw new SyntaxError('Invalid native reference expression.');
  // Validate the complete expression, including quantifier limits and anchors.
  new RegExp(source);
  const stepBudget = (budget: MatchBudget) => {
    if (budget.exceeded) return false;
    if (++budget.steps > budget.maxSteps || budget.signal?.aborted) {
      budget.exceeded = true;
      return false;
    }
    return true;
  };
  function* match(node: ReferenceNode, state: MatchState, value: string, budget: MatchBudget, direction: Direction = 1): MatchResults {
    if (!stepBudget(budget)) return;
    switch (node.kind) {
      case 'atom': {
        const reverse = direction < 0 && node.reverse;
        const expression = reverse || node.expression;
        const start = direction < 0 && !reverse && !node.zeroWidth ? state.position - 1 : state.position;
        if (start < 0) return;
        expression.lastIndex = start;
        const found = expression.exec(value);
        if (found) yield { ...state, position: reverse ? start - found[1].length : direction < 0 ? start : expression.lastIndex };
        return;
      }
      case 'reference': {
        const text = state.captures[node.id];
        if (text === undefined) return;
        const start = direction < 0 ? state.position - text.length : state.position;
        if (start >= 0 && value.startsWith(text, start)) yield { ...state, position: state.position + direction * text.length };
        return;
      }
      case 'capture': {
        for (const found of match(node.child, state, value, budget, direction)) {
          if (budget.exceeded) return;
          const captures = found.captures.slice();
          const start = Math.min(state.position, found.position), end = Math.max(state.position, found.position);
          captures[node.id] = value.slice(start, end);
          yield { ...found, captures };
        }
        return;
      }
      case 'assertion': {
        // An assertion commits its first successful match without moving the outer cursor.
        let found: MatchState | undefined;
        for (const candidate of match(node.child, state, value, budget, node.direction)) { found = candidate; break; }
        if (budget.exceeded) return;
        if (node.negative && !found) yield state;
        else if (!node.negative && found) yield { ...state, captures: found.captures };
        return;
      }
      case 'alternative': {
        for (const branch of node.branches) {
          if (budget.exceeded) return;
          yield* match(branch, state, value, budget, direction);
        }
        return;
      }
      case 'sequence': {
        if (!node.children.length) { yield state; return; }
        const stack: SequenceFrame[] = [{ offset: 0, state, iterator: null }];
        while (stack.length) {
          if (!stepBudget(budget)) return;
          const frame = stack[stack.length - 1];
          if (frame.offset === node.children.length) {
            stack.pop();
            yield frame.state;
            continue;
          }
          const index = direction < 0 ? node.children.length - 1 - frame.offset : frame.offset;
          frame.iterator ??= match(node.children[index], frame.state, value, budget, direction);
          const next = frame.iterator.next();
          if (budget.exceeded) return;
          if (!next.done) {
            stack.push({ offset: frame.offset + 1, state: next.value, iterator: null });
          } else {
            stack.pop();
          }
        }
        return;
      }
      case 'repeat': {
        const stack: RepeatFrame[] = [{ count: 0, state, iterator: null, phase: 0 }];
        while (stack.length) {
          if (!stepBudget(budget)) return;
          const frame = stack[stack.length - 1];
          if (frame.phase === 0) {
            frame.phase = 1;
            if (node.lazy && frame.count >= node.min) {
              yield frame.state;
              continue;
            }
          }
          if (frame.phase === 1) {
            if (frame.count < node.max) {
              frame.iterator ??= match(node.child, frame.state, value, budget, direction);
              const next = frame.iterator.next();
              if (budget.exceeded) return;
              if (!next.done) {
                const found = next.value;
                if (found.position !== frame.state.position || frame.count + 1 < node.min) {
                  stack.push({ count: frame.count + 1, state: found, iterator: null, phase: 0 });
                } else if (frame.count + 1 >= node.min) {
                  yield found;
                }
                continue;
              }
            }
            frame.phase = 2;
          }
          stack.pop();
          if (!node.lazy && frame.count >= node.min) yield frame.state;
        }
        return;
      }
      default: throw new Error('Unknown native reference node.');
    }
  }
  return { test(value, { signal, throwOnLimit = false } = {}) {
    const budget: MatchBudget = { steps: 0, maxSteps, exceeded: false, signal };
    for (let position = 0; position <= value.length; position++) {
      if (budget.exceeded || signal?.aborted) break;
      for (const found of match(tree, { position, captures: [] }, value, budget)) { void found; return true; }
    }
    if (throwOnLimit) {
      signal?.throwIfAborted();
      if (budget.exceeded) throw new IgnoreRuleLimitError('Native ignore matching exceeded its step budget.');
    }
    return false;
  } };
}
