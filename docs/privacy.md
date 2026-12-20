# Disclosure Desk: privacy policy

Last updated: 20 December 2026. Publisher: Hsien Hao. Contact: https://github.com/laihsienhao/disclosure-desk/issues

Disclosure Desk is a Confluence Cloud app built on Atlassian Forge. An organisation's privacy team uses it to answer data subject access requests. This page describes the data the app stores, where it is stored, how long it is kept and who can see it.

## Summary

The app makes no outbound network calls and sends nothing to me or to anyone else. Everything it stores is in Forge storage inside your site's installation, and as the publisher I cannot see it. For most content, the app stores the location of personal data (content id and version) instead of a copy of the content. The two exceptions are described under "Snapshots" below. Only members of the Confluence group chosen by your admin can see case data, whether in the Desk, through Rovo or through MCP. Case data is deleted a set number of days after the case is closed.

## Who is the controller

Your organisation decides which requests to run, what to search for and what to disclose. For the personal data in a case, your organisation is the controller. Disclosure Desk is a tool your organisation runs on its own Atlassian site. I do not receive, process or have access to that data.

## What the app stores

All of this is kept in Forge key-value storage for your installation.

| Data | Why |
|---|---|
| Settings: case-team group id, retention days, default regime, the staff-names default, employee-ID patterns | To run the app the way your admin configured it. |
| Case: the subject's names, aliases, email addresses, employee or other IDs, and optionally their Atlassian account id; the regime, dates, pauses, extensions, status, case owner | To search for the subject and track the deadline. |
| Items: for each piece of content found, its content id, type, space key, title, pinned version, why it matched, the positions and types of personal data in it (offsets only, without the text), and the reviewer's decision and reason (with any reason written for the requester) | To review and build the pack without copying content. |
| Known people: display names of other people who appear around the found content, and names the case team adds to the case | To recognise and redact third-party names. |
| Search log: each query, its scope, time, who ran it and hit counts; the coverage report | To record how the search was done. |
| Hold events: content id, versions, who changed it, when, and the kind of change | To show what changed after the request. |
| Snapshots: the request-date version of every comment found, copied when it is found, because Confluence deletes comments without a trash; and the request-date version of pages and blog posts that are edited, trashed or deleted during the case | So the response can still include what existed when the request arrived. Pages and blog posts that do not change are never copied. |
| Proposals: Rovo's suggestions, with their quoted evidence and rationale, and cover letter drafts | So a reviewer can accept or reject them. |
| Audit trail: who made each decision, override or proposal outcome, and when | To show how each disclosure decision was made. |
| Sample data state: which space the fictional sample was loaded into | To make the sample loader re-runnable. |

The app does not store passwords, tokens or payment data.

## Where it is processed

- Forge functions and storage run on Atlassian's platform. Data residency follows Atlassian's Forge policies for your site.
- Content is read live from Confluence as the person using the Desk (`asUser`), so the app does not show anyone content that Confluence would not show them. The app reads as itself only to list all spaces for the coverage report, to check case-team group membership, in its content-event and daily handlers, and to create the sample pages.
- Rovo: the Disclosure Assistant runs on your organisation's own Rovo. When a case-team member asks it for help, the app's actions return case content to that member's Rovo conversation inside Atlassian. Rovo's handling of that conversation is covered by Atlassian's terms for Rovo, and this policy does not apply to it.
- MCP: the app's MCP server returns only case metadata, which is case ids, regime, status, dates, days left and counts. It does not return names, emails, titles, space keys or text. An admin has to allow external MCP access for the app before any client can connect, and the caller must be in the case team.

## Who can see what

- Case team: an admin picks one Confluence group in Settings. Only its members can open the Desk's cases, use the agent's actions or call the MCP tools, and no one can do so until a group is set. Being a site admin does not give access on its own.
- Within the case team, each person still sees only content their own Confluence permissions allow. Items they cannot read are marked "You cannot open it".
- Settings can only be changed by Confluence admins.
- The disclosure pack is a Confluence page restricted to the case team when it is created. If the restriction cannot be applied, the page is deleted.

## Retention and deletion

- After a case is closed, all of its stored data (case, items, logs, hold events, snapshots, proposals and audit trail) is kept for the retention period, which is 30 days by default and can be changed by admins in Settings. A daily job deletes the data on its first run after that period ends.
- A deletion record with the case id and the number of records deleted is kept, without any personal data.
- The pack page is not deleted. It is a normal Confluence page in your site and part of your organisation's records, and you manage it like any other page.
- The fictional sample pages are ordinary Confluence pages and can be deleted like any other.
- If you uninstall the app, Atlassian handles the removal of its Forge storage under Atlassian's platform policies.

## Requests from data subjects

If you are a person whose data may be in an organisation's Disclosure Desk cases, contact that organisation directly. I cannot see, search, correct or delete data in a customer's installation, so only the organisation can act on your request.

## Changes

I will update this page if the app's data handling changes, and change the date at the top.

## Contact

Open an issue at https://github.com/laihsienhao/disclosure-desk/issues.

This app does not give legal advice.
