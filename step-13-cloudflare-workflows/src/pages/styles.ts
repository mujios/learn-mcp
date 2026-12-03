/** Minimal styles for the sign-in pages; follows the reader's light or dark theme. */
export const PAGE_STYLES = `
:root { color-scheme: light dark; --accent: #2f6fde; --muted: #6b7280; --border: #c9ced6; }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, sans-serif; display: flex; justify-content: center; }
main { width: 100%; max-width: 420px; padding: 32px 16px; }
h1 { font-size: 1.5rem; margin: 0 0 16px; }
label { display: block; margin: 12px 0; font-weight: 500; }
input { display: block; width: 100%; margin-top: 4px; padding: 10px; font: inherit;
  border: 1px solid var(--border); border-radius: 8px; background: transparent; color: inherit; }
button { padding: 10px 16px; font: inherit; border: 0; border-radius: 8px; cursor: pointer;
  background: var(--accent); color: #fff; }
button.secondary { background: transparent; color: inherit; border: 1px solid var(--border); }
button.link { background: none; color: var(--accent); padding: 0; text-decoration: underline; }
button:focus-visible, input:focus-visible, a:focus-visible, summary:focus-visible {
  outline: 2px solid var(--accent); outline-offset: 2px; }
details { margin-top: 24px; }
summary { cursor: pointer; color: var(--accent); }
.row { display: flex; gap: 12px; margin-top: 16px; }
.choices { list-style: none; padding: 0; display: grid; gap: 8px; }
.choices button { width: 100%; text-align: left; }
.muted { color: var(--muted); }
code { word-break: break-all; }
#message { min-height: 1.5em; color: #d33; }
`;
