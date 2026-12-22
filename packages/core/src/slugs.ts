// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Framework-free: browser bundles import it without pulling in zod. */

/** The hyphen is written \x2d so the browser (whose input patterns use the `v` flag) accepts the source too. */
export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9\x2d]{1,78}[a-z0-9])$/;

/** Petitions share the root path with site pages, so these names are unavailable as petition slugs. */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  // Site routes.
  "admin",
  "ajuda",
  "api",
  "autor",
  "confirmar",
  "conta",
  "criar",
  "demo",
  "denunciar",
  "entrar",
  "healthz",
  "privacidade",
  "programadores",
  "readyz",
  "registos",
  "retirar",
  "static",
  "termos",
  // Other reserved names.
  "about",
  "account",
  "assinar",
  "assinaturas",
  "blog",
  "contacto",
  "contactos",
  "create",
  "docs",
  "estado",
  "explorar",
  "favicon",
  "feed",
  "help",
  "login",
  "logout",
  "novidades",
  "noticias",
  "perfil",
  "peticao",
  "peticoes",
  "pesquisa",
  "privacy",
  "procurar",
  "rss",
  "sair",
  "search",
  "sitemap",
  "sobre",
  "status",
  "terms",
  "well-known",
  "www",
]);

/** A shape-valid slug that is not one of the site's own paths. */
export function isPetitionSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug) && !RESERVED_SLUGS.has(slug);
}

/** The slug in a canonical petition link, a local path or a bare reference. */
export function slugFromReference(reference: string): string {
  const text = reference.trim();
  let path = text;
  try {
    path = new URL(text).pathname;
  } catch {
    /* Not a full link: a path or a bare slug. */
  }
  const [first] = path.split("/").filter(Boolean);
  return first ?? text;
}
