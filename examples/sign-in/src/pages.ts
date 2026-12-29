// The pages a person sees. Every value that a client or a config wrote goes
// through `html`, which escapes it.

import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

class Html {
  constructor(readonly text: string) {}
}

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const show = (value: unknown): string => (value instanceof Html ? value.text : Array.isArray(value) ? value.map(show).join("") : escape(String(value)));

const html = (parts: TemplateStringsArray, ...values: unknown[]) => new Html(parts.reduce((out, part, i) => out + show(values[i - 1]) + part));

const STYLE = new Html("body{font:16px/1.5 system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem}button{font:inherit;padding:.4rem 1rem}label{display:block}");

/** No script, no frame, no store, and no URL of ours sent on. */
export function page(status: number, title: string, body: Html, headers = new Headers()): Response {
  headers.set("content-type", "text/html; charset=utf-8");
  // No form-action: a browser applies it to the redirect after a form too, which goes to the client.
  headers.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
  headers.set("x-frame-options", "DENY");
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-content-type-options", "nosniff");
  const text = html`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>${STYLE}</style><h1>${title}</h1>${body}</html>`.text;
  return new Response(text, { status, headers });
}

/** What the person is agreeing to. On both pages, so that the second one can be read alone. */
const asking = (client: ConsentDescription, board: string) => html`
<p><strong>${client.clientName}</strong> wants to use the board <strong>${board}</strong>.</p>
<p>${client.clientDomain ? html`The app is published by <strong>${client.clientDomain}</strong>.` : "The app gave this name itself. Nobody checked it."}</p>
<p>Access goes to <strong>${client.redirectHost}</strong>.</p>
${client.redirectIsLoopback ? html`<p><strong>That is a program on this computer.</strong> Go on only if you started this sign-in yourself, just now.</p>` : ""}`;

export const consentPage = (client: ConsentDescription, board: string, handle: string, headers: Headers) =>
  page(200, "Connect an app to a board?", html`${asking(client, board)}
<p>Next, sign in with GitHub. It is asked for no permissions. This server learns which account you have, and nothing else.</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${handle}">
<button name="decision" value="approve">Continue with GitHub</button>
<button name="decision" value="deny">Cancel</button>
</form>`, headers);

export const agentPage = (client: ConsentDescription, board: string, agents: readonly string[], state: string, headers: Headers) =>
  page(200, "Which agent is this app?", html`${asking(client, board)}
<p>It will send, read and hold work as the agent you choose.</p>
<form method="post" action="/agent?state=${encodeURIComponent(state)}">
<fieldset><legend>Your agents</legend>
${agents.map((agent) => html`<label><input type="radio" name="agent" value="${agent}" required> ${agent}</label>`)}
</fieldset>
<p><button name="decision" value="approve">Connect as this agent</button>
<button name="decision" value="deny" formnovalidate>Cancel</button></p>
</form>`, headers);

export const notListedPage = (account: number, headers: Headers) =>
  page(403, "You are not on the list", html`<p>This server does not know GitHub account number <strong>${account}</strong>. Ask the person who runs it to add that number.</p>`, headers);

/** The app's own mistake, found before anyone agreed. It gets the answer only if the person sends it. */
export const refusedPage = (reason: string, back: string) =>
  page(400, "That did not work", html`<p>An app asked this server for something it cannot give: ${reason}.</p>
<p>The app takes its answers at <strong>${new URL(back).hostname}</strong>. If you know it, <a href="${back}">go back to it</a>. If not, close this page.</p>`);

export const problemPage = (status: number, message: string) =>
  page(status, "That did not work", html`<p>${message}</p><p>Go back to your app and connect again.</p>`);
