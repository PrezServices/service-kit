------------------------- MODULE EventDelivery -------------------------
(* Event delivery from a publisher's outbox to a subscriber, and the
   two-version window for events.
   One publisher, p1, writes events for one subject, s1: created (seq 1),
   changed (seq 2) and deleted (seq 3, a tombstone). Two subscribers are
   registered. x is the one whose copy is checked and y is down, so a send to it
   always throws. A second publisher, p2, has already put an event on x's queue
   whose id is e1, the id of p1's first event, for its own subject t1.
   - The write adds an outbox row and one pending delivery per registered
     subscriber in one batch. x registers at a point of its own, the join, and
     gets deliveries only for events written after it.
   - A relay run snapshots the pending deliveries, then for each one sends the
     event to the subscriber's queue and, as the next step, marks the delivery
     sent. A run can stop at any point and a send can throw. The last run
     starts after the last write and has no faults: it is the cron tick that
     follows the faults. Two runs at once are not a case of their own: a
     delivery that both send is queued twice, which is what a run that stopped
     after its send and before its mark leaves for the next run. Relays is a set
     and the real config gives it one relay: a second one takes the model past
     four million states in a minute and was not run to the end.
     next_attempt_at only delays a retry, so the model leaves it out.
   - The queue delivers in any order, redelivers when the ack is lost, and moves
     a message to the dead letter queue (dlq) after MaxAttempts retries. The dlq
     consumer records the event and never sends it again.
   - handle(event) is one atomic batch, as a D1 batch is: claim the inbox row for
     (source, id) with ON CONFLICT DO NOTHING, then run every effect gated on
     that attempt's own claim, among them the seq-guarded projection upsert with
     tombstones. The queue consumer and the join backfill both call it.
   - The join backfill reads the feed from the start, one event at a time, up to
     the head it finds, while live delivery goes on.
   Faults are counted: MaxFaults in all.
   The versions, with Scenario = "versions" (a smaller model of its own, because
   each row is sent twice):
   - A copy is one row of the outbox: an event at a version. The publisher serves
     one version of the type (1), then two (1 and 2, the window), then one again
     (2, after it retires 1). Its write adds one row per served version, with the
     same event and its own pos, and the deliveries of all of them in the same
     batch. Its relay sends each row to x as it does a row of one version.
   - x reads one version, 1 at first. handle(copy) takes a copy of the version x
     reads. A copy of another version is acked: no claim, no effect. The claim
     stays keyed on (source, id), so an event applied at one version is a
     duplicate at the other.
   - x switches to version 2 once, in one deploy, from any point of the run, after
     the publisher serves 2. The deploy sets only the version x is configured to
     read, reads. A second, persisted version, saved, is the one x last caught up
     at, and starts at 1. The catch-up is an actor of its own, enabled while reads
     is above saved: it reads the feed at version 2 from a stored cursor, cuAt, and
     gives each row to handle. That is the catch-up for a copy the queue handed to
     the code that was not reading its version: the old code acked the 2 copy and
     the new code acks the 1 copy. At the end of the feed it sets saved to reads and
     clears the cursor. It can be killed at any step, a restart, and then the next
     run starts from the stored cursor, which is at or below where the run was,
     because a run saves its cursor only when it stops.
   - In this scenario x is registered from the start, so there is no join backfill: the
     catch-up is the only reread of the feed.
   - x switches only when every event the publisher wrote before it served 2 has
     been applied or recorded. Such an event has a row at version 1 and none at
     version 2, so nothing can bring it back after x reads 2.
   - The publisher retires version 1 only when x reads 2: no live subscriber reads
     1. The kit reads no other service, so it does not check this, and it is a
     precondition here.
   The constants hold the rejected designs, each seen failing in variants.sh. The
   value after = is the design.
   Inbox = "pair" keys the inbox on (source, id). "id" keys it on the id alone,
   "pair-version" adds the version, "none" has no inbox. Gate = "attempt" gates
   each effect on the claim made by this attempt. "row" gates it on any inbox row
   for the event, so a duplicate passes. Projection = "seq" writes only when the
   event is newer. "blind" always writes. Delete = "tombstone" keeps the row with
   its seq and no personal data. "remove" deletes the row. Rows = "batch" writes
   the deliveries with the outbox row. "after" writes them in a step of its own.
   Relay = "rows" sends then marks and goes on after a throw. "stop" ends the run
   at the first throw. "mark-first" marks, then sends. Backfill = "after-join"
   starts the backfill once x is registered. "before-join" lets it start earlier.
   Dlq = "record" records what it takes. "drop" only removes it.
   VRows = "batch" writes every served version's row in one batch. "split" writes
   them in steps of their own. Unread = "ack" acks a copy of a version x does not
   read, with no claim. "claim" claims it first. "apply" takes it as if x read it.
   Catchup = "stored" runs the catch-up from a stored cursor and saves the version at
   its end, and a kill restarts it. "none" is the first design: switch, ack the copy
   and go on. "save-first" saves the version before the reread, so a kill leaves
   nothing to restart. "no-restart" never runs a killed catch-up again. Cutover = "settled" switches once the events
   written before the window are applied or recorded. "any" switches at once.
   Retire = "no-reader" retires version 1 when x reads 2. "any" retires it at once.
   Not modelled: the queue's retention (a message gone after 24 hours on Workers
   Free, 172800 seconds on the design), the page size of the feed and the 100 rows
   a run takes for each subscriber, a third version (service-kit contract check refuses it) and a
   subscriber that switches back. The first is why bootstrap asks for Workers Paid. *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Relays, MaxFaults, MaxAttempts,
          Inbox, Gate, Projection, Delete, Rows, Relay, Backfill, Dlq,
          Scenario, VRows, Unread, Catchup, Cutover, Retire

