// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Static information pages: help topics, privacy, undertaking, legal guide, logs index, report form, errors. */
import {
  AUTOMATED_CATEGORIES,
  MODERATION_CATEGORIES,
  REPORT_DETAILS_MAX,
  REPORT_REASONS,
  type RegionPack,
  type Translator,
} from "@petitions/core";
import { boldLead, html, raw, SafeHtml, markdown } from "@petitions/rendering";
import { HELP_FIGURES, keyedSteps, stepList, type Step } from "./help-steps.ts";
import { statusRegion } from "./layout.ts";
import { progressBlock } from "./signing.ts";

const SIGNERS = "needAccount passkey phone devices securityKey confirmEmail received otherBrowser recovery lostDevice";
/** The ids of each tab's built-in questions, in page order. */
export const HELP_QUESTIONS = {
  general: ["simply", "oficial", "nao-ve", "ve", "limites"],
  signers: `${SIGNERS} deleteAccount`.split(" "),
  creators: [
    ...["text", "fields", "responsibility", "access", "publicavel", "publish"].map((key) => `criadores-${key}`),
    "compromisso",
  ],
};
export type HelpTab = keyof typeof HELP_QUESTIONS;

/** A question of the site's own: its answer is text and lists of steps, in order. */
export interface OwnQuestion {
  id: string;
  title: string;
  answer: readonly (SafeHtml | readonly Step[])[];
}
/** The site's own help in one language: what takes a built-in question's place, by id, and what ends each tab. */
export interface OwnHelp {
  replaced: Readonly<Record<string, OwnQuestion>>;
  added: Readonly<Record<HelpTab, readonly OwnQuestion[]>>;
  /** The language the added questions are in, where it is not the page's. */
  lang?: string;
}
const NO_HELP: OwnHelp = { replaced: {}, added: { general: [], signers: [], creators: [] } };

