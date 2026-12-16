# Verbo marketing landing page

A standalone, responsive product landing page for Verbo. It is intentionally separate from `dashboard/`, so it does not interfere with the authenticated keyboard-management dashboard.

## Preview locally

Open `index.html` in a browser, or serve this folder with any static file server.

## Deploy

Publish the `landing/` directory with any static hosting provider (for example, Cloudflare Pages, Netlify or GitHub Pages). Set the publish/output directory to `landing` and leave the build command empty.

## Notes

- The page is self-contained: HTML, CSS and JavaScript are in `index.html`.
- Google Fonts are loaded remotely; system fallbacks are included.
- Calls to action currently link to the public Verbo GitHub repository because no public APK download or product domain was specified.
- No pricing figures, customer counts or unsupported compatibility claims are published.
