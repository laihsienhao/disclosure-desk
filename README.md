# Disclosure Desk

Disclosure Desk is a Confluence app, built on Atlassian Forge, for handling GDPR subject access requests. These are requests from a person, often a former employee, for a copy of the personal data an organisation holds about them.

You create a case with the requester's details, and the app searches the Confluence spaces you have access to for pages, blog posts and comments that mention them. Each page is kept as it was on the day of the request, so later edits do not change what goes into the response. You then go through each result with other people's names and contact details already hidden, and decide whether to disclose or withhold it. Rovo provides suggestions for you to review, such as other names the person is known by and possible exemptions. At the end, the app builds a restricted Confluence page that contains the response for the requester and a separate internal record of how the search was done.

To try it, install the app on a Confluence Cloud site with this link: [install Disclosure Desk](https://developer.atlassian.com/console/install/63fc4eea-954f-4490-b637-45fb64dc6a2b?signature=AYABeA45tD56EfGZw3o28X7n7rsAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBaynK8xQil3gC6xKAJ0IlUQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDJDUxh2jPCBahLrysAIBEIA7TU%2BdFeGy%2By3jOYHMBSGh3qQuNcecatXlK5INHAD2iSWxl%2BKb4O2k2M6w0YkwDF0ar12AUK8OoStpDYAAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgFMToyRz%2BqQVOpXGuhF3IKEAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMDgtqtpGSeSgYcOZOAgEQgDvxxwkvz0e9zdr5qrA1wdeAwlYiyGRcEyQlbd18kVDWCYZmX2TE6R5%2BcRkjp2mUhRBwzazq4jw%2FV%2FTpFgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAT037AVS8E2XVvhK2jakXxsAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAy94uCIS%2FZB%2FZ4impcCARCAO%2BvrNCttVW%2F9u%2BJrSuOmtAIeHSuYjFx8Nf6wxluHGtXbbP8df6p4FzNXH5amPRHCSiwVEo9WBltFS0pyAgAAAAAMAAAQAAAAAAAAAAAAAAAAAA1MyfqARs2NAA4PEFlgvFz%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADI9MtoPc7XF%2F%2B5Qp0toVIN%2BanEhy45FykMRTjPS3RNBlkgrM8DU0%2BDVaNu25nvFHqVJDaznqIibF9%2FDBySO1rTiTzw%3D&product=confluence). Then open Confluence settings, select Disclosure Desk and click Load sample.

No data leaves your Atlassian site.

## Architecture

```
Confluence
 ├─ Desk (confluence:globalPage, Custom UI: React + Atlaskit)  ──┐
 ├─ Settings (confluence:globalSettings, UI Kit)                 │  @forge/bridge invoke
 ├─ Rovo agent "Disclosure Assistant" (rovo:agent + 9 actions)   │
 └─ MCP server (rovo:mcp, 3 metadata-only tools)                 ▼
                                             Forge functions (Node 24, arm64)
                                              resolvers · actions · mcp · triggers
                                                         │
                         ┌───────────────────────────────┼──────────────────────────┐
                         ▼                               ▼                          ▼
              Pure TypeScript engine            Store layer (Forge KVS)     Confluence REST
              adf, detect, policy, cql,         cases, items, spans,        asUser() for content;
              deadline, pack (no Forge          runs, hold events,          asApp() only in triggers,
              imports, unit-tested offline)     snapshots, proposals,       the daily job and the
                                                audit                       all-spaces list
```

The engine in `app/src/engine/` has no Forge imports. It handles ADF flattening, span detection (subject, ambiguous first name, third-party mention, name, email, phone and ID), the redaction policy and rendering, the CQL query plan, the EU and UK deadline rules, and the ADF for the pack.

The services in `app/src/services/` cover search with pinning and coverage, the hold, review decisions and overrides, the pack build and closing a case. They are called from the resolvers for the Desk and Settings, the Rovo actions, the MCP tools, the content triggers and the daily retention job. Every resolver, action and MCP tool checks the case-team group before doing anything else, and refuses the call when no group is set.

All data is stored in Forge KVS. Items are stored as pointers (content id, pinned version, span offsets and types). Content is copied in two cases. Each comment is copied at its request-date version when it is found, because Confluence deletes comments without a trash. Pages and blog posts are copied if they change during a case.

The legal rules the engine implements, with their sources and whether each has been checked, are in `docs/legal-rules.md`.

## Repository layout

```
app/
  manifest.yml            Forge manifest: modules, functions, scopes
  src/engine/             pure logic (ADF, detection, policy, CQL, deadline, pack)
  src/services/           search, hold, review, pack, close
  src/store/              KVS repositories
  src/resolvers/          Desk and Settings backends
  src/actions/            Rovo actions
  src/mcp/                MCP tools
  src/triggers/           content events, daily retention
  src/sample/             Acme Robotics sample loader
  src/frontend/           Settings page (UI Kit)
  src/rovo/prompt.md      agent prompt
  static/desk/            Desk (Vite + React + Atlaskit)
  test/                   vitest
fixtures/acme/            fictional sample pages, comments and a hand-labelled answer key
scripts/eval.ts           detection and redaction eval against the answer key
docs/                     legal rules, privacy and support pages
```

## Development setup

You need Node 22 or later for the Forge CLI (the app itself runs on Forge's Node 24 runtime), the Forge CLI 16 or later, and an Atlassian site with Confluence and Rovo.

```sh
npm install -g @forge/cli
forge login

cd app
npm ci
npm run desk:install      # installs the Desk's own dependencies
npm run build:desk        # writes app/static/desk/build (not committed)

forge register            # first time only; writes your own app id into manifest.yml
forge deploy -e development
forge install -e development --product confluence --site <your-site>.atlassian.net
```

After installing:

1. In Confluence settings, open Disclosure Desk in the apps section. Under "1. Case team", find and choose a group you are in, then click "Save case team".
2. Optionally, under "2. Sample case", choose a space and click "Load sample". It creates the made-up Acme Robotics pages and a case for Jordan Rivers.
3. Open Disclosure Desk from Confluence's Apps menu.

Content triggers can take a minute or two to start firing after an install or upgrade.

### Development only: `DD_CASE_TEAM_GROUP`

While no case-team group is saved in Settings, the app uses the group id in the Forge environment variable `DD_CASE_TEAM_GROUP`. This lets a developer test the Desk before Settings is configured. Group membership is still checked, a blank value still refuses every call, and a group saved in Settings always takes priority over the variable. In production, set the case-team group on the Settings page.

## Tests and eval

```sh
cd app
npm test                  # backend and engine tests (vitest)
npm run typecheck         # app and scripts
npm run test:desk         # Desk UI tests
npm run eval              # detection eval on fixtures/acme; prints PASS or FAIL
forge lint
```

At the time of writing there are 560 app tests and 99 Desk tests.

The eval compares the detected spans with the hand-labelled answer key. To pass, it requires 100% subject recall, at least 95% recall for third-party emails, phones and IDs, every decoy "Jordan" flagged as ambiguous, and no contact detail left in the rendered redacted text.

Third-party name detection depends on a directory of known people. In the eval, the directory is the answer key's list of names. In the app, it is built from the authors, editors and @mentions of the content found, plus any names the case team adds under "Other people's names" on the Search step. Load sample adds the 15 fictional colleagues to the sample case. The eval also prints name recall with an empty directory, which is 0%. That is the recall for a colleague who is named only in plain text and has not been added to the directory.

## Privacy and support

See `docs/privacy.md` and `docs/support.md`.

This app does not give legal advice.
