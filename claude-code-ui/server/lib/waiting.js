/*
 * What is waiting on the user: questions and permission prompts, in every chat.
 *
 * Both maps live here, apart from the modules that fill them, because the phone
 * notification is about both. Each used to clear it on its own, and answering a
 * question took the notification down while a permission prompt still waited.
 */
import { clearAttention } from './notify.js';

export const pendingDialogs = new Map();       // id → { payload, resolve, sessionId }
export const pendingPermissions = new Map();   // id → { toolName, req, resolve, sessionId, guarded }

/** Take the phone notification down once nothing at all is waiting. */
export function clearIfSettled() {
  if (!pendingPermissions.size && !pendingDialogs.size) clearAttention();
}
