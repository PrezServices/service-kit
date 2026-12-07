--------------------------- MODULE Rebuild ---------------------------
(* A subscriber rebuilds its copy from a snapshot while live delivery goes on,
   and the publisher prunes its feed.
   One publisher writes four events: for subject s1 created (seq 1), changed
   (seq 2) and deleted (seq 3, a tombstone), then for subject s2 created (seq 1).
   An event is named by its pos, 1 to 4.
   - The write adds the outbox row and a pending delivery. The relay sends a
     pending delivery to the subscriber's queue and marks it sent. The queue
     delivers in any order and redelivers when the ack is lost.
   - handle(event) is one batch: claim the inbox row, then the seq-guarded
     projection write gated on that claim. The queue consumer and the replay of
     the rebuild both call it.
   - The prune job deletes an outbox row whose delivery is sent. It deletes any
     such row, the newest included and not only a prefix, and records the
     highest pos it deleted. The next pos is one above the higher of the highest
     row and that record, so a pos is never given twice, and the head of the
     feed is that same higher value. The age of a row only delays its pruning,
     so the model has no clock.
   - The rebuild wipes the projection rows and the inbox rows in one batch,
     takes a snapshot, loads it through the seq guard, then replays the feed
     from the snapshot's position through handle, up to the head it finds. A
     feed asked for events below the pruned position says so, and the rebuild
     takes a newer snapshot. The snapshot is the state of the feed at the head,
     and its position and its rows are one read.
   - The feed and the snapshot are read from the primary of the publisher's
     database, never from a read replica. The replay stops where its last page
     ends and takes that end for the head, so a page that a replica behind the
     copy answered would end the replay with rows still ahead, and an event the
     copy lacks would never reach it. For a subject that was deleted, the
     missing event can be the tombstone, and the copy then keeps its personal
     data. The publisher's Worker starts the database session of both routes
     on the primary, whatever bookmark the caller sent (readsPrimary in the
     route table, and sessionStart in core/adapters/d1/session.ts).
   The rebuild is optional: a copy that is never rebuilt must also end equal.
   Faults are counted: MaxFaults lost acks in all.
   The constants hold the rejected designs, each seen failing in variants.sh. The
   value after = is the design.
   Feed = "primary" reads the snapshot and the replay from the primary, so the
   snapshot is at the head and the replay ends only when no row is ahead.
   "replica" lets a replica that is behind answer them: the snapshot may be at
   any earlier position, and the replay may end while rows are ahead.
   Wipe = "batch" deletes the projection rows and the inbox rows in one batch.
   "split" deletes the inbox rows, then the projection rows as a step of its
   own. "keep-inbox" deletes only the projection rows. Load = "seq" writes a
   snapshot row only when it is newer than the row the copy has. "blind" always
   writes it. AsOf = "batch" reads the position with the rows. "after" reads it
   in a later step. Snapshot = "tombstones" lists a deleted subject as deleted.
   "live-only" leaves it out. Prune = "sent" deletes only a row whose delivery is
   sent. "any" deletes whatever is old. Gone = "told" answers a reader below the
   pruned position with that position. "silent" gives it the rows that remain.
   Not modelled: the page size of the feed, the budget of one replay run, a
   second rebuild at the same time, and the dead letter queue, which
   EventDelivery.tla has. *)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxFaults, Wipe, Load, AsOf, Snapshot, Prune, Gone, Feed

N == 4
Pos == 1..N
Subjects == {"s1", "s2"}
SubjectOf(k) == IF k = 4 THEN "s2" ELSE "s1"
SeqOf(k) == IF k = 4 THEN 1 ELSE k
DeletedAt(k) == k = 3

Absent == [seq |-> 0, deleted |-> FALSE, pii |-> FALSE]
\* The row an event writes. A tombstone has deleted and no personal data.
RowOf(k) == [seq |-> SeqOf(k), deleted |-> DeletedAt(k), pii |-> ~DeletedAt(k)]

Max(S) == CHOOSE k \in S : \A j \in S : j <= k
Min(S) == CHOOSE k \in S : \A j \in S : k <= j

