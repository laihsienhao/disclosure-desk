# Legal rules implemented by Disclosure Desk

This app does not give legal advice.

This file lists each legal rule the app models, where it comes from and how the engine applies it.

Each rule has one of these statuses:
- CHECKED: I read the source named, at the URL given, on the date given, and it supports the rule as written. A lawyer has not reviewed it. "via mirror" means I read the text only on a mirror site and did not read the primary publication.
- PARTLY CHECKED: part of the rule is supported, and the status line says what is still unconfirmed.
- NOT SUPPORTED: the source says something different, and the status line says what.

Last pass: 2026-12-20. legislation.gov.uk blocked automated access (a bot challenge page) and EUR-Lex returned an empty page, so UK statute text was read only through law-firm and government commentary, and the EU Regulations through the EDPB guidelines and gdpr-info.eu. Rules that depend on those secondary sources are marked. Open the primary pages in a browser before relying on the exact wording.

## EU-ART12-3: GDPR Art. 12(3), one month to respond
- Rule: respond without undue delay and within one month of receipt. This can be extended by up to two further months, with notice to the requester within the first month.
- Source: Regulation (EU) 2016/679, Art. 12(3). https://eur-lex.europa.eu/eli/reg/2016/679/oj ; text read at https://gdpr-info.eu/art-12-gdpr/ ; EDPB Guidelines 01/2022 v2.1, paragraph 157.
- Engine: `computeDeadline` with regime `EU`. The date for telling the requester about an extension (`notifyExtensionBy`) is one calendar month from receipt. Pauses do not move it and it is not rolled forward off a weekend, so after a pause it can be earlier than the due date, which is the safe side. For the same reason, the UK notice date is one month from the relevant time (UK-ART12A) with no clarification days added. The notice date is shown while a pause is open, because it does not depend on the pause. The exception is a UK case waiting for an ID or fee reply, because the reply would move the relevant time. If a long pause carries the notice date into the past, the Desk shows a warning that the date has passed. The extended date is two calendar months after the due date before any weekend roll-forward, then rolled forward itself (ROLL-FORWARD).
- Status: CHECKED 2026-12-20 against EDPB Guidelines 01/2022 v2.1 (https://www.edpb.europa.eu/system/files/2023-04/edpb_guidelines_202201_data_subject_rights_access_v2_en.pdf), paragraph 157, and Art. 12(3) via mirror gdpr-info.eu.

## EU-START-DAY: Regulation 1182/71 via EDPB Guidelines 01/2022
- Rule: the month is calculated under Regulation 1182/71, which the EDPB guidelines cite. The engine counts the receipt date as day 0, so the deadline is the same date next month.
- Source: Regulation (EEC, Euratom) No 1182/71; EDPB Guidelines 01/2022 v2.1, paragraphs 159 to 161 and examples 32 and 33.
- Note: EDPB paragraph 161 says that if the last day falls on a weekend or public holiday, the controller has until the next working day. The engine moves weekends; it does not know public holidays (see ROLL-FORWARD).
- Status: CHECKED 2026-12-20 against EDPB Guidelines 01/2022 v2.1 (URL above), paragraph 160: a request received on 5 March gives "until and including 5 April"; example 33 gives 31 August to 30 September. The text of Regulation 1182/71 itself was not read (EUR-Lex returned an empty page).

## EU-ID-PAUSE: identity and clarification pauses (EU)
- Rule: the clock is paused while the requester's identity is being verified, and while the controller waits for the requester to specify the processing the request relates to (Recital 63, where the controller processes a large quantity of information about them). The engine counts each closed `id` or `clarification` pause from the day it was asked for to the day of the reply, both days included, and adds those days to the due date. Overlapping or adjacent pauses are merged first, so a day covered by two pauses (ID and clarification asked in one email) counts once. While one is open the Desk shows "Clock stopped". A fee pause is recorded but does not move the date, because the EDPB paragraph does not mention fees, and under the EU GDPR a fee is only allowed for further copies or for manifestly unfounded or excessive requests.
- Source: EDPB Guidelines 01/2022 v2.1, paragraph 159 and example 31.
- What the EDPB says: the time limit starts when the request reaches the controller, but where the controller must communicate with the requester because of uncertainty about identity, "there may be a suspension in time until the controller has obtained the information needed", provided it asked without undue delay. The EDPB says the same applies where the controller asks the requester to specify the processing the request relates to, when the Recital 63 conditions are met. It does not say how to count the days.
- Status: PARTLY CHECKED 2026-12-20 against EDPB Guidelines 01/2022 v2.1 (URL above). The ID suspension and the Recital 63 specification suspension are supported. The inclusive day counting is the engine's choice, not stated by the EDPB. The engine does not check that the Recital 63 conditions are met; the case team records a clarification pause only when they are. The fee rule (Art. 12(5), Art. 15(3)) is from the GDPR text via mirror gdpr-info.eu, not from the EDPB paragraph.

## UK-ART12A: UK GDPR Art. 12A, the relevant time
- Rule: one calendar month from the "relevant time": the latest of the receipt of the request, the receipt of any ID requested, and the receipt of any fee requested.
- Engine: for the UK regime, a closed `id` or `fee` pause moves the start to its reply date if that is later than the receipt date. The due date is then one calendar month from that start, plus any clarification pause (UK-STOP-CLOCK). While an ID or fee pause is open, the Desk shows "Clock stopped". Example: received 1 Dec 2026, ID asked for on 1 Dec and received on 9 Dec, so the deadline is 9 Jan 2027. That is a Saturday, so the Desk shows Monday 11 Jan (ROLL-FORWARD).
- Source: UK GDPR Art. 12A, inserted by section 76 of the Data (Use and Access) Act 2025. https://www.legislation.gov.uk/eur/2016/679/article/12A
- Commencement: in force from 5 February 2026 under SI 2026/82 (Commencement No. 6 Regulations), per law-firm commentary. One source says the new time limits do not apply to requests received before that date. The Act's last provisions (complaints) came into force on 19 June 2026.
- Status: PARTLY CHECKED 2026-12-20 against Legal Lens (https://legallens.org.uk/data-use-and-access-act-2026/): "the latest of: the day the request is received, the day any reasonably requested identity information is received, and the day any permitted fee is paid." Section 76 and the 5 February 2026 date come from law-firm commentary (https://privacymatters.dlapiper.com/2026/02/uk-commencement-of-the-data-protection-provisions-in-the-data-use-and-access-act/), not from the Act or the ICO. The statutory text of Art. 12A and the example are still unread at the primary source. The example is consistent with the rule as the commentary describes it.

## UK-STOP-CLOCK: stop the clock for clarification (UK)
- Rule: the clock stops on the day clarification is requested and restarts the day after the reply arrives.
- Engine: the days a UK clarification pause was open, both ends included, are added to the due date. Overlapping clarification pauses are merged first, so a shared day counts once. When the relevant time is later than receipt (UK-ART12A), only the pause days after the relevant time count, because the month had not started before then. Example: received 1 Dec 2026, ID and clarification both asked for on 2 Dec and both answered on 9 Dec, so the deadline is 9 Jan 2027, shown as Monday 11 Jan after weekend roll-forward. UK ID and fee pauses follow UK-ART12A instead.
- Source: UK GDPR Art. 12A (section 76, Data (Use and Access) Act 2025). https://www.legislation.gov.uk/eur/2016/679/article/12A ; ICO subject access guidance https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/subject-access-requests/a-guide-to-subject-access/
- Status: PARTLY CHECKED 2026-12-20 against law-firm commentary (Legal Lens, DLA Piper, URLs above), which says a controller that reasonably needs more information to identify what is requested may ask, and the days between its question and the reply do not count. The ICO also says clarification cannot be requested on a blanket basis. The exact day boundaries (both ends included, restart the next day) and the engine's rule that pause days before a later relevant time are ignored are not confirmed. Both are the engine's own reading. The ICO guidance page itself blocked automated access.

## UK-SEARCH: reasonable and proportionate search
- Rule: the controller is expected to carry out a reasonable and proportionate search, and should be able to show what it searched.
- Source: section 78, Data (Use and Access) Act 2025 (amends UK GDPR Art. 15; Legal Lens gives Art. 15(1A)). https://www.legislation.gov.uk/ukpga/2025/18/section/78 ; GOV.UK https://www.gov.uk/guidance/data-use-and-access-act-2025-data-protection-and-privacy-changes
- Commencement: in force on Royal Assent, 19 June 2025 (s.142(2)(b)), and treated as in force since 1 January 2024, per the legislation.gov.uk commencement notes as summarised in search results and a law-firm implementation tracker.
- Status: PARTLY CHECKED 2026-12-20 against GOV.UK (URL above): "Organisations need to make reasonable and proportionate searches when responding to requests." The section number and commencement come from secondary summaries. "Should be able to show what it searched" is good practice and does not come from the statute.

## UK-DPA-S173: DPA 2018 s.173
- Rule: it is an offence to alter, deface, block, erase, destroy or conceal information with the intention of preventing its disclosure to a person who has made an access request.
- Source: Data Protection Act 2018 s.173. https://www.legislation.gov.uk/ukpga/2018/12/section/173
- Note: the offence is in s.173(3), for the persons listed in s.173(4) (starting with the controller), with defences in s.173(5). An ICO disclosure-log response says the offence is of an individual ("person"), so it would not prosecute an organisation, and that it had not prosecuted anyone under it since 2018.
- Status: PARTLY CHECKED 2026-12-20: the rule matches the section as quoted in search results and CPS guidance (https://cps.gov.uk/node/5664). I could not open the legislation.gov.uk page. Whether the Data (Use and Access) Act 2025 amended s.173 is unchecked.

## UK-DPA-SCHED2: DPA 2018 Schedule 2 exemptions
- Rule: material may be withheld where an exemption applies. The app records a withhold decision and its reason; it does not decide whether an exemption applies.
- Source: Data Protection Act 2018, Schedule 2. https://www.legislation.gov.uk/ukpga/2018/12/schedule/2
- App list (`withholdReasons`): not about subject, legal privilege, management forecast, negotiations, confidential reference. "Not about subject" is not a Schedule 2 exemption; it means the item is outside the request.
- Status: PARTLY CHECKED 2026-12-20: search results quoting legislation.gov.uk confirm legal professional privilege (para 19), management forecasting (para 22) and confidential references (para 24) are in Schedule 2. The negotiations paragraph and the third-party information provision were not confirmed, and the list has not been compared with the full Schedule.

## ART15-1: Art. 15(1)(a)-(h), information given with the copy
- Rule: alongside access to the data, the requester is entitled to: (a) the purposes; (b) the categories of data; (c) the recipients or categories of recipient; (d) the retention period or the criteria for it; (e) the rights to rectification, erasure, restriction and objection; (f) the right to complain to a supervisory authority; (g) the source, where the data was not collected from the requester; (h) automated decision-making, including profiling.
- Engine: `ART15_CHECKLIST` (`app/src/engine/pack.ts`) is the blank cover-letter template's placeholders and the Rovo cover-letter checklist.
- Source: GDPR Art. 15(1)(a)-(h), and the UK GDPR equivalent. https://eur-lex.europa.eu/eli/reg/2016/679/oj
- Note: (c) says "in particular recipients in third countries or international organisations"; (h) also covers meaningful information about the logic involved and the consequences.
- Status: CHECKED 2026-12-20 against Art. 15(1) via mirror gdpr-info.eu (https://gdpr-info.eu/art-15-gdpr/). The UK GDPR copy of Art. 15 was not read.

## ART15-2: Art. 15(2), transfer safeguards
- Rule: where personal data is transferred to a third country or an international organisation, the requester is entitled to be told of the safeguards for the transfer. This is separate from the (a)-(h) list. The app does not model it, and the author of the cover letter adds it where it applies.
- Source: GDPR Art. 15(2). https://eur-lex.europa.eu/eli/reg/2016/679/oj
- Status: CHECKED 2026-12-20 via mirror gdpr-info.eu (https://gdpr-info.eu/art-15-gdpr/): "the data subject shall have the right to be informed of the appropriate safeguards pursuant to Article 46 relating to the transfer."

## ART15-4: Art. 15(4), rights of others
- Rule: the right to a copy must not adversely affect the rights and freedoms of others. This is the basis for redacting third-party data.
- Source: GDPR Art. 15(4). https://eur-lex.europa.eu/eli/reg/2016/679/oj ; EDPB Guidelines 01/2022 v2.1, paragraphs 168 to 170.
- Note: the EDPB says the result of the balancing "should not be a refusal to provide all information", that Art. 15(4) does not apply to the (a)-(h) information, and that another person's data protection right is a typical case.
- Status: CHECKED 2026-12-20 against EDPB Guidelines 01/2022 v2.1 (URL above), paragraphs 168 to 170, and the Art. 15(4) text via mirror gdpr-info.eu.

## EDPB-CEF-2024: EDPB coordinated enforcement action on the right of access
- Claim: in 2024 the EDPB's Coordinated Enforcement Framework looked at how organisations handle the right of access, and reported common problems.
- Figures: 30 supervisory authorities took part (this includes the EDPS). 1,185 controllers responded to the questionnaire, out of 13,893 contacted. Around two thirds of authorities rated compliance from average to high. The report names seven challenges, among them lack of documented internal procedures, barriers to making a request, and inconsistent or excessive readings of the limits to the right. The report was adopted on 16 January 2025 and published on 20 January 2025.
- Source: https://www.edpb.europa.eu/system/files/2025-01/edpb_cef-report-2024_20250116_rightofaccess_en.pdf
- Status: CHECKED 2026-12-20 against the EDPB report (URL above), executive summary and section 3.1.

## Calendar-month rule (engine convention)
- Rule: the deadline is the same date next month. If that date does not exist, it is the last day of that month.
- Source: the engine's own convention. EU: EDPB Guidelines 01/2022 v2.1, paragraph 160 and examples 32 and 33. UK: ICO subject access guidance.
- Status: CHECKED for the EU 2026-12-20 against the EDPB guidelines (URL above). PARTLY CHECKED for the UK: law-firm and university summaries of the ICO guidance give the same rule (31 March gives 30 April); the ICO page itself blocked automated access.

## ROLL-FORWARD: weekends and public holidays
- Rule: if the last day falls on a weekend or public holiday, the deadline moves to the next working day.
- Engine: for both regimes, a due date or extended date on a Saturday or Sunday moves to the next Monday (`rollForwardWeekend`), and the result says so in a note, for example "2027-01-09 is a Saturday, so the due date moves to 2027-01-11". Public holidays differ by country and region, so the engine does not count them, and every result carries the note "A due date on a weekend moves to the next Monday. Public holidays are not counted, so check your local ones". If the Monday is a holiday, the real deadline is later than the one shown, which is the safe side. The extension notice date is not rolled forward (EU-ART12-3).
- Status: CHECKED 2026-12-20 for the EU against EDPB Guidelines 01/2022 v2.1 (URL above), paragraph 161: "If the last day of this time period falls on a weekend or a public holiday, the controller has until the next working day to respond." PARTLY CHECKED for the UK: the ICO guidance is reported to say the same (summaries only, not read at ico.org.uk).
