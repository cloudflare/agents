------------------------- MODULE RecoveryIncident -------------------------
(* One reply cut by a reset of the isolate, or by an error or a stall the  *)
(* turn tries again after: the attempts, the budget, the app's hook, the   *)
(* recovery events, and how it ends; with a stop or a clear at any point,  *)
(* a second reset, and a hook that declines or throws.                      *)
(*                                                                          *)
(* Code (main c6a573ae9):                                            *)
(*   packages/agents/src/chat/chat-host.ts   the turn definition: publish,  *)
(*       tryAgainAfter, the recovery block of an attempt (evaluate, the     *)
(*       hook, give up), report; recoveryEndsIn, recoveryOpen               *)
(*   packages/agents/src/chat/recovery-incident.ts                           *)
(*       evaluateChatRecoveryIncident (the budget)                           *)
(*   packages/agents/src/chat/chat-functions.ts  cancelTurn, clearChat      *)
EXTENDS Naturals, Sequences

CONSTANTS
  MaxAttempts,     \* chatRecovery.maxAttempts
  MaxInterrupted,  \* chatRecovery.maxInterruptedAttempts
  MaxProgress,     \* chunks the reply can stream
  MaxResets,       \* resets of the isolate
  MaxEvents,       \* bound on the event log (a state constraint)
  AllowStop, AllowClear, AllowHang,
  \* The guards. TRUE is the code; FALSE removes the guard (a variant).
  GTerminalOnce,      \* publish(): one end of a recovery per attempt (recoveryOver) and per isolate (recoveryEndsIn)
  GStopSaysEnd,       \* cancelTurn(): a stop says the recovery is over itself (#3602), for an attempt that never returns
  GReportEndsRecovery,\* report(): a turn that was being recovered says how its recovery ended
  GInterruptedBudget, \* evaluate: attempts that died with their isolate are counted and bounded
  GTransientBudget,   \* evaluate / tryAgainAfter: failures the turn tried again after are bounded
  GHookThrowGivesUp,  \* a hook that throws ends the turn (recovery_error)
  GDetectedAtFailure  \* (decided, not in the code yet) detected and attempt are published at the failure, before scheduled

VARIABLES
  run,        \* "running" | "backoff" | "dead" | "ended"
  hung,       \* the running attempt's model call ignores the stop: it never returns
  recovering, \* this attempt is a recovery attempt (its recovery block ran)
  progress,   \* chunks stored
  incident,   \* the budget's record: [open, attempt, progress, interrupted, status]
  failed,     \* the failure record: [failures, retries, live]
  streak,     \* attempts since the reply last grew
  said,       \* this isolate has published the recovery's end (recoveryEndsIn)
  attemptSaid,\* this attempt has published the recovery's end (recoveryOver)
  abort,      \* "no" | "stop" | "clear"
  resets,
  events,     \* the recovery events published, in order
  reports,    \* results the turn reported (onResponse)
  lost,       \* nobody reports the turn's end: its last attempt never returned (it hung, or the isolate was reset under a stop), or it was stopped while it waited to be woken
  wrong       \* the reply went on after the app's hook threw

vars == <<run, hung, recovering, progress, incident, failed, streak, said,
          attemptSaid, abort, resets, events, reports, lost, wrong>>

NoIncident == [open |-> FALSE, attempt |-> 0, progress |-> 0, interrupted |-> 0, status |-> "none"]
NoFailure == [failures |-> 0, retries |-> 0, live |-> FALSE]
Terminal == {"completed", "failed", "skipped", "exhausted"}

TypeOK ==
  /\ run \in {"running", "backoff", "dead", "ended"}
  /\ hung \in BOOLEAN /\ recovering \in BOOLEAN
  /\ progress \in 0..MaxProgress
  /\ incident.status \in {"none", "attempting", "skipped", "exhausted"}
  /\ failed.live \in BOOLEAN
  /\ said \in BOOLEAN /\ attemptSaid \in BOOLEAN
  /\ abort \in {"no", "stop", "clear"}
  /\ resets \in 0..MaxResets
  /\ reports \in 0..2 /\ lost \in BOOLEAN /\ wrong \in BOOLEAN

Init ==
  /\ run = "running" /\ hung = FALSE /\ recovering = FALSE
  /\ progress = 0 /\ incident = NoIncident /\ failed = NoFailure
  /\ streak = 0 /\ said = FALSE /\ attemptSaid = FALSE /\ abort = "no"
  /\ resets = 0 /\ events = <<>> /\ reports = 0 /\ lost = FALSE /\ wrong = FALSE

\* Whether the turn is being recovered (recoveryOpen).
Open == incident.open \/ failed.failures > 0

\* publish(): a recovery event. An end is said once per attempt and per isolate.
Publish(log, type) ==
  IF type \in Terminal /\ GTerminalOnce /\ (said \/ attemptSaid)
    THEN log
    ELSE Append(log, type)
SaidAfter(type) == said \/ type \in Terminal

\* report(): the turn's result. A turn that was being recovered says how
\* its recovery ended, unless this attempt has said so.
Report(log, how) ==
  IF GReportEndsRecovery /\ Open /\ ~attemptSaid THEN Publish(log, how) ELSE log

\* ---- an attempt --------------------------------------------------------

\* The model streams some of the reply.
Chunk ==
  /\ run = "running" /\ ~hung /\ abort = "no" /\ progress < MaxProgress
  /\ progress' = progress + 1 /\ streak' = 0
  /\ UNCHANGED <<run, hung, recovering, incident, failed, said, attemptSaid,
                 abort, resets, events, reports, lost, wrong>>

\* The reply finished.
Complete ==
  /\ run = "running" /\ ~hung /\ abort = "no"
  /\ run' = "ended" /\ reports' = reports + 1
  /\ events' = Report(events, "completed")
  /\ said' = (said \/ (Open /\ GReportEndsRecovery))
  /\ attemptSaid' = (attemptSaid \/ (Open /\ GReportEndsRecovery))
  /\ UNCHANGED <<hung, recovering, progress, incident, failed, streak, abort, resets, lost, wrong>>

\* tryAgainAfter(): the model's call failed with an error the turn tries
\* again after (or stalled). Given up once it failed maxAttempts times with
\* nothing streamed; else the next attempt is scheduled.
LiveFail ==
  /\ run = "running" /\ ~hung /\ abort = "no"
  /\ LET n == failed.failures + 1
         spent == GTransientBudget /\ n >= MaxAttempts /\ progress = 0
     IN IF spent
          THEN /\ run' = "ended" /\ reports' = reports + 1
               /\ events' = Publish(events, "exhausted")
               /\ said' = TRUE /\ attemptSaid' = TRUE
               /\ UNCHANGED <<failed, incident, streak>>
          ELSE /\ run' = "backoff"
               /\ failed' = [failures |-> n,
                             retries |-> failed.retries + (IF incident.open THEN 1 ELSE 0),
                             live |-> TRUE]
               /\ events' =
                    IF GDetectedAtFailure
                      THEN Append(Append(
                             IF incident.open THEN events ELSE Append(events, "detected"),
                             "attempt"), "scheduled")
                      ELSE Append(events, "scheduled")
               \* With the ruling the budget's record is opened here.
               /\ incident' =
                    IF GDetectedAtFailure /\ ~incident.open
                      THEN [open |-> TRUE, attempt |-> 1, progress |-> progress,
                            interrupted |-> 0, status |-> "attempting"]
                      ELSE incident
               /\ UNCHANGED <<reports, said, attemptSaid, streak>>
  /\ UNCHANGED <<hung, recovering, progress, abort, resets, lost, wrong>>

\* The isolate is reset: a running attempt dies; what the isolate remembered goes.
Reset ==
  /\ resets < MaxResets /\ run # "ended"
  /\ resets' = resets + 1
  \* A run that was stopped is cancelled: it does not run again.
  /\ run' = IF abort # "no" THEN "ended" ELSE IF run = "running" THEN "dead" ELSE run
  /\ lost' = (lost \/ (abort # "no" /\ run = "running"))
  /\ hung' = FALSE /\ said' = FALSE /\ attemptSaid' = FALSE
  /\ UNCHANGED <<recovering, progress, incident, failed, streak, abort, events, reports, wrong>>

\* The next attempt starts with its recovery block: the budget is asked
\* (evaluateChatRecoveryIncident), then the app's hook.
\*   decision: "continue" | "decline" | "throw"
Recover(decision, quick) ==
  /\ run \in {"dead", "backoff"} /\ abort = "no"
  /\ LET live == failed.live
         grew == incident.open /\ progress > incident.progress
         \* A recovery right after the last one (the debounce) is not counted again.
         n == IF grew THEN 1
              ELSE IF incident.open /\ quick THEN incident.attempt
              ELSE incident.attempt + 1
         interrupted == incident.interrupted + (IF live THEN 0 ELSE 1)
         spent == \/ (GInterruptedBudget /\ interrupted >= MaxInterrupted)
                  \/ (GTransientBudget /\ incident.open /\ failed.retries >= MaxAttempts)
                  \/ n > MaxAttempts
         log0 == IF GDetectedAtFailure /\ live
                   THEN events  \* said at the failure
                   ELSE Append(IF incident.open THEN events ELSE Append(events, "detected"), "attempt")
         gaveUp == spent \/ decision = "decline" \/ (decision = "throw" /\ GHookThrowGivesUp)
         how == IF spent \/ decision = "throw" THEN "exhausted" ELSE "skipped"
     IN /\ incident' = [open |-> TRUE, attempt |-> n,
                        progress |-> IF progress > incident.progress THEN progress ELSE incident.progress,
                        interrupted |-> interrupted,
                        status |-> IF spent THEN "exhausted"
                                   ELSE IF decision = "decline" THEN "skipped" ELSE "attempting"]
        /\ failed' = [failed EXCEPT !.live = FALSE]
        /\ streak' = IF grew THEN 1 ELSE streak + 1
        /\ attemptSaid' = gaveUp
        /\ IF gaveUp
             THEN /\ run' = "ended" /\ reports' = reports + 1
                  /\ events' = IF GTerminalOnce /\ said THEN log0 ELSE Append(log0, how)
                  /\ said' = TRUE
                  /\ UNCHANGED recovering
             ELSE /\ run' = "running" /\ recovering' = TRUE
                  /\ events' = log0
                  /\ UNCHANGED <<reports, said>>
        /\ wrong' = (wrong \/ (decision = "throw" /\ ~gaveUp))
  /\ UNCHANGED <<hung, progress, abort, resets, lost>>

