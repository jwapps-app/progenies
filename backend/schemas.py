"""Pydantic request/response schemas for the API."""
import re
import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from services.photo import validate_photo

# Every free-text INPUT carries a max_length. Nothing here is a functional
# limit for real genealogy data — they exist so an authenticated client can't
# park megabytes in a name field (each row is loaded whole by list/export/chart
# queries, and the GEDCOM archive copies it all again). The GEDCOM importer
# applies the same limits (services/gedcom_import.py).
#
# OUTPUT models must never carry them: a stored value over a limit (older data,
# a limit lowered later) would turn every read of that tree into a 500. Hence
# the split below between plain *Fields classes, which outputs extend, and the
# constrained *Base classes, which inputs extend.
NAME_MAX = 200
DATE_MAX = 64
PLACE_MAX = 512
AGE_MAX = 32
NOTES_MAX = 65_536
SOURCE_FIELD_MAX = 512
INT_MAX = 2_147_483_647  # the INTEGER column
# ~150 KB of image as base64. The client stores 160px JPEGs, around 10 KB.
_PHOTO_MAX = 200_000

# A GEDCOM cross-reference id: "@" + up to 20 alphanumerics/underscores + "@".
# Stored xrefs are written VERBATIM into `0 @xref@ INDI` record headers on
# export, so anything looser (spaces, newlines, a second "@") would let a
# client inject record structure into the exported file.
_GEDCOM_XREF = re.compile(r"^@[A-Za-z0-9_]{1,20}@$")


def _validate_password_bytes(value: str) -> str:
    """bcrypt silently ignores everything past the 72th BYTE (not character);
    a UTF-8 password can be under 72 chars yet over 72 bytes, which would
    truncate silently. Reject those explicitly so no password is weakened."""
    if len(value.encode("utf-8")) > 72:
        raise ValueError("password must be at most 72 bytes")
    return value


def _validate_gedcom_xref(value: str | None) -> str | None:
    """Empty → None; otherwise must be a well-formed xref (see _GEDCOM_XREF)."""
    if value is None or value == "":
        return None
    if not _GEDCOM_XREF.match(value):
        raise ValueError("gedcom_xref must look like @I123@ (letters, digits, underscore)")
    return value


# ---------------------------------------------------------------------------
# Auth
# ---------------------------------------------------------------------------
class UserCreate(BaseModel):
    username: str = Field(min_length=3, max_length=64)
    password: str = Field(min_length=8, max_length=72)
    # Only consulted by /auth/register, and only when BOOTSTRAP_TOKEN is set on
    # the server; the admin's /api/users create ignores it.
    bootstrap_token: str | None = Field(default=None, max_length=256)

    _check_password = field_validator("password")(_validate_password_bytes)


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    username: str
    is_admin: bool = False
    created_at: datetime


class RegistrationStatus(BaseModel):
    # TRUE only while no account exists yet: the first registration creates the
    # administrator, after which open registration is closed.
    open: bool
    # The server has a BOOTSTRAP_TOKEN, and the form must ask for it.
    token_required: bool = False
    # No account exists, but the server has no BOOTSTRAP_TOKEN and does not
    # allow open setup, so registration is refused until it is configured.
    needs_configuration: bool = False


class PasswordReset(BaseModel):
    password: str = Field(min_length=8, max_length=72)

    _check_password = field_validator("password")(_validate_password_bytes)


class PasswordChange(BaseModel):
    """Self-service change: the caller proves they hold the current password."""

    current_password: str = Field(min_length=1, max_length=72)
    new_password: str = Field(min_length=8, max_length=72)

    _check_password = field_validator("new_password")(_validate_password_bytes)


class LoginRequest(BaseModel):
    # Bounded so a login attempt can't carry a 100 KB "username" through the
    # throttle hash and the database lookup; real values are far shorter.
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=72)


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int
    username: str
    is_admin: bool = False


# ---------------------------------------------------------------------------
# Trees
# ---------------------------------------------------------------------------
class TreeCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    description: str | None = Field(default=None, max_length=4_096)


class TreeUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    description: str | None = Field(default=None, max_length=4_096)


class TreeOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    name: str
    description: str | None
    created_at: datetime
    updated_at: datetime
    # The requesting user's access to this tree, and (for shared trees) who owns
    # it. Owned trees report role="owner" with owner_username = the requester.
    role: str = "owner"
    owner_username: str | None = None
    # Public read-only link token — present only for the OWNER's view.
    share_token: str | None = None


