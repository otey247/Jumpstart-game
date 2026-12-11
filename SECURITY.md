# Security policy

Ground Truth live holds client workshop content. If you find a way to reach content, codes, sessions, or secrets that you should not, we want to hear about it privately.

## Report a vulnerability

Report it through GitHub's private vulnerability reporting: open this repository's **Security** tab and choose **Report a vulnerability**. Only the maintainers see the report.

Do not open a public issue, pull request, or discussion about a suspected vulnerability. If private reporting is not available to you, open an issue that asks the maintainers for a private channel and contains no details.

Include:

- what you found and what an attacker could do with it
- where: the URL path, API route, file, or Azure resource
- steps to reproduce, with the requests or a short script
- whether you saw or kept any client data, and what

The maintainers confirm receipt, work out the details with you in the private advisory, fix the issue, and publish the advisory once the fix is deployed. Tell us if you want to be credited.

## Scope

In scope:

- The application code in this repository: `apps/server`, `apps/web`, `packages/model`, and the code in `packages/content`.
- The container image built from `Dockerfile`.
- The Azure infrastructure in `infra/azure` and the workflows in `.github/workflows`, including how they grant access.
- In particular: reading or changing a workshop beyond your role, confidential notes reaching participants or other tables, guessing or bypassing join codes, session and sign-in flaws, cross-site scripting, cross-site request forgery, and exposed secrets.

Out of scope:

- Vulnerabilities in Microsoft Entra ID, Azure, or GitHub themselves. Report those to Microsoft or GitHub.
- The game content vendored under `packages/content/vendor/`. Report content issues upstream in the JSAIIP repository.
- Flaws in third-party packages, unless this app is exploitable through them. Report the package flaw to its maintainers.
- Volumetric denial of service, load testing, and spam.
- Social engineering, phishing, and physical access to people or devices running a workshop.
- Attacks that need an already compromised device or browser, or owner rights in the Azure subscription.
- Scanner output without a demonstrated impact.

## Testing rules

- Test against a local stack (`docker compose`, see `docker-compose.yml`) whenever you can. On a hosted environment, use only workshops you created and codes you issued yourself.
- Never access, change, download, or keep client workshop data. If you come across any, stop, do not copy it, and tell us what you saw.
- No denial of service, high-volume automated scanning, or social engineering.
- Keep the details private until the advisory is published.
