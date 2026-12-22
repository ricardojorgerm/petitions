// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * What each route needs, one row per route. A route registered without a row fails the route inventory test; an
 * unknown path (a 404, a module's route) gets the defaults.
 */
import { PAIRED_FILES } from "../brand-files.ts";
import type { Context } from "hono";
import { matchedRoutes } from "hono/route";
import { PART_BYTES } from "@petitions/core/shared-lists";

/**
 * What caps, site-wide, what an anonymous write route stores or sends in a day: a day's budget it spends
 * (`budgets`), a single-use "ticket" or admission token, or a "membership" place (a proof's tag per day or epoch).
 */
type SiteCap = "signing-emails" | "withdrawal-emails" | "admissions" | "ticket" | "membership";

/** The policies an anonymous route counts itself: its handler answers uniformly, its proof of work on success. */
type AnonymousPolicy = "submit" | "ticket-email" | "admission" | "allowance" | "report" | "withdraw";

/** What a browser or proxy may keep of a route's answer (public-response.ts). */
export type CachePolicy = "immutable" | "untilSlot" | "revalidate" | "noStore";

/** What a route's body may be: its media type and its largest size. JSON unless the row names another. */
export const BODIES = {
  json: { type: "application/json", maxSize: 512 * 1024 },
  part: { type: "application/octet-stream", maxSize: PART_BYTES },
} as const;

/** Fields a kind of row never has: absent, so a guard reads any field of any row without testing its presence. */
type Absent<Field extends string> = { [Key in Field]?: never };

/**
 * A route the guards count (`rate`), or an anonymous write or challenge that counts itself (`own`). A public read
 * marked `live` reads the live database rather than the publication.
 */
export type ApiRoute = (
  | ({ rate: GuardedRate; work?: true; body?: keyof typeof BODIES; live?: true } & Absent<"own" | "cap" | "challenge">)
  | ({ own: AnonymousPolicy; cap: SiteCap } & Absent<"rate" | "work" | "challenge" | "body" | "live">)
  | ({ own: AnonymousPolicy; challenge: true } & Absent<"rate" | "work" | "cap" | "body" | "live">)
) & { cache?: CachePolicy };

/** The policies the guards count a route under. */
type GuardedRate = "read" | "auth" | "session-write" | "upload";

/**
 * A page counts under the pages' policy, a file (`file`) does not; either may count under its family's too. A page's
 * HTML varies by language; a file's only when `localized` (a captioned image).
 */
export type PageRoute = {
  file?: true;
  family?: "petition" | "profile" | "explore" | "image";
  cache?: CachePolicy;
  localized?: true;
  /** What the page reads of its address after `?`, the language apart. A page that names it is kept (kept-pages.ts). */
  query?: readonly string[];
  /** A page for its own people (an author's tools, a revealed contact) that search engines must not list. */
  noindex?: true;
};

export type ApiTable = Table<ApiRoute>;

export type Table<Row> = Readonly<Record<`${"GET" | "POST" | "PUT" | "DELETE"} /${string}`, Row>>;

const read = { rate: "read" } as const;
const auth = { rate: "auth" } as const;
const write = { rate: "session-write" } as const;
const withWork = { rate: "session-write", work: true } as const;
const untilSlot = { rate: "read", cache: "untilSlot" } as const;
const revalidate = { rate: "read", cache: "revalidate" } as const;

/** The account's API: every route reads the session; a write counts per account too. */
export const ACCOUNT_API = {
  "POST /api/auth/register/options": auth,
  "POST /api/auth/register": auth,
  "POST /api/auth/nonce": auth,
  "POST /api/auth/login": auth,
  "POST /api/auth/logout": auth,
  "POST /api/auth/recovery/nonce": auth,
  "POST /api/auth/recovery": auth,
  "GET /api/account": read,
  "GET /api/account/extensions": read,
  "DELETE /api/account": write,
  "GET /api/account/keyring": read,
  "GET /api/account/keyring/:credentialId": read,
  "PUT /api/account/keyring": write,
  "DELETE /api/account/credentials/:id": write,
  "GET /api/account/blobs/:kind": read,
  "GET /api/account/blobs/:kind/:id": read,
  "PUT /api/account/blobs/:kind/:id": write,
  "DELETE /api/account/blobs/:kind/:id": write,
  "PUT /api/account/profile": write,
  "DELETE /api/account/profile": write,
  "GET /api/account/admin/status": read,
  "POST /api/account/admin/handoff": write,
  "GET /api/account/admin/messages": read,
  "GET /api/account/admin/reports": read,
  "POST /api/account/admin/reports/:id": write,
  "GET /api/account/admin/petitions": read,
  "GET /api/account/admin/log": read,
  "GET /api/account/admin/queue": read,
  "GET /api/account/admin/lists/:id": read,
  "POST /api/account/admin/lists/:id/dismiss": write,
  "GET /api/account/admin/recent": read,
  "GET /api/account/admin/checks": read,
  "GET /api/account/admin/limits": read,
  "POST /api/account/admin/limits/nonce": write,
  "POST /api/account/admin/limits": write,
  "GET /api/account/admin/renewal": read,
  "POST /api/account/admin/renewal/nonce": write,
  "POST /api/account/admin/renewal": write,
  "POST /api/account/admin/petitions/:id/updates/nonce": write,
  "POST /api/account/admin/petitions/:id/updates/remove": write,
  "POST /api/account/admin/moderation/batch/nonce": write,
  "POST /api/account/admin/moderation/batch": write,
  "POST /api/author/petitions": withWork,
  "GET /api/author/petitions/:id/moderation": read,
  "POST /api/author/petitions/:id/review-request": write,
  "GET /api/author/petitions/:id/author": read,
  "GET /api/author/petitions/:id/list-messages": read,
  "POST /api/author/petitions/:id/updates/nonce": write,
  "POST /api/author/petitions/:id/updates": withWork,
  "POST /api/author/petitions/:id/goals/nonce": write,
  "POST /api/author/petitions/:id/goals": write,
  "POST /api/author/petitions/:id/lifecycle/nonce": write,
  "POST /api/author/petitions/:id/lifecycle": write,
  "POST /api/author/petitions/:id/reviewed-count": write,
  "POST /api/author/petitions/:id/export/prepare": write,
  "POST /api/author/petitions/:id/export": write,
  "GET /api/author/exports/:token": read,
  "POST /api/author/petitions/:id/shared": write,
  "PUT /api/author/petitions/:id/shared/parts/:n": { rate: "upload", body: "part" },
  "POST /api/author/petitions/:id/shared/complete": write,
  "POST /api/author/petitions/:id/shared/extend": write,
  "DELETE /api/author/petitions/:id/shared": write,
} as const satisfies Table<ApiRoute>;

/** The public API: anonymous writes and challenges, and reads. None reads the session. */
export const SITE_API = {
  "POST /api/tickets/email": { own: "ticket-email", cap: "signing-emails" },
  "POST /api/tickets/guest-email": { own: "ticket-email", cap: "signing-emails" },
  "POST /api/withdrawals/email": { own: "ticket-email", cap: "withdrawal-emails" },
  "POST /api/withdrawals/guest-email": { own: "ticket-email", cap: "withdrawal-emails" },
  "POST /api/admissions/upgrade": { own: "admission", cap: "admissions" },
  "POST /api/migrations": { own: "admission", cap: "admissions" },
  "POST /api/admissions": { own: "admission", cap: "ticket" },
  "POST /api/submissions": { own: "submit", cap: "ticket" },
  "POST /api/submissions/guest": { own: "submit", cap: "ticket" },
  "POST /api/withdrawals/guest": { own: "withdraw", cap: "ticket" },
  "POST /api/withdrawals": { own: "withdraw", cap: "membership" },
  "POST /api/tickets/allowance": { own: "allowance", cap: "membership" },
  "POST /api/reports": { own: "report", cap: "membership" },
  "POST /api/withdrawals/challenge": { own: "withdraw", challenge: true },
  "POST /api/reports/challenge": { own: "report", challenge: true },
  "POST /api/slugs/check": { rate: "read", cache: "noStore" },
  "GET /api/tickets/keys": read,
  "GET /api/groups/:groupId": untilSlot,
  "GET /api/groups/:groupId/operations": untilSlot,
  "GET /api/clock": read,
  "GET /api/transparency": revalidate,
  "GET /api/transparency/retired": revalidate,
  "GET /api/petitions/:id/document": { rate: "read", cache: "noStore" },
  "GET /api/petitions/:id/submissions-log": untilSlot,
  "GET /api/petitions/:id/retrievals": revalidate,
  "GET /api/petitions/:id/changes": revalidate,
  "GET /api/shared/:fileId": { rate: "read", cache: "noStore", live: true },
  "POST /api/shared/:fileId/download": { rate: "read", work: true, cache: "noStore" },
  "GET /api/shared/:fileId/parts/:n": { rate: "read", cache: "noStore", live: true },
} as const satisfies Table<ApiRoute>;

const page = { query: [] } as const;
const privatePage = { noindex: true } as const;
const file = { file: true } as const;
/** A page of a petition, or a static page, which counts as one petition. */
const petitionPage = { family: "petition", query: [] } as const;
const signingPage = { family: "petition", query: ["text"] } as const;
const image = { file: true, family: "image" } as const;
const captionedImage = { ...image, localized: true } as const;
/** A petition's page that moderation may take down at any moment, or that carries a fresh challenge. */
const unkeptPetitionPage = { family: "petition", cache: "noStore" } as const;

/** The pages and the files drawn with them; the region's guide is one of the help pages. */
export const sitePages = (guidePath: string): Table<PageRoute> => ({
  "GET /brand.css": file,
  ...Object.fromEntries(PAIRED_FILES.map((name) => [`GET /${name}`, file])),
  "GET /name-font.ttf": file,
  "GET /text-font.ttf": file,
  "GET /text-font-bold.ttf": file,
  "GET /card.png": file,
  "GET /square-card.png": file,
  "GET /site-card.png": file,
  "GET /site.webmanifest": file,
  "GET /robots.txt": file,
  "GET /sitemap.xml": { file: true, family: "explore", query: [] },
  "GET /": { family: "explore", query: ["q", "estado", "ordem", "pagina"] },
  "GET /ajuda": { family: "petition", query: ["sec"] },
  [`GET ${guidePath}`]: page,
  "GET /ajuda/compromisso": { query: ["versao"] },
  "GET /termos": petitionPage,
  "GET /privacidade": petitionPage,
  "GET /programadores": petitionPage,
  "GET /registos": petitionPage,
  "GET /denunciar": { family: "petition", query: ["p"] },
  "GET /retirar": petitionPage,
  "GET /confirmar": petitionPage,
  "GET /criar": petitionPage,
  "GET /conta": petitionPage,
  "GET /entrar": petitionPage,
  "GET /autor/:id/lista": privatePage,
  "GET /autor/:id/ferramentas": { cache: "noStore" },
  "GET /autor/:id/gerir": privatePage,
  "GET /l": { noindex: true, cache: "noStore" },
  "GET /u/:handle": { family: "profile", cache: "noStore" },
  "POST /u/:handle/contacto": { cache: "noStore", noindex: true },
  "GET /:slug": { ...unkeptPetitionPage, query: ["text", "dias"] },
  "GET /:slug/documento.json": { file: true, family: "petition", cache: "noStore" },
  "GET /:slug/assinar": signingPage,
  "GET /:slug/retirar": signingPage,
  "GET /:slug/autor": unkeptPetitionPage,
  "POST /:slug/autor/contacto": { cache: "noStore", noindex: true },
  "GET /:slug/partilhar": petitionPage,
  "GET /:slug/partilhar/preview.png": image,
  "GET /:slug/partilhar/preview-square.png": image,
  "GET /:slug/partilhar/qr.png": captionedImage,
  "GET /:slug/partilhar/qr-quadrado.png": image,
  "GET /:slug/partilhar/qr.svg": captionedImage,
});

/** The row of the route that answers this request: the first listed one it matches (a HEAD matches its GET). */
export function routePolicy<T extends Table<unknown>>(c: Context, table: T): T[keyof T] | undefined {
  for (const route of matchedRoutes(c)) {
    const row = table[`${route.method} ${route.path}` as keyof T];
    if (row) return row;
  }
  return undefined;
}

/** Whether a method only reads: a HEAD is counted and guarded as the GET it runs. */
export const isReadMethod = (method: string) => method === "GET" || method === "HEAD";

/**
 * The rate category the guard counts a request under; none when the route counts itself (`own`). A route with no
 * row counts as a read or a session write.
 */
export const guardedRate = (row: ApiRoute | undefined, method: string) =>
  row?.own ? undefined : (row?.rate ?? (isReadMethod(method) ? "read" : "session-write"));

/** Whether a route owes proof of work before it runs: an anonymous route does, and any row may ask for it. */
export const owesWork = (row: ApiRoute | undefined) => Boolean(row?.own || row?.work);

/** The policy an anonymous API route counts itself under. */
export function ownPolicy(c: Context): AnonymousPolicy | undefined {
  return routePolicy<ApiTable>(c, SITE_API)?.own;
}

/** Whether a path is the API's, which answers in JSON, rather than a page's or a file's. */
export const isApiPath = (path: string) => path.startsWith("/api/");

/** The public site's cache policy for this request: an anonymous write or challenge (`own`) keeps nothing. */
export function siteCachePolicy(c: Context, pages: Table<PageRoute>): CachePolicy | undefined {
  if (!isApiPath(c.req.path)) return routePolicy(c, pages)?.cache;
  const row: ApiRoute | undefined = routePolicy(c, SITE_API);
  return row?.own ? "noStore" : row?.cache;
}

/** A page family's target: the petition's slug, the author's handle, the listing's query, the image asked for. */
export function familyTarget(family: NonNullable<PageRoute["family"]>, path: string, search: string): string {
  const segments = path.split("/");
  if (family === "petition") return segments[1]!;
  if (family === "profile") return segments[2]!;
  if (family === "explore") return search;
  return path + search;
}

/** The paths the account's API is mounted below (`/api/auth`, `/api/account`, `/api/author`). */
const ACCOUNT_BASES = new Set(
  Object.keys(ACCOUNT_API).map((route) => {
    const [, api, base] = route.split(" ")[1]!.split("/");
    return `/${api}/${base}`;
  }),
);

/** The public API's bases (`/api/tickets`, `/api/groups`, …), which never read the session. */
const PUBLIC_BASES = new Set(Object.keys(SITE_API).map((route) => route.split(" ")[1]!.split("/")[2]));

/** Whether a module may name `path` as reading the session: an API path of its own, outside the public API's bases. */
export function isModuleSessionPath(path: unknown): boolean {
  return typeof path === "string" && /^\/api(\/[a-z0-9-]+)+$/.test(path) && !PUBLIC_BASES.has(path.split("/")[2]);
}

/**
 * Whether `path` belongs to the account's API, which reads the session: below one of its bases or a module's
 * `additionalSessionPaths`. The browser sends the cookie to every API route; the rest never decode it.
 */
export function readsSession(path: string, additionalSessionPaths: readonly string[] = []): boolean {
  return [...ACCOUNT_BASES, ...additionalSessionPaths].some((base) => path === base || path.startsWith(`${base}/`));
}