# ---------------------------------------------------------------------------
# Collaboration / sharing
# ---------------------------------------------------------------------------
class ShareCreate(BaseModel):
    user_id: uuid.UUID
    role: str = Field(default="editor", pattern="^(viewer|editor)$")


class ShareOut(BaseModel):
    user_id: uuid.UUID
    username: str
    role: str


class UserDirectoryOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    username: str


# ---------------------------------------------------------------------------
# Individuals
# ---------------------------------------------------------------------------
class IndividualFields(BaseModel):
    given_name: str | None = None
    middle_name: str | None = None
    surname: str | None = None
    married_name: str | None = None
    name_suffix: str | None = None
    nickname: str | None = None
    sex: str | None = None
    birth_date: str | None = None
    birth_place: str | None = None
    death_date: str | None = None
    death_place: str | None = None
    age: str | None = None
    notes: str | None = None
    photo_url: str | None = None
    gedcom_xref: str | None = None


class IndividualBase(IndividualFields):
    given_name: str | None = Field(default=None, max_length=NAME_MAX)
    middle_name: str | None = Field(default=None, max_length=NAME_MAX)
    surname: str | None = Field(default=None, max_length=NAME_MAX)
    married_name: str | None = Field(default=None, max_length=NAME_MAX)
    name_suffix: str | None = Field(default=None, max_length=NAME_MAX)
    nickname: str | None = Field(default=None, max_length=NAME_MAX)
    sex: str | None = Field(default=None, pattern="^[MFU]$")
    birth_date: str | None = Field(default=None, max_length=DATE_MAX)
    birth_place: str | None = Field(default=None, max_length=PLACE_MAX)
    death_date: str | None = Field(default=None, max_length=DATE_MAX)
    death_place: str | None = Field(default=None, max_length=PLACE_MAX)
    age: str | None = Field(default=None, max_length=AGE_MAX)
    notes: str | None = Field(default=None, max_length=NOTES_MAX)
    # Inline images only: the chart renders this as an SVG <image href>, so an
    # arbitrary URL would let a record phone home from every viewer's browser.
    photo_url: str | None = Field(default=None, max_length=_PHOTO_MAX)

    _check_photo = field_validator("photo_url")(validate_photo)
    _check_xref = field_validator("gedcom_xref")(_validate_gedcom_xref)


class IndividualCreate(IndividualBase):
    is_unknown: bool = False


class IndividualUpdate(IndividualBase):
    pass


class IndividualOut(IndividualFields):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tree_id: uuid.UUID
    is_unknown: bool
    created_at: datetime
    updated_at: datetime


# ---------------------------------------------------------------------------
# Families
# ---------------------------------------------------------------------------
class FamilyPair(BaseModel):
    keep_family_id: uuid.UUID
    drop_family_id: uuid.UUID


class MergeRequest(BaseModel):
    duplicate_id: uuid.UUID  # the record to merge INTO the survivor (path id)
    # Marriages to combine, chosen from the preview's `couples`. Families are
    # never combined unless listed here.
    combine: list[FamilyPair] = Field(default_factory=list, max_length=100)


class FieldConflict(BaseModel):
    """Both records hold a value and they differ: one of them will be lost."""

    field: str
    kept: str
    discarded: str


class MergeCouple(FamilyPair):
    """The two records were each married to this same partner."""

    partner_id: uuid.UUID
    conflicts: list[FieldConflict]


class MergePreview(BaseModel):
    conflicts: list[FieldConflict]
    couples: list[MergeCouple]
    # Why the merge would be refused, or None.
    blocked: str | None = None
    # The two are recorded as each other's spouse; that marriage goes away.
    married_to_each_other: bool = False


class DeletionOut(BaseModel):
    """Receipt for a delete; POST .../restore/{undo_id} puts it all back."""

    undo_id: uuid.UUID


class RestoreOut(BaseModel):
    # Things that could not be put back because the tree has changed since.
    skipped: list[str]


class DuplicatePairRequest(BaseModel):
    id_a: uuid.UUID
    id_b: uuid.UUID


class WarningKeyRequest(BaseModel):
    key: str = Field(min_length=1, max_length=512)


class DismissedPairOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    individual_a: uuid.UUID
    individual_b: uuid.UUID


Relation = Literal["biological", "adopted", "step", "foster"]


