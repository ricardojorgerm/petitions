// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** Architecture boundaries between the workspace packages; each rule below says what it protects. */

/** A theme may import its own files, site/ and the themes listed here. Pages may import any theme. */
const CLIENT_THEMES = {
  account: [],
  petitions: ["account"],
  membership: ["account"],
  signing: ["account", "membership"],
  moderation: ["account", "membership"],
  delivery: ["account", "membership"],
  sharing: [],
};
const LIB = "^apps/client/src/lib/";
const themesInOrder = [
  ...Object.entries(CLIENT_THEMES).map(([theme, below]) => ({
    name: `client-${theme}-in-order`,
    comment: `The browser library's ${theme}/ imports only ${["site", ...below].join(", ")} and itself (CLIENT_THEMES).`,
    severity: "error",
    from: { path: `${LIB}${theme}/` },
    to: { path: LIB, pathNot: `${LIB}(${["site", theme, ...below].join("|")})/` },
  })),
  {
    name: "client-themes-listed",
    comment: "A theme of the browser library not in CLIENT_THEMES imports only site/ and itself until it is added.",
    severity: "error",
    from: { path: `${LIB}(?!(site|${Object.keys(CLIENT_THEMES).join("|")})/)([^/]+)/` },
    to: { path: LIB, pathNot: `${LIB}(site|$2)/` },
  },
  {
    name: "library-above-the-workers",
    comment:
      "The workers, the drawing code and the protocol and review models run in workers too: they import nothing from the library.",
    severity: "error",
    from: { path: "^apps/client/src/(workers|views|protocol|review|delivery)/" },
    to: { path: LIB },
  },
];

