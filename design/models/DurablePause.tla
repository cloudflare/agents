------------------------------ MODULE DurablePause ------------------------------
(* A durable-pause action that parks for approval                                   *)
(* Code: packages/think/src/think.ts `pendingApprovals`, `approveExecution`,        *)
(* `rejectExecution`, `#decide` (reads the pending call, submits an approval to the *)
(* harness session, waits), the action ledger and its sweep                         *)
(* (`actionPendingApprovalTtlMs`), `_cfRunConnectionlessContinuation`; the harness  *)
(* applies an approval only to a call that still waits, runs the action, writes the *)
(* outcome into the paused call and continues the reply.                            *)
(* Up to two calls parked by one reply, two callers that decide, resets, later user *)
(* messages, the action removed, the TTL.                                           *)
EXTENDS Naturals, FiniteSets

CONSTANTS Calls, Callers, MaxResets, MaxMessages,
          \* The guards: TRUE in the real configuration.
          ClaimOnce,           \* an approval is applied only to a call that still waits
          NoRerunAfterReset,   \* an action a reset cut off is settled ActionPendingError, not run again
          ResumesDecision,     \* a decision recorded before a reset is finished after it
          DedupeContinuation,  \* a continuation runs only for an outcome no model call has read
          OwedDurable,         \* the continuation an outcome asked for survives a reset
          PauseSurvives,       \* a later user message leaves a parked call parked
          SweepKeepsFresh,     \* the TTL sweep removes only calls older than the TTL
          RemovedRunsNothing   \* an approval for an action the app no longer offers runs nothing

None == "none"
VARIABLES st,        \* per call: parked / claimed / running / ran / denied / pendingError / expired / failed
          exec,      \* per call: how many times the action's side effect ran
          by,        \* per call: what took it out of parked
          aged,      \* calls older than the TTL
          caller,    \* per caller: idle, or the call and verdict it read as pending
          worker,    \* the call whose decision the harness is working on, or none
          owed,      \* settled calls whose outcome no model call has read
          conts,     \* continuation calls made
          emptyConts,\* continuation calls that read no new outcome
          offered, ranRemoved, down, resets, messages
vars == <<st, exec, by, aged, caller, worker, owed, conts, emptyConts, offered, ranRemoved, down, resets, messages>>

Init ==
  /\ st = [c \in Calls |-> "parked"] /\ exec = [c \in Calls |-> 0]
  /\ by = [c \in Calls |-> None] /\ aged = {}
  /\ caller = [k \in Callers |-> [c |-> 0, approve |-> FALSE]]
  /\ worker = 0 /\ owed = {} /\ conts = 0 /\ emptyConts = 0
  /\ offered = TRUE /\ ranRemoved = FALSE /\ down = FALSE /\ resets = 0 /\ messages = 0

\* approveExecution / rejectExecution, first half: the call is read as pending.
Read(k, c, approve) ==
  /\ ~down /\ caller[k].c = 0 /\ st[c] = "parked"
  /\ caller' = [caller EXCEPT ![k] = [c |-> c, approve |-> approve]]
  /\ UNCHANGED <<st, exec, by, aged, worker, owed, conts, emptyConts, offered, ranRemoved, down, resets, messages>>

