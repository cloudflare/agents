---------------------------- MODULE ChildEvents ----------------------------
\* A child agent's run, forwarded by its parent to one tab; the tab leaves
\* and connects again; the parent itself may be reset while the child runs
\* on, and attach to it again.
\*
\* The child gives every frame it emits a place (1, 2, 3, ...). A chunk is
\* stored; a progress frame takes a place and is not stored; a note (what the
\* child keeps of its progress) takes a place, is stored, and is not sent
\* live. An attached parent forwards frames live under their places. A tab
\* that connects is replayed the stored chunks the parent knows; a parent
\* that attaches again reads what the child stored while it was away; the
\* run's end sends every stored chunk once more. The client drops a chunk
\* whose number it already has, and shows the rest as they come.
\*
\* Code: packages/agents/src/agent-tool-parent.ts.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  MaxFrames,           \* frames the child emits
  AllowParentReset,    \* the parent may be reset while the child runs
  \* The guards. TRUE is the code; FALSE removes the guard (a variant).
  GNumberByPlace,      \* a replayed chunk carries the child's place for it, not its position among the stored chunks
  GReattachSendsStore  \* a parent that attaches again sends the chunks the child stored while it was away, before what follows them

VARIABLES
  frames,     \* what the child emitted, in order: "chunk" | "progress" | "note"
  phase,      \* the tab: "live" | "gone" | "replayed" (connected again, its replay sent)
  away,       \* the parent was reset and has not attached to the child again
  known,      \* how many of the child's frames the parent has read
  ended,      \* the run is over (its end was sent)
  liveNums,   \* the numbers the tab was sent live
  replayNums, \* the numbers the tab's connect replay gave the stored chunks, in order
  got,        \* every number the tab has received, by any path
  shown,      \* per place: how many times the tab showed that stored chunk
  order       \* the places of the chunks the tab showed, in the order it showed them

vars == <<frames, phase, away, known, ended, liveNums, replayNums, got, shown, order>>
Places == 1..MaxFrames

TypeOK ==
  /\ Len(frames) <= MaxFrames
  /\ phase \in {"live", "gone", "replayed"}
  /\ away \in BOOLEAN /\ ended \in BOOLEAN
  /\ known \in 0..MaxFrames
  /\ liveNums \subseteq Places /\ got \subseteq Places
  /\ shown \in [Places -> 0..2]

Init ==
  /\ frames = <<>> /\ phase = "live" /\ away = FALSE /\ known = 0 /\ ended = FALSE
  /\ liveNums = {} /\ replayNums = <<>> /\ got = {}
  /\ shown = [p \in Places |-> 0] /\ order = <<>>

Min2(n) == IF n > 2 THEN 2 ELSE n
Connected == phase # "gone"

\* The stored frames' places among the first n frames, in order.
StoredIn(n) == SelectSeq([p \in 1..n |-> p], LAMBDA p : frames[p] # "progress")
Stored == StoredIn(Len(frames))
\* The number a stored frame is sent under outside the live forward.
NumberOf(p) ==
  IF GNumberByPlace THEN p
  ELSE CHOOSE i \in 1..Len(Stored) : Stored[i] = p

\* The tab is sent the stored frames `ps` (a sequence of places), each under
\* the number `num` gives it: it shows the ones whose number it has not.
Deliver(ps, num(_)) ==
  LET fresh == SelectSeq(ps, LAMBDA p : num(p) \notin got)
  IN /\ got' = got \cup {num(ps[i]) : i \in 1..Len(ps)}
     /\ shown' = [p \in Places |->
                    IF \E i \in 1..Len(fresh) : fresh[i] = p THEN Min2(shown[p] + 1) ELSE shown[p]]
     /\ order' = order \o SelectSeq(fresh, LAMBDA p : frames[p] = "chunk")

\* The child emits a frame. An attached parent reads it and forwards it to
\* a connected tab under its place; a note is stored and not forwarded.
Emit(kind) ==
  /\ ~ended /\ Len(frames) < MaxFrames
  /\ LET p == Len(frames) + 1
     IN /\ frames' = Append(frames, kind)
        /\ known' = IF away THEN known ELSE p
        /\ IF ~away /\ Connected /\ kind # "note"
             THEN /\ liveNums' = liveNums \cup {p}
                  /\ got' = got \cup {p}
                  /\ shown' = IF kind = "chunk" /\ p \notin got THEN [shown EXCEPT ![p] = Min2(shown[p] + 1)] ELSE shown
                  /\ order' = IF kind = "chunk" /\ p \notin got THEN Append(order, p) ELSE order
             ELSE UNCHANGED <<liveNums, got, shown, order>>
  /\ UNCHANGED <<phase, away, ended, replayNums>>

\* The tab's socket closes.
Disconnect ==
  /\ phase = "live" /\ phase' = "gone"
  /\ UNCHANGED <<frames, away, known, ended, liveNums, replayNums, got, shown, order>>

\* The parent is reset: its sockets close; the child runs on and stores.
ParentReset ==
  /\ AllowParentReset /\ ~away /\ ~ended
  /\ away' = TRUE /\ phase' = "gone"
  /\ UNCHANGED <<frames, known, ended, liveNums, replayNums, got, shown, order>>

\* The tab connects again: it is replayed the stored chunks the parent knows.
Replay ==
  /\ phase = "gone" /\ phase' = "replayed"
  /\ LET ps == StoredIn(known)
     IN /\ replayNums' = [i \in 1..Len(ps) |-> NumberOf(ps[i])]
        /\ Deliver(ps, NumberOf)
  /\ UNCHANGED <<frames, away, known, ended, liveNums>>

\* The parent attaches to the child again: its first read covers what the
\* child stored while it was away. With the guard it sends those chunks to a
\* connected tab, under the numbers a replay gives them; without, it only
\* moves its place past them.
Reattach ==
  /\ away /\ away' = FALSE /\ known' = Len(frames)
  /\ LET missed == SelectSeq(Stored, LAMBDA p : p > known)
     IN IF GReattachSendsStore /\ Connected
          THEN Deliver(missed, NumberOf)
          ELSE UNCHANGED <<got, shown, order>>
  /\ UNCHANGED <<frames, phase, ended, liveNums, replayNums>>

\* The run ends: every stored chunk is sent once more to a connected tab.
RunEnd ==
  /\ ~ended /\ ~away /\ ended' = TRUE
  /\ IF Connected THEN Deliver(Stored, NumberOf) ELSE UNCHANGED <<got, shown, order>>
  /\ UNCHANGED <<frames, phase, away, known, liveNums, replayNums>>

Next ==
  \/ \E k \in {"chunk", "progress", "note"} : Emit(k)
  \/ Disconnect \/ ParentReset \/ Replay \/ Reattach \/ RunEnd

Spec == Init /\ [][Next]_vars

\* Once the run is over, a connected tab has shown every stored chunk
\* exactly once: none dropped (a reply with a hole in it) and none twice
\* (text doubled).
EveryStoredChunkShownOnce ==
  (ended /\ Connected) => \A i \in 1..Len(Stored) : shown[Stored[i]] = 1

\* A tab sees a run's chunks in the child's order. (Text shown out of order
\* reads as garbage, though every chunk is there once.)
ChunksInOrder == \A i, j \in 1..Len(order) : i < j => order[i] < order[j]
=============================================================================
