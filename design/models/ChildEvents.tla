---------------------------- MODULE ChildEvents ----------------------------
\* A child agent's run, forwarded by its parent to one tab, and replayed to
\* that tab when it connects again.
\*
\* The child gives every frame it emits a place (1, 2, 3, ...). A chunk is
\* stored; a progress frame takes a place and is not stored; a note (what the
\* child keeps of its progress) takes a place, is stored, and is not sent
\* live. The parent forwards the other frames live under their places. When the tab connects again the
\* parent replays the stored chunks, each under a number, and the client
\* drops a replayed chunk whose number it already has.
\*
\* Code: packages/agents/src/agent-tool-parent.ts (the replay's numbering).
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  MaxFrames,      \* frames the child emits
  \* The guard. TRUE is the code; FALSE removes it (a variant).
  GNumberByPlace  \* a replayed chunk carries the child's place for it, not its position among the stored chunks

VARIABLES
  frames,     \* what the child emitted, in order: "chunk" | "progress" | "note"
  phase,      \* the tab: "live" | "gone" | "replayed"
  liveNums,   \* the numbers the tab was sent live
  replayNums, \* the numbers the replay gave the stored chunks, in order
  shown       \* per place: how many times the tab showed that stored chunk

vars == <<frames, phase, liveNums, replayNums, shown>>
Places == 1..MaxFrames

TypeOK ==
  /\ Len(frames) <= MaxFrames
  /\ phase \in {"live", "gone", "replayed"}
  /\ liveNums \subseteq Places
  /\ shown \in [Places -> 0..2]

Init ==
  /\ frames = <<>> /\ phase = "live" /\ liveNums = {} /\ replayNums = <<>>
  /\ shown = [p \in Places |-> 0]

\* The child emits a frame; a connected tab is sent it under its place.
Emit(kind) ==
  /\ phase # "replayed" /\ Len(frames) < MaxFrames
  /\ LET p == Len(frames) + 1
     IN /\ frames' = Append(frames, kind)
        /\ IF phase = "live" /\ kind # "note"
             THEN /\ liveNums' = liveNums \cup {p}
                  /\ shown' = IF kind = "chunk" THEN [shown EXCEPT ![p] = 1] ELSE shown
             ELSE UNCHANGED <<liveNums, shown>>
  /\ UNCHANGED <<phase, replayNums>>

\* The tab's socket closes.
Disconnect == phase = "live" /\ phase' = "gone" /\ UNCHANGED <<frames, liveNums, replayNums, shown>>

Min2(n) == IF n > 2 THEN 2 ELSE n

\* The stored chunks' places, in order.
Stored == SelectSeq([p \in 1..Len(frames) |-> p], LAMBDA p : frames[p] # "progress")
NumberOf(i) == IF GNumberByPlace THEN Stored[i] ELSE i

\* The tab connects again: the stored chunks are replayed, and the client
\* shows each one whose number it does not have.
Replay ==
  /\ phase = "gone" /\ phase' = "replayed"
  /\ replayNums' = [i \in 1..Len(Stored) |-> NumberOf(i)]
  /\ shown' = [p \in Places |->
                 IF \E i \in 1..Len(Stored) : Stored[i] = p /\ NumberOf(i) \notin liveNums
                   THEN Min2(shown[p] + 1) ELSE shown[p]]
  /\ UNCHANGED <<frames, liveNums>>


Next == (\E k \in {"chunk", "progress", "note"} : Emit(k)) \/ Disconnect \/ Replay
Spec == Init /\ [][Next]_vars

\* After a replay the tab has shown every stored chunk exactly once: none
\* dropped (a reply with a hole in it) and none twice (text doubled).
EveryStoredChunkShownOnce ==
  phase = "replayed" => \A i \in 1..Len(Stored) : shown[Stored[i]] = 1
=============================================================================
