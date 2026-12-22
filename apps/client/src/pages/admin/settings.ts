// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The administrator's Settings tab: the automated checks' health, the operational limits, the time zone of
 * the site's day and the protocol parameters, and the group renewal. Each change is one passkey prompt, logged.
 */
import type { LimitField, LimitValues, NumericLimit, ProtocolParameters } from "@petitions/core";
import { MEMBERS_GROUP } from "@petitions/core/constants";
import { limitsChallenge, renewalChallenge } from "@petitions/crypto";
import { get } from "../../lib/site/api.ts";
import { element, status } from "../../lib/site/dom.ts";
import { runSignedAction, signedPost } from "../../lib/account/signed-action.ts";
import { card, t } from "./context.ts";

interface AdminLimitsResponse {
  limits: { values: LimitValues; revision: number };
  defaults: LimitValues;
  /** Each limit's and each protocol parameter's field, in the page's order. */
  fields: { limits: Record<NumericLimit, LimitField>; protocol: Record<keyof ProtocolParameters, LimitField> };
  today: {
    accounts: number;
    publications: number;
    admissions: number;
    topDomain: { admitted: number; key: string } | null;
  };
  changes: { values: Partial<LimitValues>; day: string }[];
  epochs: { epochId: string; protocol: ProtocolParameters }[];
}

/** A whole number's field within its bounds: the browser refuses a value outside them before anything is sent. */
const numberInput = (id: string, bound: LimitField, value: number | null) =>
  element("input", {
    id,
    type: "number",
    min: String(bound.min),
    max: String(bound.max),
    step: "1",
    inputmode: "numeric",
    value: value?.toString() ?? "",
    ...(bound.nullable ? {} : { required: "" }),
  });

function readNumericFields(fields: ReadonlyMap<string, HTMLInputElement>): Record<string, number | null> {
  return Object.fromEntries([...fields].map(([key, input]) => [key, input.value === "" ? null : Number(input.value)]));
}

/**
 * Every operational limit: one passkey prompt bound to the whole new set and the revision it
 * replaces. It applies at once and goes in the public log.
 */
