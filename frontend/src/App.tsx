import { useEffect, useState } from "react";
import { Navigate, Route, Routes, useParams } from "react-router-dom";
import { useAuth } from "./store/auth";
import LoginPage from "./pages/Login";
import PublicTreePage from "./pages/PublicTree";
import TreesPage from "./pages/Trees";
import TreeViewPage from "./pages/TreeView";

/** Thin amber strip while the device is offline. Cached trees still display
 * (the service worker serves recent GET responses); edits would fail, so say
 * so up front instead of letting saves error mysteriously. */
function OfflineBanner() {
  const isAuthenticated = useAuth((s) => s.isAuthenticated);
  const [offline, setOffline] = useState(!navigator.onLine);
  useEffect(() => {
    const on = () => setOffline(false);
    const off = () => setOffline(true);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  if (!offline) return null;
  return (
    <div className="bg-amber-100 px-4 py-1.5 text-center text-xs font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
      {isAuthenticated
        ? "Offline — showing saved data; changes can't be saved until you're back online."
        : "Offline — you need a connection to sign in or open a tree."}
    </div>
  );
}

function RequireAuth({ children }: { children: JSX.Element }) {
  const isAuthenticated = useAuth((s) => s.isAuthenticated);
  const bootstrapping = useAuth((s) => s.bootstrapping);
  const unreachable = useAuth((s) => s.unreachable);
  const restore = useAuth((s) => s.restore);
  // While restoring a session on first load, don't bounce to /login yet.
  if (bootstrapping) {
    return (
      <div className="flex min-h-full items-center justify-center text-gray-400 dark:text-slate-500">
        Loading…
      </div>
    );
  }
  // Nobody has said this session is over, so don't ask for the password again.
  if (!isAuthenticated && unreachable) {
    return (
      <div className="flex min-h-full flex-col items-center justify-center gap-3 px-4 text-center text-gray-500 dark:text-slate-400">
        <p>Can't reach the server, so your session couldn't be opened.</p>
        <button
          onClick={() => void restore()}
          className="rounded-lg bg-brand px-4 py-2 text-sm font-medium text-white hover:bg-brand-light"
        >
          Try again
        </button>
      </div>
    );
  }
  if (!isAuthenticated) return <Navigate to="/login" replace />;
  return children;
}

/** Share links handed out before the token moved into the URL fragment
 * (/share/<token>). Bounce straight to the fragment form, replacing the
 * history entry so the token drops out of the address bar and history — and
 * do it before anything else renders, so no request ever goes out with the
 * path form. */
function LegacyShareRedirect() {
  const { token } = useParams<{ token: string }>();
  return <Navigate to={{ pathname: "/share", hash: token ? `#${token}` : "" }} replace />;
}

export default function App() {
  return (
    <div className="flex h-full flex-col">
      <OfflineBanner />
      <div className="min-h-0 flex-1">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
      {/* Public share link — no account required; the token is the credential.
          It lives in the URL FRAGMENT (/share#token), which browsers never send
          to a server, so it stays out of every access log. */}
      <Route path="/share" element={<PublicTreePage />} />
      <Route path="/share/:token" element={<LegacyShareRedirect />} />
      <Route
        path="/"
        element={
          <RequireAuth>
            <TreesPage />
          </RequireAuth>
        }
      />
      <Route
        path="/trees/:treeId"
        element={
          <RequireAuth>
            <TreeViewPage />
          </RequireAuth>
        }
      />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </div>
    </div>
  );
}
