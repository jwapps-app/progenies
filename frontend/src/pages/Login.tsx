import { FormEvent, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../store/auth";
import type { RegistrationStatus } from "../types";
import { APP_NAME, APP_TAGLINE } from "../branding";
import ThemeToggle from "../components/ui/ThemeToggle";

export default function LoginPage() {
  const navigate = useNavigate();
  const { login, register, restore, signOutPending, loading, error } = useAuth();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  // Open registration exists only to create the FIRST (administrator) account;
  // after that the register tab is hidden and accounts come from the admin.
  const [setup, setSetup] = useState<RegistrationStatus | null>(null);
  const registrationOpen = setup?.open ?? false;
  const [setupToken, setSetupToken] = useState("");

  useEffect(() => {
    api
      .registration()
      .then((status) => {
        setSetup(status);
        if (status.open) setMode("register");
      })
      .catch(() => setSetup(null));
  }, []);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setNotice(null);
    if (mode === "register") {
      const ok = await register(username, password, setupToken.trim());
      if (ok) {
        setNotice("Administrator account created — please sign in.");
        setMode("login");
        setSetup(null);
      }
      return;
    }
    const ok = await login(username, password);
    if (ok) navigate("/");
  }

  return (
    <div className="chart-canvas relative flex min-h-full items-center justify-center px-4">
      <div className="absolute right-4 top-4">
        <ThemeToggle />
      </div>
      <div className="w-full max-w-sm rounded-2xl bg-white p-8 shadow-lg dark:bg-slate-800">
        <div className="mb-6 text-center">
          <img src="/favicon.svg" width="46" height="46" className="mx-auto mb-3" alt="" />
          <h1 className="heritage-title text-4xl">{APP_NAME}</h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-slate-400">{APP_TAGLINE}</p>
        </div>

        {registrationOpen ? (
          <div className="mb-6 flex rounded-lg bg-gray-100 p-1 text-sm font-medium dark:bg-slate-700">
            {(["login", "register"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={`flex-1 rounded-md py-2 capitalize transition ${
                  mode === m
                    ? "bg-white text-brand shadow dark:bg-slate-900 dark:text-brand-soft"
                    : "text-gray-500 dark:text-slate-400"
                }`}
              >
                {m === "login" ? "Sign in" : "Set up admin"}
              </button>
            ))}
          </div>
        ) : null}
        {registrationOpen && mode === "register" && (
          <p className="mb-4 text-center text-sm text-gray-500 dark:text-slate-400">
            No accounts exist yet — create the administrator account.
          </p>
        )}
        {setup?.needs_configuration && (
          <p className="mb-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
            No accounts exist yet. To create the administrator account, set{" "}
            <code>BOOTSTRAP_TOKEN</code> on the server, restart it and reload this page.
          </p>
        )}
        {signOutPending && (
          <div
            role="alert"
            className="mb-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950/40 dark:text-amber-300"
          >
            Sign-out isn't finished: the server couldn't be reached, so the session is still open
            there. It will be closed the next time this page can connect.{" "}
            <button type="button" onClick={() => void restore()} className="font-medium underline">
              Try now
            </button>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-slate-200">Username</label>
            <input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
              minLength={3}
              autoComplete="username"
              className="w-full rounded-lg border border-gray-300 px-3 py-2 focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100"
            />
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-slate-200">Password</label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={8}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100"
            />
          </div>

          {mode === "register" && setup?.token_required && (
            <div>
              <label
                htmlFor="setup-token"
                className="mb-1 block text-sm font-medium text-gray-700 dark:text-slate-200"
              >
                Setup token
              </label>
              <input
                id="setup-token"
                type="password"
                value={setupToken}
                onChange={(e) => setSetupToken(e.target.value)}
                required
                autoComplete="off"
                className="w-full rounded-lg border border-gray-300 px-3 py-2 focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100"
              />
              <p className="mt-1 text-xs text-gray-500 dark:text-slate-400">
                The <code>BOOTSTRAP_TOKEN</code> set on the server.
              </p>
            </div>
          )}

          {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
          {notice && <p className="text-sm text-green-700 dark:text-green-400">{notice}</p>}

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg bg-brand py-2.5 font-medium text-white transition hover:bg-brand-light disabled:opacity-50"
          >
            {loading ? "Please wait…" : mode === "login" ? "Sign in" : "Create admin account"}
          </button>
        </form>
      </div>
    </div>
  );
}
