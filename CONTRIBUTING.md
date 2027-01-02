# Contributing to Endpaper

Thanks for helping build Endpaper. We welcome contributions from developers, booksellers, and Canadian publishing and EDI specialists — issues, documentation fixes, test cases, and code are all valuable. Participation in this project is governed by our [Code of Conduct](./CODE_OF_CONDUCT.md).

## Development workflow

Requires Node.js 22.19 or newer.

```bash
npm ci
npm run typecheck
npm test
npm run edi:demo
npm run check:oss
```

`npm run check:oss` must pass before opening a pull request. It fails on private keys and access tokens, home directory paths, private network addresses, and email addresses outside example domains. It also fails when it cannot read a file.

If you change `packages/pos` or anything it imports, rebuild the embedded till bundle with `npm run build:till --workspace @endpaper/worker` and commit the updated `packages/worker/src/pos-app.generated.ts` (`npm test` checks that it is current).

To check for terms of your own, such as a customer or host name, list them one per line in `.oss-hygiene.local` at the repository root. Git ignores that file, and the check reports where a term appears without printing it.

## Sample data policy

Endpaper is a public repository. Every test, fixture, sample, and commit must use synthetic data:

- Synthetic bookstores (for example, "Northern Leaf Books") and synthetic distributors (for example, "Maple Book Distribution")
- Valid synthetic mod-11 SANs and valid synthetic SSCC-18s
- Synthetic ISBN-13s that are structurally valid but not tied to real inventory

Never include real bookstore data, real customer PII, real supplier pricing tables, live credentials, real hostnames, or private config. If you need realistic test cases, generate them with the project's validation helpers.

## Pull requests

- Keep changes scoped and explain the behavior being changed, filling out the pull request checklist.
- Give each new or changed rule one test, at the level where a user or another system would notice it break.
- Run `npm run typecheck`, `npm test`, and `npm run check:oss` locally (plus `npm run edi:demo` when changing EDI or related flows).
- Update the relevant documentation when behavior changes.
- For an EDI rule, name its public source in [`packages/edi/SOURCES.md`](./packages/edi/SOURCES.md) and describe it in your own words.

## Licensing and CLA

Contributions are accepted under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`). By submitting a contribution you confirm you have the right to license it under AGPL-3.0.

A Contributor License Agreement (CLA) may be required to preserve dual-licensing options for commercial or managed deployments. Maintainers will tell you if a CLA is needed for your pull request.