async function limitsCard(): Promise<HTMLElement> {
  const panel = element("div");
  const refreshLimits = async () => {
    const current = await get<AdminLimitsResponse>("/api/account/admin/limits");
    const label = (value: number | null | undefined) =>
      value === null || value === undefined ? t.t("admin.limits.none") : String(value);
    const inputs = new Map<NumericLimit, HTMLInputElement>();
    const fields = (Object.entries(current.fields.limits) as [NumericLimit, LimitField][]).flatMap(([key, bound]) => {
      const id = `admin-${key}`;
      const input = numberInput(id, bound, current.limits.values[key]);
      inputs.set(key, input);
      return [
        element("label", { for: id }, t.t(bound.label)),
        input,
        element(
          "p",
          { class: "small muted" },
          t.t("admin.limits.range", {
            min: String(bound.min),
            max: String(bound.max),
            default: label(current.defaults[key]),
          }),
        ),
      ];
    });
    const guest = element("input", { id: "admin-limit-guest", type: "checkbox" });
    guest.checked = current.limits.values.guestSignatures;
    const exempt = element(
      "textarea",
      { id: "admin-limit-exempt", rows: "6" },
      current.limits.values.exemptDomains.join("\n"),
    );
    // A name the server knows as a time zone; the browser's own list, where it has one, is only a suggestion.
    const zone = element("input", {
      id: "admin-limit-zone",
      list: "admin-limit-zones",
      required: "",
      autocomplete: "off",
      "aria-describedby": "admin-limit-zone-help",
      value: current.limits.values.timeZone,
    });
    const zones = element(
      "datalist",
      { id: "admin-limit-zones" },
      ...(Intl.supportedValuesOf?.("timeZone") ?? []).map((name) => element("option", { value: name })),
    );
    const protocolInputs = new Map<keyof ProtocolParameters, HTMLInputElement>();
    const protocolFields = (
      Object.entries(current.fields.protocol) as [keyof ProtocolParameters, LimitField][]
    ).flatMap(([key, bound]) => {
      const id = `admin-${key}`;
      const input = numberInput(id, bound, current.limits.values.nextProtocol[key]);
      protocolInputs.set(key, input);
      return [element("label", { for: id }, t.t(bound.label)), input];
    });
    const epochs = element(
      "ul",
      {},
      ...current.epochs.map(({ epochId, protocol }) =>
        element(
          "li",
          {},
          t.t("admin.protocol.epoch", {
            epoch: epochId,
            floor: String(protocol.anonymityFloor),
            slot: String(protocol.slotMinutes),
            tickets: String(protocol.ticketsPerDevicePerWeek),
            slots: String(protocol.ticketSlotsPerAccount),
          }),
        ),
      ),
    );
    const save = element("button", { type: "button" }, t.t("admin.limits.save"));
    save.addEventListener("click", () => {
      if ([...inputs.values(), zone, ...protocolInputs.values()].some((input) => !input.reportValidity())) return;
      const values = {
        ...(readNumericFields(inputs) as Pick<LimitValues, NumericLimit>),
        guestSignatures: guest.checked,
        exemptDomains: [
          ...new Set(
            exempt.value
              .split(/\s+/)
              .map((domain) => domain.toLowerCase())
              .filter(Boolean),
          ),
        ],
        timeZone: zone.value.trim(),
        nextProtocol: readNumericFields(protocolInputs) as unknown as ProtocolParameters,
      };
      const question = t.t("admin.limits.confirm", {
        accounts: label(values.accountsPerDay),
        publications: label(values.publicationsPerDay),
      });
      void runSignedAction(
        save,
        t,
        async () => {
          if (!confirm(question)) return;
          const content = { values, expectedRevision: current.limits.revision };
          await signedPost("/api/account/admin/limits", content, (nonce) => limitsChallenge(content, nonce));
          status(t.t("admin.limits.saved"), "ok", "admin-status");
          await refreshLimits();
        },
        "admin-status",
      );
    });
    panel.replaceChildren(
      element("p", {}, t.t("admin.limits.intro")),
      element(
        "p",
        {},
        t.t("admin.limits.today", {
          accounts: String(current.today.accounts),
          publications: String(current.today.publications),
          admissions: String(current.today.admissions),
        }),
        current.today.topDomain ? ` ${t.t("admin.limits.topDomain", { ...current.today.topDomain })}` : "",
      ),
      element("label", { class: "check" }, guest, t.t("admin.limits.guest")),
      element("p", { class: "small muted" }, t.t("admin.limits.guest.help")),
      ...fields,
      element("label", { for: "admin-limit-exempt" }, t.t("admin.limits.exempt")),
      exempt,
      element("p", { class: "small muted" }, t.t("admin.limits.exempt.help")),
      element("label", { for: "admin-limit-zone" }, t.t("admin.limits.timeZone")),
      zone,
      zones,
      element("p", { class: "small muted", id: "admin-limit-zone-help" }, t.t("admin.limits.timeZone.help")),
      element("h3", {}, t.t("admin.protocol")),
      element("p", { class: "small" }, t.t("admin.protocol.intro")),
      ...protocolFields,
      epochs,
      element("div", { class: "actions" }, save),
      element(
        "ul",
        {},
        ...current.changes.map((change) =>
          element(
            "li",
            {},
            t.t("admin.limits.history", {
              day: change.day,
              accounts: label(change.values.accountsPerDay),
              publications: label(change.values.publicationsPerDay),
            }),
            change.values.admissionsPerDay === undefined
              ? ""
              : t.t("admin.limits.historyMore", {
                  admissions: label(change.values.admissionsPerDay),
                  perDomain: label(change.values.admissionsPerDomainPerDay),
                }),
          ),
        ),
      ),
    );
  };
  await refreshLimits();
  return card(t.t("admin.limits"), panel);
}

interface GroupRenewalResponse {
  generations: {
    groupId: string;
    generation: number;
    openedOn: string;
    closesBy: string | null;
    closeAtSize: number | null;
    closedOn: string | null;
    pastDate: boolean;
    members: number;
    loggedMembers: number;
  }[];
  overlapDays: { default: number; min: number; max: number };
  anonymityFloor: number;
  capacity: number;
}

/**
 * The group's generations and the renewal: no entry expires by itself; when the capacity line
 * warns, the administrator opens a new group beside the current one. One passkey prompt, logged.
 */
