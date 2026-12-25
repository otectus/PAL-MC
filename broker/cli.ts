/**
 * What the `pal-mc` launcher and scripts ask of a running PAL without arguments: `state`, `toggle`, `show`, `ui.quit`
 * and other parameterless requests. It passes no arguments on, so it refuses them instead of dropping them.
 * Minecraft checks have their own command, `pal-mc mc` (minecraft/cli.ts); only its two plain reads work here.
 */
import { request } from './client.ts';
const [command = 'state', ...extra] = process.argv.slice(2);
try {
  if (extra.length) throw new Error(`${command} takes no arguments here${command.startsWith('mc') ? '; use “pal-mc mc” for Minecraft checks' : ''}`);
  if (command.startsWith('mc.') && !['mc.status', 'mc.catalog'].includes(command)) throw new Error('Use “pal-mc mc” for Minecraft checks; it only reads');
  const method = command === 'toggle' ? 'ui.toggle' : command === 'show' ? 'ui.expand' : command;
  const value = await request(method, {});
  if (command === 'state' || command.startsWith('mc.')) console.log(JSON.stringify(value, null, 2));
} catch (e: any) { console.error(e.message); process.exitCode = 1; }
