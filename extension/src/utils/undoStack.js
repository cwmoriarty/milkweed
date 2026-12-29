/**
 * Undo stack for Monarch sync batches.
 * Manual Apply and background auto-sync each push their own entry, so one never
 * overwrites the other. Undo always reverts the most recent entry.
 * Entries older than 24 hours are dropped.
 */

const STACK_KEY = "sync_backup_stack";
const LEGACY_KEY = "last_sync_backup";
const MAX_ENTRIES = 10;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_STACK_BYTES = 1_500_000;

function fitStackWithinBudget(stack) {
  const trimmed = stack.filter(isFresh).slice(-MAX_ENTRIES);
  while (trimmed.length > 1) {
    try {
      if (JSON.stringify(trimmed).length <= MAX_STACK_BYTES) break;
    } catch (_) {
      break;
    }
    trimmed.shift();
  }
  return trimmed;
}

function storage() {
  const api = globalThis.browser || globalThis.chrome;
  return api?.storage?.local || null;
}

function isFresh(entry) {
  return entry && Array.isArray(entry.items) && entry.items.length > 0 && Date.now() - Number(entry.timestamp || 0) < MAX_AGE_MS;
}

let undoWriteChain = Promise.resolve();

function enqueueWrite(task) {
  const next = undoWriteChain.then(task, task);
  undoWriteChain = next.catch(() => {});
  return next;
}

function makeEntryId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function ensureEntryId(entry) {
  if (!entry || typeof entry !== "object") return entry;
  return entry.id ? entry : { id: makeEntryId(), ...entry };
}

async function readUndoStackUnsafe() {
  const store = storage();
  if (!store) return [];
  const data = await store.get([STACK_KEY, LEGACY_KEY]);
  let stack = Array.isArray(data?.[STACK_KEY]) ? data[STACK_KEY].map(ensureEntryId) : [];
  if (data?.[LEGACY_KEY]) {
    stack = [...stack, ensureEntryId({ source: "manual", ...data[LEGACY_KEY] })];
    const fitted = fitStackWithinBudget(stack);
    await store.set({ [STACK_KEY]: fitted });
    await store.remove?.(LEGACY_KEY);
    return fitted;
  }
  return stack.filter(isFresh);
}

/**
 * Read the undo stack (oldest first), migrating the legacy single `last_sync_backup` entry.
 */
export function readUndoStack() {
  return enqueueWrite(() => readUndoStackUnsafe());
}

/**
 * Push a new sync batch onto the undo stack.
 * @param {{source: "manual"|"auto", items: Array}} entry
 */
export function pushUndoEntry({ source = "manual", items = [] } = {}) {
  return enqueueWrite(async () => {
    const store = storage();
    if (!store || !Array.isArray(items) || items.length === 0) return null;
    const stack = await readUndoStackUnsafe();
    const entry = { id: makeEntryId(), source, timestamp: Date.now(), items };
    stack.push(entry);
    await store.set({ [STACK_KEY]: fitStackWithinBudget(stack) });
    return entry;
  });
}

/**
 * Incrementally append/merge an item into an existing undo batch (or create one)
 * so an MV3 service worker kill mid-batch never loses undo snapshots.
 */
export function upsertUndoBatchItem({ entryId = null, source = "manual", item } = {}) {
  return enqueueWrite(async () => {
    const store = storage();
    if (!store || !item || !item.transactionId) return null;
    const stack = await readUndoStackUnsafe();
    let idx = entryId ? stack.findIndex(e => e.id === entryId) : -1;
    let entry;
    if (idx >= 0) {
      entry = stack[idx];
      const existingIdx = entry.items.findIndex(it => it?.transactionId === item.transactionId);
      const nextItems = [...entry.items];
      if (existingIdx >= 0) {
        nextItems[existingIdx] = { ...nextItems[existingIdx], ...item };
      } else {
        nextItems.push(item);
      }
      entry = { ...entry, timestamp: Date.now(), items: nextItems };
      stack[idx] = entry;
    } else {
      entry = { id: entryId || makeEntryId(), source, timestamp: Date.now(), items: [item] };
      stack.push(entry);
    }
    await store.set({ [STACK_KEY]: fitStackWithinBudget(stack) });
    return entry;
  });
}

/**
 * Return the most recent undo entry without removing it.
 */
export async function peekUndoEntry() {
  const stack = await readUndoStack();
  return stack.length > 0 ? stack[stack.length - 1] : null;
}

/**
 * Remove an undo entry by ID (or the most recent entry if entryId is omitted).
 */
export function popUndoEntry(entryId = null) {
  return enqueueWrite(async () => {
    const store = storage();
    if (!store) return null;
    const stack = await readUndoStackUnsafe();
    if (stack.length === 0) return null;
    let idx = stack.length - 1;
    if (entryId) {
      idx = stack.findIndex(e => e.id === entryId);
      if (idx === -1) return null;
    }
    const [removed] = stack.splice(idx, 1);
    await store.set({ [STACK_KEY]: stack });
    return removed || null;
  });
}

/**
 * Replace the items in an undo entry by ID (or the top entry if entryId is omitted).
 * If `items` is empty, removes that entry.
 */
export function replaceTopUndoEntry(items = [], entryId = null) {
  return enqueueWrite(async () => {
    const store = storage();
    if (!store) return;
    const stack = await readUndoStackUnsafe();
    if (stack.length === 0) return;
    let idx = stack.length - 1;
    if (entryId) {
      idx = stack.findIndex(e => e.id === entryId);
      if (idx === -1) return;
    }
    if (!Array.isArray(items) || items.length === 0) {
      stack.splice(idx, 1);
    } else {
      stack[idx] = { ...stack[idx], items };
    }
    await store.set({ [STACK_KEY]: fitStackWithinBudget(stack) });
  });
}
