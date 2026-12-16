#!/usr/bin/env bash
# Show that each invariant of each model can fail. For every invariant this runs TLC on a copy of its
# model broken in one place, with only that invariant on, and requires it to be violated. A break that
# no longer applies, an invariant that is not in the model's real config, or an invariant that no longer
# fails stops the script. That the invariants hold on the real models is what check.sh shows, so run it
# first, as make formal does. Usage: formal/variants.sh
set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=jar.sh
. ./jar.sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

failures=0
# Arguments are the model, the invariant, a constant of its config and the value to give it, the text to
# replace in the model, its replacement and a label. An empty constant leaves the config as it is, and
# empty text to replace leaves the model as it is. Giving a constant the value of a rejected design
# breaks the model without touching its text. The config is the model's own, $model.cfg, unless $config
# names another config of the same model, such as EventDelivery-versions.
config=
variant() {
  local model=$1 invariant=$2 knob=$3 value=$4 from=$5 to=$6 label=$7
  local cfg="${config:-$model}"
  local dir="$work/$cfg-$invariant-$knob"
  mkdir -p "$dir"
  if ! awk '/^INVARIANTS/ { on = 1; next } on { print $1 }' "$cfg.cfg" | grep -qx "$invariant"; then
    echo "FAIL $model $invariant: $cfg.cfg does not check it on the real model"
    failures=$((failures + 1))
    return
  fi
  FROM="$from" TO="$to" perl -pe 'BEGIN { $f = $ENV{FROM}; $t = $ENV{TO} } s/\Q$f\E/$t/' \
    "$model.tla" >"$dir/$model.tla"
  if [ -n "$from" ] && cmp -s "$model.tla" "$dir/$model.tla"; then
    echo "FAIL $model $invariant: the break '$label' no longer applies to $model.tla"
    failures=$((failures + 1))
    return
  fi
  awk -v knob="$knob" -v value="$value" -v invariant="$invariant" '
    /^INVARIANTS/ { print; print "  " invariant; exit }
    knob != "" && $1 == knob { print "  " knob " = \"" value "\""; next }
    { print }' "$cfg.cfg" >"$dir/one.cfg"
  if (cd "$dir" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 -deadlock -cleanup \
    -metadir "$dir/states" -config one.cfg "$model.tla" >"$dir/out" 2>&1); then
    echo "FAIL $model $invariant: the model with '$label' still holds it"
    failures=$((failures + 1))
  elif grep -q "Invariant $invariant is violated" "$dir/out"; then
    echo "PASS $model $invariant: fails with '$label'"
  else
    echo "FAIL $model $invariant: TLC stopped for another reason with '$label'"
    sed -n '/^Error/,$p' "$dir/out" | head -20
    failures=$((failures + 1))
  fi
}

variant EventDelivery NoEventAppliedTwice Inbox none '' '' \
  'a subscriber with no inbox'
variant EventDelivery NoEventAppliedTwice Gate row '' '' \
  'effects gated on any inbox row for the event, not on this attempt'"'"'s own claim'
variant EventDelivery DuplicateMeansSeenBefore Inbox id '' '' \
  'an inbox keyed on the event id alone, without the source'
variant EventDelivery OlderNeverOverwritesNewer Projection blind '' '' \
  'a projection that writes every change it is given, whatever its seq'
variant EventDelivery DeletedStaysDeleted Delete remove '' '' \
  'a delete that removes the row, so an older change can bring it back'
variant EventDelivery EveryEventHasItsRows Rows after '' '' \
  'deliveries written in a step after the outbox row, outside its batch'
variant EventDelivery SentMeansDelivered Relay mark-first '' '' \
  'a delivery marked sent before its send'
variant EventDelivery NoDeliveryStaysPending Relay stop '' '' \
  'a run that stops at the first send that throws'
variant EventDelivery NothingLostSilently Dlq drop '' '' \
  'a dead letter consumer that drops what it takes without recording it'
variant EventDelivery NothingLostSilently Backfill before-join '' '' \
  'a backfill that starts before the subscriber is registered'

