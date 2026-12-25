/** The code reader with files that say how they behave: `// wait 40`, `// crash once <name>`, `// crash`, `// hang`. */
import { existsSync, writeFileSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { parseSource } from '../../broker/code-context/languages.ts';
parentPort!.on('message', async ({ id, path, text }: { id: number; path: string; text: string }) => {
  const wait = /\/\/ wait (\d+)/.exec(text), once = /\/\/ crash once (\S+)/.exec(text);
  if (once && !existsSync(once[1])) { writeFileSync(once[1], ''); process.exit(1); } if (/\/\/ crash$/m.test(text)) process.exit(1); if (/\/\/ hang$/m.test(text)) for (;;) { /* Never answers. */ }
  if (wait) await new Promise(resolve => setTimeout(resolve, Number(wait[1])));
  parentPort!.postMessage({ id, parsed: parseSource(path, text) });
});