class ChildRef(BaseModel):
    individual_id: uuid.UUID
    # Bounded to the INTEGER column — an out-of-range value was a 500 from the
    # database driver instead of a 422.
    birth_order: int | None = Field(default=None, ge=0, le=INT_MAX)
    relation: Relation = "biological"


class RelativeCreate(BaseModel):
    """A new person plus the link that attaches them to someone, saved together."""

    relationship: Literal["spouse", "child", "parent", "descendant"]
    person: IndividualCreate
    # Child only: the couple to add them to. Omitted = a new single-parent family.
    family_id: uuid.UUID | None = None
    # Child only.
    relation: Relation = "biological"
    # Spouse only: known co-parents who never married.
    unmarried: bool = False


class RelativeOut(BaseModel):
    person: IndividualOut
    family_id: uuid.UUID


class MarriageOrder(BaseModel):
    """ALL of a person's families, first marriage first."""

    family_ids: list[uuid.UUID] = Field(max_length=1_000)


class FamilyFields(BaseModel):
    husband_id: uuid.UUID | None = None
    wife_id: uuid.UUID | None = None
    married_date: str | None = None
    married_place: str | None = None
    divorced_date: str | None = None
    notes: str | None = None
    marriage_order: int | None = None
    # "Unknown-depth descendant" link (rendered dotted).
    gap: bool = False
    # Known co-parents who are not married (dotted, no marriage symbol).
    unmarried: bool = False


class FamilyBase(FamilyFields):
    married_date: str | None = Field(default=None, max_length=DATE_MAX)
    married_place: str | None = Field(default=None, max_length=PLACE_MAX)
    divorced_date: str | None = Field(default=None, max_length=DATE_MAX)
    notes: str | None = Field(default=None, max_length=NOTES_MAX)
    marriage_order: int | None = Field(default=None, ge=0, le=INT_MAX)


class FamilyCreate(FamilyBase):
    children: list[ChildRef] = Field(default_factory=list)
    # Writable for the same reason as on individuals: restore-after-delete
    # keeps the original GEDCOM id.
    gedcom_xref: str | None = None

    _check_xref = field_validator("gedcom_xref")(_validate_gedcom_xref)


class FamilyExpected(BaseModel):
    """What the editor was looking at. Any field given here must still match
    the stored family, or the update is refused with a 409."""

    husband_id: uuid.UUID | None = None
    wife_id: uuid.UUID | None = None
    children: list[ChildRef] | None = None


class FamilyUpdate(FamilyBase):
    # The COMPLETE new list of children.
    children: list[ChildRef] | None = None
    gedcom_xref: str | None = None
    expected: FamilyExpected | None = None

    _check_xref = field_validator("gedcom_xref")(_validate_gedcom_xref)

    @model_validator(mode="after")
    def _children_need_expected(self) -> "FamilyUpdate":
        # A complete list silently erases anything added since it was read, so
        # the caller has to say which list it was working from.
        if self.children is not None and (self.expected is None or self.expected.children is None):
            raise ValueError("changing children requires expected.children, the list being replaced")
        return self


class ChildOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    individual_id: uuid.UUID
    birth_order: int | None
    relation: str = "biological"


class FamilyOut(FamilyFields):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tree_id: uuid.UUID
    gedcom_xref: str | None
    children: list[ChildOut]


# ---------------------------------------------------------------------------
# Public share link — deliberately SLIM DTOs.
#
# The /public/{token} surface is unauthenticated, so it must expose only what
# the read-only chart renders and NOTHING more. In particular it must never
# leak free-text `notes`, birth/death `places`, `gedcom_xref`, timestamps, or
# `tree_id` — the full IndividualOut/FamilyOut carry all of those.
# ---------------------------------------------------------------------------
class PublicIndividualOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    given_name: str | None = None
    middle_name: str | None = None
    surname: str | None = None
    married_name: str | None = None
    name_suffix: str | None = None
    nickname: str | None = None
    sex: str | None = None
    birth_date: str | None = None
    death_date: str | None = None
    age: str | None = None
    is_unknown: bool


class PublicFamilyOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    husband_id: uuid.UUID | None = None
    wife_id: uuid.UUID | None = None
    marriage_order: int | None = None
    gap: bool = False
    unmarried: bool = False
    children: list[ChildOut]


# ---------------------------------------------------------------------------
# Sources & citations
# ---------------------------------------------------------------------------
class SourceFields(BaseModel):
    title: str | None = None
    author: str | None = None
    publisher: str | None = None
    date: str | None = None
    notes: str | None = None