\* The last event of subject s among the first k of the feed, or 0.
LastOf(s, k) ==
  LET mine == {j \in 1..k : SubjectOf(j) = s} IN IF mine = {} THEN 0 ELSE Max(mine)
\* What the publisher holds of subject s after its first k events.
StateAt(s, k) == IF LastOf(s, k) = 0 THEN Absent ELSE RowOf(LastOf(s, k))
\* What a snapshot at position k lists for subject s.
Listed(s, k) ==
  IF Snapshot = "live-only" /\ StateAt(s, k).deleted THEN Absent ELSE StateAt(s, k)

VARIABLES n, st, gone, queue, inbox, proj, pc, snap, at, faults

\* n is how many events the outbox has taken, st the delivery of each, gone the
\* pos of the rows the prune job deleted. inbox holds the claimed events and proj
\* the copy by subject. pc is where the rebuild stands, snap the snapshot it
\* holds and at the pos its replay has reached.
vars == <<n, st, gone, queue, inbox, proj, pc, snap, at, faults>>

Through == IF gone = {} THEN 0 ELSE Max(gone)

Init ==
  /\ n = 0
  /\ st = [k \in Pos |-> "none"]
  /\ gone = {}
  /\ queue = {}
  /\ inbox = {}
  /\ proj = [s \in Subjects |-> Absent]
  /\ pc = "idle"
  /\ snap = [asOf |-> 0, rows |-> [s \in Subjects |-> Absent]]
  /\ at = 0
  /\ faults = 0

-----------------------------------------------------------------------------
\* The publisher, its relay and its prune job.

Write ==
  /\ n < N
  /\ n' = n + 1
  /\ st' = [st EXCEPT ![n + 1] = "pending"]
  /\ UNCHANGED <<gone, queue, inbox, proj, pc, snap, at, faults>>

\* The relay reads the delivery with its outbox row, so a deleted row is never sent.
Send(k) ==
  /\ k <= n
  /\ st[k] = "pending"
  /\ k \notin gone
  /\ st' = [st EXCEPT ![k] = "sent"]
  /\ queue' = queue \cup {k}
  /\ UNCHANGED <<n, gone, inbox, proj, pc, snap, at, faults>>

PruneOne(k) ==
  /\ k <= n
  /\ k \notin gone
  /\ (Prune = "any" \/ st[k] = "sent")
  /\ gone' = gone \cup {k}
  /\ UNCHANGED <<n, st, queue, inbox, proj, pc, snap, at, faults>>

-----------------------------------------------------------------------------
\* The subscriber: handle(event), from the queue or from the replay.

Handle(k) ==
  LET claims == k \notin inbox
      s == SubjectOf(k)
  IN /\ inbox' = inbox \cup {k}
     /\ proj' = IF claims /\ SeqOf(k) > proj[s].seq
                  THEN [proj EXCEPT ![s] = RowOf(k)]
                  ELSE proj

Receive(k) ==
  /\ k \in queue
  /\ Handle(k)
  /\ \/ /\ queue' = queue \ {k}
        /\ UNCHANGED faults
     \/ \* The batch commits and the ack is lost, so the queue delivers the message again.
        /\ faults < MaxFaults
        /\ faults' = faults + 1
        /\ UNCHANGED queue
  /\ UNCHANGED <<n, st, gone, pc, snap, at>>

-----------------------------------------------------------------------------
\* The rebuild.

NoRows == [s \in Subjects |-> Absent]

WipeStart ==
  /\ pc = "idle"
  /\ IF Wipe = "split"
       THEN /\ inbox' = {}
            /\ pc' = "half"
            /\ UNCHANGED proj
       ELSE /\ proj' = NoRows
            /\ inbox' = IF Wipe = "keep-inbox" THEN inbox ELSE {}
            /\ pc' = "wiped"
  /\ UNCHANGED <<n, st, gone, queue, snap, at, faults>>

\* Wipe = "split": the projection rows, in a step after the inbox rows.
WipeRest ==
  /\ pc = "half"
  /\ proj' = NoRows
  /\ pc' = "wiped"
  /\ UNCHANGED <<n, st, gone, queue, inbox, snap, at, faults>>