None == "none"
\* joinPos before x has joined. A pos is a number, and TLC does not compare a number with a string.
Never == 99
Backfiller == "bf"
\* The catch-up after a switch: its pc is idle, run or, with Catchup = "no-restart", dead.
Catcher == "cu"
Actors == Relays \cup {Backfiller, Catcher}

Versioned == Scenario = "versions"
Subs == IF Versioned THEN {"x"} ELSE {"x", "y"}
Down == Subs \cap {"y"}

Event(src, id, subject, seq, deleted) ==
  [source |-> src, id |-> id, subject |-> subject, seq |-> seq, deleted |-> deleted]

\* A copy is a row of the outbox: an event at a version.
Copy(ev, v) == [ev |-> ev, ver |-> v]

AllWritten == <<Event("p1", "e1", "s1", 1, FALSE),
                Event("p1", "e2", "s1", 2, FALSE),
                Event("p1", "e3", "s1", 3, TRUE)>>
Written == SubSeq(AllWritten, 1, IF Versioned THEN 2 ELSE 3)
Foreign == Event("p2", "e1", "t1", 1, FALSE)
Others == IF Versioned THEN {} ELSE {Foreign}
\* A row per served version, and two versions are served at most.
MaxRows == IF Versioned THEN 2 * Len(Written) ELSE Len(Written)
Pos == 1..MaxRows
Events == {Written[k] : k \in 1..Len(Written)} \cup Others
Copies == {Copy(ev, v) : ev \in Events, v \in {1, 2}}
Subjects == {"s1", "t1"}

VARIABLES feed, joinPos, staged, st, everSent, nw, left, served,
          todo, runs, inflight, pc,
          queue, attempts, dlq, recorded,
          inbox, applied, dups, proj, misread, reads, saved, cuAt, bfAt, faults

\* The publisher: the outbox rows in pos order, how long the feed was when x
\* joined, the positions whose deliveries are not written yet (Rows = "after"
\* only), each delivery's status by pos and subscriber, the deliveries a send
\* reached, how many events were written, the versions of the event whose other
\* rows are not written yet (VRows = "split" only) and the versions it serves.
pubVars == <<feed, joinPos, staged, st, everSent, nw, left, served>>
\* The relay runs: the snapshot each holds, how many runs each started and the
\* delivery between its send and its mark.
relayVars == <<todo, runs, inflight>>
\* The subscriber's queue, its dead letter queue and the events the dlq recorded.
queueVars == <<queue, attempts, dlq, recorded>>
\* The subscriber's inbox keys, how many times each event's effects ran (2 is
\* "twice or more"), the events answered duplicate, its projection by subject,
\* whether it ever ran the effects of a copy of a version it does not read, the
\* version it is configured to read, the version it last caught up at and the
\* catch-up's stored cursor.
handleVars == <<inbox, applied, dups, proj, misread, reads, saved, cuAt>>
vars == <<pubVars, relayVars, queueVars, handleVars, pc, bfAt, faults>>