export function helpView(
  t: Translator,
  section: string,
  { officialPetitionLinks, guidePath }: Pick<RegionPack, "officialPetitionLinks" | "guidePath">,
  own: OwnHelp = NO_HELP,
): SafeHtml {
  const selected = ["geral", "assinantes", "criadores"].includes(section) ? section : "geral";
  let leads = true;
  const steps = (list: readonly Step[]) => {
    const shown = stepList(t, list, leads);
    leads = false;
    return shown;
  };
  const ownAnswer = ({ answer }: OwnQuestion) =>
    html`${answer.map((part) => (part instanceof SafeHtml ? part : steps(part)))}`;
  /** A built-in question: the site's own title and answer take its place, and `answer` keeps its links under them. */
  const question = (id: string, title: string, answer: (own?: SafeHtml) => SafeHtml) => {
    const replaced = own.replaced[id];
    return helpQuestion(id, replaced?.title ?? title, answer(replaced && ownAnswer(replaced)));
  };
  const added = (tab: HelpTab) =>
    own.added[tab].map((one) => helpQuestion(one.id, one.title, ownAnswer(one), own.lang));
  const actions: Record<string, [string, string][]> = {
    needAccount: [
      ["/", "account.noSignup.signLink"],
      ["/criar", "account.noSignup.createLink"],
    ],
    passkey: [["/conta#passkeys", "account.passkeys"]],
    phone: [["/conta", "account.title"]],
    devices: [["/conta#passkeys", "account.passkeys"]],
    securityKey: [["/conta#passkeys", "account.passkeys"]],
    recovery: [
      ["/conta#recovery", "account.recovery"],
      ["/conta#recover-account", "recovery.use"],
    ],
    lostDevice: [
      ["/conta#passkeys", "account.passkeys"],
      ["/conta#recover-account", "recovery.use"],
    ],
    deleteAccount: [["/conta#delete", "account.deleteAll"]],
    otherBrowser: [["/conta#recover-account", "recovery.use"]],
    "creator.text": [
      [guidePath, "help.law"],
      ["/criar", "create.title"],
    ],
    "creator.fields": [["/criar", "create.title"]],
    "creator.responsibility": [
      ["/conta#perfil", "account.profile"],
      ["/ajuda/compromisso", "help.undertaking"],
      ["/conta#petitions", "account.petitions"],
    ],
    "creator.access": [
      ["/conta#recovery", "account.recovery"],
      ["/ajuda?sec=assinantes#recovery", "help.recovery"],
      ["/criar", "create.title"],
    ],
    "creator.publish": [
      ["/criar", "create.title"],
      ["/conta#petitions", "account.petitions"],
    ],
  };
  const actionLabel = (href: string, key: string) => {
    const topic = t.t(key);
    if (href.startsWith("/conta")) return t.t("help.link.account", { topic });
    if (href.startsWith("/ajuda?sec=assinantes")) return t.t("help.link.signers", { topic });
    if (href.startsWith("/ajuda")) return t.t("help.link.help", { topic });
    return topic;
  };
  const renderHelpTopic = (id: string, key: string, extra: SafeHtml | string = "") =>
    question(
      id,
      t.t(`help.${key}`),
      (text) =>
        html`${text ?? html`<p>${boldLead(t.t(`help.${key}.body`))}</p>`}
        ${
          key === "recovery" && !text
            ? html`<ol>
                ${[1, 2, 3].map((step) => html`<li>${t.t(`help.recovery.step${step}`)}</li>`)}
              </ol>`
            : ""
        }
        ${
          actions[key]?.length
            ? html`<ul>
                ${actions[key]!.map(([href, label]) => html`<li><a href="${href}">${actionLabel(href, label)}</a></li>`)}
              </ul>`
            : ""
        }
        ${extra}`,
    );
  return html`<h1>${t.t("help.title")}</h1>
    <p id="return-to-create-line" class="hidden">
      <a href="/criar" id="return-to-create">${t.t("create.returnToEditor")}</a>
    </p>
    <nav class="tabs" aria-label="${t.t("help.title")}">
      ${[
        ["geral", "general"],
        ["assinantes", "signers"],
        ["criadores", "creators"],
      ].map(
        ([id, key]) =>
          html`<a href="/ajuda?sec=${id}" ${id === selected ? raw('aria-current="page"') : ""}
            >${t.t(`help.${key}`)}</a
          >`,
      )}
    </nav>
    ${
      selected === "geral"
        ? html`<p>${t.t("privacy.intro")}</p>
            ${question(
              "simply",
              t.t("help.simple.title"),
              (text) =>
                text ??
                html`<p>${t.t("help.simple.intro")}</p>
                  ${steps(keyedSteps(t, "help.simple", HELP_FIGURES))}`,
            )}
            ${question("oficial", t.t("help.official"), officialAnswer(t, officialPetitionLinks))}
            ${[
              ...(
                [
                  ["nao-ve", "cannot", 4],
                  ["ve", "can", 3],
                  ["limites", "limits", 4],
                ] as const
              ).map(([id, key, count]) =>
                question(id, t.t(`privacy.${key}`), (text) => text ?? privacyList(t, `privacy.${key}`, count)),
              ),
              ...added("general"),
            ]}
            <p class="small muted">${t.t("help.source")} <a href="/registos">${t.t("footer.logs")}</a></p>`
        : ""
    }
    ${selected === "assinantes" ? html`${[...HELP_QUESTIONS.signers.map((key) => renderHelpTopic(key, key)), ...added("signers")]}` : ""}
    ${
      selected === "criadores"
        ? html`${["text", "fields", "responsibility", "access"].map((key) => renderHelpTopic(`criadores-${key}`, `creator.${key}`))}
          ${question(
            "criadores-publicavel",
            t.t("help.creator.allowed"),
            (text) =>
              html`${text ?? html`<p>${t.t("terms.hosting.categories")}</p>`}
                <ul>
                  ${AUTOMATED_CATEGORIES.map(
                    (reason) =>
                      html`<li><a href="/termos#motivo-${reason}">${t.t(`terms.hosting.short.${reason}`)}</a></li>`,
                  )}
                </ul>
                ${text ? "" : html`<p>${t.t("terms.hosting.review")}</p>`}
                <p><a href="/termos#publicar">${t.t("help.creator.allowed.rules")}</a></p>`,
          )}
          ${renderHelpTopic("criadores-publish", "creator.publish")}
          ${[renderHelpTopic("compromisso", "undertaking", html`<p><a href="/ajuda/compromisso">${t.t("help.undertaking.read")}</a></p>`), ...added("creators")]}`
        : ""
    }`;
}

/** A help answer that shows only its question until opened; links to its id open it. */
function helpQuestion(id: string, question: string, answer: SafeHtml, lang?: string): SafeHtml {
  const attributes = lang ? html`id="${id}" lang="${lang}"` : html`id="${id}"`;
  return html`<details class="help-topic" ${attributes}>
    <summary><h2>${question}</h2></summary>
    ${answer}
  </details>`;
}

function privacyList(t: Translator, prefix: string, count: number): SafeHtml {
  return html`<ul>
    ${Array.from({ length: count }, (_, index) => html`<li>${t.t(`${prefix}.${index + 1}`)}</li>`)}
  </ul>`;
}

function privacyView(t: Translator): SafeHtml {
  const list = (prefix: string, count: number) => privacyList(t, prefix, count);
  return html`<h2>${t.t("privacy.title")}</h2>
    <p>${t.t("privacy.intro")}</p>
    <h2>${t.t("privacy.cannot")}</h2>
    ${list("privacy.cannot", 4)}
    <h2>${t.t("privacy.can")}</h2>
    ${list("privacy.can", 3)}
    <h2>${t.t("privacy.limits")}</h2>
    ${list("privacy.limits", 4)}`;
}

