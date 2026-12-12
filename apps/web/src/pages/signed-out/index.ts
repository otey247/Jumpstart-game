// The page after signing out, and where a failed staff sign-in comes back to (/signed-out?error=<reason>).

import { esc } from "../../companion/basics.ts";
import { signInHref, whoAmI } from "../../app/auth.ts";
import type { Page, PageContext } from "../../app/router.ts";
import { appBarHtml, liveRegionsHtml, setTitle } from "../shared/ui.ts";

/** What a person reads for each reason the server gives for a refused sign-in. */
const SIGN_IN_PROBLEMS: Readonly<Record<string, string>> = {
  state_missing: "The sign-in took too long, or started in another tab. Try again.",
  state_invalid: "The sign-in took too long, or started in another tab. Try again.",
  provider_unavailable: "The sign-in service isn't responding. Try again in a few minutes.",
  provider_error: "The sign-in service reported a problem. Try again.",
  email_missing: "Your account doesn't share an email address, so it can't sign in here. Ask your administrator.",
  email_unverified: "Your email address isn't verified yet. Verify it with your account provider, then try again.",
  domain_not_allowed: "Accounts from your email domain can't sign in here. Use your work account.",
  tenant_not_allowed: "Accounts from your organization can't sign in here. Use your work account.",
  account_conflict: "Your account couldn't be matched to your staff profile. Ask your administrator.",
};

export function signInProblem(reason: string | null): string | null {
  if (reason === null) return null;
  return SIGN_IN_PROBLEMS[reason] ?? "Signing in didn't work. Try again.";
}

export function signedOutPage({ root, match }: PageContext): Page {
  let gone = false;
  const problem = signInProblem(match.query.get("error"));
  const title = problem ? "Sign-in didn't work" : "You're signed out";
  const body =
    problem ?? "Workshop data and preferences were removed from this device. Sign in or join again to continue.";
  setTitle(title);
  root.innerHTML = `${appBarHtml(null)}<main class="page" id="main" tabindex="-1">
  <section class="panel" aria-labelledby="page-h">
    <h1 id="page-h">${esc(title)}</h1>
    <p>${esc(body)}</p>
    <div class="row"><a class="btn btn-primary" id="sign-in" href="/">Sign in</a><a class="btn btn-secondary" href="/join">Join with a code</a></div>
  </section>
</main>${liveRegionsHtml()}`;
  // With single sign-on, go straight to the identity provider; the start page has the development form.
  whoAmI().then(
    (who) => {
      if (gone || who.offline || who.authMode !== "oidc") return;
      root.querySelector("#sign-in")?.setAttribute("href", signInHref("/"));
    },
    () => undefined,
  );
  return {
    destroy() {
      gone = true;
    },
  };
}
