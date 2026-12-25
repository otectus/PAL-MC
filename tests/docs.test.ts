/** The documents: what is generated follows the code, and every link and picture leads somewhere. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const documents = () => {
  const skipped = new Set(['node_modules', 'build', '.git', '.local-deps', '.claude', '.gradle', 'dist']), found: string[] = [];
  const walk = (folder: string) => { for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
    const path = folder ? folder + '/' + entry.name : entry.name;
    if (entry.isDirectory()) { if (!skipped.has(entry.name)) walk(path); } else if (entry.isFile() && entry.name.endsWith('.md')) found.push(path);
  } };
  try { return execFileSync('git', ['ls-files', '*.md'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(path => path && existsSync(join(root, path))); }
  catch { walk(''); return found; }
};
/** Spelled as on disk: a folder that ignores case would hide a mistake that others see. */
const exact = (path: string): boolean => { const parent = dirname(path); return path === root || existsSync(path) && readdirSync(parent).includes(basename(path)) && (parent === root || exact(parent)); };

test('the list of capabilities is what the code offers', () => {
  const run = spawnSync(process.execPath, [join(root, 'tools/capabilities.ts'), '--check'], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
});

test('every relative link, picture and heading in the documents exists', () => {
  const broken: string[] = [], files = documents(); assert.ok(files.includes('README.md') && files.length > 10, 'the documents were found');
  const headings = new Map<string, Set<string>>();
  const anchors = (file: string) => { let known = headings.get(file); if (known) return known; known = new Set(); headings.set(file, known); const seen = new Map<string, number>();
    for (const line of readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '').split('\n')) { const heading = /^#{1,6}\s+(.*)$/.exec(line); if (!heading) continue;
      const slug = heading[1]!.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-'), times = seen.get(slug) || 0;
      seen.set(slug, times + 1); known.add(times ? `${slug}-${times}` : slug); }
    return known; };
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    for (const match of text.matchAll(/\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)|(?:src|href)="([^"]+)"/g)) {
      const link = (match[1] ?? match[2])!; if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(link)) continue;
      const [path, anchor] = link.split('#') as [string, string | undefined], target = path ? join(root, dirname(file), decodeURIComponent(path)) : join(root, file);
      if (!exact(target)) broken.push(`${file}: ${link}`);
      else if (anchor && target.endsWith('.md') && !anchors(target).has(decodeURIComponent(anchor))) broken.push(`${file}: ${link} (no such heading)`);
    }
  }
  assert.deepEqual(broken, []);
});
