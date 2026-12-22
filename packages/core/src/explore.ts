// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Explore: the GET parameters of the home page and what they mean. Pure, so
 * the server route, the storage query and the tests share one reading.
 */
import { LINE_BREAKERS } from "./constants.ts";
import type { Day } from "./dates.ts";

export const EXPLORE_STATUSES = ["abertas", "terminadas", "todas"] as const;
export const EXPLORE_ORDERS = ["momento", "recentes", "recebidas", "a-fechar", "a-z"] as const;
export const EXPLORE_PAGE_SIZE = 20;

export type ExploreStatus = "open" | "finished" | "all";
export type ExploreOrder = "momentum" | "newest" | "received" | "closing" | "title";

const STATUS: Record<(typeof EXPLORE_STATUSES)[number], ExploreStatus> = {
  abertas: "open",
  terminadas: "finished",
  todas: "all",
};
const ORDER: Record<(typeof EXPLORE_ORDERS)[number], ExploreOrder> = {
  momento: "momentum",
  recentes: "newest",
  recebidas: "received",
  "a-fechar": "closing",
  "a-z": "title",
};

export interface ExploreParams {
  text: string;
  status: ExploreStatus;
  order: ExploreOrder;
  /** 1-based. */
  page: number;
}

export interface ExploreQuery extends ExploreParams {
  today: Day;
  pageSize: number;
  /** The site's language: a petition translated into it is listed in it, any other in its own language. */
  locale?: string;
}

export const EXPLORE_DEFAULTS: ExploreParams = { text: "", status: "open", order: "momentum", page: 1 };

/** Reads `q`, `estado`, `ordem` and `pagina`; anything invalid falls back to its default. */
export function parseExploreParams(query: Readonly<Record<string, string | undefined>>): ExploreParams {
  const searched = (query["q"] ?? "").trim();
  const text = new RegExp(`[${LINE_BREAKERS}]`, "u").test(searched) ? EXPLORE_DEFAULTS.text : searched.slice(0, 200);
  const statusKey = query["estado"] ?? "";
  const orderKey = query["ordem"] ?? "";
  const status = Object.hasOwn(STATUS, statusKey) ? STATUS[statusKey as keyof typeof STATUS] : EXPLORE_DEFAULTS.status;
  let order = Object.hasOwn(ORDER, orderKey) ? ORDER[orderKey as keyof typeof ORDER] : EXPLORE_DEFAULTS.order;
  // Closing soon only means something for petitions that can still be signed.
  if (order === "closing" && status !== "open") order = EXPLORE_DEFAULTS.order;
  const pageText = query["pagina"] ?? "";
  const page = /^[1-9]\d{0,5}$/.test(pageText) ? Number(pageText) : 1;
  return { text, status, order, page };
}

/** The URL parameters for these settings, leaving defaults out so links stay short. */
export function exploreSearch(params: ExploreParams, page = params.page): string {
  const out = new URLSearchParams();
  if (params.text) out.set("q", params.text);
  if (params.status !== EXPLORE_DEFAULTS.status) out.set("estado", exploreParamValue("status", params.status));
  if (params.order !== EXPLORE_DEFAULTS.order) out.set("ordem", exploreParamValue("order", params.order));
  if (page > 1) out.set("pagina", String(page));
  const search = out.toString();
  return search ? `?${search}` : "";
}

export function exploreParamValue(kind: "status", value: ExploreStatus): string;
export function exploreParamValue(kind: "order", value: ExploreOrder): string;
export function exploreParamValue(kind: "status" | "order", value: string): string {
  return kind === "status"
    ? EXPLORE_STATUSES.find((key) => STATUS[key] === value)!
    : EXPLORE_ORDERS.find((key) => ORDER[key] === value)!;
}
