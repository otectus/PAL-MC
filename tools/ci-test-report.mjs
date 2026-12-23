#!/usr/bin/env node
// Summarizes JUnit XML reports (node:test, CTest, QtTest, Gradle) as Markdown for a CI step summary:
// totals, every failure, and every skip with its stated reason. Skips are listed rather than hidden,
// so a check that silently stopped running is visible.
//
// Default summary-only mode always exits 0 (preserving current consumers). Pass `--validate` together
// with `--require-xml`, `--require-case`, `--require-suite`, and/or `--require-browser-result` to
// fail when required evidence is absent, empty, skipped, or failed.
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';

const decode = text => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');
const attribute = (tag, name) => { const match = tag.match(new RegExp(`\\s${name}="([^"]*)"`)); return match ? decode(match[1]) : ''; };

function collectXmlFiles(inputs) {
  const files = [];
  const absent = [];
  for (const input of inputs) {
    if (!existsSync(input)) { absent.push(input); continue; }
    if (statSync(input).isDirectory()) {
      const found = readdirSync(input, { recursive: true }).map(name => join(input, String(name))).filter(name => name.endsWith('.xml'));
      files.push(...found);
    } else {
      files.push(input);
    }
  }
  return { files, absent };
}

function parseXmlFile(file) {
  const xml = readFileSync(file, 'utf8');
  const rows = [];
  for (const match of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const tag = match[1], body = match[3] || '', name = attribute(tag, 'name'), suite = attribute(tag, 'classname');
    const failure = body.match(/<(failure|error)\b([^>]*)>/), skipped = body.match(/<skipped\b([^>]*)\/?>(?:([\s\S]*?)<\/skipped>)?/);
    // CTest marks tests it did not run with status="notrun" or "disabled" instead of a child element.
    const status = attribute(tag, 'status');
    const outcome = failure || status === 'fail' ? 'failed' : skipped || status === 'notrun' || status === 'disabled' ? 'skipped' : 'passed';
    const reason = failure ? attribute(failure[2], 'message') || attribute(failure[2], 'type') : skipped ? attribute(skipped[1], 'message') || decode(skipped[2] || '').trim() : status === 'notrun' || status === 'disabled' ? status : '';
    rows.push({ file: basename(file), fullPath: file, suite, name, fullName: [suite, name].filter(Boolean).join(' › '), outcome, reason: reason.replace(/\s+/g, ' ').slice(0, 300) });
  }
  return { xml, rows };
}

const args = process.argv.slice(2);
let validate = false;
const requireXml = [];
const requireCases = [];
const requireSuites = [];
const requireBrowserResults = [];
const positional = [];

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--validate') { validate = true; continue; }
  if (arg === '--require-xml' && i + 1 < args.length) { requireXml.push(args[++i]); continue; }
  if (arg === '--require-case' && i + 1 < args.length) { requireCases.push(args[++i]); continue; }
  if (arg === '--require-suite' && i + 1 < args.length) { requireSuites.push(args[++i]); continue; }
  if (arg === '--require-browser-result' && i + 1 < args.length) { requireBrowserResults.push(args[++i]); continue; }
  positional.push(arg);
}

const allInputs = [...new Set([...positional, ...requireXml])];
const { files } = collectXmlFiles(allInputs);
const rows = [];
const fileRows = new Map();
for (const file of files) {
  const parsed = parseXmlFile(file);
  fileRows.set(file, parsed);
  rows.push(...parsed.rows);
}

if (!validate) {
  const count = outcome => rows.filter(row => row.outcome === outcome).length;
  const cell = text => text.replace(/\|/g, '\\|');
  const lines = [`### Test report`, '', `${rows.length} tests from ${files.length} report file${files.length === 1 ? '' : 's'}: ${count('passed')} passed, ${count('failed')} failed, ${count('skipped')} skipped.`, ''];
  for (const [outcome, heading] of [['failed', 'Failures'], ['skipped', 'Skipped, with reasons']]) {
    const selected = rows.filter(row => row.outcome === outcome);
    if (!selected.length) continue;
    lines.push(`#### ${heading}`, '', '| Report | Test | Reason |', '| --- | --- | --- |');
    for (const row of selected) lines.push(`| ${cell(row.file)} | ${cell(row.fullName)} | ${cell(row.reason || 'no reason given')} |`);
    lines.push('');
  }
  if (!files.length) lines.push('No report files were produced; the step that writes them did not run or failed before writing.');
  console.log(lines.join('\n'));
  process.exit(0);
}

