# notifications-and-mail Specification

## Purpose

Define the notifications bell and the Mail screen: **one query with two renderings**, read from the
email outbox rather than from a second table. The bell shows headlines and a link to the screen that
acts on each; the mailbox shows the message. What a reader has read is kept per reader on the
control plane, so it is the same on every device the reader uses.

## Requirements

### Requirement: Announce migrations to the affected applications

The publisher's migration announcement SHALL enqueue one email per active consumer application in the chosen environment.

#### Scenario: A publisher repeats the same announcement

- WHEN the latest successor and date are submitted again
- THEN the platform SHALL reuse the notice without duplicating mail

#### Scenario: An application receives a migration or calendar message

- WHEN the reader opens the bell or Mail
- THEN the title SHALL show the original message subject without the internal delivery key
- AND the feed SHALL retain the stage and link a current migration to the recipient application's dashboard
- AND a superseded migration SHALL remain readable without offering the obsolete link

### Requirement: Show a subject without a placeholder body

The platform SHALL show a subject without a placeholder body.

#### Scenario: The reader opens it

- GIVEN a message with no body
- WHEN the reader opens it
- THEN the subject and delivery information SHALL remain visible with no substitute body text.

### Requirement: The feed is the email outbox, not a second list

The platform SHALL read the notification feed from the email outbox.

#### Scenario: The feed is built

- GIVEN business events that already emit an email
- WHEN the notification feed is built
- THEN it SHALL be read from `integration_event` where the integration is `email`
- AND there SHALL be no parallel notification table
- AND the reason SHALL be that a second list of the same facts is free to disagree with the one
  that was actually sent, and the first bug would be a bell that says something the mailbox does not

#### Scenario: A new kind of event appears

- GIVEN an outbox `kind` the portal has no title for
- WHEN it renders
- THEN it SHALL still be shown, as its own subject
- AND the feed SHALL therefore never silently drop something that was sent

### Requirement: Name what happened in the reader's terms

The platform SHALL name what happened in the reader's terms.

#### Scenario: A known kind renders

- GIVEN one of the known kinds
- WHEN its title is composed
- THEN it SHALL read as a sentence about the reader — "You requested access to X", "Someone is
  asking for access to X", "Your access to X was approved", "Your request for X was rejected",
  "Access to X is active", "Access to X was revoked"
- AND the subject SHALL be resolved to the thing's real name rather than shown as an id

#### Scenario: A tone is assigned

- GIVEN a notification
- WHEN it renders
- THEN it SHALL carry one of `ok`, `warn`, `err`, `info`
- AND an approval SHALL be `ok`, a rejection `err`, a request awaiting the reader's decision `warn`,
  and a purely informational item `info`

#### Scenario: There is something to do about it

- GIVEN a notification whose subject can be acted on
- WHEN it renders
- THEN it SHALL link to the screen that acts on it
- AND a notification about an operation on an MCP server or A2A agent SHALL link to it under its
  kind's listing (`/<application>/mcp/<id>`, `/<application>/a2a/<id>`), so the sidebar, the trail
  and the kind badge on the page it opens agree
- AND a notification with nothing to do but know SHALL carry no link rather than a link to nowhere

### Requirement: Read state is kept per reader on the control plane

The control plane SHALL persist read state per reader.

Read state is one person's fact, so it is keyed by that person. It is kept on the control plane in
`mail_read_state` (schema-024), one row per reader and outbox event, so a message read on one device
is read on every other device the same person signs in on. The rows are markers: an absent row
means unread, and nothing moves a marker between states.

#### Scenario: A reader marks one message read

- GIVEN a signed-in reader who can read a notification
- WHEN they mark it read through `POST /api/notifications/:id/read`
- THEN a marker SHALL be recorded for that reader and that event
- AND the response SHALL say how many markers were newly written
- AND marking an event that is already read SHALL be a no-op rather than an error
- AND the reason SHALL be that the bell and the mailbox must agree about one reader's state, and
  survive a reload, a new browser and a restart of the control plane

