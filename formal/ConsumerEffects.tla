--------------------------- MODULE ConsumerEffects ---------------------------
(* A subscriber's effects outside its own database: the consumer outbox.
   One publisher writes two events, e1 and e2, and the subscriber gives each
   one effect, so an effect is named by its event, as the key
   (source, event id, effect) names it.
   - The queue delivers an event at least once: it redelivers while the ack is
     lost. handle(event) is one batch: the inbox claim, and the effect row
     gated on that claim and inserted only when its key is new.
   - The relay sends a pending effect to its target with an idempotency key and
     records the answer in a later step. A 2xx marks it sent, any other answer
     adds an attempt, and the last attempt marks it dead. Two relay runs may
     overlap, so a row can have two sends in flight. Both records apply only to
     a row that is still pending.
   - The target acts on a key the first time it sees it, and answers 2xx to a
     key it has seen. It can be down, when it answers no send and acts on none,
     and an answer can be lost after it acted, which the relay counts as a
     failure.
   - The operator command sets a dead effect back to pending with no attempts.
   - A rebuild wipes the inbox rows and leaves the effect rows, then replays
     every event through handle, the same batch the queue consumer runs, while
     the queue still delivers.
   The time a pending effect waits for its next attempt only delays a send, so
   the model has no clock: a pending effect is always due.
   Faults are counted: MaxFaults in all, among lost acks, lost answers and the
   target going down. MaxRedrives bounds the operator's commands.
   The constants hold the rejected designs, each seen failing in variants.sh. The
   value after = is the design.
   Key = "event" sends the key of the effect. "attempt" sends one that holds the
   attempt too, as a key made fresh for each send would.
   Wipe = "inbox" wipes the inbox rows only. "effects" wipes the effect rows too.
   Replay = "effects" gives a replayed event its effects. "none" replays an
   event with no effect, so an event the replay applies first never gets one.
   Batch = "one" writes the claim and the effect row in one batch. "split"
   writes the row in a step of its own, after the claim.
   Guard = "pending" records an answer only on a pending row. "blind" records
   it whatever the row holds.
   Not modelled: the projection write, which Rebuild.tla and EventDelivery.tla
   have, the per-run limits and the per-target cap, and a second effect for one
   event, which only adds a key. *)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxFaults, MaxAttempts, MaxRedrives, Key, Wipe, Replay, Batch, Guard

Events == {"e1", "e2"}
Statuses == {"none", "pending", "sent", "dead"}

VARIABLES
  queue,     \* the events the queue still holds
  claimed,   \* the events the inbox holds a claim for
  toInsert,  \* with Batch = "split", the claims whose effect row is not written yet
  status,    \* each effect row's status, "none" when there is no row
  attempts,  \* each effect row's failed attempts
  inflight,  \* each effect's sends in flight: how many answered 2xx, how many did not
  seen,      \* the keys the target has acted on
  acted,     \* how many times the target acted for each effect
  up,        \* whether the target answers
  everSent,  \* the effects whose row was once marked sent
  resent,    \* whether an effect was sent after its row was marked sent
  rebuild,   \* "idle", then "replaying" once the wipe ran, then "done"
  replay,    \* the events the replay still has to handle
  faults,
  redrives

vars == <<queue, claimed, toInsert, status, attempts, inflight, seen, acted, up,
          everSent, resent, rebuild, replay, faults, redrives>>

TypeOK ==
  /\ queue \subseteq Events
  /\ claimed \subseteq Events
  /\ toInsert \subseteq Events
  /\ status \in [Events -> Statuses]
  /\ attempts \in [Events -> 0..MaxAttempts]
  /\ inflight \in [Events -> [ok : 0..2, fail : 0..2]]
  /\ acted \in [Events -> Nat]
  /\ up \in BOOLEAN
  /\ everSent \subseteq Events
  /\ resent \in BOOLEAN
  /\ rebuild \in {"idle", "replaying", "done"}
  /\ replay \subseteq Events
  /\ faults \in 0..MaxFaults
  /\ redrives \in 0..MaxRedrives

Init ==
  /\ queue = Events
  /\ claimed = {}
  /\ toInsert = {}
  /\ status = [e \in Events |-> "none"]
  /\ attempts = [e \in Events |-> 0]
  /\ inflight = [e \in Events |-> [ok |-> 0, fail |-> 0]]
  /\ seen = {}
  /\ acted = [e \in Events |-> 0]
  /\ up = TRUE
  /\ everSent = {}
  /\ resent = FALSE
  /\ rebuild = "idle"
  /\ replay = {}
  /\ faults = 0
  /\ redrives = 0

