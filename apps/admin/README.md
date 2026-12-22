# @endpaper/admin

The bookstore's admin screens: the EDI control plane, receiving, online orders, staff, backups and the setup wizard. Each screen is a function from data to an HTML string, with no framework, network or storage. [`@endpaper/worker`](../../packages/worker/README.md) reads the data and serves the pages.

- `src/models.ts` is the contract between the two: every type a page takes and the JSON API returns.
- Pages leave out what the signed-in role cannot do (`canSee`). The worker is what enforces it.
- `src/html.ts` escapes every value put into a page. Only markup written in this package goes in unescaped.
- `src/ui.ts` has the layout, tables, fields and status marks.
- `src/script.ts` is optional. Every action is a plain form, so the screens work without script. Script adds local times, a warning about unsaved changes, and extra order lines. Without it, times show in UTC.

Screens follow the light or dark setting of the device and fit a phone. Status is always a shape and a word as well as a colour.

Setup offers only the services that have an adapter, named in `CONNECTED_PROVIDERS` in `src/pages/setup.ts`. The rest show as "Not connected yet" and take no keys; a store that already saved one can keep it. If you host Endpaper with your own adapter, such as SMTP email, add its kind to that set.
