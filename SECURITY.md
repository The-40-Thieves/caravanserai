# Security policy

This policy covers the caravanserai repository. It takes the place of the organization's default policy here.

## Reporting a vulnerability

Do not open a public issue or pull request for a security problem.

[Report it privately on GitHub](https://github.com/The-40-Thieves/caravanserai/security/advisories/new). You need a GitHub account. Only you, the maintainers and people added to the report can read it.

Include what you can:

- the commit you built from
- the part it affects: the core, the daemon, the Bun host or the Durable Object host
- steps to reproduce it, and a proof of concept if you have one
- the impact you believe it has

## What to expect

- Acknowledgement within 5 business days.
- An initial assessment within 10 business days, with a severity estimate and a plan.
- A coordinated fix. We ask for a **90-day disclosure window** from the acknowledgement, extended by agreement if a fix needs longer. We credit you unless you prefer otherwise.

## Scope

In scope: the code in this repository, and the packages built from it.

Out of scope: third-party services the project talks to (report those to their owners), denial-of-service findings that require unreasonable traffic, and social engineering of maintainers.

## No bounty

There is no bug bounty program. Reports are handled on their merits and credited.

## Supported versions

Nothing is released yet. Security fixes go to the `main` branch, and older commits are not patched. Once there are releases, only the latest one gets security fixes.

If you run a build of your own, watch the repository for [security advisories](https://github.com/The-40-Thieves/caravanserai/security/advisories) and [releases](https://github.com/The-40-Thieves/caravanserai/releases). To get a fix, build again from `main`.