\* The effect row a new claim writes: only when its key is new.
Inserted(e) == IF status[e] = "none" THEN [status EXCEPT ![e] = "pending"] ELSE status

\* handle(e), the one batch. A claim that is not new writes nothing.
\* withEffects is FALSE only for a replay with Replay = "none".
Handle(e, withEffects) ==
  IF e \in claimed
  THEN UNCHANGED <<claimed, toInsert, status>>
  ELSE /\ claimed' = claimed \cup {e}
       /\ IF ~withEffects
          THEN UNCHANGED <<toInsert, status>>
          ELSE IF Batch = "split"
               THEN /\ toInsert' = toInsert \cup {e}
                    /\ UNCHANGED status
               ELSE /\ status' = Inserted(e)
                    /\ UNCHANGED toInsert

Unchanged_relay == UNCHANGED <<attempts, inflight, seen, acted, up, everSent, resent>>

\* The queue delivers e and the consumer runs handle. The ack reaches the queue.
Deliver(e) ==
  /\ e \in queue
  /\ Handle(e, TRUE)
  /\ queue' = queue \ {e}
  /\ Unchanged_relay
  /\ UNCHANGED <<rebuild, replay, faults, redrives>>

\* The same, but the ack is lost and the queue delivers e again.
DeliverLoseAck(e) ==
  /\ e \in queue
  /\ faults < MaxFaults
  /\ Handle(e, TRUE)
  /\ faults' = faults + 1
  /\ Unchanged_relay
  /\ UNCHANGED <<queue, rebuild, replay, redrives>>

\* With Batch = "split", the step that writes the effect row of a claim.
InsertLater(e) ==
  /\ e \in toInsert
  /\ status' = Inserted(e)
  /\ toInsert' = toInsert \ {e}
  /\ Unchanged_relay
  /\ UNCHANGED <<queue, claimed, rebuild, replay, faults, redrives>>

\* The wipe of a rebuild, in one batch.
Wipe_ ==
  /\ rebuild = "idle"
  /\ rebuild' = "replaying"
  /\ replay' = Events
  /\ claimed' = {}
  /\ toInsert' = {}
  /\ IF Wipe = "effects"
     THEN /\ status' = [e \in Events |-> "none"]
          /\ attempts' = [e \in Events |-> 0]
     ELSE UNCHANGED <<status, attempts>>
  /\ UNCHANGED <<inflight, seen, acted, up, everSent, resent, queue, faults, redrives>>

\* The replay handles e through the same batch the consumer runs.
Replay_(e) ==
  /\ rebuild = "replaying"
  /\ e \in replay
  /\ Handle(e, Replay = "effects")
  /\ replay' = replay \ {e}
  /\ rebuild' = IF replay' = {} THEN "done" ELSE "replaying"
  /\ Unchanged_relay
  /\ UNCHANGED <<queue, faults, redrives>>

\* The key the relay sends for e.
SentKey(e) == IF Key = "event" THEN <<e>> ELSE <<e, attempts[e]>>

\* The relay sends a pending effect. A target that is up acts on a key it has not
\* seen and answers 2xx; with a fault, that answer is lost and the relay sees a
\* failure. A target that is down neither acts nor answers.
Send(e) ==
  /\ status[e] = "pending"
  /\ inflight[e].ok + inflight[e].fail < 2
  /\ resent' = (resent \/ e \in everSent)
  /\ IF up
     THEN /\ seen' = seen \cup {SentKey(e)}
          /\ acted' = IF SentKey(e) \in seen THEN acted ELSE [acted EXCEPT ![e] = @ + 1]
          /\ \/ /\ inflight' = [inflight EXCEPT ![e].ok = @ + 1]
                /\ UNCHANGED faults
             \/ /\ faults < MaxFaults
                /\ inflight' = [inflight EXCEPT ![e].fail = @ + 1]
                /\ faults' = faults + 1
     ELSE /\ inflight' = [inflight EXCEPT ![e].fail = @ + 1]
          /\ UNCHANGED <<seen, acted, faults>>
  /\ UNCHANGED <<queue, claimed, toInsert, status, attempts, up, everSent,
                 rebuild, replay, redrives>>

Recordable(e) == Guard = "blind" \/ status[e] = "pending"