\* The positions a snapshot can be read at. The primary is at the head. A replica
\* may be at any position up to it.
SnapAt == IF Feed = "replica" THEN 0..n ELSE {n}

\* The snapshot: the rows as they were at a position the read can be at, and in
\* the same read that position.
Snap ==
  /\ pc = "wiped"
  /\ \E k \in SnapAt :
       /\ snap' = [asOf |-> k, rows |-> [s \in Subjects |-> Listed(s, k)]]
  /\ pc' = IF AsOf = "after" THEN "items" ELSE "snapped"
  /\ UNCHANGED <<n, st, gone, queue, inbox, proj, at, faults>>

\* AsOf = "after": the position, read once the rows have been.
SnapPos ==
  /\ pc = "items"
  /\ snap' = [snap EXCEPT !.asOf = n]
  /\ pc' = "snapped"
  /\ UNCHANGED <<n, st, gone, queue, inbox, proj, at, faults>>

Loaded(row, listed) == IF Load = "blind" \/ listed.seq > row.seq THEN listed ELSE row

LoadSnapshot ==
  /\ pc = "snapped"
  /\ proj' = [s \in Subjects |-> Loaded(proj[s], snap.rows[s])]
  /\ at' = snap.asOf
  /\ pc' = "replay"
  /\ UNCHANGED <<n, st, gone, queue, inbox, snap, faults>>

\* The rows of the feed past the replay's position.
Ahead == {k \in (at + 1)..n : k \notin gone}

\* The feed says the replay asked below the pruned position, so the rebuild takes a newer snapshot.
ReplayGone ==
  /\ pc = "replay"
  /\ Gone = "told"
  /\ at < Through
  /\ pc' = "wiped"
  /\ UNCHANGED <<n, st, gone, queue, inbox, proj, snap, at, faults>>

ReplayStep ==
  /\ pc = "replay"
  /\ (Gone = "told" => at >= Through)
  /\ Ahead # {}
  /\ Handle(Min(Ahead))
  /\ at' = Min(Ahead)
  /\ UNCHANGED <<n, st, gone, queue, pc, snap, faults>>

\* The replay ends on an empty page. The primary's page is empty only when no row is
\* ahead. A replica that is behind can answer an empty page while rows are ahead.
ReplayEnd ==
  /\ pc = "replay"
  /\ (Gone = "told" => at >= Through)
  /\ (Ahead = {} \/ Feed = "replica")
  /\ pc' = "done"
  /\ UNCHANGED <<n, st, gone, queue, inbox, proj, snap, at, faults>>

-----------------------------------------------------------------------------
\* The publisher wrote everything, every delivery that still has its row was sent,
\* the queue is empty, and the rebuild either never started or has finished.
Quiet ==
  /\ n = N
  /\ \A k \in Pos : st[k] = "sent" \/ k \in gone
  /\ queue = {}
  /\ pc \in {"idle", "done"}

Done == Quiet /\ UNCHANGED vars

Next ==
  \/ Done
  \/ Write
  \/ \E k \in Pos : Send(k) \/ PruneOne(k) \/ Receive(k)
  \/ WipeStart \/ WipeRest \/ Snap \/ SnapPos \/ LoadSnapshot
  \/ ReplayGone \/ ReplayStep \/ ReplayEnd

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* When everything has finished, the subscriber's copy is what the publisher
\* holds, a tombstone for the deleted subject included, whether the copy was
\* rebuilt or not.
CopyEqualsLive == Quiet => \A s \in Subjects : proj[s] = StateAt(s, N)

\* The snapshot a rebuild loads lists every subject as the feed had it at the
\* snapshot's position, so a replay from there neither skips nor repeats a change.
SnapshotIsACut ==
  pc \in {"snapped", "replay"} => \A s \in Subjects : snap.rows[s] = Listed(s, snap.asOf)

\* The prune job never deletes an event that is still owed to the subscriber.
NothingPrunedUnsent == \A k \in gone : st[k] = "sent"
=============================================================================
