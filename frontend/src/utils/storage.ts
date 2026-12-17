/** localStorage that can't stop the app. Reading or writing it throws when the
 * browser blocks site data (or is full); then values live in memory instead,
 * so they last until the page is closed. */
const memory = new Map<string, string>();

export const storage = {
  get(key: string): string | null {
    try {
      const saved = localStorage.getItem(key);
      if (saved !== null) return saved;
    } catch {
      /* blocked */
    }
    return memory.get(key) ?? null;
  },
  set(key: string, value: string): void {
    try {
      localStorage.setItem(key, value);
      memory.delete(key);
    } catch {
      memory.set(key, value);
    }
  },
  remove(key: string): void {
    memory.delete(key);
    try {
      localStorage.removeItem(key);
    } catch {
      /* blocked */
    }
  },
};
