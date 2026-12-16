/** Even reading window.localStorage can throw when a browser denies storage. */
export function browserStorage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

export function readLocal(key: string): string | null {
  try { return browserStorage()?.getItem(key) ?? null; } catch { return null; }
}

/** Preferences are optional. A full store must not interrupt a change in the current tab. */
export function savePreference(key: string, value: string): void {
  try { browserStorage()?.setItem(key, value); } catch { /* retain the in-memory choice */ }
}

export function removeLocal(key: string): boolean {
  try {
    const storage = browserStorage();
    if (!storage) return false;
    storage.removeItem(key);
    return true;
  } catch { return false; }
}
