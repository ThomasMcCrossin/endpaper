# Security Policy

## Reporting a vulnerability

Please report security issues privately with GitHub's [private vulnerability reporting](https://github.com/ThomasMcCrossin/endpaper/security/advisories/new). Do not open public issues, pull requests, or discussions for security bugs.

Include:

- A description of the issue and its impact
- Steps to reproduce or a minimal proof of concept using synthetic data only (no real bookstore data, customer PII, or live credentials)
- Affected version, commit, or branch
- Any suggested mitigation

Maintainers will acknowledge the report and coordinate a fix and disclosure timeline with you.

## Scope

Security-relevant areas include:

- EDI parser denial-of-service and resource exhaustion (unbounded input size, deeply nested HL hierarchies, pathological segment counts)
- Input validation for SAN, SSCC-18, ISBN-13, and numeric fields
- Checksum and validation logic correctness
- Exact-rational and integer-cent arithmetic correctness for invoices, tax, and reconciliation
- Isolation between stores in the Worker and its Durable Objects, sign-in and session boundaries, and staff role enforcement
- Per-store credential sealing (`CREDENTIAL_KEY`), SFTP host-key fingerprint verification, and refusal of private or local network addresses
- Backup export/restore isolation and holds, webhook signature verification (`x-endpaper-signature`), and HTML escaping in server-rendered admin and storefront pages

## EDI parser hardening

X12 documents are untrusted input. The X12 reader checks file size before parsing, and caps segment count and segment length as it reads. The 856 parser also limits hierarchy levels, depth and items, and the 810 and 855 parsers reject documents over 2,000 lines. Fields are validated during parsing, and documents with errors are held or rejected. Monetary and quantity calculations use exact-rational arithmetic (for 810 invoices) and integer cents (in `@endpaper/domain`) so values cannot drift or be manipulated through IEEE-754 floating-point rounding.

## Supported versions

Security fixes target the current `main` branch. Tags and older commits are best-effort only.