#### Scenario: One reader's marks are not another's

- GIVEN two readers who can both read the same notification
- WHEN one of them marks it read
- THEN the other SHALL still see it unread
- AND the reason SHALL be that a mark is a fact about the reader, not about the event

#### Scenario: A reader cannot mark a message they cannot read

- GIVEN a notification that belongs to an application the reader is not in
- WHEN the reader marks it read by id
- THEN the response SHALL be `404`, the same as for a message that does not exist
- AND when it is named in a bulk request, it SHALL be silently not written
- AND no marker SHALL be recorded for it
- AND naming an application the reader may not read in a mark-all request SHALL be refused with `403`

#### Scenario: Everything is marked read, up to a time

- GIVEN a reader who asks to mark everything read, optionally for one application
- WHEN the request carries an `upTo` time
- THEN every event in scope created at or before that time SHALL be marked
- AND an event created after it SHALL stay unread
- AND the reason SHALL be that a message which arrives between the feed being read and the button
  being pressed was not part of what the reader saw

#### Scenario: A browser's old read state is moved once

- GIVEN a browser that still holds read ids from before the control plane kept them
- WHEN the portal first reads the feed in that browser
- THEN the ids SHALL be sent once as a bulk mark of at most 500 ids, each of up to 200 characters
- AND the browser's copy SHALL be removed only after the control plane has accepted them
- AND a failure SHALL be shown and SHALL leave the ids in place for the next read to try again

#### Scenario: A request asks for ids and a time at once

- GIVEN a mark request
- WHEN it names both `ids` and `upTo`, or `ids` that is not a list of at most 500 strings, or an
  `upTo` that is not an ISO time
- THEN it SHALL be refused with `400`
- AND nothing SHALL be written

#### Scenario: The unread count is the whole scope's

- GIVEN a feed page of fewer items than are unread
- WHEN the feed is read
- THEN each item SHALL say whether this reader has read it
- AND `unread` SHALL count every unread event in scope, not only the items on the page
- AND the reason SHALL be that a bell showing 25 items must still say "41 unread" when there are 41

### Requirement: The bell counts unread, and answers a different question from the activity count

The platform SHALL count unread notifications independently of activity.

#### Scenario: The topbar renders

- GIVEN unread notifications and operations in flight
- WHEN the topbar renders
- THEN the bell SHALL show the count of **unread** notifications
- AND the activity control SHALL separately show the count of operations that are neither complete
  nor superseded, linking to Activity
- AND the two SHALL be understood as different questions: "what happened that I have not seen"
  versus "what is being deployed right now"

#### Scenario: The bell is opened

- GIVEN the bell
- WHEN it is activated
- THEN a popover SHALL list the most recent items, unread ones distinguished, each with its tone,
  its title, its age and its link
- AND Escape and a click outside SHALL both close it, and so SHALL following a link inside it
- AND opening the mailbox from it SHALL be a link, not a button that navigates
- AND there SHALL be no parallel toast stack

#### Scenario: Following an item marks it read first

- GIVEN an unread item in the popover
- WHEN it is activated
- THEN it SHALL be marked read, and the popover SHALL then follow its link
- AND if the mark fails, the popover SHALL stay open and show the failure instead of following the link

#### Scenario: Another tab's change arrives on the next poll

- GIVEN the same reader with two tabs of the portal open
- WHEN one tab marks items read
- THEN the other tab SHALL show them read on its next poll of the feed
- AND a change made in one surface of a tab SHALL reach the other surface of that tab at once

#### Scenario: The feed is polled

- GIVEN the portal open
- WHEN time passes
- THEN the feed SHALL be re-read on a modest interval
- AND the bound on how many items are fetched SHALL be clamped on the server

### Requirement: The bell and the mailbox are announced to assistive technology

The portal SHALL expose unread and expanded states to assistive technology.

The unread state and the disclosure are conveyed in the markup, not only by colour or by a CSS
class.

#### Scenario: Unread is said, not only shown