\* Second half: the decision reaches the harness, one at a time.
Apply(k) ==
  /\ ~down /\ caller[k].c # 0 /\ worker = 0
  /\ LET c == caller[k].c
     IN /\ caller' = [caller EXCEPT ![k] = [c |-> 0, approve |-> FALSE]]
        /\ IF ClaimOnce /\ st[c] # "parked"
           THEN \* "no longer pending": nothing happens
                UNCHANGED <<st, by, worker, owed>>
           ELSE IF ~caller[k].approve \/ (~offered /\ RemovedRunsNothing)
           THEN /\ st' = [st EXCEPT ![c] = "denied"]
                /\ by' = [by EXCEPT ![c] = "decision"]
                /\ owed' = owed \cup {c}
                /\ UNCHANGED worker
           ELSE /\ st' = [st EXCEPT ![c] = "claimed"]
                /\ by' = [by EXCEPT ![c] = "decision"]
                /\ worker' = c
                /\ UNCHANGED owed
  /\ ranRemoved' = (ranRemoved \/ (caller[k].approve /\ ~offered /\ ~RemovedRunsNothing
                                   /\ ~(ClaimOnce /\ st[caller[k].c] # "parked")))
  /\ UNCHANGED <<exec, aged, conts, emptyConts, offered, down, resets, messages>>

\* The approved action's side effect. The action is looked up when the approval
\* is checked (Apply), not again here: one the app stops offering between the
\* check and this step still runs (measured on main 215824c2f; accepted as designed).
RunAction ==
  /\ ~down /\ worker # 0 /\ st[worker] = "claimed"
  /\ st' = [st EXCEPT ![worker] = "running"]
  /\ exec' = [exec EXCEPT ![worker] = exec[worker] + 1]
  /\ UNCHANGED <<by, aged, caller, worker, owed, conts, emptyConts, offered, ranRemoved, down, resets, messages>>

\* Its outcome is written into the paused call, and a continuation is owed.
FinishAction ==
  /\ ~down /\ worker # 0 /\ st[worker] = "running"
  /\ st' = [st EXCEPT ![worker] = "ran"]
  /\ owed' = owed \cup {worker}
  /\ worker' = 0
  /\ UNCHANGED <<exec, by, aged, caller, conts, emptyConts, offered, ranRemoved, down, resets, messages>>

\* The reply continues: a model call that reads every outcome settled so far.
\* Two approvals may make two calls (accepted): each reads a new outcome.
Continue ==
  /\ ~down /\ worker = 0 /\ owed # {}
  /\ conts' = conts + 1 /\ owed' = {}
  /\ UNCHANGED <<st, exec, by, aged, caller, worker, emptyConts, offered, ranRemoved, down, resets, messages>>

\* Only without DedupeContinuation: a continuation delivered again runs again.
ContinueAgain ==
  /\ ~DedupeContinuation /\ ~down /\ worker = 0 /\ conts > 0 /\ owed = {} /\ emptyConts = 0
  /\ conts' = conts + 1 /\ emptyConts' = emptyConts + 1
  /\ UNCHANGED <<st, exec, by, aged, caller, worker, owed, offered, ranRemoved, down, resets, messages>>

\* A later user message: its turn reads the outcomes so far.
LaterMessage ==
  /\ ~down /\ worker = 0 /\ messages < MaxMessages
  /\ messages' = messages + 1 /\ owed' = {}
  /\ IF PauseSurvives THEN UNCHANGED <<st, by>>
     ELSE /\ st' = [c \in Calls |-> IF st[c] = "parked" THEN "failed" ELSE st[c]]
          /\ by' = [c \in Calls |-> IF st[c] = "parked" THEN "message" ELSE by[c]]
  /\ UNCHANGED <<exec, aged, caller, worker, conts, emptyConts, offered, ranRemoved, down, resets>>

\* Time passes beyond the TTL for a call still parked.
Age(c) ==
  /\ st[c] = "parked" /\ c \notin aged
  /\ aged' = aged \cup {c}
  /\ UNCHANGED <<st, exec, by, caller, worker, owed, conts, emptyConts, offered, ranRemoved, down, resets, messages>>

\* The app stops offering the action.
RemoveAction ==
  /\ offered /\ offered' = FALSE
  /\ UNCHANGED <<st, exec, by, aged, caller, worker, owed, conts, emptyConts, ranRemoved, down, resets, messages>>

\* The isolate goes: callers' RPCs fail, the harness's work stops.
Reset ==
  /\ ~down /\ resets < MaxResets
  /\ down' = TRUE /\ resets' = resets + 1
  /\ caller' = [k \in Callers |-> [c |-> 0, approve |-> FALSE]]
  /\ owed' = IF OwedDurable THEN owed ELSE {}
  /\ UNCHANGED <<st, exec, by, aged, worker, conts, emptyConts, offered, ranRemoved, messages>>

\* The next start: the sweep, then what the reset cut off.
Restart ==
  /\ down /\ down' = FALSE
  /\ LET cut == worker
         swept(c) == st[c] = "parked" /\ (c \in aged \/ ~SweepKeepsFresh)
         midAction(c) == c = cut /\ st[c] = "running"
     IN /\ st' = [c \in Calls |->
                    IF swept(c) THEN "expired"
                    ELSE IF midAction(c) THEN (IF NoRerunAfterReset THEN "pendingError" ELSE "claimed")
                    ELSE st[c]]
        /\ by' = [c \in Calls |->
                    IF swept(c) THEN (IF c \in aged THEN "ttl" ELSE "sweep") ELSE by[c]]
        /\ owed' = IF cut # 0 /\ st[cut] = "running" /\ NoRerunAfterReset
                   THEN owed \cup {cut} ELSE owed
        /\ worker' = IF cut = 0 THEN 0
                     ELSE IF st[cut] = "running"
                     THEN (IF NoRerunAfterReset THEN 0 ELSE cut)
                     ELSE (IF ResumesDecision THEN cut ELSE 0)
  /\ UNCHANGED <<exec, aged, caller, conts, emptyConts, offered, ranRemoved, resets, messages>>

Next ==
  \/ \E k \in Callers, c \in Calls, a \in BOOLEAN : Read(k, c, a)
  \/ \E k \in Callers : Apply(k)
  \/ RunAction \/ FinishAction \/ Continue \/ ContinueAgain \/ LaterMessage
  \/ (\E c \in Calls : Age(c)) \/ RemoveAction \/ Reset \/ Restart

Spec == Init /\ [][Next]_vars

\* ---- the rules -----------------------------------------------------------------
States == {"parked", "claimed", "running", "ran", "denied", "pendingError", "expired", "failed", "deferred"}
TypeOK == /\ st \in [Calls -> States] /\ worker \in Calls \cup {0} /\ owed \subseteq Calls

\* An approval runs the action at most once, whoever approves and whatever resets.
\* Harm: a payment or an email twice.
AtMostOnce == \A c \in Calls : exec[c] <= 1

Quiet == ~down /\ worker = 0 /\ \A k \in Callers : caller[k].c = 0
\* Nothing waits forever: when nothing is in flight, no call is half decided.
\* Harm: a call that is neither listed as pending nor settled; the reply never continues.
NothingStuck == Quiet => \A c \in Calls : st[c] \notin {"claimed", "running"}

\* The reply continues for a new outcome only: never twice for one approval.
\* (Two approvals may make two calls: accepted.) Harm: an extra model
\* call and a doubled answer.
ContinuationReadsNew == emptyConts = 0

\* No outcome is left unread: a settled call's continuation is owed until a
\* model call has read it. Harm: the action ran and the reply never says so.
NoOutcomeLost ==
  \A c \in Calls : st[c] \in {"ran", "denied", "pendingError"} =>
    (c \in owed \/ conts > 0 \/ messages > 0)

\* A parked call leaves that state only by a decision or by the TTL.
\* Harm: an approval the user was promised days for is gone after the next message.
ParkedSurvives == \A c \in Calls : by[c] \in {None, "decision", "ttl"}

\* An approval taken when the app no longer offers the action runs nothing.
\* (An action removed AFTER its approval was checked still runs: by design.)
RemovedActionNeverRuns == ~ranRemoved
====================================================================================
