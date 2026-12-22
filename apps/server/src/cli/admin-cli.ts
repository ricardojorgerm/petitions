// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * `pnpm admin:recovery-code` (shell access only): creates the administrator account, or gives it a new recovery
 * code, and prints the code to this terminal only: nothing reaches the server's journal, logs or HTTP responses.
 * The code works once, within a day, to hand the account over to a browser. A later run removes every passkey.
 */
import { configFileUrl } from "../config-file.ts";
import { createPostgresStorage, migrate } from "@petitions/adapter-postgres";
import {
  ADMINISTRATOR_SETUP_HOURS,
  bootSettings,
  currentLimits,
  installAdministratorRecovery,
  parseSiteConfig,
  siteTimeZone,
  withSettings,
} from "@petitions/core";
import { randomBytes, toBase64Url } from "@petitions/crypto/primitives";
import { createAdministratorMaterial } from "../admin-material.ts";
import { loadRegionPack, regionPackInfo } from "../region.ts";
import { mainDatabaseUrl, runCommand } from "./run.ts";
import { errorName } from "../error-text.ts";

await runCommand({
  options: {},
  positionals: 0,
  async settings({ environment }) {
    // The site config and its region, as the server loads them: the code's expiry follows the site's clock.
    const config = parseSiteConfig((await import(configFileUrl(environment).href)).default);
    return {
      url: mainDatabaseUrl(environment),
      config,
      region: await loadRegionPack(config.site.region),
    };
  },
  async run({ url, config, region }, open) {
    const sql = open(url);
    await migrate(sql);
    const storage = createPostgresStorage(sql);
    // The account is stamped with the site's day, in the zone the administrator chose, as the server would.
    const boot = bootSettings(config);
    const context = {
      storage,
      config,
      regionPack: regionPackInfo(region),
      clock: { now: () => new Date() },
      settings: () => boot,
    };
    const { values } = await currentLimits(context);
    const settings = withSettings(boot, { timeZone: siteTimeZone(values, region.timeZone) });
    const existing = await storage.getAdministrator();
    const accountId = existing?.accountId ?? toBase64Url(randomBytes(32));
    const { material, code } = await createAdministratorMaterial(accountId);
    const { created } = await installAdministratorRecovery({ ...context, settings: () => settings }, material);
    process.stdout.write(
      [
        created
          ? "Administrator account created."
          : "Administrator account: new recovery code issued; its passkeys were removed.",
        "",
        `  ${code}`,
        "",
        `Works once, within ${ADMINISTRATOR_SETUP_HOURS} hours: on the site, open the account page, choose`,
        '"Use a recovery code", add a passkey and save the new recovery code the page makes. This one then stops working.',
        "",
      ].join("\n"),
    );
  },
  failure: (error) => `Administrator recovery code failed (${errorName(error)}). Nothing was printed to use.`,
});
