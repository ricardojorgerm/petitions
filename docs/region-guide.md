# Region guide

Copy the [region template](../regions/_template/README.md). A pack supplies data and pure functions. The core defines [RegionPack and createFieldRegistry](../packages/core/src/region.ts) and imports no region.

- A mismatch between `site.region`, the folder name and the pack's `id` prevents startup. The [server](../apps/server/src/region.ts) loads `region` from `regions/<id>/src/index.ts`. Set `guideFile` to the pack's guide URL and `guidePath` to its public route.
- The build resolves `#region` in `apps/client/src/region.ts` to the pack's [browser entry](../regions/_template/src/browser.ts). Export `browserRegion` with just the registry. Build it with `createFieldRegistry` from `@petitions/core/region`.
- Validators run in the browser. Publication rejects checks outside their `appliesTo` field types, including document-type checks. Signing treats them as unavailable. Field normalisers are pure. Author review does not use them, and their results are never hashed or sent.
- Add plain labels and messages to every locale with matching keys and placeholders. Provide a guide and tested fixtures for each legal form. See Portugal's [guide](../regions/pt/guides/) and [fixtures](../regions/pt/fixtures/).
