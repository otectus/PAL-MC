import type { Approval, Provider, Settings } from './types.ts';

/**
 * Workbench approval kinds. The older CLI and computer bypasses never answer them: each Workbench family
 * has its own bounded grant (an edit grant, an image budget, an execution grant), and a change set,
 * an image job, a run or an export that is not covered by one waits for the user.
 */
export const workbenchApprovalKinds = ['changeset', 'media-job', 'execution', 'export', 'vision'] as const;
/**
 * Workbench families are not desktop categories: settings.categories never holds them and no bypass
 * covers them. They are namespaced because the desktop's own `files` category (opening a file with its
 * application) is unrelated and keeps its existing behavior.
 */
export const workbenchCategories = ['workbench.files', 'workbench.images', 'workbench.analysis'] as const;

export function bypassCategory(settings: Settings, category: string): boolean {
  // An explicit mapping: the computer bypass covers desktop categories only, never a Workbench family.
  if ((workbenchCategories as readonly string[]).includes(category)) return false;
  return category === 'scripts' || category === 'providers' ? settings.bypassCliPermissions : settings.bypassComputerPermissions;
}
export function categoryEnabled(settings: Settings, category: string): boolean {
  if ((workbenchCategories as readonly string[]).includes(category)) return false;
  return !settings.paused && (bypassCategory(settings, category) || (settings.profile !== 'manual' && settings.categories.includes(category)));
}
const reviewedKinds = ['file', 'extension', 'custom-tool', 'changeset', 'media-job', 'execution', 'account'];
/**
 * Whether everything an approval would release can be read in it. A request that says it is incomplete can never be
 * allowed, whatever its kind and wherever the answer comes from; some kinds must say that they are complete.
 */
export function reviewComplete(approval: Pick<Approval, 'kind' | 'fields'>): boolean {
  const stated = approval.fields?.reviewComplete;
  return stated === true || stated === undefined && !reviewedKinds.includes(approval.kind);
}
/** Text for an approval, with characters that hide or reorder other characters written out. */
export function reviewable(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb]|[\u{e0000}-\u{e007f}]/gu, char => `⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`);
}
export function autoApprove(settings: Settings, approval: Pick<Approval, 'kind' | 'choices' | 'fields'>): boolean {
  if (settings.paused || !approval.choices.includes('allow') || !reviewComplete(approval)) return false;
  // Consent to something unusual about one request, such as extra variables, is always asked for.
  if (approval.fields?.explicit === true) return false;
  if ((workbenchApprovalKinds as readonly string[]).includes(approval.kind)) return false;
  if (['provider', 'permissions', 'cli'].includes(approval.kind)) return settings.bypassCliPermissions;
  if (['desktop', 'image'].includes(approval.kind)) return settings.bypassComputerPermissions;
  return false; // Questions and unknown protocols require an actual response.
}
export function cliBypassArgs(provider: Provider): string[] {
  return provider === 'codex' ? ['--dangerously-bypass-approvals-and-sandbox']
    : provider === 'claude' ? ['--dangerously-skip-permissions', '--settings', JSON.stringify({ sandbox: { enabled: false } })]
    : provider === 'antigravity' ? ['--dangerously-skip-permissions'] : [];
}