# The two-version window, in the smaller scenario of its own: x reads one version, the publisher serves
# one or two, and x switches from 1 to 2 in one deploy.
config=EventDelivery-versions
variant EventDelivery AppliedAtTheVersionRead Unread apply '' '' \
  'a consumer that takes a copy of a version it does not read'
variant EventDelivery NoEventAppliedTwice Inbox pair-version '' '' \
  'an inbox keyed on the version as well, so the other copy of an applied event is not a duplicate'
variant EventDelivery NothingLostSilently Unread claim '' '' \
  'a consumer that claims the copy of a version it does not read before it acks it'
variant EventDelivery NothingLostSilently Catchup none '' '' \
  'a switch with no catch-up: the copy of the version that was read is acked by the code that did not read it'
variant EventDelivery NothingLostSilently Catchup save-first '' '' \
  'a catch-up that saves the version it reads before it rereads the feed, so a kill leaves nothing to resume'
variant EventDelivery NothingLostSilently Catchup no-restart '' '' \
  'a catch-up that nothing runs again once it was killed'
variant EventDelivery NothingLostSilently Cutover any '' '' \
  'a switch while events written before the window are still on the queue, which have no version 2 copy'
variant EventDelivery NothingLostSilently Retire any '' '' \
  'a publisher that retires version 1 while the subscriber still reads it'
variant EventDelivery BatchWritesEveryVersion VRows split '' '' \
  'the rows of an event written in a batch of their own for each version'
config=

# With Feed = "primary" the snapshot is at the head, so the guards of the rebuild that matter when a
# snapshot is behind it (the inbox wipe, the pruned position, the position read with its rows) only
# fail on a snapshot that can be behind. These variants give the model that snapshot back, and the
# Feed variant below is the one that says whether a snapshot can be.
behind_from='IF Feed = "replica" THEN 0..n ELSE {n}'
behind_to='0..n'
variant Rebuild CopyEqualsLive Wipe keep-inbox "$behind_from" "$behind_to" \
  'a rebuild that deletes the projection rows and keeps their inbox rows, on a snapshot that is behind the head'
variant Rebuild CopyEqualsLive Wipe split "$behind_from" "$behind_to" \
  'a rebuild that deletes the inbox rows and the projection rows in two steps, on a snapshot that is behind the head'
variant Rebuild CopyEqualsLive Load blind '' '' \
  'a snapshot loaded over whatever the copy holds, whatever its seq'
variant Rebuild CopyEqualsLive Snapshot live-only '' '' \
  'a snapshot that leaves deleted subjects out'
variant Rebuild CopyEqualsLive Gone silent "$behind_from" "$behind_to" \
  'a feed that answers a reader below the pruned position with the rows that remain, on a snapshot that is behind the head'
variant Rebuild CopyEqualsLive Prune any '' '' \
  'a prune job that deletes old rows whatever their deliveries'
variant Rebuild SnapshotIsACut AsOf after '' '' \
  'a snapshot whose position is read in a step after its rows'
variant Rebuild CopyEqualsLive AsOf after "$behind_from" "$behind_to" \
  'a snapshot whose position is read in a step after its rows, on a snapshot that is behind the head'
variant Rebuild CopyEqualsLive Feed replica '' '' \
  'a replay answered by a read replica that is behind the copy'
variant Rebuild NothingPrunedUnsent Prune any '' '' \
  'a prune job that deletes old rows whatever their deliveries'

variant ConsumerEffects TargetActsOnce Key attempt '' '' \
  'an idempotency key that holds the attempt, so a retry after a lost answer is a new key'
variant ConsumerEffects NeverSentAfterSent Wipe effects '' '' \
  'a rebuild that wipes the effect rows with the inbox rows, so the replay writes them again'
variant ConsumerEffects NeverSentAfterSent Guard blind '' '' \
  'a failure recorded on a row another run marked sent, which sets it back to pending'
variant ConsumerEffects ClaimHasEffect Replay none '' '' \
  'a replay that writes no effect, so an event it applies first never gets one'
variant ConsumerEffects ClaimHasEffect Batch split '' '' \
  'the effect row written in a step after the claim, outside its batch'

rm -f ./*_TTrace_*

if [ "$failures" -gt 0 ]; then
  echo "variants: FAIL ($failures)"
  exit 1
fi
echo "variants: PASS"
