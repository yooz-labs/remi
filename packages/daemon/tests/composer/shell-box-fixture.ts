/**
 * Inert message box for the PTY regression test. It records how Enter would route
 * its input and executes nothing. The parent has already made the terminal raw.
 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

const directory = process.argv[2];
if (directory === undefined) throw new Error('Missing fixture directory');
const agy = process.argv[3] === 'agy';
const input = join(directory, 'input');
const submits = join(directory, 'submits');
const pasteStart = '\x1b[200~';
const pasteEnd = '\x1b[201~';
let pending = '';
let line = '';
let shell = false;

function type(text: string): void {
  if (line === '' && !shell && text.startsWith('!')) {
    shell = true;
    line = text.slice(1);
  } else {
    line += text;
  }
}

process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  const text = String(chunk);
  appendFileSync(input, text);
  pending += text;
  while (pending.length > 0) {
    if (pending.startsWith('\x1b')) {
      const end = pending.indexOf(pasteEnd);
      if (end === -1) break;
      type(pending.slice(pasteStart.length, end));
      pending = pending.slice(end + pasteEnd.length);
      continue;
    }
    const key = pending[0];
    pending = pending.slice(1);
    if (key === '\x03') {
      if (!agy) line = '';
    } else if (key === '\x15') line = '';
    else if (key === '\x7f') {
      if (line === '') shell = false;
      else line = line.slice(0, -1);
    } else if (key === '\r') {
      appendFileSync(submits, `${JSON.stringify({ kind: shell ? 'command' : 'message', line })}\n`);
      line = '';
    } else if (key !== undefined) type(key);
  }
}