module.exports = {
  forbidden: [
    {
      name: "pure-core-no-io",
      severity: "error",
      from: { path: "^packages/(crypto|core|sealed-forms)/src" },
      to: {
        path: "^(node:)?(fs|net|http|https|child_process|dgram|tls)(/|$)|^packages/(adapter-|rendering)|^apps/|^@petitions/(adapter-|client|rendering|server)|(^|/node_modules/)(postgres|nodemailer|hono)(/|$)",
        dependencyTypesNot: ["type-only"],
      },
    },
    {
      name: "core-not-from-client",
      severity: "error",
      from: { path: "^packages/core/src" },
      to: { path: "^apps/client|^packages/rendering|^@petitions/(client|rendering)" },
    },
    {
      name: "regions-are-data",
      severity: "error",
      from: { path: "^regions/[^/]+/src" },
      to: { path: "^packages/(adapter-|rendering)|^apps/|^@petitions/(adapter-|client|rendering|server)" },
    },
    { name: "no-circular", severity: "error", from: {}, to: { circular: true } },
    {
      name: "only-the-client-opens",
      comment: "Only the browser client makes a form's key or opens a record: nothing else imports the opening code.",
      severity: "error",
      from: {
        path: "^(apps|packages|regions)/",
        pathNot: "^(apps/client/src/|packages/crypto/src/primitives/open\\.ts$|packages/sealed-forms/src/open/)",
      },
      to: {
        path: "^packages/(sealed-forms/src/open/|crypto/src/primitives/open\\.ts$)|^@petitions/(sealed-forms|crypto)/open$",
      },
    },
    {
      name: "crypto-primitives-below-protocol",
      comment:
        "The primitives know nothing of this application: they import the SDK, libraries and themselves, never protocol/.",
      severity: "error",
      from: { path: "^packages/crypto/src/primitives/" },
      to: {
        path: "^packages/(?!sealed-forms/|crypto/src/primitives/)|^apps/|^regions/|^tools/|^@petitions/(?!sealed-forms(/|$))",
      },
    },
    {
      name: "crypto-layers-by-name",
      comment: "Outside the package, a layer's file is imported by the name package.json gives it, never by its path.",
      severity: "error",
      from: { pathNot: "^packages/crypto/" },
      to: { path: "^packages/crypto/src/(primitives|protocol)/", dependencyTypes: ["local"] },
    },
    {
      name: "server-never-imports-client",
      comment: "The server and the browser app share @petitions/rendering; the server never imports from apps/client.",
      severity: "error",
      from: { path: "^apps/server/src" },
      to: { path: "^apps/client/|^@petitions/client(/|$)" },
    },
    {
      name: "rendering-is-pure",
      comment: "Shared rendering holds no Node I/O, no keys and no browser app code: only @petitions/core and itself.",
      severity: "error",
      from: { path: "^packages/rendering/src" },
      to: {
        path: "^(node:)?(fs|net|http|https|child_process|dgram|tls)(/|$)|^packages/(?!rendering/|core/)|^apps/|^regions/|^tools/|^@petitions/(?!core(/|$)|rendering(/|$))",
      },
    },
    {
      name: "site-is-the-base",
      comment:
        "What every page or service uses (a site/ folder) imports no theme of its layer, so the shared base stays a base.",
      severity: "error",
      from: { path: "^(packages/core/src/services|apps/client/src/lib)/site/" },
      to: { path: "^(packages/core/src/services|apps/client/src/lib)/(?!site/)[^/]+/" },
    },
    ...themesInOrder,
    {
      name: "commands-not-the-server",
      comment: "An operator command does not load the server: nothing under cli/ reaches start.ts, app.ts or a route.",
      severity: "error",
      from: { path: "^apps/server/src/cli/" },
      to: { path: "^apps/server/src/(start|app)\\.ts$|^apps/server/src/routes/", reachable: true },
    },
    {
      name: "archive-offline-only",
      comment: "Export, import and recovery are operator commands: the live server never loads the archive code.",
      severity: "error",
      from: { path: "^apps/server/src/((start|app|main)\\.ts$|routes/|sub-apps/|views/)" },
      to: { path: "^apps/server/src/archive/", reachable: true },
    },
    {
      name: "sealed-forms-at-the-bottom",
      comment: "The SDK imports no other workspace package, so it can be published without them.",
      severity: "error",
      from: { path: "^packages/sealed-forms/src" },
      to: { path: "^packages/(?!sealed-forms/)|^apps/|^regions/|^tools/|^@petitions/(?!sealed-forms(/|$))" },
    },
    {
      name: "sealed-forms-no-node",
      comment: "Code that runs in a browser imports no Node built-in; only the proving files' locator may.",
      severity: "error",
      from: { path: "^packages/sealed-forms/src", pathNot: "^packages/sealed-forms/src/unique/artifacts\\.ts$" },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "sealed-forms-optional-parts-apart",
      comment: "The shared code does not load the unique-answer or signed-form parts.",
      severity: "error",
      from: { path: "^packages/sealed-forms/src/(?!unique/|signed/)" },
      to: { path: "^packages/sealed-forms/src/(unique|signed)/" },
    },
    {
      name: "sealed-forms-optional-parts-independent",
      comment: "Unique answers and signed forms do not import each other.",
      severity: "error",
      from: { path: "^packages/sealed-forms/src/(unique|signed)/" },
      to: { path: "^packages/sealed-forms/src/(unique|signed)/", pathNot: "^packages/sealed-forms/src/$1/" },
    },
    {
      name: "sealed-forms-opening-apart",
      comment: "Nothing shared can open a record: only the key holder's entry holds the private key's functions.",
      severity: "error",
      from: { path: "^packages/sealed-forms/src/(?!open/)" },
      to: { path: "^packages/sealed-forms/src/open/" },
    },
  ],
  options: {
    // npm packages and Node built-ins stay in the graph as leaves, so a rule that names one can fire.
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(^|/)(test|bench)/" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    // A workspace package is imported by name and resolved through its export map, so a rule naming a package's path
    // sees an import by name too. One the importer does not depend on stays unresolved, so a rule names both.
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "default"],
      extensions: [".ts", ".js", ".mjs", ".json"],
    },
  },
};
