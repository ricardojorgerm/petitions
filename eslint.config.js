// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

// typescript-eslint strict, plus a local naming heuristic against logging secrets (see packages/sealed-forms/src/primitives/secret.ts).
import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

const noSecretLogging = {
  meta: { type: "problem", messages: { secret: "Do not log or print secret values ({{name}})." } },
  create(context) {
    const secretNames = /(secret|nullifier|privateKey|prfOutput|amk|kek|recoveryCode|identitySecret|password|token)$/i;
    return {
      CallExpression(node) {
        const callee = node.callee;
        const isLog =
          callee.type === "MemberExpression" && callee.object.type === "Identifier" && callee.object.name === "console";
        if (!isLog) return;
        // String contents are messages, not values: only check the expressions passed in.
        const expressions = node.arguments.flatMap((argument) =>
          argument.type === "Literal" ? [] : argument.type === "TemplateLiteral" ? argument.expressions : [argument],
        );
        for (const argument of expressions) {
          const text = context.sourceCode.getText(argument);
          const identifiers = text.match(/[A-Za-z_$][\w$]*/g) ?? [];
          const hit = identifiers.find((name) => secretNames.test(name));
          if (hit) context.report({ node: argument, messageId: "secret", data: { name: hit } });
        }
      },
    };
  },
};

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "data/**",
      "apps/server/static/**",
      "coverage/**",
      "test-results/**",
      "**/*.cjs",
      // Local hidden directories (caches, worktrees); only .github/ is tracked.
      ".*/**",
      "!.github/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.strict,
  {
    languageOptions: { parserOptions: { ecmaVersion: 2022, sourceType: "module" } },
    plugins: { local: { rules: { "no-secret-logging": noSecretLogging } } },
    rules: {
      "local/no-secret-logging": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-console": ["error", { allow: ["log", "warn", "error"] }],
    },
  },
  {
    // Type-aware checks flag unhandled promises in application and library code.
    files: ["{packages,apps,regions,tools}/*/src/**/*.ts"],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
    },
  },
  { files: ["**/test/**", "tests/**"], rules: { "@typescript-eslint/no-extraneous-class": "off" } },
);