Absent == [seq |-> 0, deleted |-> FALSE, pii |-> FALSE]

Init ==
  /\ feed = <<>>
  /\ joinPos = IF Versioned THEN 0 ELSE Never
  /\ staged = {}
  /\ st = [k \in Pos |-> [s \in Subs |-> "none"]]
  /\ everSent = {}
  /\ nw = 0
  /\ left = {}
  /\ served = {1}
  /\ todo = [r \in Relays |-> {}]
  /\ runs = [r \in Relays |-> 0]
  /\ inflight = [r \in Relays |-> None]
  /\ pc = [a \in Actors |-> IF Versioned /\ a = Backfiller THEN "done" ELSE "idle"]
  /\ queue = {Copy(f, 1) : f \in Others}
  /\ attempts = [c \in Copies |-> 0]
  /\ dlq = {}
  /\ recorded = {}
  /\ inbox = {}
  /\ applied = [ev \in Events |-> 0]
  /\ dups = {}
  /\ proj = [s \in Subjects |-> Absent]
  /\ misread = FALSE
  /\ reads = 1
  /\ saved = 1
  /\ cuAt = 0
  /\ bfAt = 0
  /\ faults = 0

PubDone == nw = Len(Written) /\ left = {} /\ staged = {} /\ joinPos # Never

\* A relay has two runs: a first that can fault, and a last, the tick after the faults.
Runs == 2

\* Where a relay run ends: its last run leaves it done, any other leaves it idle.
Rest(r) == IF runs[r] = Runs THEN "done" ELSE "idle"

-----------------------------------------------------------------------------
\* The publisher.

OldestOf(vs) == IF 1 \in vs THEN 1 ELSE 2

\* The rows of an event for the versions in vs, oldest first.
RowsOf(ev, vs) == IF vs = {1, 2} THEN <<Copy(ev, 1), Copy(ev, 2)>> ELSE <<Copy(ev, OldestOf(vs))>>

