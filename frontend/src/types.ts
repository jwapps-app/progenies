export interface UserInfo {
  id: string;
  username: string;
  is_admin: boolean;
  created_at: string;
}

export interface Tree {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
  /** This user's access to the tree: "owner" | "editor" | "viewer". */
  role: string;
  /** For trees shared with this user, the owner's username; null when owned. */
  owner_username: string | null;
  /** Public read-only link token (owner's view only), or null. */
  share_token?: string | null;
}

/** A collaborator grant on a tree. */
export interface Share {
  user_id: string;
  username: string;
  /** "viewer" (read-only) | "editor" (read + write) */
  role: string;
}

/** A pickable account for the sharing dialog (id + username only). */
export interface DirectoryUser {
  id: string;
  username: string;
}

export interface Individual {
  id: string;
  tree_id: string;
  given_name: string | null;
  middle_name: string | null;
  surname: string | null;
  married_name: string | null;
  /** Jr., Sr., III… */
  name_suffix: string | null;
  /** Familiar name, shown in quotes (e.g. Robert "Bob" Smith). */
  nickname: string | null;
  sex: string | null;
  birth_date: string | null;
  birth_place: string | null;
  death_date: string | null;
  death_place: string | null;
  age: string | null;
  /** Free-text notes. ABSENT (not null) on list items — the list endpoint
   * omits them for payload size; the detail endpoint always carries them.
   * Code that saves a person back must not treat "absent" as "empty". */
  notes?: string | null;
  /** Small profile thumbnail as a data: URL, or null. ABSENT on list items
   * (see notes); the detail endpoint and the batched photos endpoint serve it. */
  photo_url?: string | null;
  gedcom_xref: string | null;
  is_unknown: boolean;
  created_at: string;
  updated_at: string;
}

export interface ChildRef {
  individual_id: string;
  birth_order: number | null;
  /** biological | adopted | step | foster */
  relation: string;
}

export interface Family {
  id: string;
  tree_id: string;
  husband_id: string | null;
  wife_id: string | null;
  married_date: string | null;
  married_place: string | null;
  divorced_date: string | null;
  notes: string | null;
  marriage_order: number | null;
  /** True for an "unknown-depth descendant" link (rendered with a dotted line). */
  gap: boolean;
  /** True for known co-parents who are not married (dotted, no marriage symbol). */
  unmarried: boolean;
  gedcom_xref: string | null;
  children: ChildRef[];
}

/** Individual as served by the unauthenticated /public endpoints.
 * Deliberately slim — the wire omits tree_id, places, notes, photo, GEDCOM
 * xref, and timestamps so a share link can never leak them. */
export interface PublicIndividual {
  id: string;
  given_name: string | null;
  middle_name: string | null;
  surname: string | null;
  married_name: string | null;
  /** Jr., Sr., III… */
  name_suffix: string | null;
  nickname: string | null;
  sex: string | null;
  birth_date: string | null;
  death_date: string | null;
  age: string | null;
  is_unknown: boolean;
}

/** Family as served by the public endpoints — structure only, no dates,
 * places, notes, or GEDCOM xref. */
export interface PublicFamily {
  id: string;
  husband_id: string | null;
  wife_id: string | null;
  marriage_order: number | null;
  gap: boolean;
  unmarried: boolean;
  children: ChildRef[];
}

export interface TreeUnion {
  spouse: TreeNode | null;
  children: TreeNode[];
  ordinal: number; // 1-based marriage position (1st, 2nd, 3rd spouse)
  gap: boolean; // unknown-depth descendant link → dotted connector
  unmarried: boolean; // known co-parents, not married → dotted, no marriage symbol
  divorced: boolean; // marriage ended in divorce → divorce symbol ⚮
}