\* The running attempt's model call stops answering (it ignores its signal too).
Hang ==
  /\ AllowHang /\ run = "running" /\ ~hung
  /\ hung' = TRUE
  /\ UNCHANGED <<run, recovering, progress, incident, failed, streak, said,
                 attemptSaid, abort, resets, events, reports, lost, wrong>>

\* cancelTurn() / clearChat(): a stop or a clear.
\*  - a run waiting out its retry is ended there, and its recovery said over;
\*  - a run that waits to be woken after a reset is cancelled, and its
\*    recovery said over;
\*  - a running attempt has its signal aborted; a recovery is said over at
\*    once (#3602), since the attempt may never return.
Cancel(kind) ==
  /\ (kind = "stop" => AllowStop) /\ (kind = "clear" => AllowClear)
  /\ run # "ended" /\ abort = "no"
  /\ abort' = kind
  /\ IF run = "running"
       THEN /\ events' = IF GStopSaysEnd /\ Open /\ ~(GTerminalOnce /\ said)
                           THEN Append(events, "skipped") ELSE events
            /\ said' = (said \/ (GStopSaysEnd /\ Open))
            /\ UNCHANGED <<run, reports, attemptSaid, lost>>
       ELSE \* backoff or dead: the run does not run again. One that waited
            \* out its retry has its end told to the host (turnEnded); one
            \* that waited to be woken after a reset is cancelled and nobody
            \* reports it.
            /\ run' = "ended"
            /\ reports' = IF run = "backoff" THEN reports + 1 ELSE reports
            /\ lost' = (lost \/ run = "dead")
            /\ events' = IF Open /\ ~(GTerminalOnce /\ said /\ run = "dead")
                           THEN Append(events, "skipped") ELSE events
            /\ said' = (said \/ Open)
            /\ UNCHANGED attemptSaid
  /\ UNCHANGED <<hung, recovering, progress, incident, failed, streak, resets, wrong>>

\* A stopped attempt that returns: it reports aborted, and says how its
\* recovery ended unless that was said.
Aborted ==
  /\ run = "running" /\ ~hung /\ abort # "no"
  /\ run' = "ended" /\ reports' = reports + 1
  /\ events' = Report(events, "skipped")
  /\ said' = (said \/ (Open /\ GReportEndsRecovery))
  /\ attemptSaid' = (attemptSaid \/ (Open /\ GReportEndsRecovery))
  /\ UNCHANGED <<hung, recovering, progress, incident, failed, streak, abort, resets, lost, wrong>>

\* A stopped attempt that never returns is dropped with its run.
Dropped ==
  /\ run = "running" /\ hung /\ abort # "no"
  /\ run' = "ended" /\ lost' = TRUE
  /\ UNCHANGED <<hung, recovering, progress, incident, failed, streak, said,
                 attemptSaid, abort, resets, events, reports, wrong>>

Next ==
  \/ Chunk \/ Complete \/ LiveFail \/ Reset \/ Hang \/ Aborted \/ Dropped
  \/ \E d \in {"continue", "decline", "throw"}, q \in BOOLEAN : Recover(d, q)
  \/ \E k \in {"stop", "clear"} : Cancel(k)

Spec == Init /\ [][Next]_vars

Bounded == Len(events) <= MaxEvents /\ streak <= MaxAttempts + MaxInterrupted + 2

\* ---- the rules -------------------------------------------------------------

Count(type) == Len(SelectSeq(events, LAMBDA e : e = type))
Ends == Len(SelectSeq(events, LAMBDA e : e \in Terminal))
FirstOf(type) == CHOOSE i \in 1..Len(events) : events[i] = type /\ \A j \in 1..(i - 1) : events[j] # type

\* A recovery is detected once, before anything else is said of it.
DetectedFirstAndOnce ==
  /\ Count("detected") <= 1
  /\ (events # <<>> => events[1] = "detected")

\* A recovery's end is said at most once, and nothing is said after it.
OneEndAndNothingAfter ==
  /\ Ends <= 1
  /\ \A i \in 1..Len(events) : events[i] \in Terminal => i = Len(events)

\* Once the turn is over, a recovery that was said to have begun was said to have ended.
NoRecoveryLeftOpen == (run = "ended" /\ events # <<>>) => Ends = 1

\* The turn never runs more attempts without the reply growing than the budgets allow.
AttemptsWithinBudget == streak <= MaxAttempts + MaxInterrupted

\* The turn reports its result once (never twice; once it is over, unless
\* its attempt never returned).
OneResult == reports <= 1 /\ (run = "ended" /\ ~lost => reports = 1)

\* A hook that throws ends the turn: the reply does not go on.
HookThrowEndsTheTurn == ~wrong

=============================================================================