\* The deliveries of the rows at the positions in ps: one per registered subscriber.
DeliveriesFor(ps) ==
  [k \in Pos |->
     IF k \in ps
       THEN [s \in Subs |-> IF s \in Down \/ joinPos # Never THEN "pending" ELSE "none"]
       ELSE st[k]]

\* The write of an event: one row per served version in one batch, and with Rows =
\* "batch" the deliveries of every one of them. VRows = "split" writes only the
\* oldest row and leaves the others to WriteRest.
Write ==
  /\ nw < Len(Written)
  /\ staged = {}
  /\ left = {}
  /\ LET new == IF VRows = "split"
                  THEN <<Copy(Written[nw + 1], OldestOf(served))>>
                  ELSE RowsOf(Written[nw + 1], served)
         ps == (Len(feed) + 1)..(Len(feed) + Len(new))
     IN /\ feed' = feed \o new
        /\ left' = IF VRows = "split" THEN served \ {OldestOf(served)} ELSE {}
        /\ IF Rows = "batch"
             THEN /\ st' = DeliveriesFor(ps)
                  /\ UNCHANGED staged
             ELSE /\ staged' = staged \cup ps
                  /\ UNCHANGED st
  /\ nw' = nw + 1
  /\ UNCHANGED <<joinPos, everSent, served, relayVars, queueVars, handleVars, pc, bfAt, faults>>

\* VRows = "split": the row of the other version, in a batch of its own.
WriteRest ==
  /\ left # {}
  /\ LET p == Len(feed) + 1
     IN /\ feed' = Append(feed, Copy(Written[nw], OldestOf(left)))
        /\ IF Rows = "batch"
             THEN /\ st' = DeliveriesFor({p})
                  /\ UNCHANGED staged
             ELSE /\ staged' = staged \cup {p}
                  /\ UNCHANGED st
  /\ left' = {}
  /\ UNCHANGED <<joinPos, everSent, nw, served, relayVars, queueVars, handleVars, pc, bfAt, faults>>

\* Rows = "after": the deliveries of the rows the outbox already has.
AddRows ==
  /\ staged # {}
  /\ st' = DeliveriesFor(staged)
  /\ staged' = {}
  /\ UNCHANGED <<feed, joinPos, everSent, nw, left, served, relayVars, queueVars, handleVars, pc, bfAt, faults>>

\* x is registered. Events written from now on get a delivery for it.
Join ==
  /\ joinPos = Never
  /\ joinPos' = Len(feed)
  /\ UNCHANGED <<feed, staged, st, everSent, nw, left, served, relayVars, queueVars, handleVars, pc, bfAt, faults>>

\* The publisher deploys version 2 beside version 1.
OpenWindow ==
  /\ Versioned
  /\ served = {1}
  /\ served' = {1, 2}
  /\ UNCHANGED <<feed, joinPos, staged, st, everSent, nw, left, relayVars, queueVars, handleVars, pc, bfAt, faults>>

\* The publisher removes version 1. Rows already written keep their deliveries.
RetireOldest ==
  /\ Versioned
  /\ served = {1, 2}
  /\ (Retire = "any" \/ reads = 2)
  /\ served' = {2}
  /\ UNCHANGED <<feed, joinPos, staged, st, everSent, nw, left, relayVars, queueVars, handleVars, pc, bfAt, faults>>

-----------------------------------------------------------------------------
\* The relay.

Start(r) ==
  /\ pc[r] = "idle"
  /\ runs[r] < Runs
  /\ (runs[r] + 1 = Runs) => PubDone
  /\ todo' = [todo EXCEPT ![r] = {rw \in Pos \X Subs : st[rw[1]][rw[2]] = "pending"}]
  /\ runs' = [runs EXCEPT ![r] = @ + 1]
  /\ pc' = [pc EXCEPT ![r] = "run"]
  /\ UNCHANGED <<pubVars, inflight, queueVars, handleVars, bfAt, faults>>

\* Send the event of one delivery to its subscriber's queue.
Send(r) ==
  /\ pc[r] = "run"
  /\ Relay # "mark-first"
  /\ \E rw \in todo[r] :
       /\ rw[2] \notin Down
       /\ queue' = queue \cup {feed[rw[1]]}
       /\ everSent' = everSent \cup {rw}
       /\ todo' = [todo EXCEPT ![r] = @ \ {rw}]
       /\ inflight' = [inflight EXCEPT ![r] = rw]
  /\ pc' = [pc EXCEPT ![r] = "mark"]
  /\ UNCHANGED <<feed, joinPos, staged, st, nw, left, served, runs, attempts, dlq, recorded,
                 handleVars, bfAt, faults>>

\* The write that marks the delivery sent.
Mark(r) ==
  /\ pc[r] = "mark"
  /\ st' = [st EXCEPT ![inflight[r][1]][inflight[r][2]] = "sent"]
  /\ inflight' = [inflight EXCEPT ![r] = None]
  /\ pc' = [pc EXCEPT ![r] = "run"]
  /\ UNCHANGED <<feed, joinPos, staged, everSent, nw, left, served, todo, runs, queueVars,
                 handleVars, bfAt, faults>>

\* A send throws: the delivery stays pending. Relay = "stop" ends the run there.
AfterThrow(r, rw) ==
  IF Relay = "stop"
    THEN /\ todo' = [todo EXCEPT ![r] = {}]
         /\ pc' = [pc EXCEPT ![r] = Rest(r)]
    ELSE /\ todo' = [todo EXCEPT ![r] = @ \ {rw}]
         /\ UNCHANGED pc

\* The subscriber is down, so every send to it throws.
SendThrowsDown(r) ==
  /\ pc[r] = "run"
  /\ Relay # "mark-first"
  /\ \E rw \in todo[r] : rw[2] \in Down /\ AfterThrow(r, rw)
  /\ UNCHANGED <<pubVars, runs, inflight, queueVars, handleVars, bfAt, faults>>

\* A send to a subscriber that is up throws once: a fault, never in a last run.
SendThrowsOnce(r) ==
  /\ pc[r] = "run"
  /\ Relay # "mark-first"
  /\ runs[r] < Runs
  /\ faults < MaxFaults
  /\ \E rw \in todo[r] : rw[2] \notin Down /\ AfterThrow(r, rw)
  /\ faults' = faults + 1
  /\ UNCHANGED <<pubVars, runs, inflight, queueVars, handleVars, bfAt>>

\* Relay = "mark-first": mark the delivery sent, then send. The send to a
\* subscriber that is down throws after the mark.
MarkThenSend(r) ==
  /\ pc[r] = "run"
  /\ Relay = "mark-first"
  /\ \E rw \in todo[r] :
       /\ st' = [st EXCEPT ![rw[1]][rw[2]] = "sent"]
       /\ todo' = [todo EXCEPT ![r] = @ \ {rw}]
       /\ IF rw[2] \in Down
            THEN UNCHANGED <<queue, everSent>>
            ELSE /\ queue' = queue \cup {feed[rw[1]]}
                 /\ everSent' = everSent \cup {rw}
  /\ UNCHANGED <<feed, joinPos, staged, nw, left, served, runs, inflight, pc, attempts, dlq, recorded,
                 handleVars, bfAt, faults>>

\* The run stops where it is: after a send and before its mark, or between two
\* deliveries. A fault, never in a last run.
Crash(r) ==
  /\ pc[r] \in {"run", "mark"}
  /\ runs[r] < Runs
  /\ faults < MaxFaults
  /\ todo' = [todo EXCEPT ![r] = {}]
  /\ inflight' = [inflight EXCEPT ![r] = None]
  /\ pc' = [pc EXCEPT ![r] = "idle"]
  /\ faults' = faults + 1
  /\ UNCHANGED <<pubVars, runs, queueVars, handleVars, bfAt>>

Finish(r) ==
  /\ pc[r] = "run"
  /\ todo[r] = {}
  /\ pc' = [pc EXCEPT ![r] = Rest(r)]
  /\ UNCHANGED <<pubVars, relayVars, queueVars, handleVars, bfAt, faults>>

-----------------------------------------------------------------------------
\* The subscriber: handle(copy).

KeyOf(c) ==
  IF Inbox = "id" THEN <<"", c.ev.id>>
  ELSE IF Inbox = "pair-version" THEN <<c.ev.source, c.ev.id, c.ver>>
  ELSE <<c.ev.source, c.ev.id>>

\* The row a change writes. A tombstone has deleted and no personal data.
RowOf(ev) == [seq |-> ev.seq, deleted |-> ev.deleted, pii |-> ~ev.deleted]
NewRow(ev) == IF ev.deleted /\ Delete = "remove" THEN Absent ELSE RowOf(ev)

Projected(row, ev) == IF Projection = "blind" \/ ev.seq > row.seq THEN NewRow(ev) ELSE row

\* One batch: the claim, then every effect gated on it. A duplicate is the event
\* whose key the inbox already has. A copy of a version x does not read is acked
\* before all of it: Unread = "claim" claims it first, and "apply" does not look.
Handle(c) ==
  LET ev == c.ev
      reading == c.ver = reads \/ Unread = "apply"
      claims == Inbox = "none" \/ KeyOf(c) \notin inbox
      applies == reading /\ (claims \/ Gate = "row")
  IN /\ inbox' = IF Inbox = "none" \/ ~(reading \/ Unread = "claim")
                   THEN inbox
                   ELSE inbox \cup {KeyOf(c)}
     /\ applied' = IF applies THEN [applied EXCEPT ![ev] = IF @ < 2 THEN @ + 1 ELSE 2] ELSE applied
     /\ dups' = IF reading /\ ~applies THEN dups \cup {ev} ELSE dups
     /\ proj' = IF applies
                  THEN [proj EXCEPT ![ev.subject] = Projected(@, ev)]
                  ELSE proj
     /\ misread' = (misread \/ (applies /\ c.ver # reads))

\* The queue consumer takes any message in the queue.
Receive(c) ==
  /\ c \in queue
  /\ \/ \* handle answers applied, duplicate, ignored or poison, and the message is acked.
        /\ Handle(c)
        /\ queue' = queue \ {c}
        /\ UNCHANGED <<attempts, dlq, faults>>
     \/ \* The batch commits and the ack is lost, so the queue delivers the message again.
        /\ faults < MaxFaults
        /\ Handle(c)
        /\ faults' = faults + 1
        /\ UNCHANGED <<queue, attempts, dlq>>
     \/ \* handle answers retryable. After MaxAttempts the message goes to the dlq.
        /\ faults < MaxFaults
        /\ faults' = faults + 1
        /\ IF attempts[c] + 1 >= MaxAttempts
             THEN /\ queue' = queue \ {c}
                  /\ dlq' = dlq \cup {c}
                  /\ attempts' = [attempts EXCEPT ![c] = 0]
             ELSE /\ attempts' = [attempts EXCEPT ![c] = @ + 1]
                  /\ UNCHANGED <<queue, dlq>>
        /\ UNCHANGED <<inbox, applied, dups, proj, misread>>
  /\ UNCHANGED <<pubVars, relayVars, recorded, pc, bfAt, reads, saved, cuAt>>

\* The dlq consumer.
Record ==
  /\ \E c \in dlq :
       /\ dlq' = dlq \ {c}
       /\ recorded' = IF Dlq = "drop" THEN recorded ELSE recorded \cup {c}
  /\ UNCHANGED <<pubVars, relayVars, queue, attempts, handleVars, pc, bfAt, faults>>

\* The event was applied, or a dead letter consumer recorded a copy of it.
Accounted(ev) == applied[ev] >= 1 \/ \E c \in recorded : c.ev = ev

\* The events the publisher wrote before it served version 2: each has a row at
\* version 1 and none at version 2, so a copy of it is the only way to get it.
Settled ==
  \A k \in 1..Len(feed) :
    (feed[k].ver = 1 /\ ~(\E j \in 1..Len(feed) : feed[j].ev = feed[k].ev /\ feed[j].ver = 2))
      => Accounted(feed[k].ev)

\* The deploy that makes x read version 2. It sets the configured version and nothing
\* else, so the version x saved stays 1 until a catch-up has read the feed at 2. With
\* Catchup = "none" there is no catch-up and the deploy saves the version too.
Switch ==
  /\ Versioned
  /\ reads = 1
  /\ 2 \in served
  /\ (Cutover = "any" \/ Settled)
  /\ reads' = 2
  /\ saved' = IF Catchup = "none" THEN 2 ELSE saved
  /\ UNCHANGED <<pubVars, relayVars, queueVars, pc, bfAt, inbox, applied, dups, proj, misread, cuAt, faults>>

-----------------------------------------------------------------------------
\* The join backfill. It reads the feed at the version x reads: a row of another version
\* is not in what it gets.

BackfillStart ==
  /\ pc[Backfiller] = "idle"
  /\ (Backfill = "before-join" \/ joinPos # Never)
  /\ pc' = [pc EXCEPT ![Backfiller] = "run"]
  /\ UNCHANGED <<pubVars, relayVars, queueVars, handleVars, bfAt, faults>>

BackfillStep ==
  /\ pc[Backfiller] = "run"
  /\ bfAt < Len(feed)
  /\ IF feed[bfAt + 1].ver = reads
       THEN Handle(feed[bfAt + 1])
       ELSE UNCHANGED <<inbox, applied, dups, proj, misread>>
  /\ bfAt' = bfAt + 1
  /\ UNCHANGED <<pubVars, relayVars, queueVars, pc, faults, reads, saved, cuAt>>

BackfillEnd ==
  /\ pc[Backfiller] = "run"
  /\ bfAt = Len(feed)
  /\ pc' = [pc EXCEPT ![Backfiller] = "done"]
  /\ UNCHANGED <<pubVars, relayVars, queueVars, handleVars, bfAt, faults>>

-----------------------------------------------------------------------------
\* The catch-up after the switch: a run of the feed at the version x reads, from the
\* stored cursor, while x is configured for a version above the one it saved. A row of
\* another version is not in what it gets.

CatchStart ==
  /\ Versioned
  /\ Catchup # "none"
  /\ pc[Catcher] = "idle"
  /\ reads > saved
  /\ pc' = [pc EXCEPT ![Catcher] = "run"]
  /\ saved' = IF Catchup = "save-first" THEN reads ELSE saved
  /\ UNCHANGED <<pubVars, relayVars, queueVars, inbox, applied, dups, proj, misread, reads, cuAt, bfAt, faults>>

CatchStep ==
  /\ pc[Catcher] = "run"
  /\ cuAt < Len(feed)
  /\ IF feed[cuAt + 1].ver = reads
       THEN Handle(feed[cuAt + 1])
       ELSE UNCHANGED <<inbox, applied, dups, proj, misread>>
  /\ cuAt' = cuAt + 1
  /\ UNCHANGED <<pubVars, relayVars, queueVars, pc, bfAt, faults, reads, saved>>

\* The end of the feed: the version is saved and the cursor cleared in one write.
CatchEnd ==
  /\ pc[Catcher] = "run"
  /\ cuAt = Len(feed)
  /\ pc' = [pc EXCEPT ![Catcher] = "idle"]
  /\ saved' = reads
  /\ cuAt' = 0
  /\ UNCHANGED <<pubVars, relayVars, queueVars, inbox, applied, dups, proj, misread, reads, bfAt, faults>>

\* The run stops where it is: a restart, a budget, a retryable event. Its cursor was saved
\* at some point at or below where it was, so the next run starts there. A fault.
\* Catchup = "no-restart": nothing runs it again.
CatchKill ==
  /\ pc[Catcher] = "run"
  /\ faults < MaxFaults
  /\ pc' = [pc EXCEPT ![Catcher] = IF Catchup = "no-restart" THEN "dead" ELSE "idle"]
  /\ cuAt' \in 0..cuAt
  /\ faults' = faults + 1
  /\ UNCHANGED <<pubVars, relayVars, queueVars, inbox, applied, dups, proj, misread, reads, saved, bfAt>>

-----------------------------------------------------------------------------
\* Every actor has finished and both queues are empty. The catch-up is not running, and
\* either x saved the version it reads or the catch-up is dead and nothing will run it.
Quiet ==
  /\ PubDone
  /\ \A r \in Relays : pc[r] = "done"
  /\ pc[Backfiller] = "done"
  /\ pc[Catcher] # "run"
  /\ (saved = reads \/ pc[Catcher] = "dead")
  /\ queue = {}
  /\ dlq = {}

Done == Quiet /\ UNCHANGED vars

Next ==
  \/ Done
  \/ Write \/ WriteRest \/ AddRows \/ Join \/ OpenWindow \/ RetireOldest
  \/ \E r \in Relays : Start(r) \/ Send(r) \/ Mark(r) \/ SendThrowsDown(r) \/ SendThrowsOnce(r)
                       \/ MarkThenSend(r) \/ Crash(r) \/ Finish(r)
  \/ \E c \in queue : Receive(c)
  \/ Record
  \/ Switch
  \/ BackfillStart \/ BackfillStep \/ BackfillEnd
  \/ CatchStart \/ CatchStep \/ CatchEnd \/ CatchKill

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
Expected == {feed[k].ev : k \in 1..Len(feed)} \cup Others

\* No subscriber runs the effects of one (source, id) twice, whatever the version of
\* the copy and wherever the switch falls.
NoEventAppliedTwice == \A ev \in Events : applied[ev] <= 1

\* An event answered duplicate was applied before. The same id from another
\* publisher is not a duplicate.
DuplicateMeansSeenBefore == \A ev \in dups : applied[ev] >= 1

\* x runs the effects of a copy only when it reads the copy's version, at the moment
\* it runs them.
AppliedAtTheVersionRead == ~misread

\* The rows of one event for every version the publisher served when it wrote it are
\* in the outbox in one batch: there is no point at which a row is missing.
BatchWritesEveryVersion == left = {}

\* A change the projection has taken never leaves an older seq on its row.
OlderNeverOverwritesNewer ==
  \A ev \in Events : applied[ev] >= 1 => proj[ev.subject].seq >= ev.seq

\* Once the delete has been taken, the row is a tombstone with no personal data,
\* whatever order the events came in.
DeletedStaysDeleted ==
  \A ev \in Events :
    (ev.deleted /\ applied[ev] >= 1) =>
      proj[ev.subject].deleted /\ ~proj[ev.subject].pii

\* Every row the outbox has has its deliveries: one for each subscriber that was
\* registered when it was written.
EveryEventHasItsRows ==
  \A k \in 1..Len(feed) :
    \A s \in Subs :
      (s \in Down \/ (joinPos # Never /\ k > joinPos)) => st[k][s] # "none"

\* A delivery marked sent was sent.
SentMeansDelivered == \A k \in Pos : \A s \in Subs : st[k][s] = "sent" => <<k, s>> \in everSent

\* A pending delivery is never left unsent forever. Once every relay has had its
\* last run, no delivery to the subscriber that is up is pending, however many
\* sends before threw, however many runs stopped, and however long y stayed down.
NoDeliveryStaysPending ==
  (\A r \in Relays : pc[r] = "done") => \A k \in 1..Len(feed) : st[k]["x"] # "pending"

\* When everything has finished, every event the publisher wrote, and the one p2
\* sent, was applied or recorded by the dlq, whichever version x read and however
\* many times it switched.
NothingLostSilently == Quiet => \A ev \in Expected : Accounted(ev)
=============================================================================