interface OfficialLink {
  label: Readonly<Record<string, string>>;
  url: string;
}

function officialLinks(t: Translator, links: readonly OfficialLink[]): SafeHtml {
  return html`<ul>
    ${links.map(
      (link) =>
        html`<li>
          <a href="${link.url}" rel="noopener noreferrer"
            >${link.label[t.locale] ?? Object.values(link.label)[0] ?? link.url}</a
          >
        </li>`,
    )}
  </ul>`;
}

/** The answer to General Help's "is this the official petitions site?"; the region pack supplies the links. */
const officialAnswer =
  (t: Translator, links: readonly OfficialLink[]) =>
  (text?: SafeHtml): SafeHtml =>
    text
      ? html`${text}${links.length ? officialLinks(t, links) : ""}`
      : links.length
        ? html`<p>${t.t("help.official.body")}</p>
            ${officialLinks(t, links)}`
        : html`<p>${t.t("help.official.none")}</p>`;

interface TermsInput {
  operator: { name: string; contact: string } | undefined;
  archiveDays: number;
  purgeDays: number;
  sessionHours: number;
  reportDays: number;
  /** Whether this deployment runs automated checks; the terms then say what they read and may do. */
  automatedChecks?: boolean;
  /** Where the site's code is published, so anyone who disagrees can run their own. */
  sourceUrl?: string | undefined;
  /** The site's own clauses, after the built-in ones. */
  clauses?: SafeHtml | "" | undefined;
}

/** Terms and privacy: who runs the site, who is responsible for what, what is kept, rights and hosting. */
export function termsView(t: Translator, input: TermsInput): SafeHtml {
  const contact = input.operator?.contact ?? "";
  // The scheme first: an address such as https://example.org/@team is a page, not a mailbox.
  const contactLink = contact.startsWith("https://")
    ? html`<a href="${contact}" rel="noopener noreferrer">${contact}</a>`
    : contact.includes("@")
      ? html`<a href="mailto:${contact}">${contact}</a>`
      : html`${contact}`;
  const kept = [
    t.t("terms.kept.account"),
    t.t("terms.kept.deleted"),
    t.t("terms.kept.petitions", { archiveDays: input.archiveDays, purgeDays: input.purgeDays }),
    t.t("terms.kept.email"),
    t.t("terms.kept.device", { sessionHours: input.sessionHours }),
    t.t("terms.kept.reports", { days: input.reportDays }),
    ...(input.automatedChecks ? [t.t("terms.kept.checks")] : []),
    t.t("terms.kept.moderation"),
    t.t("terms.kept.counts"),
    t.t("terms.kept.limits"),
    t.t("terms.kept.backups"),
  ];
  const builtIn = html`<h1>${t.t("terms.title")}</h1>
    <h2>${t.t("terms.who")}</h2>
    <p>
      ${
        input.operator
          ? html`${t.t("terms.who.named", { name: input.operator.name, contact: "" })}${contactLink}`
          : t.t("terms.who.missing")
      }
    </p>
    <p>${t.t("terms.who.notOfficial")} <a href="/ajuda#oficial">${t.t("terms.who.official")}</a></p>
    ${privacyView(t)}
    <h2>${t.t("terms.roles")}</h2>
    <ul>
      ${[1, 2, 3].map((role) => html`<li>${t.t(`terms.roles.${role}`)}</li>`)}
    </ul>
    <h2>${t.t("terms.kept")}</h2>
    <ul>
      ${kept.map((line) => html`<li>${line}</li>`)}
    </ul>
    <p>${t.t("terms.kept.personal")}</p>
    <h2>${t.t("terms.rights")}</h2>
    <ul>
      <li>${t.t("terms.rights.account")}</li>
      <li>${t.t("terms.rights.other")}</li>
      <li>${t.t("terms.rights.sealed")}</li>
    </ul>
    <h2 id="publicar">${t.t("terms.hosting")}</h2>
    <p>${t.t("terms.hosting.1")}</p>
    <p>${t.t("terms.hosting.categories")}</p>
    <ul id="categorias">
      ${MODERATION_CATEGORIES.map(
        (category) => html`<li id="motivo-${category}">${t.t(`terms.hosting.${category}`)}</li>`,
      )}
    </ul>
    <p>${t.t(input.automatedChecks ? "terms.hosting.2Automated" : "terms.hosting.2")}</p>
    <p>${t.t("terms.hosting.review")}</p>
    <p id="o-seu-site">
      ${t.t("terms.hosting.ownSite")}
      ${input.sourceUrl ? html`<a href="${input.sourceUrl}" rel="noopener noreferrer">${t.t("footer.source")}</a> · ` : ""}<a
        href="/ajuda#oficial"
        >${t.t("moderation.otherPlaces")}</a
      >
    </p>
    <p>${t.t("terms.noAds")}</p>`;
  return html`${builtIn}${input.clauses}`;
}

