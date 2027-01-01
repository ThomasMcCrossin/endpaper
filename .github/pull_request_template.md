## What changed

<!-- Keep changes scoped and explain the behavior being changed. -->

## Tests

<!-- Give each new or changed rule one test, at the level where a user or another system would notice it break. -->

## Checklist

- [ ] Uses made-up data only (synthetic bookstores, distributors, mod-11 SANs, SSCC-18s, and ISBN-13s — no real bookstore data, customer PII, supplier pricing tables, live credentials, real hostnames, or private config)
- [ ] Each new or changed rule has one test at the level where a user or another system would notice it break
- [ ] Ran `npm run typecheck`, `npm test`, and `npm run check:oss` locally (and `npm run edi:demo` when changing EDI or related flows)
- [ ] Updated the relevant documentation for behavior changes
- [ ] If changing an EDI rule, named its public source in `packages/edi/SOURCES.md` and described it in your own words
- [ ] I have the right to license this contribution under `AGPL-3.0-only`, and understand a CLA may be requested if needed for dual-licensing