class SourceBase(SourceFields):
    title: str | None = Field(default=None, max_length=SOURCE_FIELD_MAX)
    author: str | None = Field(default=None, max_length=SOURCE_FIELD_MAX)
    publisher: str | None = Field(default=None, max_length=SOURCE_FIELD_MAX)
    date: str | None = Field(default=None, max_length=SOURCE_FIELD_MAX)
    notes: str | None = Field(default=None, max_length=NOTES_MAX)


class SourceCreate(SourceBase):
    gedcom_xref: str | None = None

    _check_xref = field_validator("gedcom_xref")(_validate_gedcom_xref)


class SourceUpdate(SourceBase):
    gedcom_xref: str | None = None

    _check_xref = field_validator("gedcom_xref")(_validate_gedcom_xref)


class SourceOut(SourceFields):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tree_id: uuid.UUID
    gedcom_xref: str | None = None


class CitationCreate(BaseModel):
    # Exactly one of these: cite an existing source, or create one and cite it
    # in the same step.
    source_id: uuid.UUID | None = None
    new_source: SourceCreate | None = None
    page: str | None = Field(default=None, max_length=SOURCE_FIELD_MAX)
    notes: str | None = Field(default=None, max_length=NOTES_MAX)

    @model_validator(mode="after")
    def _one_source(self) -> "CitationCreate":
        if (self.source_id is None) == (self.new_source is None):
            raise ValueError("give either source_id or new_source")
        return self


class CitationOut(BaseModel):
    id: uuid.UUID
    source_id: uuid.UUID
    individual_id: uuid.UUID
    page: str | None = None
    notes: str | None = None
    # Denormalized for display without a second fetch.
    source_title: str | None = None


# ---------------------------------------------------------------------------
# GEDCOM
# ---------------------------------------------------------------------------
class ImportSummary(BaseModel):
    individuals_imported: int
    families_imported: int
    children_links: int
    sources_imported: int
    unknown_spouses_created: int
    warnings: list[str]


# ---------------------------------------------------------------------------
# Visualization (recursive descendant / ancestor trees)
#
# Chart nodes carry no photo_url: a base64 thumbnail per node multiplied the
# payload of every chart fetch, and the public share surface must not ship
# photos at all. The chart fetches a photo through the individual detail
# endpoint when it needs one.
# ---------------------------------------------------------------------------
class TreeNode(BaseModel):
    """Ancestor-chart node. `children` holds the next generation outward (parents)."""

    id: uuid.UUID
    given_name: str | None
    middle_name: str | None
    surname: str | None
    married_name: str | None = None
    name_suffix: str | None = None
    nickname: str | None = None
    sex: str | None
    birth_date: str | None
    death_date: str | None
    age: str | None
    is_unknown: bool
    generation: int
    children: list["TreeNode"] = Field(default_factory=list)


class DescendantNode(BaseModel):
    """Descendant-chart node, modeled as a person plus their marriage `unions`.

    Each union carries the co-parent (`spouse`) and the `children` of that union.
    A spouse is itself a DescendantNode whose `unions` are that spouse's OTHER
    marriages — this is how converging family lines (e.g. a widow's remarriage)
    are surfaced. Recursion is de-duplicated server-side to avoid cycles.
    """

    id: uuid.UUID
    given_name: str | None
    middle_name: str | None
    surname: str | None
    married_name: str | None = None
    name_suffix: str | None = None
    nickname: str | None = None
    sex: str | None
    birth_date: str | None
    death_date: str | None
    age: str | None
    is_unknown: bool
    generation: int
    # How this person relates to their parents in this chart (biological by
    # default; adopted/step/foster for non-biological child links).
    relation: str = "biological"
    unions: list["DescendantUnion"] = Field(default_factory=list)


class DescendantUnion(BaseModel):
    spouse: "DescendantNode | None" = None
    children: list["DescendantNode"] = Field(default_factory=list)
    # 1-based position of this marriage for the person (1st, 2nd, 3rd spouse).
    ordinal: int = 1
    # TRUE when this is an "unknown-depth descendant" link (rendered dotted).
    gap: bool = False
    # TRUE when the co-parents are not married (dotted, no marriage symbol).
    unmarried: bool = False
    # TRUE when the marriage ended in divorce (rendered with the divorce symbol ⚮).
    divorced: bool = False
