# Contributing to Endpaper

Thanks for helping build Endpaper. We welcome contributions from developers, booksellers, and Canadian publishing and EDI specialists — issues, documentation fixes, test cases, and code are all valuable.

## Development workflow

Requires Node.js 22.19 or newer.

```bash
npm install
npm run typecheck
npm test
npm run edi:demo
npm run check:oss
```

`npm run check:oss` must pass before opening a pull request. It guards the public repository against leaks of secrets, credentials, private tenant data, or internal references.

## Clean-room data policy

Endpaper is a public repository. Every test, fixture, sample, and commit must use synthetic data:

- Synthetic bookstores (for example, "Northern Leaf Books") and synthetic distributors (for example, "Maple Book Distribution")
- Valid synthetic mod-11 SANs and valid synthetic SSCC-18s
- Synthetic ISBN-13s that are structurally valid but not tied to real inventory

Never include real bookstore data, real customer PII, real supplier pricing tables, live credentials, real hostnames, or private config. If you need realistic test cases, generate them with the project's validation helpers.

## Pull requests

- Keep changes scoped and explain the behavior being changed.
- Add or update tests for protocol and business logic.
- Run `npm run typecheck`, `npm test`, and `npm run check:oss` locally.
- Update the relevant documentation when behavior changes.

## Licensing and CLA

Contributions are accepted under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`). By submitting a contribution you confirm you have the right to license it under AGPL-3.0.

A Contributor License Agreement (CLA) may be required to preserve dual-licensing options for commercial or managed deployments. Maintainers will tell you if a CLA is needed for your pull request.
