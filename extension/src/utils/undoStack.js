/**
 * Undo stack for Monarch sync batches.
 * Manual Apply and background auto-sync each push their own entry, so one never
 * overwrites the other. Undo always reverts the most recent entry.
 * Entries older than 24 hours are dropped.
 */

const STACK_KEY = "sync_backup_stack";
const LEGACY_KEY = "last_sync_backup";
const MAX_ENTRIES = 5;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function storage() {
  const api = globalThis.browser || globalThis.chrome;
  return api?.storage?.local || null;
}

function isFresh(entry) {
  return entry && Array.isArray(entry.items) && entry.items.length > 0 && Date.now() - Number(entry.timestamp || 0) < MAX_AGE_MS;
}

/**
 * Read the undo stack (oldest first), migrating the legacy single `last_sync_backup` entry.
 */
export async function readUndoStack() {
  const store = storage();
  if (!store) return [];
  const data = await store.get([STACK_KEY, LEGACY_KEY]);
  let stack = Array.isArray(data?.[STACK_KEY]) ? data[STACK_KEY] : [];
  if (data?.[LEGACY_KEY]) {
    stack = [...stack, { source: "manual", ...data[LEGACY_KEY] }];
    await store.set({ [STACK_KEY]: stack.filter(isFresh).slice(-MAX_ENTRIES) });
    await store.remove?.(LEGACY_KEY);
  }
  return stack.filter(isFresh);
}

/**
 * Push a new sync batch onto the undo stack.
 * @param {{source: "manual"|"auto", items: Array}} entry
 */
export async function pushUndoEntry({ source = "manual", items = [] } = {}) {
  const store = storage();
  if (!store || !Array.isArray(items) || items.length === 0) return;
  const stack = await readUndoStack();
  stack.push({ source, timestamp: Date.now(), items });
  await store.set({ [STACK_KEY]: stack.slice(-MAX_ENTRIES) });
}

/**
 * Return the most recent undo entry without removing it.
 */
export async function peekUndoEntry() {
  const stack = await readUndoStack();
  return stack.length > 0 ? stack[stack.length - 1] : null;
}

/**
 * Remove the most recent undo entry (call after it has been fully reverted).
 */
export async function popUndoEntry() {
  const store = storage();
  if (!store) return null;
  const stack = await readUndoStack();
  const top = stack.pop() || null;
  await store.set({ [STACK_KEY]: stack });
  return top;
}

/**
 * Replace the items in the most recent undo entry (e.g. keeping only failed items on partial undo).
 * If `items` is empty, pops the top entry.
 */
export async function replaceTopUndoEntry(items = []) {
  const store = storage();
  if (!store) return;
  const stack = await readUndoStack();
  if (stack.length === 0) return;
  if (!Array.isArray(items) || items.length === 0) {
    stack.pop();
  } else {
    stack[stack.length - 1] = { ...stack[stack.length - 1], items };
  }
  await store.set({ [STACK_KEY]: stack });
}
