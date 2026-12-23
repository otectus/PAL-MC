import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const format=vm.createContext({});
vm.runInContext(readFileSync(new URL('../qml/Formatting.js',import.meta.url),'utf8'),format);

test('simple math preserves source in Markdown code and unsupported expressions',()=>{
  const source='Area $x^2$ and `$x^2$`\n```sh\necho "$x^2$"\n```\n$\\unsupported{x}$';
  assert.equal(format.render(source,{}),source.replace('$x^2$','x²'));
  assert.equal(format.render(source,{0:'echo "$x^2$"'}),'Area x² and `$x^2$`\n```sh\n…\n```\n$\\unsupported{x}$');
});

test('code filenames, diff totals and flowcharts are derived from content',()=>{
  assert.equal(format.filename('java file=src/main/Example.java','java'),'Example.java');
  assert.equal(format.counts('--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n+more'),'+2  −1');
  assert.equal(format.diagram('flowchart LR\nA[Build] --> B[Test]\nA --> C[Lint]').edges.length,2);
  assert.equal(format.diagram('flowchart LR\nA --> B --> A'),null);
});
