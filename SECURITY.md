# Security policy

This is the server behind the Lantern web app: the WebSocket gateway, accounts, push notifications, and hosted Lich sessions.

## Reporting a vulnerability

Please report security problems privately, not in a public issue:

**[Report a vulnerability](https://github.com/jackfperryjr/magiserver/security/advisories/new)**. This uses GitHub's private reporting, so only the maintainer sees it.

Include what you found, how to reproduce it, and what an attacker could do with it. You'll get an acknowledgement within a few days. Fixes deploy as soon as they're ready, and the advisory is published after that. Reporters are credited in the advisory unless they'd rather not be.

## Supported versions

Only what's deployed, which is the `main` branch.

## Scope

In scope:

- **The gateway:** WebSocket and HTTP endpoints, sign-in and accounts, invitations, the admin pages, push and Discord notifications, and profile sync.
- **Isolation between users:** one account reaching another's sessions, settings, logs or characters.
- **Hosted Lich sessions,** where the server's handling of them is at fault.

Out of scope:

- **DragonRealms and other Simutronics services.** Report those to Simutronics.
- **Lich itself.** Report that to the Lich project.
- **Volumetric denial-of-service against the live server.** Please describe a DoS bug instead of demonstrating it.

Please don't access other people's accounts or data while testing. Two accounts of your own are enough to show a cross-account problem.

## What's in place

- **Dependency updates:**
  - Dependabot opens a pull request for every security advisory as soon as it's published, plus weekly updates for npm packages, GitHub Actions and the Docker base image.
  - CI blocks a merge when a runtime dependency has a high or critical advisory.
- **Image scanning:** a weekly Trivy scan of the production Docker image covers OS packages, Node and Lich's Ruby gems.
- **Code and secret scanning:**
  - CodeQL scans the code on every pull request and weekly.
  - GitHub secret scanning, with push protection, keeps credentials out of the repository. Secrets live only in the host's environment.
