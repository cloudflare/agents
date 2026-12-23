------------------------------ MODULE Admission ------------------------------
(* How requests join the chat lane                                               *)
(* Code: packages/agents/src/chat/chat-functions.ts `submitTurn` (the arrival    *)
(* policy: queue, latest, merge, drop; the waiting runs a newer request          *)
(* replaces, whose messages it takes with it), `cancelTurn`; Tasks' lane (one    *)
(* run at a time, pending runs in order, durable); packages/think/src/think.ts   *)
(* `#arrival`, `submitMessages`, `cancelSubmission`, `inspectSubmission`.        *)
(* Requests 1..N arrive in that order; request r brings message r.               *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS N, Policy, MaxResets, MaxCancels,
          \* The guards: TRUE in the real configuration.
          FIFO,               \* the lane starts its oldest waiting run
          CancelRemoves,      \* a request cancelled while it waits never runs
          LaneDurable,        \* waiting runs survive a reset
          CompletedNotRerun,  \* a reset after a turn ended does not run it again
          FoldsReplaced,      \* a request that replaces waiting ones takes their messages
          MapsInternal        \* inspectSubmission shows a documented status only

Reqs == 1..N
Final == {"completed", "aborted", "skipped", "dropped", "error"}
VARIABLES status,   \* none / waiting / running / cut, or a final status
          shown,    \* what inspectSubmission shows for the request
          ends,     \* outcomes delivered for the request
          ran,      \* times the request's turn ran to its end
          carried,  \* the messages the request's turn stores and answers
          waiting,  \* the lane's pending runs, oldest first
          started,  \* the order turns started in
          arrived, resets, cancels
vars == <<status, shown, ends, ran, carried, waiting, started, arrived, resets, cancels>>

Init ==
  /\ status = [r \in Reqs |-> "none"] /\ shown = [r \in Reqs |-> "none"]
  /\ ends = [r \in Reqs |-> 0] /\ ran = [r \in Reqs |-> 0]
  /\ carried = [r \in Reqs |-> {r}] /\ waiting = <<>> /\ started = <<>>
  /\ arrived = 0 /\ resets = 0 /\ cancels = 0

Busy == \E r \in Reqs : status[r] \in {"running", "cut"}
InSeq(s, x) == \E i \in 1..Len(s) : s[i] = x
Without(s, x) == SelectSeq(s, LAMBDA y : y # x)

\* The next request arrives.
Arrive ==
  /\ arrived < N
  /\ LET r == arrived + 1
         replaces == Policy \in {"latest", "merge"}
         old == {w \in Reqs : InSeq(waiting, w)}
     IN /\ arrived' = r
        /\ IF ~Busy /\ waiting = <<>>
           THEN /\ status' = [status EXCEPT ![r] = "running"]
                /\ shown' = [shown EXCEPT ![r] = "running"]
                /\ started' = Append(started, r)
                /\ UNCHANGED <<ends, carried, waiting>>
           ELSE IF Policy = "drop"
           THEN /\ status' = [status EXCEPT ![r] = "dropped"]
                /\ shown' = [shown EXCEPT ![r] = "skipped"]
                /\ ends' = [ends EXCEPT ![r] = ends[r] + 1]
                /\ UNCHANGED <<carried, waiting, started>>
           ELSE IF replaces
           THEN /\ status' = [x \in Reqs |-> IF x \in old THEN "skipped" ELSE IF x = r THEN "waiting" ELSE status[x]]
                /\ shown' = [x \in Reqs |-> IF x \in old THEN "skipped" ELSE IF x = r THEN "pending" ELSE shown[x]]
                /\ ends' = [x \in Reqs |-> IF x \in old THEN ends[x] + 1 ELSE ends[x]]
                /\ carried' = [carried EXCEPT ![r] =
                     IF FoldsReplaced THEN {r} \cup UNION {carried[w] : w \in old} ELSE {r}]
                /\ waiting' = <<r>>
                /\ UNCHANGED started
           ELSE /\ status' = [status EXCEPT ![r] = "waiting"]
                /\ shown' = [shown EXCEPT ![r] = "pending"]
                /\ waiting' = Append(waiting, r)
                /\ UNCHANGED <<ends, carried, started>>
  /\ UNCHANGED <<ran, resets, cancels>>

\* The lane starts a waiting run.
Start ==
  /\ ~Busy /\ waiting # <<>>
  /\ \E i \in 1..Len(waiting) :
       /\ (FIFO => i = 1)
       /\ LET r == waiting[i]
          IN /\ status' = [status EXCEPT ![r] = "running"]
             /\ shown' = [shown EXCEPT ![r] = "running"]
             /\ started' = Append(started, r)
             /\ waiting' = Without(waiting, r)
  /\ UNCHANGED <<ends, ran, carried, arrived, resets, cancels>>

\* The running turn ends.
Finish ==
  \E r \in Reqs :
    /\ status[r] = "running"
    /\ status' = [status EXCEPT ![r] = "completed"]
    /\ shown' = [shown EXCEPT ![r] = "completed"]
    /\ ends' = [ends EXCEPT ![r] = ends[r] + 1]
    /\ ran' = [ran EXCEPT ![r] = ran[r] + 1]
    /\ UNCHANGED <<carried, waiting, started, arrived, resets, cancels>>

\* A caller cancels a request (cancelSubmission, a tab's stop).
Cancel(r) ==
  /\ cancels < MaxCancels /\ status[r] \in {"waiting", "running"}
  /\ cancels' = cancels + 1
  /\ ends' = [ends EXCEPT ![r] = ends[r] + 1]
  /\ shown' = [shown EXCEPT ![r] =
       IF status[r] = "waiting" /\ ~MapsInternal THEN "withdrawn" ELSE "aborted"]
  /\ IF status[r] = "waiting" /\ ~CancelRemoves
     THEN UNCHANGED <<status, waiting>>     \* the variant: it still waits its turn
     ELSE /\ status' = [status EXCEPT ![r] = "aborted"]
          /\ waiting' = Without(waiting, r)
  /\ UNCHANGED <<ran, carried, started, arrived, resets>>

\* The isolate goes while a turn runs, or just after it ended.
Reset ==
  /\ resets < MaxResets
  /\ resets' = resets + 1
  /\ \/ \E r \in Reqs : status[r] = "running" /\ status' = [status EXCEPT ![r] = "cut"]
     \/ (\E r \in Reqs : status[r] = "completed" /\ ~CompletedNotRerun
           /\ status' = [status EXCEPT ![r] = "cut"])
     \/ (~Busy /\ UNCHANGED status)
  /\ IF LaneDurable THEN UNCHANGED waiting ELSE waiting' = <<>>
  /\ UNCHANGED <<shown, ends, ran, carried, started, arrived, cancels>>

\* The cut turn's next attempt: the same request runs on.
Recover ==
  \E r \in Reqs :
    /\ status[r] = "cut"
    /\ status' = [status EXCEPT ![r] = "running"]
    /\ UNCHANGED <<shown, ends, ran, carried, waiting, started, arrived, resets, cancels>>

Next == Arrive \/ Start \/ Finish \/ (\E r \in Reqs : Cancel(r)) \/ Reset \/ Recover
Spec == Init /\ [][Next]_vars

\* ---- the rules ----------------------------------------------------------------
TypeOK == /\ arrived \in 0..N /\ \A r \in Reqs : ends[r] \in 0..3 /\ ran[r] \in 0..3

Idle == ~Busy /\ waiting = <<>>
\* One outcome per request: never two.
\* Harm: a tab is told a request ended twice; a workflow gets two events.
OneOutcome == \A r \in Reqs : ends[r] <= 1

\* No request is lost: once the lane is idle, every request that arrived has its outcome.
\* Harm: a tab spins forever; waitForSubmission never resolves.
NoRequestLost == Idle => \A r \in 1..arrived : ends[r] = 1

\* Turns start in the order their requests arrived.
\* Harm: the transcript reads U2, A2, U1, A1.
InOrder == \A i, j \in 1..Len(started) : i < j => started[i] < started[j]

\* No turn runs to its end twice.
\* Harm: a question answered twice after a restart.
NothingRunTwice == \A r \in Reqs : ran[r] <= 1

\* A waiting request that a newer one replaces has its message taken along.
\* Harm: under latest / merge a question the user sent is neither stored nor answered.
FoldedMessagesKept ==
  \A r \in Reqs : status[r] = "skipped" => \E s \in Reqs : s # r /\ r \in carried[s]

\* inspectSubmission shows a documented status, never an internal word.
NoInternalWord ==
  \A r \in Reqs : shown[r] \in {"none", "pending", "running", "completed", "aborted", "skipped", "error"}
===============================================================================
