------------------------- MODULE ContractGates -------------------------
(* The contract gates of two services that deploy at the same moment.
   The publisher serves one event type at v1 and v2. The subscriber reads that
   type at one version. Each has one deploy run of three steps, taken in any
   order against the other's: the check before the deploy, the deploy, and the
   check after it.
   - The publisher's run removes one of the two versions and goes on serving
     the other.
   - The subscriber's run moves its read to a version, which may be the one it
     reads already.
   - A check reads what the other service has live, in one read. The publisher's
     check passes when the version the subscriber reads live is in the contract
     this run deploys. The subscriber's check passes when the version this run
     reads is served live.
   - A run whose check before the deploy fails stops there and deploys nothing.
   - A run whose check after the deploy fails is red. Nothing is rolled back.
   The rule is that two green runs never leave the subscriber reading a version
   the publisher does not serve.
   The constant holds the rejected design, seen failing in variants.sh. The value
   after = is the design.
   After = "check" runs the check again after the deploy. "none" ends the run at
   the deploy, so two runs whose first checks both read the state before either
   deploy both end green.
   Not modelled: a third service, a second event type, the producer bindings,
   a live read that fails, and a run started again after it failed. *)
EXTENDS Naturals, FiniteSets

CONSTANTS After

Versions == {1, 2}
Runs == {"publisher", "subscriber"}

VARIABLES
  served,   \* the versions the publisher serves live
  reads,    \* the version the subscriber reads live
  keeps,    \* the version the publisher's run goes on serving
  wants,    \* the version the subscriber's run reads
  pc,       \* each run's next step: "before", "deploy", "after" or "done"
  deployed, \* the runs that deployed
  failed    \* the runs that ended red

vars == <<served, reads, keeps, wants, pc, deployed, failed>>

Init ==
  /\ served = Versions
  /\ reads \in Versions
  /\ keeps \in Versions
  /\ wants \in Versions
  /\ pc = [r \in Runs |-> "before"]
  /\ deployed = {}
  /\ failed = {}

\* What each gate finds at this moment: the other service's live contract against this run's own.
PublisherGate == reads = keeps
SubscriberGate == wants \in served
Gate(r) == IF r = "publisher" THEN PublisherGate ELSE SubscriberGate

Before(r) ==
  /\ pc[r] = "before"
  /\ IF Gate(r)
       THEN /\ pc' = [pc EXCEPT ![r] = "deploy"]
            /\ UNCHANGED failed
       ELSE /\ pc' = [pc EXCEPT ![r] = "done"]
            /\ failed' = failed \cup {r}
  /\ UNCHANGED <<served, reads, keeps, wants, deployed>>

Deploy(r) ==
  /\ pc[r] = "deploy"
  /\ IF r = "publisher"
       THEN served' = {keeps} /\ UNCHANGED reads
       ELSE reads' = wants /\ UNCHANGED served
  /\ pc' = [pc EXCEPT ![r] = IF After = "check" THEN "after" ELSE "done"]
  /\ deployed' = deployed \cup {r}
  /\ UNCHANGED <<keeps, wants, failed>>

AfterDeploy(r) ==
  /\ pc[r] = "after"
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ failed' = IF Gate(r) THEN failed ELSE failed \cup {r}
  /\ UNCHANGED <<served, reads, keeps, wants, deployed>>

Next == \E r \in Runs : Before(r) \/ Deploy(r) \/ AfterDeploy(r)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ served \subseteq Versions
  /\ served # {}
  /\ reads \in Versions
  /\ pc \in [Runs -> {"before", "deploy", "after", "done"}]
  /\ deployed \subseteq Runs
  /\ failed \subseteq Runs

\* Both runs are over and the subscriber reads a version the publisher does not serve: a run is red.
BrokenPairIsRed ==
  (\A r \in Runs : pc[r] = "done") /\ reads \notin served => failed # {}

\* While only one of the two has deployed, the subscriber reads a served version.
OneDeployKeepsThePair ==
  Cardinality(deployed) < 2 => reads \in served
=============================================================================
