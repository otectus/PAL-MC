import type { Core } from './core.ts';
import type { OllamaTool } from './ollama.ts';

export const computerToolName = 'pal_reviewed_computer';
export const computerTool: OllamaTool = {
  type: 'function',
  function: {
    name: computerToolName,
    description: 'Perform a reviewed action on the selected display',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
};
export const frameResult = Symbol('reviewed display frame');

/** Desktop remote screen streaming is pruned in PAL for Minecraft. */
export class ProviderComputer {
  core: Core;
  constructor(core: Core) { this.core = core; }
  stop(_id: string) {}
  async run(_id: string, _raw: unknown, _signal: AbortSignal): Promise<never> {
    throw new Error('Reviewed desktop screen streaming is not included in PAL for Minecraft.');
  }
}