async function renewalCard(): Promise<HTMLElement> {
  const panel = element("div");
  const refreshRenewal = async () => {
    const current = await get<GroupRenewalResponse>("/api/account/admin/renewal");
    const open = current.generations.filter((generation) => !generation.closedOn);
    const list = element(
      "ul",
      {},
      ...current.generations.map((generation) =>
        element(
          "li",
          {},
          t.t(generation.closedOn ? "admin.renewal.closed" : "admin.renewal.open", {
            group: generation.groupId,
            opened: generation.openedOn,
            closed: generation.closedOn ?? "",
            members: String(generation.members),
            logged: String(generation.loggedMembers),
            share: ((generation.members / current.capacity) * 100).toFixed(1),
          }),
          generation.closesBy && !generation.closedOn
            ? ` ${
                // Past its day, the old group stays open while the new one is below the floor.
                generation.pastDate && current.generations[0]!.loggedMembers < current.anonymityFloor
                  ? t.t("admin.renewal.waiting", {
                      day: generation.closesBy,
                      members: String(current.generations[0]!.loggedMembers),
                      floor: String(current.anonymityFloor),
                    })
                  : t.t("admin.renewal.closing", {
                      day: generation.closesBy,
                      size: generation.closeAtSize === null ? "—" : String(generation.closeAtSize),
                    })
              }`
            : "",
        ),
      ),
    );
    if (open.length > 1) {
      panel.replaceChildren(
        element("p", {}, t.t("admin.renewal.intro")),
        list,
        element("p", {}, t.t("admin.renewal.inProgress")),
      );
      return;
    }
    const overlap = element("input", {
      id: "admin-renewal-days",
      type: "number",
      inputmode: "numeric",
      required: "",
      min: String(current.overlapDays.min),
      max: String(current.overlapDays.max),
      value: String(current.overlapDays.default),
    }) as HTMLInputElement;
    const size = element("input", {
      id: "admin-renewal-size",
      type: "number",
      inputmode: "numeric",
      min: String(current.anonymityFloor),
      max: String(current.capacity),
      value: "",
    }) as HTMLInputElement;
    const start = element("button", { type: "button" }, t.t("admin.renewal.start"));
    start.addEventListener("click", () => {
      if (!overlap.reportValidity() || !size.reportValidity()) return;
      const overlapDays = Number(overlap.value);
      const closeAtSize = size.value === "" ? null : Number(size.value);
      const question = t.t("admin.renewal.confirm", { days: String(overlapDays) });
      void runSignedAction(
        start,
        t,
        async () => {
          if (!confirm(question)) return;
          const content = { family: MEMBERS_GROUP, overlapDays, closeAtSize };
          await signedPost("/api/account/admin/renewal", { overlapDays, closeAtSize }, (nonce) =>
            renewalChallenge(content, nonce),
          );
          status(t.t("admin.renewal.started"), "ok", "admin-status");
          await refreshRenewal();
        },
        "admin-status",
      );
    });
    panel.replaceChildren(
      element("p", {}, t.t("admin.renewal.intro")),
      list,
      element(
        "label",
        { for: "admin-renewal-days" },
        t.t("admin.renewal.days", {
          required: "",
          min: String(current.overlapDays.min),
          max: String(current.overlapDays.max),
        }),
      ),
      overlap,
      element("label", { for: "admin-renewal-size" }, t.t("admin.renewal.size")),
      size,
      element("p", { class: "small muted" }, t.t("admin.renewal.size.help", { floor: String(current.anonymityFloor) })),
      element("div", { class: "actions" }, start),
    );
  };
  await refreshRenewal();
  return card(t.t("admin.renewal"), panel);
}

export async function settingsPanel(): Promise<HTMLElement> {
  const { checks } = await get<{
    checks: { label: string; healthy: boolean; lastRun: string | null; hiddenToday: number } | null;
  }>("/api/account/admin/checks");
  return element(
    "div",
    {},
    ...(checks
      ? [
          card(
            t.t("admin.checks"),
            element("p", {}, checks.label),
            element(
              "p",
              {},
              `${t.t(checks.healthy ? "admin.checks.healthy" : "admin.checks.unhealthy")} · ${t.t("admin.checks.lastRun", { when: checks.lastRun ?? "—" })} · ${t.t("admin.checks.hiddenToday", { count: checks.hiddenToday })}`,
            ),
          ),
        ]
      : []),
    await limitsCard(),
    await renewalCard(),
  );
}
