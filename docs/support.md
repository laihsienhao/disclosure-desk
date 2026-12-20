# Disclosure Desk: support

Contact: open an issue at https://github.com/laihsienhao/disclosure-desk/issues. I usually reply within a few business days. Please describe the problem, the step you were on and any error text, and do not include personal data from a case.

## Getting started

1. Install the app on your Confluence Cloud site. The Disclosure Assistant needs Rovo to be on.
2. In Confluence settings, open Disclosure Desk in the apps section. Under "1. Case team", type part of a group name, click "Find groups", choose the group whose members will run requests, and click "Save case team". Until a group is saved, nobody can open cases.
3. Optionally, under "2. Sample case", choose a space and click "Load sample". It creates made-up Acme Robotics pages and a case for Jordan Rivers. Wait until it says "Ready".
4. Open Disclosure Desk from Confluence's Apps menu.

Defaults for new cases (how long to keep a closed case, the law, whether staff names show, employee ID formats) are under "3. Defaults for new cases". To change them, edit the values and click "Save settings".

## Common questions

### The Desk says "Case team only", or Rovo says "Not authorised"

An admin has to choose a group in Settings, and you have to be in it. Being a site admin does not give access on its own.

### The Settings page says "Admins only"

Only Confluence admins can change Disclosure Desk settings.

### Load sample says "Confluence search is still catching up"

Confluence's search index can lag behind new pages. Check again in a few minutes, or click "Load sample" again, which reuses the pages it already created. The app also needs to be able to see the space you chose.

### The search found fewer results than I expected

Look at "Where the last search looked" on the Search step. It lists the spaces you cannot see. Ask a case-team member who can see them to run the search too, or ask an admin to confirm they hold nothing relevant. Pages restricted inside a space you can see cannot be found by any user's search, so an admin needs to check those. Adding aliases can also find more results, and you can add them yourself or ask Rovo to suggest some. If you loaded the sample or created pages in the last few minutes, Confluence's search index may not include them yet, so wait a minute and click "Run the search again".

### A result says "You cannot open it"

A teammate found it, but your Confluence permissions do not let you read it. The pack can only be built by someone who can read every disclosed item.

### I edited a page but no banner appeared

Content events can take a minute or two to start after the app is installed or upgraded. Reload the Desk, which compares each item's current version with its pinned version every time it loads.

### The pack says "Version from the request date unavailable"

The content was deleted before the app could keep a copy. The pack states this and does not disclose the current text in its place.

### The Send step says "The pack is out of date"

A decision or a page changed after the pack was built. Click "Update the pack". It updates the same page, so Confluence's page history keeps the earlier version.

### Which part of the pack do I send?

Send only the first part, "For the requester". The second part, "Internal record (remove before sending)", holds how you searched, what changed and who decided what. Keep it on the restricted page and remove it from whatever you export. The short note and case line above "For the requester" are also for the case team, so start your copy at that heading. Confluence's own export (PDF or Word) is under the page's ••• menu.

### What does the requester see when I withhold with "Other"?

The requester sees the text you enter in "Reason the requester sees", shown as "Other: ..." in the summary of withheld items. The description you type above it stays in the internal record for the case team.

### The Ask Rovo buttons are missing

Rovo is not on for your site or your account. Everything else in the Desk works without it.

### Colleagues' names are blacked out

Colleagues' names are hidden by default. To show them for one case, turn on "Show staff names" in Review. To change the default for new cases, use Settings.

### When is case data deleted?

After you close a case, its stored data is kept for the number of days set in Settings (30 by default). The pack page is not deleted. The privacy policy has more detail.

### Can it read Jira, attachments or other languages?

Not at the moment. The app searches pages, blog posts and comments only. It does not read attachments, and the search log and the pack both say so. You need to check attachments and Jira by hand.

## Privacy

See the privacy policy (https://laihsienhao.github.io/disclosure-desk/privacy.html). The app makes no outbound calls and keeps its data in Forge storage on Atlassian's platform. Its MCP server returns metadata only.
