# Region pack template

1. Copy this folder to `regions/<code>/` and rename the workspace package. Match `site.region`, the folder name and the `id` of the `region` export in `src/index.ts`. Follow the [region contract](../../docs/region-guide.md).
2. Replace the sample fields, recipients, defaults, official links and undertaking. Use `FieldDefinition[]` for the catalog. Set `recommended.reasonKey` on legally recommended fields. Allow free-text recipients.
3. Add pure browser validators to `src/validators.ts` with `appliesTo`, `strength` (`checksum`, `format` or `none`) and `severity` (`block` or `warn`). Test valid and invalid examples. Keep normalisers in `src/normalizers.ts`.
4. Add labels and errors under `<region>.` in every root `locales/*.json` file. Match keys and placeholders.
5. Never edit a published undertaking: petitions record its hash. Add a new version and set `undertakingVersion`. Map each legal form to fields in [the guide](guides/guide.md) and add a JSON fixture for each, with a test that loads them as in [Portugal's](../pt/test/region.test.ts). Run `pnpm test`.

See Portugal's [fields](../pt/src/fields.ts), [recipients](../pt/src/recipients.ts), [undertaking](../pt/src/undertaking.ts), [legal texts](../pt/legal/) and [fixtures](../pt/fixtures/).

## Optional fields

Use [AreaCatalog and AddressPart](../../packages/core/src/field-model.ts).

- **Areas** — Store versioned code-to-name maps in `data/areas/<id>.json`. Return levels widest first from `registry.areaCatalog(id)`, with each level's ID, label key, code length and collection flag, plus the names and author hint key. Parent codes prefix child codes. The build serves names separately. See [Portugal's levels](../pt/src/areas.ts).
- **Addresses** — The supported parts are postal code, town and country. Return them in storage order from `registry.addressParts()`. Specify label key, autocomplete, form row and any initial text and full-value pattern. List requested parts in `address.parts`. Use a blocking `addressProblem` check for format and restrictions on country, towns or postal prefix. See [Portugal's address parts](../pt/src/address.ts).

## Tested examples

- Spanish DNI uses 8 digits and `TRWAGMYFPDXBNJZSQVHLCKE[number mod 23]`. Replace initial X, Y or Z in an NIE with 0, 1 or 2 respectively.
- Brazilian CPF uses 11 digits including two mod-11 check digits. Reject identical digits throughout.
