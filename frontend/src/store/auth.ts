import { create } from "zustand";
import { api, restoreSession, setAccessToken } from "../api/client";
import { clearOfflineData } from "../utils/offlineData";
import { storage } from "../utils/storage";

// Set from the moment the user signs out until the server confirms it. The
// session cookie can't be removed from here, so until then it would sign them
// straight back in on the next visit.
const PENDING_LOGOUT_KEY = "logout_pending";

interface AuthState {
  username: string | null;
  isAuthenticated: boolean;
  // True while we're attempting to restore a session on first load — the router
  // waits for this so a page refresh doesn't flash the login screen / log out.
  bootstrapping: boolean;
  // The session couldn't be checked because the server wasn't reachable. Not
  // the same as signed out: the next attempt may well succeed.
  unreachable: boolean;
  // The user signed out but the server hasn't been told yet.
  signOutPending: boolean;
  loading: boolean;
  error: string | null;
  restore: () => Promise<void>;
  login: (username: string, password: string) => Promise<boolean>;
  register: (username: string, password: string, setupToken: string) => Promise<boolean>;
  logout: () => Promise<void>;
  clearSession: () => void;
}

const SIGNED_OUT = { username: null, isAuthenticated: false } as const;

export const useAuth = create<AuthState>((set) => {
  /** Tell the server about a sign-out it hasn't confirmed. */
  async function finishLogout(): Promise<void> {
    try {
      await api.logout();
      storage.remove(PENDING_LOGOUT_KEY);
    } catch {
      /* still pending */
    }
    set({ signOutPending: storage.get(PENDING_LOGOUT_KEY) !== null });
  }

  function endSession(): void {
    setAccessToken(null);
    void clearOfflineData();
    set(SIGNED_OUT);
  }

  return {
    ...SIGNED_OUT,
    bootstrapping: true,
    unreachable: false,
    signOutPending: false,
    loading: false,
    error: null,

    restore: async () => {
      if (storage.get(PENDING_LOGOUT_KEY) !== null) {
        endSession();
        await finishLogout();
        set({ bootstrapping: false, unreachable: false });
        return;
      }
      const session = await restoreSession();
      if (session === "unreachable") {
        set({ bootstrapping: false, unreachable: true });
        return;
      }
      if (session === "signed-out") endSession();
      else set({ username: session.username, isAuthenticated: true });
      set({ bootstrapping: false, unreachable: false });
    },

    login: async (username, password) => {
      set({ loading: true, error: null });
      try {
        if (storage.get(PENDING_LOGOUT_KEY) !== null) await finishLogout();
        const session = await api.login(username, password);
        await clearOfflineData();
        setAccessToken(session.access_token);
        // Signing in replaced the cookie, so there is nothing left to revoke.
        storage.remove(PENDING_LOGOUT_KEY);
        set({
          username: session.username,
          isAuthenticated: true,
          unreachable: false,
          signOutPending: false,
          loading: false,
        });
        return true;
      } catch (err) {
        set({ loading: false, error: err instanceof Error ? err.message : "Login failed" });
        return false;
      }
    },

    register: async (username, password, setupToken) => {
      set({ loading: true, error: null });
      try {
        await api.register(username, password, setupToken);
        set({ loading: false });
        return true;
      } catch (err) {
        set({ loading: false, error: err instanceof Error ? err.message : "Registration failed" });
        return false;
      }
    },

    logout: async () => {
      storage.set(PENDING_LOGOUT_KEY, "1");
      endSession();
      await finishLogout();
    },

    clearSession: endSession,
  };
});

/** Pick up whatever couldn't be settled while the server was out of reach. */
export function retryWhenOnline(): void {
  window.addEventListener("online", () => {
    const { unreachable, signOutPending, restore } = useAuth.getState();
    if (unreachable || signOutPending) void restore();
  });
}