// Validation mode: distinguish ABSENT, EMPTY, SKIPPED, and FAILED evidence explicitly.
const problems = [];

for (const requiredPath of requireXml) {
  const { files: matched, absent } = collectXmlFiles([requiredPath]);
  if (absent.length > 0) {
    problems.push(`ABSENT: required JUnit XML path does not exist: ${requiredPath}`);
    continue;
  }
  if (matched.length === 0) {
    problems.push(`ABSENT: no JUnit XML files found under ${requiredPath}`);
    continue;
  }
  let count = 0;
  for (const file of matched) count += (fileRows.get(file)?.rows.length ?? 0);
  if (count === 0) {
    problems.push(`EMPTY: JUnit XML report(s) under ${requiredPath} contained 0 test cases`);
  }
}

if (requireXml.length === 0 && (requireCases.length > 0 || requireSuites.length > 0)) {
  if (files.length === 0) problems.push('ABSENT: no JUnit XML files supplied for required-case validation');
  else if (rows.length === 0) problems.push('EMPTY: supplied JUnit XML files contained 0 test cases');
}

for (const wanted of requireCases) {
  const matched = rows.filter(row => row.name === wanted || row.fullName === wanted || row.name.includes(wanted) || row.fullName.includes(wanted));
  if (matched.length === 0) {
    problems.push(`ABSENT: required test case not found in JUnit reports: ${wanted}`);
    continue;
  }
  const failed = matched.filter(row => row.outcome === 'failed');
  const skipped = matched.filter(row => row.outcome === 'skipped');
  if (failed.length > 0) {
    problems.push(`FAILED: required test case failed: ${wanted} (${failed.map(r => r.reason || 'failed').join('; ')})`);
  }
  if (skipped.length > 0) {
    problems.push(`SKIPPED: required test case was skipped: ${wanted} (${skipped.map(r => r.reason || 'no reason given').join('; ')})`);
  }
}

for (const wantedSuite of requireSuites) {
  const matched = rows.filter(row => row.suite === wantedSuite || row.suite.includes(wantedSuite) || row.file === wantedSuite || row.file.includes(wantedSuite));
  if (matched.length === 0) {
    problems.push(`ABSENT: required test suite not found in JUnit reports: ${wantedSuite}`);
    continue;
  }
  const failed = matched.filter(row => row.outcome === 'failed');
  const skipped = matched.filter(row => row.outcome === 'skipped');
  if (failed.length > 0) {
    problems.push(`FAILED: required test suite has failing cases (${wantedSuite}): ${failed.map(r => `${r.name}: ${r.reason || 'failed'}`).join('; ')}`);
  }
  if (skipped.length > 0) {
    problems.push(`SKIPPED: required test suite has skipped cases (${wantedSuite}): ${skipped.map(r => `${r.name}: ${r.reason || 'no reason given'}`).join('; ')}`);
  }
}

for (const browserPath of requireBrowserResults) {
  if (!existsSync(browserPath)) {
    problems.push(`ABSENT: browser companion evidence file does not exist: ${browserPath}`);
    continue;
  }
  const content = readFileSync(browserPath, 'utf8').trim();
  if (!content) {
    problems.push(`EMPTY: browser companion evidence file is empty: ${browserPath}`);
    continue;
  }
  if (/^SKIPPED:/m.test(content)) {
    const line = content.split(/\r?\n/).find(l => /^SKIPPED:/.test(l)) || 'SKIPPED';
    problems.push(`SKIPPED: browser companion check skipped (${line})`);
    continue;
  }
  if (/^FAILED:/m.test(content) || !/^PASSED:/m.test(content)) {
    problems.push(`FAILED: browser companion evidence lacks positive PASSED result (${browserPath})`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}

console.log(`VALIDATED: ${rows.length} XML test cases across ${files.length} report(s), ${requireCases.length} required case(s), ${requireSuites.length} required suite(s), ${requireBrowserResults.length} browser evidence file(s).`);
