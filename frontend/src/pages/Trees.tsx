import { FormEvent, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { useAuth } from "../store/auth";
import type { DirectoryUser, Share, Tree, UserInfo } from "../types";
import Modal from "../components/ui/Modal";
import { AppBar, Icon, Popover } from "../components/ui/Heritage";
import { storage } from "../utils/storage";
import { coverFor, covers, filterTrees } from "../utils/gallery";

export default function TreesPage() {
  const [trees, setTrees] = useState<Tree[]>([]);
  // Admin user management (only shown when the signed-in account is an admin).
  const [isAdmin, setIsAdmin] = useState(false);
  const [showUsers, setShowUsers] = useState(false);
  // The tree whose sharing dialog is open (owner only), or null.
  const [sharingTree, setSharingTree] = useState<Tree | null>(null);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [newTree, setNewTree] = useState(false);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("all");
  const [list, setList] = useState(() => storage.get("progenies.gallery") === "list");
  const [coverTree, setCoverTree] = useState<Tree | null>(null);
  const visible = filterTrees(trees, query, scope);
  const coverKey = (id: string) => "progenies.cover." + id;
  const cover = (id: string) => coverFor(id, storage.get(coverKey(id)));

  async function refresh() {
    setLoading(true);
    try {
      setTrees(await api.listTrees());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load trees");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    api
      .me()
      .then((u) => setIsAdmin(u.is_admin))
      .catch(() => setIsAdmin(false));
  }, []);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const tree = await api.createTree(name.trim(), description.trim() || undefined);
      setName("");
      setDescription("");
      setTrees((t) => [tree, ...t]);
      setNewTree(false);
      setScope("all");
      setQuery("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create tree");
    } finally {
      setCreating(false);
    }
  }

  async function handleDelete(tree: Tree) {
    if (!confirm(`Delete "${tree.name}"? This cannot be undone.`)) return;
    setError(null);
    try {
      await api.deleteTree(tree.id);
      storage.remove(coverKey(tree.id));
      setTrees((t) => t.filter((x) => x.id !== tree.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete tree");
    }
  }

  return (
    <>
      <AppBar onUsers={isAdmin ? () => setShowUsers(true) : undefined} />
      <main className="gallery">
        <div className="gallery-title">
          <h1>Your family trees</h1>
          <button className="primary" onClick={() => { setError(null); setNewTree(true); }}>+ New tree</button>
        </div>
        {trees.length > 0 && (
          <div className="gallery-tools">
            <label className="search-box"><Icon name="search" />
              <input type="search" aria-label="Search trees" placeholder="Search trees"
                value={query} onChange={e => setQuery(e.target.value)} />
            </label>
            <select aria-label="Filter trees" className="field" value={scope} onChange={e => setScope(e.target.value)}>
              <option value="all">All trees</option>
              <option value="mine">My trees</option>
              <option value="shared">Shared with me</option>
            </select>
            <div className="switch ml-auto">
              {(["grid", "list"] as const).map(mode => (
                <button key={mode} aria-label={mode + " view"} title={mode + " view"}
                  aria-pressed={list === (mode === "list")}
                  onClick={() => { storage.set("progenies.gallery", mode); setList(mode === "list"); }}>
                  <Icon name={mode} />
                </button>
              ))}
            </div>
          </div>
        )}
        {error && !newTree && <p role="alert" className="mb-4 text-red-600 dark:text-red-300">{error}</p>}
        {loading ? <p>Loading…</p> : !trees.length ? (
          <div className="empty-library">
            <div className="landscape scene-0" />
            <h2>Start your first family tree</h2>
            <p>Choose New tree to begin with a person or import a GEDCOM file.</p>
          </div>
        ) : !visible.length ? (
          <p>No matching trees. <button className="underline" onClick={() => { setScope("all"); setQuery(""); }}>Clear filters</button></p>
        ) : (
          <ul className={list ? "tree-list" : "tree-grid"}>
            {visible.map(tree => {
              const art = cover(tree.id);
              return (
                <li key={tree.id} className="tree-tile">
                  {list ? <div className={'botanical scene-' + art}><Icon name={(["leaf", "sprig", "palm", "willow"] as const)[art]} /></div>
                    : <div className={'landscape scene-' + art} />}
                  <div className="tile-info">
                    <h2><Link to={'/trees/' + tree.id}>{tree.name}</Link></h2>
                    {tree.description && <p>{tree.description}</p>}
                    {tree.role !== "owner" && <p className="mt-2"><span className="role-label">{tree.role === "viewer" ? "View only" : "Can edit"}</span> Shared by {tree.owner_username}</p>}
                  </div>
                  <div className="tile-actions">
                    {tree.role === "owner" && <button className="share" aria-label={'Share ' + tree.name} onClick={() => setSharingTree(tree)}>
                      <Icon name="share" /><span className="hidden sm:block">Share</span>
                    </button>}
                    <Popover label={'Options for ' + tree.name} trigger="•••">
                      <button onClick={() => setCoverTree(tree)}>Choose cover</button>
                      {tree.role === "owner" && <button className="text-red-700 dark:text-red-300" onClick={() => handleDelete(tree)}>Delete tree…</button>}
                    </Popover>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </main>

      {coverTree && <Modal title="Choose cover" onClose={() => setCoverTree(null)}>
        <p className="mb-4 text-sm">Choose the artwork for {coverTree.name} on this device.</p>
        <div className="grid gap-3">
          {covers.map((label, i) => (
            <button key={label} aria-pressed={i === cover(coverTree.id)}
              className="cover-choice" onClick={() => {
                storage.set(coverKey(coverTree.id), String(i));
                setCoverTree(null);
              }}>
              <span className={'landscape scene-' + i} />{label}
            </button>
          ))}
        </div>
      </Modal>}
      {newTree && <Modal title="Create a new tree" onClose={() => {
        if (!creating) { setNewTree(false); setError(null); setName(""); setDescription(""); }
      }}>
        <form onSubmit={handleCreate} className="grid gap-4 text-sm">
          <label>Tree name<input autoFocus required maxLength={255} className="field mt-1 w-full" placeholder="Smith Family" value={name} onChange={e => setName(e.target.value)} /></label>
          <label>Description (optional)<textarea rows={3} maxLength={4096} className="field mt-1 w-full" value={description} onChange={e => setDescription(e.target.value)} /></label>
          {error && <p role="alert" className="text-red-600 dark:text-red-300">{error}</p>}
          <button className="primary" disabled={creating || !name.trim()}>{creating ? "Creating…" : "Create tree"}</button>
        </form>
      </Modal>}
      {showUsers && <UsersPanel onClose={() => setShowUsers(false)} />}
      {sharingTree && (
        <ShareDialog
          tree={sharingTree}
          onClose={() => setSharingTree(null)}
          onUpdated={(updated) => {
            // Keep the list (and the open dialog's tree) in sync with the server —
            // a stale share_token here would offer "Create public link" again,
            // which ROTATES the token and breaks the URL already handed out.
            setTrees((t) => t.map((x) => (x.id === updated.id ? updated : x)));
            setSharingTree(updated);
          }}
        />
      )}
    </>
  );
}

/** Owner-only dialog to manage who a tree is shared with. Add a collaborator
 * from the user directory at a chosen access level, change a level, or revoke. */
function ShareDialog({
  tree,
  onClose,
  onUpdated,
}: {
  tree: Tree;
  onClose: () => void;
  /** Called with the server's updated tree after a link create/revoke. */
  onUpdated: (tree: Tree) => void;
}) {
  const [shares, setShares] = useState<Share[]>([]);
  const [directory, setDirectory] = useState<DirectoryUser[]>([]);
  const [pickUser, setPickUser] = useState("");
  const [pickRole, setPickRole] = useState("editor");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shareToken, setShareToken] = useState<string | null>(tree.share_token ?? null);
  const [copied, setCopied] = useState(false);

  // The token rides in the URL FRAGMENT: browsers never send the fragment to
  // any server, so the link works without the token ever landing in an access
  // log. The app lifts it out client-side and sends it as a request header.
  const shareUrl = shareToken ? `${window.location.origin}/share#${shareToken}` : null;

  async function handleCreateLink() {
    setError(null);
    try {
      const updated = await api.createShareLink(tree.id);
      setShareToken(updated.share_token ?? null);
      onUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create link");
    }
  }

  async function handleRevokeLink() {
    if (!confirm("Revoke the public link? Anyone using it will lose access immediately.")) return;
    setError(null);
    try {
      const updated = await api.revokeShareLink(tree.id);
      setShareToken(null);
      onUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to revoke link");
    }
  }

  async function handleCopyLink() {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable — the URL is visible to copy manually */
    }
  }

  async function refresh() {
    try {
      const [s, d] = await Promise.all([api.listShares(tree.id), api.userDirectory()]);
      setShares(s);
      setDirectory(d);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load sharing");
    }
  }

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree.id]);

  // Accounts not already collaborators (and never the owner — the directory
  // already excludes the requesting user, who is the owner here).
  const shareable = directory.filter((u) => !shares.some((s) => s.user_id === u.id));

  async function handleAdd(e: FormEvent) {
    e.preventDefault();
    if (!pickUser) return;
    setBusy(true);
    setError(null);
    try {
      await api.upsertShare(tree.id, pickUser, pickRole);
      setPickUser("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to share");
    } finally {
      setBusy(false);
    }
  }

  async function changeRole(share: Share, role: string) {
    setError(null);
    try {
      await api.upsertShare(tree.id, share.user_id, role);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update access");
    }
  }

  async function revoke(share: Share) {
    setError(null);
    try {
      await api.revokeShare(tree.id, share.user_id);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to revoke access");
    }
  }

  const selectClass =
    "rounded-lg border border-gray-300 px-2 py-1.5 text-sm focus:border-brand focus:outline-none dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100";

  return (
    <Modal title={`Share "${tree.name}"`} onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm text-gray-500 dark:text-slate-400">
          Collaborators can open this tree from their own account. Editors can make changes;
          viewers have read-only access.
        </p>

        <div className="rounded-lg border border-gray-200 p-3 dark:border-slate-700">
          <p className="mb-2 text-sm font-semibold text-gray-700 dark:text-slate-200">
            Public link <span className="font-normal text-gray-400">(read-only, no account needed)</span>
          </p>
          {shareUrl ? (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <input
                  readOnly
                  value={shareUrl}
                  onFocus={(e) => e.target.select()}
                  className="min-w-0 flex-1 rounded border border-gray-300 bg-gray-50 px-2 py-1 text-xs text-gray-600 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-300"
                />
                <button
                  onClick={handleCopyLink}
                  className="shrink-0 rounded-lg bg-brand px-2.5 py-1 text-xs font-medium text-white hover:bg-brand-light"
                >
                  {copied ? "Copied!" : "Copy"}
                </button>
              </div>
              <button
                onClick={handleRevokeLink}
                className="text-xs text-gray-400 hover:text-red-600 dark:text-slate-500 dark:hover:text-red-400"
              >
                Revoke link
              </button>
            </div>
          ) : (
            <button
              onClick={handleCreateLink}
              className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-100 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              Create public link
            </button>
          )}
        </div>

        {shares.length > 0 ? (
          <ul className="divide-y divide-gray-200 dark:divide-slate-700">
            {shares.map((s) => (
              <li key={s.user_id} className="flex items-center justify-between py-2">
                <span className="font-medium text-gray-800 dark:text-slate-100">{s.username}</span>
                <div className="flex items-center gap-2 text-sm">
                  <select
                    value={s.role}
                    onChange={(e) => changeRole(s, e.target.value)}
                    className={selectClass}
                  >
                    <option value="editor">Editor</option>
                    <option value="viewer">Viewer</option>
                  </select>
                  <button
                    onClick={() => revoke(s)}
                    className="text-gray-400 hover:text-red-600 dark:text-slate-500 dark:hover:text-red-400"
                  >
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-gray-400 dark:text-slate-500">Not shared with anyone yet.</p>
        )}

        <form
          onSubmit={handleAdd}
          className="flex flex-wrap items-center gap-2 border-t border-gray-200 pt-4 dark:border-slate-700"
        >
          <select
            value={pickUser}
            onChange={(e) => setPickUser(e.target.value)}
            className={`${selectClass} flex-1`}
            disabled={shareable.length === 0}
          >
            <option value="">
              {shareable.length === 0 ? "No other users to add" : "Choose a user…"}
            </option>
            {shareable.map((u) => (
              <option key={u.id} value={u.id}>
                {u.username}
              </option>
            ))}
          </select>
          <select value={pickRole} onChange={(e) => setPickRole(e.target.value)} className={selectClass}>
            <option value="editor">Editor</option>
            <option value="viewer">Viewer</option>
          </select>
          <button
            type="submit"
            disabled={busy || !pickUser}
            className="rounded-lg bg-brand px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-light disabled:opacity-50"
          >
            {busy ? "Sharing…" : "Share"}
          </button>
        </form>

        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      </div>
    </Modal>
  );
}

/** Admin-only account management: list, create, reset password, delete. */
function UsersPanel({ onClose }: { onClose: () => void }) {
  const { username: myUsername } = useAuth();
  const [users, setUsers] = useState<UserInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      setUsers(await api.listUsers());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load users");
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.createUser(newName.trim(), newPassword);
      setNewName("");
      setNewPassword("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create user");
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(user: UserInfo) {
    if (!confirm(`Delete "${user.username}" and ALL their trees? This cannot be undone.`)) return;
    setError(null);
    try {
      await api.deleteUser(user.id);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete user");
    }
  }

  async function handleResetPassword(user: UserInfo) {
    const password = prompt(`New password for "${user.username}" (min 8 characters):`);
    if (!password) return;
    setError(null);
    try {
      await api.resetUserPassword(user.id, password);
      alert(`Password updated for ${user.username}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reset password");
    }
  }

  return (
    <Modal title="Users" onClose={onClose}>
      <div className="space-y-4">
        <ul className="divide-y divide-gray-200 dark:divide-slate-700">
          {users.map((u) => (
            <li key={u.id} className="flex items-center justify-between py-2">
              <div>
                <span className="font-medium text-gray-800 dark:text-slate-100">{u.username}</span>
                {u.is_admin && (
                  <span className="ml-2 rounded bg-brand/10 px-1.5 py-0.5 text-xs font-medium text-brand dark:text-brand-soft">
                    admin
                  </span>
                )}
                {u.username === myUsername && (
                  <span className="ml-2 text-xs text-gray-400 dark:text-slate-500">(you)</span>
                )}
              </div>
              <div className="flex items-center gap-2 text-sm">
                <button
                  onClick={() => handleResetPassword(u)}
                  className="text-gray-500 hover:text-brand dark:text-slate-400 dark:hover:text-brand-soft"
                >
                  Reset password
                </button>
                {u.username !== myUsername && (
                  <button
                    onClick={() => handleDelete(u)}
                    className="text-gray-400 hover:text-red-600 dark:text-slate-500 dark:hover:text-red-400"
                  >
                    Delete
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>

        <form onSubmit={handleCreate} className="space-y-2 border-t border-gray-200 pt-4 dark:border-slate-700">
          <h3 className="text-sm font-semibold text-gray-700 dark:text-slate-200">Add a user</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Username"
              required
              minLength={3}
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100"
            />
            <input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="Password (min 8 chars)"
              required
              minLength={8}
              autoComplete="new-password"
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="rounded-lg bg-brand px-3 py-2 text-sm font-medium text-white hover:bg-brand-light disabled:opacity-50"
          >
            {busy ? "Creating…" : "Create user"}
          </button>
        </form>

        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      </div>
    </Modal>
  );
}