export interface TreeNode {
  id: string;
  given_name: string | null;
  middle_name: string | null;
  surname: string | null;
  married_name?: string | null;
  name_suffix?: string | null;
  nickname?: string | null;
  sex: string | null;
  birth_date: string | null;
  death_date: string | null;
  age: string | null;
  is_unknown: boolean;
  generation: number;
  /** Not on the wire — the chart payload carries no photos. Attached
   * client-side from the batched photos endpoint (see hooks/usePhotos). */
  photo_url?: string | null;
  /** How this person relates to their parents (biological | adopted | step | foster). */
  relation?: string;
  // Each union = a co-parent (spouse) + that union's children. A spouse may
  // itself carry unions (its OTHER marriages) for converging family lines.
  unions: TreeUnion[];
}

/** Ancestor-chart node: `children` holds the next generation OUTWARD (parents). */
export interface AncestorNode {
  id: string;
  given_name: string | null;
  middle_name: string | null;
  surname: string | null;
  married_name?: string | null;
  name_suffix?: string | null;
  nickname?: string | null;
  sex: string | null;
  birth_date: string | null;
  death_date: string | null;
  age: string | null;
  is_unknown: boolean;
  generation: number;
  /** Not on the wire — attached client-side (see hooks/usePhotos). */
  photo_url?: string | null;
  children: AncestorNode[];
}

export interface Source {
  id: string;
  tree_id: string;
  title: string | null;
  author: string | null;
  publisher: string | null;
  date: string | null;
  notes: string | null;
  gedcom_xref: string | null;
}

export interface Citation {
  id: string;
  source_id: string;
  individual_id: string;
  page: string | null;
  notes: string | null;
  /** Denormalized source title for display without a second fetch. */
  source_title: string | null;
}

export interface ImportSummary {
  individuals_imported: number;
  families_imported: number;
  children_links: number;
  sources_imported: number;
  unknown_spouses_created: number;
  warnings: string[];
}

/** Whether the first (administrator) account can be created, and what for. */
export interface RegistrationStatus {
  open: boolean;
  token_required: boolean;
  /** No account exists, and the server isn't configured to allow making one. */
  needs_configuration: boolean;
}

export interface Deletion {
  undo_id: string;
}

export interface RelativeCreate {
  relationship: "spouse" | "child" | "parent" | "descendant";
  person: Partial<Individual>;
  /** Child only: the couple to add them to; absent = a new single parent. */
  family_id?: string;
  relation?: string;
  /** Spouse only. */
  unmarried?: boolean;
}

/** `expected` is what the change was based on; the server refuses (409) if the
 * family no longer matches. Required when replacing `children`, since the list
 * would erase anything someone else had added. */
export type FamilyUpdate = Partial<Omit<Family, "children">> &
  (
    | { children?: undefined; expected?: Partial<Pick<Family, "husband_id" | "wife_id">> }
    | { children: ChildRef[]; expected: Pick<Family, "children"> }
  );

export interface FamilyPair {
  keep_family_id: string;
  drop_family_id: string;
}

export interface FieldConflict {
  field: string;
  kept: string;
  discarded: string;
}

export interface MergePreview {
  conflicts: FieldConflict[];
  couples: (FamilyPair & { partner_id: string; conflicts: FieldConflict[] })[];
  blocked: string | null;
  married_to_each_other: boolean;
}

type NamedPerson = {
  given_name: string | null;
  middle_name?: string | null;
  surname: string | null;
  married_name?: string | null;
  name_suffix?: string | null;
  nickname?: string | null;
};

/** The surname to display: the married name when set, otherwise the birth surname. */
export function displaySurname(person: NamedPerson): string | null {
  return person.married_name || person.surname || null;
}

export function displayName(person: NamedPerson | null | undefined): string {
  if (!person) return "Unknown";
  const nick = person.nickname?.trim();
  const name = [
    person.given_name,
    nick ? `"${nick}"` : null,
    person.middle_name,
    displaySurname(person),
    person.name_suffix,
  ]
    .filter(Boolean)
    .join(" ")
    .trim();
  return name || "Unknown";
}
