# @endpaper/playground

One web page that opens a book-trade EDI file (850, 855, 856, 810 or 997) and says in plain English what each line means and what is wrong with it. Pick a sample, paste text, or choose or drop a file up to 8 MB. Everything happens in the page: nothing is uploaded, and its content security policy allows no connections.

Build it from the repository root:

```sh
npm run playground:build
```

Then open `apps/playground/dist/index.html` in a browser. It is one self-contained file, so you can copy it to a phone or another computer and use it offline.

`src/explain.ts` holds the sentences, `src/session.ts` gathers what the page shows, and `src/app.ts` draws it. The checks themselves come from [`@endpaper/edi`](../../packages/edi/README.md).
