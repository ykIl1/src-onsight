import type { HostNodeSite } from './internal';

const writes = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '++', '--']);
// Only the first argument of these C library functions is a destination.
const destinations = new Set([
  'memset', 'memcpy', 'memmove', 'strcpy', 'strncpy', 'strcat', 'strncat', 'sprintf', 'snprintf',
]);

// Keep strings and character literals intact so a ']' in a subscript cannot
// close it. Match offsets and LSP columns are both UTF-16 code units.
const token = /\/\/.*|\/\*.*?(?:\*\/|$)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\d[\w']*|[\w$\p{L}\p{M}]+|->|::|\+\+|--|&&|(?:<<|>>|[-+*/%&|^!=<>])=|\S/gu;
const member = (s:string) => s === '.' || s === '->' || s === '::';
const unevaluated = new Set(['sizeof', 'alignof', '_Alignof', 'decltype', 'noexcept']);

// A bare typedef and a parenthesized variable can look identical here.
// Recognize common integer casts used to store or print addresses.
const integerType = /^(?:unsigned|signed|long|int|short|char|\w+_t|(?:[usUS]|u?int|U?INT|__int)(?:8|16|32|64|128)|(?:DWORD|WORD|QWORD|U?INT|U?LONG)(?:_PTR)?)$/;
function integerCast(words:string[], open:number, close:number) {
  let found = false;
  for (let i=open+1; i<close; i++) {
    if (words[i] === 'const' || words[i] === 'volatile') { continue; }
    if (words[i] === 'std' && words[i+1] === '::') { i++; continue; }
    if (!integerType.test(words[i])) { return false; }
    found = true;
  }
  return found;
}

// In slot<T>(key)++ the call result changes, not the argument. A plain
// comparison such as x > (y)++ must still allow a parenthesized target.
function endsTemplateId(words:string[], pairs:number[], close:number) {
  let depth = 1;
  for (let i=close-1; i>0; i--) {
    const word = words[i];
    if (word === '>') { depth++; }
    else if (word === '<') {
      if (--depth === 0) { return /^[\w$\p{L}]/u.test(words[i-1]); }
    } else if ((word === ')' || word === ']') && pairs[i] !== undefined) {
      i = pairs[i];
    } else if (word === '&&' && (words[i+1] === ',' || words[i+1] === '>')) {
      continue;
    } else if (!/^(?:[\w$\p{L}\p{M}]+|::|[,*&])$/u.test(word)) {
      break;
    }
  }
  return false;
}

function tokenize(text:string, at:number, end:number) {
  // Generated files can have megabyte-long lines with many references.
  const context = 2048;
  const start = Math.max(0, at-context);
  const words:string[] = [], pairs:number[] = [], stack:number[] = [];
  let first = -1;
  for (const match of text.slice(start,end+context).matchAll(token)) {
    const word = match[0];
    if (word.startsWith('//')) { break; }
    if (word.startsWith('/*')) { continue; }
    const i = words.length;
    if (start + match.index === at && at + word.length === end) {
      // Preserve the panel's non-writing classification for e.g. sizeof(buf).
      if (stack.some(open => unevaluated.has(words[open-1]) || words[open-2] === 'sizeof')) { return; }
      first = i;
    }
    words.push(word);
    if (word === '(' || word === '[') { stack.push(i); }
    if (word === ')' || word === ']') {
      const open = stack.pop();
      if (open !== undefined && words[open] === (word === ')' ? '(' : '[')) {
        pairs[open] = i;
        pairs[i] = open;
      }
    }
  }
  if (first >= 0) { return {words,pairs,first}; }
}

/** Classify one occurrence, never the whole line or every name in an lvalue. */
export function roleAt(text:string, at:number, end:number):HostNodeSite['role'] {
  const line = tokenize(text,at,end);
  if (!line) { return 'read'; }
  const {words,pairs} = line;
  const pointerCast = (i:number) => words[i] === ')' && words[i-1] === '*' && pairs[i] !== undefined;
  // Distinguish (mask) & x from (uintptr_t)&x, and f(x) from if (ok) (x).
  function endsOperand(i:number) {
    const word = words[i];
    if (word === '>') { return endsTemplateId(words,pairs,i); }
    if (word === ')') {
      const open = pairs[i];
      if (open === undefined) { return true; }
      if (/^(if|while|for|switch)$/.test(words[open-1]) || pointerCast(i)) { return false; }
      return unevaluated.has(words[open-1]) || !integerCast(words,open,i);
    }
    return word === ']' || (!!word && /^[\w$'"\p{L}]/u.test(word) && word !== 'return' && word !== 'throw');
  }
  let first = line.first;
  let after = first + 1;
  // Walk back over receivers, including indexed ones, to find the operator
  // or call before the entire access, e.g. memset(&rows[i].buf[j], ...).
  while (member(words[first-1])) {
    if (words[first-1] === '::' && !endsOperand(first-2)) { first--; break; }
    if (first < 2) { break; }
    first -= 2;
    while (words[first] === ']' && pairs[first] > 0) { first = pairs[first] - 1; }
    if (words[first] === ')' && pairs[first] !== undefined) {
      first = pairs[first];
      if (endsOperand(first-1)) { first--; }
    }
  }

  let address = false, cast = false;
  for (;;) {
    while (words[after] === '[' && pairs[after] !== undefined) { after = pairs[after] + 1; }
    const prev = words[first-1];
    if (prev === 'sizeof' || ((prev === '++' || prev === '--') && words[first-2] === 'sizeof')) { return 'read'; }
    if (writes.has(words[after])) { return 'write'; }
    if (member(words[after]) || words[after] === '(') { return 'read'; }
    if (prev === '++' || prev === '--') { return 'write'; }
    if (prev === '&' && !endsOperand(first-2)) {
      address = true;
      first--;
    } else if (prev === '(' && pairs[first-1] === after && !endsOperand(first-2)) {
      // Parenthesized target, not the argument of a function returning a reference.
      first--;
      after++;
    } else if (pointerCast(first-1)) {
      cast = true;
      first = pairs[first-1]; // C pointer cast, e.g. (void *)buf
    } else {
      break;
    }
  }
  // In a+b either operand can be the pointer. Only infer a base when the
  // offset is unambiguous, and require the end of the first argument.
  if (words[after] === '+' && (address || cast || /^\d/.test(words[after+1]))) {
    after += 2;
    while (words[first-1] === '(' && pairs[first-1] === after && !endsOperand(first-2)) {
      first--;
      after++;
    }
  }
  if (words[after] === ',' && words[first-1] === '(' && destinations.has(words[first-2])) {
    // Accept memset, ::memset and std::memset, but not obj.memset or ns::memset.
    let before = first-3;
    if (words[before] === '::' && words[before-1] === 'std') { before -= 2; }
    if (words[before] === '::' && !endsOperand(before-1)) { before--; }
    if (!member(words[before]) && words[before] !== 'sizeof') { return 'write'; }
  }
  return address ? 'address' : 'read';
}
