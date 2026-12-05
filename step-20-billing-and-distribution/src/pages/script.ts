/**
 * The browser script for the sign-in pages, served as /assets/auth.js.
 *
 * During an OAuth connection Better Auth sends the browser to these pages with
 * a signed query (it ends in &sig=...). Every request that continues the flow
 * sends that query back as `oauth_query`, which is what Better Auth's own
 * client library does, so the server knows which authorization to resume.
 */
export const PAGE_SCRIPT = String.raw`
"use strict";
const page = document.body.dataset.page;
const query = new URLSearchParams(location.search);
const oauthQuery = query.has("sig") ? location.search.slice(1) : null;
const $ = (id) => document.getElementById(id);

function say(text) { $("message").textContent = text; }

async function api(path, body) {
  const response = await fetch("/api/auth" + path, body === undefined ? {} : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(oauthQuery ? { ...body, oauth_query: oauthQuery } : body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error((data && (data.message || data.error_description)) || "Request failed (" + response.status + ")");
  return data;
}

/** Only same-site paths, so ?next= can't send anyone to another website. */
function safeNext() {
  const next = query.get("next");
  if (!next) return "/";
  // Resolve it the way the browser will (so "/\\evil.com" counts as another
  // site), then accept only our own origin.
  try {
    const url = new URL(next, location.origin);
    return url.origin === location.origin ? url.pathname + url.search + url.hash : "/";
  } catch { return "/"; }
}

/** Go wherever Better Auth says next (the OAuth flow), or back to the app. */
function follow(data) { location.assign(data && data.url ? data.url : safeNext()); }

function onSubmit(id, handler) {
  const form = $(id);
  if (!form) return;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    say("");
    const button = form.querySelector("button");
    button.disabled = true;
    try { await handler(Object.fromEntries(new FormData(form))); }
    catch (error) { say(error.message); }
    finally { button.disabled = false; }
  });
}

/** The original authorize request, to resume it after an SSO round trip. */
function authorizeUrl() {
  const keep = ["response_type", "client_id", "redirect_uri", "scope", "state",
    "code_challenge", "code_challenge_method", "resource", "prompt", "nonce"];
  const params = new URLSearchParams();
  for (const key of keep) for (const value of query.getAll(key)) params.append(key, value);
  return "/api/auth/oauth2/authorize?" + params.toString();
}

async function activeCompany() {
  const session = await api("/get-session");
  if (!session) return null;
  const companies = await api("/organization/list");
  const active = session.session.activeOrganizationId;
  return { session, companies, active: companies.find((c) => c.id === active) || null };
}

const pages = {
  "/": async () => {
    $("mcp-url").textContent = location.origin + "/mcp";
    const session = await api("/get-session");
    if (session) {
      $("who").textContent = session.user.email;
      $("signed-in").hidden = false;
      $("sign-out").addEventListener("click", async () => { await api("/sign-out", {}); location.reload(); });
    }
  },

  "/sign-in": async () => {
    $("oauth-note").hidden = !oauthQuery;
    onSubmit("sign-in-form", async ({ email, password }) =>
      follow(await api("/sign-in/email", { email, password })));
    onSubmit("sign-up-form", async ({ name, email, password }) =>
      follow(await api("/sign-up/email", { name, email, password })));
    onSubmit("sso-form", async ({ email }) => {
      const callbackURL = oauthQuery ? authorizeUrl() : safeNext();
      follow(await api("/sign-in/sso", { email, callbackURL }));
    });
  },

  "/select-company": async () => {
    const list = $("companies");
    const companies = await api("/organization/list");
    if (companies.length === 0) { say("Your account isn't in any company yet. Ask an admin to add you."); return; }
    const choose = async (company) => {
      try {
        await api("/organization/set-active", { organizationId: company.id });
        follow(await api("/oauth2/continue", { postLogin: true }));
      } catch (error) { say(error.message); }
    };
    // Nothing to choose (e.g. right after sign-up): carry on with the only company.
    if (companies.length === 1) { await choose(companies[0]); return; }
    for (const company of companies) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = company.name;
      button.addEventListener("click", () => choose(company));
      const item = document.createElement("li");
      item.append(button);
      list.append(item);
    }
  },

  "/consent": async () => {
    const clientId = query.get("client_id") || "An AI app";
    let clientName = clientId;
    try { clientName = new URL(clientId).host; } catch { /* a plain client ID */ }
    $("client").textContent = clientName;
    $("scopes").textContent = (query.get("scope") || "use your notes").split(" ").join(", ");
    // Where the authorization code goes: the detail that exposes a look-alike app.
    let redirectHost = "an unknown address";
    try { redirectHost = new URL(query.get("redirect_uri") || "").host || redirectHost; } catch { /* keep default */ }
    $("redirect-host").textContent = redirectHost;
    const state = await activeCompany();
    if (state && state.active) $("company").textContent = state.active.name;
    const decide = (accept) => async () => {
      try { follow(await api("/oauth2/consent", { accept })); } catch (error) { say(error.message); }
    };
    $("allow").addEventListener("click", decide(true));
    $("deny").addEventListener("click", decide(false));
  },

  "/accept-invite": async () => {
    const id = query.get("id") || "";
    const token = query.get("token") || "";
    const session = await api("/get-session");
    if (!session) {
      const back = "/accept-invite?id=" + encodeURIComponent(id) + "&token=" + encodeURIComponent(token);
      $("invite-sign-in").href = "/sign-in?next=" + encodeURIComponent(back);
      $("invite-need-sign-in").hidden = false;
      return;
    }
    // Better Auth only shows and accepts an invitation sent to the signed-in
    // email, and our auth hooks also require the link's secret token.
    const invitation = await api("/organization/get-invitation?id=" + encodeURIComponent(id) +
      "&token=" + encodeURIComponent(token));
    $("invite-inviter").textContent = invitation.inviterEmail;
    $("invite-company").textContent = invitation.organizationName;
    $("invite-role").textContent = invitation.role;
    $("invite").hidden = false;
    const answer = (path) => async () => {
      try {
        await api(path, { invitationId: id, token });
        $("invite").hidden = true;
        $("invite-done").hidden = false;
      } catch (error) { say(error.message); }
    };
    $("invite-accept").addEventListener("click", answer("/organization/accept-invitation"));
    $("invite-reject").addEventListener("click", answer("/organization/reject-invitation"));
  },

  "/settings/sso": async () => {
    const state = await activeCompany();
    if (!state || !state.active) { $("need-sign-in").hidden = false; return; }
    const form = $("sso-register-form");
    form.hidden = false;
    $("sso-company").textContent = state.active.name;
    const callback = () => location.origin + "/api/auth/sso/callback/" + (form.providerId.value || "<provider-id>");
    $("sso-callback").textContent = callback();
    form.providerId.addEventListener("input", () => { $("sso-callback").textContent = callback(); });
    onSubmit("sso-register-form", async ({ providerId, issuer, domain, clientId, clientSecret }) => {
      await api("/sso/register", {
        providerId, issuer, domain, organizationId: state.active.id,
        oidcConfig: { clientId, clientSecret },
      });
      form.reset();
      say("");
      $("message").textContent = "Provider registered. Staff can now use 'Sign in with your company'.";
    });
  },
};

if (pages[page]) pages[page]().catch((error) => say(error.message));
`;
