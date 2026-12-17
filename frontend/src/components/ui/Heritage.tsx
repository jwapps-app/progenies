import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { APP_NAME } from "../../branding";
import { useAuth } from "../../store/auth";
import { getGlobalOrientation, setGlobalOrientation } from "../../utils/orientation";
import ThemeToggle from "./ThemeToggle";

const paths = {
  search: "M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-2 6 6 6",
  grid: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  list: "M3 5h1m4 0h13M3 12h1m4 0h13M3 19h1m4 0h13",
  share: "M8 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM22 5a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM22 19a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM8 11l8-5M8 13l8 5",
  down: "M6 9l6 6 6-6",
  sprig: "M4 22Q13 16 15 6M14 9Q12 3 20 2Q20 8 14 9ZM10 15Q4 13 5 7Q11 8 10 15ZM10 16Q15 10 21 14Q18 19 10 16Z",
  palm: "M4 22Q14 14 16 6M7 19Q3 15 4 10M10 16Q6 12 8 6M13 12Q10 8 12 3M16 7L20 2M7 19Q13 20 16 18M10 16Q17 16 20 13M13 12Q19 12 22 8",
  willow: "M3 20Q6 6 21 4M6 13Q12 14 8 22Q5 19 6 13ZM12 8Q19 9 16 18Q11 15 12 8ZM18 5Q24 5 22 12Q18 11 18 5Z",
  leaf: "M20 3C15 7 2 2 4 16c11 8 18-1 16-13ZM2 22 15 10m-6 6 1-6m-1 6 6-1",
};

export function Icon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

/** A disclosure with native tab order, outside dismissal and Escape focus return. */
export function Popover({ label, trigger, children, className = "" }: {
  label: string; trigger: ReactNode; children: ReactNode; className?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        opener.current?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return (
    <div ref={ref} className={'disclosure ' + className}>
      <button type="button" ref={opener} aria-label={label} aria-expanded={open}
        className="trigger" onClick={() => setOpen(!open)}>{trigger}</button>
      <div hidden={!open} className="popover" onClick={e => {
        if ((e.target as Element).closest("button:not([data-keep-open])")) {
          opener.current?.focus();
          setOpen(false);
        }
      }}>{children}</div>
    </div>
  );
}

export function AppBar({ title, children, onUsers, onLayoutChange }: {
  title?: string; children?: ReactNode; onUsers?: () => void; onLayoutChange?: () => void;
}) {
  const { username, logout } = useAuth();
  const [orientation, setOrientation] = useState(getGlobalOrientation);
  const initials = username?.split(/[ ._-]+/).map(s => s[0]).join("").slice(0, 2).toUpperCase();
  return (
    <header className="masthead">
      <Link to="/" className="wordmark" aria-label={APP_NAME + " home"}>
        <img src="/favicon.svg" alt="" width="36" height="36" />
        <span>{APP_NAME}</span>
      </Link>
      {title && <h1 title={title}>{title}</h1>}
      <div className="grow" />
      {children}
      <ThemeToggle />
      <Popover label="Account settings" className="profile" trigger={<>
        <span className="avatar">{initials}</span>
        <span className="hidden max-w-32 truncate md:block">{username}</span><Icon name="down" />
      </>}>
        <strong className="block truncate px-3 py-2">{username}</strong>
        {onUsers && <button onClick={onUsers}>Manage users</button>}
        <label>Default chart layout
          <select value={orientation} onChange={e => {
            const next = e.target.value === "horizontal" ? "horizontal" : "vertical";
            setGlobalOrientation(next);
            setOrientation(next);
            onLayoutChange?.();
          }}>
            <option value="vertical">Top-down</option>
            <option value="horizontal">Left-right</option>
          </select>
        </label>
        <button onClick={() => void logout()}>Sign out</button>
      </Popover>
    </header>
  );
}
