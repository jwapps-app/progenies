import { ApiError } from "../api/client";

/**
 * Photos for chart nodes.
 *
 * The chart endpoints deliberately carry NO photos: a 3,000-node chart with a
 * 6 KB thumbnail on every card was 18.5 MB on the wire versus under 1 MB
 * without. Instead, once a chart arrives, the ids on it are sent in batches to
 * the photos endpoint and the thumbnails are attached to the node objects
 * client-side — the chart components read `person.photo_url` off the node.
 */

/** The shape both chart node types share; `unions` on descendant nodes,
 * `children` on ancestor nodes. */
export type ChartNode = {
  id: string;
  photo_url?: string | null;
  unions?: { spouse: ChartNode | null; children: ChartNode[] }[];
  children?: ChartNode[];
};

const BATCH_SIZE = 500;
/** Batches in flight at once. Each is held in memory whole on the server. */
const CONCURRENCY = 2;

/** Every node of a chart, depth-first. */
function* walk(root: ChartNode): Generator<ChartNode> {
  const stack: ChartNode[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    yield node;
    if (node.unions) {
      for (const u of node.unions) {
        if (u.spouse) stack.push(u.spouse);
        for (const c of u.children) stack.push(c);
      }
    } else if (node.children) {
      for (const c of node.children) stack.push(c);
    }
  }
}

/** One tree's photos, as fetched so far. */
export class PhotoCache {
  /** null = known to have no photo. */
  private known = new Map<string, string | null>();
  private versions = new Map<string, string>();
  /** When each id was last dropped, against `clock`. */
  private dropped = new Map<string, number>();
  private clock = 0;

  constructor(private fetchPhotos: (ids: string[]) => Promise<Record<string, string>>) {}

  /** Note the latest version of each person, forgetting the photo of anyone
   * who has changed — whoever changed them, and however (edit, undo, merge). */
  sync(people: { id: string; updated_at: string }[]): void {
    this.clock++;
    for (const { id, updated_at } of people) {
      if (this.versions.has(id) && this.versions.get(id) !== updated_at) {
        this.known.delete(id);
        this.dropped.set(id, this.clock);
      }
      this.versions.set(id, updated_at);
    }
  }

  /**
   * Put photos on a chart's nodes, in place. Those already known are attached
   * before the first await, so a `setState(root)` right after the call renders
   * them. Resolves TRUE if fetching added more — the caller then re-renders
   * with a shallow clone of the root. Never rejects: a chart without some of
   * its photos is still a chart, and they are asked for again next time.
   */
  async load(root: ChartNode): Promise<boolean> {
    this.attach(root);
    const missing = new Set<string>();
    for (const { id } of walk(root)) if (!this.known.has(id)) missing.add(id);
    if (missing.size === 0) return false;

    const ids = [...missing];
    const batches: string[][] = [];
    for (let i = 0; i < ids.length; i += BATCH_SIZE) batches.push(ids.slice(i, i + BATCH_SIZE));
    const started = this.clock;
    const worker = async () => {
      for (let batch = batches.shift(); batch; batch = batches.shift()) {
        try {
          const photos = await this.fetchPhotos(batch);
          for (const id of batch) {
            // Changed while this was on its way: the answer may predate it.
            if ((this.dropped.get(id) ?? 0) <= started) this.known.set(id, photos[id] ?? null);
          }
        } catch (err) {
          // Too much for one response: ask for half as many at a time.
          if (err instanceof ApiError && err.status === 413 && batch.length > 1) {
            const half = Math.ceil(batch.length / 2);
            batches.push(batch.slice(0, half), batch.slice(half));
          }
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return this.attach(root);
  }

  /** Returns whether any node's photo changed. */
  private attach(root: ChartNode): boolean {
    let changed = false;
    for (const node of walk(root)) {
      const photo = this.known.get(node.id);
      if (photo !== undefined && (node.photo_url ?? null) !== photo) {
        node.photo_url = photo;
        changed = true;
      }
    }
    return changed;
  }
}
