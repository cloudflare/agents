---------------------------- MODULE ReplyEnd ----------------------------
(* One chat request R on one or two sockets: the offer of its stream, the  *)
(* acknowledgement and its replay, the live chunks, the end; with a socket *)
(* that is replaced, a stop, a clear, the model's own error, and an error  *)
(* the turn tries again after (the same request id).                        *)
(*                                                                          *)
(* Code (main c6a573ae9):                                            *)
(*   packages/agents/src/chat/chat-functions.ts  resumeChat, replayTurn,    *)
(*       cancelTurn, clearChat, endUnstarted, forgetTab                     *)
(*   packages/agents/src/chat/chat-host.ts       send (live frames and the  *)
(*       end), offerStream, report; offeredIn / replayedIn / parkedIn       *)
(* A step is what the code does between two awaits that leave the          *)
(* isolate's microtasks (a frame arriving, the model's next chunk).        *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Tabs,            \* the pages, one socket each at a time
  Origin,          \* the tab that sent the request
  MaxChunks,       \* chunks the reply streams
  MaxReconnects,   \* times a socket is replaced
  MaxResumes,      \* resume requests a tab sends on one socket beyond the first
  MaxRetries,      \* times the reply is cut by an error the turn tries again after
  AllowStop, AllowClear, AllowError,
  \* The guards. TRUE is the code; FALSE removes the guard (a variant).
  GHoldOffered,       \* send(): a tab offered the stream gets no live chunk until its replay
  GEndMarksOffered,   \* send(): an end sent to an offered, un-acked tab marks it replayed
  GRelease,           \* replayTurn(): the replay's end releases the tab to the live frames
  GAbortStops,        \* the turn's loop streams nothing once its signal is aborted
  GOneOffer,          \* resumeChat(): a tab that has the offer or the replay is not offered again
  GReplayOnce,        \* replayTurn(): a second acknowledgement replays nothing
  GWipeTerminals,     \* clearChat(): the recorded ends go with the transcript
  GClearEndsRetrying, \* clearChat(): a request waiting out its retry is ended on every tab (#3611)
  ReplayInSteps,      \* TRUE in a sub-agent: the replay's reads cross to the parent, so the turn and a clear run between them; FALSE at the root (the reads are synchronous)
  GReplayRechecks,    \* a replay looks at the request again when it is done: it sends the recorded end it missed, or an end of its own when none is recorded any more (#3748)
  GToldOnce           \* tellEnd(): a socket is sent a request's end once, live or replayed (#3618)

VARIABLES
  phase,     \* "queued" | "streaming" | "retrying" | "ended"
  started,   \* the running attempt has streamed a chunk
  retries,   \* attempts cut by an error so far
  seq,       \* chunks the stream holds
  term,      \* the recorded end (KV): "none" | "done" | "error" | "aborted" | "skipped"
  abort,     \* the running turn's signal: "no" | "stop" | "clear"
  clearing,  \* a clear waits for the running turn to stop
  cleared,   \* the clear is over: transcript and recorded ends wiped
  offered,   \* tabs offered the stream, held back from live frames (offeredIn)
  replayed,  \* tabs the stream was replayed to, or that had its end (replayedIn)
  parked,    \* tabs waiting for the stream to start (parkedIn)
  toAck,     \* tabs holding an unanswered STREAM_RESUMING (they will acknowledge)
  reconns,   \* socket replacements so far
  resumes,   \* per tab, resume requests sent on this socket
  waits,     \* per tab: the page still shows R as running
  shown,     \* per socket: it was shown R (sent it, was offered it, or got a chunk)
  ends,      \* per socket: end frames of R received since it last asked
  last,      \* per socket: highest chunk its reader received
  bad,       \* a reader got a chunk twice or out of order
  late,      \* a frame of R was sent after the clear was over
  afterStop, \* a chunk was streamed after a stop or clear reached the turn
  mid        \* per tab: its replay has read the request's state and is not finished: "no" | "live" (it saw it streaming) | "ended"

srv == <<phase, started, retries, seq, term, abort, clearing, cleared>>
tabsrv == <<offered, replayed, parked, toAck>>
cli == <<waits, shown, ends, last>>
flags == <<bad, late, afterStop>>
vars == <<srv, tabsrv, cli, flags, reconns, resumes, mid>>

TypeOK ==
  /\ phase \in {"queued", "streaming", "retrying", "ended"}
  /\ started \in BOOLEAN /\ retries \in 0..MaxRetries
  /\ seq \in 0..MaxChunks
  /\ term \in {"none", "done", "error", "aborted", "skipped"}
  /\ abort \in {"no", "stop", "clear"}
  /\ clearing \in BOOLEAN /\ cleared \in BOOLEAN
  /\ offered \subseteq Tabs /\ replayed \subseteq Tabs /\ parked \subseteq Tabs
  /\ toAck \subseteq Tabs
  /\ reconns \in 0..MaxReconnects
  /\ resumes \in [Tabs -> 0..(MaxResumes + 1)]
  /\ waits \in [Tabs -> BOOLEAN] /\ shown \in [Tabs -> BOOLEAN]
  /\ ends \in [Tabs -> 0..3]
  /\ last \in [Tabs -> 0..MaxChunks]
  /\ bad \in BOOLEAN /\ late \in BOOLEAN /\ afterStop \in BOOLEAN

Init ==
  /\ phase = "queued" /\ started = FALSE /\ retries = 0 /\ seq = 0
  /\ term = "none" /\ abort = "no" /\ clearing = FALSE /\ cleared = FALSE
  /\ offered = {} /\ replayed = {} /\ parked = {} /\ toAck = {}
  /\ reconns = 0 /\ resumes = [t \in Tabs |-> 0]
  /\ waits = [t \in Tabs |-> t = Origin]
  /\ shown = [t \in Tabs |-> t = Origin]
  /\ ends = [t \in Tabs |-> 0] /\ last = [t \in Tabs |-> 0]
  /\ bad = FALSE /\ late = FALSE /\ afterStop = FALSE
  /\ mid = [t \in Tabs |-> "no"]

Min(x, y) == IF x < y THEN x ELSE y
\* An end frame reaches the sockets in `to`.
EndsTo(to) == [t \in Tabs |-> IF t \in to THEN Min(ends[t] + 1, 3) ELSE ends[t]]
LetGo(to) == [t \in Tabs |-> IF t \in to THEN FALSE ELSE waits[t]]

\* ---- the turn ----------------------------------------------------------

Start ==
  /\ phase = "queued" /\ abort = "no" /\ ~clearing
  /\ phase' = "streaming"
  /\ UNCHANGED <<started, retries, seq, term, abort, clearing, cleared,
                 tabsrv, cli, flags, reconns, resumes>>
  /\ UNCHANGED mid

\* The reply's next chunk: stored, then sent to every tab not held back.
\* Before an attempt's first, offerStream() offers the stream to the tabs
\* that wait for it.
Chunk ==
  /\ phase = "streaming" /\ seq < MaxChunks
  /\ (GAbortStops => abort = "no")
  /\ LET n == seq + 1
         newly == IF ~started THEN parked \ (offered \cup replayed) ELSE {}
         off == offered \cup newly
         to == IF GHoldOffered THEN Tabs \ off ELSE Tabs
     IN /\ seq' = n /\ started' = TRUE
        /\ offered' = off
        /\ toAck' = toAck \cup newly
        /\ parked' = IF ~started THEN {} ELSE parked
        /\ last' = [t \in Tabs |-> IF t \in to THEN n ELSE IF t \in newly THEN 0 ELSE last[t]]
        /\ bad' = (bad \/ \E t \in to : last[t] >= n)
        /\ shown' = [t \in Tabs |-> shown[t] \/ t \in to \/ t \in newly]
        /\ waits' = [t \in Tabs |-> waits[t] \/ t \in to \/ t \in newly]
        /\ late' = (late \/ cleared)
        /\ afterStop' = (afterStop \/ abort # "no")
  /\ UNCHANGED <<phase, retries, term, abort, clearing, cleared, replayed,
                 ends, reconns, resumes>>
  /\ UNCHANGED mid

\* send({ done: true }): the end, to every tab but one that is offered and
\* replayed (a replay in flight); an offered tab that never acknowledged has
\* then had its end.
SendEnd(outcome) ==
  LET unacked == offered \ replayed
      to == Tabs \ (offered \cap replayed)
  IN /\ phase' = "ended" /\ term' = outcome
     /\ ends' = EndsTo(to) /\ waits' = LetGo(to)
     /\ offered' = IF GEndMarksOffered THEN offered \ unacked ELSE offered
     /\ replayed' = IF GEndMarksOffered THEN replayed \cup unacked ELSE replayed
     /\ parked' = {}
     /\ late' = (late \/ cleared)
     /\ UNCHANGED <<started, retries, seq, abort, clearing, cleared, toAck,
                    shown, last, bad, afterStop, reconns, resumes>>
  /\ UNCHANGED mid

EndOk == phase = "streaming" /\ abort = "no" /\ seq = MaxChunks /\ SendEnd("done")
EndError == AllowError /\ phase = "streaming" /\ abort = "no" /\ SendEnd("error")
EndAborted == phase = "streaming" /\ abort # "no" /\ SendEnd("aborted")

\* An error the turn tries again after (a provider's 429 or 503): the run
\* waits out its backoff, then streams on under the same request id.
RetryFail ==
  /\ phase = "streaming" /\ abort = "no" /\ retries < MaxRetries
  /\ phase' = "retrying" /\ retries' = retries + 1
  /\ UNCHANGED <<started, seq, term, abort, clearing, cleared, tabsrv, cli,
                 flags, reconns, resumes>>
  /\ UNCHANGED mid

RetryResume ==
  /\ phase = "retrying" /\ ~clearing
  /\ phase' = "streaming" /\ started' = FALSE
  /\ UNCHANGED <<retries, seq, term, abort, clearing, cleared, tabsrv, cli,
                 flags, reconns, resumes>>
  /\ UNCHANGED mid

\* ---- a tab's frames ------------------------------------------------------

\* resumeChat(): a tab asks what streams (on connect, or when a chat mounts).
Resume(t) ==
  /\ resumes[t] <= MaxResumes
  /\ resumes' = [resumes EXCEPT ![t] = @ + 1]
  /\ IF phase = "streaming" /\ started
       THEN \* the stream is offered, once
            IF GOneOffer /\ t \in (offered \cup replayed)
              THEN UNCHANGED <<tabsrv, cli, late>>
              ELSE /\ offered' = offered \cup {t}
                   /\ toAck' = toAck \cup {t}
                   /\ parked' = parked \ {t}
                   /\ shown' = [shown EXCEPT ![t] = TRUE]
                   /\ waits' = [waits EXCEPT ![t] = TRUE]
                   \* The offer starts a reader from the reply's first chunk
                   \* (a chat that mounted, or one back on a new socket).
                   /\ last' = [last EXCEPT ![t] = 0]
                   /\ late' = (late \/ cleared)
                   /\ UNCHANGED <<replayed, ends>>
       ELSE IF phase # "ended"
         THEN \* accepted and not streaming (queued, or waiting out a retry):
              \* the tab keeps waiting (STREAM_PENDING)
              /\ parked' = parked \cup {t}
              /\ UNCHANGED <<offered, replayed, toAck, cli, late>>
         ELSE \* ended: offered as a stream whose end follows the ack, or idle
              LET hadEnd == t \in replayed
                  offer == /\ term # "none"
                           /\ (waits[t] \/ term = "error")
                           /\ ~(hadEnd /\ term # "error")
              IN IF offer
                   THEN /\ replayed' = replayed \ {t}
                        /\ toAck' = toAck \cup {t}
                        /\ shown' = [shown EXCEPT ![t] = TRUE]
                        \* A reader that had the end and asks again (a chat
                        \* that mounted again, or the same one after an
                        \* error) is a new ask: its end is owed once more.
                        /\ ends' = [ends EXCEPT ![t] = 0]
                        /\ late' = (late \/ cleared)
                        /\ UNCHANGED <<offered, parked, waits, last>>
                   ELSE \* STREAM_RESUME_NONE (idle): the page lets go of R
                        /\ waits' = [waits EXCEPT ![t] = FALSE]
                        /\ UNCHANGED <<tabsrv, shown, ends, last, late>>
  /\ UNCHANGED <<srv, bad, afterStop, reconns>>
  /\ UNCHANGED mid

\* replayTurn(): the tab acknowledged the offer. One step: every await in it
\* (streams.status, readBatches up to the tail, the stored list) resolves
\* without leaving the isolate's microtasks (streams.ts reads synchronous
\* SQLite), so nothing of the turn runs in between.
Ack(t) ==
  /\ ~ReplayInSteps /\ t \in toAck
  /\ toAck' = toAck \ {t}
  /\ IF GReplayOnce /\ t \in replayed
       THEN \* a second acknowledgement replays nothing
            UNCHANGED <<replayed, offered, cli, bad, late>>
       ELSE /\ replayed' = replayed \cup {t}
            /\ IF phase # "streaming"
                 THEN \* not streaming (ended, or its stream settled): the
                      \* recorded end, if there is one
                      /\ offered' = offered \ {t}
                      /\ IF term # "none"
                           THEN \* tellEnd(): not to a socket that was sent it
                                /\ ends' = IF GToldOnce /\ ends[t] > 0 THEN ends ELSE EndsTo({t})
                                /\ waits' = LetGo({t})
                                /\ late' = (late \/ cleared)
                           ELSE UNCHANGED <<ends, waits, late>>
                      /\ UNCHANGED <<last, bad, shown>>
                 ELSE IF t \notin offered
                   THEN \* not held back: it has had every live frame
                        UNCHANGED <<offered, cli, bad, late>>
                   ELSE \* the chunks so far, then released to the live frames
                        /\ last' = [last EXCEPT ![t] = seq]
                        /\ bad' = (bad \/ last[t] >= 1)
                        /\ offered' = IF GRelease THEN offered \ {t} ELSE offered
                        /\ late' = (late \/ cleared)
                        /\ UNCHANGED <<ends, waits, shown>>
  /\ UNCHANGED <<srv, parked, afterStop, reconns, resumes>>
  /\ UNCHANGED mid

\* endUnstarted(): an end sent outside the turn's own send(): to the sockets
\* in `to`, recorded, with no mark on the tabs' offers: a tab that was
\* offered the stream and acknowledges later is kept from a second end by
\* what its socket was told (GToldOnce).
EndOutside(outcome, to) ==
  /\ phase' = "ended" /\ term' = outcome
  /\ ends' = EndsTo(to) /\ waits' = LetGo(to)
  /\ UNCHANGED <<offered, replayed>>

\* A tab presses stop (cancelTurn): a request that has not started ends at
\* once (its tab and the one that asked are told); one waiting out a retry
\* ends on every tab; a running one has its signal aborted.
Stop(t) ==
  /\ AllowStop /\ phase # "ended" /\ abort = "no" /\ ~clearing
  /\ IF phase = "queued"
       THEN /\ EndOutside("aborted", {Origin, t})
            /\ UNCHANGED abort
       ELSE IF phase = "retrying"
         THEN /\ EndOutside("aborted", Tabs)
              /\ UNCHANGED abort
         ELSE /\ abort' = "stop"
              /\ UNCHANGED <<phase, term, ends, waits, offered, replayed>>
  /\ UNCHANGED <<started, retries, seq, clearing, cleared, parked, toAck,
                 shown, last, flags, reconns, resumes>>
  /\ UNCHANGED mid

\* clearChat(), up to tasks.clear(): the tabs that wait are told nothing
\* streams; a request that has not started ends skipped (its tab is told);
\* a running one has its signal aborted. One that waits out a retry is
\* ended on every tab and the clear finishes in the same step (nothing in
\* between leaves the microtasks).
ClearStart ==
  /\ AllowClear /\ ~clearing /\ ~cleared
  /\ parked' = {}
  /\ IF phase = "queued"
       THEN /\ EndOutside("skipped", {Origin})
            /\ clearing' = TRUE
            /\ UNCHANGED <<abort, cleared>>
       ELSE IF phase = "retrying"
         THEN /\ phase' = "ended"
              /\ term' = IF GWipeTerminals THEN "none" ELSE "aborted"
              /\ ends' = IF GClearEndsRetrying THEN EndsTo(Tabs) ELSE ends
              /\ waits' = IF GClearEndsRetrying THEN LetGo(Tabs) ELSE waits
              /\ cleared' = TRUE
              /\ UNCHANGED <<abort, clearing, offered, replayed>>
         ELSE /\ abort' = IF phase = "streaming" /\ abort = "no" THEN "clear" ELSE abort
              /\ clearing' = TRUE
              /\ UNCHANGED <<phase, term, ends, waits, offered, replayed, cleared>>
  /\ UNCHANGED <<started, retries, seq, toAck, shown, last, flags, reconns,
                 resumes>>
  /\ UNCHANGED mid

\* clearChat(), once the running turn stopped: the transcript and the
\* recorded ends are wiped.
ClearFinish ==
  /\ clearing /\ phase = "ended"
  /\ clearing' = FALSE /\ cleared' = TRUE
  /\ term' = IF GWipeTerminals THEN "none" ELSE term
  /\ UNCHANGED <<phase, started, retries, seq, abort, tabsrv, cli, flags,
                 reconns, resumes>>
  /\ UNCHANGED mid

\* A tab's socket is replaced: the old one's records go (forgetTab), and the
\* page asks again on the new socket.
Reconnect(t) ==
  /\ mid[t] = "no"
  /\ reconns < MaxReconnects
  /\ reconns' = reconns + 1
  /\ offered' = offered \ {t} /\ replayed' = replayed \ {t}
  /\ parked' = parked \ {t} /\ toAck' = toAck \ {t}
  /\ resumes' = [resumes EXCEPT ![t] = 0]
  /\ shown' = [shown EXCEPT ![t] = FALSE]
  /\ ends' = [ends EXCEPT ![t] = 0]
  /\ last' = [last EXCEPT ![t] = 0]
  /\ UNCHANGED <<srv, waits, flags>>
  /\ UNCHANGED mid

\* In a sub-agent the replay is two moments with the turn, a stop and a
\* clear free to run between them: it reads the request's state, and later
\* it sends what that state called for.
AckStart(t) ==
  /\ ReplayInSteps /\ t \in toAck /\ mid[t] = "no"
  /\ toAck' = toAck \ {t}
  \* The tab is marked as replayed before the first read (replayedIn), so
  \* the turn's own end skips it from here on: it is offered and replayed.
  /\ IF GReplayOnce /\ t \in replayed
       THEN UNCHANGED <<mid, replayed>>
       ELSE /\ mid' = [mid EXCEPT ![t] = IF phase = "streaming" THEN "live" ELSE "ended"]
            /\ replayed' = replayed \cup {t}
  /\ UNCHANGED <<srv, offered, parked, cli, flags, reconns, resumes>>

AckFinish(t) ==
  /\ mid[t] # "no"
  /\ mid' = [mid EXCEPT ![t] = "no"]
  /\ UNCHANGED replayed
  /\ IF mid[t] = "ended"
                 THEN /\ offered' = offered \ {t}
                      /\ IF term # "none"
                           THEN /\ ends' = IF GToldOnce /\ ends[t] > 0 THEN ends ELSE EndsTo({t})
                                /\ waits' = LetGo({t})
                                /\ late' = (late \/ cleared)
                           ELSE \* the recorded end is gone (a clear wiped it): with
                                \* the guard the tab is sent an end of its own (done,
                                \* aborted), once; it carries nothing of the cleared
                                \* reply, so it is not counted as a late frame
                                \* (only when the request is over: one waiting out
                                \* a retry has an open run and will end itself)
                                /\ waits' = IF GReplayRechecks /\ phase = "ended" THEN LetGo({t}) ELSE waits
                                /\ ends' = IF GReplayRechecks /\ phase = "ended" /\ ~(GToldOnce /\ ends[t] > 0) THEN EndsTo({t}) ELSE ends
                                /\ UNCHANGED late
                      /\ UNCHANGED <<last, bad, shown>>
                 ELSE IF t \notin offered
                   THEN UNCHANGED <<offered, cli, bad, late>>
                   ELSE \* the chunks so far, then released to the live frames;
                        \* by now the request may have ended, or been cleared
                        \* (a clear that is over has wiped the stream: nothing to send)
                        /\ last' = IF cleared THEN last ELSE [last EXCEPT ![t] = seq]
                        /\ bad' = (bad \/ (~cleared /\ last[t] >= 1))
                        /\ offered' = IF GRelease THEN offered \ {t} ELSE offered
                        /\ UNCHANGED late
                        /\ IF GReplayRechecks /\ phase = "ended"
                             THEN /\ ends' = IF GToldOnce /\ ends[t] > 0 THEN ends ELSE EndsTo({t})
                                  /\ waits' = LetGo({t})
                             ELSE UNCHANGED <<ends, waits>>
                        /\ UNCHANGED shown
  /\ UNCHANGED <<srv, parked, toAck, afterStop, reconns, resumes>>

Next ==
  \/ Start \/ Chunk \/ EndOk \/ EndError \/ EndAborted
  \/ RetryFail \/ RetryResume
  \/ ClearStart \/ ClearFinish
  \/ \E t \in Tabs : Resume(t) \/ Ack(t) \/ Stop(t) \/ Reconnect(t)
  \/ \E t \in Tabs : AckStart(t) \/ AckFinish(t)
Spec == Init /\ [][Next]_vars

\* ---- the rules -------------------------------------------------------------

\* No socket is sent a request's end twice for one ask.
AtMostOneEnd == \A t \in Tabs : ends[t] <= 1

\* Nothing is in flight: the turn ended, the clear is over, no offer is unanswered.
Quiet == phase = "ended" /\ ~clearing /\ toAck = {} /\ \A t \in Tabs : mid[t] = "no"

\* Once nothing is in flight, every socket that was shown the request has
\* its end, or its page was told the chat is idle and let go of it.
EveryShownSocketEnds ==
  Quiet => \A t \in Tabs : shown[t] => (ends[t] >= 1 \/ ~waits[t])

\* No reader gets a chunk twice or out of order.
ChunksInOrderOnce == ~bad

\* Nothing of the request is sent once the clear is over.
NothingAfterClear == ~late

\* A stopped (or cleared) turn streams no more.
StopEndsTheStream == ~afterStop

=============================================================================
