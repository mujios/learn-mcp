import { PAGE_SCRIPT } from "./script";
import { PAGE_STYLES } from "./styles";

/**
 * The few pages a person sees while connecting the server from Claude or
 * ChatGPT. They are static HTML: every dynamic value is filled in by
 * /assets/auth.js with textContent, so nothing from the URL or the database
 * is ever inserted as HTML.
 */

type Page = { title: string; body: string };

const PAGES: Record<string, Page> = {
  "/": {
    title: "Stockroom notes",
    body: `
      <h1>Stockroom notes</h1>
      <p>This is an MCP server. Add <code id="mcp-url"></code> as a connector in Claude or
      ChatGPT, and they will send you here to sign in.</p>
      <p id="signed-in" hidden>Signed in as <strong id="who"></strong>.
        <button type="button" id="sign-out" class="link">Sign out</button></p>
      <ul>
        <li><a href="/sign-in">Sign in or create an account</a></li>
        <li><a href="/settings/sso">Company single sign-on (admins)</a></li>
      </ul>`,
  },
  "/sign-in": {
    title: "Sign in to Stockroom",
    body: `
      <h1>Sign in to Stockroom</h1>
      <p class="muted" id="oauth-note" hidden>An AI app wants to connect to your Stockroom notes.
        Sign in to continue.</p>
      <form id="sign-in-form">
        <label>Email <input name="email" type="email" autocomplete="email" required></label>
        <label>Password <input name="password" type="password" autocomplete="current-password"
          minlength="10" required></label>
        <button type="submit">Sign in</button>
      </form>
      <details>
        <summary>New here? Create an account</summary>
        <form id="sign-up-form">
          <label>Name <input name="name" autocomplete="name" maxlength="100" required></label>
          <label>Email <input name="email" type="email" autocomplete="email" required></label>
          <label>Password (10+ characters) <input name="password" type="password"
            autocomplete="new-password" minlength="10" required></label>
          <button type="submit">Create account</button>
        </form>
      </details>
      <details>
        <summary>Sign in with your company (SSO)</summary>
        <form id="sso-form">
          <label>Work email <input name="email" type="email" autocomplete="email" required></label>
          <button type="submit">Continue with SSO</button>
        </form>
      </details>`,
  },
  "/select-company": {
    title: "Choose a company",
    body: `
      <h1>Choose a company</h1>
      <p>Which company should this connection use? The AI app will only see that company's data.</p>
      <ul id="companies" class="choices"></ul>`,
  },
  "/consent": {
    title: "Allow access?",
    body: `
      <h1>Allow access?</h1>
      <p><strong id="client"></strong> wants to use your Stockroom notes in
        <strong id="company">your company</strong>.</p>
      <p>It will be able to: <span id="scopes"></span></p>
      <p class="muted">After you allow it, you'll be sent back to <strong id="redirect-host"></strong>.
        Only allow apps you recognise.</p>
      <div class="row">
        <button type="button" id="allow">Allow</button>
        <button type="button" id="deny" class="secondary">Deny</button>
      </div>`,
  },
  "/accept-invite": {
    title: "Join a company",
    body: `
      <h1>Join a company</h1>
      <p id="invite-need-sign-in" hidden>Sign in (or create an account) with the email address the
        invitation was sent to, and you'll come back here:
        <a id="invite-sign-in" href="/sign-in">sign in</a>.</p>
      <div id="invite" hidden>
        <p><strong id="invite-inviter"></strong> invited you to join
          <strong id="invite-company"></strong> as <strong id="invite-role"></strong>.</p>
        <div class="row">
          <button type="button" id="invite-accept">Join</button>
          <button type="button" id="invite-reject" class="secondary">No thanks</button>
        </div>
      </div>
      <p id="invite-done" hidden>Done. To use this company from Claude or ChatGPT, reconnect the
        Stockroom connector and choose it on the "Choose a company" page.</p>`,
  },
  "/settings/sso": {
    title: "Company single sign-on",
    body: `
      <h1>Company single sign-on</h1>
      <p id="need-sign-in" hidden>Sign in as a company admin first:
        <a href="/sign-in?next=/settings/sso">sign in</a>.</p>
      <form id="sso-register-form" hidden>
        <p>Register your company's OIDC identity provider (Okta, Microsoft Entra ID…) for
          <strong id="sso-company"></strong>. Staff who sign in through it join this company as
          members.</p>
        <label>Provider ID (letters, digits, dashes) <input name="providerId" required
          pattern="[a-z0-9-]{3,40}"></label>
        <label>Issuer URL <input name="issuer" type="url" required
          placeholder="https://dev-123456.okta.com/oauth2/default"></label>
        <label>Email domain <input name="domain" required placeholder="acme.com"></label>
        <label>Client ID <input name="clientId" required autocomplete="off"></label>
        <label>Client secret <input name="clientSecret" type="password" required
          autocomplete="off"></label>
        <p class="muted">In your identity provider, set the sign-in redirect URI to
          <code id="sso-callback"></code></p>
        <button type="submit">Register provider</button>
      </form>`,
  },
};

const SECURITY_HEADERS = {
  // Only our own script and styles; no inline code, no framing (clickjacking).
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  // OAuth parameters are in the query string; don't leak them to other sites.
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

function html(page: string, { title, body }: Page): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="/assets/auth.css">
  <script src="/assets/auth.js" defer></script>
</head>
<body data-page="${page}">
  <main>${body}
    <p id="message" role="alert"></p>
  </main>
</body>
</html>`;
}

/** Returns the page or asset for this path, or null if there is none. */
export function servePage(pathname: string): Response | null {
  if (pathname === "/assets/auth.js") {
    return new Response(PAGE_SCRIPT, {
      headers: { ...SECURITY_HEADERS, "content-type": "text/javascript; charset=utf-8" },
    });
  }
  if (pathname === "/assets/auth.css") {
    return new Response(PAGE_STYLES, {
      headers: { ...SECURITY_HEADERS, "content-type": "text/css; charset=utf-8" },
    });
  }
  const page = PAGES[pathname];
  if (page === undefined) return null;
  return new Response(html(pathname, page), {
    headers: { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" },
  });
}