- GIVEN an unread item
- WHEN it is read by a screen reader
- THEN its text SHALL begin with an "Unread" marker
- AND the bell's accessible name SHALL carry the unread count

#### Scenario: The popover takes focus when it opens

- GIVEN the bell
- WHEN the popover opens
- THEN focus SHALL move into the `dialog` labelled "Notifications"
- AND when it closes with Escape, focus SHALL return to the bell

#### Scenario: A disclosure names what it controls

- GIVEN the bell or a mailbox message
- WHEN it is expanded
- THEN its `aria-expanded` SHALL be `true` and its `aria-controls` SHALL name the element it opens
- AND while it is collapsed, `aria-controls` SHALL NOT name an element that is not in the document

### Requirement: Mail is a screen in its own right

The platform SHALL give mail a dedicated screen.

#### Scenario: The Mail section is opened

- GIVEN the sidebar's untitled first group, beside Dashboard and Activity
- WHEN Mail is opened
- THEN every message for the selected application SHALL be listed with its recipients, its subject,
  its body, when it was sent and whether it has been sent yet
- AND the section's head SHALL say how many are unread rather than repeat the application's name,
  which the picker and the page head already show
- AND a message SHALL NOT show its outbox `kind`, because the subject already says it in words
- AND a message with a related screen SHALL link to it
- AND the reason it is navigable SHALL be that "what was that mail about" is a question people
  arrive with, not one they only ever reach by opening a popover first

#### Scenario: A message has not been sent yet

- GIVEN an event in `queued` or `retrying`
- WHEN it renders
- THEN it SHALL be shown as not sent yet, distinguishable from `delivered`, which SHALL read *Sent*

#### Scenario: The hint agrees with the chip

- GIVEN the Mail section, while the topbar's chip says the external systems are simulated
- WHEN its hint renders
- THEN the hint SHALL wait for a successful feed read
- AND it SHALL name the simulated transport when the feed reports it and explain that *Sent* means handed to that transport
- AND the bell footer SHALL avoid repeating the standing disclosure
- AND it SHALL NOT say that no email was sent while a message is marked *Sent*

#### Scenario: The feed has not answered yet

- GIVEN the bell's popover or the Mail section, before the first read of the feed has returned
- WHEN it renders
- THEN it SHALL show a loading placeholder rather than the empty state
- AND the reason SHALL be that "No mail yet" for as long as the request took was a false answer to
  somebody who had mail

### Requirement: Scope the feed to what the caller may read

The platform SHALL scope the feed to what the caller may read.

#### Scenario: The feed is requested

- GIVEN a signed-in user
- WHEN they read notifications
- THEN they SHALL see items for their own applications, or all of them if they are an administrator
- AND naming an application they may not read SHALL be refused

### Requirement: Identify the delivery transport

The platform SHALL identify simulated mail and distinguish real inactivity mail.

#### Scenario: An item renders

- GIVEN any notification
- WHEN it renders
- THEN only simulated transport SHALL be marked simulated
- AND the **events** SHALL be understood as real: emitted by real decisions, and surviving a restart

### Requirement: Link inactivity notices to the current recovery action

The platform SHALL address inactivity notices through the ordinary email outbox, using the publisher for an API and the consumer for a subscription.

#### Scenario: A warning, suspension or final notice is in Mail

- WHEN a reader opens the bell or Mail
- THEN the original subject and message SHALL identify the item and affected scope, with warning tone, the minimum notice period and the applicable date once assigned
- AND only the current notice SHALL link to the filtered Usage screen
- AND per-reader markers and the actual transport disclosure SHALL apply

#### Scenario: External inactivity notice

- WHEN enforcement is enabled
- THEN the outbox SHALL send current notices to enabled members of the owning application via a configured HTTPS mail relay with bearer authentication and the event ID as idempotency key
- AND failed attempts and missing recipients SHALL retry without advancing warning deadlines
- AND the mock transport SHALL never acknowledge these events
- AND disabling enforcement SHALL stop new sends and obsolete events SHALL be skipped
