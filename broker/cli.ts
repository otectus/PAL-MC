import { request } from './client.ts';
const command = process.argv[2] || 'state';
try {
  const method = command === 'toggle' ? 'ui.toggle' : command === 'show' ? 'ui.expand' : command;
  const value = await request(method, {});
  if (command === 'state' || command.startsWith('mc.')) console.log(JSON.stringify(value, null, 2));
} catch (e: any) { console.error(e.message); process.exitCode = 1; }