\* The relay records a 2xx: the row is sent.
MarkSent(e) ==
  /\ inflight[e].ok > 0
  /\ inflight' = [inflight EXCEPT ![e].ok = @ - 1]
  /\ IF Recordable(e)
     THEN /\ status' = [status EXCEPT ![e] = "sent"]
          /\ everSent' = everSent \cup {e}
     ELSE UNCHANGED <<status, everSent>>
  /\ UNCHANGED <<queue, claimed, toInsert, attempts, seen, acted, up, resent,
                 rebuild, replay, faults, redrives>>

\* The relay records a failure: one more attempt, and dead on the last.
RecordFailure(e) ==
  /\ inflight[e].fail > 0
  /\ inflight' = [inflight EXCEPT ![e].fail = @ - 1]
  /\ IF Recordable(e)
     THEN LET n == IF attempts[e] < MaxAttempts THEN attempts[e] + 1 ELSE MaxAttempts
          IN /\ attempts' = [attempts EXCEPT ![e] = n]
             /\ status' = [status EXCEPT ![e] = IF n >= MaxAttempts THEN "dead" ELSE "pending"]
     ELSE UNCHANGED <<status, attempts>>
  /\ UNCHANGED <<queue, claimed, toInsert, seen, acted, up, everSent, resent,
                 rebuild, replay, faults, redrives>>

\* The relay crashes after the send, before it records the answer. The row stays
\* pending and is sent again.
Crash(e) ==
  /\ inflight[e].ok + inflight[e].fail > 0
  /\ faults < MaxFaults
  /\ inflight' = [inflight EXCEPT ![e] = [ok |-> 0, fail |-> 0]]
  /\ faults' = faults + 1
  /\ UNCHANGED <<queue, claimed, toInsert, status, attempts, seen, acted, up,
                 everSent, resent, rebuild, replay, redrives>>

GoDown ==
  /\ up
  /\ faults < MaxFaults
  /\ up' = FALSE
  /\ faults' = faults + 1
  /\ UNCHANGED <<queue, claimed, toInsert, status, attempts, inflight, seen, acted,
                 everSent, resent, rebuild, replay, redrives>>

GoUp ==
  /\ ~up
  /\ up' = TRUE
  /\ UNCHANGED <<queue, claimed, toInsert, status, attempts, inflight, seen, acted,
                 everSent, resent, rebuild, replay, faults, redrives>>

\* service-kit admin redrive-effects: a dead row back to pending with no attempts.
Redrive(e) ==
  /\ status[e] = "dead"
  /\ redrives < MaxRedrives
  /\ status' = [status EXCEPT ![e] = "pending"]
  /\ attempts' = [attempts EXCEPT ![e] = 0]
  /\ redrives' = redrives + 1
  /\ UNCHANGED <<queue, claimed, toInsert, inflight, seen, acted, up, everSent,
                 resent, rebuild, replay, faults>>

Next ==
  \/ \E e \in Events :
       \/ Deliver(e) \/ DeliverLoseAck(e) \/ InsertLater(e) \/ Replay_(e)
       \/ Send(e) \/ MarkSent(e) \/ RecordFailure(e) \/ Crash(e) \/ Redrive(e)
  \/ Wipe_ \/ GoDown \/ GoUp

Fairness ==
  /\ \A e \in Events :
       /\ WF_vars(Deliver(e))
       /\ WF_vars(InsertLater(e))
       /\ WF_vars(Replay_(e))
       /\ WF_vars(Send(e))
       /\ WF_vars(MarkSent(e))
       /\ WF_vars(RecordFailure(e))
  /\ WF_vars(GoUp)

Spec == Init /\ [][Next]_vars /\ Fairness

\* The target acts at most once for each effect, however often it is sent.
TargetActsOnce == \A e \in Events : acted[e] <= 1

\* An effect whose row was marked sent is never sent again: not by a retry, a
\* redelivery or a rebuild.
NeverSentAfterSent == ~resent

\* Every claim the inbox holds has its effect row.
ClaimHasEffect == \A e \in claimed : status[e] /= "none"

\* Every effect that is pending ends sent or dead.
EveryEffectEnds ==
  \A e \in Events : (status[e] = "pending") ~> (status[e] \in {"sent", "dead"})

\* Every event the queue delivers gets its effect row.
EveryEventGetsItsEffect == \A e \in Events : <>(status[e] /= "none")
=============================================================================