/** Renders a region guide or legal text written in Markdown with "#" headings. */
export function documentView(source: string): SafeHtml {
  const parts = source.split(/\n(?=#{1,2} )/);
  return raw(
    parts
      .map((part) => {
        const heading = /^(#{1,2}) (.+)\n?/.exec(part);
        if (!heading) return markdown(part);
        const level = heading[1]!.length;
        return `<h${level}>${html`${heading[2]!}`.value}</h${level}>\n${markdown(part.slice(heading[0].length))}`;
      })
      .join("\n"),
  );
}

/**
 * The report form. Sending needs an account: the page's script makes the same anonymous proof a signature
 * does, so a report costs a reporter real effort and names no one. Without the script nothing is sent.
 */
export function reportView(t: Translator, petition: string, title?: string): SafeHtml {
  return html`<h1>${t.t("report.title")}</h1>
    ${title ? html`<p class="report-petition">${t.t("report.about", { title })}</p>` : ""}
    <section id="report-account" class="card report-requirement" aria-labelledby="report-account-title">
      <h2 id="report-account-title">${t.t("report.account")}</h2>
      <p>${t.t("report.requirement")}</p>
      <div class="actions">
        <a class="button" href="/conta">${t.t("report.accountLink")}</a>
        <button type="button" class="secondary" id="report-have-account" hidden>${t.t("report.haveAccount")}</button>
      </div>
      <p class="small muted">${t.t("report.anonymous")}</p>
    </section>
    <form id="report-form" method="post" action="/denunciar" hidden>
      <label for="petition">${t.t("report.petition")}</label>
      <input id="petition" name="petition" value="${petition}" required maxlength="200" />
      <fieldset>
        <legend>${t.t("report.reason")}</legend>
        ${REPORT_REASONS.map((reason, index) => html`<label class="check"><input type="radio" name="reason" value="${reason}" ${index === 0 ? raw("checked") : ""} />${t.t(`report.reason.${reason}`)}</label>`)}
      </fieldset>
      <label for="details">${t.t("report.details")}</label>
      <textarea id="details" name="details" maxlength="${REPORT_DETAILS_MAX}"></textarea>
      <div class="actions">
        <button type="submit" id="report-send">${t.t("report.send")}</button>
      </div>
      <p class="small muted">${t.t("report.anonymous")}</p>
      ${progressBlock(t)} ${statusRegion()}
    </form>
    <p id="report-done" class="notice ok hidden" role="status" tabindex="-1">${t.t("report.sent")}</p>`;
}

/** What visitors of a hidden or removed petition's public addresses see. */
export function moderatedView(t: Translator, status: "hidden" | "removed", slug: string): SafeHtml {
  return html`<h1>${t.t(`moderation.${status}.title`)}</h1>
    <p>${t.t(`moderation.${status}.body`)}</p>
    <p>
      ${
        status === "hidden"
          ? html`<a href="/${slug}/retirar">${t.t("petition.withdraw")}</a>`
          : html`<a href="/ajuda#oficial">${t.t("moderation.otherPlaces")}</a>`
      }
    </p>
    <p class="actions"><a class="button secondary" href="/">${t.t("petition.backToList")}</a></p>`;
}

/** A short dead end: one title, one helpful line, and the way back to the list. */
export function messageView(t: Translator, title: string, message: string): SafeHtml {
  return html`<div class="message-page">
    <h1>${title}</h1>
    ${message && message !== title ? html`<p class="lead">${message}</p>` : ""}
    <p class="actions"><a class="button" href="/">${t.t("petition.backToList")}</a></p>
  </div>`;
}

/** The public logs; `restart`: the day the current log restarted from an archive, and the log it retired. */
export function logsView(t: Translator, restart?: { day: string; generation: number }): SafeHtml {
  return html`<h1>${t.t("logs.title")}</h1>
    <p><a href="/ajuda#simply">${t.t("help.plain")}</a> · <a href="/programadores">${t.t("footer.developers")}</a></p>
    <p>${t.t("logs.intro")}</p>
    ${
      restart
        ? html`<p>
            ${t.t("logs.restarted", { day: t.day(restart.day) })}
            <a href="/api/transparency/retired?generation=${restart.generation}">${t.t("logs.earlier")}</a> (JSON)
          </p>`
        : ""
    }
    <ul>
      <li><a href="/api/transparency">${t.t("logs.transparency")}</a> (JSON)</li>
      <li><a href="/api/tickets/keys">${t.t("logs.keys")}</a> (JSON)</li>
      <li><a href="/api/groups/members">members</a> (JSON)</li>
      <li><a href="/static/build/manifest.json">manifest.json</a></li>
    </ul>`;
}
