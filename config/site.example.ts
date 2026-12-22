// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Operator configuration: copy to config/site.ts and edit. Inconsistent windows fail to boot. Secrets never go here:
 * SERVER_SECRET, DATABASE_URL and SMTP_URL are environment variables.
 */
import type { SiteConfigInput } from "@petitions/core";

const config: SiteConfigInput = {
  site: {
    // Displayed unchanged in every UI language, including page titles and passkey labels.
    name: "Petições",
    origin: process.env["SITE_ORIGIN"] ?? "http://localhost:3000",
    rpId: process.env["SITE_RP_ID"] ?? "localhost",
    region: "pt",
    // If you change the code, link your own published source.
    sourceUrl: "https://github.com/ricardojorgerm/petitions",
    // operator: { name: "Your association or name", contact: "privacy@your-domain.example" },
    // Interlingua, Interslavic and Toki Pona are listed in the footer only; the header keeps the first three.
    locales: ["pt-PT", "mwl", "en", "ia", "isv", "tok"],
    menuLocales: ["pt-PT", "mwl", "en"],
    defaultLocale: "pt-PT",
    // Buttons, links and bars; the page and fields; header, footer, boxes and borders. The rest of both themes
    // follows them, and the settings check refuses colours that make text hard to read. Rebuild after changing them.
    accentColor: "#355e43",
    pageColor: "#f8f7f2",
    panelColor: "#e9eee4",
    // The light theme's text, where the stylesheet's dark grey is not yours.
    // textColor: "#0d234b",
    // A ground of its own for the footer, and a band behind the home page's headline.
    // footerColor: "#0d234b",
    // bandColor: "#ddefff",
    // Colours by name: a colour setting may then give a name (accentColor: "forest") in place of #rrggbb.
    // palette: { forest: "#355e43" },
    // Your own logo (SVG) and a TrueType font for the name, as paths from config/: rebuild after changing them.
    // logo: "logo.svg",
    // The logo for the dark theme and dark surfaces.
    // logoDark: "logo-dark.svg",
    // nameFont: "name.ttf",
    // A TrueType family for all text, at weights 400 and 700; headings and titles may take their own weight (400 to
    // 800) and letter spacing (in em, -0.05 to 0).
    // textFont: { regular: "text-400.ttf", bold: "text-700.ttf", headingWeight: 700, headingTracking: -0.02 },
    // The site's name as an image (SVG) in place of the typed name, and the one for the dark theme and dark surfaces.
    // nameImage: "name.svg",
    // nameImageDark: "name-dark.svg",
    // A simpler mark (SVG) for the tab's icon and the other icons up to 64 pixels; larger ones keep the logo.
    // icon: "icon.svg",
    // A decorative image (SVG) beside the editor's first writing tip and a petition's link to the welcome tour.
    // tipImage: "tip.svg",
    // A small decorative image (SVG) in the background: beside the home page's search, and above the footer.
    // skyImage: "sky.svg",
    // A decorative image (SVG) shown when a signature is received.
    // receivedImage: "received.svg",
    // A decorative strip (SVG) above the footer and along the foot of the wide share card and the flyer.
    // footerImage: "footer.svg",
    // Each one's image for the dark theme and dark surfaces.
    // tipImageDark: "tip-dark.svg",
    // receivedImageDark: "received-dark.svg",
    // footerImageDark: "footer-dark.svg",
    // skyImageDark: "sky-dark.svg",
    // Tones of share cards and the flyer, by any name: a background, the call to action's colour on it, and `text`
    // for the words where the colour chosen for them is not yours. "light" (on the page colour) and "dark" (on the
    // accent) are built in.
    // cardTones: { light: { background: "#ddefff", highlight: "#204789" }, paper: { background: "#f2f7fc" } },
    // The tone of each: dark where unset. A flyer with a tone is that colour all over.
    // cardTone: { wide: "light", square: "dark", flyer: "paper" },
    // An illustration (SVG) on the wide card and on the square one (unset, the wide card's).
    // cardImage: "card.svg",
    // squareCardImage: "square-card.svg",
    // The whole card (SVG, 1200 × 630, its text as outlines) for links to the home page and others with no petition.
    // siteCard: "site-card.svg",
    // False leaves a part off share cards and the flyer: the signature count and its bar, the closing date, the author.
    // cardShows: { count: false, deadline: false, author: false },
    // The corners of buttons, fields, boxes and cards, in pixels (0 to 16).
    // cornerRadius: 6,
    // The logo's height beside the name, for a name height of 1.
    // logoScale: 1.5,
    // "compact" names a flow's current step in one line ("Step 1 of 3 · Details") in place of the list of steps.
    // stepStyle: "compact",
    // "solid" fills the header's "Create petition" button; unset, it is outlined.
    // createButton: "solid",
    // "open" sets groups straight on the page, with a line beside side columns, in place of boxes of panelColor.
    // panels: "open",
    // "featured" sets the home page's leading petition beside the next three, and the rest in compact rows.
    // exploreLayout: "featured",
    // "plain" writes emails in the site's colours, corners and font, with no band of accentColor behind the name.
    // emailHeader: "plain",
    // Your own texts: one Markdown file for a language, as paths from config/. A language without a file keeps the
    // built-in texts, and shows the default language's questions and clauses. A file has these sections:
    //   "# text": under "## <key>" (a key of locales/*.json), the text that takes that message's place.
    //   "# help.general", "# help.signers", "# help.creators": under "## A question", an answer added at the end of
    //     that tab. "## A question {#id}" takes the place of the built-in question with that id and keeps its links.
    //     "{steps}" at the heading's end draws the answer's numbered list as steps, each written
    //     "1. ![drawing] **Title.** Text", with one of the drawings envelope, seal, post, list, open, return, pass,
    //     mark, device, window, choice, phone, retry.
    //   "# terms": under "## A clause", a text shown after the built-in terms.
    // "![name]" before a word, any one name, draws `icon` in the line (`iconDark` in the dark theme). It fits in the
    // home page's headline (site.tagline) and in tour.welcome.lead, tour.travels.site and tour.charge.withdraw.
    // text: { "pt-PT": "text/pt-PT.md" },
    // iconDark: "icon-dark.svg",
    // What crawlers may read, as the text of /robots.txt.
    // robots: "User-agent: *\nAllow: /\n",
    // A list of the public petitions for search engines, at /sitemap.xml. Name it in `robots` for them to find it:
    // "Sitemap: https://your-domain.example/sitemap.xml".
    // sitemap: true,
  },
  fields: { allowCustom: true },
  undertakingVersion: "pt-1",
  windows: {
    ticketEpochIssuanceDays: 7,
    ticketRedemptionGraceHours: 72,
    slotMinutes: 15,
    // Normal route: sent at the next sending moment (the next slot boundary), batched with the rest.
    emailDelayMinutes: { min: 0, max: 0 },
    // The "more time" option the signer can choose: at most 24 hours.
    emailPrivateDelayMinutes: { min: 240, max: 1440 },
    rootHistoryHours: 72,
    // How long an email's link works: the browser keeps the signature this long. At most 72, at least the
    // longest delay; ticketRedemptionGraceHours and rootHistoryHours must be at least this.
    pendingSignatureHours: 72,
    challengeMinutes: 5,
    resumeTokenMinutes: 10,
    issuanceCacheMinutes: 10,
    freshSessionMinutes: 5,
    sessionHours: 12,
    // Timing rules that help only when the site cannot see addresses: 0 is off.
    identifiedWindowHours: 0,
    submitDelaySeconds: { min: 0, max: 0 },
  },
  // The smallest group a signature may be counted in.
  anonymityFloor: Number(process.env["ANONYMITY_FLOOR"] ?? 10),
  treeDepth: 24,
  rateLimits: {
    emailsPerAddressPerWeek: 10,
    // Site-wide ceilings on the emails queued in a day; withdrawal emails have their own, which signing never spends.
    signingEmailsPerDay: 50_000,
    withdrawalEmailsPerDay: 50_000,
    requestsPerIpPerMinute: 30,
    // The proof of work before a contact, an anonymous write or a publication: 0 (off) to 6; each bit doubles the wait.
    proofOfWorkBits: 2,
    // Site-wide; keep it well above the busiest day you expect (each first-time signer creates an account).
  },
  retention: {
    autoArchiveAfterCloseDays: 90,
    purgeAfterArchiveDays: 180,
    emailRateTtlDays: 7,
  },
  maxOpenDays: 365,
  maxExtensionDays: 90,
  submission: {
    maxCiphertextBytes: 16384,
    responseFloorMilliseconds: 1500,
  },
};

export default config;
